/**
 * Phase 6: Server-Side Events (S2S) Ingest API (`POST /v1/s2s/event` & `POST /v1/s2s/events`).
 *
 * Bypasses browser AdBlockers completely for mission-critical backend events
 * (AI generation success/failure, signups, email verification, renewals/refunds).
 *
 * Authentication (`Authorization: Bearer <token>` or `x-pvuv-key: <token>`):
 *   1. Per-site S2S API key (`pvuv_s2s_...` in `site_s2s_keys`)
 *   2. Scoped Agent API key (`pvuv_ak_...` in `agent_api_keys`)
 *   3. Legacy personal API token (`pvuv_...` in `api_tokens`)
 *   4. Optional deployment master `API_TOKEN`
 *
 * Every accepted event is marked `source_channel = 's2s'`, `score_stage = 's2s'`,
 * `verdict = 'clean'`, `bot_score = 0` so backend events never hit bot false positives.
 */

import { MAX_REQUEST_EVENTS, type EventRow } from '../../../shared/events';
import { hmacSign, uuid } from '../../../shared/ids';
import { sha256Hex, looksLikeAgentKey, parseSiteIdsJson, canAccessSite } from '../../../shared/agent-keys';
import { bearerFrom, hashToken, looksLikeApiToken } from '../../../shared/tokens';
import { looksLikeS2sKey } from '../../../shared/pro-config';
import { normalizeCurrency, toUsd } from '../../../shared/revenue';
import { canonicalSource } from '../../../shared/source';
import { hashIP, parseUA, parseEventUrl, refDomain } from './enrich';

export interface S2sEnv {
  DB: D1Database;
  INGEST_QUEUE: Queue<EventRow>;
  HMAC_KEY: string;
  API_TOKEN?: string;
}

export interface S2sCaller {
  kind: 's2s_key' | 'agent_key' | 'legacy_token' | 'master';
  ownerId: string | null;
  boundSiteId: string | null;   // non-null for per-site S2S keys
  allowedSiteIds: string[] | null;
  keyId: string;
}

const S2S_CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, x-pvuv-key',
  'access-control-max-age': '86400',
};

const MAX_S2S_BODY_BYTES = 128 * 1024;
const MAX_PROPS_BYTES = 4096;
/** Allow async retry/backfill up to 7 days in the past and 5 min in the future. */
const MAX_PAST_MS = 7 * 86_400_000;
const MAX_FUTURE_MS = 5 * 60_000;

function s2sJson(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...S2S_CORS, 'content-type': 'application/json' },
  });
}

function tokenFromRequest(request: Request): string | null {
  const b = bearerFrom(request);
  if (b) return b;
  const xk = request.headers.get('x-pvuv-key')?.trim();
  return xk || null;
}

export async function authenticateS2s(
  request: Request,
  env: S2sEnv,
  now: number = Date.now(),
): Promise<S2sCaller | null> {
  const token = tokenFromRequest(request);
  if (!token) return null;

  // 1. Per-site S2S key (`pvuv_s2s_...`)
  if (looksLikeS2sKey(token)) {
    const keyHash = await sha256Hex(token);
    try {
      const row = await env.DB
        .prepare('SELECT id, site_id, revoked_at FROM site_s2s_keys WHERE key_hash = ?')
        .bind(keyHash)
        .first<{ id: string; site_id: string; revoked_at: number | null }>();
      if (!row || row.revoked_at != null) return null;
      await env.DB.prepare('UPDATE site_s2s_keys SET last_used_at = ? WHERE id = ?').bind(now, row.id).run().catch(() => {});
      return {
        kind: 's2s_key',
        ownerId: null,
        boundSiteId: row.site_id,
        allowedSiteIds: [row.site_id],
        keyId: row.id,
      };
    } catch {
      return null;
    }
  }

  // 2. Scoped Agent API key (`pvuv_ak_...`)
  if (looksLikeAgentKey(token)) {
    const keyHash = await sha256Hex(token);
    try {
      const row = await env.DB
        .prepare('SELECT id, owner_id, site_ids_json, expires_at, revoked_at FROM agent_api_keys WHERE key_hash = ?')
        .bind(keyHash)
        .first<{ id: string; owner_id: string; site_ids_json: string | null; expires_at: number | null; revoked_at: number | null }>();
      if (!row || row.revoked_at != null) return null;
      if (row.expires_at != null && row.expires_at <= now) return null;
      await env.DB.prepare('UPDATE agent_api_keys SET last_used_at = ? WHERE id = ?').bind(now, row.id).run().catch(() => {});
      return {
        kind: 'agent_key',
        ownerId: row.owner_id,
        boundSiteId: null,
        allowedSiteIds: parseSiteIdsJson(row.site_ids_json),
        keyId: row.id,
      };
    } catch {
      return null;
    }
  }

  // 3. Legacy personal API token (`pvuv_...`)
  if (looksLikeApiToken(token)) {
    const hash = await hashToken(env.HMAC_KEY, token);
    try {
      const row = await env.DB
        .prepare('SELECT token_id, owner_id, site_id, revoked_at FROM api_tokens WHERE token_hash = ?')
        .bind(hash)
        .first<{ token_id: string; owner_id: string; site_id: string | null; revoked_at: number | null }>();
      if (row && !row.revoked_at) {
        await env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE token_id = ?').bind(now, row.token_id).run().catch(() => {});
        return {
          kind: 'legacy_token',
          ownerId: row.owner_id,
          boundSiteId: null,
          allowedSiteIds: row.site_id ? [row.site_id] : null,
          keyId: row.token_id,
        };
      }
    } catch { /* fall through to master token check */ }
  }

  // 4. Master API_TOKEN
  if (env.API_TOKEN) {
    const [a, b] = await Promise.all([hmacSign(env.HMAC_KEY, token), hmacSign(env.HMAC_KEY, env.API_TOKEN)]);
    if (a === b) {
      return {
        kind: 'master',
        ownerId: null,
        boundSiteId: null,
        allowedSiteIds: null,
        keyId: 'master_token',
      };
    }
  }
  return null;
}

