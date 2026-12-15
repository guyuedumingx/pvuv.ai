/**
 * Auth-Isolated Read Cache, Single-Flight Deduplication, Stale-on-503 Fallback,
 * and Bounded Transient D1 Retry Layer.
 *
 * Shared by both `pvuv-console` (`/api/*`) and `pvuv-api` (`/v1/*`) without
 * requiring any extra Cloudflare bindings in `wrangler.toml`.
 *
 * Security invariants:
 *   1. Every caller MUST authenticate AND authorize site/owner access BEFORE
 *      calling `cachedJsonResponse()`. This module NEVER bypasses auth.
 *   2. Cache keys ALWAYS include an explicit `scopeKey` (owner/site allowlist
 *      or verified site_id) so data can NEVER leak across owners, scoped API
 *      keys, or sites.
 *   3. Authenticated HTTP responses ALWAYS return `Cache-Control: private, no-store`
 *      so external browsers/proxies/CDNs never cache private analytics payloads.
 *   4. Write endpoints (`POST`/`PUT`/`PATCH`/`DELETE`) invalidate matching
 *      per-site and multi-site cache epochs immediately.
 */

import { sha256Hex } from '../../../shared/agent-keys';
import { ApiError } from './queries';
import { isTransientDbError, type CallerIdentity } from './auth';

export interface RetryOptions {
  /** Number of retries AFTER the initial attempt (default 1 = 2 total attempts). */
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export function isRetryableDbError(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 503;
  return isTransientDbError(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Execute an async D1 operation with bounded, jittered backoff on transient
 * D1 overload / busy errors. Never retries 4xx or non-transient errors.
 */
export async function withDbRetry<T>(
  fn: () => Promise<T>,
  opts?: RetryOptions,
): Promise<T> {
  const maxRetries = Math.max(0, Math.min(3, opts?.maxRetries ?? 1));
  const baseDelayMs = Math.max(20, opts?.baseDelayMs ?? 200);
  const maxDelayMs = Math.max(baseDelayMs, opts?.maxDelayMs ?? 600);

  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isRetryableDbError(err)) throw err;
      const jitter = Math.floor(Math.random() * 120);
      const delay = Math.min(maxDelayMs, baseDelayMs * (attempt + 1) + jitter);
      attempt++;
      await sleep(delay);
    }
  }
}

// ---------------------------------------------------------------------------
// Layered TTL selection by period & resource
// ---------------------------------------------------------------------------

export interface CacheTtl {
  freshMs: number;
  staleMs: number;
}

/** True when a period token refers purely to closed historical days (never includes today). */
export function isHistoricalPeriodToken(periodToken: string | null | undefined, now: number = Date.now()): boolean {
  if (!periodToken) return false;
  const p = periodToken.trim();
  if (p === 'yesterday' || p === 'last_week' || p === 'last_month') return true;
  if (p.startsWith('custom:')) {
    const parts = p.slice(7).split(',');
    const endDay = parts[1]?.trim();
    if (endDay && /^\d{4}-\d{2}-\d{2}$/.test(endDay)) {
      // Conservative 2-day UTC buffer so UTC-12..UTC+14 timezones never treat today as closed
      const cutoff = new Date(now - 2 * 86_400_000).toISOString().slice(0, 10);
      return endDay < cutoff;
    }
  }
  return false;
}

/** Layered fresh / stale TTLs tailored to analytics volatility. */
export function ttlForAnalytics(resource: string, periodToken: string | null | undefined, now: number = Date.now()): CacheTtl {
  if (resource === 'realtime') {
    return { freshMs: 12_000, staleMs: 90_000 };
  }
  if (resource === 'anomalies' || resource === 'meta') {
    return { freshMs: 60_000, staleMs: 10 * 60_000 };
  }
  if (isHistoricalPeriodToken(periodToken, now)) {
    // Closed past windows only change if an explicit backfill runs (which invalidates cache)
    return { freshMs: 300_000, staleMs: 30 * 60_000 };
  }
  // Live windows containing today (today, 24h, 7d, 30d, this_month, this_year)
  if (resource === 'street-summary' || resource === 'sites-summary' || resource === 'ranking') {
    return { freshMs: 25_000, staleMs: 5 * 60_000 };
  }
  if (resource === 'briefing') {
    const p = (periodToken ?? '30d').trim().toLowerCase();
    if (p !== 'today' && p !== '24h') {
      return { freshMs: 60_000, staleMs: 10 * 60_000 };
    }
  }
  return { freshMs: 30_000, staleMs: 5 * 60_000 };
}

