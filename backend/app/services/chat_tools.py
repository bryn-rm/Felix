"""
Tool definitions for the chat agent loop in _general_question.

Three tools, all scoped to a single user_id via the dispatcher closure:

  - search_emails(query, limit)        : ranked local search + live Gmail fallback
  - get_email(email_id)                : full row/body from local cache or Gmail
  - propose_calendar_event(...)        : record a calendar offer for the user to confirm

The model can only propose calendar events. Creating them is deterministic: see
the calendar proposal gate below.

The local email tables are the fast path. Gmail live search is the fallback when
the cache is incomplete, stale, or does not contain archived/older messages.
"""

from __future__ import annotations

import json
import logging
import re
import time
from datetime import datetime
from typing import Any, Awaitable, Callable
from uuid import UUID

from app import db
from googleapiclient.errors import HttpError

from app.middleware.auth import get_google_credentials
from app.services.calendar_service import CalendarService
from app.services.gmail_service import GmailService

logger = logging.getLogger(__name__)


# A turn confirms a calendar offer only if the WHOLE turn is a confirmation:
# an affirmation ("yes", "go ahead"), an action on the offer ("add both", "book
# it to my calendar"), or a selection ("the first one"), plus polite filler.
# Anything else ("okay, what's on tomorrow?", "yes but make it 3pm") is not a
# confirmation, so there is no negation list to keep in step.
_AFFIRM = (
    r"(?:yes|yep|yeah|yup|sure|ok|okay|please do|do it|go ahead|sounds good|"
    r"that works|perfect|confirm|confirmed|try again)"
)
_ORDINALS = {"first": 0, "second": 1, "third": 2, "fourth": 3, "fifth": 4, "last": -1,
             "1st": 0, "2nd": 1, "3rd": 2, "4th": 3, "5th": 4}
_ORDINAL = rf"(?:just )?(?:the )?(?:{'|'.join(_ORDINALS)})(?: one)?"
_PLURAL = r"(?:both|all|them|those|these|everything|both of them|all of them)"
_SINGULAR = r"(?:it|that|this|that one|this one|the event)"
_CALENDAR = r"(?:(?:to|in|on|into) (?:my |the )?calendar)"
_ACTION = (
    rf"(?:(?:add|book|schedule|create|put) (?:(?:{_PLURAL}|{_SINGULAR}|{_ORDINAL})(?: {_CALENDAR})?|{_CALENDAR})"
    rf"|{_ORDINAL}|{_PLURAL})"
)
_POLITE = r"(?:please|thanks|thank you|felix|great|cool|cheers)"
_CONFIRMATION_RE = re.compile(
    rf"^(?:{_POLITE} )*"
    rf"(?:{_AFFIRM}(?: (?:{_AFFIRM}|{_POLITE}))*(?: (?:and )?{_ACTION})?|{_ACTION})"
    rf"(?: {_POLITE})*$"
)
_PLURAL_WORD_RE = re.compile(r"\b(?:both|all|them|those|these|everything)\b")
_ORDINAL_WORD_RE = re.compile(rf"\b({'|'.join(_ORDINALS)})\b")

# Pending proposals expire after this so a stale row from yesterday can't be
# accidentally booked.
_PROPOSAL_TTL_SECONDS = 60 * 60  # 1 hour
_SEARCH_TERM_RE = re.compile(r"[a-z0-9@._+-]{2,}", re.IGNORECASE)

# Per-table free-text "haystacks". These MUST stay byte-for-byte identical to the
# expressions indexed in infra/migrations/014_email_search_indexes.sql — the GIN
# pg_trgm index is only used when the query's `LIKE` operand matches the indexed
# expression exactly. Searching with positive `haystack LIKE $pat` predicates (one
# per term, AND-ed) is what lets the planner pick a bitmap index scan.
#
# Built from IMMUTABLE pieces (COALESCE/|| for scalars, the felix_array_text
# wrapper for text[] recipients) because index expressions must be IMMUTABLE and
# CONCAT_WS / ARRAY_TO_STRING are only STABLE.
_INBOUND_HAYSTACK = (
    "LOWER(COALESCE(from_name, '') || ' ' || COALESCE(from_email, '') || ' ' || "
    "COALESCE(to_email, '') || ' ' || COALESCE(subject, '') || ' ' || "
    "COALESCE(snippet, '') || ' ' || COALESCE(body, ''))"
)
_SENT_HAYSTACK = (
    "LOWER(COALESCE(from_email, '') || ' ' || felix_array_text(to_emails) || ' ' || "
    "felix_array_text(to_names) || ' ' || COALESCE(subject, '') || ' ' || "
    "COALESCE(snippet, '') || ' ' || COALESCE(body, ''))"
)