function parseTimestamp(raw: unknown, now: number): number {
  let ts = now;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    ts = raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  } else if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) ts = n < 1e12 ? Math.round(n * 1000) : Math.round(n);
    else {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) ts = parsed;
    }
  }
  if (ts < now - MAX_PAST_MS || ts > now + MAX_FUTURE_MS) return now;
  return ts;
}

function str(v: unknown, max: number): string | null {
  if (v === undefined || v === null || v === '') return null;
  return String(v).trim().slice(0, max) || null;
}

export interface S2sIncomingEvent {
  site_id?: string;
  event_name?: string;
  event?: string;
  path?: string;
  url?: string;
  vid?: string;
  visitor_id?: string;
  sid?: string;
  session_id?: string;
  external_user_id?: string;
  user_id?: string;
  uid?: string;
  properties?: Record<string, unknown>;
  props?: Record<string, unknown>;
  revenue?: number;
  amount?: number;
  currency?: string;
  order_id?: string;
  orderId?: string;
  product?: string;
  timestamp?: number | string;
  ts?: number | string;
  ip?: string;
  ua?: string;
  user_agent?: string;
  country?: string;
  region?: string;
  city?: string;
  referrer?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  release?: string;
}

interface SiteMeta {
  site_id: string;
  owner_id: string;
  status: string;
  primary_domain: string;
}

async function loadSiteMeta(db: D1Database, siteId: string): Promise<SiteMeta | null> {
  const row = await db
    .prepare('SELECT site_id, owner_id, status, allowed_domains FROM sites WHERE site_id = ? AND deleted_at IS NULL')
    .bind(siteId)
    .first<{ site_id: string; owner_id: string; status: string; allowed_domains: string }>();
  if (!row || row.status !== 'active') return null;
  let primary = 's2s.local';
  try {
    const arr = JSON.parse(row.allowed_domains) as string[];
    if (Array.isArray(arr) && arr[0]) primary = String(arr[0]).toLowerCase();
  } catch { /* keep fallback */ }
  return { site_id: row.site_id, owner_id: row.owner_id, status: row.status, primary_domain: primary };
}

