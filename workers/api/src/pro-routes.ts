/**
 * Phase 6: Shared REST Route Handler for Pro Analytics Suite.
 * Mounted under `/v1` in workers/api and `/api` in workers/console so Console UI,
 * scoped agent keys, CLI, and external integrations share identical auth & logic.
 */

import {
  authenticateRequest, authorizeSiteCaller, recordAgentAudit, type AuthEnv,
} from './auth';
import {
  parsePeriod, siteTimezone, ApiError, FILTERABLE, type Filter,
} from './queries';
import {
  gscKeywordFusion, saveGscConnection, deleteGscConnection, syncSiteGsc, importGscData,
  listSegments, upsertSegment, deleteSegment, compareSegments,
  autoEventsAnalytics, formAbandonmentAnalytics,
  createExportStreamResponse, listBackupStatus, runSiteR2Backup,
  verifyFirstPartyProxy,
} from './pro-queries';
import { mintS2sKey } from '../../../shared/pro-config';
import { addDays, dayStr, localYMD } from '../../../shared/tz';

export interface ProRouteEnv extends AuthEnv {
  INGEST_HOST?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  BACKUP_BUCKET?: R2Bucket;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const v = await request.json();
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    throw new ApiError(400, 'bad json');
  }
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

export async function handleProRoutes(
  request: Request,
  env: ProRouteEnv,
  prefix: '/api' | '/v1',
  url: URL,
  now: number = Date.now(),
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith(prefix + '/sites/')) return null;
  const sub = path.slice(prefix.length);
  const db = env.DB;

  // -------------------------------------------------------------------------
  // 1. Google Search Console (GSC) routes: /sites/:id/gsc[/(connect|sync|import)]
  // -------------------------------------------------------------------------
  const gscMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/gsc(?:\/(connect|sync|import))?$/);
  if (gscMatch) {
    const [, siteId, action] = gscMatch;
    const caller = await authenticateRequest(request, env, now);

    if (request.method === 'GET' && !action) {
      await authorizeSiteCaller(db, caller, siteId, 'read');
      const tz = await siteTimezone(db, siteId);
      const period = parsePeriod(url.searchParams.get('period') ?? '30d', tz, now);
      const limit = parseInt(url.searchParams.get('limit') ?? '50', 10) || 50;
      const search = url.searchParams.get('q');
      return json(await gscKeywordFusion(db, siteId, period, { limit, search }));
    }
    if (action === 'connect' && request.method === 'POST') {
      await authorizeSiteCaller(db, caller, siteId, 'write_sites');
      const body = await readJsonBody(request);
      const conn = await saveGscConnection(
        db, env.HMAC_KEY, siteId, body as Parameters<typeof saveGscConnection>[3],
        { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET }, now,
      );
      await recordAgentAudit(db, caller, 'api:gsc_connect', siteId, `connected ${conn.property_url} (${conn.auth_type})`, 'ok', now);
      return json({ ok: true, connection: conn });
    }
    if (action === 'connect' && request.method === 'DELETE') {
      await authorizeSiteCaller(db, caller, siteId, 'write_sites');
      const clearData = url.searchParams.get('clear_data') === '1' || url.searchParams.get('clear_data') === 'true';
      const res = await deleteGscConnection(db, siteId, clearData);
      await recordAgentAudit(db, caller, 'api:gsc_disconnect', siteId, `disconnected GSC (clear_data=${clearData})`, 'ok', now);
      return json(res);
    }
    if (action === 'sync' && request.method === 'POST') {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body: Record<string, unknown> = await readJsonBody(request).catch(() => ({}));
      const days = typeof body.days === 'number' ? body.days : 7;
      const res = await syncSiteGsc(db, env.HMAC_KEY, siteId, { days }, fetch, now);
      await recordAgentAudit(db, caller, 'api:gsc_sync', siteId, `synced ${res.synced_rows} rows (${res.start_date}..${res.end_date})`, res.ok ? 'ok' : 'error', now);
      return json(res, res.ok ? 200 : 502);
    }
    if (action === 'import' && request.method === 'POST') {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request);
      const res = await importGscData(db, siteId, body as Parameters<typeof importGscData>[2], now);
      await recordAgentAudit(db, caller, 'api:gsc_import', siteId, `imported ${res.imported} GSC rows`, 'ok', now);
      return json(res, 201);
    }
    return json({ error: 'method not allowed' }, 405);
  }

  // -------------------------------------------------------------------------
  // 2. Saved Segments & Dual-Segment Comparison
  // -------------------------------------------------------------------------
  const segCmpMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/segments\/compare$/);
  if (segCmpMatch) {
    const siteId = segCmpMatch[1];
    const caller = await authenticateRequest(request, env, now);
    await authorizeSiteCaller(db, caller, siteId, 'read');
    const tz = await siteTimezone(db, siteId);
    let rawPeriod = url.searchParams.get('period');
    let aSpec = url.searchParams.get('a');
    let bSpec = url.searchParams.get('b');
    let metric = url.searchParams.get('metric') ?? 'uv';
    let interval = url.searchParams.get('interval') ?? 'day';
    if (request.method === 'POST') {
      const body = await readJsonBody(request);
      if (typeof body.period === 'string') rawPeriod = body.period;
      if (body.a !== undefined) aSpec = typeof body.a === 'string' ? body.a : JSON.stringify(body.a);
      if (body.b !== undefined) bSpec = typeof body.b === 'string' ? body.b : JSON.stringify(body.b);
      if (typeof body.metric === 'string') metric = body.metric;
      if (typeof body.interval === 'string') interval = body.interval;
    } else if (request.method !== 'GET') {
      return json({ error: 'method not allowed' }, 405);
    }
    const period = parsePeriod(rawPeriod ?? '30d', tz, now);
    return json(await compareSegments(db, siteId, period, aSpec, bSpec, { metric, interval }));
  }

  const segMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/segments(?:\/([A-Za-z0-9_-]{4,40}))?$/);
  if (segMatch) {
    const [, siteId, segId] = segMatch;
    const caller = await authenticateRequest(request, env, now);
    if (request.method === 'GET' && !segId) {
      await authorizeSiteCaller(db, caller, siteId, 'read');
      return json(await listSegments(db, siteId));
    }
    if (request.method === 'POST' && !segId) {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const body = await readJsonBody(request);
      const seg = await upsertSegment(db, siteId, body as Parameters<typeof upsertSegment>[2], now);
      await recordAgentAudit(db, caller, 'api:save_segment', siteId, `saved segment "${seg.name}"`, 'ok', now);
      return json(seg, 201);
    }
    if (request.method === 'DELETE' && segId) {
      await authorizeSiteCaller(db, caller, siteId, 'annotate');
      const res = await deleteSegment(db, siteId, segId);
      await recordAgentAudit(db, caller, 'api:delete_segment', siteId, `deleted segment ${segId}`, 'ok', now);
      return json(res);
    }
    return json({ error: 'method not allowed' }, 405);
  }

  // -------------------------------------------------------------------------
  // 3. Per-Site S2S API Keys (`/sites/:id/s2s-keys[/:keyId]`)
  // -------------------------------------------------------------------------
  const s2sKeyMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/s2s-keys(?:\/([A-Za-z0-9_-]{4,40}))?$/);
  if (s2sKeyMatch) {
    const [, siteId, keyId] = s2sKeyMatch;
    const caller = await authenticateRequest(request, env, now);
    if (request.method === 'GET' && !keyId) {
      await authorizeSiteCaller(db, caller, siteId, 'read');
      try {
        const rows = await db.prepare(
          `SELECT id, site_id, name, key_prefix, last_used_at, revoked_at, created_at
           FROM site_s2s_keys WHERE site_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 50`,
        ).bind(siteId).all();
        const ingestHost = env.INGEST_HOST || url.hostname.replace(/^(www|console|analytics|api)\./, 'in.');
        return json({
          keys: rows.results,
          endpoint: `https://${ingestHost}/v1/s2s/event`,
          batch_endpoint: `https://${ingestHost}/v1/s2s/events`,
        });
      } catch {
        return json({ keys: [] });
      }
    }
    if (request.method === 'POST' && !keyId) {
      await authorizeSiteCaller(db, caller, siteId, 'write_sites');
      const body: Record<string, unknown> = await readJsonBody(request).catch(() => ({}));
      const minted = await mintS2sKey({
        siteId,
        name: typeof body.name === 'string' ? body.name : 'Server S2S Key',
        now,
      });
      await db.prepare(
        `INSERT INTO site_s2s_keys (id, site_id, name, key_prefix, key_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(minted.row.id, minted.row.site_id, minted.row.name, minted.row.key_prefix, minted.row.key_hash, minted.row.created_at).run();
      await recordAgentAudit(db, caller, 'api:create_s2s_key', siteId, `created S2S key "${minted.row.name}" (${minted.row.key_prefix}…)`, 'ok', now);
      return json({ key: minted.plaintext, ...minted.publicView }, 201);
    }
    if (request.method === 'DELETE' && keyId) {
      await authorizeSiteCaller(db, caller, siteId, 'write_sites');
      const r = await db.prepare(
        'UPDATE site_s2s_keys SET revoked_at = ? WHERE id = ? AND site_id = ? AND revoked_at IS NULL',
      ).bind(now, keyId, siteId).run();
      await recordAgentAudit(db, caller, 'api:revoke_s2s_key', siteId, `revoked S2S key ${keyId}`, 'ok', now);
      return json({ ok: true, revoked: r.meta.changes ?? 0 });
    }
    return json({ error: 'method not allowed' }, 405);
  }

  // -------------------------------------------------------------------------
  // 4. Auto-Events (Outbound, Downloads, Site Search) & Form Abandonment
  // -------------------------------------------------------------------------
  const autoMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/(auto_events|forms)$/);
  if (autoMatch && request.method === 'GET') {
    const [, siteId, kind] = autoMatch;
    const caller = await authenticateRequest(request, env, now);
    await authorizeSiteCaller(db, caller, siteId, 'read');
    const tz = await siteTimezone(db, siteId);
    const period = parsePeriod(url.searchParams.get('period') ?? '30d', tz, now);
    const filters = parseFilters(url.searchParams.get('filters'));
    if (kind === 'auto_events') {
      const limit = parseInt(url.searchParams.get('limit') ?? '25', 10) || 25;
      return json(await autoEventsAnalytics(db, siteId, period, filters, limit));
    }
    return json(await formAbandonmentAnalytics(db, siteId, period, filters));
  }

  // -------------------------------------------------------------------------
  // 5. First-Party Anti-AdBlocker Proxy Connectivity Verifier
  // -------------------------------------------------------------------------
  const proxyMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/proxy-check$/);
  if (proxyMatch && request.method === 'POST') {
    const siteId = proxyMatch[1];
    const caller = await authenticateRequest(request, env, now);
    await authorizeSiteCaller(db, caller, siteId, 'read');
    const body = await readJsonBody(request);
    const proxyBase = String(body.proxy_base ?? body.url ?? '').trim();
    return json(await verifyFirstPartyProxy(proxyBase));
  }

  // -------------------------------------------------------------------------
  // 6. Streaming Data Export & R2 Auto-Backup Status / Run
  // -------------------------------------------------------------------------
  const exportMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/export$/);
  if (exportMatch && request.method === 'GET') {
    const siteId = exportMatch[1];
    const caller = await authenticateRequest(request, env, now);
    await authorizeSiteCaller(db, caller, siteId, 'read');
    const tz = await siteTimezone(db, siteId);
    const period = parsePeriod(url.searchParams.get('period') ?? '30d', tz, now);
    const dataset = url.searchParams.get('dataset') ?? 'events';
    const format = url.searchParams.get('format') ?? 'csv';
    return createExportStreamResponse(db, siteId, period, dataset, format);
  }

  const backupMatch = sub.match(/^\/sites\/([A-Za-z0-9_-]{3,24})\/backups(?:\/(run))?$/);
  if (backupMatch) {
    const [, siteId, action] = backupMatch;
    const caller = await authenticateRequest(request, env, now);
    if (request.method === 'GET' && !action) {
      await authorizeSiteCaller(db, caller, siteId, 'read');
      return json(await listBackupStatus(db, siteId, Boolean(env.BACKUP_BUCKET)));
    }
    if (request.method === 'POST' && action === 'run') {
      await authorizeSiteCaller(db, caller, siteId, 'write_sites');
      const body: Record<string, unknown> = await readJsonBody(request).catch(() => ({}));
      const today = localYMD(now, 'UTC');
      const y = addDays(today.y, today.m0, today.d, -1);
      const day = typeof body.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.day)
        ? body.day
        : dayStr(y.y, y.m0, y.d);
      const res = await runSiteR2Backup(db, env.BACKUP_BUCKET, siteId, day, now);
      return json(res, res.r2_configured ? (res.ok ? 200 : 500) : 200);
    }
    return json({ error: 'method not allowed' }, 405);
  }

  return null;
}
