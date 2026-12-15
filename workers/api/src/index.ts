/**
 * pvuv.ai api worker — api.pvuv.ai (PROJECT_PLAN.md §10, §18.5 + Phase 5 Agent Engine).
 *
 * Supports:
 *   - Remote Streamable-HTTP MCP at `/mcp`
 *   - Phase 1–5 analytics & Agent Collaboration REST API under `/v1/...`
 *   - Unified Auth: Scoped Agent API Keys (`pvuv_ak_...`), legacy personal tokens
 *     (`pvuv_...`), master `API_TOKEN`, and console session cookies.
 */

import { parsePeriod, siteTimezone, overview, sitesSummary, realtime, timeseries, breakdown, quality, alerts, anomalies, funnel, funnelDropoff, growth, trackingHealth, experiments, traffic, visitorsList, visitorProfile, ranking, adguardImpact, edge, vitals, conversionTiming, ApiError, FILTERABLE, type Filter, type FunnelStep, type FunnelOptions } from './queries';
import {
  userPaths, pathNodeVisitors, frictionDiagnostics, retentionCohorts,
  scrollAndClicks, sessionsFeed, sessionTimeline, revenueAnalytics,
  listAnnotations, createAnnotation, updateAnnotation, deleteAnnotation,
} from './deep-queries';
import { sitesStreetSummary, siteBriefing } from './street-queries';
import { handleRevenueWebhook } from '../../../shared/revenue-webhook';
import {
  authenticateRequest, assertScope, authorizeSiteCaller, callerSiteSqlFilter,
  recordAgentAudit, isTransientDbError,
} from './auth';
import {
  cachedJsonResponse, canonicalQueryString, callerScopeKey, ttlForAnalytics,
  invalidateSiteCache, invalidateAllCache, withDbRetry,
} from './response-cache';
import { handleMcpHttp } from './mcp-http';
import { handleAgentRoutes } from './agent-routes';
import { handleProRoutes } from './pro-routes';
import { buildLifecycleWhereClause, normalizeSiteLifecycle } from './site-lifecycle';
import { bearerFrom } from '../../../shared/tokens';
import { hmacSign } from '../../../shared/ids';

