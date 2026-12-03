-- ============================================================================
-- Site Memos: per-site changelog, AI release logs & owner manual notes
--
-- Strictly additive & idempotent. Zero DROP TABLE / DROP COLUMN statements.
-- ============================================================================

CREATE TABLE IF NOT EXISTS site_memos (
  id            TEXT PRIMARY KEY,
  site_id       TEXT NOT NULL,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT 'note',      -- release | seo | content | ops | incident | note
  author_type   TEXT NOT NULL DEFAULT 'human',     -- ai | human
  author_name   TEXT NOT NULL DEFAULT '',
  version       TEXT DEFAULT '',
  url           TEXT DEFAULT '',
  tags          TEXT DEFAULT '[]',                 -- JSON string array
  occurred_at   TEXT NOT NULL,                     -- ISO-8601 timestamp
  pinned        INTEGER NOT NULL DEFAULT 0,        -- 0 | 1
  annotation_id TEXT DEFAULT NULL,                 -- optional linked annotations.id
  created_at    TEXT NOT NULL,                     -- ISO-8601 timestamp
  updated_at    TEXT NOT NULL                      -- ISO-8601 timestamp
);

CREATE INDEX IF NOT EXISTS idx_site_memos_list
  ON site_memos(site_id, pinned DESC, occurred_at DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_site_memos_filter
  ON site_memos(site_id, category, author_type, occurred_at DESC);
