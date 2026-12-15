/**
 * pvuv.ai console worker — pvuv.ai apex (PROJECT_PLAN.md §11, §18.6).
 *
 * Same-origin JSON API for the plain-HTML frontend in public/ (§19: no
 * framework, no <meta name="keywords">), static pages via ASSETS:
 *
 *   POST /api/login            {email, password}
 *   POST /api/logout
 *   GET  /api/me
 *   GET  /api/sites
 *   POST /api/sites            {name, domains[], adguard_mode?, adclient?}
 *   GET  /api/sites/:id/(overview|timeseries|breakdown|quality|traffic)
 *   GET  /api/sites/:id/visitors/:vid/profile
 *
 * Auth: OAuth-only (Google / GitHub). Single-tenant — every email in
 * ADMIN_EMAILS (a plain var, comma-separated) shares one 'admin' owner and
 * one site list; non-admin emails are refused. Sessions are HMAC-signed
 * cookies, re-issued (sliding expiry) on any authenticated API hit. Queries
 * reuse the api worker's query layer against the same D1.
 */

import { parsePeriod, siteTimezone, overview, sitesSummary, realtime, timeseries, breakdown, quality, alerts, anomalies, funnel, funnelDropoff, growth, trackingHealth, experiments, traffic, visitorsList, visitorProfile, ranking, adguardImpact, edge, vitals, conversionTiming, ApiError, FILTERABLE, type Filter, type FunnelStep, type FunnelOptions } from '../../api/src/queries';
import {
  userPaths, pathNodeVisitors, frictionDiagnostics, retentionCohorts,
  scrollAndClicks, sessionsFeed, sessionTimeline, revenueAnalytics,
  listAnnotations, createAnnotation, updateAnnotation, deleteAnnotation,
} from '../../api/src/deep-queries';
import { sitesStreetSummary, siteBriefing } from '../../api/src/street-queries';
import { parseBotDirectory } from '../../../shared/botdir';
import { createToken, bearerFrom, looksLikeApiToken } from '../../../shared/tokens';
import { looksLikeAgentKey } from '../../../shared/agent-keys';
import { verifySession, SESSION_COOKIE, authenticateRequest, authorizeSiteCaller, recordAgentAudit, isTransientDbError } from '../../api/src/auth';
import {
  cachedJsonResponse, canonicalQueryString, ttlForAnalytics,
  invalidateSiteCache, invalidateAllCache, withDbRetry,
} from '../../api/src/response-cache';
import { handleMcpHttp } from '../../api/src/mcp-http';
import { handleAgentRoutes } from '../../api/src/agent-routes';
import { handleProRoutes } from '../../api/src/pro-routes';
import { buildLifecycleWhereClause, normalizeSiteLifecycle } from '../../api/src/site-lifecycle';
import {
  normalizePublicConfig, maskPublicOverview, maskPublicBreakdown, maskPublicTimeseries,
  type PublicShareConfig,
} from '../../../shared/pro-config';
import { generateSiteId, generateWebhookSecret, hmacSign, serializeCookie } from '../../../shared/ids';
import { runDiagnostics, probeEvent } from './diagnostics';
import {
  isProvider, configuredProviders, oauthStart, oauthCallback,
  clearStateCookie, OAuthError,
} from './oauth';
import { isValidTimezone } from '../../../shared/tz';
import { zoneForDomains } from '../../../shared/cfedge';
import { readCfToken, verifyCfToken, CF_TOKEN_KEY, CF_STATUS_KEY } from '../../cron/src/edge';
import { runRetentionPurge, storageReport } from '../../cron/src/retention';
import { backfillRollups } from '../../cron/src/rollup';
import { CONFIG } from '../../../shared/config.gen';
import { LlmError } from './llm';
import { generateReport, type ReportLang } from './report';

/** KV key the ingest worker reads the compiled directory from (§6.6). */
const BOTDIR_KV_KEY = 'botdir:v1';

export interface Env {
  DB: D1Database;
  SITE_CONFIG: KVNamespace;
  ASSETS: Fetcher;
  /** Secrets via `wrangler secret put` — never in any file. */
  HMAC_KEY: string;
  API_TOKEN?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Optional fallback LLM key for AI reports (§13). The deployer normally sets
   *  the key in console settings instead (stored in D1, edited via the UI). */
  AI_API_KEY?: string;
  /** Plain vars (workers/console/wrangler.toml [vars]) */
  ADMIN_EMAILS: string;
  /** hostname of the ingest worker, for the embed snippet (see wrangler.toml) */
  INGEST_HOST?: string;
  GOOGLE_CLIENT_ID?: string;
  GITHUB_CLIENT_ID?: string;
  /** locale served at `/`; requests to /<DEFAULT_LANG> 301 there (default 'en') */
  DEFAULT_LANG?: string;
  /** Optional R2 bucket for automated daily NDJSON backups */
  BACKUP_BUCKET?: R2Bucket;
}

