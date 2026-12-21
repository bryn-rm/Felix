"""
Email routes — Phase 2.

All reads come from our Supabase emails/drafts tables (pre-populated by the
background sync job). Sends go via the Gmail API. Every route is scoped to
the requesting user via Depends(get_current_user).

Endpoints:
  GET  /emails                        — list emails (filterable)
  GET  /emails/stats                  — counts per category for dashboard
  GET  /emails/{id}                   — single email + attached draft
  GET  /emails/{id}/thread            — full Gmail thread
  PATCH /emails/{id}                  — toggle read / archived (syncs to Gmail)
  POST /emails/{id}/draft             — generate / regenerate draft (SSE stream)
  PATCH /emails/{id}/draft            — save user's edited draft text
  POST /emails/{id}/send              — send approved draft via Gmail
  DELETE /emails/{id}/draft           — discard draft
"""

import json
import logging
import time

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app import db
from app.errors import error_envelope
from app.middleware.auth import get_current_user, get_google_credentials
from app.middleware.rate_limit import check_monthly_ai_budget, limiter
from app.services import email_delivery
from app.services.ai_service import ai_service
from app.services.follow_up_engine import follow_up_engine as _fu_engine
from app.services.gmail_service import GmailService
from app.utils.background import spawn

logger = logging.getLogger(__name__)
router = APIRouter()


_LIKE_ESCAPE = "^"


def _escape_like(term: str) -> str:
    return (
        term.replace(_LIKE_ESCAPE, _LIKE_ESCAPE + _LIKE_ESCAPE)
        .replace("%", _LIKE_ESCAPE + "%")
        .replace("_", _LIKE_ESCAPE + "_")
    )


def _search_terms(query: str) -> list[str]:
    seen: set[str] = set()
    terms: list[str] = []
    for raw in query.lower().split():
        term = raw.strip(".,;:!?()[]{}\"'")
        if len(term) < 2 or term in seen:
            continue
        seen.add(term)
        terms.append(term)
        if len(terms) >= 8:
            break
    return terms


# ---------------------------------------------------------------------------
# Request/response schemas
# ---------------------------------------------------------------------------

class DraftEditRequest(BaseModel):
    edited_text: str


class SendRequest(BaseModel):
    """Optionally override the draft text at send time."""
    edited_text: str | None = None


class RegenerateRequest(BaseModel):
    user_intent: str = ""   # e.g. "decline politely", "ask for more time"


class EmailPatch(BaseModel):
    read: bool | None = None
    archived: bool | None = None


# ---------------------------------------------------------------------------
# GET /emails
# ---------------------------------------------------------------------------

