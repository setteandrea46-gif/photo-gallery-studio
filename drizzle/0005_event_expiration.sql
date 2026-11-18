ALTER TABLE galleries ADD COLUMN event_expires_at TEXT;

CREATE INDEX IF NOT EXISTS galleries_event_expires_idx ON galleries(event_expires_at);
