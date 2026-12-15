-- ============================================================================
-- pvuv.ai D1 schema — PROJECT_PLAN.md §9.2 (M1 DDL, incl. M2+ placeholders)
-- ============================================================================
-- Canonical schema (the full current shape). Applied incrementally via the
-- files in migrations/ — 0001_init.sql plus later additions. Keep in sync:
--   wrangler d1 migrations apply pvuv-db --local | --remote
--
-- Raw events are monthly-partitioned (events_YYYYMM). This file creates the
-- initial month; the consumer worker creates subsequent months on demand from
-- the same template (index prefix idx_evYYYYMM_*).
-- ============================================================================

-- deployment-level settings (homepage name/description, future prefs)
-- (added by migrations/0002_instance_settings.sql)
CREATE TABLE instance_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at INTEGER
);

-- personal API tokens (added by migrations/0014_api_tokens.sql) — the credential
-- the CLI, the MCP server and third-party integrations authenticate with.
-- Only an HMAC of each token is stored; the plaintext is shown once at creation.
CREATE TABLE api_tokens (
  token_id    TEXT PRIMARY KEY,          -- public identifier (safe to display/log)
  owner_id    TEXT NOT NULL,             -- users.user_id; the token acts as this owner
  name        TEXT NOT NULL,             -- human label, e.g. "Claude Desktop"
  token_hash  TEXT NOT NULL,             -- HMAC(HMAC_KEY, plaintext); never the token itself
  prefix      TEXT NOT NULL,             -- leading chars of the plaintext, for identification
  site_id     TEXT,                      -- NULL = all of this owner's sites; else one site
  created_at  INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at  INTEGER                    -- non-NULL = permanently unusable
);
CREATE UNIQUE INDEX idx_api_tokens_hash ON api_tokens(token_hash);
CREATE INDEX idx_api_tokens_owner ON api_tokens(owner_id, created_at);

-- users
CREATE TABLE users (
  user_id     TEXT PRIMARY KEY,
  email       TEXT UNIQUE,
  name        TEXT,
  created_at  INTEGER NOT NULL,
  status      TEXT DEFAULT 'active',
  timezone    TEXT DEFAULT 'UTC'             -- user default for new sites (added by 0004)
);

-- sites
CREATE TABLE sites (
  site_id         TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  owner_id        TEXT NOT NULL,
  allowed_domains TEXT NOT NULL,             -- JSON array
  adguard_mode    TEXT DEFAULT 'off',        -- off/loose/balanced/strict/custom
  adguard_config  TEXT,                      -- JSON custom thresholds/toggles
  adclient        TEXT,                      -- ca-pub-xxx
  settings        TEXT,
  created_at      INTEGER NOT NULL,
  status          TEXT DEFAULT 'active',
  timezone        TEXT DEFAULT 'UTC',        -- display/aggregation tz, IMMUTABLE (added by 0004)
  engaged_seconds INTEGER NOT NULL DEFAULT 15, -- GA4 engagement dwell threshold, set at creation (added by 0006)
  shadow_until    INTEGER,                   -- record-only until this instant, then enforce ads (added by 0008)
  public_token    TEXT,                      -- non-NULL = read-only public dashboard enabled (added by 0016)
  deleted_at      INTEGER,                   -- non-NULL = soft-deleted into recycle bin (added by 0022)
  webhook_secret  TEXT,                      -- per-site signing secret for revenue webhooks (added by 0023)
  public_config   TEXT,                      -- JSON privacy toggles for public share dashboard (added by 0025)
  parked          INTEGER NOT NULL DEFAULT 0,-- compat flag: 1 when lifecycle_status='parked' (added by 0028)
  parked_at       INTEGER,                   -- compat timestamp when parked (added by 0028)
  lifecycle_status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'sandbox' | 'parked' (added by 0029)
  status_changed_at INTEGER                  -- epoch ms when moved to sandbox/parked; NULL = active (added by 0029)
);
CREATE INDEX idx_sites_owner_parked ON sites(owner_id, parked, deleted_at);
CREATE INDEX idx_sites_deleted_lifecycle ON sites(deleted_at, lifecycle_status);

