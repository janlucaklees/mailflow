-- One switch per account for the advanced spam filter: an AI model judges new inbox mail, and what
-- it calls spam is moved. Without it, antispam_enabled runs the basic filter only. Off until the
-- user turns it on, because it sends mail to the AI server.
-- It replaces spam_ai_enabled (0090), which stays, unused, so that 4.7.0 still runs on this schema.
ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS advanced_spam_enabled BOOLEAN NOT NULL DEFAULT false;