def _like_escape(term: str) -> str:
    """Escape LIKE metacharacters so a search term matches literally.

    Postgres' default LIKE escape character is backslash, so escaped patterns
    work without an explicit ESCAPE clause.
    """
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


# Anthropic tool schemas — exposed to the model.
TOOLS: list[dict[str, Any]] = [
    {
        "name": "search_emails",
        "description": (
            "Search the user's emails by free-text query. Searches Felix's local inbound "
            "and sent-mail cache using tokenized matching, then falls back to live Gmail "
            "search when local results are weak or empty. Use this whenever the user asks "
            "about a specific email, sender, or topic. Results include source and mailbox; "
            "pass the returned id to get_email for full text."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Search terms — sender name, subject keywords, topic words.",
                },
                "limit": {
                    "type": "integer",
                    "description": "Max results to return (1-10). Default 5.",
                    "default": 5,
                },
            },
            "required": ["query"],
        },
    },
    {
        "name": "get_email",
        "description": (
            "Fetch the full body and metadata of a single email by its id. "
            "Use this after search_emails when you need the full text to answer a question "
            "or extract details for a calendar event."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "email_id": {
                    "type": "string",
                    "description": "The email id returned by search_emails.",
                },
            },
            "required": ["email_id"],
        },
    },
    {
        "name": "propose_calendar_event",
        "description": (
            "Prepare a calendar event as an internal pending offer. This does NOT write to "
            "the calendar and should not be described as staged, queued, or pending. After "
            "calling this, the app shows the event to the user and asks them to confirm; "
            "Felix adds it only if they do. Call it once per event."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Event title / summary."},
                "start_iso": {
                    "type": "string",
                    "description": "Start time as ISO 8601 local datetime, e.g. '2026-05-12T18:00:00'. No timezone suffix.",
                },
                "end_iso": {
                    "type": "string",
                    "description": "End time as ISO 8601 local datetime, e.g. '2026-05-12T19:00:00'. No timezone suffix.",
                },
                "timezone": {
                    "type": "string",
                    "description": "IANA timezone name, e.g. 'Europe/London'. Use the user's timezone given in the system context.",
                },
                "attendees": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Attendee email addresses (optional).",
                    "default": [],
                },
                "description": {
                    "type": "string",
                    "description": "Optional event description / notes.",
                    "default": "",
                },
            },
            "required": ["title", "start_iso", "end_iso", "timezone"],
        },
    },
]


# ---------------------------------------------------------------------------
# Executors
# ---------------------------------------------------------------------------

async def _search_emails(user_id: str, query: str, limit: int = 5) -> dict:
    started = time.perf_counter()
    limit = max(1, min(int(limit or 5), 10))
    raw_query = (query or "").strip()
    terms = _search_terms(raw_query)
    if not terms:
        logger.info(
            "chat_email_search user_id=%s query_empty=true limit=%d elapsed_ms=%d",
            user_id,
            limit,
            int((time.perf_counter() - started) * 1000),
        )
        return {"results": [], "note": "Empty query."}

    logger.info(
        "chat_email_search_start user_id=%s terms=%s limit=%d",
        user_id,
        terms,
        limit,
    )
    local_rows = await _search_local_email_cache(user_id, raw_query, terms, limit)
    live_results: list[dict] = []
    live_note: str | None = None

    # Only reach for live Gmail when the local cache turns up nothing. That
    # covers older/archived messages and rows missed by failed background sync,
    # without spending a Gmail round-trip (plus per-hit fetches) on every search
    # that already found matches locally.
    do_live = len(local_rows) == 0
    if do_live:
        try:
            live_results = await _search_gmail_live(
                user_id,
                raw_query=raw_query,
                terms=terms,
                limit=limit,
            )
        except Exception:
            logger.exception("Live Gmail search failed for user %s", user_id)
            live_note = "Live Gmail search failed; results only include Felix's local cache."

    results = _dedupe_search_results([*_format_local_results(local_rows), *live_results])[:limit]
    logger.info(
        "chat_email_search_done user_id=%s terms=%s local_count=%d gmail_attempted=%s gmail_count=%d result_count=%d elapsed_ms=%d",
        user_id,
        terms,
        len(local_rows),
        do_live,
        len(live_results),
        len(results),
        int((time.perf_counter() - started) * 1000),
    )
    notes = []
    if live_note:
        notes.append(live_note)
    elif live_results:
        notes.append("Included live Gmail results because Felix's local cache had no matches.")
    elif len(results) == 0:
        notes.append("No matches found in Felix's local cache or live Gmail search.")
    return {
        "results": results,
        "count": len(results),
        "searched": {
            "local_inbound": True,
            "local_sent": True,
            "gmail_live": do_live,
        },
        "note": " ".join(notes) if notes else None,
    }