-- raw events (monthly-partitioned; initial month 202607)
CREATE TABLE events_202607 (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  eid           TEXT,                            -- dedup key (added by 0005)
  site_id       TEXT NOT NULL,
  event         TEXT NOT NULL,
  visitor_id    TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  user_id       TEXT,
  url           TEXT NOT NULL,
  hostname      TEXT NOT NULL,
  path          TEXT NOT NULL,
  referrer      TEXT,
  ref_domain    TEXT,
  utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, utm_term TEXT, utm_content TEXT,
  click_id TEXT, click_id_type TEXT,
  extra_params TEXT,
  country TEXT, region TEXT, city TEXT,
  browser TEXT, os TEXT, device_type TEXT,
  screen_w INTEGER, screen_h INTEGER,
  lang TEXT,
  ip_hash TEXT, ip24_hash TEXT,
  asn INTEGER, asn_type TEXT,
  fp_hash TEXT,
  duration_ms INTEGER, scroll_depth INTEGER, had_interaction INTEGER DEFAULT 0,
  had_pointer INTEGER,             -- pointer/keyboard only; NULL = loader predates the split (0021)
  revenue REAL, revenue_usd REAL, currency TEXT,
  props TEXT,
  ft_source TEXT, ft_medium TEXT, ft_campaign TEXT, ft_referrer TEXT,
  bot_score INTEGER DEFAULT 0,
  verdict TEXT DEFAULT 'clean',
  bot_flags INTEGER DEFAULT 0,
  score_stage TEXT DEFAULT 'realtime',
  bot_category TEXT,             -- crawler category from the imported bot directory (0013); descriptive only
  -- Core Web Vitals, reported once per page load on the first behavior carrier (0016)
  lcp_ms INTEGER, cls REAL, inp_ms INTEGER, fcp_ms INTEGER, ttfb_ms INTEGER,
  -- frustration/error deltas on page_pulse / page_leave carriers (0017, 0023)
  err_count INTEGER, rage_count INTEGER, dead_count INTEGER, quick_back_count INTEGER,
  -- transport fingerprint: JA4-inspired own-implementation hash + RTT + protocol (0018)
  tls_fp TEXT, tcp_rtt INTEGER, http_protocol TEXT,
  -- 404 tracking, app release tag, and A/B experiment exposure fields (0022)
  http_status INTEGER, release TEXT, experiment TEXT, variant TEXT,
  -- ingestion channel: 'sdk' (browser) or 's2s' (server-side API) (0025)
  source_channel TEXT,
  ts INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_ev202607_eid ON events_202607(eid);
CREATE INDEX idx_ev202607_site_ts ON events_202607(site_id, ts);
CREATE INDEX idx_ev202607_site_ev_ts ON events_202607(site_id, event, ts);
CREATE INDEX idx_ev202607_visitor ON events_202607(site_id, visitor_id);
CREATE INDEX idx_ev202607_session ON events_202607(session_id);
CREATE INDEX idx_ev202607_verdict ON events_202607(site_id, verdict, ts);
CREATE INDEX idx_ev202607_path    ON events_202607(site_id, path);
CREATE INDEX idx_ev202607_botcat ON events_202607(site_id, bot_category, ts);
CREATE INDEX idx_ev202607_exp    ON events_202607(site_id, experiment, ts);
CREATE INDEX idx_ev202607_pv_agg ON events_202607(site_id, event, ts, visitor_id, session_id, verdict) WHERE event = 'pageview';
CREATE INDEX idx_ev202607_pv_flags ON events_202607(site_id, event, ts, bot_flags, verdict) WHERE event = 'pageview' AND bot_flags != 0;
CREATE INDEX idx_ev202607_404 ON events_202607(site_id, ts, hostname, path, visitor_id, verdict, referrer, http_status, event) WHERE http_status = 404 OR event = '404';
CREATE INDEX idx_ev202607_vitals ON events_202607(site_id, ts, hostname, path, verdict, lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms, event) WHERE event IN ('page_leave','page_pulse') AND (lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL OR fcp_ms IS NOT NULL OR ttfb_ms IS NOT NULL);
CREATE INDEX idx_ev202607_friction ON events_202607(site_id, ts, path, visitor_id, verdict, rage_count, dead_count, err_count, quick_back_count, event) WHERE event IN ('page_leave','page_pulse') AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0);
CREATE INDEX idx_ev202607_conv ON events_202607(site_id, ts, visitor_id, verdict, event) WHERE event NOT IN ('pageview','page_leave','page_pulse','outbound_click','identify','form_start','form_submit','404','$experiment','exposure','experiment_exposure','$outbound','$download','$site_search','$form_abandon');

