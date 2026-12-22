-- Background AI work on received mail (services/mailAiQueue.js): one row per message and task
-- still to be done. In the database rather than in memory, so a restart or an AI server that is
-- switched off for a while loses nothing. A row is deleted once its task has run.
CREATE TABLE IF NOT EXISTS mail_ai_jobs (
  message_id UUID        NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  task       VARCHAR(30) NOT NULL,
  attempts   INTEGER     NOT NULL DEFAULT 0,
  next_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (message_id, task)
);

CREATE INDEX IF NOT EXISTS idx_mail_ai_jobs_next_at ON mail_ai_jobs (next_at);
