"""Durable Gmail delivery for draft replies and follow-ups (migration 030).

Covers overlapping sends, discarded and sent drafts, edits/regeneration during
a send, a lost provider acknowledgement, a crashed sender, and reconciliation
against SENT history. PostgreSQL tests need PROJECT_TEST_DATABASE_URL (each
creates and drops its own database); Gmail is a fake at the GmailService
boundary, plus unit tests of the real GmailService request shapes.
"""

import asyncio
import base64
import email as email_lib
import http.client
import os
from pathlib import Path
from unittest.mock import MagicMock, patch
from urllib.parse import urlsplit, urlunsplit
from uuid import UUID, uuid4

import asyncpg
import httplib2
import pytest
import requests
from fastapi import HTTPException
from google.oauth2.credentials import Credentials
from googleapiclient.errors import HttpError

from app import db
from app.api import email as email_api
from app.api import follow_ups as follow_ups_api
from app.services import email_delivery
from app.services.email_delivery import ATTEMPT_HEADER
from app.services.gmail_service import GmailService

ROOT = Path(__file__).resolve().parents[2]
MIGRATION = ROOT / "infra/migrations/030_email_send_attempts.sql"
USER = "11111111-1111-1111-1111-111111111111"
OTHER = "22222222-2222-2222-2222-222222222222"
CURRENT = {"id": USER}

BOOTSTRAP = """
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT current_setting('request.jwt.claim.role', true) $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
"""


def _http_error(status: int) -> HttpError:
    return HttpError(httplib2.Response({"status": status}), b"{}")


class FakeGmail:
    """A mailbox: sends land in `sent` with their headers, like Gmail's SENT."""

    def __init__(self):
        self.sent: list[dict] = []
        self.history = 100
        self.fail_with: Exception | None = None
        self.deliver_then_fail = False   # Gmail accepts, the response is lost
        self.history_error: Exception | None = None
        self.gate: asyncio.Event | None = None
        self.entered = asyncio.Event()

    async def get_history_id(self) -> str:
        return str(self.history)

    async def _send(self, kind, to, subject, body, headers, **extra):
        self.entered.set()
        if self.gate:
            await self.gate.wait()
        if self.fail_with and not self.deliver_then_fail:
            raise self.fail_with
        self.history += 1
        message = {"id": f"m{len(self.sent) + 1}", "history": self.history, "kind": kind,
                   "to": to, "subject": subject, "body": body,
                   "headers": {k.lower(): v for k, v in headers.items()}, **extra}
        self.sent.append(message)
        if self.deliver_then_fail:
            raise self.fail_with
        return {"id": message["id"]}

    async def send_reply(self, to, subject, body, thread_id, original_message_id, *, headers=None):
        return await self._send("reply", to, subject, body, headers or {},
                                thread_id=thread_id, in_reply_to=original_message_id)

    async def send_email(self, to, subject, body, *, html_body=None, headers=None):
        return await self._send("new", to, subject, body, headers or {})

    async def sent_since(self, start_history_id, header_names):
        if self.history_error:
            raise self.history_error
        return [
            {"id": m["id"], "headers": {**m["headers"], "to": m["to"], "subject": m["subject"]}}
            for m in self.sent if m["history"] > int(start_history_id)
        ]


@pytest.fixture
async def pg():
    url = os.environ.get("PROJECT_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Set PROJECT_TEST_DATABASE_URL for PostgreSQL delivery tests")
    admin = await asyncpg.connect(url)
    name = "felix_delivery_test_" + uuid4().hex
    await admin.execute(f'CREATE DATABASE "{name}"')
    test_url = urlunsplit(urlsplit(url)._replace(path="/" + name))
    conn = await asyncpg.connect(test_url)
    await db._init_connection(conn)
    await conn.execute(BOOTSTRAP)
    await conn.execute((ROOT / "infra/schema.sql").read_text())
    for path in sorted((ROOT / "infra/migrations").glob("*.sql")):
        await conn.execute(path.read_text())
    await conn.execute(MIGRATION.read_text())  # rerun is safe
    for user_id in (USER, OTHER):
        await conn.execute("INSERT INTO auth.users (id) VALUES ($1)", UUID(user_id))
    pool = await asyncpg.create_pool(test_url, min_size=1, max_size=6, init=db._init_connection)
    old_pool, db._pool = db._pool, pool
    try:
        yield conn
    finally:
        db._pool = old_pool
        await pool.close()
        await conn.close()
        await admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
        await admin.close()


