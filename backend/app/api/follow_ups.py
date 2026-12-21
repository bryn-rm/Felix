"""
Follow-up tracking routes — Phase 5.

Endpoints:
  GET    /follow-ups                     — list follow-ups by status
  POST   /follow-ups/{id}/send          — send the auto-drafted follow-up via Gmail
  POST   /follow-ups/{id}/close         — mark as closed / no longer tracking
  PATCH  /follow-ups/{id}               — edit the auto_draft text before sending
  POST   /follow-ups/{id}/draft         — (re)generate an AI draft for a follow-up
"""

import logging
from datetime import date as date_type

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from app import db
from app.middleware.auth import get_current_user, get_google_credentials
from app.services import email_delivery
from app.services.follow_up_engine import follow_up_engine
from app.services.gmail_service import GmailService

logger = logging.getLogger(__name__)
router = APIRouter()


# ---------------------------------------------------------------------------
# Request schemas
# ---------------------------------------------------------------------------

class SendFollowUpRequest(BaseModel):
    edited_text: str | None = None


class FollowUpPatch(BaseModel):
    auto_draft: str | None = None
    follow_up_by: str | None = None


# ---------------------------------------------------------------------------
# GET /follow-ups
# ---------------------------------------------------------------------------

@router.get("")
async def list_follow_ups(
    status: str = Query("waiting", description="waiting | replied | followed_up | closed"),
    current_user: dict = Depends(get_current_user),
):
    """Return follow-ups for this user filtered by status, oldest deadline first."""
    await get_google_credentials(current_user["id"])

    valid_statuses = {"waiting", "replied", "followed_up", "closed"}
    if status not in valid_statuses:
        raise HTTPException(
            status_code=422,
            detail=f"Invalid status '{status}'. Must be one of: {', '.join(sorted(valid_statuses))}",
        )

    rows = await db.query(
        """
        SELECT id, email_id, to_email, subject, topic, sent_at,
               follow_up_by, status, urgency, auto_draft, reminder_count, created_at
        FROM follow_ups
        WHERE user_id = $1 AND status = $2
        ORDER BY follow_up_by ASC NULLS LAST
        """,
        current_user["id"],
        status,
    )
    return {"follow_ups": rows, "count": len(rows)}


@router.get("/", include_in_schema=False)
async def list_follow_ups_trailing_slash(
    status: str = Query("waiting", description="waiting | replied | followed_up | closed"),
    current_user: dict = Depends(get_current_user),
):
    """Alias for clients requesting /follow-ups/ with a trailing slash."""
    return await list_follow_ups(status, current_user)


# ---------------------------------------------------------------------------
# POST /follow-ups/{follow_up_id}/send
# ---------------------------------------------------------------------------

@router.post("/{follow_up_id}/send")
async def send_follow_up(
    follow_up_id: str,
    body: SendFollowUpRequest = SendFollowUpRequest(),
    current_user: dict = Depends(get_current_user),
):
    """
    Send the pre-drafted follow-up email via Gmail.

    Requires auto_draft to be non-empty. Use PATCH or POST /draft first if needed.
    """
    user_id = current_user["id"]

    fu = await db.query_one(
        "SELECT id FROM follow_ups WHERE id = $1 AND user_id = $2",
        follow_up_id, user_id,
    )
    if not fu:
        raise HTTPException(status_code=404, detail="Follow-up not found")

    async def on_settle(conn, status: str, attempt: dict) -> None:
        if status == "sent":
            await conn.execute(
                "UPDATE follow_ups SET status = 'followed_up', reminder_count = reminder_count + 1 "
                "WHERE id = $1 AND user_id = $2 AND status = 'waiting'",
                fu["id"], user_id,
            )

    creds = await get_google_credentials(user_id)
    gmail = GmailService(creds)

    # Settle an earlier unconfirmed attempt against the Sent folder first.
    previous, attempt = await email_delivery.resolve_previous(
        gmail, user_id, "follow_up", fu["id"], on_settle,
    )
    if previous == "sent":
        if body.edited_text is not None and body.edited_text != attempt["body"]:
            raise HTTPException(status_code=409, detail="The previous follow-up was delivered. Your changes were not sent.")
        return {"sent": True, "to": attempt["to_email"]}
    if previous == "in_flight":
        raise HTTPException(status_code=409, detail="This follow-up is already being sent")
    if previous == "unknown":
        raise HTTPException(
            status_code=409,
            detail="Felix couldn't confirm whether the last send went through. "
                   "Check your Sent folder before trying again.",
        )

    try:
        history_id = await gmail.get_history_id()
    except Exception:
        logger.exception("Could not read Gmail history before sending follow_up %s", follow_up_id)
        raise HTTPException(status_code=502, detail="Could not check Gmail before sending.")

    # Lock the follow-up, check it, freeze the content and record the attempt
    # in one transaction BEFORE talking to Gmail. The live attempt is the claim:
    # an overlapping request waits on the lock, then hits the one-live-attempt
    # index and gets 409.
    pool = await db.get_pool()
    try:
        async with pool.acquire() as conn, conn.transaction():
            row = await conn.fetchrow(
                "SELECT * FROM follow_ups WHERE id = $1 AND user_id = $2 FOR UPDATE",
                fu["id"], user_id,
            )
            if not row:
                raise HTTPException(status_code=404, detail="Follow-up not found")
            if row["status"] != "waiting":
                raise HTTPException(
                    status_code=409,
                    detail=f"Cannot send follow-up with status '{row['status']}'",
                )
            send_text = body.edited_text if body.edited_text is not None else row["auto_draft"]
            if not row["auto_draft"] or not send_text.strip():
                raise HTTPException(
                    status_code=422,
                    detail="No draft text to send. Use POST /follow-ups/{id}/draft to generate one first.",
                )
            # Thread context from the original email, if available.
            email_row = None
            if row["email_id"]:
                email_row = await conn.fetchrow(
                    "SELECT thread_id, message_id_header FROM emails WHERE id = $1 AND user_id = $2",
                    row["email_id"], user_id,
                )
            is_reply = bool(email_row and email_row["thread_id"])
            subject = row["subject"] or ""
            attempt = await email_delivery.record_attempt(
                conn,
                user_id=user_id,
                source_kind="follow_up",
                source_id=fu["id"],
                to_email=row["to_email"],
                subject=subject if subject.lower().startswith("re:") else f"Re: {subject}",
                body=send_text,
                thread_id=email_row["thread_id"] if is_reply else None,
                in_reply_to=(email_row["message_id_header"] or "") if is_reply else None,
                history_id=history_id,
            )
    except asyncpg.UniqueViolationError:
        raise HTTPException(status_code=409, detail="This follow-up is already being sent")

    outcome = await email_delivery.deliver(gmail, attempt, on_settle)
    if outcome == "failed":
        raise HTTPException(status_code=502, detail="Gmail rejected the send. You can try again.")
    if outcome == "uncertain":
        raise HTTPException(
            status_code=502,
            detail="Gmail didn't confirm the send. Felix will check your Sent folder "
                   "before allowing another attempt.",
        )
    return {"sent": True, "to": attempt["to_email"]}


