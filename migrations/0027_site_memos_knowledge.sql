-- ============================================================================
-- Site Memos Knowledge Base Extension
--   Adds `entry_type` ('log' | 'knowledge') to `site_memos` so each site can
--   maintain both chronological change logs and reusable long-term knowledge
--   cards (competitor analysis, SEO strategy, audience insights, lessons, etc.)
--   in one unified table.
--
-- Strictly additive & non-destructive. Zero DROP TABLE / DROP COLUMN statements.
-- ============================================================================

ALTER TABLE site_memos ADD COLUMN entry_type TEXT NOT NULL DEFAULT 'log';

CREATE INDEX IF NOT EXISTS idx_site_memos_entry_type
  ON site_memos(site_id, entry_type, pinned DESC, occurred_at DESC, created_at DESC);
