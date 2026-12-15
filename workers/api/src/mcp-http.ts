/**
 * Phase 5: Remote Streamable-HTTP MCP Server (`/mcp`).
 *
 * Implements JSON-RPC 2.0 over Streamable HTTP (MCP 2025-03-26 / 2024-11-05):
 *   - POST /mcp  (JSON-RPC request or batch: initialize, notifications/initialized,
 *                 ping, tools/list, tools/call)
 *   - GET  /mcp  (discovery metadata; 405 if Accept: text/event-stream)
 *   - DELETE /mcp (stateless session teardown → 200)
 *   - OPTIONS /mcp (CORS preflight → 204)
 *
 * Authenticated via `Authorization: Bearer <pvuv_ak_...|pvuv_...|API_TOKEN>`
 * (or console session cookie). Enforces scoped permissions + site allowlists +
 * audit logging on every SQL or mutating call.
 */

import {
  authenticateRequest, assertScope, authorizeSiteCaller, callerSiteSqlFilter,
  recordAgentAudit, isTransientDbError, type AuthEnv, type CallerIdentity,
} from './auth';
import {
  parsePeriod, siteTimezone, overview, realtime, timeseries, breakdown, quality,
  alerts, anomalies, funnel, growth, trackingHealth, experiments, vitals,
  visitorProfile, ApiError, type FunnelStep,
} from './queries';
import {
  userPaths, frictionDiagnostics, retentionCohorts, scrollAndClicks,
  sessionsFeed, sessionTimeline, revenueAnalytics,
  listAnnotations, createAnnotation,
} from './deep-queries';
import { sitesStreetSummary, siteBriefing } from './street-queries';
import { executeReadonlySql, getSchemaCatalog } from './sql-sandbox';
import {
  getSiteDiagnosisBundle, listOptimizationItems, createOptimizationItem,
  updateOptimizationItem, verifyOptimizationItem, onboardSiteForAgent,
  verifySiteIngestion, listAlertRules, upsertAlertRule, ALERT_RULE_TYPES,
  type OptimizationItemRow,
} from './agent-collab';
import {
  gscKeywordFusion, importGscData, listSegments, upsertSegment, compareSegments,
  autoEventsAnalytics, formAbandonmentAnalytics,
} from './pro-queries';
import {
  MEMO_ENTRY_TYPES, MEMO_CATEGORIES, MEMO_AUTHOR_TYPES,
  listSiteMemos, createSiteMemo, updateSiteMemo, deleteSiteMemo,
} from './site-memos';
import {
  SITE_LIFECYCLE_STATUSES,
  buildLifecycleWhereClause, normalizeSiteLifecycle, parseLifecycleTarget, setSiteLifecycleStatus,
} from './site-lifecycle';
import {
  ROADMAP_CATEGORIES,
  ROADMAP_STATUSES,
  ROADMAP_ACTOR_TYPES,
  ROADMAP_DEPLOY_PIPELINES,
  ROADMAP_SEO_POLICIES,
  ROADMAP_HORIZONS,
  ROADMAP_SEO_IMPACTS,
  getRoadmapsOverview,
  getSiteRoadmap,
  upsertSiteRoadmapProfile,
  createRoadmapStep,
  updateRoadmapStep,
  reorderRoadmapSteps,
  deleteRoadmapStep,
} from './site-roadmaps';
import type { AgentScope } from '../../../shared/agent-keys';
import { invalidateSiteCache, invalidateAllCache } from './response-cache';

/** MCP tools that mutate persistent state and must immediately invalidate cached read responses. */
const MCP_WRITE_TOOLS = new Set([
  'set_site_status',
  'create_annotation',
  'create_optimization_item',
  'update_optimization_item',
  'create_site_and_onboarding_spec',
  'upsert_alert_rule',
  'import_gsc_data',
  'create_segment',
  'create_site_memo',
  'update_site_memo',
  'delete_site_memo',
  'upsert_site_roadmap_profile',
  'create_roadmap_step',
  'update_roadmap_step',
  'reorder_roadmap_steps',
  'delete_roadmap_step',
]);

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_SERVER_INFO = { name: 'pvuv.ai', version: '0.6.0' };

export interface McpEnv extends AuthEnv {
  SITE_CONFIG?: KVNamespace;
  INGEST_HOST?: string;
}

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, x-api-key, mcp-session-id, mcp-protocol-version, accept',
  'access-control-expose-headers': 'mcp-protocol-version, mcp-session-id',
  'access-control-max-age': '86400',
};

const PERIOD_ENUM = [
  '24h', 'today', 'yesterday', '7d', '30d', '90d',
  'this_week', 'last_week', 'this_month', 'last_month', 'this_year',
];

const SITE_PROP = { site_id: { type: 'string', description: 'Site ID (discover via list_sites)' } };
const PERIOD_PROP = { period: { type: 'string', description: `Date range (default 7d). Supports ${PERIOD_ENUM.join(', ')}, or YYYY-MM-DD..YYYY-MM-DD.` } };

interface McpToolDef {
  name: string;
  description: string;
  requiredScope: AgentScope;
  audited?: boolean;
  inputSchema: Record<string, unknown>;
}

