"""Calendar offers: deterministic confirmation and exactly-once creation.

Confirmation must bind to the offer the user was shown, in the conversation
that showed it, and creation must survive concurrent confirmations, provider
timeouts and crashes without writing an event twice.

The PostgreSQL tests need PROJECT_TEST_DATABASE_URL (a disposable admin
connection); each creates and drops its own database. Google Calendar is a
fake behind the real CalendarService, so the retry wrapper, the 409 path and
event parsing all run for real.
"""

import asyncio
import json
import os
import threading
import time
from pathlib import Path
from unittest.mock import AsyncMock, patch
from urllib.parse import urlsplit, urlunsplit
from uuid import UUID, uuid4

import asyncpg
import httplib2
import pytest
from googleapiclient.errors import HttpError

from app import db
from app.services import chat_tools, google_api
from app.services.calendar_service import CalendarService
from app.services.chat_tools import (
    TOOLS,
    _parse_confirmation,
    _propose_calendar_event,
    calendar_offer,
    handle_pending_calendar_turn,
    make_dispatcher,
)
from app.services.voice_router import _schedule_meeting, route_intent

ROOT = Path(__file__).resolve().parents[2]
MIGRATION = ROOT / "infra/migrations/027_calendar_proposal_confirmation.sql"
USER = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"
CONV = "conv-a"


# ---------------------------------------------------------------------------
# Confirmation grammar (no database)
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("text, expected", [
    ("yes", "any"),
    ("Yes please.", "any"),
    ("yes, add it", "any"),
    ("yeah go ahead", "any"),
    ("okay thanks", "any"),
    ("Sounds good!", "any"),
    ("add it to my calendar please", "any"),
    ("go ahead and book it", "any"),
    ("try again", "any"),
    ("add both", "all"),
    ("yes add both to my calendar", "all"),
    ("book them", "all"),
    ("both please", "all"),
    ("all of them", "all"),
    ("the first one", 0),
    ("just the second", 1),
    ("add the first one to my calendar", 0),
    ("yes the last one", -1),
    ("the third", 2),
])
def test_whole_turn_confirmations(text, expected):
    assert _parse_confirmation(text) == expected


@pytest.mark.parametrize("text", [
    "Okay, what's on tomorrow?",
    "ok what's on tomorrow",
    "yes but make it 3pm",
    "add Sam to it",
    "sure, and also email Bob",
    "add it next week instead",
    "no",
    "don't add it",
    "not the first one",
    "nah",
    "is that right?",
    "okay so what did Priya say",
    "",
])
def test_anything_else_is_not_a_confirmation(text):
    assert _parse_confirmation(text) is None


def test_model_cannot_create_events():
    assert [tool["name"] for tool in TOOLS] == ["search_emails", "get_email", "propose_calendar_event"]


async def test_proposals_need_a_conversation():
    result = await _propose_calendar_event(
        USER, None, str(uuid4()),
        title="Lunch", start_iso="2026-05-12T12:00:00", end_iso="2026-05-12T13:00:00",
        timezone="Europe/London",
    )
    assert "error" in result


# ---------------------------------------------------------------------------
# Fake Google Calendar behind the real CalendarService
# ---------------------------------------------------------------------------

def _http_error(status: int) -> HttpError:
    return HttpError(httplib2.Response({"status": status}), b'{"error": "fake"}')


class FakeGoogle:
    """Thread-safe event store enforcing Google's per-calendar id uniqueness."""

    def __init__(self):
        self.events: dict[str, dict] = {}
        self.insert_calls = 0
        self.lose_next_response = False   # store the event, then fail the call
        self.stall_next_response = 0.0    # store the event, then stall (timeout)
        self.reject_titles: set[str] = set()
        self._lock = threading.Lock()

    def insert(self, body: dict) -> dict:
        with self._lock:
            self.insert_calls += 1
            if body["id"] in self.events:
                raise _http_error(409)
            if body["summary"] in self.reject_titles:
                raise _http_error(400)
            self.events[body["id"]] = body
            lose, self.lose_next_response = self.lose_next_response, False
            stall, self.stall_next_response = self.stall_next_response, 0.0
        if lose:
            raise _http_error(503)
        if stall:
            time.sleep(stall)
        return body

    def get(self, event_id: str) -> dict:
        with self._lock:
            if event_id not in self.events:
                raise _http_error(404)
            return self.events[event_id]

    def titles(self) -> list[str]:
        return sorted(e["summary"] for e in self.events.values())