-- sessions
CREATE TABLE sessions (
  session_id   TEXT NOT NULL,
  site_id      TEXT NOT NULL,
  visitor_id   TEXT NOT NULL,
  user_id      TEXT,
  entry_page   TEXT, exit_page TEXT, entry_host TEXT,
  pageviews INTEGER DEFAULT 0, events_count INTEGER DEFAULT 0,
  duration_ms INTEGER DEFAULT 0, had_interaction INTEGER DEFAULT 0,
  had_pointer INTEGER,             -- pointer/keyboard only; NULL = never reported (0021)
  is_bounce INTEGER,
  source TEXT, medium TEXT, campaign TEXT, referrer TEXT,
  country TEXT, device_type TEXT,
  bot_score INTEGER DEFAULT 0, verdict TEXT DEFAULT 'clean', bot_flags INTEGER DEFAULT 0,
  started_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL,
  last_pageview_at INTEGER,        -- ts of the session's latest pageview (added by 0010; combined with duration_ms & last_active_at for visit_duration_ms)
  channel TEXT,                    -- GA4-style default channel group, from shared/channel.ts (added by 0016)
  -- keyed per site: _pv_sid is shared across sibling subdomains, so two sites on
  -- the same registrable domain must not merge sessions (added by 0009)
  PRIMARY KEY (site_id, session_id)
);
CREATE INDEX idx_sess_site ON sessions(site_id, started_at);
CREATE INDEX idx_sess_visitor ON sessions(site_id, visitor_id);

-- identity map
CREATE TABLE identities (
  site_id TEXT NOT NULL, user_id TEXT NOT NULL, visitor_id TEXT NOT NULL,
  traits TEXT, first_seen INTEGER, last_seen INTEGER,
  PRIMARY KEY (site_id, user_id, visitor_id)
);

-- visitor profiles (incrementally updated by batch analysis)
CREATE TABLE visitor_profiles (
  site_id TEXT NOT NULL, visitor_id TEXT NOT NULL,
  events_count INTEGER DEFAULT 0, sessions_count INTEGER DEFAULT 0,
  interval_mean REAL, interval_m2 REAL, interval_cv REAL,
  interval_n INTEGER NOT NULL DEFAULT 0,  -- Welford sample count (added by 0007)
  active_hours INTEGER,
  fp_hash TEXT, ip24_hash TEXT, asn INTEGER,
  bot_score INTEGER DEFAULT 0, verdict TEXT DEFAULT 'clean',
  first_seen INTEGER, last_seen INTEGER,
  PRIMARY KEY (site_id, visitor_id)
);
-- NOTE: visitor_profiles is mostly read by its primary key. Indexes on
-- fp_hash / ip24_hash were dropped in migration 0020 — the cluster analysis
-- groups those columns over the EVENTS tables, so the indexes only cost a
-- write on every event. Migration 0033 adds a partial index on last_seen for
-- rows with interval_n > 0 so cron batch CV recomputation avoids full scans
-- without adding write overhead to single-event consumer upserts.
CREATE INDEX idx_vp_interval_last_seen ON visitor_profiles(last_seen) WHERE interval_n > 0;

