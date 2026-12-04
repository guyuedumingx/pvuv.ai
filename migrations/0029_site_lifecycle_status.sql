-- ============================================================================
-- Site 3-State Lifecycle Extension (`active` | `sandbox` | `parked`)
--   Adds `lifecycle_status` ('active' | 'sandbox' | 'parked') and
--   `status_changed_at` (epoch ms, nullable) to `sites`, seamlessly backfilling
--   any previously parked rows from 0028_site_parked.sql.
--
-- Strictly additive & non-destructive. Zero DROP TABLE / DROP COLUMN statements.
-- Completely orthogonal to `sites.status` and `sites.deleted_at` (recycle bin):
-- both `sandbox` and `parked` sites continue 100% normal ingestion & rollups.
-- ============================================================================

ALTER TABLE sites ADD COLUMN lifecycle_status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE sites ADD COLUMN status_changed_at INTEGER DEFAULT NULL;

UPDATE sites
   SET lifecycle_status = 'parked',
       status_changed_at = parked_at
 WHERE parked = 1 AND lifecycle_status = 'active';

CREATE INDEX IF NOT EXISTS idx_sites_deleted_lifecycle
  ON sites(deleted_at, lifecycle_status);