class _Request:
    def __init__(self, fn):
        self._fn = fn

    def execute(self):
        return self._fn()


class _Events:
    def __init__(self, google: FakeGoogle):
        self._google = google

    def insert(self, calendarId, body, sendUpdates):
        return _Request(lambda: self._google.insert(body))

    def get(self, calendarId, eventId):
        return _Request(lambda: self._google.get(eventId))


class _Service:
    def __init__(self, google: FakeGoogle):
        self._events = _Events(google)

    def events(self):
        return self._events


@pytest.fixture
def google(monkeypatch):
    fake = FakeGoogle()

    def calendar_service(_creds):
        cal = CalendarService.__new__(CalendarService)
        cal.service = _Service(fake)
        return cal

    monkeypatch.setattr(chat_tools, "CalendarService", calendar_service)
    monkeypatch.setattr(chat_tools, "get_google_credentials", AsyncMock(return_value=object()))
    return fake


# ---------------------------------------------------------------------------
# PostgreSQL
# ---------------------------------------------------------------------------

BOOTSTRAP = """
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT current_setting('request.jwt.claim.role', true) $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
"""


@pytest.fixture
async def calendar_db(monkeypatch, request):
    url = os.environ.get("PROJECT_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Set PROJECT_TEST_DATABASE_URL for PostgreSQL calendar confirmation tests")
    admin = await asyncpg.connect(url)
    name = "felix_calendar_test_" + uuid4().hex
    await admin.execute(f'CREATE DATABASE "{name}"')
    test_url = urlunsplit(urlsplit(url)._replace(path="/" + name))
    conn = await asyncpg.connect(test_url)
    pool = None
    legacy_id = None
    try:
        await db._init_connection(conn)
        await conn.execute(BOOTSTRAP)
        await conn.execute((ROOT / "infra/schema.sql").read_text())
        for path in sorted((ROOT / "infra/migrations").glob("*.sql")):
            if path.name < MIGRATION.name:
                await conn.execute(path.read_text())
        for user_id in (USER, OTHER):
            await conn.execute("INSERT INTO auth.users (id) VALUES ($1)", UUID(user_id))
        if getattr(request, "param", "fresh") == "upgrade":
            # A pre-027 offer: never bound to a conversation.
            legacy_id = await conn.fetchval(
                "INSERT INTO pending_calendar_proposals (user_id, payload) "
                "VALUES ($1, '{\"title\": \"Legacy\"}'::jsonb) RETURNING id", UUID(USER),
            )
        await conn.execute(MIGRATION.read_text())
        pool = await asyncpg.create_pool(test_url, min_size=2, max_size=5, init=db._init_connection)
        monkeypatch.setattr(db, "_pool", pool)
        yield {"conn": conn, "legacy_id": legacy_id}
    finally:
        if pool:
            await pool.close()
        await conn.close()
        await admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
        await admin.close()


async def _offer(*titles: str, user: str = USER, conversation: str = CONV) -> str:
    """Propose one batch, as one assistant reply would, and return its offer text."""
    batch = str(uuid4())
    for i, title in enumerate(titles):
        result = await _propose_calendar_event(
            user, conversation, batch,
            title=title,
            start_iso=f"2026-05-1{2 + i}T10:00:00", end_iso=f"2026-05-1{2 + i}T11:00:00",
            timezone="Europe/London",
            attendees=["sam@example.com"],
        )
        assert result.get("proposed"), result
    return await calendar_offer(user, conversation, batch)


async def _statuses(conn) -> dict[str, str]:
    rows = await conn.fetch("SELECT payload->>'title' AS title, status FROM pending_calendar_proposals")
    return {row["title"]: row["status"] for row in rows}


# --- Issue 1: confirmation binds to the displayed offer --------------------