-- daily rollups (with clean bucket)
CREATE TABLE rollup_page_daily (
  site_id TEXT, day TEXT, hostname TEXT, path TEXT,
  pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0, sessions INTEGER DEFAULT 0,
  bounces INTEGER DEFAULT 0, total_duration_ms INTEGER DEFAULT 0,
  pv_clean INTEGER DEFAULT 0, uv_clean INTEGER DEFAULT 0,
  PRIMARY KEY (site_id, day, hostname, path)
);
CREATE TABLE rollup_source_daily (
  site_id TEXT, day TEXT, source TEXT, medium TEXT, campaign TEXT,
  pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0, sessions INTEGER DEFAULT 0,
  conversions INTEGER DEFAULT 0, revenue_usd REAL DEFAULT 0,
  pv_clean INTEGER DEFAULT 0, uv_clean INTEGER DEFAULT 0,
  PRIMARY KEY (site_id, day, source, medium, campaign)
);
CREATE TABLE rollup_site_daily (
  site_id TEXT, day TEXT,
  pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0, sessions INTEGER DEFAULT 0,
  bounce_rate REAL,               -- GA4 engagement-based bounce (1 − engaged)
  bounce_rate_single REAL,        -- single-page bounce (UA/Plausible style; added by 0006)
  avg_duration_ms INTEGER,        -- GA4-style foreground visible engaged dwell (sum of active time, incl. exit page)
  visit_duration_ms INTEGER,      -- Total visit duration (incl. single-page & exit-page dwell, bounded against abandoned tabs; >= avg_duration_ms)
  bot_count INTEGER DEFAULT 0, suspect_count INTEGER DEFAULT 0,
  crawler_count INTEGER DEFAULT 0, clean_count INTEGER DEFAULT 0,
  conversions INTEGER DEFAULT 0, revenue_usd REAL DEFAULT 0,
  -- hot flag tallies + per-verdict engaged pageviews, denormalized so the
  -- alerts/adguard endpoints read completed days here instead of scanning raw
  -- events (added by 0012). All SUMMABLE (never DISTINCT) → exact across days.
  dc_pv INTEGER DEFAULT 0, zero_pv INTEGER DEFAULT 0,
  fake_pv INTEGER DEFAULT 0, search_ref_pv INTEGER DEFAULT 0,
  clean_eng_pv INTEGER DEFAULT 0, suspect_eng_pv INTEGER DEFAULT 0,
  bot_eng_pv INTEGER DEFAULT 0, crawler_eng_pv INTEGER DEFAULT 0,
  -- high-volume perf & cross-view parity columns (added by 0032)
  uv_clean INTEGER DEFAULT 0, uv_suspect INTEGER DEFAULT 0,
  uv_bot INTEGER DEFAULT 0, uv_crawler INTEGER DEFAULT 0,
  rage_count INTEGER DEFAULT 0, dead_count INTEGER DEFAULT 0,
  err_count INTEGER DEFAULT 0, quick_back_count INTEGER DEFAULT 0,
  hits_404 INTEGER DEFAULT 0,
  lcp_sum REAL DEFAULT 0, lcp_n INTEGER DEFAULT 0,
  cls_sum REAL DEFAULT 0, cls_n INTEGER DEFAULT 0,
  inp_sum REAL DEFAULT 0, inp_n INTEGER DEFAULT 0,
  rollup_version INTEGER DEFAULT 0,
  -- v3 overload-fix columns: today settled-hour watermark & exact session sums (added by 0033)
  hourly_settled_until_ts INTEGER NOT NULL DEFAULT 0,
  sess_total INTEGER NOT NULL DEFAULT 0,
  sess_clean INTEGER NOT NULL DEFAULT 0,
  sess_bounces INTEGER NOT NULL DEFAULT 0,
  sess_bounces_single INTEGER NOT NULL DEFAULT 0,
  sess_clean_bounces INTEGER NOT NULL DEFAULT 0,
  sess_dur_ms INTEGER NOT NULL DEFAULT 0,
  sess_visit_dur_ms INTEGER NOT NULL DEFAULT 0,
  sess_clean_dur_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day)
);