export const REMOTE_MCP_TOOLS: McpToolDef[] = [
  {
    name: 'get_site_diagnosis_bundle',
    description: 'HIGH-LEVERAGE 1-CALL AGGREGATOR: returns KPIs + period deltas, Business Grade & sub-scores, Top 5 friction pages & JS errors, biggest Funnel drop-off, worst Web Vitals routes, missing/stale Tracking Health events, top 404 URLs, recent Release Annotations, active optimization items, and ranked recommended actions in ONE compact JSON payload.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP, ...PERIOD_PROP }, required: ['site_id'] },
  },
  {
    name: 'list_sites',
    description: 'List sites accessible to this key (site_id, name, domains, timezone, lifecycle_status, status_changed_at, parked, sandboxed). Returns all non-deleted sites by default; optionally filter by lifecycle_status ("all" | "active" | "sandbox" | "parked").',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        lifecycle_status: {
          type: 'string',
          enum: ['all', ...SITE_LIFECYCLE_STATUSES],
          description: 'Filter by lifecycle_status: "all" (default) | "active" | "sandbox" | "parked"',
        },
        include_parked: {
          type: 'boolean',
          description: 'Backward-compatible filter when lifecycle_status is "all" (default true; pass false to exclude parked sites)',
        },
      },
    },
  },
  {
    name: 'set_site_status',
    description: 'Set a site lifecycle status to "active", "sandbox" (Google sandbox / observation period), or "parked" (idle/low-priority). Both sandbox and parked sites are collapsed by default in the console while 100% continuing event ingestion & rollups. Orthogonal to the recycle bin. Requires `write_sites` scope.',
    requiredScope: 'write_sites',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        status: {
          type: 'string',
          enum: [...SITE_LIFECYCLE_STATUSES],
          description: 'Target lifecycle status: "active" | "sandbox" | "parked"',
        },
      },
      required: ['site_id', 'status'],
    },
  },
  {
    name: 'get_street_summary',
    description: 'Portfolio-wide summary across all accessible sites in one call: visitors, pageviews, human share, blocked bots, friction, revenue, Business Grade (S–D), Tycoon Level (Lv.1–Lv.5), and lifecycle_status/status_changed_at.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...PERIOD_PROP,
        lifecycle_status: {
          type: 'string',
          enum: ['all', ...SITE_LIFECYCLE_STATUSES],
          description: 'Filter by lifecycle_status: "all" (default) | "active" | "sandbox" | "parked"',
        },
        include_parked: {
          type: 'boolean',
          description: 'Backward-compatible filter when lifecycle_status is "all" (default true)',
        },
      },
    },
  },
  {
    name: 'get_site_briefing',
    description: 'Executive Daily Briefing for a single site: Business Grade (S–D), 4 sub-scores, today highlight, top priority fix, period-over-period delta, and milestone progress.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP, ...PERIOD_PROP }, required: ['site_id'] },
  },
  {
    name: 'get_overview',
    description: 'Headline KPIs (PV, UV, clean UV, sessions, bounce rate, visit duration, engaged time, human share, bot/crawler split, conversions, revenue, RPV), with optional previous-period comparison deltas.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        compare: { type: 'boolean', description: 'Include previous-period baseline and delta percentages (default true)' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_realtime',
    description: 'Live active visitors (last 5m and 30m) and per-minute sparkline.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP }, required: ['site_id'] },
  },
  {
    name: 'get_timeseries',
    description: 'Metric trend over time (minute/hour/day/week/month) with invalid-traffic overlay and optional comparison series.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        metric: { type: 'string', description: 'pv | uv | sessions | bounce_rate | visit_duration_ms | avg_duration_ms | human_share' },
        interval: { type: 'string', enum: ['minute', 'hour', 'day', 'week', 'month'] },
        compare: { type: 'boolean' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_breakdown',
    description: 'Top rows for any dimension (page, page_404, entry_page, exit_page, source, channel, country, region, city, browser, os, device, utm_campaign, goal, ai_assistant, ai_crawler, bot_category).',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        dimension: { type: 'string', description: 'Dimension name (e.g. page, page_404, source, channel, country, goal)' },
        limit: { type: 'number', description: 'Max rows (default 20)' },
      },
      required: ['site_id', 'dimension'],
    },
  },
  {
    name: 'get_growth',
    description: 'Multi-channel growth trajectories, order of arrival, and milestone dates.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        range: { type: 'string', enum: ['launch', '30d', '90d', '180d', 'period'] },
        metric: { type: 'string', enum: ['uv', 'pv'] },
        mode: { type: 'string', enum: ['daily', 'avg7', 'cumulative'] },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_funnel',
    description: 'Evaluate a saved funnel (by funnel_id) or ad-hoc funnel steps with per-step drop-off friction signals. If neither funnel_id nor steps is passed, lists saved funnels and evaluates the first one.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        funnel_id: { type: 'string', description: 'Saved funnel ID' },
        steps: {
          type: 'array',
          description: 'Ad-hoc steps: [{"type":"page","value":"/"},{"type":"event","value":"signup"}]',
          items: { type: 'object', properties: { type: { type: 'string', enum: ['page', 'event'] }, value: { type: 'string' } }, required: ['type', 'value'] },
        },
        breakdown: { type: 'string', description: 'Optional segment breakdown (source, country, device, release, ...)' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_tracking_health',
    description: 'Audit live telemetry vs the site tracking plan: core telemetry status, healthy/stale/missing events, missing required properties, and suggested funnels.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP, ...PERIOD_PROP }, required: ['site_id'] },
  },
  {
    name: 'get_experiments',
    description: 'A/B experiment evaluation with variant conversion rates, lift, and statistical significance.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        experiment: { type: 'string' },
        goal: { type: 'string' },
        window_days: { type: 'number' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_user_paths',
    description: 'Forward or backward Sankey user navigation flows across pages (and optional key events).',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        direction: { type: 'string', enum: ['forward', 'backward'] },
        mode: { type: 'string', enum: ['pages', 'pages_events'] },
        anchor: { type: 'string', description: 'Starting page (forward) or target page/event (backward)' },
        depth: { type: 'number', description: '2–5 steps (default 4)' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_friction_diagnostics',
    description: 'UX friction & post-mortem diagnostics: Page Friction Score leaderboard, rage clicks, dead clicks, quick backs, top broken elements, and grouped frontend JS errors.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP, ...PERIOD_PROP }, required: ['site_id'] },
  },
  {
    name: 'get_retention_cohorts',
    description: 'Retention cohort heatmap (daily D1–D30 or weekly W1–W4) plus New vs Returning vs Power visitor segments.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        granularity: { type: 'string', enum: ['day', 'week'] },
        channel: { type: 'string' },
        entry_page: { type: 'string' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_scroll_and_clicks',
    description: 'Scroll depth funnel (25/50/75/90% + median) and element click map with dead-click & rage-click ratios.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        path: { type: 'string', description: 'Optional page path filter (e.g. /pricing)' },
        limit: { type: 'number' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_sessions_timeline',
    description: 'List real human sessions ranked by Intent Score (presets: all, high_intent_unconverted, friction), OR pass session_id to inspect a single session chronological event timeline.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        session_id: { type: 'string', description: 'If provided, returns full chronological timeline for this session' },
        preset: { type: 'string', enum: ['all', 'high_intent_unconverted', 'friction'] },
        path: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_visitor_diary',
    description: 'Inspect a specific visitor profile plus their latest session behavior diary.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        visitor_id: { type: 'string', description: 'Visitor ID' },
        session_id: { type: 'string', description: 'Optional specific session ID to replay' },
      },
      required: ['site_id', 'visitor_id'],
    },
  },
  {
    name: 'get_revenue_rpv',
    description: 'Revenue attribution & RPV analytics: total revenue, orders, paying visitors, RPV, AOV, and breakdowns by source, channel, landing page, campaign, and product.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP, ...PERIOD_PROP }, required: ['site_id'] },
  },
  {
    name: 'get_traffic_quality',
    description: 'Invalid-traffic breakdown, fired bot-detection signals, live rule alerts, and baseline trend anomalies.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP, ...PERIOD_PROP }, required: ['site_id'] },
  },
  {
    name: 'get_vitals',
    description: 'Real-user Core Web Vitals (LCP, INP, CLS, FCP, TTFB p75) and slowest routes.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP, ...PERIOD_PROP }, required: ['site_id'] },
  },
  {
    name: 'list_annotations',
    description: 'List timeline annotations (release, marketing, incident, note) for a site.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        start: { type: 'string', description: 'Optional YYYY-MM-DD' },
        end: { type: 'string', description: 'Optional YYYY-MM-DD' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'create_annotation',
    description: 'Create a timeline release/marketing/incident/note annotation on a site (requires `annotate` scope).',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        event_date: { type: 'string', description: 'YYYY-MM-DD (defaults to today in site timezone)' },
        title: { type: 'string', description: 'Short annotation title (max 140 chars)' },
        category: { type: 'string', enum: ['release', 'marketing', 'incident', 'note'] },
        url: { type: 'string', description: 'Optional PR / deploy URL' },
      },
      required: ['site_id', 'title'],
    },
  },
  {
    name: 'create_optimization_item',
    description: 'Log an optimization item into the Verification Ledger so pvuv.ai tracks baseline metrics and auto-verifies improvement 48h/7d after deploy (requires `annotate` scope).',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        title: { type: 'string' },
        source_type: { type: 'string', enum: ['friction', 'error', '404', 'funnel', 'tracking', 'vitals', 'manual'] },
        target_path: { type: 'string' },
        metric_key: { type: 'string', enum: ['friction_score', 'error_count', '404_count', 'bounce_rate', 'funnel_step_conversion', 'human_share', 'lcp_p75'] },
        baseline_value: { type: 'number', description: 'Optional — auto-measured if omitted' },
        target_direction: { type: 'string', enum: ['down', 'up'] },
        verify_window_hours: { type: 'number', description: '48 (default) or 168 (7d)' },
        agent_context: { type: 'object' },
      },
      required: ['site_id', 'title'],
    },
  },
  {
    name: 'update_optimization_item',
    description: 'Update an optimization item status (e.g. mark `deployed` to automatically drop a release annotation and start the 48h/7d post-release verification clock, or pass `verify_now: true` to run verification immediately). Requires `annotate` scope.',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        item_id: { type: 'string', description: 'Optimization item ID (opt_...)' },
        status: { type: 'string', enum: ['open', 'handed_off', 'deployed', 'dismissed'] },
        verify_window_hours: { type: 'number' },
        release_url: { type: 'string' },
        create_annotation: { type: 'boolean' },
        verify_now: { type: 'boolean', description: 'Immediately re-measure and compute verdict' },
      },
      required: ['site_id', 'item_id'],
    },
  },
  {
    name: 'list_optimization_items',
    description: 'List optimization items and 48h/7d post-release verification verdicts for a site.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        status: { type: 'string', enum: ['open', 'handed_off', 'deployed', 'verified_improved', 'verified_unchanged', 'verified_regressed', 'dismissed'] },
        limit: { type: 'number' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_schema_catalog',
    description: 'List queryable D1 analytics tables, columns, active event partitions, guardrails, and ready-to-run sample SQL queries for query_readonly_sql.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP }, required: ['site_id'] },
  },
  {
    name: 'query_readonly_sql',
    description: 'Execute a controlled read-only SQLite SELECT / WITH...SELECT query strictly isolated to one site_id (hard LIMIT <= 200, DDL/DML/PRAGMA/auth tables blocked). Requires `sql` scope.',
    requiredScope: 'sql',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        sql: { type: 'string', description: 'Single read-only SELECT or WITH ... SELECT query. Use `events`, `sessions`, `rollup_site_daily`, `revenue_events`, etc.' },
        limit: { type: 'number', description: 'Max rows to return (1–200, default 200)' },
      },
      required: ['site_id', 'sql'],
    },
  },
  {
    name: 'create_site_and_onboarding_spec',
    description: 'Create a new site (or reuse existing by domain/site_id), seed archetype tracking plan, and return embed snippet, recommended events, revenue/experiment snippets, and a coding-agent prompt. Requires `write_sites` scope.',
    requiredScope: 'write_sites',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        site_id: { type: 'string', description: 'Existing site_id to generate onboarding spec for' },
        name: { type: 'string', description: 'Site name (for creating a new site)' },
        domains: { type: 'array', items: { type: 'string' }, description: 'Allowed hostnames e.g. ["example.com"]' },
        archetype: { type: 'string', enum: ['tool', 'game', 'content', 'saas'] },
        timezone: { type: 'string', description: 'IANA timezone (default UTC)' },
        adguard_mode: { type: 'string', enum: ['off', 'balanced', 'loose', 'strict'] },
        seed_tracking_plan: { type: 'boolean' },
      },
    },
  },
  {
    name: 'verify_site_ingestion',
    description: 'Verify recent event ingestion for a site (ingest → queue → consumer → D1 pipeline health + optional path/event/test_tag filter).',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        minutes: { type: 'number', description: 'Lookback window in minutes (default 60, max 1440)' },
        path: { type: 'string' },
        event_name: { type: 'string' },
        test_tag: { type: 'string' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'list_alert_rules',
    description: 'List configured proactive anomaly/crash alert rules.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'upsert_alert_rule',
    description: 'Create or update a proactive anomaly/crash alert rule (requires `webhooks` scope).',
    requiredScope: 'webhooks',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional existing rule ID (alr_...) to update' },
        site_id: { type: 'string', description: 'Specific site_id or "*" for all sites' },
        name: { type: 'string' },
        rule_type: { type: 'string', enum: [...ALERT_RULE_TYPES] },
        threshold: { type: 'object', description: 'Rule-specific threshold JSON (e.g. {"threshold": 5, "window_hours": 1})' },
        webhook_url: { type: 'string' },
        webhook_format: { type: 'string', enum: ['generic', 'orca', 'slack', 'feishu', 'telegram'] },
        cooldown_minutes: { type: 'number' },
        enabled: { type: 'boolean' },
      },
      required: ['rule_type', 'webhook_url'],
    },
  },
  {
    name: 'get_seo_opportunities',
    description: 'Google Search Console (GSC) Keyword <-> Landing-Page Conversion Fusion: joins GSC impressions/clicks/CTR/position with real D1 visitors, bounce rate, conversions, and RPV, highlighting striking-distance Position 4–15 opportunities.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        search: { type: 'string', description: 'Optional keyword or page substring filter' },
        limit: { type: 'number', description: 'Max queries/pages to return (default 50)' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'import_gsc_data',
    description: 'Import Google Search Console CSV export or JSON rows directly into gsc_daily_metrics for keyword-to-conversion fusion (requires annotate scope).',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        csv: { type: 'string', description: 'Raw GSC CSV text (English or Chinese headers)' },
        rows: { type: 'array', description: 'Structured array of {date, query, page, clicks, impressions, ctr, position, country?, device?}' },
        default_date: { type: 'string', description: 'Fallback YYYY-MM-DD when CSV has no Date column' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'list_segments',
    description: 'List saved audience segments and built-in starter presets for a site.',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP }, required: ['site_id'] },
  },
  {
    name: 'create_segment',
    description: 'Create or update a saved audience segment with reusable filter rules (requires annotate scope).',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        id: { type: 'string', description: 'Optional existing segment id (seg_...) to update' },
        name: { type: 'string', description: 'Segment display name' },
        description: { type: 'string' },
        color: { type: 'string', description: 'Hex color e.g. #2563eb' },
        filters: {
          type: 'array',
          description: 'Array of {dim, value, op?: "include"|"exclude"} filters',
          items: { type: 'object', properties: { dim: { type: 'string' }, value: { type: 'string' }, op: { type: 'string' } }, required: ['dim', 'value'] },
        },
      },
      required: ['site_id', 'name', 'filters'],
    },
  },
  {
    name: 'compare_segments',
    description: 'Side-by-side comparison of two audience segments (saved ID, preset ID like preset_us_organic / preset_ai_assistants / preset_mobile / preset_returning, or inline JSON filters): KPIs, conversion rate, RPV, returning share, D7 retention, and dual time-series.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        segment_a: { type: 'string', description: 'Segment A ID, preset ID, "all", or JSON filter array' },
        segment_b: { type: 'string', description: 'Segment B ID, preset ID, "all", or JSON filter array' },
        metric: { type: 'string', description: 'pv | uv | sessions | bounce_rate | visit_duration_ms | avg_duration_ms' },
        interval: { type: 'string', enum: ['hour', 'day', 'week'] },
      },
      required: ['site_id', 'segment_a', 'segment_b'],
    },
  },
  {
    name: 'get_auto_events',
    description: 'Auto-tracked Outbound Links ($outbound), File Downloads ($download), and Site Search queries ($site_search with zero-result rate).',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP, ...PERIOD_PROP,
        limit: { type: 'number', description: 'Max rows per leaderboard (default 25)' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_form_abandonment',
    description: 'Opt-in anonymous Form Abandonment funnel (form starts, submits, abandonment rate, and per-field focus/blur/last-touched drop-off — zero field values ever captured).',
    requiredScope: 'read',
    inputSchema: { type: 'object', properties: { ...SITE_PROP, ...PERIOD_PROP }, required: ['site_id'] },
  },
  {
    name: 'list_site_memos',
    description: 'List per-site change logs (`entry_type="log"`) and reusable long-term site knowledge cards (`entry_type="knowledge"`, e.g. competitor analysis, SEO strategy, audience insights, lessons) — pinned first, newest first. Call before editing a site to review history and accumulated site knowledge.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        entry_type: { type: 'string', enum: ['all', ...MEMO_ENTRY_TYPES], description: 'Filter by entry type: "all" (default) | "log" (change logs/memos) | "knowledge" (reusable site knowledge base)' },
        category: { type: 'string', enum: [...MEMO_CATEGORIES], description: 'Filter by category. Log: release | seo | content | ops | incident | note. Knowledge: competitor | seo_strategy | audience | product | lesson | reference.' },
        author_type: { type: 'string', enum: [...MEMO_AUTHOR_TYPES], description: 'Filter by author type (ai | human)' },
        q: { type: 'string', description: 'Optional keyword search across title, body, version, tags, and author_name' },
        limit: { type: 'number', description: 'Max entries to return (default 30, max 200)' },
        offset: { type: 'number', description: 'Pagination offset (default 0)' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'create_site_memo',
    description: 'Create a site change log (`entry_type="log"`, default) OR a reusable per-site knowledge card (`entry_type="knowledge"`, supports Markdown headings/lists/tables). Requires `annotate` scope. When `entry_type="log"`, `also_annotate` defaults to `true`; when `entry_type="knowledge"`, `also_annotate` defaults to `false` so knowledge docs do not clutter chart release markers.',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        entry_type: { type: 'string', enum: [...MEMO_ENTRY_TYPES], description: '"log" (default: release/change memo) or "knowledge" (long-term site knowledge card; auto-inferred if a knowledge category is chosen)' },
        title: { type: 'string', description: 'Concise title of the change log or knowledge card (required, max 200 chars)' },
        body: { type: 'string', description: 'Detailed multiline content (supports Markdown headings, lists, bold, code, links & tables for knowledge cards; max 60,000 chars)' },
        category: { type: 'string', enum: [...MEMO_CATEGORIES], description: 'Log categories: release (default for log) | seo | content | ops | incident | note. Knowledge categories: competitor | seo_strategy | audience | product | lesson | reference (default for knowledge).' },
        author_type: { type: 'string', enum: [...MEMO_AUTHOR_TYPES], description: 'Author source type: "ai" or "human" (default "ai")' },
        author_name: { type: 'string', description: 'Display name of author/agent (default "AI Agent", e.g. 云端管家, Antigravity, Codex)' },
        version: { type: 'string', description: 'Optional release version / tag / short git commit hash' },
        url: { type: 'string', description: 'Optional live page URL, PR link, commit URL, or competitor reference URL (http:// or https://)' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional string tags for categorization' },
        occurred_at: { type: 'string', description: 'Optional ISO-8601 timestamp (defaults to current UTC time)' },
        pinned: { type: 'boolean', description: 'Pin entry to top of the site view (default false)' },
        also_annotate: { type: 'boolean', description: 'Also add a short marker to the PV/UV trend chart annotations table (best-effort; defaults to true for entry_type="log", false for entry_type="knowledge")' },
      },
      required: ['site_id', 'title'],
    },
  },
  {
    name: 'update_site_memo',
    description: 'Update an existing site memo or knowledge card (`entry_type`, `title`, `body`, `category`, `pinned`, etc.), OR pass `append_body` to incrementally append new findings/notes to the end of `body` with automatic blank-line separation without overwriting existing content. Requires `annotate` scope.',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        memo_id: { type: 'string', description: 'Memo / knowledge card ID (memo_...) to update' },
        entry_type: { type: 'string', enum: [...MEMO_ENTRY_TYPES], description: 'Switch entry type between "log" and "knowledge"' },
        title: { type: 'string', description: 'Updated title' },
        body: { type: 'string', description: 'Replace full body text' },
        append_body: { type: 'string', description: 'Incrementally append text/Markdown to the end of existing body (auto-separated by blank line) without overwriting prior content' },
        category: { type: 'string', enum: [...MEMO_CATEGORIES] },
        author_type: { type: 'string', enum: [...MEMO_AUTHOR_TYPES] },
        author_name: { type: 'string' },
        version: { type: 'string' },
        url: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        occurred_at: { type: 'string', description: 'ISO-8601 timestamp' },
        pinned: { type: 'boolean' },
      },
      required: ['site_id', 'memo_id'],
    },
  },
  {
    name: 'delete_site_memo',
    description: 'Delete a site memo by memo_id (requires `annotate` scope).',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        memo_id: { type: 'string', description: 'Memo ID (memo_...) to delete' },
      },
      required: ['site_id', 'memo_id'],
    },
  },
  {
    name: 'get_roadmap_overview',
    description: 'Portfolio-wide Site Roadmaps overview across all accessible sites: North Star goals, independent repo/deploy bindings, real-time SEO release cadence guardrails & 7d traffic/error effect comparison (`cadence`), horizon counts (`now`/`next`/`later`/`hold`), compact ordered milestone pipelines, progress stats, current execution step, next due target, overdue counts, and lifecycle status (active | sandbox | parked).',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        lifecycle_status: {
          type: 'string',
          enum: ['all', ...SITE_LIFECYCLE_STATUSES],
          description: 'Filter sites by lifecycle_status: "all" (default) | "active" | "sandbox" | "parked"',
        },
        only_overdue: {
          type: 'boolean',
          description: 'When true, return only sites that currently have at least one overdue roadmap step (default false)',
        },
      },
    },
  },
  {
    name: 'get_site_roadmap',
    description: 'Read the full Single-Source-of-Truth Roadmap for one site: strategic profile (north_star_goal, core_positioning, independent repo_url/default_branch/deploy_pipeline/deploy_verify_cmd, seo_policy, min_release_interval_days, owner_agent, plan_version), real-time SEO release cadence & 7d effect comparison (`cadence`), horizon_counts, ordered milestone steps (1..N) with horizon, seo_impact, rationale, evidence_refs[], verification_plan, fallback_plan, baseline_snapshot, effect_summary, target metrics/dates, overdue flags, verification actual_result & linked release memo, summary stats, and recent plan change audit revisions.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        include_revisions: {
          type: 'boolean',
          description: 'Include latest 30 change-audit revisions (default true)',
        },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'upsert_site_roadmap_profile',
    description: 'Set or update a site roadmap strategic profile: North Star goal, core positioning guardrail, independent GitHub repo & single-source deploy pipeline, SEO release cadence policy/interval, and owner agent. Automatically increments plan_version and logs an audit revision with reason. Requires `annotate` scope.',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        north_star_goal: { type: 'string', description: 'Primary North Star goal for this site (max 600 chars)' },
        core_positioning: { type: 'string', description: 'Core positioning & strategic focus guardrail to prevent ad-hoc drift (max 1200 chars)' },
        owner_agent: { type: 'string', description: 'Coordinator / owner agent responsible for steering this site (default "云端管家")' },
        repo_url: { type: 'string', description: 'Independent GitHub repository URL for this site (http:// or https://, pass "" to clear)' },
        default_branch: { type: 'string', description: 'Single source-of-truth deployment branch (default "main")' },
        deploy_pipeline: {
          type: 'string',
          enum: [...ROADMAP_DEPLOY_PIPELINES],
          description: 'Unique deployment pipeline: github_main_ci | wrangler_from_main | gefeisites_only | dual_sync_needed | unverified',
        },
        deploy_verify_cmd: { type: 'string', description: 'Required pre-deploy verification command (e.g. "npm run typecheck && npm test")' },
        seo_policy: {
          type: 'string',
          enum: [...ROADMAP_SEO_POLICIES],
          description: 'SEO release guardrail tier: growth (default) | cashcow_p0_only | sandbox_freeze | parked',
        },
        min_release_interval_days: {
          type: 'integer',
          minimum: 0,
          maximum: 365,
          description: 'Minimum cooldown days between SEO/content/code releases (default 7)',
        },
        release_policy_note: { type: 'string', description: 'Additional SEO & release cadence guardrail note (max 600 chars)' },
        reason: { type: 'string', description: 'Reason for updating the site roadmap strategy (recorded in audit revisions)' },
        actor_type: { type: 'string', enum: [...ROADMAP_ACTOR_TYPES], description: 'Actor type: "ai" (default via MCP) or "human"' },
        actor_name: { type: 'string', description: 'Display name of actor/agent performing the change' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'create_roadmap_step',
    description: 'Append or insert a sequential milestone step into a site roadmap with horizon, SEO impact rating, rationale, structured evidence_refs, verification_plan, fallback_plan, baseline_snapshot, and target metric/date (normalizes step_order 1..N, bumps plan_version, and records an audit revision). Requires `annotate` scope.',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        title: { type: 'string', description: 'Concise milestone title (required, max 200 chars)' },
        description: { type: 'string', description: 'Detailed deliverables & acceptance criteria (supports Markdown, max 40000 chars)' },
        phase: { type: 'string', description: 'Stage label, e.g. 冷启动 | 流量验证 | 转化优化 | 长尾扩张 | 矩阵复利' },
        category: { type: 'string', enum: [...ROADMAP_CATEGORIES], description: 'Step category: product (default) | seo | content | monetization | growth | ops | tech' },
        horizon: { type: 'string', enum: [...ROADMAP_HORIZONS], description: 'Execution horizon: now (do immediately) | next (next phase, default) | later (long-term) | hold (observation gate)' },
        seo_impact: { type: 'string', enum: [...ROADMAP_SEO_IMPACTS], description: 'Expected Google SEO impact: positive (default) | neutral | guardrail | caution' },
        rationale: { type: 'string', description: 'Why do this step — strategic reasoning, data evidence summary, and origin (max 8000 chars)' },
        evidence_refs: {
          type: 'array',
          description: 'Structured evidence citations supporting why this step is planned (max 20 items)',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', description: 'Citation type, e.g. pvuv | gsc | semrush | competitor | memo | url' },
              label: { type: 'string', description: 'Short readable citation label (max 160 chars)' },
              url: { type: 'string', description: 'Optional clickable URL (http://, https://, or /path)' },
              detail: { type: 'string', description: 'Optional short supporting metric or finding (max 400 chars)' },
            },
            required: ['label'],
          },
        },
        verification_plan: { type: 'string', description: 'How to verify before deploy (build/Playwright checks) and after deploy (observation window & metrics)' },
        fallback_plan: { type: 'string', description: 'Follow-up, rollback, or pivot plan if target_metric is NOT achieved' },
        baseline_snapshot: { type: 'string', description: 'Pre-change quantitative baseline snapshot (e.g. "7d clean UV 42, GSC clicks 12/d, 0 JS errors")' },
        effect_summary: { type: 'string', description: 'Post-release quantified effect summary compared to baseline' },
        target_metric: { type: 'string', description: 'Clear quantitative acceptance signal, e.g. "GSC 日点击 >= 50" or "完成上线且 0 报错"' },
        target_date: { type: 'string', description: 'Target completion date in YYYY-MM-DD format' },
        status: { type: 'string', enum: [...ROADMAP_STATUSES], description: 'Initial status: planned (default) | in_progress | achieved | partial | missed | blocked | skipped' },
        step_order: { type: 'integer', minimum: 1, description: 'Optional 1-based insertion index; omit to append at the end' },
        source: { type: 'string', description: 'Origin of this step, e.g. "既定主线" | "竞品拆解调整: xxx" | "主人调整"' },
        assigned_agent: { type: 'string', description: 'Execution agent assigned to this step' },
        actual_result: { type: 'string', description: 'Optional actual verification outcome if already evaluated' },
        linked_memo_id: { type: 'string', description: 'Optional site_memos.id linked to this step' },
        reason: { type: 'string', description: 'Reason for adding/inserting this plan step (recorded in audit revisions)' },
        actor_type: { type: 'string', enum: [...ROADMAP_ACTOR_TYPES], description: 'Actor type: "ai" (default via MCP) or "human"' },
        actor_name: { type: 'string', description: 'Display name of actor/agent adding this step' },
      },
      required: ['site_id', 'title'],
    },
  },
  {
    name: 'update_roadmap_step',
    description: 'Edit a roadmap step (including horizon, seo_impact, rationale, evidence_refs, verification_plan, fallback_plan, baseline_snapshot, effect_summary), advance its status, or record verification check-in results (`actual_result`, `achieved_at`, `linked_memo_id`). Auto-sets `achieved_at` when transitioning to `achieved` or `partial`. Always bumps plan_version and logs an audit revision. Requires `annotate` scope.',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        step_id: { type: 'string', description: 'Roadmap step ID (rm_...) to update' },
        title: { type: 'string', description: 'Updated step title' },
        description: { type: 'string', description: 'Updated Markdown deliverables & criteria' },
        phase: { type: 'string', description: 'Updated stage label' },
        category: { type: 'string', enum: [...ROADMAP_CATEGORIES] },
        horizon: { type: 'string', enum: [...ROADMAP_HORIZONS], description: 'Updated execution horizon: now | next | later | hold' },
        seo_impact: { type: 'string', enum: [...ROADMAP_SEO_IMPACTS], description: 'Updated expected SEO impact: positive | neutral | guardrail | caution' },
        rationale: { type: 'string', description: 'Updated rationale explaining why to do this step' },
        evidence_refs: {
          type: 'array',
          description: 'Updated structured evidence citations array (max 20 items)',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', description: 'Citation type, e.g. pvuv | gsc | semrush | competitor | memo | url' },
              label: { type: 'string', description: 'Short readable citation label (max 160 chars)' },
              url: { type: 'string', description: 'Optional clickable URL (http://, https://, or /path)' },
              detail: { type: 'string', description: 'Optional short supporting metric or finding (max 400 chars)' },
            },
            required: ['label'],
          },
        },
        verification_plan: { type: 'string', description: 'Updated pre-deploy & post-deploy verification plan' },
        fallback_plan: { type: 'string', description: 'Updated fallback / follow-up plan if target_metric is missed' },
        baseline_snapshot: { type: 'string', description: 'Updated pre-change baseline snapshot' },
        effect_summary: { type: 'string', description: 'Post-release quantified effect comparison vs baseline' },
        target_metric: { type: 'string', description: 'Updated quantitative acceptance target' },
        target_date: { type: 'string', description: 'Updated target date YYYY-MM-DD (pass empty string "" to clear)' },
        status: { type: 'string', enum: [...ROADMAP_STATUSES], description: 'Updated verification status' },
        actual_result: { type: 'string', description: 'Actual verification outcome and measured metrics' },
        achieved_at: { type: 'number', description: 'Optional verification timestamp (epoch ms); auto-populated on achieved/partial if omitted' },
        linked_memo_id: { type: 'string', description: 'Linked site_memos.id release memo (pass empty string "" to unlink)' },
        source: { type: 'string', description: 'Updated plan source label' },
        assigned_agent: { type: 'string', description: 'Updated execution agent' },
        step_order: { type: 'integer', minimum: 1, description: 'Optional new 1-based position (re-normalizes 1..N)' },
        reason: { type: 'string', description: 'Reason for editing or checking in this step (recorded in audit revisions)' },
        actor_type: { type: 'string', enum: [...ROADMAP_ACTOR_TYPES], description: 'Actor type: "ai" (default via MCP) or "human"' },
        actor_name: { type: 'string', description: 'Display name of actor/agent making this update' },
      },
      required: ['site_id', 'step_id'],
    },
  },
  {
    name: 'reorder_roadmap_steps',
    description: 'Atomically reorder all roadmap steps for a site into contiguous 1..N sequence by providing the complete ordered `step_ids` array. Automatically bumps plan_version and records a `steps_reordered` audit revision. Requires `annotate` scope.',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        step_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Complete ordered list of all roadmap step IDs for this site',
        },
        reason: { type: 'string', description: 'Reason for reordering the roadmap steps' },
        actor_type: { type: 'string', enum: [...ROADMAP_ACTOR_TYPES], description: 'Actor type: "ai" (default via MCP) or "human"' },
        actor_name: { type: 'string', description: 'Display name of actor/agent performing the reorder' },
      },
      required: ['site_id', 'step_ids'],
    },
  },
  {
    name: 'delete_roadmap_step',
    description: 'Delete a roadmap step by step_id, re-compress remaining step_order to 1..N, bump plan_version, and record a `step_deleted` audit revision with reason. Requires `annotate` scope.',
    requiredScope: 'annotate',
    audited: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...SITE_PROP,
        step_id: { type: 'string', description: 'Roadmap step ID (rm_...) to delete' },
        reason: { type: 'string', description: 'Reason for deleting this step (recorded in audit revisions)' },
        actor_type: { type: 'string', enum: [...ROADMAP_ACTOR_TYPES], description: 'Actor type: "ai" (default via MCP) or "human"' },
        actor_name: { type: 'string', description: 'Display name of actor/agent deleting this step' },
      },
      required: ['site_id', 'step_id'],
    },
  },
];