export interface Env {
  DB: D1Database;
  /** Secrets via `wrangler secret put` — never in any file. */
  HMAC_KEY: string;
  API_TOKEN: string;
  INGEST_HOST?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  BACKUP_BUCKET?: R2Bucket;
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    try {
      const resp = await route(request, env, ctx);
      // Automatically invalidate read caches after any successful write mutation
      if (
        (request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH' || request.method === 'DELETE')
        && resp.status >= 200 && resp.status < 300
      ) {
        const pathname = new URL(request.url).pathname;
        if (!pathname.endsWith('/sql') && !pathname.startsWith('/mcp')) {
          const sm = pathname.match(/^\/v1\/sites\/([A-Za-z0-9_-]{3,24})(?:\/|$)/);
          if (sm && sm[1] !== 'summary' && sm[1] !== 'street' && sm[1] !== 'street-summary') {
            invalidateSiteCache(env.DB, sm[1], ctx);
          } else {
            invalidateAllCache(env.DB, ctx);
          }
        }
      }
      return resp;
    } catch (err) {
      if (err instanceof ApiError) {
        const extra: Record<string, string> | undefined = err.status === 503 ? { 'retry-after': '2' } : undefined;
        return json({ error: err.message, ...(err.status === 503 ? { retryable: true } : {}) }, err.status, extra);
      }
      if (isTransientDbError(err)) {
        console.error('api d1 overload', err);
        return json({ error: 'database temporarily overloaded, retry shortly', retryable: true }, 503, { 'retry-after': '2' });
      }
      console.error('api error', err);
      return json({ error: 'internal error' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);

  // Never allow direct external access to internal Zone edge-cache namespace
  if (url.pathname.startsWith('/__pvuv_cache/')) {
    return json({ error: 'not found' }, 404);
  }

  // Remote Streamable-HTTP MCP server
  if (url.pathname === '/mcp' || url.pathname === '/mcp/') {
    return handleMcpHttp(request, env, Date.now(), ctx);
  }

  // Payment webhook endpoint (signature-verified per site; no bearer API token required)
  const wh = url.pathname.match(/^\/v1\/webhooks\/revenue\/([A-Za-z0-9]{4,16})$/);
  if (wh) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type, stripe-signature, x-pvuv-signature, x-pvuv-secret, authorization',
        },
      });
    }
    if (request.method === 'POST') return handleRevenueWebhook(request, env.DB, wh[1]);
    return json({ error: 'method not allowed' }, 405);
  }

  // Server-Side Events (S2S) forwarder when sent to api.<domain>
  if (url.pathname === '/v1/s2s/event' || url.pathname === '/v1/s2s/events') {
    const ingestHost = env.INGEST_HOST || url.hostname.replace(/^api\./, 'in.');
    if (ingestHost && ingestHost !== url.hostname) {
      const upstream = new URL(request.url);
      upstream.hostname = ingestHost;
      return fetch(new Request(upstream.toString(), request));
    }
    return json({ error: 'send S2S events to the ingest worker endpoint' }, 502);
  }

  // Phase 5 Agent Collaboration routes under `/v1/...`
  const agentResp = await handleAgentRoutes(request, env, '/v1', url);
  if (agentResp) return agentResp;

  // Phase 6 Pro Analytics routes under `/v1/...`
  const proResp = await handleProRoutes(request, env, '/v1', url);
  if (proResp) return proResp;

  // Timeline annotations CRUD (authenticated via scoped key, legacy token, master token, or session)
  const annMatch = url.pathname.match(/^\/v1\/sites\/([A-Za-z0-9_-]{3,24})\/annotations(?:\/(\d+))?$/);
  if (annMatch) {
    const [, siteId, annId] = annMatch;
    const caller = await authenticateRequest(request, env);
    if (request.method === 'GET' && !annId) {
      await authorizeSiteCaller(env.DB, caller, siteId, 'read');
      return json(await listAnnotations(env.DB, siteId, url.searchParams.get('start'), url.searchParams.get('end')));
    }
    await authorizeSiteCaller(env.DB, caller, siteId, 'annotate');
    if (request.method === 'POST' && !annId) {
      let body: Record<string, unknown>;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const created = await createAnnotation(env.DB, siteId, body);
      await recordAgentAudit(env.DB, caller, 'api:create_annotation', siteId, `${created.event_date} [${created.category}] ${created.title}`);
      return json(created, 201);
    }
    if ((request.method === 'PUT' || request.method === 'PATCH') && annId) {
      let body: Record<string, unknown>;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const updated = await updateAnnotation(env.DB, siteId, parseInt(annId, 10), body);
      await recordAgentAudit(env.DB, caller, 'api:update_annotation', siteId, `id=${annId} ${updated.title}`);
      return json(updated);
    }
    if (request.method === 'DELETE' && annId) {
      const deleted = await deleteAnnotation(env.DB, siteId, parseInt(annId, 10));
      await recordAgentAudit(env.DB, caller, 'api:delete_annotation', siteId, `id=${annId}`);
      return json(deleted);
    }
    return json({ error: 'method not allowed' }, 405);
  }

  if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);

  // cross-site ranking (§14) — not site-scoped; server-side token only.
  if (url.pathname === '/v1/ranking') {
    await authorizeToken(request, env);
    const periodParam = url.searchParams.get('period');
    const period = parsePeriod(periodParam, 'UTC');
    const limit = parseInt(url.searchParams.get('limit') ?? '100', 10);
    const ttl = ttlForAnalytics('ranking', periodParam);
    return cachedJsonResponse({
      db: env.DB,
      scopeKey: 'owner:master|sites:*',
      isMultiSite: true,
      endpoint: 'v1:ranking',
      queryKey: canonicalQueryString(url.searchParams),
      ...ttl,
      cacheOrigin: url.origin,
      ctx,
      compute: () => ranking(env.DB, period, limit, undefined, periodParam),
    });
  }

  // site discovery — every programmatic client (MCP, CLI, integrations) needs
  // this before it can query anything, since site ids aren't guessable.
  if (url.pathname === '/v1/sites') {
    const caller = await authenticateRequest(request, env);
    assertScope(caller, 'read');
    const lc = buildLifecycleWhereClause({
      lifecycleStatus: url.searchParams.get('lifecycle_status'),
      includeParked: url.searchParams.get('include_parked'),
    });
    const f = callerSiteSqlFilter(caller);
    const where: string[] = ["status = 'active'", 'deleted_at IS NULL', "name != '__pvuv_selftest'", ...f.clauses, ...lc.clauses];
    const rows = await env.DB.prepare(
      `SELECT site_id, name, allowed_domains, timezone, created_at, lifecycle_status, status_changed_at, parked, parked_at FROM sites WHERE ${where.join(' AND ')} ORDER BY created_at`,
    ).bind(...f.binds, ...lc.binds).all<{
      site_id: string; name: string; allowed_domains: string; timezone: string; created_at: number;
      lifecycle_status: string | null; status_changed_at: number | null;
      parked: number | null; parked_at: number | null;
    }>();
    return json({
      sites: rows.results.map((r) => {
        let domains: string[] = [];
        try { domains = JSON.parse(r.allowed_domains); } catch { /* stored malformed → report none */ }
        return {
          site_id: r.site_id,
          name: r.name,
          domains,
          timezone: r.timezone,
          created_at: r.created_at,
          ...normalizeSiteLifecycle(r),
        };
      }),
    });
  }

  // batched per-site totals for a site LIST
  if (url.pathname === '/v1/sites/summary') {
    const caller = await authenticateRequest(request, env);
    assertScope(caller, 'read');
    const periodParam = url.searchParams.get('period');
    const ttl = ttlForAnalytics('sites-summary', periodParam);
    return cachedJsonResponse({
      db: env.DB,
      scopeKey: callerScopeKey(caller),
      isMultiSite: true,
      endpoint: 'v1:sites-summary',
      queryKey: canonicalQueryString(url.searchParams),
      ...ttl,
      cacheOrigin: url.origin,
      ctx,
      compute: async () => {
        const f = callerSiteSqlFilter(caller);
        const where: string[] = ["status = 'active'", 'deleted_at IS NULL', "name != '__pvuv_selftest'", ...f.clauses];
        const rows = await env.DB.prepare(
          `SELECT site_id, timezone, created_at FROM sites WHERE ${where.join(' AND ')}`,
        ).bind(...f.binds).all<{ site_id: string; timezone: string | null; created_at: number | null }>();
        return sitesSummary(env.DB, rows.results, periodParam);
      },
    });
  }

  // Concept C / Site Town 2.0: batched street/town summary
  if (url.pathname === '/v1/sites/street-summary' || url.pathname === '/v1/sites/street') {
    const caller = await authenticateRequest(request, env);
    assertScope(caller, 'read');
    const periodParam = url.searchParams.get('period');
    const ttl = ttlForAnalytics('street-summary', periodParam);
    return cachedJsonResponse({
      db: env.DB,
      scopeKey: callerScopeKey(caller),
      isMultiSite: true,
      endpoint: 'v1:street-summary',
      queryKey: canonicalQueryString(url.searchParams),
      ...ttl,
      cacheOrigin: url.origin,
      ctx,
      compute: async () => {
        const lc = buildLifecycleWhereClause({
          lifecycleStatus: url.searchParams.get('lifecycle_status'),
          includeParked: url.searchParams.get('include_parked'),
        });
        const f = callerSiteSqlFilter(caller);
        const where: string[] = ["status = 'active'", 'deleted_at IS NULL', "name != '__pvuv_selftest'", ...f.clauses, ...lc.clauses];
        const rows = await env.DB.prepare(
          `SELECT site_id, name, allowed_domains, timezone, created_at, lifecycle_status, status_changed_at, parked, parked_at FROM sites WHERE ${where.join(' AND ')} ORDER BY created_at DESC`,
        ).bind(...f.binds, ...lc.binds).all<{
          site_id: string; name: string; allowed_domains: string | null; timezone: string | null; created_at: number | null;
          lifecycle_status: string | null; status_changed_at: number | null;
          parked: number | null; parked_at: number | null;
        }>();
        return sitesStreetSummary(env.DB, rows.results, periodParam);
      },
    });
  }

  const m = url.pathname.match(/^\/v1\/sites\/([A-Za-z0-9_-]{3,24})\/([a-z_]+)(?:\/([^/]+)\/([a-z_]+))?$/);
  if (!m) return json({ error: 'not found' }, 404);
  const [, siteId, resource, subId, subResource] = m;

  const caller = await authenticateRequest(request, env);
  await authorizeSiteCaller(env.DB, caller, siteId, 'read');

  // Helper: cache heavy read-only site analytics STRICTLY AFTER auth & site authorization
  const q = url.searchParams;
  const periodToken = q.get('period');
  const filters = parseFilters(q.get('filters'));
  const compare = q.get('compare') === '1' || q.get('compare') === 'true';
  const cachedSite = (
    resName: string,
    compute: (period: ReturnType<typeof parsePeriod>) => Promise<unknown>,
    useEdgeCache = true,
  ): Promise<Response> => {
    const ttl = ttlForAnalytics(resName, periodToken);
    return cachedJsonResponse({
      db: env.DB,
      scopeKey: `site:${siteId}`,
      siteId,
      endpoint: `v1:${resName}${subId ? `/${subId}/${subResource ?? ''}` : ''}`,
      queryKey: canonicalQueryString(q),
      ...ttl,
      useEdgeCache,
      cacheOrigin: url.origin,
      ctx,
      compute: async () => {
        const period = parsePeriod(periodToken, await siteTimezone(env.DB, siteId));
        return compute(period);
      },
    });
  };

  if (resource === 'realtime') return cachedSite('realtime', () => realtime(env.DB, siteId, Date.now()));
  if (resource === 'overview') return cachedSite('overview', (period) => overview(env.DB, siteId, period, filters, compare));
  if (resource === 'briefing') {
    return cachedSite('briefing', async (period) => {
      const meta = await env.DB.prepare('SELECT site_id, name, allowed_domains FROM sites WHERE site_id = ?')
        .bind(siteId).first<{ site_id: string; name: string; allowed_domains: string | null }>();
      if (!meta) throw new ApiError(404, 'not found');
      return siteBriefing(env.DB, meta, period);
    });
  }
  if (resource === 'timeseries') {
    return cachedSite('timeseries', (period) => timeseries(env.DB, siteId, q.get('metric') ?? 'pv', period, q.get('interval') ?? 'day', filters, compare));
  }
  if (resource === 'paths') {
    return cachedSite('paths', (period) => userPaths(env.DB, siteId, period, {
      direction: q.get('direction'),
      mode: q.get('mode'),
      anchor: q.get('anchor'),
      depth: q.has('depth') ? parseInt(q.get('depth')!, 10) : undefined,
      top: q.has('top') ? parseInt(q.get('top')!, 10) : undefined,
    }, filters));
  }
  if (resource === 'paths_dropoff') {
    return cachedSite('paths_dropoff', (period) => pathNodeVisitors(env.DB, siteId, period, {
      direction: q.get('direction'),
      mode: q.get('mode'),
      anchor: q.get('anchor'),
      depth: q.has('depth') ? parseInt(q.get('depth')!, 10) : undefined,
      node: q.get('node') ?? '',
      col: parseInt(q.get('col') ?? '0', 10),
      limit: parseInt(q.get('limit') ?? '50', 10),
    }, filters));
  }
  if (resource === 'friction') return cachedSite('friction', (period) => frictionDiagnostics(env.DB, siteId, period, filters));
  if (resource === 'retention') {
    return cachedSite('retention', (period) => retentionCohorts(env.DB, siteId, period, {
      granularity: q.get('granularity'),
      channel: q.get('channel'),
      entry_page: q.get('entry_page'),
    }));
  }
  if (resource === 'engagement') {
    return cachedSite('engagement', (period) => scrollAndClicks(env.DB, siteId, period, {
      path: q.get('path'),
      limit: parseInt(q.get('limit') ?? '25', 10),
    }, filters));
  }
  if (resource === 'sessions' && !subId) {
    return cachedSite('sessions', (period) => sessionsFeed(env.DB, siteId, period, {
      preset: q.get('preset'),
      intent: q.get('intent'),
      path: q.get('path'),
      limit: parseInt(q.get('limit') ?? '40', 10),
    }, filters));
  }
  if (resource === 'sessions' && subId && subResource === 'timeline') {
    return cachedSite('session_timeline', (period) => sessionTimeline(env.DB, siteId, decodeURIComponent(subId), period));
  }
  if (resource === 'revenue') return cachedSite('revenue', (period) => revenueAnalytics(env.DB, siteId, period));
  if (resource === 'breakdown') {
    return cachedSite('breakdown', (period) => breakdown(env.DB, siteId, q.get('dim') ?? 'page', period, parseInt(q.get('limit') ?? '20', 10), q.get('key'), filters));
  }
  if (resource === 'quality') return cachedSite('quality', (period) => quality(env.DB, siteId, period, filters));
  if (resource === 'vitals') return cachedSite('vitals', (period) => vitals(env.DB, siteId, period, filters));
  if (resource === 'ctit') return cachedSite('ctit', (period) => conversionTiming(env.DB, siteId, period));
  if (resource === 'adguard') return cachedSite('adguard', (period) => adguardImpact(env.DB, siteId, period));
  if (resource === 'edge') return cachedSite('edge', (period) => edge(env.DB, siteId, period));
  if (resource === 'alerts') return cachedSite('alerts', (period) => alerts(env.DB, siteId, period, filters));
  if (resource === 'anomalies') return cachedSite('anomalies', () => anomalies(env.DB, siteId));
  if (resource === 'funnels') {
    const rows = await withDbRetry(() => env.DB.prepare(
      'SELECT funnel_id, name, steps, created_at, updated_at FROM funnels WHERE site_id = ? ORDER BY created_at',
    ).bind(siteId).all<{ funnel_id: string; name: string; steps: string; created_at: number; updated_at: number }>());
    return json({ funnels: rows.results.map((r) => ({ ...r, steps: parseFunnelSteps(r.steps) })) });
  }
  if (resource === 'funnel' || resource === 'funnel_dropoff') {
    return cachedSite(resource, async (period) => {
      let fsteps = parseFunnelSteps(q.get('steps'));
      const fid = q.get('funnel_id');
      if (fid) {
        const row = await env.DB.prepare('SELECT steps FROM funnels WHERE site_id = ? AND funnel_id = ?')
          .bind(siteId, fid).first<{ steps: string }>();
        if (!row) throw new ApiError(404, 'no such funnel');
        fsteps = parseFunnelSteps(row.steps);
      }
      const fopts: FunnelOptions = {
        breakdown: q.get('breakdown'),
        order: q.get('order'),
        window: q.get('window'),
        traffic: q.get('traffic'),
        visitors: q.get('visitors'),
      };
      if (resource === 'funnel_dropoff') {
        return funnelDropoff(env.DB, siteId, period, fsteps, parseInt(q.get('step') ?? '0', 10), filters,
          parseInt(q.get('limit') ?? '50', 10), fopts);
      }
      return funnel(env.DB, siteId, period, fsteps, filters, fopts);
    });
  }
  if (resource === 'growth') {
    return cachedSite('growth', (period) => growth(env.DB, siteId, period, {
      range: q.get('range'), metric: q.get('metric'), mode: q.get('mode'), scale: q.get('scale'),
    }));
  }
  if (resource === 'tracking_health') {
    return cachedSite('tracking_health', (period) => trackingHealth(env.DB, siteId, period));
  }
  if (resource === 'experiments') {
    return cachedSite('experiments', (period) => experiments(env.DB, siteId, period, {
      experiment: q.get('experiment'),
      goal: q.get('goal'),
      window_days: q.has('window_days') ? parseInt(q.get('window_days')!, 10) : undefined,
      split: q.get('split'),
      traffic: q.get('traffic'),
      where: q.get('where'),
    }));
  }
  if (resource === 'traffic') {
    return cachedSite('traffic', (period) => traffic(env.DB, siteId, period, {
      verdict: q.get('verdict'),
      minScore: q.has('min_score') ? parseInt(q.get('min_score')!, 10) : undefined,
      limit: parseInt(q.get('limit') ?? '50', 10),
    }, filters));
  }
  if (resource === 'visitors' && !subId) {
    return cachedSite('visitors', (period) => visitorsList(env.DB, siteId, period, {
      path: q.get('path'),
      verdict: q.get('verdict'),
      limit: parseInt(q.get('limit') ?? '50', 10),
    }));
  }
  if (resource === 'visitors' && subId && subResource === 'profile') {
    return cachedSite('visitor_profile', (period) => visitorProfile(env.DB, siteId, subId, period));
  }

  return json({ error: 'not found' }, 404);
}

