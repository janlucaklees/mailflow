-- Who decided a message's category: 'user' (picked in the app), 'rule' (a set_category inbox
-- rule) or 'ai'. NULL is the ingest classifier's guess from the headers, the only one background
-- AI categorization may replace. Categories chosen before this column keep NULL; mail that old is
-- never queued for the AI.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS category_source VARCHAR(10);

-- Whether the AI server sorts this account's new inbox mail. Works only where categories are on.
ALTER TABLE email_accounts ADD COLUMN IF NOT EXISTS ai_categorization_enabled BOOLEAN NOT NULL DEFAULT false;

-- New inbox mail stays out of the list until this time while the spam filter and the AI look at it
-- (services/newMailHold.js). NULL once they are done.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS held_until TIMESTAMPTZ;