-- hourly per-site rollup for fast multi-day street/town 24h distributions & settled-today goals (added by 0032, revenue_usd by 0033)
CREATE TABLE rollup_site_hourly (
  site_id     TEXT NOT NULL,
  day         TEXT NOT NULL,
  hour        INTEGER NOT NULL,
  visitors    INTEGER NOT NULL DEFAULT 0,
  pageviews   INTEGER NOT NULL DEFAULT 0,
  conversions INTEGER NOT NULL DEFAULT 0,
  bots        INTEGER NOT NULL DEFAULT 0,
  revenue_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day, hour)
);
CREATE INDEX idx_rsh_day ON rollup_site_hourly(day, site_id);

-- daily custom-event (goal) rollup for fast 7d/30d goal breakdowns (added by 0033)
CREATE TABLE rollup_goal_daily (
  site_id     TEXT NOT NULL,
  day         TEXT NOT NULL,
  event       TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  uv          INTEGER NOT NULL DEFAULT 0,
  count_clean INTEGER NOT NULL DEFAULT 0,
  revenue_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day, event)
);
CREATE INDEX idx_rgd_day ON rollup_goal_daily(day, site_id);

-- daily low-cardinality pageview dimension rollup (added by 0033)
CREATE TABLE rollup_dim_daily (
  site_id  TEXT NOT NULL,
  day      TEXT NOT NULL,
  dim      TEXT NOT NULL,
  value    TEXT NOT NULL,
  pv       INTEGER NOT NULL DEFAULT 0,
  uv       INTEGER NOT NULL DEFAULT 0,
  pv_clean INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day, dim, value)
);
CREATE INDEX idx_rdd_day ON rollup_dim_daily(day, site_id, dim);

-- Cloudflare edge request counts (optional; added by 0015_edge_requests.sql).
-- Populated by the daily cron ONLY when the deployer has supplied a read-only
-- Cloudflare API token. The gap between html_requests and pageviews is traffic
-- that fetched HTML but never ran JavaScript — AI crawlers, scrapers, feeds.
CREATE TABLE rollup_edge_daily (
  site_id       TEXT NOT NULL,
  day           TEXT NOT NULL,          -- YYYY-MM-DD in the site's timezone
  requests      INTEGER DEFAULT 0,      -- all eyeball requests (assets included)
  html_requests INTEGER DEFAULT 0,      -- HTML responses only — comparable to pageviews
  zone_tag      TEXT,
  updated_at    INTEGER,
  PRIMARY KEY (site_id, day)
);
CREATE TABLE rollup_edge_agent_daily (
  site_id    TEXT NOT NULL,
  day        TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  requests   INTEGER DEFAULT 0,
  PRIMARY KEY (site_id, day, user_agent)
);
CREATE INDEX idx_edge_agent_site_day ON rollup_edge_agent_daily(site_id, day, requests);

-- clusters / anomalies / AI (M2+, created in M1 as placeholders)
CREATE TABLE cluster_flags (
  cluster_id TEXT PRIMARY KEY, site_id TEXT,
  type TEXT, member_count INTEGER, evidence TEXT,
  action TEXT DEFAULT 'observe', created_at INTEGER, expires_at INTEGER
);
CREATE TABLE anomaly_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id TEXT, day TEXT, dimension TEXT,
  baseline REAL, actual REAL, deviation REAL,
  related_cluster TEXT, evidence TEXT,
  status TEXT DEFAULT 'pending', created_at INTEGER
);
-- saved conversion funnels (migration 0019) — see that file for the rationale
CREATE TABLE funnels (
  site_id    TEXT NOT NULL,
  funnel_id  TEXT NOT NULL,
  name       TEXT NOT NULL,
  steps      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (site_id, funnel_id)
);
CREATE INDEX idx_funnels_site ON funnels(site_id, updated_at);

CREATE TABLE ai_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id TEXT, period TEXT, kind TEXT,
  content TEXT, data_snapshot TEXT, created_at INTEGER
);

-- expected tracking plan events per site (migration 0022)
CREATE TABLE tracking_plans (
  site_id        TEXT NOT NULL,
  event_name     TEXT NOT NULL,
  description    TEXT,
  required_props TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (site_id, event_name)
);
CREATE INDEX idx_tracking_plans_site ON tracking_plans(site_id, updated_at);

