-- Who decided a message's category: 'user' (picked in the app), 'rule' (a set_category inbox
-- rule) or 'ai'. NULL is the ingest classifier's guess from the headers, the only one background
-- AI categorization may replace. Categories chosen before this column keep NULL; mail that old is
-- never queued for the AI.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS category_source VARCHAR(10);
