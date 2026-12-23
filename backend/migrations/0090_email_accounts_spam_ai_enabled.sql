-- Per-account opt-in for the AI check of the spam filter, below antispam_enabled. What the check may
-- do (mark or move) stays a setting of the user, users.preferences.spamAiMode.
ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS spam_ai_enabled BOOLEAN NOT NULL DEFAULT false;
