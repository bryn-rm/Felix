-- Durable, immutable record of every approved Gmail send.
--
-- A draft reply or follow-up send first records an attempt holding the exact
-- recipient, subject, body and thread, then calls Gmail. The attempt outlives
-- the request, so an unconfirmed outcome (a lost acknowledgement, a timeout, a
-- process exit after Gmail accepted the message) is reconciled against the
-- mailbox's sent history before the same item can be sent again.
--
-- status   sending    the Gmail call is in flight (or its process died)
--          sent       Gmail accepted it (gmail_message_id when known)
--          failed     Gmail definitely did not accept it
--          uncertain  the call failed in a way that may follow acceptance
-- history_id  the mailbox historyId read just before sending; reconciliation
--             scans SENT additions from here for this attempt's header
--
-- At most one sending/uncertain attempt exists per item, so overlapping
-- requests cannot both reach Gmail. Content columns cannot change after
-- insert. New table: no existing data, brief locks only. Safe to rerun.

CREATE TABLE IF NOT EXISTS email_send_attempts (
    id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    source_kind      TEXT        NOT NULL CHECK (source_kind IN ('draft', 'follow_up')),
    source_id        UUID        NOT NULL,
    to_email         TEXT        NOT NULL,
    subject          TEXT        NOT NULL,
    body             TEXT        NOT NULL,
    thread_id        TEXT,
    in_reply_to      TEXT,        -- NULL: a standalone email, not a reply
    history_id       TEXT        NOT NULL,
    status           TEXT        NOT NULL DEFAULT 'sending'
                     CHECK (status IN ('sending', 'sent', 'failed', 'uncertain')),
    gmail_message_id TEXT,
    error            TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS email_send_attempts_one_live
    ON email_send_attempts (user_id, source_kind, source_id)
    WHERE status IN ('sending', 'uncertain');

CREATE INDEX IF NOT EXISTS idx_email_send_attempts_source
    ON email_send_attempts (user_id, source_kind, source_id, created_at DESC);

ALTER TABLE email_send_attempts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users read own email send attempts" ON email_send_attempts;
CREATE POLICY "users read own email send attempts"
    ON email_send_attempts FOR SELECT
    USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION email_send_attempts_immutable_content()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.user_id, NEW.source_kind, NEW.source_id, NEW.to_email, NEW.subject,
        NEW.body, NEW.thread_id, NEW.in_reply_to, NEW.history_id)
       IS DISTINCT FROM
       (OLD.user_id, OLD.source_kind, OLD.source_id, OLD.to_email, OLD.subject,
        OLD.body, OLD.thread_id, OLD.in_reply_to, OLD.history_id) THEN
        RAISE EXCEPTION 'email_send_attempts content is immutable';
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS email_send_attempts_immutable ON email_send_attempts;
CREATE TRIGGER email_send_attempts_immutable
    BEFORE UPDATE ON email_send_attempts
    FOR EACH ROW EXECUTE FUNCTION email_send_attempts_immutable_content();
