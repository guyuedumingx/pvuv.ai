-- ============================================================================
-- Phase 6: Pro Analytics Suite
--   1. Google Search Console (GSC) connections & daily keyword/page metrics
--   2. Saved Segments (audience presets + custom filter groups)
--   3. Per-site Server-Side Events (S2S) API keys (SHA-256 hashed)
--   4. Event source_channel column ('sdk' | 's2s') on initial partition
--      (repaired across all other partitions automatically via EVENT_LATE_COLUMNS)
--   5. Public Share Dashboard granular privacy config (sites.public_config)
--   6. R2 / Export Auto-Backup snapshot ledger (backup_snapshots)
--
-- Strictly additive & idempotent. Zero DROP TABLE / DROP COLUMN statements.
-- ============================================================================

-- 1. Google Search Console per-site connection (credentials AES-GCM encrypted)
CREATE TABLE IF NOT EXISTS gsc_connections (
  site_id         TEXT PRIMARY KEY,
  property_url    TEXT NOT NULL,               -- e.g. sc-domain:example.com or https://example.com/
  auth_type       TEXT NOT NULL DEFAULT 'csv', -- service_account | oauth | csv
  credentials_enc TEXT,                        -- AES-256-GCM encrypted JSON secret (NULL for csv-only)
  client_email    TEXT,                        -- non-secret display hint (service account or account email)
  status          TEXT NOT NULL DEFAULT 'connected', -- connected | csv_only | error
  last_synced_at  INTEGER,
  last_sync_rows  INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- 2. Google Search Console daily search analytics metrics
CREATE TABLE IF NOT EXISTS gsc_daily_metrics (
  site_id      TEXT NOT NULL,
  date         TEXT NOT NULL,                  -- YYYY-MM-DD
  query        TEXT NOT NULL,
  page         TEXT NOT NULL,                  -- normalized landing path or full URL
  country      TEXT NOT NULL DEFAULT '',
  device       TEXT NOT NULL DEFAULT '',       -- desktop | mobile | tablet | ''
  clicks       INTEGER NOT NULL DEFAULT 0,
  impressions  INTEGER NOT NULL DEFAULT 0,
  ctr          REAL NOT NULL DEFAULT 0,
  position     REAL NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (site_id, date, query, page, country, device)
);
CREATE INDEX IF NOT EXISTS idx_gsc_site_date  ON gsc_daily_metrics(site_id, date);
CREATE INDEX IF NOT EXISTS idx_gsc_site_query ON gsc_daily_metrics(site_id, query, date);
CREATE INDEX IF NOT EXISTS idx_gsc_site_page  ON gsc_daily_metrics(site_id, page, date);

-- 3. Saved Segments (reusable filter groups & dual-segment comparison targets)
CREATE TABLE IF NOT EXISTS saved_segments (
  id           TEXT PRIMARY KEY,
  site_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  description  TEXT,
  filters_json TEXT NOT NULL,                  -- JSON array of Filter objects
  color        TEXT NOT NULL DEFAULT '#2563eb',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_segments_site ON saved_segments(site_id, created_at);

-- 4. Per-site Server-Side Events (S2S) API keys (pvuv_s2s_..., SHA-256 hashed)
CREATE TABLE IF NOT EXISTS site_s2s_keys (
  id           TEXT PRIMARY KEY,
  site_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  key_prefix   TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  last_used_at INTEGER,
  revoked_at   INTEGER,
  created_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_s2s_keys_hash ON site_s2s_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_s2s_keys_site        ON site_s2s_keys(site_id, created_at);

-- 5. R2 / Export Auto-Backup snapshot history
CREATE TABLE IF NOT EXISTS backup_snapshots (
  id           TEXT PRIMARY KEY,
  site_id      TEXT NOT NULL,
  snapshot_day TEXT NOT NULL,                  -- YYYY-MM-DD
  storage_type TEXT NOT NULL DEFAULT 'r2',     -- r2 | manual
  object_key   TEXT NOT NULL,
  row_counts   TEXT,                           -- JSON {events, sessions, rollups, revenue}
  bytes        INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'ok',     -- ok | error
  error        TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_backup_site_day ON backup_snapshots(site_id, snapshot_day);

-- 6. Additive columns: public share privacy toggles + event source channel ('sdk' | 's2s')
ALTER TABLE sites ADD COLUMN public_config TEXT;
ALTER TABLE events_202607 ADD COLUMN source_channel TEXT;