-- timeline annotations (migration 0023)
CREATE TABLE annotations (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  site_id     TEXT NOT NULL,
  event_date  TEXT NOT NULL,
  title       TEXT NOT NULL,
  category    TEXT NOT NULL DEFAULT 'release',
  url         TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_annotations_site_date ON annotations(site_id, event_date);

-- revenue attribution ledger (migration 0023)
CREATE TABLE revenue_events (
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
  provider      TEXT NOT NULL DEFAULT 'sdk',
  metadata      TEXT,
  ts            INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  UNIQUE(site_id, order_id)
);
CREATE INDEX idx_rev_site_ts  ON revenue_events(site_id, ts);
CREATE INDEX idx_rev_site_vid ON revenue_events(site_id, visitor_id);
CREATE INDEX idx_rev_site_sid ON revenue_events(site_id, session_id);

-- daily clean-visitor activity rollup (migration 0023)
CREATE TABLE visitor_daily (
  site_id     TEXT NOT NULL,
  day         TEXT NOT NULL,
  visitor_id  TEXT NOT NULL,
  channel     TEXT,
  entry_page  TEXT,
  sessions    INTEGER DEFAULT 1,
  pageviews   INTEGER DEFAULT 0,
  conversions INTEGER DEFAULT 0,
  PRIMARY KEY (site_id, day, visitor_id)
);
CREATE INDEX idx_vd_site_vid ON visitor_daily(site_id, visitor_id, day);
CREATE INDEX idx_sess_site_verdict ON sessions(site_id, verdict, started_at);
CREATE INDEX idx_vp_site_first     ON visitor_profiles(site_id, first_seen);

-- Phase 5: Agent Collaboration Engine (migration 0024)
CREATE TABLE agent_api_keys (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL DEFAULT 'admin',
  name          TEXT NOT NULL,
  key_prefix    TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  scopes_json   TEXT NOT NULL,
  site_ids_json TEXT,
  last_used_at  INTEGER,
  expires_at    INTEGER,
  revoked_at    INTEGER,
  created_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_agent_keys_hash  ON agent_api_keys(key_hash);
CREATE INDEX idx_agent_keys_owner ON agent_api_keys(owner_id, created_at);

CREATE TABLE agent_audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id      TEXT,
  key_name    TEXT NOT NULL,
  action      TEXT NOT NULL,
  site_id     TEXT,
  summary     TEXT,
  status      TEXT NOT NULL DEFAULT 'ok',
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_agent_audit_created ON agent_audit_log(created_at);
CREATE INDEX idx_agent_audit_site    ON agent_audit_log(site_id, created_at);

CREATE TABLE optimization_items (
  id                  TEXT PRIMARY KEY,
  site_id             TEXT NOT NULL,
  title               TEXT NOT NULL,
  source_type         TEXT NOT NULL DEFAULT 'manual',
  target_path         TEXT,
  metric_key          TEXT NOT NULL DEFAULT 'friction_score',
  baseline_value      REAL,
  target_direction    TEXT NOT NULL DEFAULT 'down',
  status              TEXT NOT NULL DEFAULT 'open',
  annotation_id       INTEGER,
  verify_window_hours INTEGER NOT NULL DEFAULT 48,
  deployed_at         INTEGER,
  verified_at         INTEGER,
  post_value          REAL,
  delta_pct           REAL,
  verdict_summary     TEXT,
  agent_context_json  TEXT,
  created_at          INTEGER NOT NULL
);
CREATE INDEX idx_opt_items_site   ON optimization_items(site_id, created_at);
CREATE INDEX idx_opt_items_status ON optimization_items(status, deployed_at);

CREATE TABLE agent_handoff_webhooks (
  id             TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL DEFAULT 'admin',
  name           TEXT NOT NULL,
  webhook_url    TEXT NOT NULL,
  webhook_format TEXT NOT NULL DEFAULT 'orca',
  auth_header    TEXT,
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX idx_handoff_wh_owner ON agent_handoff_webhooks(owner_id, enabled);

CREATE TABLE alert_rules (
  id                TEXT PRIMARY KEY,
  owner_id          TEXT NOT NULL DEFAULT 'admin',
  site_id           TEXT NOT NULL DEFAULT '*',
  name              TEXT NOT NULL,
  rule_type         TEXT NOT NULL,
  threshold_json    TEXT NOT NULL DEFAULT '{}',
  webhook_url       TEXT NOT NULL,
  webhook_format    TEXT NOT NULL DEFAULT 'generic',
  cooldown_minutes  INTEGER NOT NULL DEFAULT 180,
  enabled           INTEGER NOT NULL DEFAULT 1,
  last_triggered_at INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX idx_alert_rules_enabled ON alert_rules(enabled, site_id);

CREATE TABLE alert_deliveries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id       TEXT NOT NULL,
  site_id       TEXT NOT NULL,
  rule_type     TEXT NOT NULL,
  severity      TEXT NOT NULL DEFAULT 'warn',
  title         TEXT NOT NULL,
  summary       TEXT NOT NULL,
  payload_json  TEXT,
  http_status   INTEGER,
  response_body TEXT,
  ok            INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_alert_deliv_created ON alert_deliveries(created_at);
CREATE INDEX idx_alert_deliv_rule    ON alert_deliveries(rule_id, created_at);

-- Phase 6: Pro Analytics Suite (migration 0025)
CREATE TABLE gsc_connections (
  site_id         TEXT PRIMARY KEY,
  property_url    TEXT NOT NULL,
  auth_type       TEXT NOT NULL DEFAULT 'csv',
  credentials_enc TEXT,
  client_email    TEXT,
  status          TEXT NOT NULL DEFAULT 'connected',
  last_synced_at  INTEGER,
  last_sync_rows  INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE gsc_daily_metrics (
  site_id      TEXT NOT NULL,
  date         TEXT NOT NULL,
  query        TEXT NOT NULL,
  page         TEXT NOT NULL,
  country      TEXT NOT NULL DEFAULT '',
  device       TEXT NOT NULL DEFAULT '',
  clicks       INTEGER NOT NULL DEFAULT 0,
  impressions  INTEGER NOT NULL DEFAULT 0,
  ctr          REAL NOT NULL DEFAULT 0,
  position     REAL NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (site_id, date, query, page, country, device)
);
CREATE INDEX idx_gsc_site_date  ON gsc_daily_metrics(site_id, date);
CREATE INDEX idx_gsc_site_query ON gsc_daily_metrics(site_id, query, date);
CREATE INDEX idx_gsc_site_page  ON gsc_daily_metrics(site_id, page, date);

CREATE TABLE saved_segments (
  id           TEXT PRIMARY KEY,
  site_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  description  TEXT,
  filters_json TEXT NOT NULL,
  color        TEXT NOT NULL DEFAULT '#2563eb',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX idx_segments_site ON saved_segments(site_id, created_at);

CREATE TABLE site_s2s_keys (
  id           TEXT PRIMARY KEY,
  site_id      TEXT NOT NULL,
  name         TEXT NOT NULL,
  key_prefix   TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  last_used_at INTEGER,
  revoked_at   INTEGER,
  created_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_s2s_keys_hash ON site_s2s_keys(key_hash);
CREATE INDEX idx_s2s_keys_site        ON site_s2s_keys(site_id, created_at);

CREATE TABLE backup_snapshots (
  id           TEXT PRIMARY KEY,
  site_id      TEXT NOT NULL,
  snapshot_day TEXT NOT NULL,
  storage_type TEXT NOT NULL DEFAULT 'r2',
  object_key   TEXT NOT NULL,
  row_counts   TEXT,
  bytes        INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'ok',
  error        TEXT,
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_backup_site_day ON backup_snapshots(site_id, snapshot_day);

-- site memos & site knowledge base (migrations 0026 + 0027)
CREATE TABLE site_memos (
  id            TEXT PRIMARY KEY,
  site_id       TEXT NOT NULL,
  entry_type    TEXT NOT NULL DEFAULT 'log',
  title         TEXT NOT NULL,
  body          TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT 'note',
  author_type   TEXT NOT NULL DEFAULT 'human',
  author_name   TEXT NOT NULL DEFAULT '',
  version       TEXT DEFAULT '',
  url           TEXT DEFAULT '',
  tags          TEXT DEFAULT '[]',
  occurred_at   TEXT NOT NULL,
  pinned        INTEGER NOT NULL DEFAULT 0,
  annotation_id TEXT DEFAULT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX idx_site_memos_list
  ON site_memos(site_id, pinned DESC, occurred_at DESC, created_at DESC);
CREATE INDEX idx_site_memos_filter
  ON site_memos(site_id, category, author_type, occurred_at DESC);
CREATE INDEX idx_site_memos_entry_type
  ON site_memos(site_id, entry_type, pinned DESC, occurred_at DESC, created_at DESC);

-- site roadmaps & unified iteration plans (migrations 0030 + 0031)
CREATE TABLE site_roadmap_profiles (
  site_id                   TEXT PRIMARY KEY,
  north_star_goal           TEXT NOT NULL DEFAULT '',
  core_positioning          TEXT NOT NULL DEFAULT '',
  owner_agent               TEXT NOT NULL DEFAULT '云端管家',
  plan_version              INTEGER NOT NULL DEFAULT 1,
  repo_url                  TEXT NOT NULL DEFAULT '',
  default_branch            TEXT NOT NULL DEFAULT 'main',
  deploy_pipeline           TEXT NOT NULL DEFAULT '',
  deploy_verify_cmd         TEXT NOT NULL DEFAULT '',
  seo_policy                TEXT NOT NULL DEFAULT 'growth',
  min_release_interval_days INTEGER NOT NULL DEFAULT 7,
  release_policy_note       TEXT NOT NULL DEFAULT '',
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL
);

CREATE TABLE site_roadmap_steps (
  id                TEXT PRIMARY KEY,
  site_id           TEXT NOT NULL,
  step_order        INTEGER NOT NULL,
  phase             TEXT NOT NULL DEFAULT '',
  category          TEXT NOT NULL DEFAULT 'product',
  horizon           TEXT NOT NULL DEFAULT 'next',
  seo_impact        TEXT NOT NULL DEFAULT 'positive',
  title             TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  rationale         TEXT NOT NULL DEFAULT '',
  evidence_refs     TEXT NOT NULL DEFAULT '[]',
  verification_plan TEXT NOT NULL DEFAULT '',
  fallback_plan     TEXT NOT NULL DEFAULT '',
  baseline_snapshot TEXT NOT NULL DEFAULT '',
  effect_summary    TEXT NOT NULL DEFAULT '',
  target_metric     TEXT NOT NULL DEFAULT '',
  target_date       TEXT,
  status            TEXT NOT NULL DEFAULT 'planned',
  actual_result     TEXT NOT NULL DEFAULT '',
  achieved_at       INTEGER,
  linked_memo_id    TEXT,
  source            TEXT NOT NULL DEFAULT '',
  assigned_agent    TEXT NOT NULL DEFAULT '',
  created_by_type   TEXT NOT NULL DEFAULT 'human',
  created_by_name   TEXT NOT NULL DEFAULT '',
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX idx_roadmap_steps_site_order ON site_roadmap_steps(site_id, step_order);
CREATE INDEX idx_roadmap_steps_status     ON site_roadmap_steps(site_id, status);
CREATE INDEX idx_roadmap_steps_target_date ON site_roadmap_steps(target_date);

CREATE TABLE site_roadmap_revisions (
  id         TEXT PRIMARY KEY,
  site_id    TEXT NOT NULL,
  step_id    TEXT,
  action     TEXT NOT NULL,
  actor_type TEXT NOT NULL DEFAULT 'human',
  actor_name TEXT NOT NULL DEFAULT '',
  reason     TEXT NOT NULL DEFAULT '',
  summary    TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_roadmap_revisions_site_time ON site_roadmap_revisions(site_id, created_at DESC);
