/**
 * Tool definitions + the shared API client for the local stdio MCP server and
 * the CLI (`cli/pvuv.mjs`), aligned 1-to-1 with Remote Streamable-HTTP `/mcp`.
 *
 * Dependency-free (Node 22+ native fetch). Supports scoped `pvuv_ak_...` keys,
 * legacy `pvuv_...` tokens, and master `API_TOKEN`.
 */

export const PROTOCOL_VERSION = '2025-03-26';
export const SERVER_INFO = { name: 'pvuv.ai', version: '0.6.0' };

export const PERIODS = [
  '24h', 'today', 'yesterday', '7d', '30d', '90d',
  'this_week', 'last_week', 'this_month', 'last_month', 'this_year',
];
export const DIMENSIONS = [
  'page', 'page_404', 'entry_page', 'exit_page', 'source', 'channel', 'referrer',
  'country', 'region', 'city', 'browser', 'os', 'device', 'size',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'ft_source', 'ft_medium', 'ft_campaign', 'goal', 'ai_assistant', 'ai_crawler', 'bot_category',
  'outbound', 'download', 'site_search',
];
export const METRICS = [
  'pv', 'uv', 'sessions', 'bounce_rate', 'bounce_rate_single',
  'avg_duration_ms', 'visit_duration_ms', 'human_share', 'pv_per_visitor',
];
export const ALERT_RULE_TYPES = [
  'traffic_drop', 'traffic_zero', 'traffic_spike', 'js_error_spike',
  '404_spike', 'human_share_drop', 'revenue_received', 'milestone_reached',
];

function getToken() {
  return process.env.PVUV_TOKEN || process.env.PVUV_API_TOKEN || '';
}

export function requireConfig() {
  if (!process.env.PVUV_API_URL) throw new Error('PVUV_API_URL is not set (e.g. https://api.example.com)');
  if (!getToken()) throw new Error('PVUV_TOKEN (or PVUV_API_TOKEN) is not set (create a scoped key in Agent Collaboration Hub)');
}

/** Call a v1 endpoint (GET / POST / PATCH / DELETE) and return parsed JSON. */
export async function api(path, params = {}, opts = {}) {
  requireConfig();
  const base = process.env.PVUV_API_URL.replace(/\/+$/, '');
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const method = opts.method || 'GET';
  const headers = {
    authorization: `Bearer ${getToken()}`,
    accept: 'application/json',
  };
  let bodyStr;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    bodyStr = JSON.stringify(opts.body);
  }
  const res = await fetch(url, { method, headers, body: bodyStr });
  const body = await res.text();
  let data;
  try { data = JSON.parse(body); } catch { data = null; }
  if (!res.ok) {
    const msg = data?.error || body.slice(0, 200) || res.statusText;
    throw new Error(`${res.status} ${msg}`);
  }
  return data;
}

const siteArg = { site_id: { type: 'string', description: 'Site id from list_sites' } };
const periodArg = {
  period: { type: 'string', description: `Date range (default 7d). Presets: ${PERIODS.join(', ')} or YYYY-MM-DD..YYYY-MM-DD` },
};