async def test_offer_lists_the_resolved_event_and_yes_creates_it_once(calendar_db, google):
    offer = await _offer("Tennis")
    assert offer == (
        "Want me to add Tennis on Tuesday 12 May, 10am to 11am, inviting sam@example.com "
        "to your calendar?"
    )

    reply = await handle_pending_calendar_turn(USER, CONV, "yes please")

    assert reply == "Done, I added Tennis to your calendar on Tuesday 12 May at 10am."
    assert google.titles() == ["Tennis"]
    assert await _statuses(calendar_db["conn"]) == {"Tennis": "created"}
    # The offer is spent: another "yes" no longer refers to anything.
    assert await handle_pending_calendar_turn(USER, CONV, "yes") is None
    assert google.insert_calls == 1


async def test_a_question_starting_with_okay_supersedes_instead_of_booking(calendar_db, google):
    await _offer("Tennis")

    assert await handle_pending_calendar_turn(USER, CONV, "Okay, what's on tomorrow?") is None
    assert await handle_pending_calendar_turn(USER, CONV, "yes") is None

    assert google.events == {}
    assert await _statuses(calendar_db["conn"]) == {"Tennis": "superseded"}


async def test_a_second_tab_cannot_confirm_this_tabs_offer(calendar_db, google):
    await _offer("Tennis")

    assert await handle_pending_calendar_turn(USER, "conv-b", "yes") is None

    assert google.events == {}
    assert await _statuses(calendar_db["conn"]) == {"Tennis": "pending"}


async def test_another_user_cannot_confirm_with_the_same_conversation_id(calendar_db, google):
    await _offer("Tennis")

    assert await handle_pending_calendar_turn(OTHER, CONV, "yes") is None

    assert google.events == {}
    assert await _statuses(calendar_db["conn"]) == {"Tennis": "pending"}


async def test_singular_yes_with_two_offers_asks_which_and_creates_nothing(calendar_db, google):
    offer = await _offer("Tennis", "Dinner")
    assert offer.startswith("Want me to add these to your calendar? First, Tennis")
    assert "Second, Dinner" in offer and offer.endswith("Say 'both', or pick one, like 'the first'.")

    reply = await handle_pending_calendar_turn(USER, CONV, "yes, add it")

    assert reply.startswith("Which should I add? First, Tennis")
    assert google.events == {}

    # The clarification keeps the offer live: a selection now creates only it.
    reply = await handle_pending_calendar_turn(USER, CONV, "the second one")
    assert reply == "Done, I added Dinner to your calendar on Wednesday 13 May at 10am."
    assert google.titles() == ["Dinner"]
    assert await _statuses(calendar_db["conn"]) == {"Tennis": "pending", "Dinner": "created"}


async def test_plural_confirmation_creates_the_whole_displayed_batch(calendar_db, google):
    await _offer("Tennis", "Dinner")

    reply = await handle_pending_calendar_turn(USER, CONV, "add both")

    assert reply.startswith("Done, I added 2 events to your calendar")
    assert google.titles() == ["Dinner", "Tennis"]


async def test_only_the_latest_reply_is_confirmable(calendar_db, google):
    await _offer("Tennis")
    # The conversation moves on and a later reply offers something else.
    assert await handle_pending_calendar_turn(USER, CONV, "actually, find me a dinner slot") is None
    await _offer("Dinner")

    await handle_pending_calendar_turn(USER, CONV, "add both")

    assert google.titles() == ["Dinner"]


async def test_route_intent_resolves_offers_from_the_users_words_not_the_intent(calendar_db, google):
    await _offer("Tennis")
    # A parsed intent that paraphrases the turn into a confirmation is ignored.
    intent = {"intent": "general_question", "raw_transcript": "yes"}
    with patch("app.services.voice_router._general_question", new=AsyncMock(return_value="Tomorrow is clear.")):
        reply = await route_intent(
            intent, USER, None, "Test",
            transcript="Okay, what's on tomorrow?", conversation_id=CONV,
        )

    assert reply == "Tomorrow is clear."
    assert google.events == {}