def _search_terms(query: str) -> list[str]:
    # Keep sender-ish tokens intact, drop tiny filler words, cap for query cost.
    stop = {
        "a", "an", "are", "about", "and", "any", "did", "do", "does", "email",
        "emails", "find", "for", "from", "get", "got", "have", "in", "is",
        "me", "message", "messages", "my", "of", "on", "show", "that", "the",
        "there", "to", "was", "were", "with",
    }
    seen: set[str] = set()
    terms: list[str] = []
    for match in _SEARCH_TERM_RE.finditer(query.lower()):
        term = match.group(0).strip("._+-")
        if len(term) < 2 or term in stop or term in seen:
            continue
        seen.add(term)
        terms.append(term)
        if len(terms) >= 8:
            break
    return terms


async def _search_local_email_cache(
    user_id: str,
    raw_query: str,
    terms: list[str],
    limit: int,
) -> list[dict]:
    """Rank-search the inbound + sent caches with one positive LIKE per term.

    The query is assembled in Python so each term contributes its own
    `haystack LIKE $pat` predicate (AND-ed). Positive LIKE against the exact
    indexed expression is what lets Postgres pick the pg_trgm GIN bitmap index;
    the previous `NOT EXISTS … NOT LIKE` anti-join could not use the index and
    forced a per-user sequential scan.

    Only the *structure* (column expressions and `$n` placeholders derived from
    integer ranges) is interpolated — every search term flows through a bound
    parameter, so there is no SQL-injection surface.
    """
    if not terms:
        return []

    patterns = ["%" + _like_escape(t) + "%" for t in terms]
    # $1 = user_id; $2..$(n+1) = LIKE patterns; $(n+2) = limit.
    term_params = [f"${i}" for i in range(2, 2 + len(patterns))]
    limit_param = f"${2 + len(patterns)}"

    # The rank is computed in the OUTER query, against columns that physically
    # exist in the `combined` subquery (subj_l / sender_l / body_l / sort_at).
    # It must not be computed inside the UNION branches: there `sort_at` is only
    # a same-level SELECT alias (`received_at AS sort_at`), which Postgres cannot
    # resolve in a sibling expression — that raised UndefinedColumnError. Each
    # branch instead materialises its own lowercased haystacks as real columns
    # so the single outer rank expression works uniformly across both sources.
    def _rank_expr() -> str:
        parts: list[str] = []
        for p in term_params:
            parts.append(f"(CASE WHEN sender_l LIKE {p} THEN 20 ELSE 0 END)")
            parts.append(f"(CASE WHEN subj_l LIKE {p} THEN 16 ELSE 0 END)")
            parts.append(f"(CASE WHEN body_l LIKE {p} THEN 4 ELSE 0 END)")
        parts.append("(CASE WHEN sort_at > NOW() - INTERVAL '30 days' THEN 5 ELSE 0 END)")
        # Bonus when every term lands in the subject or sender — rewards a
        # focused sender/subject hit over scattered body mentions.
        all_focus = " AND ".join(
            f"(subj_l LIKE {p} OR sender_l LIKE {p})" for p in term_params
        )
        parts.append(f"(CASE WHEN {all_focus} THEN 25 ELSE 0 END)")
        return " + ".join(parts)

    where_inbound = " AND ".join(f"{_INBOUND_HAYSTACK} LIKE {p}" for p in term_params)
    where_sent = " AND ".join(f"{_SENT_HAYSTACK} LIKE {p}" for p in term_params)

    inbound_subject_l = "LOWER(COALESCE(subject, ''))"
    inbound_sender_l = "LOWER(CONCAT_WS(' ', from_name, from_email))"
    inbound_body_l = "LOWER(COALESCE(body, ''))"
    sent_subject_l = "LOWER(COALESCE(subject, ''))"
    sent_sender_l = (
        "LOWER(CONCAT_WS(' ', from_email, ARRAY_TO_STRING(to_emails, ' '), "
        "ARRAY_TO_STRING(to_names, ' ')))"
    )
    sent_body_l = "LOWER(COALESCE(body, ''))"

    sql = f"""
        SELECT mailbox, id, from_name, from_email, to_email, to_emails,
               subject, snippet, sort_at, category, thread_id,
               ({_rank_expr()}) AS rank
        FROM (
            SELECT
                'inbound'::text AS mailbox,
                id, from_name, from_email, to_email,
                NULL::text[] AS to_emails,
                subject, snippet,
                received_at AS sort_at,
                category, thread_id,
                {inbound_subject_l} AS subj_l,
                {inbound_sender_l} AS sender_l,
                {inbound_body_l} AS body_l
            FROM emails
            WHERE user_id = $1 AND {where_inbound}

            UNION ALL

            SELECT
                'sent'::text AS mailbox,
                id,
                NULL::text AS from_name,
                from_email,
                NULL::text AS to_email,
                to_emails,
                subject, snippet,
                sent_at AS sort_at,
                NULL::text AS category, thread_id,
                {sent_subject_l} AS subj_l,
                {sent_sender_l} AS sender_l,
                {sent_body_l} AS body_l
            FROM sent_emails
            WHERE user_id = $1 AND {where_sent}
        ) combined
        ORDER BY rank DESC, sort_at DESC NULLS LAST
        LIMIT {limit_param}
    """
    try:
        return await db.query(sql, user_id, *patterns, limit)
    except Exception:
        # Fail soft: a DB outage or schema drift must not crash the chat tool
        # path. Log and return nothing so the caller falls back to live Gmail.
        logger.warning(
            "Local email cache search failed for user %s; returning no local results",
            user_id,
            exc_info=True,
        )
        return []