@pytest.fixture
def gmail(monkeypatch):
    fake = FakeGmail()

    async def creds(user_id):
        return object()

    for module in (email_api, follow_ups_api):
        monkeypatch.setattr(module, "get_google_credentials", creds)
        monkeypatch.setattr(module, "GmailService", lambda _creds: fake)
    monkeypatch.setattr(email_api, "spawn", lambda coro, name=None: coro.close())
    return fake


async def _draft(conn, *, status="pending", text="Thanks, see you then.", user=USER) -> UUID:
    await conn.execute(
        "INSERT INTO emails (id, user_id, from_email, subject, thread_id, message_id_header) "
        "VALUES ('e1', $1, 'dana@example.com', 'Lunch', 't1', '<orig@example.com>')", UUID(user),
    )
    return await conn.fetchval(
        "INSERT INTO drafts (email_id, user_id, draft_text, status) VALUES ('e1', $1, $2, $3) RETURNING id",
        UUID(user), text, status,
    )


async def _status(conn, draft_id) -> str:
    return await conn.fetchval("SELECT status FROM drafts WHERE id = $1", draft_id)


async def _attempts(conn) -> list[dict]:
    return [dict(r) for r in await conn.fetch("SELECT * FROM email_send_attempts ORDER BY created_at")]


async def _send(**body):
    return await email_api.send_email("e1", email_api.SendRequest(**body), CURRENT)


async def _http_status(coro) -> int:
    with pytest.raises(HTTPException) as exc:
        await asyncio.wait_for(coro, 10)  # a request let through to the gated fake would hang
    return exc.value.status_code


# ---------------------------------------------------------------------------
# Draft replies
# ---------------------------------------------------------------------------

async def test_send_records_the_exact_content_and_threads_the_reply(pg, gmail):
    draft = await _draft(pg)

    result = await _send()

    assert result == {"sent": True, "gmail_message_id": "m1"}
    [message] = gmail.sent
    assert (message["kind"], message["to"], message["subject"], message["body"]) == \
        ("reply", "dana@example.com", "Re: Lunch", "Thanks, see you then.")
    assert (message["thread_id"], message["in_reply_to"]) == ("t1", "<orig@example.com>")
    [attempt] = await _attempts(pg)
    assert message["headers"][ATTEMPT_HEADER.lower()] == str(attempt["id"])
    assert (attempt["status"], attempt["gmail_message_id"], attempt["body"]) == \
        ("sent", "m1", "Thanks, see you then.")
    row = await pg.fetchrow("SELECT status, edited_text, sent_at FROM drafts WHERE id = $1", draft)
    assert row["status"] == "sent" and row["edited_text"] == "Thanks, see you then." and row["sent_at"]


async def test_overlapping_sends_reach_gmail_once(pg, gmail):
    await _draft(pg)
    gmail.gate = asyncio.Event()

    first = asyncio.create_task(_send())
    await gmail.entered.wait()                    # first request is inside Gmail
    assert await _http_status(_send()) == 409     # second is turned away
    gmail.gate.set()
    assert (await first)["sent"] is True

    assert len(gmail.sent) == 1
    assert await _http_status(_send()) == 409     # and it stays sent


async def test_slow_sender_still_owns_an_expired_attempt(pg, gmail, monkeypatch):
    await _draft(pg)
    gmail.gate = asyncio.Event()
    first = asyncio.create_task(_send())
    await asyncio.wait_for(gmail.entered.wait(), 5)
    monkeypatch.setattr(email_delivery, "SENDING_LEASE_SECONDS", 0)
    # Only the first POST is stalled. A duplicate POST would go through.
    gate, gmail.gate = gmail.gate, None
    try:
        assert await _http_status(_send()) == 409
    finally:
        gate.set()
        await first
    assert len(gmail.sent) == 1


async def test_reconciling_does_not_report_different_edits_as_delivered(pg, gmail):
    draft = await _draft(pg)
    gmail.fail_with, gmail.deliver_then_fail = TimeoutError(), True
    assert await _http_status(_send(edited_text="Original")) == 502
    assert await _http_status(_send(edited_text="Different")) == 409
    assert await _status(pg, draft) == "sent"
    assert [m["body"] for m in gmail.sent] == ["Original"]


