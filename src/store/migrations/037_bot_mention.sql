-- Only live bot background messages can first address the agent in a later edit.
-- Older rows include history and refused or braked mentions. Keep them inert.
ALTER TABLE messages ADD COLUMN awaiting_mention INTEGER NOT NULL DEFAULT 0;