async def test_agent_proposals_are_listed_after_the_models_reply(calendar_db, google):
    async def answer_with_tools(*, tool_dispatcher, **_):
        await tool_dispatcher("propose_calendar_event", {
            "title": "Tennis", "start_iso": "2026-05-12T10:00:00",
            "end_iso": "2026-05-12T11:00:00", "timezone": "Europe/London",
        })
        # A duplicate offer in the same reply is not listed twice.
        await tool_dispatcher("propose_calendar_event", {
            "title": "Tennis", "start_iso": "2026-05-12T10:00:00",
            "end_iso": "2026-05-12T11:00:00", "timezone": "Europe/London",
        })
        return "I found the booking in Priya's email."

    with patch("app.services.ai_service.ai_service.answer_with_tools", new=answer_with_tools), \
         patch("app.services.voice_router.memory_service.build_memory_context", new=AsyncMock(return_value="")), \
         patch("app.services.voice_router.get_google_credentials", new=AsyncMock(side_effect=Exception)):
        reply = await route_intent(
            {"intent": "general_question", "raw_transcript": "book the tennis from Priya's email"},
            USER, None, "Test",
            transcript="book the tennis from Priya's email", conversation_id=CONV,
        )

    assert reply == (
        "I found the booking in Priya's email. Want me to add Tennis on Tuesday 12 May, "
        "10am to 11am to your calendar?"
    )
    assert google.events == {}


async def test_first_turn_scheduling_with_an_inferred_time_only_offers(calendar_db, google):
    with patch("app.services.voice_router._get_user_timezone", new=AsyncMock(return_value="Europe/London")):
        reply = await _schedule_meeting(
            {
                "intent": "schedule_meeting",
                "recipient": "sam@example.com",
                "date_iso": "2026-04-18",  # no start time: the hour is inferred
                "conversation_id": CONV,
                "raw_transcript": "set up a meeting with sam@example.com on April 18th",
            },
            user_id=USER, gmail=None, user_name="Test",
        )

    assert reply.startswith("Want me to add Meeting with sam@example.com on Saturday 18 Apr, ")
    assert reply.endswith(", inviting sam@example.com to your calendar?")
    assert google.events == {}

    await handle_pending_calendar_turn(USER, CONV, "yes")
    assert google.titles() == ["Meeting with sam@example.com"]


# --- Issue 2: an approved event is created once ----------------------------

async def test_concurrent_confirmations_create_one_event(calendar_db, google):
    await _offer("Tennis")
    google.stall_next_response = 0.2  # keep the first insert in flight

    replies = await asyncio.gather(
        handle_pending_calendar_turn(USER, CONV, "yes"),
        handle_pending_calendar_turn(USER, CONV, "yes"),
    )

    assert google.titles() == ["Tennis"]
    assert google.insert_calls == 1
    assert sorted(replies) == [
        "Done, I added Tennis to your calendar on Tuesday 12 May at 10am.",
        "I'm already adding Tennis.",
    ]


async def test_a_retried_insert_whose_first_response_was_lost_is_reconciled(
    calendar_db, google, monkeypatch,
):
    # The first insert lands but stalls past the wrapper's timeout, so the
    # wrapper retries the same request; the retry hits the event id and 409s.
    monkeypatch.setattr(google_api, "EXECUTE_TIMEOUT_SECONDS", 0.1)
    await _offer("Tennis")
    google.stall_next_response = 0.5

    reply = await handle_pending_calendar_turn(USER, CONV, "yes")

    assert reply == "Done, I added Tennis to your calendar on Tuesday 12 May at 10am."
    assert google.titles() == ["Tennis"]
    assert google.insert_calls == 2
    assert await _statuses(calendar_db["conn"]) == {"Tennis": "created"}


async def test_an_accepted_insert_that_errors_is_reconciled_on_the_next_yes(calendar_db, google):
    await _offer("Tennis")
    google.lose_next_response = True

    reply = await handle_pending_calendar_turn(USER, CONV, "yes")

    assert reply == "I couldn't add Tennis. Say 'yes' to try again."
    assert await _statuses(calendar_db["conn"]) == {"Tennis": "pending"}

    reply = await handle_pending_calendar_turn(USER, CONV, "yes")

    assert reply == "Done, I added Tennis to your calendar on Tuesday 12 May at 10am."
    assert google.titles() == ["Tennis"]  # one event, though Google saw two inserts