export async function handleS2sIngest(
  request: Request,
  env: S2sEnv,
  isBatch: boolean,
  now: number = Date.now(),
): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: S2S_CORS });
  if (request.method !== 'POST') return s2sJson({ error: 'method not allowed' }, 405);
  if (!env.HMAC_KEY) return s2sJson({ error: 'server misconfigured: missing HMAC_KEY' }, 500);

  const caller = await authenticateS2s(request, env, now);
  if (!caller) return s2sJson({ error: 'unauthorized: valid S2S key or scoped agent key required' }, 401);

  const advLen = parseInt(request.headers.get('content-length') ?? '0', 10);
  if (advLen > MAX_S2S_BODY_BYTES) return s2sJson({ error: 'payload too large' }, 413);
  const text = await request.text();
  if (text.length > MAX_S2S_BODY_BYTES) return s2sJson({ error: 'payload too large' }, 413);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return s2sJson({ error: 'invalid JSON body' }, 400);
  }

  let items: S2sIncomingEvent[];
  let defaultSiteId: string | undefined;
  if (isBatch) {
    if (Array.isArray(parsed)) {
      items = parsed as S2sIncomingEvent[];
    } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { events?: unknown }).events)) {
      const obj = parsed as { site_id?: string; events: S2sIncomingEvent[] };
      defaultSiteId = typeof obj.site_id === 'string' ? obj.site_id.trim() : undefined;
      items = obj.events;
    } else {
      return s2sJson({ error: 'batch payload must be an array or { events: [...] }' }, 400);
    }
  } else {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return s2sJson({ error: 'event payload must be a JSON object' }, 400);
    }
    items = [parsed as S2sIncomingEvent];
  }

  if (items.length === 0) return s2sJson({ ok: true, accepted: 0, eids: [], source_channel: 's2s' }, 200);
  if (items.length > MAX_REQUEST_EVENTS) {
    return s2sJson({ error: `max ${MAX_REQUEST_EVENTS} events per S2S batch` }, 400);
  }

  const siteCache = new Map<string, SiteMeta | null>();
  const rows: EventRow[] = [];
  const errors: Array<{ index: number; error: string }> = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== 'object') {
      errors.push({ index: i, error: 'invalid event object' });
      continue;
    }

    const siteId = str(item.site_id ?? defaultSiteId ?? caller.boundSiteId, 24);
    if (!siteId || !/^[A-Za-z0-9_-]{3,24}$/.test(siteId)) {
      errors.push({ index: i, error: 'site_id required' });
      continue;
    }
    if (!canAccessSite(caller.allowedSiteIds, siteId)) {
      return s2sJson({ error: `key not authorized for site ${siteId}` }, 403);
    }

    let meta = siteCache.get(siteId);
    if (meta === undefined) {
      meta = await loadSiteMeta(env.DB, siteId);
      siteCache.set(siteId, meta);
    }
    if (!meta) {
      errors.push({ index: i, error: `unknown or inactive site ${siteId}` });
      continue;
    }
    if (caller.ownerId !== null && meta.owner_id !== caller.ownerId) {
      return s2sJson({ error: `forbidden for site ${siteId}` }, 403);
    }

    const eventName = str(item.event_name ?? item.event, 64);
    if (!eventName || /^(page_leave|page_pulse)$/.test(eventName)) {
      errors.push({ index: i, error: 'valid event_name required' });
      continue;
    }

    const ts = parseTimestamp(item.timestamp ?? item.ts, now);
    const dayKey = new Date(ts).toISOString().slice(0, 10).replace(/-/g, '');
    const externalUid = str(item.external_user_id ?? item.user_id ?? item.uid, 128);
    let vid = str(item.vid ?? item.visitor_id, 64);
    if (!vid) {
      vid = externalUid
        ? 's2s_' + (await hmacSign(env.HMAC_KEY, `s2s_uid|${siteId}|${externalUid}`)).slice(0, 20)
        : 's2s_' + uuid().slice(0, 24);
    }
    const sid = str(item.sid ?? item.session_id, 64) || `s2s_${vid.slice(0, 16)}_${dayKey}`;

    const rawPath = str(item.path, 1024) || '/';
    const normPath = rawPath.startsWith('/') ? rawPath : '/' + rawPath;
    const rawUrl = str(item.url, 2048) || `https://${meta.primary_domain}${normPath}`;
    const urlInfo = parseEventUrl(rawUrl) ?? {
      hostname: meta.primary_domain,
      path: normPath,
      utm: { utm_source: null, utm_medium: null, utm_campaign: null, utm_term: null, utm_content: null },
      click_id: null,
      click_id_type: null,
      extra_params: null,
    };

    const propsObj: Record<string, unknown> = {
      ...(item.props && typeof item.props === 'object' ? item.props : {}),
      ...(item.properties && typeof item.properties === 'object' ? item.properties : {}),
    };
    const rawRev = typeof item.revenue === 'number' ? item.revenue
      : typeof item.amount === 'number' ? item.amount
        : typeof propsObj.revenue === 'number' ? propsObj.revenue
          : typeof propsObj.amount === 'number' ? propsObj.amount
            : null;
    const revenue = rawRev !== null && Number.isFinite(rawRev) && rawRev > 0 && rawRev <= 10_000_000
      ? Math.round(rawRev * 100) / 100 : null;
    const currency = revenue !== null
      ? normalizeCurrency(item.currency ?? propsObj.currency)
      : (typeof (item.currency ?? propsObj.currency) === 'string' ? normalizeCurrency(item.currency ?? propsObj.currency) : null);
    const revenue_usd = revenue !== null ? toUsd(revenue, currency || 'USD') : null;

    const oid = str(item.order_id ?? item.orderId ?? propsObj.order_id ?? propsObj.orderId, 128);
    if (oid) propsObj.order_id = oid;
    const prod = str(item.product ?? propsObj.product, 120);
    if (prod) propsObj.product = prod;
    propsObj._s2s = 1;

    let propsJson: string | null = null;
    try {
      const s = JSON.stringify(propsObj);
      propsJson = s.length <= MAX_PROPS_BYTES ? s : JSON.stringify({ _s2s: 1, ...(oid ? { order_id: oid } : {}) });
    } catch {
      propsJson = '{"_s2s":1}';
    }

    const ipStr = str(item.ip, 64);
    const { ip_hash, ip24_hash } = await hashIP(env.HMAC_KEY, ipStr);
    const uaStr = str(item.ua ?? item.user_agent, 512);
    const parsedUa = uaStr ? parseUA(uaStr) : null;
    // Never misclassify server-side API calls as crawler/bot
    const browser = parsedUa && !parsedUa.isCrawler ? parsedUa.browser : 'S2S';
    const os = parsedUa && !parsedUa.isCrawler ? parsedUa.os : 'Server';
    const deviceType = parsedUa && !parsedUa.isCrawler ? parsedUa.device_type : 'desktop';

    const country = str(item.country, 2)?.toUpperCase() ?? null;
    const region = str(item.region, 64);
    const city = str(item.city, 64);
    const referrer = str(item.referrer, 2048);
    const ref_domain = canonicalSource(refDomain(referrer ?? undefined));
    const utm_source = str(item.utm_source, 255) ?? urlInfo.utm.utm_source;
    const utm_medium = str(item.utm_medium, 255) ?? urlInfo.utm.utm_medium;
    const utm_campaign = str(item.utm_campaign, 255) ?? urlInfo.utm.utm_campaign;
    const utm_term = str(item.utm_term, 255) ?? urlInfo.utm.utm_term;
    const utm_content = str(item.utm_content, 255) ?? urlInfo.utm.utm_content;

    // Dedup key includes index or order_id so simultaneous S2S events for distinct orders never collide
    const dedupSeed = `s2s|${siteId}|${vid}|${sid}|${eventName}|${urlInfo.path}|${ts}|${oid || i}`;
    const eid = (await hmacSign(env.HMAC_KEY, dedupSeed)).slice(0, 32);

    rows.push({
      eid,
      site_id: siteId,
      event: eventName,
      visitor_id: vid,
      session_id: sid,
      user_id: externalUid,
      url: rawUrl,
      hostname: urlInfo.hostname,
      path: urlInfo.path.slice(0, 1024),
      referrer,
      ref_domain,
      utm_source,
      utm_medium,
      utm_campaign,
      utm_term,
      utm_content,
      click_id: urlInfo.click_id,
      click_id_type: urlInfo.click_id_type,
      extra_params: urlInfo.extra_params,
      country,
      region,
      city,
      browser,
      os,
      device_type: deviceType,
      screen_w: null,
      screen_h: null,
      lang: null,
      ip_hash,
      ip24_hash,
      asn: null,
      asn_type: 'unknown',
      fp_hash: null,
      duration_ms: null,
      scroll_depth: null,
      had_interaction: 1,
      had_pointer: 1,
      revenue,
      revenue_usd,
      currency,
      props: propsJson,
      ft_source: utm_source,
      ft_medium: utm_medium,
      ft_campaign: utm_campaign,
      ft_referrer: referrer,
      bot_score: 0,
      verdict: 'clean',
      bot_flags: 0,
      score_stage: 's2s',
      bot_category: null,
      lcp_ms: null,
      cls: null,
      inp_ms: null,
      fcp_ms: null,
      ttfb_ms: null,
      err_count: null,
      rage_count: null,
      dead_count: null,
      quick_back_count: null,
      tls_fp: null,
      tcp_rtt: null,
      http_protocol: 'S2S',
      http_status: null,
      release: str(item.release, 64),
      experiment: null,
      variant: null,
      source_channel: 's2s',
      ts,
      created_at: now,
    });
  }

  if (rows.length === 0) {
    return s2sJson({ ok: false, error: errors[0]?.error || 'no valid events', errors }, 400);
  }

  try {
    await env.INGEST_QUEUE.sendBatch(rows.map((body) => ({ body })));
  } catch (err) {
    console.error('s2s queue send failed', err);
    return s2sJson({ error: 'queue unavailable' }, 503);
  }

  return s2sJson({
    ok: true,
    accepted: rows.length,
    rejected: errors.length,
    eids: rows.map((r) => r.eid),
    source_channel: 's2s',
    ...(errors.length ? { errors } : {}),
  }, 202);
}