# ---------------------------------------------------------------------------
# POST /follow-ups/{follow_up_id}/close
# ---------------------------------------------------------------------------

@router.post("/{follow_up_id}/close")
async def close_follow_up(
    follow_up_id: str,
    current_user: dict = Depends(get_current_user),
):
    """Mark a follow-up as closed — stop tracking it."""
    user_id = current_user["id"]

    fu = await db.query_one(
        "SELECT id FROM follow_ups WHERE id = $1 AND user_id = $2",
        follow_up_id, user_id,
    )
    if not fu:
        raise HTTPException(status_code=404, detail="Follow-up not found")

    if not await follow_up_engine.update_waiting(user_id, follow_up_id, close=True):
        raise HTTPException(status_code=409, detail="This follow-up is already sending or no longer waiting.")
    return {"closed": True}


# ---------------------------------------------------------------------------
# PATCH /follow-ups/{follow_up_id}
# ---------------------------------------------------------------------------

@router.patch("/{follow_up_id}")
async def update_follow_up(
    follow_up_id: str,
    body: FollowUpPatch,
    current_user: dict = Depends(get_current_user),
):
    """Edit the auto_draft text for a follow-up before sending."""
    user_id = current_user["id"]

    fu = await db.query_one(
        "SELECT id FROM follow_ups WHERE id = $1 AND user_id = $2",
        follow_up_id, user_id,
    )
    if not fu:
        raise HTTPException(status_code=404, detail="Follow-up not found")

    updates: dict = {}
    if body.auto_draft is not None:
        updates["auto_draft"] = body.auto_draft
    if body.follow_up_by is not None:
        try:
            updates["follow_up_by"] = date_type.fromisoformat(body.follow_up_by)
        except ValueError:
            raise HTTPException(
                status_code=422,
                detail="follow_up_by must be a valid date in YYYY-MM-DD format.",
            )

    if not updates:
        return {"updated": False}

    if not await follow_up_engine.update_waiting(user_id, follow_up_id, **updates):
        raise HTTPException(status_code=409, detail="This follow-up is already sending or no longer waiting.")
    return {"updated": True}


# ---------------------------------------------------------------------------
# POST /follow-ups/{follow_up_id}/draft
# ---------------------------------------------------------------------------

@router.post("/{follow_up_id}/draft")
async def generate_follow_up_draft(
    follow_up_id: str,
    current_user: dict = Depends(get_current_user),
):
    """
    Generate (or regenerate) an AI draft for this follow-up.
    Uses the follow_up's topic + recipient context to craft a polite follow-up email.
    Returns the draft text and updates follow_ups.auto_draft.
    """
    draft_text = await follow_up_engine.draft_follow_up_text(
        user_id=current_user["id"],
        follow_up_id=follow_up_id,
    )
    if draft_text is None:
        raise HTTPException(status_code=404, detail="Follow-up not found or draft generation failed")

    return {"auto_draft": draft_text}
