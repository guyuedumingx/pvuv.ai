-- ============================================================================
-- Phase 4: Deep User Behavior & Post-Mortem Engine
--   1. Timeline annotations (release / marketing / incident / note markers)
--   2. Idempotent revenue attribution table (SDK + Stripe/generic webhooks)
--   3. Per-site webhook signing secret (sites.webhook_secret)
--   4. Quick-back friction signal column on events (repaired across partitions
--      automatically via shared/events.ts EVENT_LATE_COLUMNS)
--   5. Daily visitor activity rollup + retention cohort indexes
--
-- Strictly additive & idempotent. Zero DROP TABLE / DROP COLUMN statements.
-- ============================================================================

-- 1. Per-site webhook signing secret for server-side revenue webhooks
ALTER TABLE sites ADD COLUMN webhook_secret TEXT;

-- 2. Quick-back friction counter on the initial partition (other partitions
--    gain this column automatically via ensureEventColumns / EVENT_LATE_COLUMNS)
ALTER TABLE events_202607 ADD COLUMN quick_back_count INTEGER;

-- 3. Timeline annotations (release flags, campaigns, incidents, notes)
CREATE TABLE IF NOT EXISTS annotations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id     TEXT NOT NULL,
  event_date  TEXT NOT NULL,                   -- YYYY-MM-DD in site's local timezone
  title       TEXT NOT NULL,
  category    TEXT NOT NULL DEFAULT 'release', -- release | marketing | incident | note
  url         TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_annotations_site_date ON annotations(site_id, event_date);

-- 4. Revenue attribution ledger (idempotent by site_id + order_id)
CREATE TABLE IF NOT EXISTS revenue_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id       TEXT NOT NULL,
  order_id      TEXT NOT NULL,
  visitor_id    TEXT,
  session_id    TEXT,
  user_id       TEXT,
  amount        REAL NOT NULL,
  currency      TEXT NOT NULL DEFAULT 'USD',
  amount_usd    REAL NOT NULL,
  product       TEXT,
  source        TEXT,
  channel       TEXT,
  campaign      TEXT,
  landing_page  TEXT,
  provider      TEXT NOT NULL DEFAULT 'sdk',   -- sdk | stripe | webhook
  metadata      TEXT,
  ts            INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE(site_id, order_id)
);
CREATE INDEX IF NOT EXISTS idx_rev_site_ts  ON revenue_events(site_id, ts);
CREATE INDEX IF NOT EXISTS idx_rev_site_vid ON revenue_events(site_id, visitor_id);
CREATE INDEX IF NOT EXISTS idx_rev_site_sid ON revenue_events(site_id, session_id);

-- 5. Daily clean-visitor activity for fast retention cohort lookups
CREATE TABLE IF NOT EXISTS visitor_daily (
  site_id     TEXT NOT NULL,
  day         TEXT NOT NULL,                   -- YYYY-MM-DD in site's local timezone
  visitor_id  TEXT NOT NULL,
  channel     TEXT,
  entry_page  TEXT,
  sessions    INTEGER DEFAULT 1,
  pageviews   INTEGER DEFAULT 0,
  conversions INTEGER DEFAULT 0,
  PRIMARY KEY (site_id, day, visitor_id)
);
CREATE INDEX IF NOT EXISTS idx_vd_site_vid ON visitor_daily(site_id, visitor_id, day);

-- 6. Supporting indexes for fast retention & session intent queries
CREATE INDEX IF NOT EXISTS idx_sess_site_verdict ON sessions(site_id, verdict, started_at);
CREATE INDEX IF NOT EXISTS idx_vp_site_first     ON visitor_profiles(site_id, first_seen);
