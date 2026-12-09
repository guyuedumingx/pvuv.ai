-- ============================================================================
-- Migration 0032: High-Volume Query Performance, Covering Partial Indexes,
-- Hourly Site Rollup, and Cross-View Visitor/Friction/Vitals Rollup Parity
--
-- Strictly additive & non-destructive:
--   - Only ALTER TABLE ... ADD COLUMN, CREATE TABLE IF NOT EXISTS,
--     and CREATE INDEX IF NOT EXISTS.
--   - Zero DROP TABLE / DROP COLUMN / DELETE / mutation of historical data.
--
-- Why:
--   High-volume sites (>500k events/week, e.g. interactive apps/games where
--   pageview is only ~12% of events) previously caused D1 10s overload errors
--   when overview, briefing, street-summary, quality, vitals, friction, and
--   404 queries scanned entire raw events_YYYYMM partitions concurrently.
--   Pre-aggregating per-verdict UVs, friction, 404s, vitals sums, and hourly
--   buckets in rollup tables + adding partial covering indexes on events_YYYYMM
--   cuts dashboard read volume by 10x–50x while keeping live-today exact.
-- ============================================================================

-- 1. Additive columns on rollup_site_daily (all default 0; rollup_version >= 2
--    signals that a day's row includes accurate v32 tallies & hourly buckets)
ALTER TABLE rollup_site_daily ADD COLUMN uv_clean         INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN uv_suspect       INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN uv_bot           INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN uv_crawler       INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN rage_count       INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN dead_count       INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN err_count        INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN quick_back_count INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN hits_404         INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN lcp_sum          REAL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN lcp_n            INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN cls_sum          REAL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN cls_n            INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN inp_sum          REAL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN inp_n            INTEGER DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN rollup_version   INTEGER DEFAULT 0;

-- 2. Additive hourly rollup table for fast multi-day Site Town / street-summary
--    24-hour distribution charts without scanning 30 days of raw events.
CREATE TABLE IF NOT EXISTS rollup_site_hourly (
  site_id     TEXT NOT NULL,
  day         TEXT NOT NULL,
  hour        INTEGER NOT NULL,
  visitors    INTEGER NOT NULL DEFAULT 0,
  pageviews   INTEGER NOT NULL DEFAULT 0,
  conversions INTEGER NOT NULL DEFAULT 0,
  bots        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day, hour)
);
CREATE INDEX IF NOT EXISTS idx_rsh_day ON rollup_site_hourly(day, site_id);

-- 3. Dynamic monthly partition covering partial indexes (idx_evYYYYMM_pv_agg,
--    _pv_flags, _404, _vitals, _friction) are declared in shared/events.ts and
--    shared/schema.sql and created sequentially on every existing events_YYYYMM
--    partition by cron's ensurePartitionSchema(). They are intentionally NOT
--    scoped to static events_202607 here because retention-aged databases drop
--    old monthly partitions and would fail with "no such table: events_202607".
