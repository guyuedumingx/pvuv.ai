-- ============================================================================
-- Site Parked / Idle Lifecycle Extension
--   Adds `parked` (0 | 1) and `parked_at` (epoch ms, nullable) to `sites` so
--   low-priority / parked sites stay 100% active for ingestion, rollups, and
--   direct drill-down while being collapsed/hidden by default in the console.
--
-- Strictly additive & non-destructive. Zero DROP TABLE / DROP COLUMN statements.
-- Completely orthogonal to `sites.status` and `sites.deleted_at` (recycle bin).
-- ============================================================================

ALTER TABLE sites ADD COLUMN parked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sites ADD COLUMN parked_at INTEGER DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_sites_owner_parked
  ON sites(owner_id, parked, deleted_at);
