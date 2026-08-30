/** Local SQLite schema, inlined so it survives bundling. */
export const SCHEMA_SQL = `
-- Local Koku schema.
--
-- This database is a rebuildable CACHE, not the source of truth. It lives at
-- ~/.koku/cache/<vaultId>.sqlite, outside the vault, and can be deleted at any
-- time: the op log in the vault replays into exactly this state.
--
-- Ported from the Postgres migrations in supabase/, with the changes a
-- single-user local store implies:
--   * no user_id columns, no RLS, no auth.users references
--   * TIMESTAMPTZ -> TEXT holding ISO-8601 UTC (what the app already passes)
--   * BOOLEAN -> INTEGER 0/1 (SQLite has no boolean type)
--   * user_settings is a single row pinned to id = 1
--   * no now() column defaults: every value must come from an op, or two
--     devices replaying the same log would not agree

CREATE TABLE IF NOT EXISTS decks (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  pinned      INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS cards (
  id              TEXT PRIMARY KEY,
  -- Deliberately not a foreign key. A card's deck is mutable, so a cascade
  -- from decks would be an order-dependent side effect outside the merge:
  -- whether it caught a card would depend on whether the delete was folded in
  -- before or after that card was moved elsewhere. A card whose deck is gone
  -- is instead kept, hidden from reads, and restored intact if a later op
  -- moves it into a deck that still exists.
  deck_id         TEXT NOT NULL,
  content         TEXT NOT NULL DEFAULT '',
  stability       REAL NOT NULL DEFAULT 0,
  difficulty      REAL NOT NULL DEFAULT 0,
  elapsed_days    INTEGER NOT NULL DEFAULT 0,
  scheduled_days  INTEGER NOT NULL DEFAULT 0,
  reps            INTEGER NOT NULL DEFAULT 0,
  lapses          INTEGER NOT NULL DEFAULT 0,
  state           INTEGER NOT NULL DEFAULT 0, -- 0=New 1=Learning 2=Review 3=Relearning
  suspended       INTEGER NOT NULL DEFAULT 0,
  due             TEXT NOT NULL DEFAULT '',
  last_review     TEXT,
  created_at      TEXT NOT NULL DEFAULT '',
  updated_at      TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS review_logs (
  id             TEXT PRIMARY KEY,
  -- Safe to cascade, unlike cards: a log's card never changes, so the cascade
  -- cannot depend on fold order.
  card_id        TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  rating         INTEGER NOT NULL, -- 1=Again 2=Hard 3=Good 4=Easy
  state          INTEGER NOT NULL, -- card state BEFORE the review
  reviewed_at    TEXT NOT NULL DEFAULT '',
  elapsed_days   INTEGER,
  scheduled_days INTEGER
);

CREATE TABLE IF NOT EXISTS card_templates (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  content    TEXT NOT NULL DEFAULT '',
  icon       TEXT NOT NULL DEFAULT 'file',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS user_settings (
  id                    INTEGER PRIMARY KEY CHECK (id = 1),
  again_interval_hours  INTEGER NOT NULL DEFAULT 24,
  hard_interval_hours   INTEGER NOT NULL DEFAULT 48,
  good_interval_hours   INTEGER NOT NULL DEFAULT 120,
  easy_interval_hours   INTEGER NOT NULL DEFAULT 192,
  max_new_cards_per_day INTEGER NOT NULL DEFAULT 20,
  wrap_up_count         INTEGER NOT NULL DEFAULT 10,
  theme                 TEXT NOT NULL DEFAULT 'system',
  accent_color          TEXT NOT NULL DEFAULT '#3b82f6',
  font_size             INTEGER NOT NULL DEFAULT 16,
  font_family           TEXT NOT NULL DEFAULT 'sans',
  default_template      TEXT NOT NULL DEFAULT 'flashcard',
  vacation_mode         INTEGER NOT NULL DEFAULT 0,
  vacation_started_at   TEXT,
  created_at            TEXT NOT NULL DEFAULT '',
  updated_at            TEXT NOT NULL DEFAULT ''
);

INSERT OR IGNORE INTO user_settings (id) VALUES (1);

CREATE INDEX IF NOT EXISTS idx_cards_due ON cards(due);
CREATE INDEX IF NOT EXISTS idx_cards_deck ON cards(deck_id);
CREATE INDEX IF NOT EXISTS idx_cards_state ON cards(state);
CREATE INDEX IF NOT EXISTS idx_review_logs_card ON review_logs(card_id, reviewed_at);
`;

/**
 * Merge bookkeeping. These tables exist only in the cache — they are how the
 * fold stays order-independent and idempotent, and they are rebuilt alongside
 * the data whenever the cache is discarded.
 */
export const MERGE_SQL = `
-- Which op last wrote each individual column. Per-field rather than per-row is
-- what lets an edit on one device and a suspend on another both survive.
CREATE TABLE IF NOT EXISTS field_stamps (
  entity  TEXT NOT NULL,
  key     TEXT NOT NULL,
  field   TEXT NOT NULL,
  lamport INTEGER NOT NULL,
  ts      TEXT NOT NULL,
  device  TEXT NOT NULL,
  PRIMARY KEY (entity, key, field)
);

-- Deletions, kept forever so a stale op from another device cannot resurrect
-- a record.
CREATE TABLE IF NOT EXISTS tombstones (
  entity  TEXT NOT NULL,
  key     TEXT NOT NULL,
  lamport INTEGER NOT NULL,
  ts      TEXT NOT NULL,
  device  TEXT NOT NULL,
  PRIMARY KEY (entity, key)
);

-- Per-file byte watermarks, so ingestion reads only what is new.
CREATE TABLE IF NOT EXISTS ingest_files (
  path   TEXT PRIMARY KEY,
  offset INTEGER NOT NULL
);

-- Ops whose parent row has not arrived yet, retried after each ingest.
CREATE TABLE IF NOT EXISTS pending_ops (
  op_id TEXT PRIMARY KEY,
  json  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;