async def test_simultaneous_sends_reach_gmail_once(pg, gmail):
    await _draft(pg)
    results = await asyncio.gather(*[_send() for _ in range(5)], return_exceptions=True)

    assert len(gmail.sent) == 1
    assert sum(1 for r in results if isinstance(r, dict)) == 1
    assert all(isinstance(r, HTTPException) and r.status_code == 409
               for r in results if not isinstance(r, dict))


async def test_a_discarded_draft_cannot_be_sent(pg, gmail):
    draft = await _draft(pg, status="discarded")

    assert await _http_status(_send()) == 409
    assert gmail.sent == [] and await _attempts(pg) == []
    assert await _status(pg, draft) == "discarded"

    # A generation that began before discard must not re-enable Send.
    assert await email_delivery.store_generated_draft("e1", USER, "late result") is None
    assert await _http_status(_send()) == 409


async def test_empty_override_does_not_send_the_original_text(pg, gmail):
    await _draft(pg)
    fu = await _follow_up(pg)
    assert await _http_status(_send(edited_text="")) == 422
    assert await _http_status(_send_follow_up(fu, edited_text="")) == 422
    assert gmail.sent == [] and await _attempts(pg) == []


async def test_discard_edit_and_regeneration_cannot_touch_a_draft_being_sent(pg, gmail):
    draft = await _draft(pg)
    gmail.gate = asyncio.Event()
    sending = asyncio.create_task(_send())
    await gmail.entered.wait()

    assert await _http_status(email_api.discard_draft("e1", CURRENT)) == 409
    assert await _http_status(email_api.update_draft(
        "e1", email_api.DraftEditRequest(edited_text="changed"), CURRENT)) == 409
    assert await email_delivery.store_generated_draft("e1", USER, "regenerated") is None

    gmail.gate.set()
    await sending
    row = await pg.fetchrow("SELECT status, draft_text, edited_text FROM drafts WHERE id = $1", draft)
    assert dict(row) == {"status": "sent", "draft_text": "Thanks, see you then.",
                         "edited_text": "Thanks, see you then."}
    # Sent stays sent.
    assert await _http_status(email_api.discard_draft("e1", CURRENT)) == 409
    assert await email_delivery.store_generated_draft("e1", USER, "regenerated") is None


async def test_a_pending_draft_can_still_be_edited_regenerated_and_discarded(pg, gmail):
    draft = await _draft(pg)
    assert await email_api.update_draft(
        "e1", email_api.DraftEditRequest(edited_text="mine"), CURRENT) == {"updated": True}
    row = await email_delivery.store_generated_draft("e1", USER, "fresh")
    assert (row["draft_text"], row["edited_text"], row["status"]) == ("fresh", None, "pending")
    assert await email_api.discard_draft("e1", CURRENT) == {"discarded": True}
    assert await _status(pg, draft) == "discarded"


async def test_a_rejected_send_releases_the_draft_for_retry(pg, gmail):
    draft = await _draft(pg)
    gmail.fail_with = _http_error(400)

    assert await _http_status(_send()) == 502
    assert await _status(pg, draft) == "pending"
    assert [a["status"] for a in await _attempts(pg)] == ["failed"]

    gmail.fail_with = None
    assert (await _send())["sent"] is True
    assert len(gmail.sent) == 1


async def test_lost_acknowledgement_is_reconciled_not_resent(pg, gmail):
    draft = await _draft(pg)
    gmail.fail_with, gmail.deliver_then_fail = TimeoutError("socket timed out"), True

    assert await _http_status(_send()) == 502     # Gmail accepted, we never heard
    assert len(gmail.sent) == 1
    assert await _status(pg, draft) == "sending"  # not released to pending
    assert [a["status"] for a in await _attempts(pg)] == ["uncertain"]
    assert await email_delivery.store_generated_draft("e1", USER, "regenerated") is None

    gmail.fail_with = None
    result = await _send()                        # the retry finds it in SENT

    assert result == {"sent": True, "gmail_message_id": "m1"}
    assert len(gmail.sent) == 1                   # not sent twice
    assert await _status(pg, draft) == "sent"
    assert [a["status"] for a in await _attempts(pg)] == ["sent"]
    assert await _http_status(_send()) == 409