/** Require the server-side API token (external ranking / AI systems, §10, §14). */
async function authorizeToken(request: Request, env: Env): Promise<void> {
  const token = bearerFrom(request);
  if (token && env.API_TOKEN) {
    const [a, b] = await Promise.all([hmacSign(env.HMAC_KEY, token), hmacSign(env.HMAC_KEY, env.API_TOKEN)]);
    if (a === b) return;
  }
  throw new ApiError(401, 'auth required');
}

function parseFilters(raw: string | null): Filter[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((f) => f && typeof f.dim === 'string' && typeof f.value === 'string' && FILTERABLE.has(f.dim))
      .slice(0, 8)
      .map((f) => {
        const values = Array.isArray(f.values)
          ? f.values.filter((v: unknown) => typeof v === 'string').slice(0, 20) as string[] : [];
        const op: 'include' | 'exclude' = f.op === 'exclude' ? 'exclude' : 'include';
        return values.length ? { dim: f.dim, value: f.value, values, op } : { dim: f.dim, value: f.value, op };
      });
  } catch { return []; }
}

function parseFunnelSteps(raw: string | null): FunnelStep[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((s) => s && (s.type === 'page' || s.type === 'event') && typeof s.value === 'string')
      .slice(0, 8)
      .map((s) => ({ type: s.type, value: s.value }));
  } catch { return []; }
}

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
  });
}