@router.get("")
async def list_emails(
    category: str | None = Query(None, description="Filter by triage category"),
    urgency: str | None = Query(None),
    search: str | None = Query(None, description="Search subject, sender, snippet, and topic"),
    draft_pending: bool | None = Query(None, description="Only emails with a pending draft"),
    include_archived: bool = Query(False, description="Include archived emails in the result"),
    limit: int = Query(50, le=200),
    offset: int = Query(0, ge=0),
    current_user: dict = Depends(get_current_user),
):
    """
    List processed emails from the local DB, newest first.
    The background sync job keeps this table up to date.
    Archived emails are excluded by default — pass include_archived=true to see them.
    """
    await _ensure_google_connected(current_user["id"])
    started = time.perf_counter()

    conditions = ["e.user_id = $1"]
    args: list = [current_user["id"]]
    idx = 2

    if not include_archived:
        conditions.append("e.archived = FALSE")

    if category:
        conditions.append(f"e.category = ${idx}")
        args.append(category)
        idx += 1

    if urgency:
        conditions.append(f"e.urgency = ${idx}")
        args.append(urgency)
        idx += 1

    terms = _search_terms(search or "")
    if terms:
        haystack = (
            "LOWER(COALESCE(e.from_name, '') || ' ' || COALESCE(e.from_email, '') || ' ' || "
            "COALESCE(e.subject, '') || ' ' || COALESCE(e.snippet, '') || ' ' || "
            "COALESCE(e.topic, ''))"
        )
        for term in terms:
            conditions.append(f"{haystack} LIKE ${idx} ESCAPE '{_LIKE_ESCAPE}'")
            args.append(f"%{_escape_like(term)}%")
            idx += 1

    if draft_pending is True:
        conditions.append("d.status = 'pending'")
    elif draft_pending is False:
        conditions.append("(d.id IS NULL OR d.status != 'pending')")

    where = " AND ".join(conditions)

    # Total count (before adding limit/offset to args)
    count_sql = f"""
        SELECT COUNT(*) AS total
        FROM emails e
        LEFT JOIN drafts d ON d.email_id = e.id AND d.user_id = e.user_id
        WHERE {where}
    """
    count_row = await db.query_one(count_sql, *args)
    total_count: int = count_row["total"] if count_row else 0

    # LEFT JOIN drafts so we get the draft status in one query
    sql = f"""
        SELECT
            e.id, e.thread_id, e.from_email, e.from_name, e.to_email,
            e.subject, e.snippet, e.received_at, e.category, e.urgency,
            e.sentiment, e.topic, e.draft_generated, e.read, e.archived,
            d.id        AS draft_id,
            d.status    AS draft_status
        FROM emails e
        LEFT JOIN drafts d ON d.email_id = e.id AND d.user_id = e.user_id
        WHERE {where}
        ORDER BY e.received_at DESC
        LIMIT ${idx} OFFSET ${idx + 1}
    """
    args.extend([limit, offset])

    rows = await db.query(sql, *args)
    if search:
        logger.info(
            "email_list_search user_id=%s category=%s terms=%s returned=%d total=%d limit=%d offset=%d elapsed_ms=%d",
            current_user["id"],
            category,
            terms,
            len(rows),
            total_count,
            limit,
            offset,
            int((time.perf_counter() - started) * 1000),
        )
    return {"emails": rows, "total": total_count, "limit": limit, "offset": offset}


@router.get("/", include_in_schema=False)
async def list_emails_trailing_slash(
    category: str | None = Query(None, description="Filter by triage category"),
    urgency: str | None = Query(None),
    search: str | None = Query(None, description="Search subject, sender, snippet, and topic"),
    draft_pending: bool | None = Query(None, description="Only emails with a pending draft"),
    include_archived: bool = Query(False, description="Include archived emails in the result"),
    limit: int = Query(50, le=200),
    offset: int = Query(0, ge=0),
    current_user: dict = Depends(get_current_user),
):
    """Alias for clients requesting /emails/ with a trailing slash."""
    return await list_emails(
        category=category,
        urgency=urgency,
        search=search,
        draft_pending=draft_pending,
        include_archived=include_archived,
        limit=limit,
        offset=offset,
        current_user=current_user,
    )


# ---------------------------------------------------------------------------
# GET /emails/stats
# ---------------------------------------------------------------------------

@router.get("/stats")
async def email_stats(
    include_archived: bool = Query(False, description="Include archived emails in the counts"),
    current_user: dict = Depends(get_current_user),
):
    """
    Return email counts per category. Used by the dashboard widgets.
    """
    # user_id = $1 lives in the literal SQL (not a spliced condition list) so
    # the AST guard in test_user_id_discipline can see it in the f-string's
    # constant parts.
    archived_filter = "" if include_archived else "AND archived = FALSE"

    rows = await db.query(
        f"""
        SELECT category, COUNT(*) AS count
        FROM emails
        WHERE user_id = $1 {archived_filter}
        GROUP BY category
        """,
        current_user["id"],
    )
    counts = {r["category"]: r["count"] for r in rows if r["category"]}

    pending_drafts = await db.query_one(
        "SELECT COUNT(*) AS count FROM drafts WHERE user_id = $1 AND status = 'pending'",
        current_user["id"],
    )

    return {
        "by_category": counts,
        "pending_drafts": pending_drafts["count"] if pending_drafts else 0,
    }