/** Build a deterministic, order-independent query key from URLSearchParams. */
export function canonicalQueryString(params: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  params.forEach((v, k) => pairs.push([k, v]));
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

/** Build a strict tenant/allowlist scope key for multi-site endpoints. */
export function callerScopeKey(caller: Pick<CallerIdentity, 'ownerId' | 'siteIds'>): string {
  const owner = caller.ownerId ?? 'master';
  const allow = caller.siteIds === null ? '*' : caller.siteIds.slice().sort().join(',');
  return `owner:${owner}|sites:${allow}`;
}

// ---------------------------------------------------------------------------
// Isolate-local LRU + Single-Flight + Optional Cloudflare Edge Cache
// ---------------------------------------------------------------------------

interface CacheEntry {
  body: string;
  status: number;
  storedAt: number;
  freshUntil: number;
  staleUntil: number;
  dbTag: string;
  siteId: string | null;
  isMultiSite: boolean;
}

const MAX_MEM_ENTRIES = 400;
const MAX_TRACKED_EDGE_URLS = 300;
const memCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<CacheEntry>>();

// Per-DB epochs for instant invalidation on writes
const dbWeakIds = new WeakMap<object, number>();
let nextDbId = 1;
const globalEpochs = new Map<string, number>();
const multiSiteEpochs = new Map<string, number>();
const siteEpochs = new Map<string, number>();

// Track synthetic Cloudflare Cache API URLs so writes purge PoP cache too
const edgeUrlsAll = new Set<string>();
const edgeUrlsBySite = new Map<string, Set<string>>();
const edgeUrlsMultiSite = new Set<string>();

function getEdgeCache(): Cache | null {
  try {
    const g = globalThis as unknown as { caches?: { default?: Cache } };
    return g.caches?.default ?? null;
  } catch {
    return null;
  }
}

/** Validate that a cache origin is a real routable HTTP(S) Zone origin (not a
 *  synthetic `.internal` host, which Cloudflare `caches.default` silently drops). */
export function normalizeZoneCacheOrigin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const h = u.hostname.toLowerCase();
    if (!h || h.endsWith('.internal') || h.endsWith('.invalid') || h.endsWith('.local')) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function resolveDbTag(db: object): string {
  // In Cloudflare Workers runtime (caches.default present), all requests on this
  // worker share the same bound D1 database even if `env.DB` proxy identities vary.
  // In Node.js tests (no caches.default), namespace strictly per mock DB instance
  // so separate test fixtures never see each other's cached responses.
  if (getEdgeCache()) return 'cf';
  let id = dbWeakIds.get(db);
  if (!id) {
    id = nextDbId++;
    dbWeakIds.set(db, id);
  }
  return `db${id}`;
}

function epochFor(dbTag: string, siteId: string | null, isMultiSite: boolean): string {
  const g = globalEpochs.get(dbTag) ?? 0;
  if (siteId) {
    const s = siteEpochs.get(`${dbTag}|${siteId}`) ?? 0;
    return `g${g}s${s}`;
  }
  if (isMultiSite) {
    const m = multiSiteEpochs.get(dbTag) ?? 0;
    return `g${g}m${m}`;
  }
  return `g${g}`;
}

function setMemEntry(key: string, entry: CacheEntry): void {
  if (memCache.has(key)) memCache.delete(key);
  memCache.set(key, entry);
  while (memCache.size > MAX_MEM_ENTRIES) {
    const oldest = memCache.keys().next().value;
    if (oldest === undefined) break;
    memCache.delete(oldest);
  }
}

function trackEdgeUrl(url: string, siteId: string | null, isMultiSite: boolean): void {
  edgeUrlsAll.add(url);
  if (siteId) {
    let set = edgeUrlsBySite.get(siteId);
    if (!set) { set = new Set(); edgeUrlsBySite.set(siteId, set); }
    set.add(url);
  }
  if (isMultiSite) edgeUrlsMultiSite.add(url);
  if (edgeUrlsAll.size > MAX_TRACKED_EDGE_URLS) {
    const oldest = edgeUrlsAll.values().next().value;
    if (oldest) {
      edgeUrlsAll.delete(oldest);
      edgeUrlsMultiSite.delete(oldest);
      for (const s of edgeUrlsBySite.values()) s.delete(oldest);
    }
  }
}

function purgeEdgeUrls(urls: Iterable<string>, ctx?: ExecutionContext): void {
  const edge = getEdgeCache();
  if (!edge) return;
  const deletes: Array<Promise<boolean>> = [];
  for (const u of urls) {
    deletes.push(edge.delete(new Request(u)).catch(() => false));
  }
  if (deletes.length === 0) return;
  const settled = Promise.allSettled(deletes);
  if (ctx?.waitUntil) ctx.waitUntil(settled);
}

/** Invalidate cached read responses for one site (plus multi-site summaries). */
export function invalidateSiteCache(db: object, siteId: string, ctx?: ExecutionContext): void {
  const dbTag = resolveDbTag(db);
  const sk = `${dbTag}|${siteId}`;
  siteEpochs.set(sk, (siteEpochs.get(sk) ?? 0) + 1);
  multiSiteEpochs.set(dbTag, (multiSiteEpochs.get(dbTag) ?? 0) + 1);

  for (const [k, v] of memCache) {
    if (v.dbTag === dbTag && (v.siteId === siteId || v.isMultiSite)) {
      memCache.delete(k);
    }
  }

  const toPurge: string[] = [];
  const siteUrls = edgeUrlsBySite.get(siteId);
  if (siteUrls) {
    for (const u of siteUrls) {
      toPurge.push(u);
      edgeUrlsAll.delete(u);
    }
    edgeUrlsBySite.delete(siteId);
  }
  if (edgeUrlsMultiSite.size > 0) {
    for (const u of edgeUrlsMultiSite) {
      toPurge.push(u);
      edgeUrlsAll.delete(u);
    }
    edgeUrlsMultiSite.clear();
  }
  if (toPurge.length > 0) purgeEdgeUrls(toPurge, ctx);
}

/** Invalidate all cached read responses (e.g. after backfill, purge, site create/delete). */
export function invalidateAllCache(db: object, ctx?: ExecutionContext): void {
  const dbTag = resolveDbTag(db);
  globalEpochs.set(dbTag, (globalEpochs.get(dbTag) ?? 0) + 1);
  multiSiteEpochs.set(dbTag, (multiSiteEpochs.get(dbTag) ?? 0) + 1);
  for (const [k, v] of memCache) {
    if (v.dbTag === dbTag) memCache.delete(k);
  }
  if (edgeUrlsAll.size > 0) {
    const urls = [...edgeUrlsAll];
    edgeUrlsAll.clear();
    edgeUrlsBySite.clear();
    edgeUrlsMultiSite.clear();
    purgeEdgeUrls(urls, ctx);
  }
}

/** Reset all cache state (intended strictly for unit tests). */
export function resetResponseCacheForTests(): void {
  memCache.clear();
  inFlight.clear();
  globalEpochs.clear();
  multiSiteEpochs.clear();
  siteEpochs.clear();
  edgeUrlsAll.clear();
  edgeUrlsBySite.clear();
  edgeUrlsMultiSite.clear();
}

export interface CachedJsonOptions {
  db: object;
  /** Mandatory auth/tenant scope key computed AFTER authentication & authorization. */
  scopeKey: string;
  /** Set for site-scoped routes so writes to this site invalidate only this site + multi-site views. */
  siteId?: string | null;
  /** Set true for cross-site summaries (street-summary, sites/summary, ranking). */
  isMultiSite?: boolean;
  /** Logical endpoint identifier (e.g. `console:overview`, `v1:breakdown`). */
  endpoint: string;
  /** Canonical sorted query parameter string. */
  queryKey: string;
  freshMs: number;
  staleMs: number;
  /** Use Cloudflare `caches.default` as a PoP-level tier-2 cache (default true). */
  useEdgeCache?: boolean;
  /** Real Cloudflare Zone origin (e.g. `new URL(request.url).origin`) used to
   *  construct `<origin>/__pvuv_cache/v1/<hash>` keys for `caches.default`. */
  cacheOrigin?: string | null;
  /** HTTP `Cache-Control` header returned to the client (default `private, no-store`). */
  cacheControl?: string;
  /** Optional Workers ExecutionContext for non-blocking SWR background refreshes. */
  ctx?: ExecutionContext;
  /** Bounded retries on transient D1 overload before serving stale / 503 (default 1). */
  maxRetries?: number;
  /** Override clock for deterministic unit testing. */
  now?: number;
  /** Async producer executed only on miss / revalidation. */
  compute: () => Promise<unknown>;
}

function buildJsonResponse(
  entry: Pick<CacheEntry, 'body' | 'status'>,
  cacheState: 'HIT' | 'EDGE-HIT' | 'MISS' | 'DEDUP' | 'STALE' | 'STALE-REVALIDATING',
  cacheControl: string,
): Response {
  return new Response(entry.body, {
    status: entry.status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cacheControl,
      'x-pvuv-cache': cacheState,
    },
  });
}