export const TOOLS = [
  {
    name: 'get_site_diagnosis_bundle',
    description: 'High-leverage 1-call aggregator: KPIs + period deltas, Business Grade & sub-scores, Top 5 friction pages & JS errors, biggest Funnel drop-off, worst Web Vitals routes, Tracking Health gaps, top 404 URLs, recent Release Annotations, active optimization items, and ranked recommended actions.',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'list_sites',
    description: 'List sites accessible to this key (ids, domains, timezone, lifecycle_status, status_changed_at, parked, sandboxed). Optionally filter by lifecycle_status ("all" | "active" | "sandbox" | "parked").',
    inputSchema: {
      type: 'object',
      properties: {
        lifecycle_status: { type: 'string', enum: ['all', 'active', 'sandbox', 'parked'], description: 'Filter by lifecycle status (default "all")' },
        include_parked: { type: 'boolean', description: 'Backward-compatible filter when lifecycle_status is "all" (default true)' },
      },
    },
  },
  {
    name: 'set_site_status',
    description: 'Set a site lifecycle status to "active", "sandbox" (observation), or "parked" (idle). Both sandbox and parked stay collapsed in console while still ingesting. Requires write_sites scope.',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg,
        status: { type: 'string', enum: ['active', 'sandbox', 'parked'], description: 'Target lifecycle status: "active" | "sandbox" | "parked"' },
      },
      required: ['site_id', 'status'],
    },
  },
  {
    name: 'get_street_summary',
    description: 'Portfolio-wide batched summary across all sites (visitors, pageviews, human share, blocked bots, friction, revenue, Business Grade, Tycoon Level, lifecycle_status).',
    inputSchema: {
      type: 'object',
      properties: {
        ...periodArg,
        lifecycle_status: { type: 'string', enum: ['all', 'active', 'sandbox', 'parked'], description: 'Filter by lifecycle status (default "all")' },
        include_parked: { type: 'boolean', description: 'Backward-compatible filter when lifecycle_status is "all" (default true)' },
      },
    },
  },
  {
    name: 'get_site_briefing',
    description: 'Single-site Executive Daily Briefing: Business Grade (S–D), 4 sub-scores, highlight, top priority fix, PoP delta, milestone progress.',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'get_overview',
    description: 'Headline KPIs (PV, UV, clean UV, sessions, bounce rate, visit duration, human share, bots, conversions, revenue, RPV) with optional previous-period comparison.',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, ...periodArg, compare: { type: 'boolean', description: 'Include period-over-period deltas (default true)' } },
      required: ['site_id'],
    },
  },
  {
    name: 'get_realtime',
    description: 'Visitors active in the last 5m and 30m with per-minute sparkline.',
    inputSchema: { type: 'object', properties: { ...siteArg }, required: ['site_id'] },
  },
  {
    name: 'get_timeseries',
    description: 'Metric trend over time (minute/hour/day/week/month) with invalid traffic overlay and optional compare series.',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg, ...periodArg,
        metric: { type: 'string', enum: METRICS, description: 'Default pv' },
        interval: { type: 'string', enum: ['minute', 'hour', 'day', 'week', 'month'] },
        compare: { type: 'boolean' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_breakdown',
    description: 'Top rows for any dimension (page, page_404, source, channel, country, browser, goal, ai_assistant, ai_crawler, bot_category, …).',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg, ...periodArg,
        dimension: { type: 'string', enum: DIMENSIONS },
        limit: { type: 'number', description: 'Max rows (default 20)' },
      },
      required: ['site_id', 'dimension'],
    },
  },
  {
    name: 'get_growth',
    description: 'Channel growth curves, order of arrival, and traffic milestones.',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg, ...periodArg,
        range: { type: 'string', enum: ['launch', '30d', '90d', '180d', 'period'] },
        metric: { type: 'string', enum: ['uv', 'pv'] },
        mode: { type: 'string', enum: ['daily', 'avg7', 'cumulative'] },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_funnel',
    description: 'Run a saved funnel by funnel_id or ad-hoc steps with per-step drop-off friction signals.',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg, ...periodArg,
        funnel_id: { type: 'string' },
        steps: { type: 'array', items: { type: 'object', properties: { type: { type: 'string' }, value: { type: 'string' } } } },
        breakdown: { type: 'string' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_tracking_health',
    description: 'Audit live custom events against the site tracking plan (healthy, stale, missing events & missing properties).',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'get_experiments',
    description: 'A/B experiment analysis with variant conversion rates and statistical significance.',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, ...periodArg, experiment: { type: 'string' }, goal: { type: 'string' }, window_days: { type: 'number' } },
      required: ['site_id'],
    },
  },
  {
    name: 'get_user_paths',
    description: 'Forward/backward Sankey navigation flows across pages and key events.',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg, ...periodArg,
        direction: { type: 'string', enum: ['forward', 'backward'] },
        mode: { type: 'string', enum: ['pages', 'pages_events'] },
        anchor: { type: 'string' },
        depth: { type: 'number' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'get_friction_diagnostics',
    description: 'UX friction leaderboard (rage clicks, dead clicks, quick backs, Page Friction Score) and grouped frontend JS errors.',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'get_retention_cohorts',
    description: 'D1–D30 / W1–W4 retention cohorts plus New vs Returning vs Power visitor segments.',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, ...periodArg, granularity: { type: 'string', enum: ['day', 'week'] }, channel: { type: 'string' }, entry_page: { type: 'string' } },
      required: ['site_id'],
    },
  },
  {
    name: 'get_scroll_and_clicks',
    description: 'Scroll depth funnel (25/50/75/90% + median) and element click map.',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, ...periodArg, path: { type: 'string' }, limit: { type: 'number' } },
      required: ['site_id'],
    },
  },
  {
    name: 'get_sessions_timeline',
    description: 'Sessions ranked by Intent Score (presets: all, high_intent_unconverted, friction) or a single session timeline when session_id is supplied.',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, ...periodArg, session_id: { type: 'string' }, preset: { type: 'string' }, path: { type: 'string' }, limit: { type: 'number' } },
      required: ['site_id'],
    },
  },
  {
    name: 'get_visitor_diary',
    description: 'Visitor profile plus their latest session behavior diary.',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, ...periodArg, visitor_id: { type: 'string' }, session_id: { type: 'string' } },
      required: ['site_id', 'visitor_id'],
    },
  },
  {
    name: 'get_revenue_rpv',
    description: 'Revenue attribution & RPV by source, channel, landing page, campaign, and product.',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'get_traffic_quality',
    description: 'Invalid-traffic breakdown and fired bot-detection signals.',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'get_vitals',
    description: 'Real-user Core Web Vitals (LCP, INP, CLS, FCP, TTFB p75) and slowest pages.',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'get_alerts',
    description: 'Rule-based traffic-quality alerts (invalid share, datacenter share, forged search referrals).',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'get_ad_protection',
    description: 'Ad-protection tier estimates (loose/balanced/strict), block reasons, and blocked sources.',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'get_edge_requests',
    description: 'Cloudflare edge HTML requests vs JS pageviews gap and top crawler user agents.',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'get_suspicious_visitors',
    description: 'High-scoring suspicious/bot visitors with scores, verdicts, and evidence flags.',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, ...periodArg, min_score: { type: 'number' }, limit: { type: 'number' } },
      required: ['site_id'],
    },
  },
  {
    name: 'list_annotations',
    description: 'List timeline annotations (release, marketing, incident, note).',
    inputSchema: { type: 'object', properties: { ...siteArg, start: { type: 'string' }, end: { type: 'string' } }, required: ['site_id'] },
  },
  {
    name: 'create_annotation',
    description: 'Create a release/marketing/incident/note annotation (requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, event_date: { type: 'string' }, title: { type: 'string' }, category: { type: 'string' }, url: { type: 'string' } },
      required: ['site_id', 'title'],
    },
  },
  {
    name: 'create_optimization_item',
    description: 'Create an optimization ledger item for 48h/7d post-release auto-verification (requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg, title: { type: 'string' }, source_type: { type: 'string' }, target_path: { type: 'string' },
        metric_key: { type: 'string' }, baseline_value: { type: 'number' }, target_direction: { type: 'string' }, verify_window_hours: { type: 'number' },
      },
      required: ['site_id', 'title'],
    },
  },
  {
    name: 'update_optimization_item',
    description: 'Update an optimization item status (e.g. deployed) or trigger verification (requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg, item_id: { type: 'string' }, status: { type: 'string' }, verify_window_hours: { type: 'number' },
        release_url: { type: 'string' }, verify_now: { type: 'boolean' },
      },
      required: ['site_id', 'item_id'],
    },
  },
  {
    name: 'list_optimization_items',
    description: 'List optimization items and post-release verification verdicts.',
    inputSchema: { type: 'object', properties: { ...siteArg, status: { type: 'string' }, limit: { type: 'number' } }, required: ['site_id'] },
  },
  {
    name: 'get_schema_catalog',
    description: 'List queryable D1 analytics tables, columns, and sample SQL queries for query_readonly_sql.',
    inputSchema: { type: 'object', properties: { ...siteArg }, required: ['site_id'] },
  },
  {
    name: 'query_readonly_sql',
    description: 'Run a site-isolated read-only SQLite SELECT / WITH...SELECT query (LIMIT <= 200; requires sql scope).',
    inputSchema: { type: 'object', properties: { ...siteArg, sql: { type: 'string' }, limit: { type: 'number' } }, required: ['site_id', 'sql'] },
  },
  {
    name: 'create_site_and_onboarding_spec',
    description: 'Create/fetch a site and return embed snippet, recommended events, and coding-agent prompt (requires write_sites scope for creation).',
    inputSchema: {
      type: 'object',
      properties: {
        site_id: { type: 'string' }, name: { type: 'string' },
        domains: { type: 'array', items: { type: 'string' } },
        archetype: { type: 'string', enum: ['tool', 'game', 'content', 'saas'] },
        timezone: { type: 'string' }, adguard_mode: { type: 'string' },
      },
    },
  },
  {
    name: 'verify_site_ingestion',
    description: 'Verify recent event ingestion for a site (ingest → queue → consumer → D1).',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, minutes: { type: 'number' }, path: { type: 'string' }, event_name: { type: 'string' }, test_tag: { type: 'string' } },
      required: ['site_id'],
    },
  },
  {
    name: 'list_alert_rules',
    description: 'List proactive anomaly/crash alert rules.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'upsert_alert_rule',
    description: 'Create or update a proactive alert rule (requires webhooks scope).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' }, site_id: { type: 'string' }, name: { type: 'string' },
        rule_type: { type: 'string', enum: ALERT_RULE_TYPES },
        threshold: { type: 'object' }, webhook_url: { type: 'string' },
        webhook_format: { type: 'string', enum: ['generic', 'orca', 'slack', 'feishu', 'telegram'] },
        cooldown_minutes: { type: 'number' }, enabled: { type: 'boolean' },
      },
      required: ['rule_type', 'webhook_url'],
    },
  },
  {
    name: 'get_seo_opportunities',
    description: 'GSC Keyword <-> Landing-Page Conversion Fusion & striking-distance Position 4–15 SEO opportunities.',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg, search: { type: 'string' }, limit: { type: 'number' } }, required: ['site_id'] },
  },
  {
    name: 'import_gsc_data',
    description: 'Import GSC CSV export or JSON rows for keyword-to-conversion fusion (requires annotate scope).',
    inputSchema: { type: 'object', properties: { ...siteArg, csv: { type: 'string' }, rows: { type: 'array' }, default_date: { type: 'string' } }, required: ['site_id'] },
  },
  {
    name: 'list_segments',
    description: 'List saved audience segments and starter presets for a site.',
    inputSchema: { type: 'object', properties: { ...siteArg }, required: ['site_id'] },
  },
  {
    name: 'create_segment',
    description: 'Create or update a saved audience segment (requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, id: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, color: { type: 'string' }, filters: { type: 'array' } },
      required: ['site_id', 'name', 'filters'],
    },
  },
  {
    name: 'compare_segments',
    description: 'Side-by-side comparison of two audience segments (KPIs, conversion rate, RPV, retention, dual time-series).',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, ...periodArg, segment_a: { type: 'string' }, segment_b: { type: 'string' }, metric: { type: 'string' }, interval: { type: 'string' } },
      required: ['site_id', 'segment_a', 'segment_b'],
    },
  },
  {
    name: 'get_auto_events',
    description: 'Auto-tracked outbound links, file downloads, and site search queries (with zero-result rate).',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg, limit: { type: 'number' } }, required: ['site_id'] },
  },
  {
    name: 'get_form_abandonment',
    description: 'Opt-in anonymous form abandonment funnel and per-field drop-off breakdown.',
    inputSchema: { type: 'object', properties: { ...siteArg, ...periodArg }, required: ['site_id'] },
  },
  {
    name: 'list_site_memos',
    description: 'List per-site change logs (entry_type="log") and reusable site knowledge cards (entry_type="knowledge"), pinned first, newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg,
        entry_type: { type: 'string', enum: ['all', 'log', 'knowledge'] },
        category: { type: 'string', enum: ['release', 'seo', 'content', 'ops', 'incident', 'note', 'competitor', 'seo_strategy', 'audience', 'product', 'lesson', 'reference'] },
        author_type: { type: 'string', enum: ['ai', 'human'] },
        q: { type: 'string' },
        limit: { type: 'number' },
        offset: { type: 'number' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'create_site_memo',
    description: 'Record a site change log (entry_type="log") or reusable site knowledge card (entry_type="knowledge"). Requires annotate scope.',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg,
        entry_type: { type: 'string', enum: ['log', 'knowledge'] },
        title: { type: 'string' },
        body: { type: 'string' },
        category: { type: 'string', enum: ['release', 'seo', 'content', 'ops', 'incident', 'note', 'competitor', 'seo_strategy', 'audience', 'product', 'lesson', 'reference'] },
        author_type: { type: 'string', enum: ['ai', 'human'] },
        author_name: { type: 'string' },
        version: { type: 'string' },
        url: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        occurred_at: { type: 'string' },
        pinned: { type: 'boolean' },
        also_annotate: { type: 'boolean' },
      },
      required: ['site_id', 'title'],
    },
  },
  {
    name: 'update_site_memo',
    description: 'Update an existing site memo/knowledge card or incrementally append to body via append_body (requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg,
        memo_id: { type: 'string' },
        entry_type: { type: 'string', enum: ['log', 'knowledge'] },
        title: { type: 'string' },
        body: { type: 'string' },
        append_body: { type: 'string' },
        category: { type: 'string', enum: ['release', 'seo', 'content', 'ops', 'incident', 'note', 'competitor', 'seo_strategy', 'audience', 'product', 'lesson', 'reference'] },
        author_type: { type: 'string', enum: ['ai', 'human'] },
        author_name: { type: 'string' },
        version: { type: 'string' },
        url: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        occurred_at: { type: 'string' },
        pinned: { type: 'boolean' },
      },
      required: ['site_id', 'memo_id'],
    },
  },
  {
    name: 'delete_site_memo',
    description: 'Delete a site memo by memo_id (requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: { ...siteArg, memo_id: { type: 'string' } },
      required: ['site_id', 'memo_id'],
    },
  },
  {
    name: 'get_roadmap_overview',
    description: 'Portfolio-wide Site Roadmaps overview across all accessible sites: North Star goals, repo/deploy bindings, SEO release cadence & 7d effect comparison, horizon counts, milestone pipelines, progress stats, current step, next due target, and overdue counts.',
    inputSchema: {
      type: 'object',
      properties: {
        lifecycle_status: { type: 'string', enum: ['all', 'active', 'sandbox', 'parked'], description: 'Filter by site lifecycle status (default "all")' },
        only_overdue: { type: 'boolean', description: 'Return only sites with overdue roadmap steps (default false)' },
      },
    },
  },
  {
    name: 'get_site_roadmap',
    description: 'Read the full Single-Source-of-Truth Roadmap for one site: profile (with repo/deploy binding & SEO release policy), real-time cadence & 7d effect comparison, horizon_counts, ordered steps (1..N) with rationale/evidence_refs/verification/fallback/baseline/effect, stats, and recent plan revisions.',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg,
        include_revisions: { type: 'boolean', description: 'Include latest 30 plan change revisions (default true)' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'upsert_site_roadmap_profile',
    description: 'Update a site roadmap North Star goal, core positioning guardrail, independent repo/deploy pipeline binding, SEO release cadence policy, and owner agent (bumps plan_version and logs revision; requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg,
        north_star_goal: { type: 'string' },
        core_positioning: { type: 'string' },
        owner_agent: { type: 'string' },
        repo_url: { type: 'string' },
        default_branch: { type: 'string' },
        deploy_pipeline: { type: 'string', enum: ['github_main_ci', 'wrangler_from_main', 'gefeisites_only', 'dual_sync_needed', 'unverified'] },
        deploy_verify_cmd: { type: 'string' },
        seo_policy: { type: 'string', enum: ['growth', 'cashcow_p0_only', 'sandbox_freeze', 'parked'] },
        min_release_interval_days: { type: 'integer', minimum: 0, maximum: 365 },
        release_policy_note: { type: 'string' },
        reason: { type: 'string' },
        actor_type: { type: 'string', enum: ['human', 'ai'] },
        actor_name: { type: 'string' },
      },
      required: ['site_id'],
    },
  },
  {
    name: 'create_roadmap_step',
    description: 'Append or insert a sequential milestone step into a site roadmap with horizon, SEO impact, rationale, evidence_refs, verification_plan, fallback_plan, baseline_snapshot, and effect_summary (normalizes 1..N, bumps plan_version, logs revision; requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg,
        title: { type: 'string' },
        description: { type: 'string' },
        phase: { type: 'string' },
        category: { type: 'string', enum: ['product', 'seo', 'content', 'monetization', 'growth', 'ops', 'tech'] },
        horizon: { type: 'string', enum: ['now', 'next', 'later', 'hold'] },
        seo_impact: { type: 'string', enum: ['positive', 'neutral', 'guardrail', 'caution'] },
        rationale: { type: 'string' },
        evidence_refs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string' },
              label: { type: 'string' },
              url: { type: 'string' },
              detail: { type: 'string' },
            },
            required: ['label'],
          },
        },
        verification_plan: { type: 'string' },
        fallback_plan: { type: 'string' },
        baseline_snapshot: { type: 'string' },
        effect_summary: { type: 'string' },
        target_metric: { type: 'string' },
        target_date: { type: 'string' },
        status: { type: 'string', enum: ['planned', 'in_progress', 'achieved', 'partial', 'missed', 'blocked', 'skipped'] },
        step_order: { type: 'integer', minimum: 1 },
        source: { type: 'string' },
        assigned_agent: { type: 'string' },
        actual_result: { type: 'string' },
        linked_memo_id: { type: 'string' },
        reason: { type: 'string' },
        actor_type: { type: 'string', enum: ['human', 'ai'] },
        actor_name: { type: 'string' },
      },
      required: ['site_id', 'title'],
    },
  },
  {
    name: 'update_roadmap_step',
    description: 'Update a roadmap step (incl. horizon, seo_impact, rationale, evidence_refs, verification_plan, fallback_plan, baseline_snapshot, effect_summary) or record verification check-in results (actual_result, achieved_at, linked_memo_id, status, reason; requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg,
        step_id: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        phase: { type: 'string' },
        category: { type: 'string', enum: ['product', 'seo', 'content', 'monetization', 'growth', 'ops', 'tech'] },
        horizon: { type: 'string', enum: ['now', 'next', 'later', 'hold'] },
        seo_impact: { type: 'string', enum: ['positive', 'neutral', 'guardrail', 'caution'] },
        rationale: { type: 'string' },
        evidence_refs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string' },
              label: { type: 'string' },
              url: { type: 'string' },
              detail: { type: 'string' },
            },
            required: ['label'],
          },
        },
        verification_plan: { type: 'string' },
        fallback_plan: { type: 'string' },
        baseline_snapshot: { type: 'string' },
        effect_summary: { type: 'string' },
        target_metric: { type: 'string' },
        target_date: { type: 'string' },
        status: { type: 'string', enum: ['planned', 'in_progress', 'achieved', 'partial', 'missed', 'blocked', 'skipped'] },
        actual_result: { type: 'string' },
        achieved_at: { type: 'number' },
        linked_memo_id: { type: 'string' },
        source: { type: 'string' },
        assigned_agent: { type: 'string' },
        step_order: { type: 'integer', minimum: 1 },
        reason: { type: 'string' },
        actor_type: { type: 'string', enum: ['human', 'ai'] },
        actor_name: { type: 'string' },
      },
      required: ['site_id', 'step_id'],
    },
  },
  {
    name: 'reorder_roadmap_steps',
    description: 'Atomically reorder all roadmap steps of a site into 1..N sequence (logs revision; requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg,
        step_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
        reason: { type: 'string' },
        actor_type: { type: 'string', enum: ['human', 'ai'] },
        actor_name: { type: 'string' },
      },
      required: ['site_id', 'step_ids'],
    },
  },
  {
    name: 'delete_roadmap_step',
    description: 'Delete a roadmap step, compress remaining order 1..N, and log revision (requires annotate scope).',
    inputSchema: {
      type: 'object',
      properties: {
        ...siteArg,
        step_id: { type: 'string' },
        reason: { type: 'string' },
        actor_type: { type: 'string', enum: ['human', 'ai'] },
        actor_name: { type: 'string' },
      },
      required: ['site_id', 'step_id'],
    },
  },
];