const SESSION_TTL_MS = 7 * 86400e3;
const ADMIN_USER_ID = 'admin';
// The loader is embedded at a fixed, unversioned URL (/f.js), so an in-place
// upgrade (e.g. a scoring/ad-guard fix) must still reach already-embedded sites.
// Serve it revalidating, never immutable: fresh for up to SDK_MAX_AGE, then
// stale-while-revalidate lets an edge serve the cached copy instantly while
// fetching the new build in the background — so a fix propagates within a
// bounded window without a per-request round trip.
const SDK_MAX_AGE = 3600; // 1h browser/edge freshness
const SDK_SWR = 86400;    // then background-refresh for up to a day

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Block external probing of our private Zone edge-cache namespace
    if (url.pathname.startsWith('/__pvuv_cache/')) {
      return json({ error: 'not found' }, 404);
    }
    // Transparent S2S proxy: allow posting /v1/s2s/event(s) directly to console origin
    if (url.pathname === '/v1/s2s/event' || url.pathname === '/v1/s2s/events') {
      const ingestHost = env.INGEST_HOST || url.hostname.replace(/^(www|console|analytics)\./, 'in.');
      if (ingestHost && ingestHost !== url.hostname) {
        const upstream = new URL(request.url);
        upstream.hostname = ingestHost;
        return fetch(new Request(upstream.toString(), request));
      }
      return json({ error: 'INGEST_HOST not configured for S2S forwarding' }, 502);
    }
    // Remote Streamable-HTTP MCP server mounted directly at /mcp
    if (url.pathname === '/mcp' || url.pathname === '/mcp/') {
      const rawTok = bearerFrom(request);
      if (rawTok && !looksLikeAgentKey(rawTok) && !env.API_TOKEN) {
        // Handle locally if it's a valid legacy api_tokens token; otherwise transparently
        // forward to sibling api.<domain>/mcp so deployment-wide master API_TOKEN works too.
        const resp = await handleMcpHttp(request.clone(), env, Date.now(), ctx);
        if (resp.status === 401) {
          const apiHost = url.hostname.replace(/^(www|console|analytics)\./, 'api.');
          if (apiHost !== url.hostname) {
            const upstream = new URL(request.url);
            upstream.hostname = apiHost;
            return fetch(new Request(upstream.toString(), request));
          }
        }
        return resp;
      }
      return handleMcpHttp(request, env, Date.now(), ctx);
    }
    if (url.pathname.startsWith('/api/')) {
      let resp: Response;
      try {
        resp = await api(request, env, url, ctx);
        // Automatically invalidate read caches after any successful mutating API call
        if (
          (request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH' || request.method === 'DELETE')
          && resp.status >= 200 && resp.status < 300
          && url.pathname !== '/api/logout'
          && !url.pathname.endsWith('/sql')
          && !url.pathname.startsWith('/api/diagnostics/')
        ) {
          const sm = url.pathname.match(/^\/api\/sites\/([A-Za-z0-9_-]{3,24})(?:\/|$)/);
          if (sm && sm[1] !== 'summary' && sm[1] !== 'street' && sm[1] !== 'street-summary' && sm[1] !== 'trash') {
            invalidateSiteCache(env.DB, sm[1], ctx);
          } else {
            invalidateAllCache(env.DB, ctx);
          }
        }
      } catch (err) {
        if (err instanceof ApiError) {
          const extra: Record<string, string> | undefined = err.status === 503 ? { 'retry-after': '2' } : undefined;
          return json({ error: err.message, ...(err.status === 503 ? { retryable: true } : {}) }, err.status, extra);
        }
        if (isTransientDbError(err)) {
          console.error('console api d1 overload', err);
          return json({ error: 'database temporarily overloaded, retry shortly', retryable: true }, 503, { 'retry-after': '2' });
        }
        console.error('console api error', err);
        return json({ error: 'internal error' }, 500);
      }
      // sliding session: any authenticated API hit (which every open console
      // page makes) re-issues the cookie with a fresh 7-day expiry, so the
      // session stays alive as long as the dashboard is in use. Skip when the
      // response already sets a cookie (login / logout / oauth callback).
      if (!resp.headers.has('set-cookie')) {
        const user = await verifySession(env.HMAC_KEY, request.headers.get('cookie'));
        if (user) resp.headers.append('set-cookie', await sessionCookie(env, user));
      }
      return resp;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      // no lang → always returns a page (custom home or the default template)
      return (await homepage(request, env)) ?? env.ASSETS.fetch(request);
    }
    // localized landing pages: /<lang> → public/home.<lang>.html (with the same
    // attribution footer). Only a locale-shaped single segment (e.g. /zh,
    // /ja, /zh-cn) is treated as a candidate; if no such file exists we fall
    // through to normal asset serving. Language files are gitignored like home.html.
    const langMatch = url.pathname.match(/^\/([a-z]{2}(?:-[a-z]{2})?)\/?$/);
    if (langMatch && request.method === 'GET') {
      const lang = langMatch[1];
      // the default language lives at `/`, so /<default>[/ ] is canonicalized to
      // `/` with a 301 (avoids `/` and `/en` serving identical duplicate content).
      // DEFAULT_LANG (default 'en') lets a non-English-default deployer pick theirs.
      if (lang === (env.DEFAULT_LANG ?? 'en')) {
        return Response.redirect(new URL('/' + url.search, url).toString(), 301);
      }
      const localized = await homepage(request, env, lang);
      if (localized) return localized;
    }
    // loader script: serve from assets but pin a bounded, revalidating cache
    // policy we control (Workers Static Assets defaults aren't guaranteed), so
    // an in-place f.js upgrade propagates predictably to embedded sites.
    if (url.pathname === '/f.js' && (request.method === 'GET' || request.method === 'HEAD')) {
      const asset = await env.ASSETS.fetch(request);
      if (!asset.ok) return asset;
      const h = new Headers(asset.headers);
      h.set('cache-control', `public, max-age=${SDK_MAX_AGE}, stale-while-revalidate=${SDK_SWR}`);
      h.set('content-type', 'application/javascript; charset=utf-8');
      return new Response(asset.body, { status: asset.status, headers: h });
    }
    // 3D clay isometric storefront assets: guarantee image/webp + immutable edge cache
    if (url.pathname.startsWith('/assets/tycoon/') && url.pathname.endsWith('.webp') && (request.method === 'GET' || request.method === 'HEAD')) {
      const asset = await env.ASSETS.fetch(request);
      if (!asset.ok) return asset;
      const h = new Headers(asset.headers);
      h.set('content-type', 'image/webp');
      h.set('cache-control', 'public, max-age=31536000, immutable');
      return new Response(asset.body, { status: asset.status, headers: h });
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;

// ---------------------------------------------------------------------------
// homepage: custom full page (public/home.html, gitignored) wins; otherwise
// the shipped default page rendered with the instance settings. Deployers
// customize via console settings (name/description) or home.html — never by
// editing tracked files. The shipped default page carries an optional courtesy
// "Powered by pvuv.ai" link (MIT — not required); a custom home.html is served
// verbatim, with nothing injected, so deployers keep full control of their page.
// ---------------------------------------------------------------------------

const DEFAULT_HOME = {
  site_name: 'Web analytics',
  site_description: 'This site runs a self-hosted analytics instance.',
  primary_domain: '',
  logo_light: '', // light-colored logo → shown on DARK backgrounds (console/dark theme)
  logo_dark: '',  // dark-colored logo → shown on LIGHT backgrounds
  favicon: '',    // favicon url or path
};

async function homepage(request: Request, env: Env, lang?: string): Promise<Response | null> {
  const origin = new URL(request.url).origin;

  // full override: workers/console/public/home.html (default) or, for a
  // localized request, public/home.<lang>.html — both uploaded on deploy if
  // present locally, and both gitignored so they never enter the public repo.
  // Served verbatim (MIT: no attribution is forced onto a deployer's own page).
  const asset = lang ? `/home.${lang}` : '/home';
  const custom = await env.ASSETS.fetch(new Request(`${origin}${asset}`));
  if (custom.ok) {
    return new Response(custom.body, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  // a localized page was requested but no home.<lang>.html exists → let the
  // caller fall through to normal asset serving (404), rather than the default page.
  if (lang) return null;

  const s = await instanceSettings(env.DB);
  const def = await env.ASSETS.fetch(new Request(`${origin}/`));
  const html = (await def.text())
    .replaceAll('{{name}}', escapeHtml(s.site_name))
    .replaceAll('{{description}}', escapeHtml(s.site_description));
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

async function instanceSettings(db: D1Database): Promise<typeof DEFAULT_HOME> {
  const out = { ...DEFAULT_HOME };
  const keys = Object.keys(DEFAULT_HOME) as (keyof typeof DEFAULT_HOME)[];
  try {
    const rows = await db
      .prepare(`SELECT key, value FROM instance_settings WHERE key IN (${keys.map(() => '?').join(',')})`)
      .bind(...keys).all<{ key: string; value: string }>();
    for (const r of rows.results) {
      if (r.value && (keys as string[]).includes(r.key)) out[r.key as keyof typeof DEFAULT_HOME] = r.value;
    }
  } catch {
    /* table missing (migration not applied yet) → defaults */
  }
  return out;
}

/** AI-report settings from instance_settings (§13). The api_key is included for
 *  server-side use only — callers must never echo it back to the browser. */
const AI_KEYS = ['ai_provider', 'ai_base_url', 'ai_model', 'ai_api_key', 'ai_lang'] as const;
async function aiSettings(db: D1Database): Promise<{ provider: string; base_url: string; model: string; api_key: string; lang: string }> {
  const out = { provider: '', base_url: '', model: '', api_key: '', lang: 'en' };
  try {
    const rows = await db
      .prepare(`SELECT key, value FROM instance_settings WHERE key IN (${AI_KEYS.map(() => '?').join(',')})`)
      .bind(...AI_KEYS).all<{ key: string; value: string }>();
    for (const r of rows.results) {
      const v = r.value || '';
      if (r.key === 'ai_provider') out.provider = v;
      else if (r.key === 'ai_base_url') out.base_url = v;
      else if (r.key === 'ai_model') out.model = v;
      else if (r.key === 'ai_api_key') out.api_key = v;
      else if (r.key === 'ai_lang') out.lang = v || 'en';
    }
  } catch {
    /* table missing (migration not applied yet) → defaults */
  }
  return out;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string
  ));
}

async function api(request: Request, env: Env, url: URL, ctx?: ExecutionContext): Promise<Response> {
  const path = url.pathname;

  // public: homepage text (also used by sites.html to prefill the form)
  if (request.method === 'GET' && path === '/api/home') {
    return cachedJsonResponse({
      db: env.DB,
      scopeKey: 'public:home',
      endpoint: 'console:home',
      queryKey: '',
      freshMs: 60_000,
      staleMs: 10 * 60_000,
      cacheControl: 'public, max-age=60',
      cacheOrigin: url.origin,
      ctx,
      compute: async () => {
        const s = await instanceSettings(env.DB);
        return {
          name: s.site_name, description: s.site_description, primary_domain: s.primary_domain,
          logo_light: s.logo_light, logo_dark: s.logo_dark, favicon: s.favicon,
        };
      },
    });
  }

  if (request.method === 'POST' && path === '/api/logout') {
    return json({ ok: true }, 200, serializeCookie(SESSION_COOKIE, '', { maxAgeSeconds: 0, httpOnly: true }));
  }

  // which login providers this deployment offers (login.html renders buttons)
  if (request.method === 'GET' && path === '/api/auth/providers') {
    return json({ providers: configuredProviders(env) });
  }

  // OAuth: /api/auth/:provider/start → redirect; /callback → set session
  const authMatch = path.match(/^\/api\/auth\/([a-z]+)\/(start|callback)$/);
  if (authMatch && request.method === 'GET') {
    const [, provider, action] = authMatch;
    if (!isProvider(provider)) return json({ error: 'unknown provider' }, 404);
    if (action === 'start') return oauthStart(env, provider, url.origin, Date.now());
    return oauthCallbackHandler(request, env, url, provider);
  }

  // Read-only PUBLIC dashboard endpoints (no session): the owner enables
  // sharing per site, which mints sites.public_token; the share link carries
  // it. Aggregates only — no visitor-level resources are reachable here, and
  // granular privacy toggles (public_config) are enforced server-side.
  const pub = path.match(/^\/api\/public\/([A-Za-z0-9]{4,16})\/([A-Za-z0-9_-]{12,64})\/([a-z_]+)$/);
  if (pub && request.method === 'GET') {
    const [, siteId, tok, resource] = pub;
    const site = await env.DB.prepare('SELECT name, allowed_domains, timezone, status, public_token, public_config FROM sites WHERE site_id = ?')
      .bind(siteId).first<{ name: string; allowed_domains: string | null; timezone: string; status: string; public_token: string | null; public_config: string | null }>();
    // timing-safe-ish token compare, same trick as the api worker
    const match = site?.public_token
      ? (await hmacSign(env.HMAC_KEY, tok)) === (await hmacSign(env.HMAC_KEY, site.public_token)) : false;
    if (!site || site.status !== 'active' || !match) throw new ApiError(404, 'not found');
    const cfg = normalizePublicConfig(site.public_config);
    const periodToken = url.searchParams.get('period');
    const period = parsePeriod(periodToken, site.timezone || 'UTC');
    const q = url.searchParams;
    const pubScope = `public:${siteId}:${JSON.stringify(cfg)}`;
    const cachedPub = (resName: string, compute: () => Promise<unknown>): Promise<Response> => {
      const ttl = ttlForAnalytics(resName, periodToken);
      return cachedJsonResponse({
        db: env.DB,
        scopeKey: pubScope,
        siteId,
        endpoint: `public:${resName}`,
        queryKey: `${canonicalQueryString(q)}|p=${period.start}..${period.end}`,
        ...ttl,
        cacheControl: 'public, max-age=60',
        cacheOrigin: url.origin,
        ctx,
        compute,
      });
    };
    if (resource === 'meta') {
      return cachedPub('meta', async () => {
        let grade: { letter: string; score: number } | null = null;
        if (cfg.show_grade) {
          try {
            const br = await siteBriefing(env.DB, { site_id: siteId, name: site.name, allowed_domains: site.allowed_domains }, period);
            grade = { letter: br.business_grade, score: br.grade_score };
          } catch { grade = null; }
        }
        return { name: site.name, timezone: site.timezone, config: cfg, grade };
      });
    } else if (resource === 'realtime') {
      return cachedPub('realtime', async () => {
        const rt = await realtime(env.DB, siteId, Date.now());
        return { online_5m: rt.online_5m ?? rt.online ?? 0, online: rt.online ?? 0 };
      });
    } else if (resource === 'overview') {
      return cachedPub('overview', async () => {
        const ov = await overview(env.DB, siteId, period, [], true);
        return maskPublicOverview(ov as unknown as Record<string, unknown>, cfg);
      });
    } else if (resource === 'timeseries') {
      return cachedPub('timeseries', async () => {
        const ts = await timeseries(env.DB, siteId, q.get('metric') ?? 'uv', period, q.get('interval') ?? 'day');
        return maskPublicTimeseries(ts as unknown as { points?: Array<Record<string, unknown>> }, cfg);
      });
    } else if (resource === 'quality') {
      if (cfg.hide_bots) {
        const r = json({ hidden: true });
        r.headers.set('cache-control', 'public, max-age=60');
        return r;
      }
      return cachedPub('quality', () => quality(env.DB, siteId, period));
    } else if (resource === 'vitals') {
      if (!cfg.show_vitals) {
        const r = json({ hidden: true, samples: 0 });
        r.headers.set('cache-control', 'public, max-age=60');
        return r;
      }
      return cachedPub('vitals', () => vitals(env.DB, siteId, period));
    } else if (resource === 'growth') {
      if (!cfg.show_growth) {
        const r = json({ hidden: true, series: [] });
        r.headers.set('cache-control', 'public, max-age=60');
        return r;
      }
      return cachedPub('growth', () => growth(env.DB, siteId, period, { range: q.get('range') ?? '90d', metric: 'uv', mode: 'daily' }));
    } else if (resource === 'breakdown') {
      const dim = q.get('dim') ?? 'page';
      // aggregate dimensions only — nothing session/visitor-granular
      if (!['page', 'source', 'channel', 'country', 'device'].includes(dim)) throw new ApiError(400, 'dim not public');
      return cachedPub('breakdown', async () => {
        const bd = await breakdown(env.DB, siteId, dim, period, parseInt(q.get('limit') ?? '20', 10));
        return maskPublicBreakdown(bd as unknown as { rows?: Array<Record<string, unknown>> }, cfg);
      });
    }
    throw new ApiError(404, 'not found');
  }

  // Phase 5 Agent Collaboration routes (accepts console session OR scoped pvuv_ak_... keys!)
  const agentResp = await handleAgentRoutes(request, env, '/api', url);
  if (agentResp) return agentResp;

  // Phase 6 Pro Analytics routes (GSC, Saved Segments, S2S Keys, Auto-Events, Forms, Proxy Check, Export, Backups)
  const proResp = await handleProRoutes(request, env, '/api', url);
  if (proResp) return proResp;

  // Timeline annotations API: accepts console session cookie, scoped agent key
  // (`pvuv_ak_...`), or legacy personal API token (`pvuv_...`).
  const annApiMatch = path.match(/^\/api\/sites\/([A-Za-z0-9]{4,16})\/annotations(?:\/(\d+))?$/);
  if (annApiMatch) {
    const [, siteId, annId] = annApiMatch;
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

  // everything below requires a session
  const user = await verifySession(env.HMAC_KEY, request.headers.get('cookie'));
  if (!user) throw new ApiError(401, 'auth required');

  if (request.method === 'GET' && path === '/api/me') {
    return json({
      user,
      timezone: await userTimezone(env, user),
      // the console can't reliably derive this from its own hostname, so it is
      // deployment config (wrangler.toml [vars] INGEST_HOST)
      ingest_host: env.INGEST_HOST || '',
    });
  }

  // Personal API tokens (§10) — the credential for MCP clients, the CLI and
  // third-party integrations. The plaintext is returned exactly once, at
  // creation; afterwards only the prefix is ever shown, because only an HMAC of
  // it is stored and the original cannot be recovered.
  if (path === '/api/tokens') {
    if (request.method === 'GET') {
      const rows = await env.DB.prepare(`
        SELECT token_id, name, prefix, site_id, created_at, last_used_at, revoked_at
        FROM api_tokens WHERE owner_id = ? ORDER BY created_at DESC LIMIT 100
      `).bind(user).all();
      return json({ tokens: rows.results });
    }
    if (request.method === 'POST') {
      let body: Record<string, unknown> = {};
      try { body = await request.json(); } catch { /* name/scope are optional */ }
      const name = String(body.name ?? '').trim().slice(0, 60) || 'API token';
      // a site-scoped token must name a site this owner actually holds, so a
      // scope can never be widened by guessing an id
      let siteId: string | null = null;
      if (body.site_id) {
        siteId = String(body.site_id);
        const own = await env.DB.prepare('SELECT 1 AS ok FROM sites WHERE site_id = ? AND owner_id = ?')
          .bind(siteId, user).first<{ ok: number }>();
        if (!own) return json({ error: 'not your site' }, 403);
      }
      const { plaintext, row } = await createToken(env.HMAC_KEY, user, name, siteId);
      await env.DB.prepare(`
        INSERT INTO api_tokens (token_id, owner_id, name, token_hash, prefix, site_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).bind(row.token_id, row.owner_id, row.name, row.token_hash, row.prefix, row.site_id, row.created_at).run();
      return json({ token: plaintext, token_id: row.token_id, name: row.name, prefix: row.prefix, site_id: row.site_id, created_at: row.created_at });
    }
    if (request.method === 'DELETE') {
      const id = url.searchParams.get('id');
      if (!id) return json({ error: 'id required' }, 400);
      // revoke rather than delete: the row stays as an audit trail, and the
      // UNIQUE hash index keeps the credential permanently unusable
      const r = await env.DB.prepare('UPDATE api_tokens SET revoked_at = ? WHERE token_id = ? AND owner_id = ? AND revoked_at IS NULL')
        .bind(Date.now(), id, user).run();
      return json({ ok: true, revoked: r.meta.changes ?? 0 });
    }
  }

  // cross-site clean-traffic ranking (§14), scoped to this owner's sites.
  if (request.method === 'GET' && path === '/api/ranking') {
    const periodParam = url.searchParams.get('period');
    const period = parsePeriod(periodParam, 'UTC');
    const ttl = ttlForAnalytics('ranking', periodParam);
    return cachedJsonResponse({
      db: env.DB,
      scopeKey: `owner:${user}|sites:*`,
      isMultiSite: true,
      endpoint: 'console:ranking',
      queryKey: `${canonicalQueryString(url.searchParams)}|p=${period.start}..${period.end}`,
      ...ttl,
      cacheOrigin: url.origin,
      ctx,
      compute: () => ranking(env.DB, period, 200, user, periodParam),
    });
  }

  // user default timezone for new sites (users.timezone)
  if (request.method === 'POST' && path === '/api/settings/timezone') {
    let tzBody: { timezone?: string };
    try { tzBody = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    const tz = (tzBody.timezone ?? '').trim();
    if (!isValidTimezone(tz)) return json({ error: 'invalid timezone' }, 400);
    // upsert so it works even if the users row isn't present yet
    await env.DB.prepare(`
      INSERT INTO users (user_id, timezone, created_at) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET timezone = excluded.timezone
    `).bind(user, tz, Date.now()).run();
    return json({ ok: true, timezone: tz });
  }

  // instance settings: branding (name/description/domain/logos/favicon). Only
  // keys present in the body are updated, so partial saves don't wipe the rest.
  if (request.method === 'POST' && path === '/api/settings') {
    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'bad json' }, 400);
    }
    const fields: Array<[string, string, number]> = [
      ['name', 'site_name', 100], ['description', 'site_description', 500],
      ['primary_domain', 'primary_domain', 120],
      ['logo_light', 'logo_light', 500], ['logo_dark', 'logo_dark', 500],
      ['favicon', 'favicon', 500],
    ];
    const entries: [string, string][] = [];
    for (const [bodyKey, storeKey, cap] of fields) {
      if (body[bodyKey] !== undefined) entries.push([storeKey, String(body[bodyKey]).trim().slice(0, cap)]);
    }
    if (entries.length === 0) return json({ ok: true });
    const now = Date.now();
    await env.DB.batch(entries.map(([k, v]) => env.DB.prepare(`
      INSERT INTO instance_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).bind(k, v, now)));
    return json({ ok: true });
  }

  // AI analysis reports (§13): provider/base-url/model/language + API key. The
  // key is stored in D1 (the deployer's own database) and NEVER returned to the
  // browser — GET reports only whether one is set (key_set). No secret is
  // written into a repo file (§21).
  if (path === '/api/settings/ai') {
    if (request.method === 'GET') {
      const ai = await aiSettings(env.DB);
      return json({
        provider: ai.provider, base_url: ai.base_url, model: ai.model,
        lang: ai.lang, key_set: !!(ai.api_key || env.AI_API_KEY),
      });
    }
    if (request.method === 'POST') {
      let body: Record<string, unknown>;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const entries: [string, string][] = [];
      if (body.provider !== undefined) {
        const p = String(body.provider);
        if (p !== 'openai' && p !== 'anthropic') return json({ error: 'provider must be openai or anthropic' }, 400);
        entries.push(['ai_provider', p]);
      }
      if (body.base_url !== undefined) entries.push(['ai_base_url', String(body.base_url).trim().slice(0, 300)]);
      if (body.model !== undefined) entries.push(['ai_model', String(body.model).trim().slice(0, 120)]);
      if (body.lang !== undefined) entries.push(['ai_lang', String(body.lang) === 'zh' ? 'zh' : 'en']);
      // api_key: only overwrite when a non-empty value is sent — a blank field
      // means "keep the existing key", so re-saving the form doesn't wipe it.
      if (body.api_key !== undefined && String(body.api_key).trim() !== '') {
        entries.push(['ai_api_key', String(body.api_key).trim().slice(0, 300)]);
      }
      if (entries.length === 0) return json({ ok: true });
      const now = Date.now();
      await env.DB.batch(entries.map(([k, v]) => env.DB.prepare(`
        INSERT INTO instance_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).bind(k, v, now)));
      return json({ ok: true });
    }
  }

  // Crawler directory (§6.6): the deployer downloads a public bots-and-agents
  // catalogue and pastes it here. Parsed into a compact pattern list, stored in
  // D1 (source of truth, survives KV eviction) and mirrored to KV for the
  // ingest hot path. GET returns only summary stats, never the whole blob.
  //
  // CLASSIFICATION ONLY — an imported directory labels crawler traffic by kind;
  // it never affects scoring, verdicts, or the ad-guard decision.
  if (path === '/api/settings/botdir') {
    if (request.method === 'GET') {
      const row = await env.DB.prepare('SELECT value, updated_at FROM instance_settings WHERE key = ?')
        .bind('bot_directory_meta').first<{ value: string; updated_at: number }>();
      if (!row) return json({ imported: false });
      try {
        return json({ imported: true, updated_at: row.updated_at, ...JSON.parse(row.value) });
      } catch { return json({ imported: false }); }
    }
    if (request.method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM instance_settings WHERE key = ?').bind('bot_directory'),
        env.DB.prepare('DELETE FROM instance_settings WHERE key = ?').bind('bot_directory_meta'),
      ]);
      await env.SITE_CONFIG.put(BOTDIR_KV_KEY, '[]');
      return json({ ok: true, imported: false });
    }
    if (request.method === 'POST') {
      let raw: unknown;
      try { raw = await request.json(); } catch { return json({ error: 'not valid JSON' }, 400); }
      const parsed = parseBotDirectory(raw);
      if (parsed.entries.length === 0) {
        // the file loaded but nothing was recognisable — say so plainly rather
        // than storing an empty directory and silently classifying nothing
        return json({ error: 'no bot entries recognised in that file', skipped: parsed.skipped }, 400);
      }
      const meta = {
        count: parsed.entries.length,
        skipped: parsed.skipped,
        categories: parsed.categories,
        sample: parsed.entries.slice(0, 8).map((e) => ({ name: e.name, category: e.category })),
      };
      const now = Date.now();
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO instance_settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
          .bind('bot_directory', JSON.stringify(parsed.entries), now),
        env.DB.prepare(`INSERT INTO instance_settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
          .bind('bot_directory_meta', JSON.stringify(meta), now),
      ]);
      await env.SITE_CONFIG.put(BOTDIR_KV_KEY, JSON.stringify(parsed.entries));
      return json({ ok: true, imported: true, updated_at: now, ...meta });
    }
  }

  // Storage & retention (§16): row counts per raw partition + the configured
  // windows, and a manual "purge now" that runs the same job the daily cron
  // does. Counts scan the partitions (one COUNT per month), so this is only
  // fetched when the settings panel opens.
  if (request.method === 'GET' && path === '/api/storage') {
    return json(await storageReport(env.DB));
  }
  if (request.method === 'POST' && path === '/api/storage/purge') {
    const summary = await runRetentionPurge({ DB: env.DB });
    return json({ ok: summary.errors.length === 0, ...summary });
  }
  if (request.method === 'POST' && path === '/api/rollups/backfill') {
    let body: { days?: string[]; site_id?: string; site_ids?: string[] } = {};
    try { body = await request.json(); } catch { /* empty body defaults to local today + yesterday */ }
    const siteIds = Array.isArray(body.site_ids)
      ? body.site_ids.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : (typeof body.site_id === 'string' && body.site_id ? [body.site_id] : undefined);
    const days = Array.isArray(body.days)
      ? body.days.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : undefined;
    const summary = await backfillRollups(env.DB, { days, siteIds });
    return json({ ok: summary.errors.length === 0, ...summary });
  }

  // Cloudflare edge requests (§6.7) — OPTIONAL, advanced. A read-only
  // Cloudflare API token lets the daily cron pull how many requests Cloudflare
  // actually served, which the JS beacon cannot see: anything that fetches HTML
  // without running JavaScript (AI crawlers, scrapers, feed readers) never
  // reaches /in at all. Leave it empty and everything else works unchanged.
  //
  // The token is stored in the deployer's own D1 and is NEVER returned to the
  // browser — GET reports only whether one is set, plus the last pull's outcome.
  if (path === '/api/settings/cfedge') {
    if (request.method === 'GET') {
      const [token, statusRow] = await Promise.all([
        readCfToken(env.DB),
        env.DB.prepare('SELECT value FROM instance_settings WHERE key = ?')
          .bind(CF_STATUS_KEY).first<{ value: string }>().catch(() => null),
      ]);
      let status: unknown = null;
      if (statusRow?.value) { try { status = JSON.parse(statusRow.value); } catch { /* keep null */ } }
      return json({ token_set: !!token, status });
    }
    if (request.method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM instance_settings WHERE key = ?').bind(CF_TOKEN_KEY),
        env.DB.prepare('DELETE FROM instance_settings WHERE key = ?').bind(CF_STATUS_KEY),
      ]);
      return json({ ok: true, token_set: false });
    }
    if (request.method === 'POST') {
      let body: Record<string, unknown>;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const token = String(body.token ?? '').trim();
      // a blank field means "re-check the saved token", so there must be one
      const effective = token || (await readCfToken(env.DB));
      if (!effective) return json({ error: 'paste a Cloudflare API token first' }, 400);
      // Verify BEFORE storing. A token that can't list zones will never produce
      // data, and finding that out days later via an empty panel is a bad trade
      // for one round trip now.
      let zones;
      try {
        ({ zones } = await verifyCfToken(effective));
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : 'token check failed' }, 400);
      }
      if (token) {
        await env.DB.prepare(`
          INSERT INTO instance_settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).bind(CF_TOKEN_KEY, token.slice(0, 200), Date.now()).run();
      }
      // which of this owner's sites the token can actually cover — the answer
      // the deployer needs, since a token scoped to the wrong zones looks
      // identical to a working one until the first pull comes back empty
      const rows = await env.DB.prepare(
        "SELECT site_id, name, allowed_domains FROM sites WHERE owner_id = ? AND status = 'active'",
      ).bind(user).all<{ site_id: string; name: string; allowed_domains: string }>();
      const matches = rows.results.map((r) => {
        let domains: string[] = [];
        try { domains = JSON.parse(r.allowed_domains); } catch { /* malformed → no match */ }
        const z = zoneForDomains(zones, Array.isArray(domains) ? domains : []);
        return { site_id: r.site_id, name: r.name, zone: z?.name ?? null };
      });
      return json({ ok: true, token_set: true, zones: zones.length, sites: matches });
    }
  }

  // --- self-check (health.html) ------------------------------------------
  if (request.method === 'GET' && path === '/api/diagnostics') {
    return json({ checks: await runDiagnostics(env) });
  }
  // ensure a dedicated self-test site whose allowed_domains = this console's
  // host, so a browser test event from health.html passes the ingest whitelist
  if (request.method === 'POST' && path === '/api/diagnostics/selftest-site') {
    // the browser reports its own hostname — the test event's Origin will be
    // this exact host, so the self-test site must be whitelisted for it
    // (deriving it from request.url is unreliable: wrangler dev reports the
    // route pattern host, not the address the browser actually used)
    let reqHost = '';
    try { reqHost = ((await request.json()) as { host?: string }).host ?? ''; } catch { /* body optional */ }
    const host = /^[a-z0-9.-]+$/i.test(reqHost) ? reqHost.toLowerCase() : new URL(request.url).hostname;
    const existing = await env.DB.prepare(
      "SELECT site_id FROM sites WHERE owner_id = ? AND name = '__pvuv_selftest'",
    ).bind(user).first<{ site_id: string }>();
    let siteId = existing?.site_id;
    if (siteId) {
      // refresh the whitelist in case the console host changed since last run
      await env.DB.prepare('UPDATE sites SET allowed_domains = ? WHERE site_id = ?')
        .bind(JSON.stringify([host]), siteId).run();
    } else {
      siteId = generateSiteId();
      await env.DB.prepare(`
        INSERT INTO sites (site_id, name, owner_id, allowed_domains, adguard_mode, created_at)
        VALUES (?, '__pvuv_selftest', ?, ?, 'balanced', ?)
      `).bind(siteId, user, JSON.stringify([host]), Date.now()).run();
    }
    // (re)write the KV cache so ingest sees it immediately
    await env.SITE_CONFIG.put(`site:${siteId}`, JSON.stringify({
      site_id: siteId, allowed_domains: [host], adguard_mode: 'balanced', adclient: null, status: 'active',
    }), { expirationTtl: 300 });
    return json({ site_id: siteId, host });
  }
  if (request.method === 'GET' && path === '/api/diagnostics/probe') {
    const siteId = url.searchParams.get('site') ?? '';
    const vid = url.searchParams.get('vid') ?? '';
    if (!/^[A-Za-z0-9]{4,16}$/.test(siteId) || !vid) return json({ error: 'bad params' }, 400);
    const owns = await env.DB.prepare('SELECT owner_id FROM sites WHERE site_id = ?').bind(siteId).first<{ owner_id: string }>();
    if (!owns || owns.owner_id !== user) throw new ApiError(403, 'not your site');
    return json(await probeEvent(env, siteId, vid, Date.now()));
  }

  // one batched row per site for the site grid (see sitesSummary): the list used
  // to fire one /overview per site, each a whole-period raw scan
  if (path === '/api/sites/summary' && request.method === 'GET') {
    const periodParam = url.searchParams.get('period');
    const ttl = ttlForAnalytics('sites-summary', periodParam);
    return cachedJsonResponse({
      db: env.DB,
      scopeKey: `owner:${user}|sites:*`,
      isMultiSite: true,
      endpoint: 'console:sites-summary',
      queryKey: canonicalQueryString(url.searchParams),
      ...ttl,
      cacheOrigin: url.origin,
      ctx,
      compute: async () => {
        const rows = await env.DB.prepare(
          "SELECT site_id, timezone, created_at FROM sites WHERE owner_id = ? AND deleted_at IS NULL AND status != 'deleted' AND name != '__pvuv_selftest'",
        ).bind(user).all<{ site_id: string; timezone: string | null; created_at: number | null }>();
        return sitesSummary(env.DB, rows.results, periodParam);
      },
    });
  }

  // Concept C / Site Town 2.0: batched street/town summary in ONE fast call (visitors, bots, friction, hourly24h, grade, level)
  if ((path === '/api/sites/street-summary' || path === '/api/sites/street') && request.method === 'GET') {
    const periodParam = url.searchParams.get('period');
    const ttl = ttlForAnalytics('street-summary', periodParam);
    return cachedJsonResponse({
      db: env.DB,
      scopeKey: `owner:${user}|sites:*`,
      isMultiSite: true,
      endpoint: 'console:street-summary',
      queryKey: canonicalQueryString(url.searchParams),
      ...ttl,
      cacheOrigin: url.origin,
      ctx,
      compute: async () => {
        const lc = buildLifecycleWhereClause({
          lifecycleStatus: url.searchParams.get('lifecycle_status'),
          includeParked: url.searchParams.get('include_parked'),
        });
        const where = ['owner_id = ?', 'deleted_at IS NULL', "status != 'deleted'", "name != '__pvuv_selftest'", ...lc.clauses];
        const rows = await env.DB.prepare(
          `SELECT site_id, name, allowed_domains, timezone, created_at, lifecycle_status, status_changed_at, parked, parked_at FROM sites WHERE ${where.join(' AND ')} ORDER BY created_at DESC`,
        ).bind(user, ...lc.binds).all<{
          site_id: string; name: string; allowed_domains: string | null; timezone: string | null; created_at: number | null;
          lifecycle_status: string | null; status_changed_at: number | null;
          parked: number | null; parked_at: number | null;
        }>();
        return sitesStreetSummary(env.DB, rows.results, periodParam);
      },
    });
  }

  // recycle bin: soft-deleted sites
  if (path === '/api/sites/trash' && request.method === 'GET') {
    const rows = await env.DB.prepare(
      "SELECT site_id, name, allowed_domains, adguard_mode, timezone, created_at, deleted_at, lifecycle_status, status_changed_at, parked, parked_at FROM sites WHERE owner_id = ? AND (deleted_at IS NOT NULL OR status = 'deleted') AND name != '__pvuv_selftest' ORDER BY deleted_at DESC, created_at DESC",
    ).bind(user).all<Record<string, unknown>>();
    return json({
      sites: rows.results.map((r) => ({
        ...r,
        ...normalizeSiteLifecycle({
          lifecycle_status: r.lifecycle_status as string | null | undefined,
          status_changed_at: r.status_changed_at as number | null | undefined,
          parked: r.parked as number | boolean | null | undefined,
          parked_at: r.parked_at as number | null | undefined,
        }),
      })),
    });
  }

  if (path === '/api/sites') {
    if (request.method === 'GET') {
      const lc = buildLifecycleWhereClause({
        lifecycleStatus: url.searchParams.get('lifecycle_status'),
        includeParked: url.searchParams.get('include_parked'),
      });
      const where = ['owner_id = ?', 'deleted_at IS NULL', "status != 'deleted'", "name != '__pvuv_selftest'", ...lc.clauses];
      const [rows, trashCount, lifecycleCounts] = await Promise.all([
        env.DB.prepare(
          `SELECT site_id, name, allowed_domains, adguard_mode, adclient, timezone, created_at, status, shadow_until, public_token, public_config, lifecycle_status, status_changed_at, parked, parked_at, EXISTS(SELECT 1 FROM visitor_profiles vp WHERE vp.site_id = sites.site_id) AS has_data FROM sites WHERE ${where.join(' AND ')} ORDER BY created_at DESC`,
        ).bind(user, ...lc.binds).all<Record<string, unknown>>(),
        env.DB.prepare(
          "SELECT COUNT(*) AS n FROM sites WHERE owner_id = ? AND (deleted_at IS NOT NULL OR status = 'deleted') AND name != '__pvuv_selftest'",
        ).bind(user).first<{ n: number }>(),
        env.DB.prepare(
          `SELECT
             SUM(CASE WHEN COALESCE(lifecycle_status, CASE WHEN COALESCE(parked, 0) = 1 THEN 'parked' ELSE 'active' END) = 'sandbox' THEN 1 ELSE 0 END) AS sandbox_n,
             SUM(CASE WHEN COALESCE(lifecycle_status, CASE WHEN COALESCE(parked, 0) = 1 THEN 'parked' ELSE 'active' END) = 'parked' THEN 1 ELSE 0 END) AS parked_n
           FROM sites
           WHERE owner_id = ? AND deleted_at IS NULL AND status != 'deleted' AND name != '__pvuv_selftest'`,
        ).bind(user).first<{ sandbox_n: number | null; parked_n: number | null }>(),
      ]);
      const normalized = rows.results.map((r) => ({
        ...r,
        ...normalizeSiteLifecycle({
          lifecycle_status: r.lifecycle_status as string | null | undefined,
          status_changed_at: r.status_changed_at as number | null | undefined,
          parked: r.parked as number | boolean | null | undefined,
          parked_at: r.parked_at as number | null | undefined,
        }),
      }));
      return json({
        sites: normalized,
        trashed_count: trashCount?.n ?? 0,
        sandbox_count: lifecycleCounts?.sandbox_n ?? 0,
        parked_count: lifecycleCounts?.parked_n ?? 0,
      });
    }
    if (request.method === 'POST') return createSite(request, env, user);
  }

  // soft-delete (move to recycle bin), restore, permanent delete, and site settings
  const siteActionMatch = path.match(/^\/api\/sites\/([A-Za-z0-9]{4,16})(?:\/(delete|restore|permanent|settings))?$/);
  if (siteActionMatch && (request.method === 'DELETE' || request.method === 'POST' || request.method === 'PATCH')) {
    const [, siteId, action] = siteActionMatch;
    if ((request.method === 'DELETE' && !action) || (request.method === 'POST' && action === 'delete')) {
      const site = await env.DB.prepare('SELECT owner_id FROM sites WHERE site_id = ?').bind(siteId).first<{ owner_id: string }>();
      if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');
      const now = Date.now();
      await env.DB.prepare("UPDATE sites SET status = 'deleted', deleted_at = ? WHERE site_id = ?").bind(now, siteId).run();
      await env.SITE_CONFIG.delete(`site:${siteId}`);
      return json({ ok: true, deleted_at: now });
    }
    if (request.method === 'POST' && action === 'restore') {
      const site = await env.DB.prepare(
        'SELECT owner_id, allowed_domains, adguard_mode, adclient, shadow_until FROM sites WHERE site_id = ?',
      ).bind(siteId).first<{ owner_id: string; allowed_domains: string; adguard_mode: string; adclient: string | null; shadow_until: number | null }>();
      if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');
      await env.DB.prepare("UPDATE sites SET status = 'active', deleted_at = NULL WHERE site_id = ?").bind(siteId).run();
      let domains: string[] = [];
      try { domains = JSON.parse(site.allowed_domains); } catch { /* ignore */ }
      await env.SITE_CONFIG.put(`site:${siteId}`, JSON.stringify({
        site_id: siteId, allowed_domains: domains, adguard_mode: site.adguard_mode,
        adclient: site.adclient, status: 'active', shadow_until: site.shadow_until ?? null,
      }), { expirationTtl: 300 });
      return json({ ok: true });
    }
    if (request.method === 'DELETE' && action === 'permanent') {
      const site = await env.DB.prepare('SELECT owner_id, status, deleted_at FROM sites WHERE site_id = ?')
        .bind(siteId).first<{ owner_id: string; status: string; deleted_at: number | null }>();
      if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');
      if (site.status !== 'deleted' && site.deleted_at == null) {
        return json({ error: 'move site to recycle bin before deleting permanently' }, 400);
      }
      await env.DB.batch([
        env.DB.prepare('DELETE FROM funnels WHERE site_id = ?').bind(siteId),
        env.DB.prepare('DELETE FROM tracking_plans WHERE site_id = ?').bind(siteId),
        env.DB.prepare('DELETE FROM annotations WHERE site_id = ?').bind(siteId),
        env.DB.prepare('DELETE FROM revenue_events WHERE site_id = ?').bind(siteId),
        env.DB.prepare('DELETE FROM visitor_daily WHERE site_id = ?').bind(siteId),
        env.DB.prepare('DELETE FROM gsc_connections WHERE site_id = ?').bind(siteId),
        env.DB.prepare('DELETE FROM gsc_daily_metrics WHERE site_id = ?').bind(siteId),
        env.DB.prepare('DELETE FROM saved_segments WHERE site_id = ?').bind(siteId),
        env.DB.prepare('DELETE FROM site_s2s_keys WHERE site_id = ?').bind(siteId),
        env.DB.prepare('DELETE FROM backup_snapshots WHERE site_id = ?').bind(siteId),
        env.DB.prepare('DELETE FROM sites WHERE site_id = ? AND owner_id = ?').bind(siteId, user),
      ]);
      await env.SITE_CONFIG.delete(`site:${siteId}`);
      return json({ ok: true });
    }
    if ((request.method === 'POST' || request.method === 'PATCH') && action === 'settings') {
      const site = await env.DB.prepare('SELECT owner_id, name, allowed_domains, adguard_mode, adclient, shadow_until FROM sites WHERE site_id = ?')
        .bind(siteId).first<{ owner_id: string; name: string; allowed_domains: string; adguard_mode: string; adclient: string | null; shadow_until: number | null }>();
      if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');
      let body: { name?: string; domains?: string[]; adguard_mode?: string; adclient?: string };
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const nextName = body.name !== undefined ? body.name.trim().slice(0, 100) : site.name;
      if (!nextName) return json({ error: 'name required' }, 400);
      let nextDomains: string[] = [];
      try { nextDomains = JSON.parse(site.allowed_domains); } catch { nextDomains = []; }
      if (body.domains !== undefined) {
        nextDomains = body.domains
          .map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
          .filter((d) => /^[a-z0-9.-]+$/.test(d));
        if (nextDomains.length === 0) return json({ error: 'at least one valid domain required' }, 400);
      }
      const nextMode = body.adguard_mode !== undefined && ADGUARD_MODES.has(body.adguard_mode)
        ? body.adguard_mode : site.adguard_mode;
      const nextAdclient = body.adclient !== undefined
        ? (body.adclient && /^ca-pub-\d{6,20}$/.test(body.adclient) ? body.adclient : null)
        : site.adclient;
      await env.DB.prepare(
        'UPDATE sites SET name = ?, allowed_domains = ?, adguard_mode = ?, adclient = ? WHERE site_id = ?',
      ).bind(nextName, JSON.stringify(nextDomains), nextMode, nextAdclient, siteId).run();
      await env.SITE_CONFIG.put(`site:${siteId}`, JSON.stringify({
        site_id: siteId, allowed_domains: nextDomains, adguard_mode: nextMode,
        adclient: nextAdclient, status: 'active', shadow_until: site.shadow_until ?? null,
      }), { expirationTtl: 300 });
      return json({ ok: true, name: nextName, domains: nextDomains, adguard_mode: nextMode, adclient: nextAdclient });
    }
  }

  // public-dashboard sharing: enable mints a fresh random token (rotate forces
  // a new one), disable clears it, and `config` saves granular privacy toggles
  // (hide_revenue, hide_bots, show_grade, show_growth, show_vitals).
  const shareMatch = path.match(/^\/api\/sites\/([A-Za-z0-9]{4,16})\/share$/);
  if (shareMatch && request.method === 'POST') {
    const siteId = shareMatch[1];
    const site = await env.DB.prepare('SELECT owner_id, public_token, public_config FROM sites WHERE site_id = ?')
      .bind(siteId).first<{ owner_id: string; public_token: string | null; public_config: string | null }>();
    if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');
    let body: { enable?: boolean; rotate?: boolean; config?: Partial<PublicShareConfig> };
    try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    const mergedCfg = normalizePublicConfig({
      ...normalizePublicConfig(site.public_config),
      ...(body.config && typeof body.config === 'object' ? body.config : {}),
    });
    if (body.enable === false) {
      await env.DB.prepare('UPDATE sites SET public_token = NULL, public_config = ? WHERE site_id = ?')
        .bind(JSON.stringify(mergedCfg), siteId).run();
      return json({ enabled: false, config: mergedCfg });
    }
    let token = site.public_token;
    if (!token || body.rotate || (body.enable === true && !body.config)) {
      const bytes = crypto.getRandomValues(new Uint8Array(18));
      let raw = '';
      for (const b of bytes) raw += String.fromCharCode(b);
      token = btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    await env.DB.prepare('UPDATE sites SET public_token = ?, public_config = ? WHERE site_id = ?')
      .bind(token, JSON.stringify(mergedCfg), siteId).run();
    return json({ enabled: true, token, config: mergedCfg, url: `${url.origin}/public.html?site=${siteId}&k=${token}` });
  }

  // end shadow mode early → start enforcing ads immediately (§7)
  const enforceMatch = path.match(/^\/api\/sites\/([A-Za-z0-9]{4,16})\/enforce$/);
  if (enforceMatch && request.method === 'POST') {
    const siteId = enforceMatch[1];
    const site = await env.DB.prepare('SELECT owner_id FROM sites WHERE site_id = ?').bind(siteId).first<{ owner_id: string }>();
    if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');
    await env.DB.prepare('UPDATE sites SET shadow_until = ? WHERE site_id = ?').bind(Date.now(), siteId).run();
    await env.SITE_CONFIG.delete(`site:${siteId}`); // force ingest to re-read the new shadow_until
    return json({ ok: true });
  }

  // ad-protection mode switch (§7.5): change the tier (and optionally the ad
  // client) after creation. Persists to D1 and invalidates the KV site-config
  // cache so the gate (/v) re-reads it; the SDK picks up the new mode via /v.
  const agMatch = path.match(/^\/api\/sites\/([A-Za-z0-9]{4,16})\/adguard$/);
  if (agMatch && request.method === 'POST') {
    const siteId = agMatch[1];
    const site = await env.DB.prepare('SELECT owner_id FROM sites WHERE site_id = ?').bind(siteId).first<{ owner_id: string }>();
    if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');
    let body: { mode?: string; adclient?: string };
    try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
    if (!ADGUARD_MODES.has(body.mode ?? '')) return json({ error: 'invalid mode' }, 400);
    const mode = body.mode!;
    const sets: string[] = ['adguard_mode = ?'];
    const binds: unknown[] = [mode];
    if (body.adclient !== undefined) {
      const ac = body.adclient && /^ca-pub-\d{6,20}$/.test(body.adclient) ? body.adclient : null;
      sets.push('adclient = ?'); binds.push(ac);
    }
    await env.DB.prepare(`UPDATE sites SET ${sets.join(', ')} WHERE site_id = ?`).bind(...binds, siteId).run();
    await env.SITE_CONFIG.delete(`site:${siteId}`); // force the gate to re-read the new mode
    return json({ ok: true, adguard_mode: mode });
  }

  // AI report generation (§13): explicit POST action, calls the configured LLM
  // over a factual snapshot and stores the markdown in ai_reports.
  const reportMatch = path.match(/^\/api\/sites\/([A-Za-z0-9]{4,16})\/ai_report$/);
  if (reportMatch && request.method === 'POST') {
    const siteId = reportMatch[1];
    const site = await env.DB.prepare('SELECT owner_id, name, timezone FROM sites WHERE site_id = ?')
      .bind(siteId).first<{ owner_id: string; name: string; timezone: string }>();
    if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');

    const ai = await aiSettings(env.DB);
    const key = ai.api_key || env.AI_API_KEY || '';
    if (ai.provider !== 'openai' && ai.provider !== 'anthropic') {
      return json({ error: 'AI is not configured — set the provider in settings first.' }, 400);
    }
    if (!ai.model || !key) {
      return json({ error: 'AI is not fully configured — a model name and API key are required.' }, 400);
    }
    const period = parsePeriod(url.searchParams.get('period'), site.timezone || 'UTC');
    const lang: ReportLang = ai.lang === 'zh' ? 'zh' : 'en';
    let result: { content: string; snapshot: string };
    try {
      result = await generateReport(env.DB, siteId, site.name, period, {
        provider: ai.provider, baseUrl: ai.base_url, model: ai.model, apiKey: key,
      }, lang);
    } catch (e) {
      if (e instanceof LlmError) return json({ error: `LLM request failed (${e.status}): ${e.message}` }, 502);
      throw e;
    }
    const periodLabel = `${period.start}..${period.end}`;
    const now = Date.now();
    await env.DB.prepare(
      'INSERT INTO ai_reports (site_id, period, kind, content, data_snapshot, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(siteId, periodLabel, 'summary', result.content, result.snapshot, now).run();
    return json({ content: result.content, period: periodLabel, created_at: now });
  }

  // ── saved funnels (migration 0019). A funnel is a property of the site, not
  // of one browser: several per site, shared by every admin, and readable by
  // the API/MCP and the AI report.
  const funnelsMatch = path.match(/^\/api\/sites\/([A-Za-z0-9]{4,16})\/funnels(?:\/([A-Za-z0-9_-]{1,32}))?$/);
  if (funnelsMatch) {
    const [, siteId, funnelId] = funnelsMatch;
    const site = await env.DB.prepare('SELECT owner_id FROM sites WHERE site_id = ?').bind(siteId).first<{ owner_id: string }>();
    if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');

    if (request.method === 'GET' && !funnelId) {
      const rows = await env.DB.prepare(
        'SELECT funnel_id, name, steps, created_at, updated_at FROM funnels WHERE site_id = ? ORDER BY created_at',
      ).bind(siteId).all<{ funnel_id: string; name: string; steps: string; created_at: number; updated_at: number }>();
      return json({ funnels: rows.results.map((r) => ({ ...r, steps: safeSteps(r.steps) })) });
    }
    if (request.method === 'POST') {
      let body: { funnel_id?: string; name?: string; steps?: unknown };
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const steps = parseFunnelSteps(JSON.stringify(body.steps ?? []));
      if (steps.length < 2) return json({ error: 'a funnel needs 2–8 steps with a value' }, 400);
      const name = (body.name || '').trim().slice(0, 60) || 'Funnel';
      const id = (body.funnel_id || funnelId || generateSiteId()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
      if (!id) return json({ error: 'bad funnel id' }, 400);
      const now = Date.now();
      await env.DB.prepare(`INSERT INTO funnels (site_id, funnel_id, name, steps, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(site_id, funnel_id) DO UPDATE SET name = excluded.name, steps = excluded.steps, updated_at = excluded.updated_at`)
        .bind(siteId, id, name, JSON.stringify(steps), now, now).run();
      return json({ funnel_id: id, name, steps, updated_at: now });
    }
    if (request.method === 'DELETE' && funnelId) {
      await env.DB.prepare('DELETE FROM funnels WHERE site_id = ? AND funnel_id = ?').bind(siteId, funnelId).run();
      return json({ ok: true });
    }
  }

  // ── tracking plan (migration 0022): expected custom events checked in Tracking health
  const tpMatch = path.match(/^\/api\/sites\/([A-Za-z0-9]{4,16})\/tracking_plan(?:\/([^/]+))?$/);
  if (tpMatch) {
    const [, siteId, rawName] = tpMatch;
    const site = await env.DB.prepare('SELECT owner_id FROM sites WHERE site_id = ?').bind(siteId).first<{ owner_id: string }>();
    if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');
    if (request.method === 'POST') {
      let body: { event_name?: string; description?: string; required_props?: string[] };
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const name = String(body.event_name ?? '').trim().slice(0, 64);
      if (!name || !/^[a-zA-Z0-9_.:$-]+$/.test(name)) return json({ error: 'invalid event name' }, 400);
      const desc = String(body.description ?? '').trim().slice(0, 200);
      const reqProps = Array.isArray(body.required_props)
        ? body.required_props.map((p) => String(p).trim()).filter(Boolean).slice(0, 10)
        : [];
      const now = Date.now();
      await env.DB.prepare(`
        INSERT INTO tracking_plans (site_id, event_name, description, required_props, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(site_id, event_name) DO UPDATE SET description = excluded.description, required_props = excluded.required_props, updated_at = excluded.updated_at
      `).bind(siteId, name, desc, reqProps.length ? JSON.stringify(reqProps) : null, now, now).run();
      return json({ ok: true, event_name: name });
    }
    if (request.method === 'DELETE' && rawName) {
      const name = decodeURIComponent(rawName);
      await env.DB.prepare('DELETE FROM tracking_plans WHERE site_id = ? AND event_name = ?').bind(siteId, name).run();
      return json({ ok: true });
    }
  }

  // Revenue webhook secret generation / rotation (migration 0023)
  const revWhMatch = path.match(/^\/api\/sites\/([A-Za-z0-9]{4,16})\/revenue_webhook$/);
  if (revWhMatch && request.method === 'POST') {
    const siteId = revWhMatch[1];
    const site = await env.DB.prepare('SELECT owner_id FROM sites WHERE site_id = ?').bind(siteId).first<{ owner_id: string }>();
    if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');
    let body: { secret?: string } = {};
    try { body = await request.json(); } catch { /* optional custom Stripe whsec_... */ }
    const custom = typeof body.secret === 'string' ? body.secret.trim().slice(0, 128) : '';
    const secret = custom || generateWebhookSecret();
    await env.DB.prepare('UPDATE sites SET webhook_secret = ? WHERE site_id = ?').bind(secret, siteId).run();
    const ingestHost = env.INGEST_HOST || 'in.pvuv.ai';
    return json({
      ok: true,
      secret,
      webhook_url: `https://${ingestHost}/v1/webhooks/revenue/${siteId}`,
    });
  }

  // site-scoped queries — reuse the api worker's query layer
  const m = path.match(/^\/api\/sites\/([A-Za-z0-9]{4,16})\/([a-z_]+)(?:\/([^/]+)\/([a-z_]+))?$/);
  if (m && request.method === 'GET') {
    const [, siteId, resource, subId, subResource] = m;
    const site = await withDbRetry(() => env.DB.prepare('SELECT owner_id, name, allowed_domains, timezone FROM sites WHERE site_id = ?')
      .bind(siteId).first<{ owner_id: string; name: string; allowed_domains: string | null; timezone: string }>());
    if (!site || site.owner_id !== user) throw new ApiError(403, 'not your site');

    // period resolved in the site's own timezone (rollups are keyed on it)
    const periodToken = url.searchParams.get('period');
    const period = parsePeriod(periodToken, site.timezone || 'UTC');
    const q = url.searchParams;
    const filters = parseFilters(q.get('filters'));
    const compare = q.get('compare') === '1' || q.get('compare') === 'true';
    // Cache read-only analytics STRICTLY AFTER session + site ownership verified above
    const cachedSite = (resName: string, compute: () => Promise<unknown>, useEdgeCache = true): Promise<Response> => {
      const ttl = ttlForAnalytics(resName, periodToken);
      return cachedJsonResponse({
        db: env.DB,
        scopeKey: `site:${siteId}`,
        siteId,
        endpoint: `console:${resName}${subId ? `/${subId}/${subResource ?? ''}` : ''}`,
        queryKey: `${canonicalQueryString(q)}|p=${period.start}..${period.end}`,
        ...ttl,
        useEdgeCache,
        cacheOrigin: url.origin,
        ctx,
        compute,
      });
    };

    if (resource === 'realtime') return cachedSite('realtime', () => realtime(env.DB, siteId, Date.now()));
    if (resource === 'overview') return cachedSite('overview', () => overview(env.DB, siteId, period, filters, compare));
    if (resource === 'briefing') return cachedSite('briefing', () => siteBriefing(env.DB, { site_id: siteId, name: site.name, allowed_domains: site.allowed_domains }, period));
    if (resource === 'timeseries') return cachedSite('timeseries', () => timeseries(env.DB, siteId, q.get('metric') ?? 'pv', period, q.get('interval') ?? 'day', filters, compare));
    if (resource === 'paths') {
      return cachedSite('paths', () => userPaths(env.DB, siteId, period, {
        direction: q.get('direction'),
        mode: q.get('mode'),
        anchor: q.get('anchor'),
        depth: q.has('depth') ? parseInt(q.get('depth')!, 10) : undefined,
        top: q.has('top') ? parseInt(q.get('top')!, 10) : undefined,
      }, filters));
    }
    if (resource === 'paths_dropoff') {
      return cachedSite('paths_dropoff', () => pathNodeVisitors(env.DB, siteId, period, {
        direction: q.get('direction'),
        mode: q.get('mode'),
        anchor: q.get('anchor'),
        depth: q.has('depth') ? parseInt(q.get('depth')!, 10) : undefined,
        node: q.get('node') ?? '',
        col: parseInt(q.get('col') ?? '0', 10),
        limit: parseInt(q.get('limit') ?? '50', 10),
      }, filters));
    }
    if (resource === 'friction') return cachedSite('friction', () => frictionDiagnostics(env.DB, siteId, period, filters));
    if (resource === 'retention') {
      return cachedSite('retention', () => retentionCohorts(env.DB, siteId, period, {
        granularity: q.get('granularity'),
        channel: q.get('channel'),
        entry_page: q.get('entry_page'),
      }));
    }
    if (resource === 'engagement') {
      return cachedSite('engagement', () => scrollAndClicks(env.DB, siteId, period, {
        path: q.get('path'),
        limit: parseInt(q.get('limit') ?? '25', 10),
      }, filters));
    }
    if (resource === 'sessions' && !subId) {
      return cachedSite('sessions', () => sessionsFeed(env.DB, siteId, period, {
        preset: q.get('preset'),
        intent: q.get('intent'),
        path: q.get('path'),
        limit: parseInt(q.get('limit') ?? '40', 10),
      }, filters));
    }
    if (resource === 'sessions' && subId && subResource === 'timeline') {
      return cachedSite('session_timeline', () => sessionTimeline(env.DB, siteId, decodeURIComponent(subId), period));
    }
    if (resource === 'revenue') {
      return cachedSite('revenue', async () => {
        const data = await revenueAnalytics(env.DB, siteId, period);
        const ingestHost = env.INGEST_HOST || 'in.pvuv.ai';
        return { ...data, webhook_url: `https://${ingestHost}/v1/webhooks/revenue/${siteId}` };
      });
    }
    if (resource === 'breakdown') {
      return cachedSite('breakdown', () => breakdown(env.DB, siteId, q.get('dim') ?? 'page', period, parseInt(q.get('limit') ?? '20', 10), q.get('key'), filters));
    }
    if (resource === 'quality') return cachedSite('quality', () => quality(env.DB, siteId, period, filters));
    if (resource === 'vitals') return cachedSite('vitals', () => vitals(env.DB, siteId, period, filters));
    if (resource === 'ctit') return cachedSite('ctit', () => conversionTiming(env.DB, siteId, period));
    if (resource === 'adguard') return cachedSite('adguard', () => adguardImpact(env.DB, siteId, period));
    if (resource === 'edge') return cachedSite('edge', () => edge(env.DB, siteId, period));
    if (resource === 'alerts') return cachedSite('alerts', () => alerts(env.DB, siteId, period, filters));
    if (resource === 'anomalies') return cachedSite('anomalies', () => anomalies(env.DB, siteId));
    if (resource === 'growth') {
      return cachedSite('growth', () => growth(env.DB, siteId, period, {
        range: q.get('range'), metric: q.get('metric'), mode: q.get('mode'), scale: q.get('scale'),
      }));
    }
    if (resource === 'tracking_health') {
      return cachedSite('tracking_health', () => trackingHealth(env.DB, siteId, period));
    }
    if (resource === 'experiments') {
      return cachedSite('experiments', () => experiments(env.DB, siteId, period, {
        experiment: q.get('experiment'),
        goal: q.get('goal'),
        window_days: q.has('window_days') ? parseInt(q.get('window_days')!, 10) : undefined,
        split: q.get('split'),
        traffic: q.get('traffic'),
        where: q.get('where'),
      }));
    }
    if (resource === 'funnel' || resource === 'funnel_dropoff') {
      return cachedSite(resource, async () => {
        const fsteps = await resolveFunnelSteps(env.DB, siteId, q);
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
    if (resource === 'traffic') {
      return cachedSite('traffic', () => traffic(env.DB, siteId, period, {
        verdict: q.get('verdict'),
        minScore: q.has('min_score') ? parseInt(q.get('min_score')!, 10) : undefined,
        limit: parseInt(q.get('limit') ?? '50', 10),
      }, filters));
    }
    if (resource === 'visitors' && !subId) {
      return cachedSite('visitors', () => visitorsList(env.DB, siteId, period, {
        path: q.get('path'),
        verdict: q.get('verdict'),
        limit: parseInt(q.get('limit') ?? '50', 10),
      }));
    }
    if (resource === 'visitors' && subId && subResource === 'profile') {
      return cachedSite('visitor_profile', () => visitorProfile(env.DB, siteId, subId, period));
    }
    // latest stored AI report + whether generation is available
    if (resource === 'ai_report') {
      const ai = await aiSettings(env.DB);
      const row = await env.DB.prepare(
        'SELECT period, content, created_at FROM ai_reports WHERE site_id = ? ORDER BY created_at DESC LIMIT 1',
      ).bind(siteId).first<{ period: string; content: string; created_at: number }>();
      return json({
        report: row ?? null,
        configured: !!(ai.provider && ai.model && (ai.api_key || env.AI_API_KEY)),
      });
    }
  }

  throw new ApiError(404, 'not found');
}

// ---------------------------------------------------------------------------
// login / session — OAuth only (Google / GitHub); no password login
// ---------------------------------------------------------------------------

// OAuth callback: verify + exchange, gate by the admin allowlist, issue a
// session, then redirect back into the console (errors bounce to /login.html).
async function oauthCallbackHandler(request: Request, env: Env, url: URL, provider: 'google' | 'github'): Promise<Response> {
  let identity;
  try {
    identity = await oauthCallback(env, provider, url, request, Date.now());
  } catch (e) {
    const code = e instanceof OAuthError ? e.code : 'oauth_failed';
    // Log the real cause server-side (never shown to the browser): the provider's
    // HTTP status / error string is what distinguishes invalid_client vs
    // redirect_uri_mismatch vs invalid_grant. Visible via `wrangler tail`.
    console.error('oauth callback failed', provider, code, e instanceof Error ? e.message : e);
    return redirect('/login.html?error=' + encodeURIComponent(code), clearStateCookie());
  }
  // single-tenant: only configured admin emails may sign in (§ open-source
  // note: this build is single-tenant — all admins share one site list)
  if (!isAdminEmail(env, identity.email)) {
    return redirect('/login.html?error=not_admin', clearStateCookie());
  }
  const userId = await resolveUser(env, identity.email, identity.name ?? identity.email);
  const setSession = await sessionCookie(env, userId);
  // two Set-Cookie headers: clear the oauth state, set the session
  return new Response(null, {
    status: 302,
    headers: [['location', '/sites.html'], ['set-cookie', clearStateCookie()], ['set-cookie', setSession]],
  });
}

/** Single-tenant: every admin email maps to the SAME 'admin' owner, so all
 *  configured admins share one site list. Records who signed in (by email)
 *  in the users table for reference. */
async function resolveUser(env: Env, email: string, name: string): Promise<string> {
  await env.DB.prepare(`
    INSERT INTO users (user_id, email, name, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET email = excluded.email, name = excluded.name
  `).bind(ADMIN_USER_ID, email.toLowerCase(), name.slice(0, 100), Date.now()).run();
  return ADMIN_USER_ID;
}

/** True when the email is one of the configured admin emails (ADMIN_EMAILS,
 *  comma-separated). Case-insensitive. */
function isAdminEmail(env: Env, email: string): boolean {
  const e = email.toLowerCase();
  return (env.ADMIN_EMAILS ?? '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    .includes(e);
}

/** Build the signed session Set-Cookie header (format verified by api/auth.ts). */
async function sessionCookie(env: Env, userId: string): Promise<string> {
  const payload = btoa(JSON.stringify({ u: userId, exp: Date.now() + SESSION_TTL_MS }))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  // domain-separated signature (see api/auth.ts verifier) so a signature from
  // another purpose (e.g. the _pv_v verdict cookie) can never verify as a session
  const cookie = `${payload}.${await hmacSign(env.HMAC_KEY, `session|${payload}`)}`;
  return serializeCookie(SESSION_COOKIE, cookie, { maxAgeSeconds: SESSION_TTL_MS / 1000, httpOnly: true, sameSite: 'Lax' });
}

function redirect(location: string, setCookie?: string): Response {
  const headers: Record<string, string> = { location };
  if (setCookie) headers['set-cookie'] = setCookie;
  return new Response(null, { status: 302, headers });
}

// ---------------------------------------------------------------------------
// site registration (§18.6): issue site_id, persist, write-through KV cache
// ---------------------------------------------------------------------------

const ADGUARD_MODES = new Set(['off', 'loose', 'balanced', 'strict']);

async function createSite(request: Request, env: Env, owner: string): Promise<Response> {
  let body: { name?: string; domains?: string[]; adguard_mode?: string; adclient?: string; timezone?: string; engaged_seconds?: number };
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad json' }, 400);
  }

  const name = (body.name ?? '').trim().slice(0, 100);
  const domains = (body.domains ?? [])
    .map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
    .filter((d) => /^[a-z0-9.-]+$/.test(d));
  if (!name || domains.length === 0) return json({ error: 'name and at least one valid domain required' }, 400);

  const adguardMode = ADGUARD_MODES.has(body.adguard_mode ?? '') ? body.adguard_mode! : 'off';
  const adclient = body.adclient && /^ca-pub-\d{6,20}$/.test(body.adclient) ? body.adclient : null;

  // timezone is fixed at creation (immutable). Fall back to the user's default,
  // then UTC. Reject an invalid IANA id rather than silently store a bad tz.
  let timezone = (body.timezone ?? '').trim();
  if (!timezone) timezone = await userTimezone(env, owner);
  if (!isValidTimezone(timezone)) return json({ error: `invalid timezone: ${timezone}` }, 400);

  // GA4 engagement dwell threshold (seconds), set at creation. Clamp to a sane
  // 1–300s; default 15 when unset/invalid.
  const engagedSeconds = Number.isFinite(body.engaged_seconds)
    ? Math.min(Math.max(Math.round(body.engaged_seconds!), 1), 300) : 15;

  // shadow mode (§7): new sites record-only for the first shadow_days before
  // ads are actually blocked. shadow_until = when enforcement begins.
  const createdAt = Date.now();
  const shadowUntil = createdAt + Math.max(0, CONFIG.adguard.shadow_days) * 86_400_000;

  const siteId = generateSiteId();
  await env.DB.prepare(`
    INSERT INTO sites (site_id, name, owner_id, allowed_domains, adguard_mode, adclient, timezone, engaged_seconds, shadow_until, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(siteId, name, owner, JSON.stringify(domains), adguardMode, adclient, timezone, engagedSeconds, shadowUntil, createdAt).run();

  // write-through KV so ingest sees the new site immediately (§5 whitelist);
  // shape must match the ingest worker's SiteConfig
  await env.SITE_CONFIG.put(`site:${siteId}`, JSON.stringify({
    site_id: siteId,
    allowed_domains: domains,
    adguard_mode: adguardMode,
    adclient,
    status: 'active',
    shadow_until: shadowUntil,
  }), { expirationTtl: 300 });

  return json({ site_id: siteId, name, domains, adguard_mode: adguardMode, adclient, timezone, shadow_until: shadowUntil });
}

/** The user's default timezone for new sites (users.timezone), fallback UTC. */
async function userTimezone(env: Env, userId: string): Promise<string> {
  const row = await env.DB.prepare('SELECT timezone FROM users WHERE user_id = ?').bind(userId).first<{ timezone: string }>();
  return row?.timezone || 'UTC';
}

function json(data: unknown, status = 200, setCookieOrHeaders?: string | Record<string, string>): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (typeof setCookieOrHeaders === 'string') headers['set-cookie'] = setCookieOrHeaders;
  else if (setCookieOrHeaders) Object.assign(headers, setCookieOrHeaders);
  return new Response(JSON.stringify(data), { status, headers });
}

/** Parse the funnel `steps` param: JSON [{type,value}], capped and validated. */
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

/** Stored funnel steps → validated steps (a hand-edited row can't break a query). */
function safeSteps(raw: string): FunnelStep[] { return parseFunnelSteps(raw); }

/** Funnel steps for a query: an explicit `steps` param, or a saved funnel by id. */
async function resolveFunnelSteps(db: D1Database, siteId: string, q: URLSearchParams): Promise<FunnelStep[]> {
  const id = q.get('funnel_id');
  if (id) {
    const row = await db.prepare('SELECT steps FROM funnels WHERE site_id = ? AND funnel_id = ?')
      .bind(siteId, id).first<{ steps: string }>();
    if (!row) throw new ApiError(404, 'no such funnel');
    return safeSteps(row.steps);
  }
  return parseFunnelSteps(q.get('steps'));
}

/** Parse the `filters` query param (JSON [{dim,value}]), validated against the
 *  filterable-dim allowlist and capped. Malformed → no filters. */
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
