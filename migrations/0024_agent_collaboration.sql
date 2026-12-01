-- ============================================================================
-- Phase 5: Agent Collaboration Engine
--   1. Scoped Agent API Keys (SHA-256 hashed, never plaintext) & Audit Log
--   2. Optimization Ledger (Agent Handoff + 48h/7d Post-Release Auto-Verification)
--   3. Agent Handoff Webhooks (Orca / Generic / Slack / Feishu / Telegram)
--   4. Proactive Anomaly & Crash Alert Rules + Delivery History
--
-- Strictly additive & idempotent. Zero DROP TABLE / DROP COLUMN statements.
-- ============================================================================

-- 1. Scoped Agent API keys (pvuv_ak_..., SHA-256 hash only)
CREATE TABLE IF NOT EXISTS agent_api_keys (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL DEFAULT 'admin',
  name          TEXT NOT NULL,
  key_prefix    TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  scopes_json   TEXT NOT NULL,                 -- JSON array: read | sql | annotate | write_sites | webhooks | admin
  site_ids_json TEXT,                          -- NULL = all owner's sites; else JSON array of allowed site_ids
  last_used_at  INTEGER,
  expires_at    INTEGER,
  revoked_at    INTEGER,
  created_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_keys_hash  ON agent_api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_agent_keys_owner ON agent_api_keys(owner_id, created_at);

-- 2. Agent call audit log (mutating calls, SQL sandbox calls, denied attempts)
CREATE TABLE IF NOT EXISTS agent_audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id      TEXT,
  key_name    TEXT NOT NULL,
  action      TEXT NOT NULL,
  site_id     TEXT,
  summary     TEXT,
  status      TEXT NOT NULL DEFAULT 'ok',      -- ok | denied | error
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_audit_created ON agent_audit_log(created_at);
CREATE INDEX IF NOT EXISTS idx_agent_audit_site    ON agent_audit_log(site_id, created_at);

-- 3. Optimization Ledger + 48h/7d post-release auto-verification loop
CREATE TABLE IF NOT EXISTS optimization_items (
  id                  TEXT PRIMARY KEY,
  site_id             TEXT NOT NULL,
  title               TEXT NOT NULL,
  source_type         TEXT NOT NULL DEFAULT 'manual', -- friction | error | 404 | funnel | tracking | vitals | manual
  target_path         TEXT,
  metric_key          TEXT NOT NULL DEFAULT 'friction_score',
  baseline_value      REAL,
  target_direction    TEXT NOT NULL DEFAULT 'down',   -- down | up
  status              TEXT NOT NULL DEFAULT 'open',   -- open | handed_off | deployed | verified_improved | verified_unchanged | verified_regressed | dismissed
  annotation_id       INTEGER,
  verify_window_hours INTEGER NOT NULL DEFAULT 48,    -- 48 or 168 (7d)
  deployed_at         INTEGER,
  verified_at         INTEGER,
  post_value          REAL,
  delta_pct           REAL,
  verdict_summary     TEXT,
  agent_context_json  TEXT,
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_opt_items_site   ON optimization_items(site_id, created_at);
CREATE INDEX IF NOT EXISTS idx_opt_items_status ON optimization_items(status, deployed_at);

-- 4. Agent Handoff Webhooks (e.g. Orca Automation Webhook for one-click dispatch)
CREATE TABLE IF NOT EXISTS agent_handoff_webhooks (
  id             TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL DEFAULT 'admin',
  name           TEXT NOT NULL,
  webhook_url    TEXT NOT NULL,
  webhook_format TEXT NOT NULL DEFAULT 'orca',        -- orca | generic | slack | feishu | telegram
  auth_header    TEXT,
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_handoff_wh_owner ON agent_handoff_webhooks(owner_id, enabled);

-- 5. Proactive Anomaly & Crash Alert Rules
CREATE TABLE IF NOT EXISTS alert_rules (
  id                TEXT PRIMARY KEY,
  owner_id          TEXT NOT NULL DEFAULT 'admin',
  site_id           TEXT NOT NULL DEFAULT '*',        -- '*' = all sites or specific site_id
  name              TEXT NOT NULL,
  rule_type         TEXT NOT NULL,                    -- traffic_drop | traffic_zero | traffic_spike | js_error_spike | 404_spike | human_share_drop | revenue_received | milestone_reached
  threshold_json    TEXT NOT NULL DEFAULT '{}',
  webhook_url       TEXT NOT NULL,
  webhook_format    TEXT NOT NULL DEFAULT 'generic',  -- generic | orca | slack | feishu | telegram
  cooldown_minutes  INTEGER NOT NULL DEFAULT 180,
  enabled           INTEGER NOT NULL DEFAULT 1,
  last_triggered_at INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_rules_enabled ON alert_rules(enabled, site_id);

-- 6. Alert delivery history log
CREATE TABLE IF NOT EXISTS alert_deliveries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  rule_id       TEXT NOT NULL,
  site_id       TEXT NOT NULL,
  rule_type     TEXT NOT NULL,
  severity      TEXT NOT NULL DEFAULT 'warn',         -- info | warn | critical
  title         TEXT NOT NULL,
  summary       TEXT NOT NULL,
  payload_json  TEXT,
  http_status   INTEGER,
  response_body TEXT,
  ok            INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_deliv_created ON alert_deliveries(created_at);
CREATE INDEX IF NOT EXISTS idx_alert_deliv_rule    ON alert_deliveries(rule_id, created_at);