async def test_uncertain_send_that_never_arrived_allows_a_retry(pg, gmail):
    draft = await _draft(pg)
    gmail.fail_with = _http_error(503)

    assert await _http_status(_send()) == 502
    assert await _status(pg, draft) == "sending"

    gmail.fail_with = None
    await pg.execute("UPDATE email_send_attempts SET created_at = NOW() - INTERVAL '10 minutes', "
                     "updated_at = NOW() - INTERVAL '10 minutes'")
    assert (await _send())["sent"] is True
    assert len(gmail.sent) == 1
    assert [a["status"] for a in await _attempts(pg)] == ["failed", "sent"]


@pytest.mark.parametrize("failure", [TimeoutError(), _http_error(408)])
async def test_delayed_sent_history_does_not_cause_an_immediate_resend(pg, gmail, failure):
    await _draft(pg)
    gmail.fail_with, gmail.deliver_then_fail = failure, True
    assert await _http_status(_send()) == 502
    gmail.fail_with, gmail.deliver_then_fail = None, False
    with patch.object(gmail, "sent_since", return_value=[]):
        assert await _http_status(_send()) == 409
    assert await _send() == {"sent": True, "gmail_message_id": "m1"}
    assert len(gmail.sent) == 1


async def test_unanswerable_reconciliation_blocks_a_repeat(pg, gmail):
    draft = await _draft(pg)
    gmail.fail_with, gmail.deliver_then_fail = TimeoutError(), True
    await _http_status(_send())
    gmail.fail_with = None
    gmail.history_error = _http_error(404)        # e.g. historyId expired

    assert await _http_status(_send()) == 409
    assert len(gmail.sent) == 1
    assert await _status(pg, draft) == "sending"


async def test_a_lookalike_without_our_header_is_not_treated_as_not_sent(pg, gmail):
    await _draft(pg)
    gmail.fail_with = _http_error(503)
    await _http_status(_send())
    await pg.execute("UPDATE email_send_attempts SET updated_at = NOW() - INTERVAL '10 minutes'")
    # Something with the same recipient and subject reached SENT, untagged.
    gmail.history += 1
    gmail.sent.append({"id": "mx", "history": gmail.history, "to": "dana@example.com",
                       "subject": "Re: Lunch", "body": "?", "headers": {}})
    gmail.fail_with = None

    assert await _http_status(_send()) == 409
    assert len(gmail.sent) == 1


async def test_a_crashed_sender_blocks_until_its_lease_expires_then_reconciles(pg, gmail):
    draft = await _draft(pg)
    # The process died after recording the attempt and handing it to Gmail.
    await pg.execute("UPDATE drafts SET status = 'sending' WHERE id = $1", draft)
    attempt_id = await pg.fetchval(
        "INSERT INTO email_send_attempts (user_id, source_kind, source_id, to_email, subject, body, "
        "  thread_id, in_reply_to, history_id) "
        "VALUES ($1, 'draft', $2, 'dana@example.com', 'Re: Lunch', 'Thanks', 't1', '', '100') RETURNING id",
        UUID(USER), draft,
    )
    gmail.history += 1
    gmail.sent.append({"id": "m9", "history": gmail.history, "to": "dana@example.com",
                       "subject": "Re: Lunch", "body": "Thanks",
                       "headers": {ATTEMPT_HEADER.lower(): str(attempt_id)}})

    assert await _http_status(_send()) == 409     # might still be running
    await pg.execute("UPDATE email_send_attempts SET created_at = NOW() - INTERVAL '10 minutes'")

    assert await _send() == {"sent": True, "gmail_message_id": "m9"}
    assert len(gmail.sent) == 1
    assert await _status(pg, draft) == "sent"


async def test_attempt_content_is_immutable_and_one_live_attempt_per_item(pg, gmail):
    draft = await _draft(pg)
    insert = (
        "INSERT INTO email_send_attempts (user_id, source_kind, source_id, to_email, subject, body, history_id) "
        "VALUES ($1, 'draft', $2, 'a@b.c', 's', 'b', '1') RETURNING id"
    )
    attempt = await pg.fetchval(insert, UUID(USER), draft)
    with pytest.raises(asyncpg.UniqueViolationError):
        await pg.execute(insert, UUID(USER), draft)
    with pytest.raises(asyncpg.RaiseError):
        await pg.execute("UPDATE email_send_attempts SET body = 'changed' WHERE id = $1", attempt)
    await pg.execute("UPDATE email_send_attempts SET status = 'sent' WHERE id = $1", attempt)
    await pg.execute(insert, UUID(USER), draft)   # a settled attempt frees the slot