@router.get("/counts")
async def email_counts(current_user: dict = Depends(get_current_user)):
    """
    Return compact counters used by the sidebar badges in the frontend.
    """
    await _ensure_google_connected(current_user["id"])

    action_required_row = await db.query_one(
        """
        SELECT COUNT(*) AS count
        FROM emails
        WHERE user_id = $1 AND category = 'action_required'
        """,
        current_user["id"],
    )
    overdue_followups_row = await db.query_one(
        """
        SELECT COUNT(*) AS count
        FROM follow_ups
        WHERE user_id = $1
          AND status = 'waiting'
          AND follow_up_by IS NOT NULL
          AND follow_up_by < NOW()
        """,
        current_user["id"],
    )
    return {
        "action_required": action_required_row["count"] if action_required_row else 0,
        "overdue_followups": overdue_followups_row["count"] if overdue_followups_row else 0,
    }


# ---------------------------------------------------------------------------
# GET /emails/{email_id}
# ---------------------------------------------------------------------------

@router.get("/{email_id}")
async def get_email(
    email_id: str,
    current_user: dict = Depends(get_current_user),
):
    """
    Return a single email (including body) with its attached draft if any.
    """
    email = await db.query_one(
        "SELECT * FROM emails WHERE id = $1 AND user_id = $2",
        email_id, current_user["id"],
    )
    if not email:
        raise HTTPException(status_code=404, detail="Email not found")

    draft = await db.query_one(
        "SELECT * FROM drafts WHERE email_id = $1 AND user_id = $2",
        email_id, current_user["id"],
    )

    return {**email, "draft": draft}


# ---------------------------------------------------------------------------
# GET /emails/{email_id}/thread
# ---------------------------------------------------------------------------

@router.get("/{email_id}/thread")
async def get_thread(
    email_id: str,
    current_user: dict = Depends(get_current_user),
):
    """
    Fetch the full Gmail thread for an email.
    Makes a live call to the Gmail API — not cached in our DB.
    """
    email = await db.query_one(
        "SELECT thread_id FROM emails WHERE id = $1 AND user_id = $2",
        email_id, current_user["id"],
    )
    if not email or not email.get("thread_id"):
        raise HTTPException(status_code=404, detail="Thread not found")

    creds = await get_google_credentials(current_user["id"])
    gmail = GmailService(creds)
    messages = await gmail.get_thread(email["thread_id"])
    return {"thread_id": email["thread_id"], "messages": messages}


# ---------------------------------------------------------------------------
# PATCH /emails/{email_id}  — toggle read / archived
# ---------------------------------------------------------------------------

@router.patch("/{email_id}")
async def update_email(
    email_id: str,
    body: EmailPatch,
    current_user: dict = Depends(get_current_user),
):
    """
    Toggle the read and/or archived state of an email. Mirrors the change to
    Gmail (UNREAD / INBOX labels) so the user's actual mailbox stays in sync.

    Gmail is updated first; if that succeeds, the local row is updated. If
    Gmail fails (502), the local row is left untouched and the client can retry.
    """
    if body.read is None and body.archived is None:
        raise HTTPException(status_code=422, detail="Provide at least one of read or archived")

    email = await db.query_one(
        "SELECT id FROM emails WHERE id = $1 AND user_id = $2",
        email_id, current_user["id"],
    )
    if not email:
        raise HTTPException(status_code=404, detail="Email not found")

    add_labels: list[str] = []
    remove_labels: list[str] = []
    if body.read is True:
        remove_labels.append("UNREAD")
    elif body.read is False:
        add_labels.append("UNREAD")
    if body.archived is True:
        remove_labels.append("INBOX")
    elif body.archived is False:
        add_labels.append("INBOX")

    creds = await get_google_credentials(current_user["id"])
    gmail = GmailService(creds)
    try:
        if add_labels:
            await gmail.apply_labels(email_id, add_labels)
        if remove_labels:
            await gmail.remove_labels(email_id, remove_labels)
    except Exception as exc:
        logger.exception("Gmail label modify failed for email %s", email_id)
        raise HTTPException(status_code=502, detail=f"Gmail modify failed: {exc}")

    set_parts: list[str] = []
    values: list = []
    if body.read is not None:
        set_parts.append(f"read = ${len(values) + 1}")
        values.append(body.read)
    if body.archived is not None:
        set_parts.append(f"archived = ${len(values) + 1}")
        values.append(body.archived)
    values.extend([email_id, current_user["id"]])
    await db.execute(
        f"UPDATE emails SET {', '.join(set_parts)} "
        f"WHERE id = ${len(values) - 1} AND user_id = ${len(values)}",
        *values,
    )

    return {"updated": True, "read": body.read, "archived": body.archived}