def _format_local_results(rows: list[dict]) -> list[dict]:
    return [
        {
            "id": f"sent:{r.get('id')}" if r.get("mailbox") == "sent" else r.get("id"),
            "source": "local_cache",
            "mailbox": r.get("mailbox"),
            "from_name": r.get("from_name"),
            "from_email": r.get("from_email"),
            "to_email": r.get("to_email"),
            "to_emails": r.get("to_emails"),
            "subject": r.get("subject"),
            "snippet": r.get("snippet"),
            "received_at": r.get("sort_at").isoformat() if r.get("sort_at") else None,
            "category": r.get("category"),
            "thread_id": r.get("thread_id"),
            "rank": r.get("rank"),
        }
        for r in rows
    ]


async def _search_gmail_live(
    user_id: str,
    *,
    raw_query: str,
    terms: list[str],
    limit: int,
) -> list[dict]:
    if limit <= 0:
        return []
    creds = await get_google_credentials(user_id)
    gmail = GmailService(creds)
    gmail_query = " ".join(terms) or raw_query
    messages = await gmail.search_messages(gmail_query, max_results=limit)
    results = []
    for msg in messages:
        labels = set(msg.get("labels") or [])
        mailbox = "sent" if "SENT" in labels else "inbound"
        results.append({
            "id": f"gmail:{msg.get('id')}",
            "source": "gmail_live",
            "mailbox": mailbox,
            "from_name": msg.get("from_name"),
            "from_email": msg.get("from_email"),
            "to_email": msg.get("to"),
            "subject": msg.get("subject"),
            "snippet": msg.get("snippet"),
            "received_at": msg.get("received_at").isoformat() if msg.get("received_at") else None,
            "category": None,
            "thread_id": msg.get("thread_id"),
        })
    return results


def _dedupe_search_results(results: list[dict]) -> list[dict]:
    seen: set[str] = set()
    deduped: list[dict] = []
    for result in results:
        raw_id = str(result.get("id") or "")
        key = raw_id.split(":", 1)[-1]
        if key in seen:
            continue
        seen.add(key)
        deduped.append(result)
    return deduped