async def test_another_users_draft_is_invisible(pg, gmail):
    await _draft(pg, user=OTHER)
    assert await _http_status(_send()) == 404
    assert gmail.sent == []


# ---------------------------------------------------------------------------
# Follow-ups
# ---------------------------------------------------------------------------

async def _follow_up(conn, *, status="waiting", email_id=None) -> UUID:
    return await conn.fetchval(
        "INSERT INTO follow_ups (user_id, email_id, to_email, subject, status, auto_draft) "
        "VALUES ($1, $2, 'sam@example.com', 'Proposal', $3, 'Any update?') RETURNING id",
        UUID(USER), email_id, status,
    )


async def _send_follow_up(fu_id, **body):
    return await follow_ups_api.send_follow_up(
        str(fu_id), follow_ups_api.SendFollowUpRequest(**body), CURRENT,
    )


async def test_follow_up_overlapping_sends_reach_gmail_once(pg, gmail):
    fu = await _follow_up(pg)
    gmail.gate = asyncio.Event()

    first = asyncio.create_task(_send_follow_up(fu))
    await gmail.entered.wait()
    assert await _http_status(_send_follow_up(fu)) == 409
    gmail.gate.set()
    assert await first == {"sent": True, "to": "sam@example.com"}

    assert len(gmail.sent) == 1
    assert (gmail.sent[0]["kind"], gmail.sent[0]["subject"]) == ("new", "Re: Proposal")
    row = await pg.fetchrow("SELECT status, reminder_count FROM follow_ups WHERE id = $1", fu)
    assert (row["status"], row["reminder_count"]) == ("followed_up", 1)
    assert await _http_status(_send_follow_up(fu)) == 409


async def test_waiting_follow_up_remains_editable_and_closable(pg, gmail):
    fu = await _follow_up(pg)
    patch_body = follow_ups_api.FollowUpPatch(auto_draft="Updated", follow_up_by="2027-01-16")
    assert await follow_ups_api.update_follow_up(str(fu), patch_body, CURRENT) == {"updated": True}
    row = await pg.fetchrow("SELECT auto_draft, follow_up_by FROM follow_ups WHERE id = $1", fu)
    assert row["auto_draft"] == "Updated" and row["follow_up_by"].date().isoformat() == "2027-01-16"
    assert await follow_ups_api.close_follow_up(str(fu), CURRENT) == {"closed": True}
    assert await _http_status(_send_follow_up(fu)) == 409


async def test_follow_up_simultaneous_sends_reach_gmail_once(pg, gmail):
    fu = await _follow_up(pg)
    results = await asyncio.gather(*[_send_follow_up(fu) for _ in range(5)], return_exceptions=True)
    assert len(gmail.sent) == 1
    assert sum(1 for r in results if isinstance(r, dict)) == 1


async def test_follow_up_lost_acknowledgement_is_reconciled_once(pg, gmail):
    await pg.execute(
        "INSERT INTO emails (id, user_id, from_email, subject, thread_id, message_id_header) "
        "VALUES ('e2', $1, 'sam@example.com', 'Proposal', 't2', '<p@example.com>')", UUID(USER),
    )
    fu = await _follow_up(pg, email_id="e2")
    gmail.fail_with, gmail.deliver_then_fail = ConnectionResetError(), True

    assert await _http_status(_send_follow_up(fu, edited_text="Checking in")) == 502
    assert await pg.fetchval("SELECT status FROM follow_ups WHERE id = $1", fu) == "waiting"
    # Don't let a user edit or close a follow-up that may already be sent.
    assert await _http_status(follow_ups_api.update_follow_up(
        str(fu), follow_ups_api.FollowUpPatch(auto_draft="Different"), CURRENT)) == 409
    assert await _http_status(follow_ups_api.close_follow_up(str(fu), CURRENT)) == 409

    gmail.fail_with = None
    assert await _send_follow_up(fu) == {"sent": True, "to": "sam@example.com"}
    [message] = gmail.sent
    assert (message["kind"], message["thread_id"], message["body"]) == ("reply", "t2", "Checking in")
    row = await pg.fetchrow("SELECT status, reminder_count FROM follow_ups WHERE id = $1", fu)
    assert (row["status"], row["reminder_count"]) == ("followed_up", 1)


