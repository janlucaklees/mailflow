ALTER TABLE email_accounts
  ADD COLUMN IF NOT EXISTS archive_granularity TEXT NOT NULL DEFAULT 'none'
    CHECK (archive_granularity IN ('none', 'year', 'month'));
