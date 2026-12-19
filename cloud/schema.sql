-- Ange's Ledger shared server database (safe to run repeatedly)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  token TEXT UNIQUE NOT NULL,
  account TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  last_check TEXT,
  query_id TEXT,
  total INTEGER DEFAULT 0,
  complete INTEGER DEFAULT 1,
  baseline_done INTEGER DEFAULT 0,
  listings TEXT DEFAULT '{}',
  sold TEXT DEFAULT '[]',
  error TEXT
);
CREATE INDEX IF NOT EXISTS users_due ON users (last_check);
CREATE TABLE IF NOT EXISTS subs (
  endpoint TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS subs_user ON subs (user_id);
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
