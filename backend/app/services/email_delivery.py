"""
Durable Gmail delivery for user-approved sends (draft replies, follow-ups).

Every approved send is a durable `email_send_attempts` row holding the exact
recipient, subject, body and thread. The caller:

  1. resolves any earlier attempt for the item (`resolve_previous`): one still
     in flight blocks; an unconfirmed one is reconciled against the mailbox's
     SENT history before anything can be sent again;
  2. reads the mailbox historyId (a read, so failing here claims nothing);
  3. in one transaction locks its source row, checks its state and records the
     attempt (`record_attempt`); the partial unique index allows a single
     sending/uncertain attempt per item;
  4. calls `deliver`, which sends once, tagged with ATTEMPT_HEADER, and is
     never retried automatically.

Outcomes: Gmail accepted -> 'sent'. Explicit rejection -> 'failed'.
Anything else (timeout, 5xx, dropped connection) may follow acceptance -> 'uncertain'.

Settling an attempt and updating its source row (draft -> sent, follow-up ->
followed_up) happen in one transaction, through the caller's `on_settle`, and
only for the request that locked the live attempt. So a crash
cannot leave them disagreeing, and two reconcilers cannot both apply a send.
"""

from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable

from googleapiclient.errors import HttpError

from app import db
from app.services.gmail_service import GmailService

logger = logging.getLogger(__name__)

ATTEMPT_HEADER = "X-Felix-Send-Attempt"
# Allow time for a crashed sender's request to finish and Sent history to
# catch up. Positive evidence can settle an uncertain send immediately.
SENDING_LEASE_SECONDS = 300

# on_settle(conn, status, attempt): apply the outcome to the source row.
OnSettle = Callable[[Any, str, dict], Awaitable[None]]


async def _lock_attempt(conn: Any, attempt: dict) -> bool:
    """A lease expiry permits recovery only if the sender no longer holds the row."""
    locked = await conn.fetchval(
        "SELECT id FROM email_send_attempts WHERE id = $1 AND user_id = $2 "
        "AND status = $3 AND status IN ('sending', 'uncertain') FOR UPDATE SKIP LOCKED",
        attempt["id"], attempt["user_id"], attempt["status"],
    )
    return locked is not None


async def _settle(conn: Any, attempt: dict, status: str, on_settle: OnSettle, *,
                  error: str | None = None) -> None:
    """Apply the outcome while holding the attempt lock, in the same transaction."""
    # Update the source before releasing the unique live-attempt slot, in
    # the same lock order as a claim (source row, then unique index).
    await on_settle(conn, status, attempt)
    await conn.execute(
        "UPDATE email_send_attempts "
        "SET status = $3, gmail_message_id = $4, error = $5, updated_at = clock_timestamp() "
        "WHERE id = $1 AND user_id = $2 AND status = $6",
        attempt["id"], attempt["user_id"], status, attempt.get("gmail_message_id"),
        error, attempt["status"],
    )


async def record_attempt(
    conn: Any,
    *,
    user_id: str,
    source_kind: str,
    source_id: Any,
    to_email: str,
    subject: str,
    body: str,
    thread_id: str | None,
    in_reply_to: str | None,
    history_id: str,
) -> dict:
    """Insert the attempt inside the caller's transaction (source row locked).

    Raises asyncpg.UniqueViolationError if another attempt is already live.
    """
    row = await conn.fetchrow(
        "INSERT INTO email_send_attempts "
        "    (user_id, source_kind, source_id, to_email, subject, body, thread_id, "
        "     in_reply_to, history_id) "
        "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *",
        user_id, source_kind, source_id, to_email, subject, body, thread_id,
        in_reply_to, history_id,
    )
    return dict(row)


async def deliver(gmail: GmailService, attempt: dict, on_settle: OnSettle) -> str:
    """Hold only the committed attempt row across the non-retryable Gmail POST."""
    pool = await db.get_pool()
    async with pool.acquire() as conn, conn.transaction():
        if attempt["status"] != "sending" or not await _lock_attempt(conn, attempt):
            return "uncertain"
        status, error = await _send_once(gmail, attempt)
        await _settle(conn, attempt, status, on_settle, error=error)
        return status


