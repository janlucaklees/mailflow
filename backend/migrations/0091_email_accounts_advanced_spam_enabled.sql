-- One switch per account for the advanced spam filter: the claim checks, the second look at the
-- body, moving all spam, and the AI check. Without it, antispam_enabled runs the basic filter only.
-- Accounts that have antispam on already run all of it, so nothing changes for them.
ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS advanced_spam_enabled BOOLEAN NOT NULL DEFAULT false;
UPDATE email_accounts SET advanced_spam_enabled = true WHERE antispam_enabled;
