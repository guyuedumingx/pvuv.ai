-- ============================================================================
-- Site Roadmaps v2 Extension:
--   1. Independent GitHub repository & single-source deploy pipeline binding
--      plus quantified SEO release cadence guardrails on `site_roadmap_profiles`.
--   2. Scientific execution loop fields (horizon, seo_impact, rationale,
--      structured evidence_refs JSON, verification_plan, fallback_plan,
--      baseline_snapshot, effect_summary) on `site_roadmap_steps`.
--
-- Strictly additive & non-destructive (ALTER TABLE ... ADD COLUMN ONLY).
-- Zero DROP TABLE / DROP COLUMN / DELETE statements; 100% preserves existing
-- production profiles & milestone rows.
-- ============================================================================

ALTER TABLE site_roadmap_profiles ADD COLUMN repo_url TEXT NOT NULL DEFAULT '';
ALTER TABLE site_roadmap_profiles ADD COLUMN default_branch TEXT NOT NULL DEFAULT 'main';
ALTER TABLE site_roadmap_profiles ADD COLUMN deploy_pipeline TEXT NOT NULL DEFAULT '';
ALTER TABLE site_roadmap_profiles ADD COLUMN deploy_verify_cmd TEXT NOT NULL DEFAULT '';
ALTER TABLE site_roadmap_profiles ADD COLUMN seo_policy TEXT NOT NULL DEFAULT 'growth';
ALTER TABLE site_roadmap_profiles ADD COLUMN min_release_interval_days INTEGER NOT NULL DEFAULT 7;
ALTER TABLE site_roadmap_profiles ADD COLUMN release_policy_note TEXT NOT NULL DEFAULT '';

ALTER TABLE site_roadmap_steps ADD COLUMN horizon TEXT NOT NULL DEFAULT 'next';
ALTER TABLE site_roadmap_steps ADD COLUMN seo_impact TEXT NOT NULL DEFAULT 'positive';
ALTER TABLE site_roadmap_steps ADD COLUMN rationale TEXT NOT NULL DEFAULT '';
ALTER TABLE site_roadmap_steps ADD COLUMN evidence_refs TEXT NOT NULL DEFAULT '[]';
ALTER TABLE site_roadmap_steps ADD COLUMN verification_plan TEXT NOT NULL DEFAULT '';
ALTER TABLE site_roadmap_steps ADD COLUMN fallback_plan TEXT NOT NULL DEFAULT '';
ALTER TABLE site_roadmap_steps ADD COLUMN baseline_snapshot TEXT NOT NULL DEFAULT '';
ALTER TABLE site_roadmap_steps ADD COLUMN effect_summary TEXT NOT NULL DEFAULT '';
