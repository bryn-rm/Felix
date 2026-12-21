"""Forward migrations 028 (ai_calls quota columns) and 029 (meeting child owners).

Needs PROJECT_TEST_DATABASE_URL (a disposable PostgreSQL 15+ admin connection);
each test creates and drops its own database.
"""

import os
import time
from pathlib import Path
from unittest.mock import AsyncMock, patch
from urllib.parse import urlsplit, urlunsplit
from uuid import UUID, uuid4

import asyncpg
import pytest
from fastapi import HTTPException

from app import db
from app.jobs import meeting_autoend_checker
from app.middleware.rate_limit import check_monthly_ai_budget
from app.services.ai_service import log_ai_call

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = sorted((ROOT / "infra/migrations").glob("*.sql"))
QUOTA = ROOT / "infra/migrations/028_ai_calls_quota_columns.sql"
OWNERS = ROOT / "infra/migrations/029_meeting_child_owner_keys.sql"
USER = UUID("11111111-1111-1111-1111-111111111111")
OTHER = UUID("22222222-2222-2222-2222-222222222222")

BOOTSTRAP = """
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT current_setting('request.jwt.claim.role', true) $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
"""

# What migration 004 created before commit dfe900c edited it in place.
PRE_DFE900C_AI_CALLS = """
ALTER TABLE ai_calls DROP COLUMN quota_scope, DROP COLUMN billable_tokens, DROP COLUMN billable_units;
"""


@pytest.fixture
async def pg(monkeypatch):
    """Yield a function that builds a fresh database up to (not including) a migration."""
    url = os.environ.get("PROJECT_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Set PROJECT_TEST_DATABASE_URL for PostgreSQL migration tests")
    admin = await asyncpg.connect(url)
    created: list[tuple[str, asyncpg.Connection, asyncpg.Pool | None]] = []

    async def build(before: Path) -> asyncpg.Connection:
        name = "felix_schema_test_" + uuid4().hex
        await admin.execute(f'CREATE DATABASE "{name}"')
        test_url = urlunsplit(urlsplit(url)._replace(path="/" + name))
        conn = await asyncpg.connect(test_url)
        created.append((name, conn, None))
        await db._init_connection(conn)
        await conn.execute(BOOTSTRAP)
        await conn.execute((ROOT / "infra/schema.sql").read_text())
        for path in MIGRATIONS:
            if path.name < before.name:
                await conn.execute(path.read_text())
        for user_id in (USER, OTHER):
            await conn.execute("INSERT INTO auth.users (id) VALUES ($1)", user_id)
        pool = await asyncpg.create_pool(test_url, min_size=1, max_size=3, init=db._init_connection)
        created[-1] = (name, conn, pool)
        monkeypatch.setattr(db, "_pool", pool)
        return conn

    try:
        yield build
    finally:
        for name, conn, pool in created:
            if pool:
                await pool.close()
            await conn.close()
            await admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
        await admin.close()


async def _columns(conn) -> set[str]:
    rows = await conn.fetch(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'ai_calls'"
    )
    return {row["column_name"] for row in rows}


# ---------------------------------------------------------------------------
# Issue 4: quota accounting on historical and current ai_calls shapes
# ---------------------------------------------------------------------------

class _Usage:
    input_tokens = 1_000
    output_tokens = 2_000


class _Response:
    usage = _Usage()


@pytest.mark.parametrize("shape", ["pre-dfe900c", "current"])
async def test_quota_columns_exist_and_quota_reads_and_writes_work(pg, monkeypatch, shape):
    conn = await pg(QUOTA)
    if shape == "pre-dfe900c":
        await conn.execute(PRE_DFE900C_AI_CALLS)
        assert not {"quota_scope", "billable_tokens", "billable_units"} & await _columns(conn)
        # Usage logged before metering existed.
        await conn.execute(
            "INSERT INTO ai_calls (user_id, feature, prompt_version, model, input_tokens, output_tokens) "
            "VALUES ($1, 'voice_general', 'v1', 'claude-sonnet', 900000, 900000)", USER,
        )

    await conn.execute(QUOTA.read_text())
    await conn.execute(QUOTA.read_text())  # rerun is a no-op

    assert {"quota_scope", "billable_tokens", "billable_units"} <= await _columns(conn)
    indexes = {r["indexname"] for r in await conn.fetch("SELECT indexname FROM pg_indexes WHERE tablename = 'ai_calls'")}
    assert {"idx_ai_calls_user_quota_month", "idx_ai_calls_user_billable_month"} <= indexes
    with pytest.raises(asyncpg.CheckViolationError):
        await conn.execute(
            "INSERT INTO ai_calls (user_id, feature, prompt_version, model, quota_scope) "
            "VALUES ($1, 'x', 'v1', 'm', 'bogus')", USER,
        )
    # Historical usage is not billed retroactively.
    assert await conn.fetchval("SELECT count(*) FROM ai_calls WHERE billable_units IS NOT NULL") == 0

    # A real usage write lands with its accounting...
    monkeypatch.setattr("app.config.settings.MONTHLY_AI_UNIT_LIMIT", 10_000)
    row_id = await log_ai_call(
        feature="voice_general", model="claude-haiku", response=_Response(),
        started_at=time.monotonic(), user_id=str(USER),
    )
    assert row_id is not None
    row = await conn.fetchrow("SELECT quota_scope, billable_tokens, billable_units FROM ai_calls WHERE id = $1", UUID(row_id))
    assert (row["quota_scope"], row["billable_tokens"], float(row["billable_units"])) == ("interactive", 3_000, 11_000.0)

    # ...and the real budget read sees it.
    with pytest.raises(HTTPException) as exc:
        await check_monthly_ai_budget(str(USER))
    assert exc.value.status_code == 429
    await check_monthly_ai_budget(str(OTHER))  # another user's budget is untouched


