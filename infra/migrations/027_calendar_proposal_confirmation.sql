-- Calendar proposals: bind confirmation to the conversation and reply that
-- displayed them, and make creation an atomic, idempotent, per-proposal step.
--
-- conversation_id  the chat page or voice connection that showed the offer
-- batch_id         the assistant reply that showed it; one reply = one batch
-- status           pending -> creating -> created, or pending -> superseded
--                  when the conversation moves on without confirming
-- claimed_at       when a confirmation claimed the row; a 'creating' row whose
--                  claim is older than the backend's lease may be re-claimed
--                  and is reconciled through its deterministic Google event id
-- created_event    the created event's id/title/start/end/link, so a partly
--                  successful batch can report exactly what was added
--
-- Rows are now kept after creation instead of being deleted. Safe to rerun.
-- The table is small; ALTER/ADD CONSTRAINT take brief exclusive locks.

ALTER TABLE pending_calendar_proposals
    ADD COLUMN IF NOT EXISTS conversation_id TEXT,
    ADD COLUMN IF NOT EXISTS batch_id        UUID,
    ADD COLUMN IF NOT EXISTS status          TEXT NOT NULL DEFAULT 'pending',
    ADD COLUMN IF NOT EXISTS claimed_at      TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS created_event   JSONB,
    ADD COLUMN IF NOT EXISTS last_error      TEXT,
    ADD COLUMN IF NOT EXISTS updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE pending_calendar_proposals
    DROP CONSTRAINT IF EXISTS pending_calendar_proposals_status_check;
ALTER TABLE pending_calendar_proposals
    ADD CONSTRAINT pending_calendar_proposals_status_check
    CHECK (status IN ('pending', 'creating', 'created', 'superseded'));

-- Offers made before this migration were never bound to a conversation, so
-- no confirmation can be matched to what the user saw. Retire them.
UPDATE pending_calendar_proposals
SET status = 'superseded', updated_at = NOW()
WHERE conversation_id IS NULL
  AND status = 'pending';

CREATE INDEX IF NOT EXISTS idx_pending_calendar_proposals_conversation
    ON pending_calendar_proposals(user_id, conversation_id, created_at DESC);