async def _send_once(gmail: GmailService, attempt: dict) -> tuple[str, str | None]:
    headers = {ATTEMPT_HEADER: str(attempt["id"])}
    try:
        if attempt["in_reply_to"] is not None:  # a reply; NULL means a standalone email
            result = await gmail.send_reply(
                to=attempt["to_email"],
                subject=attempt["subject"],
                body=attempt["body"],
                thread_id=attempt["thread_id"] or "",
                original_message_id=attempt["in_reply_to"],
                headers=headers,
            )
        else:
            result = await gmail.send_email(
                to=attempt["to_email"],
                subject=attempt["subject"],
                body=attempt["body"],
                headers=headers,
            )
    except HttpError as exc:
        code = getattr(getattr(exc, "resp", None), "status", None)
        if code is not None and 400 <= int(code) < 500 and int(code) != 408:
            logger.warning("Gmail rejected send attempt %s (HTTP %s)", attempt["id"], code)
            return "failed", f"HTTP {code}"
        logger.exception("Gmail send attempt %s has an unconfirmed outcome", attempt["id"])
        return "uncertain", f"HTTP {code}"
    except Exception as exc:
        logger.exception("Gmail send attempt %s has an unconfirmed outcome", attempt["id"])
        return "uncertain", type(exc).__name__
    attempt["gmail_message_id"] = result.get("id")
    return "sent", None


async def _reconcile(gmail: GmailService, attempt: dict, on_settle: OnSettle) -> str:
    """Reconcile against SENT history without holding a connection during reads."""
    try:
        messages = await gmail.sent_since(attempt["history_id"], [ATTEMPT_HEADER, "To", "Subject"])
    except Exception:
        logger.warning("Could not reconcile send attempt %s", attempt["id"], exc_info=True)
        return "unknown"
    header = ATTEMPT_HEADER.lower()
    found = next((m for m in messages if m["headers"].get(header) == str(attempt["id"])), None)
    if not found:
        # A timeout can precede delivery. An immediate negative lookup must
        # not release the claim while Gmail may still be processing the POST.
        if not attempt["lease_expired"]:
            return "unknown"
        # A sent copy that lost our header would still look like this.
        to_email = attempt["to_email"].lower()
        for message in messages:
            if (to_email in message["headers"].get("to", "").lower()
                    and message["headers"].get("subject", "") == attempt["subject"]):
                return "unknown"

    pool = await db.get_pool()
    async with pool.acquire() as conn, conn.transaction():
        if not await _lock_attempt(conn, attempt):
            return "in_flight"
        if found:
            attempt["gmail_message_id"] = found["id"]
            await _settle(conn, attempt, "sent", on_settle)
            return "sent"
        await _settle(conn, attempt, "failed", on_settle, error="not in sent history")
        return "cleared"


async def resolve_previous(gmail: GmailService, user_id: str, source_kind: str,
                           source_id: Any, on_settle: OnSettle) -> tuple[str, dict | None]:
    """Settle the item's live attempt, if any, before a new send.

    Returns (outcome, attempt) with outcome one of:
      'none'      no live attempt
      'in_flight' a send is running now: do not start another
      'sent'      an unconfirmed attempt was delivered; this call applied it
      'cleared'   no evidence of the attempt in Sent after the lease expired
      'unknown'   delivery could not be determined: do not send again yet
    """
    attempt = await db.query_one(
        "SELECT *, (CASE WHEN status = 'sending' THEN created_at ELSE updated_at END) "
        "  < NOW() - make_interval(secs => $4) AS lease_expired "
        "FROM email_send_attempts "
        "WHERE user_id = $1 AND source_kind = $2 AND source_id = $3 "
        "  AND status IN ('sending', 'uncertain')",
        user_id, source_kind, source_id, SENDING_LEASE_SECONDS,
    )
    if not attempt:
        return "none", None
    if attempt["status"] == "sending" and not attempt["lease_expired"]:
        return "in_flight", attempt
    return await _reconcile(gmail, attempt, on_settle), attempt


async def store_generated_draft(email_id: str, user_id: str, text: str) -> dict | None:
    """Only a pending or approved draft can be replaced by regeneration."""
    return await db.query_one(
        "INSERT INTO drafts (email_id, user_id, draft_text, status, edited_text) "
        "VALUES ($1, $2, $3, 'pending', NULL) "
        "ON CONFLICT (email_id, user_id) WHERE email_id IS NOT NULL DO UPDATE "
        "SET draft_text = EXCLUDED.draft_text, status = 'pending', edited_text = NULL "
        "WHERE drafts.status IN ('pending', 'approved') "
        "RETURNING *",
        email_id, user_id, text,
    )
