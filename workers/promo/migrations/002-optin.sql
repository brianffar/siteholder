-- Opt-in reminder: one email to everyone still marked "Sent" in column D, asking them to opt in.
-- Apply once to the live database: npx wrangler d1 execute siteholder-promo --remote --file migrations/002-optin.sql
CREATE TABLE IF NOT EXISTS optin_sends (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  first_name TEXT,
  is_test INTEGER NOT NULL DEFAULT 0,
  token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'queued',   -- queued, sending, sent, skipped, failed, bounced
  error TEXT,
  claimed_at TEXT,
  message_id TEXT,
  sent_at TEXT,
  delivered_at TEXT,
  opened_at TEXT,
  answer TEXT,                             -- 'in' or 'out'
  answered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS optin_sends_status ON optin_sends (status, is_test);
CREATE INDEX IF NOT EXISTS optin_sends_email ON optin_sends (email);