async def test_a_claim_left_by_a_crash_is_reclaimed_after_its_lease(calendar_db, google):
    conn = calendar_db["conn"]
    await _offer("Tennis")
    proposal_id = await conn.fetchval("SELECT id FROM pending_calendar_proposals")
    # The crashed process got the event into Google, then died.
    google.events[proposal_id.hex] = {
        "id": proposal_id.hex, "summary": "Tennis",
        "start": {"dateTime": "2026-05-12T10:00:00"}, "end": {"dateTime": "2026-05-12T11:00:00"},
    }
    await conn.execute("UPDATE pending_calendar_proposals SET status = 'creating', claimed_at = NOW()")

    # Inside the lease the claim still belongs to the (presumed live) creator.
    assert await handle_pending_calendar_turn(USER, CONV, "yes") == "I'm already adding Tennis."
    assert google.insert_calls == 0

    await conn.execute("UPDATE pending_calendar_proposals SET claimed_at = NOW() - INTERVAL '10 minutes'")
    reply = await handle_pending_calendar_turn(USER, CONV, "yes")

    assert reply == "Done, I added Tennis to your calendar on Tuesday 12 May at 10am."
    assert google.titles() == ["Tennis"]
    assert await _statuses(conn) == {"Tennis": "created"}


async def test_a_partly_successful_batch_reports_each_outcome(calendar_db, google):
    conn = calendar_db["conn"]
    await _offer("Tennis", "Dinner")
    google.reject_titles = {"Dinner"}

    reply = await handle_pending_calendar_turn(USER, CONV, "both")

    assert reply == (
        "Done, I added Tennis to your calendar on Tuesday 12 May at 10am. "
        "I couldn't add Dinner. Say 'yes' to try again."
    )
    assert await _statuses(conn) == {"Tennis": "created", "Dinner": "pending"}
    created = await conn.fetchval(
        "SELECT created_event FROM pending_calendar_proposals WHERE status = 'created'"
    )
    assert created["title"] == "Tennis"
    assert await conn.fetchval(
        "SELECT last_error FROM pending_calendar_proposals WHERE status = 'pending'"
    ) == "HttpError"

    # Only the failed event is still on offer, so "yes" retries just it.
    google.reject_titles = set()
    assert await handle_pending_calendar_turn(USER, CONV, "yes") == (
        "Done, I added Dinner to your calendar on Wednesday 13 May at 10am."
    )
    assert google.titles() == ["Dinner", "Tennis"]


# --- Migration ---------------------------------------------------------------

@pytest.mark.parametrize("calendar_db", ["upgrade"], indirect=True)
async def test_upgrade_retires_unbound_offers_and_reruns_cleanly(calendar_db, google):
    conn = calendar_db["conn"]
    row = await conn.fetchrow(
        "SELECT status, conversation_id FROM pending_calendar_proposals WHERE id = $1",
        calendar_db["legacy_id"],
    )
    assert row["status"] == "superseded" and row["conversation_id"] is None

    await conn.execute(MIGRATION.read_text())  # rerun is a no-op

    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute("UPDATE pending_calendar_proposals SET status = 'bogus'")
    # New offers still work on an upgraded database.
    await _offer("Tennis")
    await handle_pending_calendar_turn(USER, CONV, "yes")
    assert google.titles() == ["Tennis"]


async def test_dispatcher_scopes_proposals_to_its_conversation_and_batch(calendar_db, google):
    conn = calendar_db["conn"]
    batch = str(uuid4())
    dispatch = make_dispatcher(USER, conversation_id=CONV, batch_id=batch)
    result = json.loads(await dispatch("propose_calendar_event", {
        "title": "Tennis", "start_iso": "2026-05-12T10:00:00",
        "end_iso": "2026-05-12T11:00:00", "timezone": "Europe/London",
    }))
    assert result["proposed"] is True
    row = await conn.fetchrow("SELECT user_id, conversation_id, batch_id FROM pending_calendar_proposals")
    assert (str(row["user_id"]), row["conversation_id"], str(row["batch_id"])) == (USER, CONV, batch)
    assert json.loads(await dispatch("create_calendar_event", {}))["error"] == (
        "Unknown tool: create_calendar_event"
    )
