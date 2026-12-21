-- Make the database reject a meeting child whose owner differs from its
-- meeting's owner.
--
-- Transcript segments, summaries and Assist items (and commitments created
-- from a meeting) referenced meetings(id) on its own, so a row could name one
-- user while pointing at another user's meeting. Each now also references
-- meetings(user_id, id), the unique key added in 022, so the child's user_id
-- must equal the meeting's. Deleting a meeting still cascades to segments,
-- summaries and Assist items, and still clears commitments.source_meeting_id.
--
-- Rollout: each key is added NOT VALID (enforced for new and updated rows at
-- once) and then validated only when no existing row violates it. The DO
-- block holds ADD FOREIGN KEY locks on the child and meetings through the
-- scans and validation. Schedule for a quiet window as writes can wait. If a
-- table already holds mismatched rows the migration does not delete or rewrite
-- them: it raises a WARNING with the count and leaves that key unvalidated.
-- Inspect them with, for example,
--   SELECT c.id, c.user_id, m.user_id AS meeting_owner
--   FROM meeting_transcript_segments c JOIN meetings m ON m.id = c.meeting_id
--   WHERE m.user_id <> c.user_id;
-- then rerun this migration. Safe to rerun. Requires 022 and PostgreSQL 15+.

-- ON DELETE SET NULL on commitments scans by meeting; give it an index.
CREATE INDEX IF NOT EXISTS idx_commitments_user_source_meeting
    ON commitments (user_id, source_meeting_id)
    WHERE source_meeting_id IS NOT NULL;

DO $$
DECLARE
    child RECORD;
    mismatched BIGINT;
BEGIN
    FOR child IN
        SELECT * FROM (VALUES
            ('meeting_transcript_segments', 'meeting_id',        'meeting_transcript_segments_owner_fkey', 'CASCADE'),
            ('meeting_summaries',           'meeting_id',        'meeting_summaries_owner_fkey',           'CASCADE'),
            ('meeting_assist_items',        'meeting_id',        'meeting_assist_items_owner_fkey',        'CASCADE'),
            ('commitments',                 'source_meeting_id', 'commitments_source_meeting_owner_fkey',  'SET NULL (source_meeting_id)')
        ) AS t(tbl, col, con, on_delete)
    LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = child.con AND conrelid = child.tbl::regclass
        ) THEN
            EXECUTE format(
                'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (user_id, %I) '
                'REFERENCES meetings (user_id, id) ON DELETE %s NOT VALID',
                child.tbl, child.con, child.col, child.on_delete
            );
        END IF;

        IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = child.con AND conrelid = child.tbl::regclass AND NOT convalidated
        ) THEN
            EXECUTE format(
                'SELECT count(*) FROM %I c JOIN meetings m ON m.id = c.%I WHERE m.user_id <> c.user_id',
                child.tbl, child.col
            ) INTO mismatched;
            IF mismatched = 0 THEN
                EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', child.tbl, child.con);
            ELSE
                RAISE WARNING '% has % row(s) whose user_id differs from its meeting''s owner; % left NOT VALID',
                    child.tbl, mismatched, child.con;
            END IF;
        END IF;
    END LOOP;
END $$;