async function readEdgeEntry(
  edge: Cache,
  cacheUrl: string,
  dbTag: string,
  siteId: string | null,
  isMultiSite: boolean,
): Promise<CacheEntry | null> {
  try {
    const resp = await edge.match(new Request(cacheUrl));
    if (!resp) return null;
    const freshUntil = parseInt(resp.headers.get('x-pvuv-fresh-until') ?? '0', 10);
    const staleUntil = parseInt(resp.headers.get('x-pvuv-stale-until') ?? '0', 10);
    const storedAt = parseInt(resp.headers.get('x-pvuv-stored-at') ?? '0', 10);
    if (!Number.isFinite(freshUntil) || !Number.isFinite(staleUntil)) return null;
    const body = await resp.text();
    return { body, status: resp.status || 200, storedAt, freshUntil, staleUntil, dbTag, siteId, isMultiSite };
  } catch {
    return null;
  }
}

function writeEdgeEntry(
  edge: Cache,
  cacheUrl: string,
  entry: CacheEntry,
  staleMs: number,
  ctx?: ExecutionContext,
): void {
  const maxAgeSec = Math.max(5, Math.ceil(staleMs / 1000));
  const synthetic = new Response(entry.body, {
    status: entry.status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // Only inside our private synthetic `https://pvuv-cache.internal/...` namespace;
      // client responses ALWAYS carry `private, no-store` (or explicit public share header).
      'cache-control': `public, max-age=${maxAgeSec}`,
      'x-pvuv-stored-at': String(entry.storedAt),
      'x-pvuv-fresh-until': String(entry.freshUntil),
      'x-pvuv-stale-until': String(entry.staleUntil),
    },
  });
  trackEdgeUrl(cacheUrl, entry.siteId, entry.isMultiSite);
  const putPromise = edge.put(new Request(cacheUrl), synthetic).catch(() => {});
  if (ctx?.waitUntil) ctx.waitUntil(putPromise);
}

