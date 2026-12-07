-- ============================================================================
-- Site Roadmaps: Single Source of Truth for per-site strategic direction,
-- sequential milestone steps, target dates/metrics, verification check-ins,
-- and change-audit revisions.
--
-- Strictly additive & idempotent. Zero DROP TABLE / DROP COLUMN statements.
-- ============================================================================

CREATE TABLE IF NOT EXISTS site_roadmap_profiles (
  site_id          TEXT PRIMARY KEY,
  north_star_goal  TEXT NOT NULL DEFAULT '',
  core_positioning TEXT NOT NULL DEFAULT '',
  owner_agent      TEXT NOT NULL DEFAULT '云端管家',
  plan_version     INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS site_roadmap_steps (
  id              TEXT PRIMARY KEY,
  site_id         TEXT NOT NULL,
  step_order      INTEGER NOT NULL,
  phase           TEXT NOT NULL DEFAULT '',
  category        TEXT NOT NULL DEFAULT 'product', -- product | seo | content | monetization | growth | ops | tech
  title           TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  target_metric   TEXT NOT NULL DEFAULT '',
  target_date     TEXT,                            -- YYYY-MM-DD
  status          TEXT NOT NULL DEFAULT 'planned', -- planned | in_progress | achieved | partial | missed | blocked | skipped
  actual_result   TEXT NOT NULL DEFAULT '',
  achieved_at     INTEGER,                         -- epoch ms
  linked_memo_id  TEXT,                            -- optional site_memos.id
  source          TEXT NOT NULL DEFAULT '',
  assigned_agent  TEXT NOT NULL DEFAULT '',
  created_by_type TEXT NOT NULL DEFAULT 'human',   -- human | ai
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_roadmap_steps_site_order
  ON site_roadmap_steps(site_id, step_order);

CREATE INDEX IF NOT EXISTS idx_roadmap_steps_status
  ON site_roadmap_steps(site_id, status);

CREATE INDEX IF NOT EXISTS idx_roadmap_steps_target_date
  ON site_roadmap_steps(target_date);

CREATE TABLE IF NOT EXISTS site_roadmap_revisions (
  id         TEXT PRIMARY KEY,
  site_id    TEXT NOT NULL,
  step_id    TEXT,
  action     TEXT NOT NULL,                        -- profile_updated | step_created | step_updated | step_status_changed | steps_reordered | step_deleted
  actor_type TEXT NOT NULL DEFAULT 'human',        -- human | ai
  actor_name TEXT NOT NULL DEFAULT '',
  reason     TEXT NOT NULL DEFAULT '',
  summary    TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_roadmap_revisions_site_time
  ON site_roadmap_revisions(site_id, created_at DESC);