# ---------------------------------------------------------------------------
# POST /emails/{email_id}/draft  — generate or regenerate (streaming SSE)
# ---------------------------------------------------------------------------

@router.post("/{email_id}/draft")
@limiter.limit("10/minute")
async def generate_draft(
    request: Request,
    email_id: str,
    body: RegenerateRequest = RegenerateRequest(),
    current_user: dict = Depends(get_current_user),
):
    """
    Generate (or regenerate) an AI draft reply for an email.

    Returns a Server-Sent Events stream. Each event is JSON:
      {"chunk": "...text..."}          — token streamed from Claude
      {"done": true, "draft_id": ...}  — generation complete

    The client should accumulate chunk values and display live. On "done",
    the draft has been saved to the DB and the draft_id is returned.
    """
    await check_monthly_ai_budget(current_user["id"], current_user.get("email"))

    email = await db.query_one(
        "SELECT * FROM emails WHERE id = $1 AND user_id = $2",
        email_id, current_user["id"],
    )
    if not email:
        raise HTTPException(status_code=404, detail="Email not found")

    user_settings = await db.query_one(
        "SELECT display_name, style_profile FROM settings WHERE user_id = $1",
        current_user["id"],
    )
    user_name: str = (user_settings or {}).get("display_name") or "User"
    style_profile: dict = (user_settings or {}).get("style_profile") or {}

    # Fetch context in parallel
    creds = await get_google_credentials(current_user["id"])
    gmail = GmailService(creds)

    thread_history: list[dict] = []
    if email.get("thread_id"):
        try:
            thread_history = await gmail.get_thread(email["thread_id"])
        except Exception:
            logger.warning("Could not fetch thread for email %s", email_id)

    contact: dict = await db.query_one(
        "SELECT * FROM contacts WHERE email = $1 AND user_id = $2",
        email.get("from_email", ""), current_user["id"],
    ) or {}

    from app.services import memory_service
    draft_memory = await memory_service.build_memory_context(
        user_id=current_user["id"],
        feature="draft",
        query=(
            f"{email.get('from_name') or email.get('from_email', '')} "
            f"{email.get('subject', '')}"
        ),
        include_episodes=True,
    )

    async def sse_stream():
        full_text = ""
        draft_metadata: dict = {}
        try:
            async for chunk in ai_service.draft_reply(
                email=dict(email),
                thread_history=thread_history,
                contact=contact,
                style_profile=style_profile,
                user_name=user_name,
                user_intent=body.user_intent,
                user_id=current_user["id"],
                metadata=draft_metadata,
                memory_context=draft_memory,
            ):
                full_text += chunk
                yield f"data: {json.dumps({'chunk': chunk})}\n\n"
        except Exception:
            logger.exception("Draft streaming failed for email %s", email_id)
            yield f"data: {json.dumps(error_envelope(500, 'Draft generation failed'))}\n\n"
            return

        # A late generation cannot reopen a discarded or claimed draft.
        row = await email_delivery.store_generated_draft(email_id, current_user["id"], full_text)
        if row is None:
            yield f"data: {json.dumps(error_envelope(409, 'This draft is no longer editable'))}\n\n"
            return
        draft_id = str(row["id"])

        await db.execute(
            "UPDATE emails SET draft_generated = TRUE WHERE id = $1 AND user_id = $2",
            email_id, current_user["id"],
        )
        yield f"data: {json.dumps({'done': True, 'draft_id': draft_id, 'ai_call_id': draft_metadata.get('ai_call_id')})}\n\n"

    return StreamingResponse(sse_stream(), media_type="text/event-stream")


# ---------------------------------------------------------------------------
# PATCH /emails/{email_id}/draft  — save user edits
# ---------------------------------------------------------------------------