async def _get_email(user_id: str, email_id: str) -> dict:
    if not email_id:
        return {"error": "Missing email_id."}
    if email_id.startswith("gmail:"):
        return await _get_gmail_email(user_id, email_id.removeprefix("gmail:"))
    if email_id.startswith("sent:"):
        return await _get_sent_email(user_id, email_id.removeprefix("sent:"))

    row = await db.query_one(
        """
        SELECT id, from_name, from_email, to_email, subject, body, snippet,
               received_at, category, topic, thread_id
        FROM emails
        WHERE user_id = $1 AND id = $2
        """,
        user_id, email_id,
    )
    if not row:
        return {"error": f"No email found with id {email_id}."}

    body = (row.get("body") or "").strip()
    # Cap body for the LLM so a single long message doesn't blow the context window.
    if len(body) > 8000:
        body = body[:8000] + "\n…[truncated]"

    return {
        "id": row.get("id"),
        "from_name": row.get("from_name"),
        "from_email": row.get("from_email"),
        "to_email": row.get("to_email"),
        "subject": row.get("subject"),
        "body": body,
        "received_at": row.get("received_at").isoformat() if row.get("received_at") else None,
        "category": row.get("category"),
        "topic": row.get("topic"),
        "thread_id": row.get("thread_id"),
    }


async def _get_sent_email(user_id: str, email_id: str) -> dict:
    row = await db.query_one(
        """
        SELECT id, from_email, to_emails, to_names, subject, body, snippet,
               sent_at, thread_id
        FROM sent_emails
        WHERE user_id = $1 AND id = $2
        """,
        user_id, email_id,
    )
    if not row:
        return {"error": f"No sent email found with id {email_id}."}

    body = (row.get("body") or "").strip()
    if len(body) > 8000:
        body = body[:8000] + "\n…[truncated]"

    return {
        "id": f"sent:{row.get('id')}",
        "source": "local_cache",
        "mailbox": "sent",
        "from_email": row.get("from_email"),
        "to_emails": row.get("to_emails"),
        "to_names": row.get("to_names"),
        "subject": row.get("subject"),
        "body": body,
        "sent_at": row.get("sent_at").isoformat() if row.get("sent_at") else None,
        "thread_id": row.get("thread_id"),
    }


async def _get_gmail_email(user_id: str, email_id: str) -> dict:
    try:
        creds = await get_google_credentials(user_id)
        gmail = GmailService(creds)
        msg = await gmail.get_message(email_id)
    except Exception:
        logger.exception("Live Gmail get failed for user %s message %s", user_id, email_id)
        return {"error": "Could not fetch that message from Gmail."}

    body = (msg.get("body") or "").strip()
    if len(body) > 8000:
        body = body[:8000] + "\n…[truncated]"
    labels = set(msg.get("labels") or [])
    return {
        "id": f"gmail:{msg.get('id')}",
        "source": "gmail_live",
        "mailbox": "sent" if "SENT" in labels else "inbound",
        "from_name": msg.get("from_name"),
        "from_email": msg.get("from_email"),
        "to_email": msg.get("to"),
        "subject": msg.get("subject"),
        "body": body,
        "received_at": msg.get("received_at").isoformat() if msg.get("received_at") else None,
        "thread_id": msg.get("thread_id"),
    }


# ---------------------------------------------------------------------------
# Calendar proposal gate
#
# Calendar writes are two-step. The agent or the direct scheduler proposes; only
# a deterministic confirmation of the offer the user was just shown creates
# anything. The model never creates events.
#
#   • Each proposal belongs to one conversation (a chat page or a voice
#     connection) and one batch (the assistant reply that displayed it).
#   • Only the latest live batch in a conversation is confirmable, and only by
#     the next user turn: any other turn supersedes it.
#   • The text that offers a batch is rendered here from the stored payloads, so
#     the user confirms exactly what will be written, inferred details included.
#   • Selections ("the first one") index the live offers in the order they were
#     last listed. A singular "yes" with several live offers asks which.
#   • Creation claims each row atomically before calling Google and inserts it
#     under a deterministic event id, so concurrent confirmations, timeout
#     retries and a crash mid-insert cannot create the same event twice.
# ---------------------------------------------------------------------------

_MAX_PROPOSALS_PER_BATCH = 5  # one per ordinal the grammar accepts, first..fifth
# Longer than the worst case of one insert under execute_with_backoff
# (4 attempts × 25s plus 2+4+8s of back-off), so a live claim is never stolen.
_CLAIM_LEASE_SECONDS = 180


def _parse_confirmation(text: str) -> str | int | None:
    """Classify a user turn: "all", "any" (unspecified), an index, or None."""
    if not text or "?" in text:
        return None
    normalized = re.sub(r"[,.!;:]+", " ", text.lower().replace("\u2019", "'"))
    normalized = " ".join(normalized.split())
    if not _CONFIRMATION_RE.fullmatch(normalized):
        return None
    ordinal = _ORDINAL_WORD_RE.search(normalized)
    if ordinal:
        return _ORDINALS[ordinal.group(1)]
    if _PLURAL_WORD_RE.search(normalized):
        return "all"
    return "any"


