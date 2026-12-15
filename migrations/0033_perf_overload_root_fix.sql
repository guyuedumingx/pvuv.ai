-- ============================================================================
-- Migration 0033: Overload & Slow-Query Root Fix (v3 Rollups & Partial Index)
--
-- Strictly additive & non-destructive:
--   - Only ALTER TABLE ... ADD COLUMN, CREATE TABLE IF NOT EXISTS,
--     and CREATE INDEX IF NOT EXISTS.
--   - Zero DROP TABLE / DROP COLUMN / DROP INDEX / DELETE / mutation of
--     historical data.
--   - Zero static references to retention-aged events_YYYYMM partitions.
--
-- Why:
--   Production forensics on pvuv-db (2.05 GB, ~1.95M rows in events_202612,
--   95% from interactive high-volume site Hy9hdxr5 where pageview is ~10%)
--   identified remaining multi-hundred-thousand to multi-million row scans:
--   1. breakdown(dim='goal') scanned 2.2M–3.7M rows over 7d/30d (5–12s -> 503).
--   2. eventsGoalsAgg(today) & street-summary goal queries scanned 570k rows
--      per call (1.17s each, fired 3–5x concurrently on page open).
--   3. breakdown(country/device/browser/os/size/bot_category/ai_crawler) did
--      full multi-day raw events heap lookups (236k–400k rows/call).
--   4. sessionAgg / street-summary engagement scanned full 7d/30d sessions
--      (157k+ rows, 569ms) instead of using exact daily integer sums.
--   5. cron batch updateProfiles() did a full 151k-row SCAN on visitor_profiles
--      for `WHERE interval_n > 0 AND last_seen > ?`.
-- ============================================================================

-- 1. Additive columns on rollup_site_daily (rollup_version = 3 marks rows with
--    exact session sums & settled-hour watermark populated):
--    - hourly_settled_until_ts: UTC ms boundary up to which today's completed
--      hours are finalized in rollup_site_hourly (0 on DST days or pre-v33).
--    - sess_* integer sums: exact additive numerators/denominators for 7d/30d
--      sessionAgg (all sessions) and street-summary engagement (clean sessions)
--      with zero weighted-average rounding drift.
ALTER TABLE rollup_site_daily ADD COLUMN hourly_settled_until_ts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN sess_total              INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN sess_clean              INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN sess_bounces            INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN sess_bounces_single     INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN sess_clean_bounces      INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN sess_dur_ms             INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN sess_visit_dur_ms       INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rollup_site_daily ADD COLUMN sess_clean_dur_ms       INTEGER NOT NULL DEFAULT 0;

-- 2. Additive hourly revenue column on rollup_site_hourly so settled hours of
--    today serve BOTH conversions AND event revenue without scanning 24h raw.
ALTER TABLE rollup_site_hourly ADD COLUMN revenue_usd REAL NOT NULL DEFAULT 0;

-- 3. Pre-aggregated daily custom-event (goal) breakdown (eliminates 2M–4M row
--    scans on breakdown(dim='goal') across 7d/30d).
CREATE TABLE IF NOT EXISTS rollup_goal_daily (
  site_id     TEXT NOT NULL,
  day         TEXT NOT NULL,
  event       TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  uv          INTEGER NOT NULL DEFAULT 0,
  count_clean INTEGER NOT NULL DEFAULT 0,
  revenue_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day, event)
);
CREATE INDEX IF NOT EXISTS idx_rgd_day ON rollup_goal_daily(day, site_id);

-- 4. Pre-aggregated daily low-cardinality pageview dimension breakdown
--    (dim IN 'country','device','browser','os','size','bot_category','ai_crawler').
CREATE TABLE IF NOT EXISTS rollup_dim_daily (
  site_id  TEXT NOT NULL,
  day      TEXT NOT NULL,
  dim      TEXT NOT NULL,
  value    TEXT NOT NULL,
  pv       INTEGER NOT NULL DEFAULT 0,
  uv       INTEGER NOT NULL DEFAULT 0,
  pv_clean INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day, dim, value)
);
CREATE INDEX IF NOT EXISTS idx_rdd_day ON rollup_dim_daily(day, site_id, dim);

-- 5. Partial index for cron batch updateProfiles() (`WHERE interval_n > 0 AND
--    last_seen > ?`). Because consumer inserts with interval_n = 0, single-hit
--    visitors incur ZERO index write overhead on the ingest hot path while
--    batch CV recomputation switches from a 151k-row full table SCAN to a
--    targeted index range SEARCH.
CREATE INDEX IF NOT EXISTS idx_vp_interval_last_seen
  ON visitor_profiles(last_seen)
  WHERE interval_n > 0;