@router.patch("/{email_id}/draft")
async def update_draft(
    email_id: str,
    body: DraftEditRequest,
    current_user: dict = Depends(get_current_user),
):
    """
    Save the user's edited version of a draft.
    On send, edited_text takes priority over draft_text.
    """
    updated = await db.query_one(
        "UPDATE drafts SET edited_text = $1 "
        "WHERE email_id = $2 AND user_id = $3 AND status IN ('pending', 'approved') "
        "RETURNING id",
        body.edited_text, email_id, current_user["id"],
    )
    if not updated:
        await _raise_unavailable_draft(email_id, current_user["id"])
    return {"updated": True}


# ---------------------------------------------------------------------------
# POST /emails/{email_id}/send  — send via Gmail
# ---------------------------------------------------------------------------

@router.post("/{email_id}/send")
async def send_email(
    email_id: str,
    body: SendRequest = SendRequest(),
    current_user: dict = Depends(get_current_user),
):
    """
    Send the approved draft (or the override text in body.edited_text) via Gmail.

    Priority for what gets sent:
      1. body.edited_text (provided at send time)
      2. drafts.edited_text (saved earlier via PATCH)
      3. drafts.draft_text (AI original)
    """
    user_id = current_user["id"]
    email = await db.query_one(
        "SELECT * FROM emails WHERE id = $1 AND user_id = $2",
        email_id, user_id,
    )
    if not email:
        raise HTTPException(status_code=404, detail="Email not found")
    draft = await db.query_one(
        "SELECT id, status FROM drafts WHERE email_id = $1 AND user_id = $2",
        email_id, user_id,
    )
    if not draft:
        raise HTTPException(status_code=404, detail="No draft to send for this email")
    if draft["status"] in ("sent", "discarded"):
        raise HTTPException(status_code=409, detail=f"This draft is already {draft['status']}")

    async def on_settle(conn, status: str, attempt: dict) -> None:
        if status == "sent":
            await conn.execute(
                "UPDATE drafts SET status = 'sent', edited_text = $1, sent_at = NOW() "
                "WHERE id = $2 AND user_id = $3 AND status = 'sending'",
                attempt["body"], draft["id"], user_id,
            )
        elif status == "failed":
            await conn.execute(
                "UPDATE drafts SET status = 'pending' "
                "WHERE id = $1 AND user_id = $2 AND status = 'sending'",
                draft["id"], user_id,
            )

    creds = await get_google_credentials(user_id)  # 403 passes through
    gmail = GmailService(creds)

    # An earlier attempt whose outcome was never confirmed is settled against
    # the Sent folder before anything can be sent again.
    previous, attempt = await email_delivery.resolve_previous(
        gmail, user_id, "draft", draft["id"], on_settle,
    )
    if previous == "in_flight":
        raise HTTPException(status_code=409, detail="This draft is already being sent")
    if previous == "unknown":
        raise HTTPException(
            status_code=409,
            detail="Felix couldn't confirm whether the last send went through. "
                   "Check your Sent folder before trying again.",
        )
    if previous != "sent":
        try:
            history_id = await gmail.get_history_id()
        except Exception:
            logger.exception("Could not read Gmail history before sending email %s", email_id)
            raise HTTPException(status_code=502, detail="Could not check Gmail before sending.")

        # Lock the draft, check it may be sent, freeze its content and claim it
        # in one transaction BEFORE talking to Gmail. A double-click or client
        # retry blocks here and then finds the draft no longer sendable.
        pool = await db.get_pool()
        async with pool.acquire() as conn, conn.transaction():
            row = await conn.fetchrow(
                "SELECT * FROM drafts WHERE id = $1 AND user_id = $2 FOR UPDATE",
                draft["id"], user_id,
            )
            if not row:
                raise HTTPException(status_code=404, detail="No draft to send for this email")
            if row["status"] == "sent":
                raise HTTPException(status_code=409, detail="This draft has already been sent")
            if row["status"] == "discarded":
                raise HTTPException(status_code=409, detail="This draft was discarded")
            if row["status"] == "sending":
                raise HTTPException(status_code=409, detail="This draft is already being sent")
            send_text = body.edited_text if body.edited_text is not None else row["edited_text"]
            if send_text is None:
                send_text = row["draft_text"]
            if not send_text or not send_text.strip():
                raise HTTPException(status_code=422, detail="Draft text is empty")
            await conn.execute(
                "UPDATE drafts SET status = 'sending' WHERE id = $1 AND user_id = $2",
                draft["id"], user_id,
            )
            subject = email["subject"] or ""
            attempt = await email_delivery.record_attempt(
                conn,
                user_id=user_id,
                source_kind="draft",
                source_id=draft["id"],
                to_email=email["from_email"],
                subject=subject if subject.lower().startswith("re:") else f"Re: {subject}",
                body=send_text,
                thread_id=email["thread_id"] or None,
                in_reply_to=email.get("message_id_header") or "",
                history_id=history_id,
            )

        outcome = await email_delivery.deliver(gmail, attempt, on_settle)
        if outcome == "failed":
            raise HTTPException(status_code=502, detail="Gmail rejected the send. You can try again.")
        if outcome == "uncertain":
            raise HTTPException(
                status_code=502,
                detail="Gmail didn't confirm the send. Felix will check your Sent folder "
                       "before allowing another attempt.",
            )

    send_text = attempt["body"]
    sent_at = attempt["created_at"]
    result = {"id": attempt.get("gmail_message_id")}

    # Phase 5 — fire-and-forget follow-up detection on the sent email.
    # Build a minimal sent-email dict the engine can analyse.
    _sent_email_dict = {
        "id":        email_id,
        "subject":   email.get("subject") or "",
        "body":      send_text,
        "to":        attempt["to_email"],
        "to_email":  attempt["to_email"],
        "received_at": sent_at,   # use the actual send time for deadline calculations
    }
    spawn(
        _fu_engine.process_sent_email(current_user["id"], _sent_email_dict),
        name="followup_detection_sent",
    )

    # Job Search Mode — log an outbound event on a tracked job (and clear a due
    # follow-up badge when this send satisfies it). Self-gates on the flag and
    # no-ops when the thread/recipient maps to no tracked job. Non-blocking.
    from app.services.job_tracker_service import job_tracker_service
    spawn(
        job_tracker_service.log_outbound_event(
            current_user["id"],
            {
                # Fall back to the replied-to email id so source_id is never
                # NULL: _add_event only de-dupes when source_id is truthy, so a
                # missing Gmail id would let a retried send double-log the event.
                "id":        result.get("id") or email_id,
                "thread_id": attempt["thread_id"] or "",
                "to_email":  attempt["to_email"],
                "subject":   email.get("subject") or "",
                "body":      send_text,
            },
        ),
        name="job_outbound_event",
    )

    if previous == "sent" and body.edited_text is not None and body.edited_text != send_text:
        raise HTTPException(status_code=409, detail="The previous reply was delivered. Your changes were not sent.")
    return {"sent": True, "gmail_message_id": result.get("id")}


