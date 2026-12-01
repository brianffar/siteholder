-- Siteholder promo pool: Cloudflare D1 database "siteholder-promo".
-- Recipients' opt-in status lives in the Google Sheet "Siteholder Promo List 2026" (Contacts tab):
-- column D for Siteholder campaigns, column H for Dojostudio campaigns.
-- A database made before labels existed needs migrations/001-labels.sql once.
-- This database keeps what the Sheet can't: campaigns, private links, plays, feedback and downloads.
-- Safe to run more than once.

-- Artists are shared records, reusable later by /social, royalty statements and brianffar.com.
CREATE TABLE IF NOT EXISTS artists (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  instagram TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- A release as sent in a promo. catalog_id links to the site's catalog (the release "id" in index.html) when it exists.
CREATE TABLE IF NOT EXISTS releases (
  id INTEGER PRIMARY KEY,
  catalog_id TEXT,
  cat TEXT NOT NULL,
  title TEXT NOT NULL,
  artist_id INTEGER REFERENCES artists(id),
  artist TEXT NOT NULL,
  release_date TEXT,
  artwork_url TEXT,          -- a site image (catalog releases)
  artwork_key TEXT,          -- or an uploaded file in the private bucket (new releases)
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS tracks (
  id INTEGER PRIMARY KEY,
  release_id INTEGER NOT NULL REFERENCES releases(id) ON DELETE CASCADE,
  pos INTEGER NOT NULL,
  title TEXT NOT NULL,
  mix TEXT NOT NULL DEFAULT '',
  wav_key TEXT, wav_size INTEGER,
  mp3_key TEXT, mp3_size INTEGER
);
CREATE INDEX IF NOT EXISTS tracks_release ON tracks(release_id, pos);

-- status: draft -> scheduled -> sending -> sent
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY,
  release_id INTEGER NOT NULL REFERENCES releases(id),
  label TEXT NOT NULL DEFAULT 'sh',   -- sh = Siteholder Records, dj = Dojostudio
  subject TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  stream_only INTEGER NOT NULL DEFAULT 0,
  expiry_days INTEGER NOT NULL DEFAULT 7,
  deadline TEXT,
  scheduled_at TEXT,
  test_sent_at TEXT,
  sent_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- A copy of each person from the Sheet, kept so stats survive edits to the Sheet.
CREATE TABLE IF NOT EXISTS recipients (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  sheet_status TEXT NOT NULL DEFAULT '',   -- column D (Siteholder)
  dojo_status TEXT NOT NULL DEFAULT '',    -- column H (Dojostudio)
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- One row per person per campaign: their private link (token) and what happened.
-- status: queued -> sent | skipped (no longer Opted In at send time) | failed | bounced
CREATE TABLE IF NOT EXISTS sends (
  id INTEGER PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  recipient_id INTEGER REFERENCES recipients(id),
  email TEXT NOT NULL,
  first_name TEXT NOT NULL DEFAULT '',
  is_test INTEGER NOT NULL DEFAULT 0,
  token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'queued',
  message_id TEXT,
  error TEXT,
  queued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  claimed_at TEXT,
  sent_at TEXT, delivered_at TEXT, opened_at TEXT, visited_at TEXT, unsubscribed_at TEXT
);
CREATE INDEX IF NOT EXISTS sends_campaign ON sends(campaign_id, status);
CREATE INDEX IF NOT EXISTS sends_message ON sends(message_id);

CREATE TABLE IF NOT EXISTS plays (
  send_id INTEGER NOT NULL REFERENCES sends(id) ON DELETE CASCADE,
  track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  seconds INTEGER NOT NULL DEFAULT 0,
  first_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (send_id, track_id)
);

CREATE TABLE IF NOT EXISTS feedback (
  send_id INTEGER PRIMARY KEY REFERENCES sends(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  fav_track_id INTEGER REFERENCES tracks(id) ON DELETE SET NULL,
  support INTEGER NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  quote_ok INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS downloads (
  id INTEGER PRIMARY KEY,
  send_id INTEGER NOT NULL REFERENCES sends(id) ON DELETE CASCADE,
  track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  fmt TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Raw email events from Brevo (delivered, opened, bounced...), kept for troubleshooting.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  send_id INTEGER,
  type TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Changes waiting to be written back to the Sheet ("Opted Out" or "Bounced" in column D or H). Retried until done.
CREATE TABLE IF NOT EXISTS sheet_writes (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  status TEXT NOT NULL,
  col TEXT NOT NULL DEFAULT 'D',
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  done_at TEXT,
  error TEXT
);

-- Opt-in reminder: one email to everyone still marked "Sent" in column D.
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

-- Local testing only (FAKE_MAIL=1): emails land here instead of going to Brevo.
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY,
  to_email TEXT, subject TEXT, html TEXT, headers TEXT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