const P = (a) => a.period || '7d';

export async function callTool(name, a = {}) {
  switch (name) {
    case 'get_site_diagnosis_bundle':
      return fmt(await api(`/v1/sites/${sid(a)}/diagnosis-bundle`, { period: P(a) }));
    case 'list_sites': {
      const d = await api('/v1/sites', {
        lifecycle_status: a.lifecycle_status,
        include_parked: a.include_parked === false ? 'false' : undefined,
      });
      if (!d.sites?.length) return 'No sites found for this key.';
      return d.sites.map((s) => {
        const tag = s.lifecycle_status === 'sandbox' ? '  [sandbox]' : (s.lifecycle_status === 'parked' || s.parked ? '  [parked]' : '');
        return `${s.site_id}  ${s.name}  [${(s.domains || []).join(', ')}]  tz=${s.timezone}${tag}`;
      }).join('\n');
    }
    case 'set_site_status': {
      if (!a.status) throw new Error('status ("active" | "sandbox" | "parked") is required');
      return fmt(await api(`/v1/sites/${sid(a)}/status`, {}, { method: 'PATCH', body: { status: a.status } }));
    }
    case 'get_street_summary':
      return fmt(await api('/v1/sites/street-summary', {
        period: a.period || 'today',
        lifecycle_status: a.lifecycle_status,
        include_parked: a.include_parked === false ? 'false' : undefined,
      }));
    case 'get_site_briefing':
      return fmt(await api(`/v1/sites/${sid(a)}/briefing`, { period: P(a) }));
    case 'get_overview':
      return fmt(await api(`/v1/sites/${sid(a)}/overview`, { period: P(a), compare: a.compare === false ? undefined : '1' }));
    case 'get_realtime':
      return fmt(await api(`/v1/sites/${sid(a)}/realtime`));
    case 'get_timeseries':
      return fmt(await api(`/v1/sites/${sid(a)}/timeseries`, {
        period: P(a), metric: a.metric || 'pv', interval: a.interval, compare: a.compare ? '1' : undefined,
      }));
    case 'get_breakdown':
      return fmt(await api(`/v1/sites/${sid(a)}/breakdown`, { period: P(a), dim: a.dimension, limit: a.limit }));
    case 'get_growth':
      return fmt(await api(`/v1/sites/${sid(a)}/growth`, { period: P(a), range: a.range, metric: a.metric, mode: a.mode }));
    case 'get_funnel': {
      if (!a.funnel_id && !a.steps) {
        const list = await api(`/v1/sites/${sid(a)}/funnels`);
        if (!list.funnels?.length) return fmt(list);
        const first = list.funnels[0];
        const res = await api(`/v1/sites/${sid(a)}/funnel`, { period: P(a), funnel_id: first.funnel_id, breakdown: a.breakdown });
        return fmt({ saved_funnels: list.funnels, ...res });
      }
      return fmt(await api(`/v1/sites/${sid(a)}/funnel`, {
        period: P(a),
        funnel_id: a.funnel_id,
        steps: a.steps ? JSON.stringify(a.steps) : undefined,
        breakdown: a.breakdown,
      }));
    }
    case 'get_tracking_health':
      return fmt(await api(`/v1/sites/${sid(a)}/tracking_health`, { period: P(a) }));
    case 'get_experiments':
      return fmt(await api(`/v1/sites/${sid(a)}/experiments`, {
        period: P(a), experiment: a.experiment, goal: a.goal, window_days: a.window_days,
      }));
    case 'get_user_paths':
      return fmt(await api(`/v1/sites/${sid(a)}/paths`, {
        period: P(a), direction: a.direction, mode: a.mode, anchor: a.anchor, depth: a.depth,
      }));
    case 'get_friction_diagnostics':
      return fmt(await api(`/v1/sites/${sid(a)}/friction`, { period: P(a) }));
    case 'get_retention_cohorts':
      return fmt(await api(`/v1/sites/${sid(a)}/retention`, {
        period: P(a), granularity: a.granularity, channel: a.channel, entry_page: a.entry_page,
      }));
    case 'get_scroll_and_clicks':
      return fmt(await api(`/v1/sites/${sid(a)}/engagement`, { period: P(a), path: a.path, limit: a.limit }));
    case 'get_sessions_timeline':
      if (a.session_id) {
        return fmt(await api(`/v1/sites/${sid(a)}/sessions/${encodeURIComponent(a.session_id)}/timeline`, { period: P(a) }));
      }
      return fmt(await api(`/v1/sites/${sid(a)}/sessions`, { period: P(a), preset: a.preset, path: a.path, limit: a.limit }));
    case 'get_visitor_diary': {
      if (!a.visitor_id) throw new Error('visitor_id is required');
      const profile = await api(`/v1/sites/${sid(a)}/visitors/${encodeURIComponent(a.visitor_id)}/profile`, { period: P(a) });
      const sessId = a.session_id || profile.sessions?.[0]?.session_id;
      const diary = sessId
        ? await api(`/v1/sites/${sid(a)}/sessions/${encodeURIComponent(sessId)}/timeline`, { period: P(a) }).catch(() => null)
        : null;
      return fmt({ profile, latest_session_diary: diary });
    }
    case 'get_revenue_rpv':
      return fmt(await api(`/v1/sites/${sid(a)}/revenue`, { period: P(a) }));
    case 'get_traffic_quality':
      return fmt(await api(`/v1/sites/${sid(a)}/quality`, { period: P(a) }));
    case 'get_vitals':
      return fmt(await api(`/v1/sites/${sid(a)}/vitals`, { period: P(a) }));
    case 'get_alerts':
      return fmt(await api(`/v1/sites/${sid(a)}/alerts`, { period: P(a) }));
    case 'get_ad_protection':
      return fmt(await api(`/v1/sites/${sid(a)}/adguard`, { period: P(a) }));
    case 'get_edge_requests':
      return fmt(await api(`/v1/sites/${sid(a)}/edge`, { period: P(a) }));
    case 'get_suspicious_visitors':
      return fmt(await api(`/v1/sites/${sid(a)}/traffic`, { period: P(a), min_score: a.min_score ?? 30, limit: a.limit }));
    case 'list_annotations':
      return fmt(await api(`/v1/sites/${sid(a)}/annotations`, { start: a.start, end: a.end }));
    case 'create_annotation': {
      const eventDate = a.event_date || new Date().toISOString().slice(0, 10);
      return fmt(await api(`/v1/sites/${sid(a)}/annotations`, {}, {
        method: 'POST',
        body: { event_date: eventDate, title: a.title, category: a.category || 'release', url: a.url },
      }));
    }
    case 'create_optimization_item':
      return fmt(await api(`/v1/sites/${sid(a)}/optimizations`, {}, { method: 'POST', body: a }));
    case 'update_optimization_item': {
      if (!a.item_id) throw new Error('item_id is required');
      const res = await api(`/v1/sites/${sid(a)}/optimizations/${encodeURIComponent(a.item_id)}`, {}, { method: 'PATCH', body: a });
      if (a.verify_now) {
        return fmt(await api(`/v1/sites/${sid(a)}/optimizations/${encodeURIComponent(a.item_id)}/verify`, {}, { method: 'POST', body: {} }));
      }
      return fmt(res);
    }
    case 'list_optimization_items':
      return fmt(await api(`/v1/sites/${sid(a)}/optimizations`, { status: a.status, limit: a.limit }));
    case 'get_schema_catalog':
      return fmt(await api(`/v1/sites/${sid(a)}/sql-schema`));
    case 'query_readonly_sql':
      return fmt(await api(`/v1/sites/${sid(a)}/query-sql`, {}, { method: 'POST', body: { sql: a.sql, limit: a.limit } }));
    case 'create_site_and_onboarding_spec':
      return fmt(await api('/v1/agent/onboard-site', {}, { method: 'POST', body: a }));
    case 'verify_site_ingestion':
      return fmt(await api(`/v1/sites/${sid(a)}/verify-ingestion`, {}, {
        method: 'POST',
        body: { minutes: a.minutes, path: a.path, event_name: a.event_name, test_tag: a.test_tag },
      }));
    case 'list_alert_rules':
      return fmt(await api('/v1/alert-rules'));
    case 'upsert_alert_rule':
      return fmt(await api('/v1/alert-rules', {}, { method: 'POST', body: a }));
    case 'get_seo_opportunities':
      return fmt(await api(`/v1/sites/${sid(a)}/gsc`, { period: a.period || '30d', q: a.search, limit: a.limit }));
    case 'import_gsc_data':
      return fmt(await api(`/v1/sites/${sid(a)}/gsc/import`, {}, { method: 'POST', body: { csv: a.csv, rows: a.rows, default_date: a.default_date } }));
    case 'list_segments':
      return fmt(await api(`/v1/sites/${sid(a)}/segments`));
    case 'create_segment':
      return fmt(await api(`/v1/sites/${sid(a)}/segments`, {}, { method: 'POST', body: { id: a.id, name: a.name, description: a.description, color: a.color, filters: a.filters } }));
    case 'compare_segments':
      return fmt(await api(`/v1/sites/${sid(a)}/segments/compare`, { period: P(a), a: a.segment_a, b: a.segment_b, metric: a.metric, interval: a.interval }));
    case 'get_auto_events':
      return fmt(await api(`/v1/sites/${sid(a)}/auto_events`, { period: P(a), limit: a.limit }));
    case 'get_form_abandonment':
      return fmt(await api(`/v1/sites/${sid(a)}/forms`, { period: P(a) }));
    case 'list_site_memos':
      return fmt(await api(`/v1/sites/${sid(a)}/memos`, {
        entry_type: a.entry_type, category: a.category, author_type: a.author_type, q: a.q, limit: a.limit ?? 30, offset: a.offset,
      }));
    case 'create_site_memo': {
      const isKnowledge = a.entry_type === 'knowledge'
        || ['competitor', 'seo_strategy', 'audience', 'product', 'lesson', 'reference'].includes(a.category);
      return fmt(await api(`/v1/sites/${sid(a)}/memos`, {}, {
        method: 'POST',
        body: {
          entry_type: a.entry_type ?? (isKnowledge ? 'knowledge' : 'log'),
          title: a.title,
          body: a.body,
          category: a.category ?? (isKnowledge ? 'reference' : 'release'),
          author_type: a.author_type ?? 'ai',
          author_name: a.author_name ?? 'AI Agent',
          version: a.version,
          url: a.url,
          tags: a.tags,
          occurred_at: a.occurred_at,
          pinned: a.pinned,
          also_annotate: a.also_annotate ?? (isKnowledge ? false : true),
        },
      }));
    }
    case 'update_site_memo': {
      if (!a.memo_id) throw new Error('memo_id is required');
      const payload = { ...a };
      delete payload.site_id;
      delete payload.memo_id;
      return fmt(await api(`/v1/sites/${sid(a)}/memos/${encodeURIComponent(a.memo_id)}`, {}, { method: 'PATCH', body: payload }));
    }
    case 'delete_site_memo': {
      if (!a.memo_id) throw new Error('memo_id is required');
      return fmt(await api(`/v1/sites/${sid(a)}/memos/${encodeURIComponent(a.memo_id)}`, {}, { method: 'DELETE' }));
    }
    case 'get_roadmap_overview':
      return fmt(await api('/v1/roadmaps/overview', {
        lifecycle_status: a.lifecycle_status,
        only_overdue: a.only_overdue ? 'true' : undefined,
      }));
    case 'get_site_roadmap':
      return fmt(await api(`/v1/sites/${sid(a)}/roadmap`, {
        include_revisions: a.include_revisions === false ? 'false' : undefined,
      }));
    case 'upsert_site_roadmap_profile': {
      const payload = { ...a, actor_type: a.actor_type ?? 'ai', actor_name: a.actor_name ?? 'AI Agent' };
      delete payload.site_id;
      return fmt(await api(`/v1/sites/${sid(a)}/roadmap/profile`, {}, { method: 'PUT', body: payload }));
    }
    case 'create_roadmap_step': {
      const payload = { ...a, actor_type: a.actor_type ?? 'ai', actor_name: a.actor_name ?? 'AI Agent' };
      delete payload.site_id;
      return fmt(await api(`/v1/sites/${sid(a)}/roadmap/steps`, {}, { method: 'POST', body: payload }));
    }
    case 'update_roadmap_step': {
      if (!a.step_id) throw new Error('step_id is required');
      const payload = { ...a, actor_type: a.actor_type ?? 'ai', actor_name: a.actor_name ?? 'AI Agent' };
      delete payload.site_id;
      delete payload.step_id;
      return fmt(await api(`/v1/sites/${sid(a)}/roadmap/steps/${encodeURIComponent(a.step_id)}`, {}, { method: 'PATCH', body: payload }));
    }
    case 'reorder_roadmap_steps': {
      const payload = { ...a, actor_type: a.actor_type ?? 'ai', actor_name: a.actor_name ?? 'AI Agent' };
      delete payload.site_id;
      return fmt(await api(`/v1/sites/${sid(a)}/roadmap/reorder`, {}, { method: 'POST', body: payload }));
    }
    case 'delete_roadmap_step': {
      if (!a.step_id) throw new Error('step_id is required');
      const payload = {
        reason: a.reason,
        actor_type: a.actor_type ?? 'ai',
        actor_name: a.actor_name ?? 'AI Agent',
      };
      return fmt(await api(`/v1/sites/${sid(a)}/roadmap/steps/${encodeURIComponent(a.step_id)}`, {}, { method: 'DELETE', body: payload }));
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function sid(a) {
  if (!a.site_id) throw new Error('site_id is required — call list_sites first');
  return encodeURIComponent(a.site_id);
}

function fmt(data) {
  return JSON.stringify(data, null, 2);
}
