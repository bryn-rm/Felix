"""Meeting Prep + Meeting Capture API routes.

This router carries two related features:
  • Meeting Prep — the pre-meeting prep card (`/next-prep`, `/{event_id}/prep`).
  • Meeting Capture — the Granola-style browser-capture lifecycle (start / notes /
    end / list / get / summarize / delete). Every capture route is gated behind
    the per-user `meeting_capture_mode` flag and fails closed (404) when off, so
    the feature stays invisible to users who haven't opted in.

The live audio socket lives in a separate, unprefixed router
(`app/api/meetings_ws.py`) — see §2.2 / Phase 6.
"""

import logging
import re
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, model_validator

from app import db
from app.middleware.auth import get_current_user
from app.middleware.rate_limit import check_monthly_ai_budget, limiter
from app.models.meeting import (
    CAPTURE_HEARTBEAT_STALE_S,
    MEETING_SOURCE_CAPTURE,
    MEETING_SOURCE_MANUAL,
    MeetingType,
    MeetingUserRole,
    validate_meeting_mode,
)
from app.services.live_assist_service import (
    ASK_FAILED,
    ASK_UNAVAILABLE_MESSAGE,
    _assist_enabled,
    answer_typed_question,
    forget_meeting,
    item_to_wire,
    prefetch_context,
)
from app.services.meeting_prep_service import meeting_prep_service
from app.services.meeting_service import _capture_enabled, meeting_service
from app.utils.background import spawn

router = APIRouter()
logger = logging.getLogger(__name__)

# Templates the summarizer understands (unknown values fall back to 'general'
# guidance, but we validate at the edge so the picker can't drift silently).
_TEMPLATES = {"general", "one_on_one", "interview", "sales", "standup", "user_research"}

# Is the capturing device still attached? Shared by the live-view snapshot and
# the active-assist list so both report the same liveness. Callers bind
# MEETING_SOURCE_CAPTURE as $3. The stale window is interpolated, not bound: it
# is a module constant that must stay pinned to the writer's heartbeat
# interval, and constant query text preserves the prepared-statement cache.
_CAPTURE_ATTACHED_SQL = (
    "CASE WHEN source = $3 THEN "
    "  status = 'recording' "
    "  AND capture_connection_id IS NOT NULL "
    f"  AND capture_heartbeat_at >= NOW() - INTERVAL '{CAPTURE_HEARTBEAT_STALE_S} seconds' "
    "ELSE NULL END AS capture_attached "
)

# Open meetings returned to the extension's picker; older ones join by link.
ACTIVE_ASSIST_LIMIT = 20

# A Chrome extension ID is 32 letters a-p. Origin is client-controlled, so only
# an exact match is logged: a crafted header cannot forge or split log lines.
_EXTENSION_ORIGIN = re.compile(r"chrome-extension://([a-p]{32})")


def _log_extension_request(request: Request, route: str, user_id: str) -> None:
    """Attribute Chrome extension traffic for the pilot (plan decision 9).

    Coarse by design: route, user and extension ID only — never the meeting,
    question or card content. Extension requests carry their own Origin, so no
    header or schema change is needed.
    """
    # Unit tests call route functions directly with request=None.
    origin = request.headers.get("origin") if request is not None else None
    match = _EXTENSION_ORIGIN.fullmatch(origin or "")
    if match:
        logger.info(
            "extension_request route=%s user_id=%s extension=%s",
            route, user_id, match.group(1),
        )


async def _require_capture_enabled(user_id: str) -> None:
    """Fail closed: hide the whole capture surface (404) when the flag is off/unset.

    404 (not 403) so an opted-out user can't even tell the feature exists —
    matches the nav/route-hiding posture of the `meeting_capture_mode` gate.
    """
    if not await _capture_enabled(user_id):
        raise HTTPException(status_code=404, detail="Not found")


