-- Forward-fix the quota accounting columns on ai_calls.
--
-- Commit dfe900c added quota_scope, billable_tokens and billable_units by
-- editing migration 004 in place, so a database that ran the earlier 004
-- finishes the chain without them. The monthly budget query then fails and the
-- AI logger loses every usage row. This migration brings both shapes to the
-- current one and is a no-op where 004 already created the columns.
--
-- Historical rows: quota_scope takes the column default ('interactive') and
-- billable_tokens/billable_units stay NULL. NULL units never count toward a
-- budget, so usage logged before metering is not billed retroactively.
--
-- ADD COLUMN with a constant default is metadata-only but still takes an
-- ACCESS EXCLUSIVE lock. Running this whole file in one transaction holds it
-- through both index builds. Schedule accordingly on large tables. Safe to rerun.

ALTER TABLE ai_calls
    ADD COLUMN IF NOT EXISTS quota_scope TEXT NOT NULL DEFAULT 'interactive'
        CHECK (quota_scope IN ('interactive', 'background', 'system')),
    ADD COLUMN IF NOT EXISTS billable_tokens INT,
    ADD COLUMN IF NOT EXISTS billable_units NUMERIC;

CREATE INDEX IF NOT EXISTS idx_ai_calls_user_quota_month
    ON ai_calls(user_id, created_at DESC, quota_scope);
CREATE INDEX IF NOT EXISTS idx_ai_calls_user_billable_month
    ON ai_calls(user_id, created_at DESC)
    WHERE billable_units IS NOT NULL;
