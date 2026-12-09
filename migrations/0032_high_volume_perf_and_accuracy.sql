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

-- 3. Partial covering indexes on the initial partition (events_202607).
--    Existing monthly partitions (e.g. events_202612) receive these same
--    indexes automatically via shared/events.ts + cron ensurePartitionSchema().
--    Note: events_YYYYMM has 70 columns (ts is col 68 >= 63, overflowing
--    SQLite's 64-bit colUsed bitmask), so `event` is explicitly included in the
--    leading/key columns alongside all projected columns (hostname, verdict,
--    referrer, etc.) to guarantee COVERING INDEX plans without ANALYZE.
CREATE INDEX IF NOT EXISTS idx_ev202607_pv_agg
  ON events_202607(site_id, event, ts, visitor_id, session_id, verdict)
  WHERE event = 'pageview';

CREATE INDEX IF NOT EXISTS idx_ev202607_pv_flags
  ON events_202607(site_id, event, ts, bot_flags, verdict)
  WHERE event = 'pageview' AND bot_flags != 0;

CREATE INDEX IF NOT EXISTS idx_ev202607_404
  ON events_202607(site_id, ts, hostname, path, visitor_id, verdict, referrer, http_status, event)
  WHERE http_status = 404 OR event = '404';

CREATE INDEX IF NOT EXISTS idx_ev202607_vitals
  ON events_202607(site_id, ts, hostname, path, verdict, lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms, event)
  WHERE event IN ('page_leave','page_pulse')
    AND (lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL OR fcp_ms IS NOT NULL OR ttfb_ms IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_ev202607_friction
  ON events_202607(site_id, ts, path, visitor_id, verdict, rage_count, dead_count, err_count, quick_back_count, event)
  WHERE event IN ('page_leave','page_pulse')
    AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0);