async def test_closed_follow_up_cannot_be_sent(pg, gmail):
    fu = await _follow_up(pg, status="closed")
    assert await _http_status(_send_follow_up(fu)) == 409
    assert gmail.sent == []


async def test_follow_up_generation_cannot_replace_a_claimed_draft(pg, gmail, monkeypatch):
    from app.services.follow_up_engine import ai_service, follow_up_engine

    fu = await _follow_up(pg)

    async def generate(**kwargs):
        gmail.fail_with = TimeoutError()
        assert await _http_status(_send_follow_up(fu)) == 502
        yield "Late generation"

    monkeypatch.setattr(ai_service, "draft_reply", generate)
    assert await follow_up_engine.draft_follow_up_text(USER, str(fu)) is None
    assert await pg.fetchval("SELECT auto_draft FROM follow_ups WHERE id = $1", fu) == "Any update?"


# ---------------------------------------------------------------------------
# Real GmailService request shapes
# ---------------------------------------------------------------------------

def _service() -> GmailService:
    svc = GmailService.__new__(GmailService)
    svc.service = MagicMock()
    return svc


async def test_transport_does_not_replay_a_post_after_remote_disconnect():
    svc = GmailService(Credentials(token="test"))
    # Intercept both transports below their retry logic. The remote accepted
    # the request and closed the connection before sending the status line.
    with patch.object(httplib2.HTTPSConnectionWithTimeout, "connect"), \
         patch.object(httplib2.HTTPSConnectionWithTimeout, "request") as post, \
         patch.object(httplib2.HTTPSConnectionWithTimeout, "getresponse",
                      side_effect=http.client.RemoteDisconnected()), \
         patch.object(requests.adapters.HTTPAdapter, "send",
                      side_effect=requests.ConnectionError()) as send:
        with pytest.raises((http.client.RemoteDisconnected, requests.ConnectionError)):
            await svc.send_email("a@b.c", "Subject", "Body", headers={ATTEMPT_HEADER: "abc"})
    assert post.call_count + send.call_count == 1


async def test_send_reply_carries_the_attempt_header():
    svc = GmailService(Credentials(token="test"))
    with patch("app.services.gmail_service.AuthorizedSession.post") as post:
        post.return_value.status_code = 200
        post.return_value.json.return_value = {"id": "m1"}
        result = await svc.send_reply("a@b.c", "Hi", "body", "t1", "<o@x>", headers={ATTEMPT_HEADER: "abc"})

    assert result == {"id": "m1"}
    assert post.call_args.kwargs["allow_redirects"] is False
    body = post.call_args.kwargs["json"]
    parsed = email_lib.message_from_bytes(base64.urlsafe_b64decode(body["raw"]))
    assert parsed[ATTEMPT_HEADER] == "abc" and parsed["In-Reply-To"] == "<o@x>"
    assert body["threadId"] == "t1"


async def test_sent_since_pages_history_and_reads_headers():
    svc = _service()
    history = svc.service.users().history().list
    history.return_value.execute.side_effect = [
        {"history": [{"messagesAdded": [{"message": {"id": "a"}}]}], "nextPageToken": "p2"},
        {"history": [{"messagesAdded": [{"message": {"id": "b"}}, {"message": {"id": "a"}}]}]},
    ]
    svc.service.users().messages().get.return_value.execute.side_effect = [
        {"payload": {"headers": [{"name": ATTEMPT_HEADER, "value": "x"}]}},
        {"payload": {"headers": [{"name": "Subject", "value": "Hi"}]}},
    ]

    result = await svc.sent_since("100", [ATTEMPT_HEADER])

    assert result == [{"id": "a", "headers": {ATTEMPT_HEADER.lower(): "x"}},
                      {"id": "b", "headers": {"subject": "Hi"}}]
    assert history.call_args_list[-1].kwargs == {
        "userId": "me", "startHistoryId": "100", "labelId": "SENT",
        "historyTypes": "messageAdded", "pageToken": "p2",
    }


async def test_sent_since_raises_when_history_has_expired():
    svc = _service()
    svc.service.users().history().list.return_value.execute.side_effect = _http_error(404)
    with pytest.raises(HttpError):
        await svc.sent_since("1", [ATTEMPT_HEADER])