@router.get("/next-prep")
@limiter.limit("30/minute")
async def get_next_meeting_prep(
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """
    Return the prep card for the user's next upcoming meeting.

    If the next meeting is within 60 minutes and no cached prep exists yet,
    one is generated on the fly (Sonnet call). Otherwise returns the cached
    row, or a lightweight `pending` stub if the meeting is too far out to
    pre-generate.
    """
    prep = await meeting_prep_service.get_next_prep(current_user["id"])
    if not prep:
        return {"prep": None}
    return {"prep": prep}


@router.get("/{event_id}/prep")
async def get_meeting_prep_by_event(
    event_id: str,
    current_user: dict = Depends(get_current_user),
):
    """Return the cached prep card for a specific calendar event."""
    row = await db.query_one(
        """
        SELECT id, event_id, event_title, event_start, attendees,
               content_html, content_text, status, generated_at
        FROM meeting_preps
        WHERE user_id = $1 AND event_id = $2
        """,
        current_user["id"], event_id,
    )
    if not row:
        raise HTTPException(status_code=404, detail="prep not found for this event")
    return row


@router.post("/{event_id}/prep/regenerate")
@limiter.limit("5/minute")
async def regenerate_meeting_prep(
    event_id: str,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """Force a regeneration of the prep card for a specific event.

    Useful when the underlying email context has changed materially after
    the initial card was generated. Costs one Sonnet call.
    """
    await check_monthly_ai_budget(current_user["id"], current_user.get("email"))

    # We need the event dict to regenerate; pull it from the cached row's
    # snapshot if we have it, or synthesise a minimal one. This avoids
    # an extra Calendar API hit on the hot path.
    cached = await db.query_one(
        """
        SELECT event_id, event_title, event_start, attendees
        FROM meeting_preps
        WHERE user_id = $1 AND event_id = $2
        """,
        current_user["id"], event_id,
    )
    if not cached:
        raise HTTPException(
            status_code=404,
            detail="no prep exists yet for this event — fetch /next-prep first",
        )

    event = {
        "id":         cached["event_id"],
        "title":      cached.get("event_title"),
        "start":      cached.get("event_start").isoformat() if cached.get("event_start") else None,
        "attendees":  cached.get("attendees") or [],
        "is_all_day": False,
    }
    prep = await meeting_prep_service.generate_for_event(
        current_user["id"], event, force=True,
    )
    return {"prep": prep}


# ===========================================================================
# Meeting Capture — lifecycle (Phase 6)
# ---------------------------------------------------------------------------
# All routes below are gated by `_require_capture_enabled` and fail closed.
# Static routes (`/start`, list) are declared before the dynamic `/{meeting_id}`
# routes so they can't be shadowed by the path parameter.
# ===========================================================================

class StartMeetingBody(BaseModel):
    calendar_event_id: str | None = None
    title: str | None = Field(default=None, max_length=500)
    template: str = "general"
    meeting_type: MeetingType = "general"
    user_role: MeetingUserRole | None = None
    assistant_only: bool = False

    @model_validator(mode="after")
    def validate_type_and_role(self):
        validate_meeting_mode(self.meeting_type, self.user_role)
        return self


class NotesBody(BaseModel):
    content: str = Field(default="", max_length=100_000)


class AssistAskBody(BaseModel):
    question: str = Field(min_length=1, max_length=6000)
    request_id: str | None = Field(default=None, max_length=200)
    intent: str = Field(default="answer", pattern="^(answer|expand)$")
    # Typed as UUID because it is compared against a uuid column: an arbitrary
    # string reaches asyncpg and raises InvalidTextRepresentationError deep in
    # the ask path. Pydantic rejects it at the boundary as a 422 instead.
    parent_item_id: UUID | None = None
    focus: str | None = Field(default=None, max_length=50)


@router.post("/start")
@limiter.limit("20/minute")
async def start_capture(
    body: StartMeetingBody,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """Open an audio-capture or manual-assistant session and return its id."""
    user_id = current_user["id"]
    await _require_capture_enabled(user_id)
    # Cached clients know only the old template field. Preserve their interview
    # contract as an unclassified legacy meeting so the existing template-based
    # assist fallback, interview summary, and job fan-out all still run. The
    # field-set check distinguishes omission from an authoritative explicit
    # General selection using the same apparent Pydantic value.
    legacy_interview = (
        "meeting_type" not in body.model_fields_set
        and body.template == "interview"
    )
    if legacy_interview:
        meeting_type = None
        user_role = None
        template = "interview"
    elif body.meeting_type == "interview":
        meeting_type = body.meeting_type
        user_role = body.user_role
        template = "interview"
    else:
        meeting_type = body.meeting_type
        user_role = body.user_role
        template = (
            body.template
            if body.template in _TEMPLATES and body.template != "interview"
            else "general"
        )
    try:
        return await meeting_service.start_meeting(
            user_id,
            calendar_event_id=body.calendar_event_id,
            title=body.title,
            template=template,
            meeting_type=meeting_type,
            user_role=user_role,
            source=MEETING_SOURCE_MANUAL if body.assistant_only else MEETING_SOURCE_CAPTURE,
        )
    except PermissionError:
        # Race: flag flipped off between the gate check and start. Stay closed.
        raise HTTPException(status_code=404, detail="Not found")


@router.get("")
async def list_capture_meetings(current_user: dict = Depends(get_current_user)):
    """List the user's capture meetings, newest first."""
    user_id = current_user["id"]
    await _require_capture_enabled(user_id)
    return {"meetings": await meeting_service.list_meetings(user_id)}


# Declared before GET /{meeting_id}, which would otherwise capture this path.
@router.get("/active-assist")
@limiter.limit("30/minute")
async def list_active_assist_meetings(
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """The user's open meetings, for a Live Assist client to choose one to join.

    Metadata only, newest first, capped: a picker needs a name, a start time,
    the mode and whether capture is attached — never the transcript, notes or
    context digest, which `GET /meetings` would send for every meeting. Fails
    closed 404 on the assist gates, which also tells a client that Live Assist
    is not enabled for this account.
    """
    user_id = current_user["id"]
    _log_extension_request(request, "active-assist", user_id)
    if not await _assist_enabled(user_id):
        raise HTTPException(status_code=404, detail="Not found")
    rows = await db.query(
        "SELECT id, title, status, source, template, meeting_type, user_role, "
        "started_at, "
        + _CAPTURE_ATTACHED_SQL
        + "FROM meetings WHERE user_id = $1 AND status = 'recording' "
        "ORDER BY started_at DESC NULLS LAST, created_at DESC, id DESC "
        "LIMIT $2",
        user_id, ACTIVE_ASSIST_LIMIT + 1, MEETING_SOURCE_CAPTURE,
    )
    return {
        "meetings": rows[:ACTIVE_ASSIST_LIMIT],
        "has_more": len(rows) > ACTIVE_ASSIST_LIMIT,
    }


@router.post("/{meeting_id}/notes")
@limiter.limit("120/minute")
async def save_capture_notes(
    meeting_id: str,
    body: NotesBody,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """Persist the live notes (debounced autosave from the live page)."""
    user_id = current_user["id"]
    await _require_capture_enabled(user_id)
    saved = await meeting_service.save_user_notes(user_id, meeting_id, body.content)
    if not saved:
        # The session is closed (or not the user's). Say so rather than
        # accepting a write that the guarded UPDATE silently dropped — the
        # summary was built from these notes and must keep agreeing with them.
        raise HTTPException(status_code=409, detail="meeting is no longer open for notes")
    return {"saved": True}


@router.post("/{meeting_id}/end")
@limiter.limit("20/minute")
async def end_capture(
    meeting_id: str,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """Stop recording and kick off summarization in the background."""
    user_id = current_user["id"]
    await _require_capture_enabled(user_id)
    existing = await db.query_one(
        """
        SELECT id FROM meetings
        WHERE id = $1 AND user_id = $2 AND status = 'recording'
        """,
        meeting_id, user_id,
    )
    if not existing:
        raise HTTPException(status_code=404, detail="meeting not found or not recording")
    await check_monthly_ai_budget(user_id, current_user.get("email"))
    result = await meeting_service.end_meeting(user_id, meeting_id)
    if not result:
        # Not owned, or not in 'recording' — nothing to end.
        raise HTTPException(status_code=404, detail="meeting not found or not recording")
    # The meeting-scoped assist watch-call count outlives the WS connection on
    # purpose (reconnects must not reset the cap); this is where it stops being
    # needed.
    forget_meeting(meeting_id)
    return result


@router.get("/{meeting_id}")
async def get_capture_meeting(
    meeting_id: str,
    current_user: dict = Depends(get_current_user),
):
    """Return the meeting plus its segments and latest summary."""
    user_id = current_user["id"]
    await _require_capture_enabled(user_id)
    detail = await meeting_service.get_meeting(user_id, meeting_id)
    if not detail:
        raise HTTPException(status_code=404, detail="meeting not found")
    return detail


@router.get("/{meeting_id}/assist")
async def list_assist_items(
    meeting_id: str,
    current_user: dict = Depends(get_current_user),
):
    """List this meeting's live-assist cards (undismissed and dismissed alike;
    the client filters). Reconnect/refresh replay source. Fails closed 404 when
    live assist is off."""
    user_id = current_user["id"]
    if not await _assist_enabled(user_id):
        raise HTTPException(status_code=404, detail="Not found")
    rows = await db.query(
        "SELECT * FROM meeting_assist_items "
        "WHERE user_id = $1 AND meeting_id = $2 ORDER BY created_at",
        user_id, meeting_id,
    )
    return {"items": [item_to_wire(r) for r in rows]}


@router.get("/{meeting_id}/live-view")
@limiter.limit("60/minute")
async def get_live_assist_view(
    meeting_id: str,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """Read-only snapshot for the Live Assist viewer (phone / second screen).

    One poll returns everything a viewer needs: enough of the meeting row to
    name it and tell whether it is still live, plus the assist cards persisted
    so far. Deliberately NOT `GET /meetings/{id}` — that response carries the
    whole transcript, which a 3-second poll would re-download for the length of
    the meeting, and its consumers (the live + detail pages) would break if we
    trimmed it.

    This is a pure read: it issues SELECTs and nothing else. It never opens the
    capture socket, starts STT, or starts a second assist watcher — those live
    on the capture WebSocket, which the viewer never connects to — so opening
    the meeting on a second device cannot take capture ownership away from the
    laptop that started it.
    """
    user_id = current_user["id"]
    _log_extension_request(request, "live-view", user_id)
    if not await _assist_enabled(user_id):
        raise HTTPException(status_code=404, detail="Not found")
    meeting = await db.query_one(
        # Named columns, not SELECT *: the viewer has no business receiving
        # user_notes or the kilobyte live_context digest, and this row is
        # re-sent on every poll.
        "SELECT id, title, status, source, template, meeting_type, user_role, "
        "started_at, ended_at, "
        + _CAPTURE_ATTACHED_SQL
        + "FROM meetings WHERE id = $1 AND user_id = $2",
        meeting_id, user_id, MEETING_SOURCE_CAPTURE,
    )
    if not meeting:
        raise HTTPException(status_code=404, detail="meeting not found")
    rows = await db.query(
        # Include dismissed rows so this snapshot can explicitly override an
        # answer a client appended from its REST response before polling caught
        # up. The client filters the flag after server rows win ID dedupe.
        "SELECT * FROM meeting_assist_items "
        "WHERE user_id = $1 AND meeting_id = $2 ORDER BY created_at",
        user_id, meeting_id,
    )
    capture_attached = meeting.pop("capture_attached", None)
    return {
        "meeting": meeting,
        "items": [item_to_wire(r) for r in rows],
        # Capture-owned, database-backed heartbeat state. Unlike the old local
        # watcher registry this remains accurate independently of which process
        # serves the viewer poll or whether assist watcher startup failed.
        "capture_attached": capture_attached,
    }


@router.post("/{meeting_id}/assist/ask")
@limiter.limit("12/minute")
async def ask_assist(
    meeting_id: str,
    body: AssistAskBody,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """Answer a typed question in an open session — the socket-less ask transport.

    Two clients use it, and the answer they get is identical because both run
    the same `_handle_ask`: a manual assistant session (which deliberately has
    no socket, microphone, or tab share) and the phone viewer, which asks about
    a meeting the capturing device is recording over its own WebSocket. Serving
    the phone here is what keeps it out of the capture socket entirely — it
    starts no STT, takes no watcher ownership, and cannot become capture owner.

    Open means `status='recording'`, whatever the source. The capture client is
    not required to be connected: an ask needs the persisted context and
    transcript, not the socket.
    """
    user_id = current_user["id"]
    _log_extension_request(request, "ask", user_id)
    if not await _assist_enabled(user_id):
        raise HTTPException(status_code=404, detail="Not found")
    meeting = await db.query_one(
        # has_context, not the column itself: live_context is the whole prefetched
        # digest (kilobytes) and this only ever tests it for NULL.
        "SELECT id, source, status, live_context IS NOT NULL AS has_context "
        "FROM meetings WHERE id = $1 AND user_id = $2",
        meeting_id, user_id,
    )
    if not meeting or meeting.get("status") != "recording":
        raise HTTPException(status_code=404, detail="assistant session not open")
    if not meeting.get("has_context"):
        await prefetch_context(user_id, meeting_id)

    payload = await answer_typed_question(
        user_id=user_id,
        meeting_id=meeting_id,
        question=body.question,
        request_id=body.request_id,
        intent=body.intent,
        parent_item_id=str(body.parent_item_id) if body.parent_item_id else None,
        focus=body.focus,
        user_email=current_user.get("email"),
    )
    if payload.get("type") == "assist_error":
        # Status stays 400 for every ask failure; the code tells a client
        # whether retrying can help (see the codes in live_assist_service).
        raise HTTPException(
            status_code=400,
            detail={
                "code": payload.get("code") or ASK_FAILED,
                "message": payload.get("message") or ASK_UNAVAILABLE_MESSAGE,
            },
        )
    return {"item": payload["item"]}


@router.post("/{meeting_id}/assist/{item_id}/dismiss")
@limiter.limit("60/minute")
async def dismiss_assist_item(
    meeting_id: str,
    item_id: str,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """Mark an assist card dismissed (also the first engagement signal we log)."""
    user_id = current_user["id"]
    _log_extension_request(request, "dismiss", user_id)
    if not await _assist_enabled(user_id):
        raise HTTPException(status_code=404, detail="Not found")
    row = await db.query_one(
        "UPDATE meeting_assist_items SET dismissed = TRUE "
        "WHERE id = $1 AND meeting_id = $2 AND user_id = $3 RETURNING id",
        item_id, meeting_id, user_id,
    )
    if not row:
        raise HTTPException(status_code=404, detail="assist item not found")
    return {"dismissed": True}


@router.post("/{meeting_id}/summarize")
@limiter.limit("5/minute")
async def resummarize_capture(
    meeting_id: str,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """Re-run summarization — the recovery path for a meeting stuck in 'error'.

    Flips the row to 'processing' (only from a terminal 'error'/'done' state, so a
    still-recording meeting isn't disturbed) and spawns the summarizer. The
    per-meeting commitment dedupe keeps the retry idempotent.
    """
    user_id = current_user["id"]
    await _require_capture_enabled(user_id)
    await check_monthly_ai_budget(user_id, current_user.get("email"))
    row = await db.query_one(
        """
        UPDATE meetings
        SET status = 'processing', updated_at = NOW()
        WHERE id = $1 AND user_id = $2 AND status IN ('error', 'done')
        RETURNING id
        """,
        meeting_id, user_id,
    )
    if not row:
        raise HTTPException(
            status_code=404,
            detail="meeting not found or not in a re-summarizable state",
        )
    spawn(
        meeting_service.summarize_meeting(user_id, meeting_id),
        name="meeting_resummarize",
    )
    return {"meeting_id": meeting_id, "status": "processing"}


@router.delete("/{meeting_id}")
@limiter.limit("30/minute")
async def delete_capture_meeting(
    meeting_id: str,
    request: Request,
    current_user: dict = Depends(get_current_user),
):
    """Delete a capture meeting. Segments/summaries cascade; any sourced
    commitment keeps existing (source_meeting_id is set NULL by the FK)."""
    user_id = current_user["id"]
    await _require_capture_enabled(user_id)
    row = await db.query_one(
        "DELETE FROM meetings WHERE id = $1 AND user_id = $2 RETURNING id",
        meeting_id, user_id,
    )
    if not row:
        raise HTTPException(status_code=404, detail="meeting not found")
    return {"deleted": True}