async def _propose_calendar_event(
    user_id: str,
    conversation_id: str | None,
    batch_id: str,
    title: str,
    start_iso: str,
    end_iso: str,
    timezone: str,
    attendees: list[str] | None = None,
    description: str = "",
) -> dict:
    if not conversation_id:
        return {"error": "Calendar booking isn't available in this conversation."}
    if not (title and start_iso and end_iso and timezone):
        return {"error": "title, start_iso, end_iso, and timezone are all required."}
    cleaned_attendees = [a.strip() for a in (attendees or []) if a and "@" in a]
    payload = {
        "title": title,
        "start_iso": start_iso,
        "end_iso": end_iso,
        "timezone": timezone,
        "attendees": cleaned_attendees,
        "description": description or "",
    }
    # One agent run proposes sequentially, so these batch checks see every
    # earlier offer of the same reply: an identical offer is not repeated, and
    # a reply lists at most as many offers as the user can select by ordinal.
    batch_rows = await db.query(
        "SELECT payload FROM pending_calendar_proposals "
        "WHERE user_id = $1 AND conversation_id = $2 AND batch_id = $3::uuid",
        user_id, conversation_id, batch_id,
    )
    if any(_row_payload(row) == payload for row in batch_rows):
        return {"proposed": True, "event": payload, "note": "Already offered in this reply."}
    if len(batch_rows) >= _MAX_PROPOSALS_PER_BATCH:
        return {"error": f"Offer at most {_MAX_PROPOSALS_PER_BATCH} events at a time."}
    await db.execute(
        """
        INSERT INTO pending_calendar_proposals
            (user_id, conversation_id, batch_id, payload, status, created_at, updated_at)
        VALUES ($1, $2, $3::uuid, $4::jsonb, 'pending', NOW(), NOW())
        """,
        user_id, conversation_id, batch_id, payload,
    )
    return {
        "proposed": True,
        "event": payload,
        "note": (
            "The app will list this event for the user and ask them to confirm. In your "
            "reply, do not repeat the event details and do not ask for confirmation. Do not "
            "mention staging, queuing, pending offers, or this internal tool."
        ),
    }


def _row_payload(row: dict[str, Any]) -> dict[str, Any]:
    # Rows written before migration 027 hold a JSON-encoded string.
    payload = row["payload"]
    if isinstance(payload, str):
        return json.loads(payload)
    return payload


