-- ============================================================================
-- Parity upgrade (Phases 1-3):
--   1. Recycle bin soft delete on sites (sites.deleted_at)
--   2. 404 tracking, release tags, and A/B experiment exposures on events
--   3. Site tracking plans for Tracking health verification
--
-- Strictly additive & idempotent. Back-month events_YYYYMM partitions are
-- repaired automatically by shared/events.ts EVENT_LATE_COLUMNS (consumer,
-- cron, and query layer).
-- ============================================================================

-- 1. Soft-delete timestamp for the /sites Recycle bin (NULL = active site)
ALTER TABLE sites ADD COLUMN deleted_at INTEGER;

-- 2. Additional event columns on the initial partition (later partitions gain
--    them via EVENT_LATE_COLUMNS / ensureEventColumns)
ALTER TABLE events_202607 ADD COLUMN http_status INTEGER;
ALTER TABLE events_202607 ADD COLUMN release TEXT;
ALTER TABLE events_202607 ADD COLUMN experiment TEXT;
ALTER TABLE events_202607 ADD COLUMN variant TEXT;

CREATE INDEX IF NOT EXISTS idx_ev202607_exp ON events_202607(site_id, experiment, ts);

-- 3. Expected tracking plan events per site (Funnel -> Tracking health)
CREATE TABLE IF NOT EXISTS tracking_plans (
  site_id        TEXT NOT NULL,
  event_name     TEXT NOT NULL,
  description    TEXT,
  required_props TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (site_id, event_name)
);
CREATE INDEX IF NOT EXISTS idx_tracking_plans_site ON tracking_plans(site_id, updated_at);