/**
 * Auth-isolated cached JSON response with:
 *   - Tier-1 isolate LRU cache
 *   - Tier-2 Cloudflare PoP `caches.default` (synthetic private namespace)
 *   - Single-Flight in-flight request deduplication
 *   - Stale-While-Revalidate (SWR) when `ctx` is present
 *   - Bounded transient D1 retry + Stale-on-503 graceful fallback
 */
export async function cachedJsonResponse(opts: CachedJsonOptions): Promise<Response> {
  if (!opts.scopeKey) {
    throw new Error('cachedJsonResponse requires a non-empty auth scopeKey');
  }
  const now = opts.now ?? Date.now();
  const dbTag = resolveDbTag(opts.db);
  const siteId = opts.siteId ?? null;
  const isMultiSite = !!opts.isMultiSite;
  const cacheControl = opts.cacheControl ?? 'private, no-store';
  const useEdge = opts.useEdgeCache !== false;
  const edge = useEdge ? getEdgeCache() : null;

  const ep = epochFor(dbTag, siteId, isMultiSite);
  const rawKey = `${dbTag}|${ep}|${opts.scopeKey}|${opts.endpoint}|${opts.queryKey}`;

  // Build real Zone-origin cache URL ONLY when Cloudflare Cache API is present
  // AND a valid routable Zone origin was supplied (non-Zone `.internal` URLs
  // are silently dropped by Cloudflare's `caches.default`).
  const zoneOrigin = normalizeZoneCacheOrigin(opts.cacheOrigin);
  let edgeUrl: string | null = null;
  if (edge && zoneOrigin) {
    const hash = await sha256Hex(rawKey);
    edgeUrl = `${zoneOrigin}/__pvuv_cache/v1/${hash}`;
  }

  // Helper that computes fresh data via single-flight + transient D1 retry
  const runCompute = (): { promise: Promise<CacheEntry>; deduped: boolean } => {
    const existingFlight = inFlight.get(rawKey);
    if (existingFlight) return { promise: existingFlight, deduped: true };

    const p = (async (): Promise<CacheEntry> => {
      const data = await withDbRetry(opts.compute, { maxRetries: opts.maxRetries ?? 1 });
      const ts = opts.now ?? Date.now();
      const entry: CacheEntry = {
        body: JSON.stringify(data),
        status: 200,
        storedAt: ts,
        freshUntil: ts + opts.freshMs,
        staleUntil: ts + opts.staleMs,
        dbTag,
        siteId,
        isMultiSite,
      };
      // Only write back if epoch has NOT been invalidated while we were in-flight
      if (epochFor(dbTag, siteId, isMultiSite) === ep) {
        setMemEntry(rawKey, entry);
        if (edge && edgeUrl) writeEdgeEntry(edge, edgeUrl, entry, opts.staleMs, opts.ctx);
      }
      return entry;
    })().finally(() => {
      if (inFlight.get(rawKey) === p) inFlight.delete(rawKey);
    });

    inFlight.set(rawKey, p);
    return { promise: p, deduped: false };
  };

  // 1. Tier-1 isolate LRU lookup
  let staleCandidate: CacheEntry | null = null;
  const memHit = memCache.get(rawKey);
  if (memHit) {
    if (now < memHit.freshUntil) {
      // Refresh LRU position
      memCache.delete(rawKey);
      memCache.set(rawKey, memHit);
      return buildJsonResponse(memHit, 'HIT', cacheControl);
    }
    if (now < memHit.staleUntil) {
      staleCandidate = memHit;
      // Non-blocking SWR when running in Cloudflare Workers with ExecutionContext
      if (opts.ctx?.waitUntil) {
        const { promise } = runCompute();
        opts.ctx.waitUntil(promise.catch(() => {}));
        return buildJsonResponse(memHit, 'STALE-REVALIDATING', cacheControl);
      }
    }
  }

  // 2. Tier-2 Cloudflare PoP edge cache lookup
  if (!staleCandidate && edge && edgeUrl) {
    const edgeHit = await readEdgeEntry(edge, edgeUrl, dbTag, siteId, isMultiSite);
    if (edgeHit) {
      setMemEntry(rawKey, edgeHit);
      if (now < edgeHit.freshUntil) {
        return buildJsonResponse(edgeHit, 'EDGE-HIT', cacheControl);
      }
      if (now < edgeHit.staleUntil) {
        staleCandidate = edgeHit;
        if (opts.ctx?.waitUntil) {
          const { promise } = runCompute();
          opts.ctx.waitUntil(promise.catch(() => {}));
          return buildJsonResponse(edgeHit, 'STALE-REVALIDATING', cacheControl);
        }
      }
    }
  }

  // 3. Cold miss or synchronous revalidation (Single-Flight + Retry + Stale-on-503)
  const { promise, deduped } = runCompute();
  try {
    const fresh = await promise;
    return buildJsonResponse(fresh, deduped ? 'DEDUP' : 'MISS', cacheControl);
  } catch (err) {
    // Graceful degradation on D1 overload: serve slightly stale cached data
    // instead of wiping the dashboard with HTTP 503.
    if (staleCandidate && isRetryableDbError(err)) {
      return buildJsonResponse(staleCandidate, 'STALE', cacheControl);
    }
    throw err;
  }
}