def _format_event_when(start: str | None) -> str:
    if not start:
        return ""
    try:
        dt = datetime.fromisoformat(start.replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return ""
    return f" on {dt.strftime('%A %d %b')} at {_format_clock(dt)}"


def _format_clock(dt: datetime) -> str:
    minute = "" if dt.minute == 0 else f":{dt.minute:02d}"
    hour = dt.hour % 12 or 12
    suffix = "am" if dt.hour < 12 else "pm"
    return f"{hour}{minute}{suffix}"


def _describe_proposal(payload: dict[str, Any]) -> str:
    """Title, day, start-end and attendees, as they will be written."""
    text = payload.get("title") or "an event"
    try:
        start = datetime.fromisoformat(payload["start_iso"].replace("Z", "+00:00"))
        end = datetime.fromisoformat(payload["end_iso"].replace("Z", "+00:00"))
        text += f" on {start.strftime('%A %d %b')}, {_format_clock(start)} to {_format_clock(end)}"
    except (KeyError, TypeError, ValueError):
        pass
    attendees = payload.get("attendees") or []
    if attendees:
        text += f", inviting {', '.join(attendees)}"
    return text


_ORDINAL_LABELS = ["First", "Second", "Third", "Fourth", "Fifth"]


def _format_offer(rows: list[dict[str, Any]], *, asking_which: bool = False) -> str:
    if len(rows) == 1:
        return f"Want me to add {_describe_proposal(_row_payload(rows[0]))} to your calendar?"
    listed = " ".join(
        f"{_ORDINAL_LABELS[i]}, {_describe_proposal(_row_payload(row))}."
        for i, row in enumerate(rows)
    )
    lead = "Which should I add?" if asking_which else "Want me to add these to your calendar?"
    every = "both" if len(rows) == 2 else "all"
    return f"{lead} {listed} Say '{every}', or pick one, like 'the first'."


def _format_created_event_message(created_events: list[dict[str, Any]]) -> str:
    if len(created_events) == 1:
        event = created_events[0]
        title = event.get("title") or "that event"
        return f"Done, I added {title} to your calendar{_format_event_when(event.get('start'))}."

    parts = []
    for event in created_events[:3]:
        title = event.get("title") or "that event"
        parts.append(f"{title}{_format_event_when(event.get('start'))}")
    suffix = "" if len(created_events) <= 3 else f", and {len(created_events) - 3} more"
    return f"Done, I added {len(created_events)} events to your calendar: {'; '.join(parts)}{suffix}."


def _titles(payloads: list[dict[str, Any]]) -> str:
    return " and ".join(p.get("title") or "that event" for p in payloads)


async def _live_batch(
    user_id: str, conversation_id: str, batch_id: str | None = None,
) -> list[dict[str, Any]]:
    """Live (pending/creating) offers of one batch, in listing order.

    Without batch_id: the conversation's latest batch that still has a live,
    unexpired offer.
    """
    batch_filter = (
        "batch_id = $3::uuid"
        if batch_id else
        f"""batch_id = (
                SELECT batch_id FROM pending_calendar_proposals
                WHERE user_id = $1 AND conversation_id = $2
                  AND status IN ('pending', 'creating')
                  AND created_at > NOW() - INTERVAL '{_PROPOSAL_TTL_SECONDS} seconds'
                ORDER BY created_at DESC
                LIMIT 1
            )"""
    )
    return await db.query(
        f"""
        SELECT id, payload, status
        FROM pending_calendar_proposals
        WHERE user_id = $1 AND conversation_id = $2
          AND {batch_filter}
          AND status IN ('pending', 'creating')
          AND created_at > NOW() - INTERVAL '{_PROPOSAL_TTL_SECONDS} seconds'
        ORDER BY created_at, id
        """,
        *((user_id, conversation_id, batch_id) if batch_id else (user_id, conversation_id)),
    )


async def calendar_offer(user_id: str, conversation_id: str | None, batch_id: str) -> str | None:
    """The deterministic offer text for a batch proposed this turn, if any."""
    if not conversation_id:
        return None
    rows = await _live_batch(user_id, conversation_id, batch_id)
    return _format_offer(rows) if rows else None


async def handle_pending_calendar_turn(
    user_id: str, conversation_id: str | None, text: str,
) -> str | None:
    """Resolve a user turn against the conversation's live calendar offer.

    Runs before any other routing of the turn. Returns the reply when the turn
    confirms (or must clarify) the offer. Otherwise supersedes the offer, so it
    can never be confirmed later, and returns None.
    """
    if not conversation_id:
        return None
    rows = await _live_batch(user_id, conversation_id)
    if not rows:
        return None
    choice = _parse_confirmation(text)
    if choice is None:
        await db.execute(
            "UPDATE pending_calendar_proposals SET status = 'superseded', updated_at = NOW() "
            "WHERE user_id = $1 AND conversation_id = $2 AND status = 'pending'",
            user_id, conversation_id,
        )
        return None
    if choice == "all":
        targets = rows
    elif choice == "any":
        if len(rows) > 1:
            return _format_offer(rows, asking_which=True)
        targets = rows
    else:
        if not -len(rows) <= choice < len(rows):
            return _format_offer(rows, asking_which=True)
        targets = [rows[choice]]
    return await _create_proposals(user_id, conversation_id, targets)


def _provider_event_id(proposal_id: Any) -> str:
    """Google event ids are base32hex (0-9, a-v), 5-1024 chars: a UUID's hex is."""
    return UUID(str(proposal_id)).hex


async def _insert_idempotently(cal: CalendarService, proposal_id: Any, payload: dict) -> dict:
    event_id = _provider_event_id(proposal_id)
    event_body: dict[str, Any] = {
        "id": event_id,
        "summary": payload["title"],
        "start": {"dateTime": payload["start_iso"], "timeZone": payload["timezone"]},
        "end":   {"dateTime": payload["end_iso"],   "timeZone": payload["timezone"]},
    }
    if payload.get("description"):
        event_body["description"] = payload["description"]
    if payload.get("attendees"):
        event_body["attendees"] = [{"email": a} for a in payload["attendees"]]
    try:
        return await cal.create_event(event_body, user_timezone=payload["timezone"])
    except HttpError as e:
        if getattr(getattr(e, "resp", None), "status", None) != 409:
            raise
    # 409: the id already exists, so an earlier attempt landed (a timed-out
    # insert the wrapper retried, or a claim whose process died). Reconcile
    # with that event instead of inserting again.
    return await cal.get_event(event_id)


async def _create_proposals(
    user_id: str, conversation_id: str, rows: list[dict[str, Any]],
) -> str:
    try:
        creds = await get_google_credentials(user_id)
    except Exception:
        return "I can't access your calendar right now. Reconnect Google in Settings and try again."

    # Claim before any provider call. A row another confirmation is creating
    # stays with it until its lease lapses; after that it is re-claimed and
    # reconciled through its deterministic event id.
    claimed = await db.query(
        f"""
        UPDATE pending_calendar_proposals
        SET status = 'creating', claimed_at = NOW(), updated_at = NOW()
        WHERE user_id = $1 AND conversation_id = $2 AND id = ANY($3::uuid[])
          AND (status = 'pending'
               OR (status = 'creating'
                   AND claimed_at < NOW() - INTERVAL '{_CLAIM_LEASE_SECONDS} seconds'))
        RETURNING id, payload
        """,
        user_id, conversation_id, [row["id"] for row in rows],
    )
    claimed_by_id = {str(row["id"]): row for row in claimed}
    busy = [_row_payload(row) for row in rows if str(row["id"]) not in claimed_by_id]

    cal = CalendarService(creds)
    created: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []
    for row in rows:
        mine = claimed_by_id.get(str(row["id"]))
        if mine is None:
            continue
        payload = _row_payload(mine)
        try:
            event = await _insert_idempotently(cal, mine["id"], payload)
        except Exception as e:
            logger.exception("calendar proposal %s create failed for user %s", mine["id"], user_id)
            # Release the claim so confirming again retries the same event id.
            await db.execute(
                "UPDATE pending_calendar_proposals "
                "SET status = 'pending', claimed_at = NULL, last_error = $3, updated_at = NOW() "
                "WHERE id = $1 AND user_id = $2 AND status = 'creating'",
                mine["id"], user_id, type(e).__name__,
            )
            failed.append(payload)
            continue
        outcome = {
            "id": event.get("id"),
            "title": event.get("title") or payload["title"],
            "start": event.get("start") or payload["start_iso"],
            "end": event.get("end") or payload["end_iso"],
            "html_link": event.get("html_link"),
        }
        await db.execute(
            "UPDATE pending_calendar_proposals "
            "SET status = 'created', created_event = $3::jsonb, last_error = NULL, updated_at = NOW() "
            "WHERE id = $1 AND user_id = $2 AND status = 'creating'",
            mine["id"], user_id, outcome,
        )
        created.append(outcome)

    parts: list[str] = []
    if created:
        parts.append(_format_created_event_message(created))
    if busy:
        parts.append(f"I'm already adding {_titles(busy)}.")
    if failed:
        retry = "yes" if len(failed) == 1 else ("both" if len(failed) == 2 else "all")
        parts.append(f"I couldn't add {_titles(failed)}. Say '{retry}' to try again.")
    return " ".join(parts)


# ---------------------------------------------------------------------------
# Dispatcher factory
# ---------------------------------------------------------------------------

def make_dispatcher(
    user_id: str,
    *,
    conversation_id: str | None,
    batch_id: str,
) -> Callable[[str, dict], Awaitable[str]]:
    """
    Return an async dispatch(name, args) function bound to a specific user_id.

    Calendar proposals made in this agent run are recorded in `batch_id`, the
    reply that will display them, within `conversation_id`.

    The returned callable always yields a JSON-serializable string suitable for a
    tool_result content block.
    """

    async def dispatch(name: str, args: dict) -> str:
        args = args or {}
        try:
            if name == "search_emails":
                result = await _search_emails(
                    user_id,
                    query=args.get("query", ""),
                    limit=args.get("limit", 5),
                )
            elif name == "get_email":
                result = await _get_email(user_id, email_id=args.get("email_id", ""))
            elif name == "propose_calendar_event":
                result = await _propose_calendar_event(
                    user_id,
                    conversation_id,
                    batch_id,
                    title=args.get("title", ""),
                    start_iso=args.get("start_iso", ""),
                    end_iso=args.get("end_iso", ""),
                    timezone=args.get("timezone", ""),
                    attendees=args.get("attendees") or [],
                    description=args.get("description", ""),
                )
            else:
                result = {"error": f"Unknown tool: {name}"}
        except Exception as e:
            logger.exception("Tool '%s' raised for user %s", name, user_id)
            result = {"error": f"Tool '{name}' failed: {type(e).__name__}"}

        return json.dumps(result, default=str)

    return dispatch