const TOOL_MAP = new Map(REMOTE_MCP_TOOLS.map((t) => [t.name, t]));

function reqSiteId(args: Record<string, unknown>): string {
  const s = String(args.site_id ?? '').trim();
  if (!/^[A-Za-z0-9_-]{3,24}$/.test(s)) {
    throw new ApiError(400, 'valid site_id is required — call list_sites first');
  }
  return s;
}

function parseOriginFromRequest(request: Request): string {
  const u = new URL(request.url);
  return u.origin;
}

export async function executeMcpTool(
  name: string,
  args: Record<string, unknown>,
  caller: CallerIdentity,
  env: McpEnv,
  requestOrigin: string,
  now: number = Date.now(),
  ctx?: ExecutionContext,
): Promise<unknown> {
  const def = TOOL_MAP.get(name);
  if (!def) throw new ApiError(400, `unknown tool: ${name}`);

  // Enforce required scope upfront (and audit denied attempts)
  try {
    assertScope(caller, def.requiredScope);
  } catch (err) {
    await recordAgentAudit(env.DB, caller, `mcp:${name}`, typeof args.site_id === 'string' ? args.site_id : null, `denied: requires ${def.requiredScope}`, 'denied', now);
    throw err;
  }

  const db = env.DB;
  const siteIdArg = typeof args.site_id === 'string' ? args.site_id.trim() : null;

  // Helper to authorize a site-scoped tool call
  const authSite = async (): Promise<{ siteId: string; tz: string; period: ReturnType<typeof parsePeriod> }> => {
    const siteId = reqSiteId(args);
    try {
      await authorizeSiteCaller(db, caller, siteId, def.requiredScope);
    } catch (err) {
      await recordAgentAudit(db, caller, `mcp:${name}`, siteId, `denied: ${err instanceof Error ? err.message : 'forbidden'}`, 'denied', now);
      throw err;
    }
    const tz = await siteTimezone(db, siteId);
    const period = parsePeriod(typeof args.period === 'string' ? args.period : '7d', tz, now);
    return { siteId, tz, period };
  };

  let result: unknown;
  try {
    switch (name) {
      case 'list_sites': {
        const lc = buildLifecycleWhereClause({
          lifecycleStatus: args.lifecycle_status,
          includeParked: args.include_parked,
        });
        const f = callerSiteSqlFilter(caller);
        const where = ["status = 'active'", 'deleted_at IS NULL', "name != '__pvuv_selftest'", ...f.clauses, ...lc.clauses];
        const rows = await db
          .prepare(`SELECT site_id, name, allowed_domains, timezone, created_at, lifecycle_status, status_changed_at, parked, parked_at FROM sites WHERE ${where.join(' AND ')} ORDER BY created_at DESC`)
          .bind(...f.binds, ...lc.binds)
          .all<{
            site_id: string; name: string; allowed_domains: string; timezone: string; created_at: number;
            lifecycle_status: string | null; status_changed_at: number | null;
            parked: number | null; parked_at: number | null;
          }>();
        result = {
          sites: rows.results.map((r) => {
            let domains: string[] = [];
            try { domains = JSON.parse(r.allowed_domains); } catch { /* ignore */ }
            return {
              site_id: r.site_id,
              name: r.name,
              domains,
              timezone: r.timezone,
              created_at: r.created_at,
              ...normalizeSiteLifecycle(r),
            };
          }),
        };
        break;
      }

      case 'set_site_status': {
        const siteId = reqSiteId(args);
        try {
          await authorizeSiteCaller(db, caller, siteId, 'write_sites');
        } catch (err) {
          await recordAgentAudit(db, caller, `mcp:${name}`, siteId, `denied: ${err instanceof Error ? err.message : 'forbidden'}`, 'denied', now);
          throw err;
        }
        const targetStatus = parseLifecycleTarget(args);
        result = await setSiteLifecycleStatus(db, siteId, targetStatus, now);
        break;
      }

      case 'get_street_summary': {
        const lc = buildLifecycleWhereClause({
          lifecycleStatus: args.lifecycle_status,
          includeParked: args.include_parked,
        });
        const f = callerSiteSqlFilter(caller);
        const where = ["status = 'active'", 'deleted_at IS NULL', "name != '__pvuv_selftest'", ...f.clauses, ...lc.clauses];
        const rows = await db
          .prepare(`SELECT site_id, name, allowed_domains, timezone, created_at, lifecycle_status, status_changed_at, parked, parked_at FROM sites WHERE ${where.join(' AND ')} ORDER BY created_at DESC`)
          .bind(...f.binds, ...lc.binds)
          .all<{
            site_id: string; name: string; allowed_domains: string | null; timezone: string | null; created_at: number | null;
            lifecycle_status: string | null; status_changed_at: number | null;
            parked: number | null; parked_at: number | null;
          }>();
        result = await sitesStreetSummary(db, rows.results, typeof args.period === 'string' ? args.period : 'today', now);
        break;
      }

      case 'get_site_diagnosis_bundle': {
        const { siteId } = await authSite();
        result = await getSiteDiagnosisBundle(db, siteId, typeof args.period === 'string' ? args.period : '7d', now);
        break;
      }

      case 'get_site_briefing': {
        const { siteId, period } = await authSite();
        const meta = await db.prepare('SELECT site_id, name, allowed_domains FROM sites WHERE site_id = ?')
          .bind(siteId).first<{ site_id: string; name: string; allowed_domains: string | null }>();
        if (!meta) throw new ApiError(404, 'site not found');
        result = await siteBriefing(db, meta, period);
        break;
      }

      case 'get_overview': {
        const { siteId, period } = await authSite();
        const compare = args.compare !== false;
        result = await overview(db, siteId, period, [], compare);
        break;
      }

      case 'get_realtime': {
        const { siteId } = await authSite();
        result = await realtime(db, siteId, now);
        break;
      }

      case 'get_timeseries': {
        const { siteId, period } = await authSite();
        result = await timeseries(
          db, siteId,
          typeof args.metric === 'string' ? args.metric : 'pv',
          period,
          typeof args.interval === 'string' ? args.interval : 'day',
          [],
          args.compare === true,
        );
        break;
      }

      case 'get_breakdown': {
        const { siteId, period } = await authSite();
        const dim = String(args.dimension ?? 'page');
        const limit = typeof args.limit === 'number' ? args.limit : 20;
        result = await breakdown(db, siteId, dim, period, limit, null, []);
        break;
      }

      case 'get_growth': {
        const { siteId, period } = await authSite();
        result = await growth(db, siteId, period, {
          range: typeof args.range === 'string' ? args.range : undefined,
          metric: typeof args.metric === 'string' ? args.metric : undefined,
          mode: typeof args.mode === 'string' ? args.mode : undefined,
        });
        break;
      }

      case 'get_funnel': {
        const { siteId, period } = await authSite();
        let steps: FunnelStep[] = [];
        if (Array.isArray(args.steps)) {
          steps = (args.steps as Array<{ type?: string; value?: string }>)
            .filter((s) => (s.type === 'page' || s.type === 'event') && typeof s.value === 'string')
            .slice(0, 8)
            .map((s) => ({ type: s.type as 'page' | 'event', value: s.value! }));
        }
        const saved = (
          await db.prepare('SELECT funnel_id, name, steps FROM funnels WHERE site_id = ? ORDER BY updated_at DESC LIMIT 10')
            .bind(siteId).all<{ funnel_id: string; name: string; steps: string }>()
        ).results;
        if (typeof args.funnel_id === 'string' && args.funnel_id) {
          const found = saved.find((f) => f.funnel_id === args.funnel_id);
          if (!found) throw new ApiError(404, 'no such funnel');
          steps = JSON.parse(found.steps);
        } else if (steps.length < 2 && saved.length > 0) {
          steps = JSON.parse(saved[0].steps);
        }
        if (steps.length < 2) {
          result = { saved_funnels: saved, message: 'No saved funnels with >=2 steps yet. Pass `steps` array to run an ad-hoc funnel.' };
        } else {
          const evalRes = await funnel(db, siteId, period, steps, [], {
            breakdown: typeof args.breakdown === 'string' ? args.breakdown : null,
          });
          result = { saved_funnels: saved.map((f) => ({ funnel_id: f.funnel_id, name: f.name })), ...evalRes };
        }
        break;
      }

      case 'get_tracking_health': {
        const { siteId, period } = await authSite();
        result = await trackingHealth(db, siteId, period);
        break;
      }

      case 'get_experiments': {
        const { siteId, period } = await authSite();
        result = await experiments(db, siteId, period, {
          experiment: typeof args.experiment === 'string' ? args.experiment : null,
          goal: typeof args.goal === 'string' ? args.goal : null,
          window_days: typeof args.window_days === 'number' ? args.window_days : undefined,
        });
        break;
      }

      case 'get_user_paths': {
        const { siteId, period } = await authSite();
        result = await userPaths(db, siteId, period, {
          direction: typeof args.direction === 'string' ? args.direction : 'forward',
          mode: typeof args.mode === 'string' ? args.mode : 'pages',
          anchor: typeof args.anchor === 'string' ? args.anchor : null,
          depth: typeof args.depth === 'number' ? args.depth : 4,
        }, []);
        break;
      }

      case 'get_friction_diagnostics': {
        const { siteId, period } = await authSite();
        result = await frictionDiagnostics(db, siteId, period, []);
        break;
      }

      case 'get_retention_cohorts': {
        const { siteId, period } = await authSite();
        result = await retentionCohorts(db, siteId, period, {
          granularity: typeof args.granularity === 'string' ? args.granularity : 'day',
          channel: typeof args.channel === 'string' ? args.channel : null,
          entry_page: typeof args.entry_page === 'string' ? args.entry_page : null,
        });
        break;
      }

      case 'get_scroll_and_clicks': {
        const { siteId, period } = await authSite();
        result = await scrollAndClicks(db, siteId, period, {
          path: typeof args.path === 'string' ? args.path : null,
          limit: typeof args.limit === 'number' ? args.limit : 25,
        }, []);
        break;
      }

      case 'get_sessions_timeline': {
        const { siteId, period } = await authSite();
        if (typeof args.session_id === 'string' && args.session_id.trim()) {
          result = await sessionTimeline(db, siteId, args.session_id.trim(), period);
        } else {
          result = await sessionsFeed(db, siteId, period, {
            preset: typeof args.preset === 'string' ? args.preset : 'all',
            path: typeof args.path === 'string' ? args.path : null,
            limit: typeof args.limit === 'number' ? args.limit : 30,
          }, []);
        }
        break;
      }

      case 'get_visitor_diary': {
        const { siteId, period } = await authSite();
        const vid = String(args.visitor_id ?? '').trim();
        if (!vid) throw new ApiError(400, 'visitor_id is required');
        const profile = await visitorProfile(db, siteId, vid, period);
        let sid = typeof args.session_id === 'string' ? args.session_id.trim() : '';
        if (!sid && Array.isArray((profile as { sessions?: Array<{ session_id?: string }> }).sessions)) {
          sid = (profile as { sessions: Array<{ session_id?: string }> }).sessions[0]?.session_id ?? '';
        }
        const diary = sid ? await sessionTimeline(db, siteId, sid, period).catch(() => null) : null;
        result = { profile, latest_session_diary: diary };
        break;
      }

      case 'get_revenue_rpv': {
        const { siteId, period } = await authSite();
        result = await revenueAnalytics(db, siteId, period);
        break;
      }

      case 'get_traffic_quality': {
        const { siteId, period } = await authSite();
        const [q, al, an] = await Promise.all([
          quality(db, siteId, period, []),
          alerts(db, siteId, period, []),
          anomalies(db, siteId),
        ]);
        result = { quality: q, alerts: al, anomalies: an };
        break;
      }

      case 'get_vitals': {
        const { siteId, period } = await authSite();
        result = await vitals(db, siteId, period, []);
        break;
      }

      case 'list_annotations': {
        const { siteId } = await authSite();
        result = await listAnnotations(
          db, siteId,
          typeof args.start === 'string' ? args.start : null,
          typeof args.end === 'string' ? args.end : null,
        );
        break;
      }

      case 'create_annotation': {
        const { siteId, tz } = await authSite();
        let eventDate = typeof args.event_date === 'string' ? args.event_date.trim() : '';
        if (!eventDate) {
          const dt = new Date(now);
          const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
          eventDate = fmt.format(dt);
        }
        result = await createAnnotation(db, siteId, {
          event_date: eventDate,
          title: typeof args.title === 'string' ? args.title : '',
          category: typeof args.category === 'string' ? args.category : 'release',
          url: typeof args.url === 'string' ? args.url : null,
        }, now);
        break;
      }

      case 'create_optimization_item': {
        const { siteId } = await authSite();
        result = await createOptimizationItem(db, siteId, args, now);
        break;
      }

      case 'update_optimization_item': {
        const { siteId } = await authSite();
        const itemId = String(args.item_id ?? '').trim();
        if (!itemId) throw new ApiError(400, 'item_id is required');
        let updated = await updateOptimizationItem(db, siteId, itemId, args, now);
        if (args.verify_now === true) {
          updated = await verifyOptimizationItem(db, updated as OptimizationItemRow, now);
        }
        result = updated;
        break;
      }

      case 'list_optimization_items': {
        const { siteId } = await authSite();
        result = await listOptimizationItems(db, siteId, {
          status: typeof args.status === 'string' ? args.status : null,
          limit: typeof args.limit === 'number' ? args.limit : 50,
        });
        break;
      }

      case 'get_schema_catalog': {
        const { siteId } = await authSite();
        result = await getSchemaCatalog(db, siteId);
        break;
      }

      case 'query_readonly_sql': {
        const { siteId } = await authSite();
        const sql = String(args.sql ?? '');
        const limit = typeof args.limit === 'number' ? args.limit : undefined;
        result = await executeReadonlySql(db, siteId, sql, limit);
        break;
      }

      case 'create_site_and_onboarding_spec': {
        const ownerId = caller.ownerId || 'admin';
        if (siteIdArg) {
          await authorizeSiteCaller(db, caller, siteIdArg, 'write_sites');
        }
        const ingestHost = env.INGEST_HOST || requestOrigin.replace(/^https?:\/\/(?:www|console|analytics|api)\./, 'in.');
        result = await onboardSiteForAgent(db, ownerId, args, {
          consoleOrigin: requestOrigin,
          ingestHost,
          siteConfigKv: env.SITE_CONFIG,
        }, now);
        break;
      }

      case 'verify_site_ingestion': {
        const { siteId } = await authSite();
        result = await verifySiteIngestion(db, siteId, {
          minutes: typeof args.minutes === 'number' ? args.minutes : 60,
          path: typeof args.path === 'string' ? args.path : null,
          event_name: typeof args.event_name === 'string' ? args.event_name : null,
          test_tag: typeof args.test_tag === 'string' ? args.test_tag : null,
          consoleOrigin: requestOrigin,
          checkSdk: false,
        }, now);
        break;
      }

      case 'list_alert_rules': {
        result = await listAlertRules(db, caller.ownerId, caller.siteIds);
        break;
      }

      case 'upsert_alert_rule': {
        const ownerId = caller.ownerId || 'admin';
        const ruleSite = String(args.site_id ?? '*').trim() || '*';
        if (ruleSite !== '*') {
          await authorizeSiteCaller(db, caller, ruleSite, 'webhooks');
        } else if (caller.siteIds !== null) {
          throw new ApiError(403, 'site-restricted key cannot create wildcard (*) alert rules');
        }
        result = await upsertAlertRule(db, ownerId, args, now);
        break;
      }

      case 'get_seo_opportunities': {
        const { siteId, period } = await authSite();
        result = await gscKeywordFusion(db, siteId, period, {
          limit: typeof args.limit === 'number' ? args.limit : 50,
          search: typeof args.search === 'string' ? args.search : null,
        });
        break;
      }

      case 'import_gsc_data': {
        const { siteId } = await authSite();
        result = await importGscData(db, siteId, {
          csv: typeof args.csv === 'string' ? args.csv : undefined,
          rows: Array.isArray(args.rows) ? args.rows : undefined,
          default_date: typeof args.default_date === 'string' ? args.default_date : undefined,
        }, now);
        break;
      }

      case 'list_segments': {
        const { siteId } = await authSite();
        result = await listSegments(db, siteId);
        break;
      }

      case 'create_segment': {
        const { siteId } = await authSite();
        result = await upsertSegment(db, siteId, {
          id: typeof args.id === 'string' ? args.id : undefined,
          name: typeof args.name === 'string' ? args.name : undefined,
          description: typeof args.description === 'string' ? args.description : undefined,
          color: typeof args.color === 'string' ? args.color : undefined,
          filters: args.filters,
        }, now);
        break;
      }

      case 'compare_segments': {
        const { siteId, period } = await authSite();
        const aRaw = typeof args.segment_a === 'string' ? args.segment_a : JSON.stringify(args.segment_a ?? 'all');
        const bRaw = typeof args.segment_b === 'string' ? args.segment_b : JSON.stringify(args.segment_b ?? 'all');
        result = await compareSegments(db, siteId, period, aRaw, bRaw, {
          metric: typeof args.metric === 'string' ? args.metric : 'uv',
          interval: typeof args.interval === 'string' ? args.interval : 'day',
        });
        break;
      }

      case 'get_auto_events': {
        const { siteId, period } = await authSite();
        result = await autoEventsAnalytics(db, siteId, period, [], typeof args.limit === 'number' ? args.limit : 25);
        break;
      }

      case 'get_form_abandonment': {
        const { siteId, period } = await authSite();
        result = await formAbandonmentAnalytics(db, siteId, period, []);
        break;
      }

      case 'list_site_memos': {
        const { siteId } = await authSite();
        result = await listSiteMemos(db, siteId, {
          entry_type: typeof args.entry_type === 'string' ? args.entry_type : null,
          category: typeof args.category === 'string' ? args.category : null,
          author_type: typeof args.author_type === 'string' ? args.author_type : null,
          q: typeof args.q === 'string' ? args.q : null,
          limit: typeof args.limit === 'number' ? args.limit : 30,
          offset: typeof args.offset === 'number' ? args.offset : 0,
        });
        break;
      }

      case 'create_site_memo': {
        const { siteId } = await authSite();
        result = await createSiteMemo(db, siteId, args, {
          entry_type: 'log',
          category: 'release',
          author_type: 'ai',
          author_name: 'AI Agent',
          also_annotate: true,
        }, now);
        break;
      }

      case 'update_site_memo': {
        const { siteId } = await authSite();
        const memoId = String(args.memo_id ?? '').trim();
        if (!memoId) throw new ApiError(400, 'memo_id is required');
        result = await updateSiteMemo(db, siteId, memoId, args, now);
        break;
      }

      case 'delete_site_memo': {
        const { siteId } = await authSite();
        const memoId = String(args.memo_id ?? '').trim();
        if (!memoId) throw new ApiError(400, 'memo_id is required');
        result = await deleteSiteMemo(db, siteId, memoId);
        break;
      }

      case 'get_roadmap_overview': {
        result = await getRoadmapsOverview(
          db,
          caller,
          {
            lifecycle_status: args.lifecycle_status,
            only_overdue: args.only_overdue,
          },
          now,
        );
        break;
      }

      case 'get_site_roadmap': {
        const { siteId } = await authSite();
        result = await getSiteRoadmap(
          db,
          siteId,
          { include_revisions: args.include_revisions !== false },
          now,
        );
        break;
      }

      case 'upsert_site_roadmap_profile': {
        const { siteId } = await authSite();
        result = await upsertSiteRoadmapProfile(
          db,
          siteId,
          args,
          { actor_type: 'ai', actor_name: caller.keyName || 'AI Agent' },
          now,
        );
        break;
      }

      case 'create_roadmap_step': {
        const { siteId } = await authSite();
        result = await createRoadmapStep(
          db,
          siteId,
          args,
          { actor_type: 'ai', actor_name: caller.keyName || 'AI Agent' },
          now,
        );
        break;
      }

      case 'update_roadmap_step': {
        const { siteId } = await authSite();
        const stepId = String(args.step_id ?? '').trim();
        if (!stepId) throw new ApiError(400, 'step_id is required');
        result = await updateRoadmapStep(
          db,
          siteId,
          stepId,
          args,
          { actor_type: 'ai', actor_name: caller.keyName || 'AI Agent' },
          now,
        );
        break;
      }

      case 'reorder_roadmap_steps': {
        const { siteId } = await authSite();
        result = await reorderRoadmapSteps(
          db,
          siteId,
          args,
          { actor_type: 'ai', actor_name: caller.keyName || 'AI Agent' },
          now,
        );
        break;
      }

      case 'delete_roadmap_step': {
        const { siteId } = await authSite();
        const stepId = String(args.step_id ?? '').trim();
        if (!stepId) throw new ApiError(400, 'step_id is required');
        result = await deleteRoadmapStep(
          db,
          siteId,
          stepId,
          args,
          { actor_type: 'ai', actor_name: caller.keyName || 'AI Agent' },
          now,
        );
        break;
      }

      default:
        throw new ApiError(400, `unknown tool: ${name}`);
    }

    if (MCP_WRITE_TOOLS.has(name)) {
      if (siteIdArg && name !== 'create_site_and_onboarding_spec' && siteIdArg !== '*') {
        invalidateSiteCache(db, siteIdArg, ctx);
      } else {
        invalidateAllCache(db, ctx);
      }
    }

    if (def.audited) {
      const summary = name === 'query_readonly_sql'
        ? String(args.sql ?? '').slice(0, 240)
        : JSON.stringify(args).slice(0, 240);
      await recordAgentAudit(db, caller, `mcp:${name}`, siteIdArg, summary, 'ok', now);
    }
    return result;
  } catch (err) {
    if (def.audited && !(err instanceof ApiError && err.status === 403)) {
      await recordAgentAudit(
        db, caller, `mcp:${name}`, siteIdArg,
        `error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 240),
        'error', now,
      );
    }
    throw err;
  }
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

async function dispatchJsonRpc(
  msg: JsonRpcRequest,
  caller: CallerIdentity,
  env: McpEnv,
  origin: string,
  now: number,
  ctx?: ExecutionContext,
): Promise<Record<string, unknown> | null> {
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined;

  switch (method) {
    case 'initialize': {
      const requestedVer = typeof params?.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        result: {
          protocolVersion: requestedVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: MCP_SERVER_INFO,
        },
      };
    }

    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;

    case 'ping':
      return isNotification ? null : { jsonrpc: '2.0', id: id ?? null, result: {} };

    case 'tools/list': {
      const tools = REMOTE_MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      return { jsonrpc: '2.0', id: id ?? null, result: { tools } };
    }

    case 'tools/call': {
      const toolName = String(params?.name ?? '');
      const toolArgs = (params?.arguments && typeof params.arguments === 'object')
        ? (params.arguments as Record<string, unknown>)
        : {};
      try {
        const data = await executeMcpTool(toolName, toolArgs, caller, env, origin, now, ctx);
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          },
        };
      } catch (err) {
        const msgText = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          result: {
            content: [{ type: 'text', text: `Error: ${msgText}` }],
            isError: true,
          },
        };
      }
    }

    default:
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
  }
}

function mcpJsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

/** Main Streamable-HTTP MCP handler mounted at `/mcp` on both console and api workers. */
export async function handleMcpHttp(
  request: Request,
  env: McpEnv,
  now: number = Date.now(),
  ctx?: ExecutionContext,
): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method === 'DELETE') {
    return mcpJsonResponse({ ok: true }, 200);
  }

  if (request.method === 'GET') {
    const accept = request.headers.get('accept') || '';
    if (accept.includes('text/event-stream')) {
      return new Response('Method Not Allowed: use POST /mcp for Streamable HTTP JSON-RPC', {
        status: 405,
        headers: { ...CORS_HEADERS, allow: 'POST, OPTIONS, DELETE' },
      });
    }
    return mcpJsonResponse({
      server: MCP_SERVER_INFO,
      protocol: 'streamable-http',
      protocolVersion: MCP_PROTOCOL_VERSION,
      endpoint: '/mcp',
      auth: 'Authorization: Bearer <pvuv_ak_...>',
      tools_count: REMOTE_MCP_TOOLS.length,
    }, 200);
  }

  if (request.method !== 'POST') {
    return mcpJsonResponse(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Method not allowed; use POST /mcp' } },
      405,
    );
  }

  let caller: CallerIdentity;
  try {
    caller = await authenticateRequest(request, env, now);
  } catch (err) {
    if ((err instanceof ApiError && err.status >= 500) || isTransientDbError(err)) {
      const msg = err instanceof ApiError ? err.message : 'database temporarily overloaded, retry shortly';
      return mcpJsonResponse(
        { jsonrpc: '2.0', id: null, error: { code: -32003, message: msg } },
        503,
        { 'retry-after': '2' },
      );
    }
    const msg = err instanceof ApiError ? err.message : 'auth required';
    return mcpJsonResponse(
      { jsonrpc: '2.0', id: null, error: { code: -32001, message: msg } },
      401,
      { 'www-authenticate': 'Bearer realm="pvuv-mcp"' },
    );
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return mcpJsonResponse(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } },
      400,
    );
  }

  const origin = parseOriginFromRequest(request);

  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return mcpJsonResponse(
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Empty JSON-RPC batch' } },
        400,
      );
    }
    const responses: Record<string, unknown>[] = [];
    for (const item of payload.slice(0, 20)) {
      const res = await dispatchJsonRpc(item as JsonRpcRequest, caller, env, origin, now, ctx);
      if (res !== null) responses.push(res);
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: CORS_HEADERS });
    }
    return mcpJsonResponse(responses, 200);
  }

  const res = await dispatchJsonRpc(payload as JsonRpcRequest, caller, env, origin, now, ctx);
  if (res === null) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  return mcpJsonResponse(res, 200);
}