# ---------------------------------------------------------------------------
# Issue 5: meeting children must share their meeting's owner
# ---------------------------------------------------------------------------

async def _meeting(conn, owner: UUID, *, status: str = "done") -> UUID:
    return await conn.fetchval(
        "INSERT INTO meetings (user_id, title, date, status, source, started_at) "
        "VALUES ($1, 'Sync', NOW(), $2, 'browser_capture', NOW() - INTERVAL '1 hour') RETURNING id",
        owner, status,
    )


CHILD_INSERTS = {
    "meeting_transcript_segments":
        "INSERT INTO meeting_transcript_segments (user_id, meeting_id, speaker, text, ts_start) "
        "VALUES ($1, $2, 'me', 'hello', 0)",
    "meeting_summaries":
        "INSERT INTO meeting_summaries (user_id, meeting_id) VALUES ($1, $2)",
    "meeting_assist_items":
        "INSERT INTO meeting_assist_items (user_id, meeting_id, kind, source, title, body) "
        "VALUES ($1, $2, 'context', 'proactive', 't', 'b')",
    "commitments":
        "INSERT INTO commitments (user_id, source_kind, direction, text, source_meeting_id) "
        "VALUES ($1, 'meeting', 'owed_by_user', 'Send notes', $2)",
}


@pytest.mark.parametrize("table", list(CHILD_INSERTS))
async def test_database_rejects_a_child_owned_by_someone_else(pg, table):
    conn = await pg(OWNERS)
    await conn.execute(OWNERS.read_text())
    meeting = await _meeting(conn, USER)

    await conn.execute(CHILD_INSERTS[table], USER, meeting)  # same owner: fine
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        await conn.execute(CHILD_INSERTS[table], OTHER, meeting)
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        await conn.execute(f"UPDATE {table} SET user_id = $1", OTHER)


async def test_deleting_a_meeting_still_removes_or_detaches_its_children(pg):
    conn = await pg(OWNERS)
    await conn.execute(OWNERS.read_text())
    meeting = await _meeting(conn, USER)
    for sql in CHILD_INSERTS.values():
        await conn.execute(sql, USER, meeting)

    await conn.execute("DELETE FROM meetings WHERE id = $1", meeting)

    for table in ("meeting_transcript_segments", "meeting_summaries", "meeting_assist_items"):
        assert await conn.fetchval(f"SELECT count(*) FROM {table}") == 0
    commitment = await conn.fetchrow("SELECT user_id, source_meeting_id FROM commitments")
    assert commitment["user_id"] == USER and commitment["source_meeting_id"] is None


async def test_upgrade_with_mismatched_rows_keeps_them_and_validates_once_fixed(pg):
    conn = await pg(OWNERS)
    meeting = await _meeting(conn, USER)
    await conn.execute(CHILD_INSERTS["meeting_transcript_segments"], OTHER, meeting)  # the bad row
    await conn.execute(CHILD_INSERTS["meeting_summaries"], USER, meeting)

    await conn.execute(OWNERS.read_text())

    validated = dict(await conn.fetch(
        "SELECT conname, convalidated FROM pg_constraint WHERE conname LIKE '%owner_fkey'"
    ))
    assert validated == {
        "meeting_transcript_segments_owner_fkey": False,
        "meeting_summaries_owner_fkey": True,
        "meeting_assist_items_owner_fkey": True,
        "commitments_source_meeting_owner_fkey": True,
    }
    assert await conn.fetchval("SELECT count(*) FROM meeting_transcript_segments") == 1  # not deleted
    # Even unvalidated, the key already rejects new mismatches.
    with pytest.raises(asyncpg.ForeignKeyViolationError):
        await conn.execute(CHILD_INSERTS["meeting_transcript_segments"], OTHER, meeting)

    await conn.execute("UPDATE meeting_transcript_segments SET user_id = $1", USER)
    await conn.execute(OWNERS.read_text())
    assert await conn.fetchval(
        "SELECT convalidated FROM pg_constraint WHERE conname = 'meeting_transcript_segments_owner_fkey'"
    ) is True


@pytest.mark.parametrize("source", ["browser_capture", "manual_notes"])
async def test_sweep_ignores_activity_rows_owned_by_another_user(pg, source):
    # Before 029 an inconsistent segment or Assist item could keep a meeting alive.
    conn = await pg(OWNERS)
    await conn.execute("INSERT INTO settings (user_id, meeting_capture_mode) VALUES ($1, true)", USER)
    meeting = await _meeting(conn, USER, status="recording")
    if source == "manual_notes":
        await conn.execute(
            "UPDATE meetings SET source = 'manual_notes', started_at = NOW() - INTERVAL '5 hours', "
            "updated_at = NOW() - INTERVAL '4 hours' WHERE id = $1", meeting,
        )
        await conn.execute(CHILD_INSERTS["meeting_assist_items"], OTHER, meeting)
    else:
        await conn.execute(CHILD_INSERTS["meeting_transcript_segments"], OTHER, meeting)

    end = AsyncMock(return_value={"ok": True})
    with patch.object(meeting_autoend_checker, "check_monthly_ai_budget", new=AsyncMock()), \
         patch.object(meeting_autoend_checker.meeting_service, "end_meeting", new=end):
        finalized = await meeting_autoend_checker.check_stale_meetings()

    assert finalized == 1
    end.assert_awaited_once_with(USER, str(meeting))