# ---------------------------------------------------------------------------
# DELETE /emails/{email_id}/draft  — discard
# ---------------------------------------------------------------------------

@router.delete("/{email_id}/draft")
async def discard_draft(
    email_id: str,
    current_user: dict = Depends(get_current_user),
):
    """Mark a draft as discarded. Does not delete the row (preserves audit trail)."""
    discarded = await db.query_one(
        "UPDATE drafts SET status = 'discarded' "
        "WHERE email_id = $1 AND user_id = $2 AND status IN ('pending', 'approved', 'discarded') "
        "RETURNING id",
        email_id, current_user["id"],
    )
    if not discarded:
        await _raise_unavailable_draft(email_id, current_user["id"])
    return {"discarded": True}


async def _raise_unavailable_draft(email_id: str, user_id: str) -> None:
    """404 when there is no draft; 409 when it is being sent, sent or discarded."""
    draft = await db.query_one(
        "SELECT status FROM drafts WHERE email_id = $1 AND user_id = $2",
        email_id, user_id,
    )
    if not draft:
        raise HTTPException(status_code=404, detail="No draft for this email")
    raise HTTPException(status_code=409, detail=f"This draft can't be changed: it is {draft['status']}")


async def _ensure_google_connected(user_id: str) -> None:
    """Raise HTTP 403 with a clear message when Google is not connected."""
    await get_google_credentials(user_id)
