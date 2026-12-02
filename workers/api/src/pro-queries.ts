/**
 * Phase 6: Pro Analytics Suite — Core Query & Operations Layer.
 *
 * Shared by workers/api, workers/console, Remote MCP, and workers/cron:
 *   1. Google Search Console (GSC) connection, sync, CSV/JSON import &
 *      Keyword ↔ Conversion Fusion (+ Striking-Distance Pos 4–15 Opportunities)
 *   2. Saved Segments CRUD & Dual-Segment Side-by-Side Comparison (KPIs,
 *      dual time-series, retention & returning share)
 *   3. Ultra-Light Auto Events Analytics ($outbound, $download, $site_search)
 *   4. Opt-in Anonymous Form Abandonment Funnel ($form_abandon / form_start / form_submit)
 *   5. Streaming CSV / NDJSON Data Export + Optional R2 Auto-Backup Snapshots
 *   6. Built-in First-Party Anti-AdBlocker Proxy Connectivity Verifier
 */

import {
  overview, timeseries, eventTables, unionOver, evFilter, seFilter,
  ApiError, FILTERABLE, type Period, type Filter,
} from './queries';
import { RESERVED_EVENTS_SQL } from '../../../shared/events';
import {
  encryptGscCreds, decryptGscCreds, getGoogleAccessToken,
  fetchGscSearchAnalytics, normalizeGscPagePath, parseGscImport,
  type GscMetricInput, type GscStoredCreds,
} from '../../../shared/gsc';
import {
  STARTER_SEGMENT_PRESETS, validateProxyBaseUrl,
  type SavedSegmentView,
} from '../../../shared/pro-config';
import { addDays, dayStr, localYMD } from '../../../shared/tz';

function randId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return `${prefix}_${s}`;
}

function round(n: number, digits = 2): number {
  const m = 10 ** digits;
  return Math.round(n * m) / m;
}

function deltaPct(a: number | null, b: number | null): number | null {
  if (a == null || b == null) return null;
  if (b === 0) return a === 0 ? 0 : 100;
  return round(((a - b) / Math.abs(b)) * 100, 1);
}

// ===========================================================================
// 1. GOOGLE SEARCH CONSOLE (GSC) — CONNECTION, SYNC, IMPORT & KEYWORD FUSION
// ===========================================================================

export interface GscConnectionPublic {
  connected: boolean;
  property_url: string | null;
  auth_type: 'service_account' | 'oauth' | 'csv' | null;
  client_email: string | null;
  status: string;
  last_synced_at: number | null;
  last_sync_rows: number;
  last_error: string | null;
  total_rows: number;
}

export async function getGscConnectionStatus(db: D1Database, siteId: string): Promise<GscConnectionPublic> {
  try {
    const [conn, cnt] = await Promise.all([
      db.prepare(
        `SELECT property_url, auth_type, client_email, status, last_synced_at, last_sync_rows, last_error
         FROM gsc_connections WHERE site_id = ?`,
      ).bind(siteId).first<{
        property_url: string;
        auth_type: 'service_account' | 'oauth' | 'csv';
        client_email: string | null;
        status: string;
        last_synced_at: number | null;
        last_sync_rows: number;
        last_error: string | null;
      }>(),
      db.prepare('SELECT COUNT(*) AS n FROM gsc_daily_metrics WHERE site_id = ?')
        .bind(siteId).first<{ n: number }>(),
    ]);
    const total_rows = Number(cnt?.n ?? 0);
    if (!conn) {
      return {
        connected: total_rows > 0,
        property_url: null,
        auth_type: total_rows > 0 ? 'csv' : null,
        client_email: null,
        status: total_rows > 0 ? 'csv_only' : 'disconnected',
        last_synced_at: null,
        last_sync_rows: 0,
        last_error: null,
        total_rows,
      };
    }
    return {
      connected: true,
      property_url: conn.property_url,
      auth_type: conn.auth_type,
      client_email: conn.client_email,
      status: conn.status,
      last_synced_at: conn.last_synced_at,
      last_sync_rows: Number(conn.last_sync_rows ?? 0),
      last_error: conn.last_error,
      total_rows,
    };
  } catch {
    return {
      connected: false,
      property_url: null,
      auth_type: null,
      client_email: null,
      status: 'disconnected',
      last_synced_at: null,
      last_sync_rows: 0,
      last_error: null,
      total_rows: 0,
    };
  }
}

export async function saveGscConnection(
  db: D1Database,
  hmacSecret: string,
  siteId: string,
  input: {
    property_url?: string;
    auth_type?: string;
    service_account_json?: string | Record<string, unknown>;
    oauth?: { client_id?: string; client_secret?: string; refresh_token?: string; account_email?: string };
  },
  fallbackOAuth?: { clientId?: string; clientSecret?: string },
  now: number = Date.now(),
): Promise<GscConnectionPublic> {
  const propertyUrl = String(input.property_url ?? '').trim().slice(0, 300);
  if (!propertyUrl || (!propertyUrl.startsWith('sc-domain:') && !propertyUrl.startsWith('https://') && !propertyUrl.startsWith('http://'))) {
    throw new ApiError(400, 'property_url must look like sc-domain:example.com or https://example.com/');
  }

  const mode = String(input.auth_type || (input.service_account_json ? 'service_account' : input.oauth?.refresh_token ? 'oauth' : 'csv'));
  let creds: GscStoredCreds | null = null;
  let clientEmail: string | null = null;
  let authType: 'service_account' | 'oauth' | 'csv' = 'csv';

  if (mode === 'service_account') {
    let sa: Record<string, unknown>;
    if (typeof input.service_account_json === 'string') {
      try { sa = JSON.parse(input.service_account_json); } catch { throw new ApiError(400, 'invalid service account JSON'); }
    } else if (input.service_account_json && typeof input.service_account_json === 'object') {
      sa = input.service_account_json;
    } else {
      throw new ApiError(400, 'service_account_json is required');
    }
    const email = String(sa.client_email ?? '').trim();
    const pk = String(sa.private_key ?? '').trim();
    if (!email || !pk || !pk.includes('PRIVATE KEY')) {
      throw new ApiError(400, 'service account JSON must include client_email and private_key');
    }
    creds = {
      type: 'service_account',
      client_email: email,
      private_key: pk,
      token_uri: typeof sa.token_uri === 'string' && sa.token_uri ? sa.token_uri : undefined,
    };
    clientEmail = email;
    authType = 'service_account';
  } else if (mode === 'oauth') {
    const refreshToken = String(input.oauth?.refresh_token ?? '').trim();
    const clientId = String(input.oauth?.client_id || fallbackOAuth?.clientId || '').trim();
    const clientSecret = String(input.oauth?.client_secret || fallbackOAuth?.clientSecret || '').trim();
    if (!refreshToken || !clientId || !clientSecret) {
      throw new ApiError(400, 'OAuth requires refresh_token, client_id, and client_secret');
    }
    creds = {
      type: 'oauth',
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      account_email: input.oauth?.account_email ? String(input.oauth.account_email).trim().slice(0, 120) : undefined,
    };
    clientEmail = creds.account_email || 'Google OAuth';
    authType = 'oauth';
  }

  const credentialsEnc = creds ? await encryptGscCreds(hmacSecret, creds) : null;
  const status = authType === 'csv' ? 'csv_only' : 'connected';

  await db.prepare(`
    INSERT INTO gsc_connections (
      site_id, property_url, auth_type, credentials_enc, client_email,
      status, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
    ON CONFLICT(site_id) DO UPDATE SET
      property_url = excluded.property_url,
      auth_type = excluded.auth_type,
      credentials_enc = COALESCE(excluded.credentials_enc, gsc_connections.credentials_enc),
      client_email = COALESCE(excluded.client_email, gsc_connections.client_email),
      status = excluded.status,
      last_error = NULL,
      updated_at = excluded.updated_at
  `).bind(siteId, propertyUrl, authType, credentialsEnc, clientEmail, status, now, now).run();

  return getGscConnectionStatus(db, siteId);
}

export async function deleteGscConnection(db: D1Database, siteId: string, clearData = false): Promise<{ ok: boolean }> {
  const stmts = [db.prepare('DELETE FROM gsc_connections WHERE site_id = ?').bind(siteId)];
  if (clearData) stmts.push(db.prepare('DELETE FROM gsc_daily_metrics WHERE site_id = ?').bind(siteId));
  await db.batch(stmts);
  return { ok: true };
}

export async function upsertGscMetrics(
  db: D1Database,
  siteId: string,
  rows: readonly GscMetricInput[],
  now: number = Date.now(),
): Promise<number> {
  if (rows.length === 0) return 0;
  const CHUNK = 80;
  let written = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK);
    const stmts = slice.map((r) => db.prepare(`
      INSERT INTO gsc_daily_metrics (
        site_id, date, query, page, country, device,
        clicks, impressions, ctr, position, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(site_id, date, query, page, country, device) DO UPDATE SET
        clicks = excluded.clicks,
        impressions = excluded.impressions,
        ctr = excluded.ctr,
        position = excluded.position,
        updated_at = excluded.updated_at
    `).bind(
      siteId, r.date, r.query, normalizeGscPagePath(r.page),
      r.country || '', r.device || '',
      r.clicks, r.impressions, r.ctr, r.position, now,
    ));
    await db.batch(stmts);
    written += slice.length;
  }
  return written;
}

export async function importGscData(
  db: D1Database,
  siteId: string,
  input: { csv?: string; rows?: unknown[]; default_date?: string; property_url?: string },
  now: number = Date.now(),
): Promise<{ ok: boolean; imported: number; connection: GscConnectionPublic }> {
  const rows = parseGscImport(input, new Date(now).toISOString().slice(0, 10));
  if (rows.length === 0) {
    throw new ApiError(400, 'no valid GSC rows recognized (expected CSV with query/page/clicks/impressions/position or JSON rows array)');
  }
  const imported = await upsertGscMetrics(db, siteId, rows, now);
  const existing = await db.prepare('SELECT site_id FROM gsc_connections WHERE site_id = ?').bind(siteId).first();
  if (!existing) {
    await db.prepare(`
      INSERT INTO gsc_connections (site_id, property_url, auth_type, status, last_synced_at, last_sync_rows, created_at, updated_at)
      VALUES (?, ?, 'csv', 'csv_only', ?, ?, ?, ?)
    `).bind(siteId, String(input.property_url || 'csv-import').slice(0, 200), now, imported, now, now).run();
  } else {
    await db.prepare(`
      UPDATE gsc_connections SET last_synced_at = ?, last_sync_rows = ?, last_error = NULL, updated_at = ? WHERE site_id = ?
    `).bind(now, imported, now, siteId).run();
  }
  return { ok: true, imported, connection: await getGscConnectionStatus(db, siteId) };
}

export async function syncSiteGsc(
  db: D1Database,
  hmacSecret: string,
  siteId: string,
  opts: { days?: number } = {},
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<{ ok: boolean; synced_rows: number; start_date: string; end_date: string; error?: string }> {
  const conn = await db.prepare(
    'SELECT property_url, auth_type, credentials_enc FROM gsc_connections WHERE site_id = ?',
  ).bind(siteId).first<{ property_url: string; auth_type: string; credentials_enc: string | null }>();
  if (!conn) throw new ApiError(404, 'GSC is not connected for this site');
  if (conn.auth_type === 'csv' || !conn.credentials_enc) {
    throw new ApiError(400, 'this site is in CSV/JSON import mode — configure a Google Service Account or OAuth token for automatic sync');
  }

  const creds = await decryptGscCreds(hmacSecret, conn.credentials_enc);
  if (!creds) {
    await db.prepare("UPDATE gsc_connections SET status = 'error', last_error = ?, updated_at = ? WHERE site_id = ?")
      .bind('failed to decrypt stored credentials', now, siteId).run();
    throw new ApiError(500, 'failed to decrypt GSC credentials');
  }

  const days = Math.min(Math.max(Math.round(opts.days ?? 7), 1), 28);
  const today = localYMD(now, 'UTC');
  const endYmd = addDays(today.y, today.m0, today.d, -1);
  const startYmd = addDays(today.y, today.m0, today.d, -days);
  const startDate = dayStr(startYmd.y, startYmd.m0, startYmd.d);
  const endDate = dayStr(endYmd.y, endYmd.m0, endYmd.d);

  try {
    const token = await getGoogleAccessToken(creds, fetchImpl, Math.floor(now / 1000));
    const metrics = await fetchGscSearchAnalytics(token, conn.property_url, startDate, endDate, fetchImpl);
    const synced = await upsertGscMetrics(db, siteId, metrics, now);
    await db.prepare(`
      UPDATE gsc_connections
      SET status = 'connected', last_synced_at = ?, last_sync_rows = ?, last_error = NULL, updated_at = ?
      WHERE site_id = ?
    `).bind(now, synced, now, siteId).run();
    return { ok: true, synced_rows: synced, start_date: startDate, end_date: endDate };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    await db.prepare(`
      UPDATE gsc_connections SET status = 'error', last_error = ?, updated_at = ? WHERE site_id = ?
    `).bind(msg, now, siteId).run();
    return { ok: false, synced_rows: 0, start_date: startDate, end_date: endDate, error: msg };
  }
}

interface LandingBehavior {
  path: string;
  sessions: number;
  visitors: number;
  bounce_rate: number | null;
  avg_duration_ms: number | null;
  conversions: number;
  conversion_rate: number;
  revenue_usd: number;
  rpv: number;
}

async function landingPageBehaviorMap(db: D1Database, siteId: string, period: Period): Promise<Map<string, LandingBehavior>> {
  const map = new Map<string, LandingBehavior>();
  const sessRows = await db.prepare(`
    SELECT entry_page,
           COUNT(*) AS sessions,
           COUNT(DISTINCT visitor_id) AS visitors,
           ROUND(AVG(CASE WHEN is_bounce = 1 THEN 1.0 ELSE 0.0 END), 4) AS bounce_rate,
           CAST(AVG(duration_ms) AS INTEGER) AS avg_duration_ms
    FROM sessions
    WHERE site_id = ? AND started_at >= ? AND started_at < ? AND verdict NOT IN ('bot','crawler') AND entry_page IS NOT NULL
    GROUP BY entry_page
  `).bind(siteId, period.startTs, period.endTs).all<{
    entry_page: string; sessions: number; visitors: number; bounce_rate: number | null; avg_duration_ms: number | null;
  }>();

  for (const r of sessRows.results) {
    const p = normalizeGscPagePath(r.entry_page);
    const cur = map.get(p);
    if (!cur) {
      map.set(p, {
        path: p,
        sessions: Number(r.sessions || 0),
        visitors: Number(r.visitors || 0),
        bounce_rate: r.bounce_rate == null ? null : Number(r.bounce_rate),
        avg_duration_ms: r.avg_duration_ms == null ? null : Number(r.avg_duration_ms),
        conversions: 0,
        conversion_rate: 0,
        revenue_usd: 0,
        rpv: 0,
      });
    } else {
      const totS = cur.sessions + Number(r.sessions || 0);
      cur.bounce_rate = totS > 0
        ? round((((cur.bounce_rate ?? 0) * cur.sessions) + ((Number(r.bounce_rate ?? 0)) * Number(r.sessions || 0))) / totS, 4)
        : cur.bounce_rate;
      cur.sessions = totS;
      cur.visitors += Number(r.visitors || 0);
    }
  }

  // Conversions attributed to each session's landing page
  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length > 0) {
    const u = unionOver(tables, 'session_id', siteId, period.startTs, period.endTs,
      `event NOT IN (${RESERVED_EVENTS_SQL}) AND verdict NOT IN ('bot','crawler')`);
    const convRows = await db.prepare(`
      SELECT s.entry_page, COUNT(*) AS convs
      FROM (${u.sql}) e
      JOIN sessions s ON s.site_id = ? AND s.session_id = e.session_id
      WHERE s.entry_page IS NOT NULL
      GROUP BY s.entry_page
    `).bind(...u.binds, siteId).all<{ entry_page: string; convs: number }>();
    for (const c of convRows.results) {
      const p = normalizeGscPagePath(c.entry_page);
      const cur = map.get(p);
      if (cur) cur.conversions += Number(c.convs || 0);
    }
  }

  // Revenue attributed to landing_page
  try {
    const revRows = await db.prepare(`
      SELECT landing_page, COALESCE(SUM(amount_usd), 0) AS rev
      FROM revenue_events
      WHERE site_id = ? AND ts >= ? AND ts < ? AND landing_page IS NOT NULL
      GROUP BY landing_page
    `).bind(siteId, period.startTs, period.endTs).all<{ landing_page: string; rev: number }>();
    for (const rv of revRows.results) {
      const p = normalizeGscPagePath(rv.landing_page);
      const cur = map.get(p);
      if (cur) cur.revenue_usd = round(cur.revenue_usd + Number(rv.rev || 0), 2);
    }
  } catch { /* pre-0023 fallback */ }

  for (const item of map.values()) {
    item.conversion_rate = item.visitors > 0 ? round(item.conversions / item.visitors, 4) : 0;
    item.rpv = item.visitors > 0 ? round(item.revenue_usd / item.visitors, 2) : 0;
  }
  return map;
}

export async function gscKeywordFusion(
  db: D1Database,
  siteId: string,
  period: Period,
  opts: { limit?: number; search?: string | null } = {},
) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 5), 200);
  const connection = await getGscConnectionStatus(db, siteId);

  let rawRows: Array<{
    query: string; page: string; clicks: number; impressions: number; weighted_pos: number;
  }> = [];
  try {
    const search = (opts.search || '').trim();
    const whereSearch = search ? ' AND (query LIKE ? OR page LIKE ?)' : '';
    const binds: unknown[] = [siteId, period.start, period.end];
    if (search) binds.push(`%${search}%`, `%${search}%`);
    const res = await db.prepare(`
      SELECT query, page,
             SUM(clicks) AS clicks,
             SUM(impressions) AS impressions,
             SUM(position * CASE WHEN impressions > 0 THEN impressions ELSE 1 END) AS weighted_pos
      FROM gsc_daily_metrics
      WHERE site_id = ? AND date >= ? AND date <= ?${whereSearch}
      GROUP BY query, page
      ORDER BY impressions DESC, clicks DESC
      LIMIT 2000
    `).bind(...binds).all<{
      query: string; page: string; clicks: number; impressions: number; weighted_pos: number;
    }>();
    rawRows = res.results;
  } catch {
    rawRows = [];
  }

  const landingMap = await landingPageBehaviorMap(db, siteId, period);

  // Aggregate by query (keeping primary landing page with highest impressions) and by page
  const byQuery = new Map<string, {
    query: string; primary_page: string; primary_imp: number;
    clicks: number; impressions: number; weighted_pos: number; pages: Set<string>;
  }>();
  const byPage = new Map<string, {
    page: string; clicks: number; impressions: number; weighted_pos: number;
    queries: Set<string>; top_query: string; top_query_imp: number;
  }>();

  let totalClicks = 0, totalImpressions = 0, totalWeightedPos = 0;

  for (const r of rawRows) {
    const clicks = Number(r.clicks || 0);
    const imp = Number(r.impressions || 0);
    const wPos = Number(r.weighted_pos || 0);
    const normPage = normalizeGscPagePath(r.page);
    totalClicks += clicks;
    totalImpressions += imp;
    totalWeightedPos += wPos;

    let qAcc = byQuery.get(r.query);
    if (!qAcc) {
      qAcc = { query: r.query, primary_page: normPage, primary_imp: imp, clicks: 0, impressions: 0, weighted_pos: 0, pages: new Set() };
      byQuery.set(r.query, qAcc);
    }
    qAcc.clicks += clicks;
    qAcc.impressions += imp;
    qAcc.weighted_pos += wPos;
    qAcc.pages.add(normPage);
    if (imp > qAcc.primary_imp) {
      qAcc.primary_page = normPage;
      qAcc.primary_imp = imp;
    }

    let pAcc = byPage.get(normPage);
    if (!pAcc) {
      pAcc = { page: normPage, clicks: 0, impressions: 0, weighted_pos: 0, queries: new Set(), top_query: r.query, top_query_imp: imp };
      byPage.set(normPage, pAcc);
    }
    pAcc.clicks += clicks;
    pAcc.impressions += imp;
    pAcc.weighted_pos += wPos;
    pAcc.queries.add(r.query);
    if (imp > pAcc.top_query_imp) {
      pAcc.top_query = r.query;
      pAcc.top_query_imp = imp;
    }
  }

  const queries = [...byQuery.values()].map((q) => {
    const denom = q.impressions > 0 ? q.impressions : 1;
    const position = round(q.weighted_pos / denom, 2);
    const ctr = q.impressions > 0 ? round(q.clicks / q.impressions, 4) : 0;
    const beh = landingMap.get(q.primary_page);
    const realVisitors = beh?.visitors ?? 0;
    const bounceRate = beh?.bounce_rate ?? null;
    const conversions = beh?.conversions ?? 0;
    const convRate = beh?.conversion_rate ?? 0;
    const revenueUsd = beh?.revenue_usd ?? 0;
    const rpv = beh?.rpv ?? 0;

    // Striking-distance opportunity score (Position 4–15)
    let opportunityScore = 0;
    let estimatedExtraClicks = 0;
    let opportunityReason = '';
    if (position >= 4 && position <= 15 && q.impressions > 0 && q.query !== '(page total)') {
      const impScore = Math.min(40, Math.log10(q.impressions + 1) * 14);
      const proxScore = ((16 - position) / 12) * 25; // closer to pos 4 scores higher
      const targetCtr = 0.16; // expected CTR at top 2–3
      const ctrGap = Math.max(0, targetCtr - ctr);
      const ctrScore = Math.min(15, ctrGap * 100);
      const convBonus = Math.min(20, (conversions > 0 ? 10 : 0) + (rpv > 0 ? 6 : 0) + (bounceRate != null && bounceRate < 0.55 ? 4 : 0));
      opportunityScore = Math.min(100, Math.round(impScore + proxScore + ctrScore + convBonus));
      estimatedExtraClicks = Math.max(1, Math.round(q.impressions * ctrGap));
      const parts = [`Pos ${position.toFixed(1)}`, `${q.impressions} imp`];
      if (conversions > 0) parts.push(`${conversions} conv (${(convRate * 100).toFixed(1)}%)`);
      if (rpv > 0) parts.push(`RPV $${rpv.toFixed(2)}`);
      else if (bounceRate != null && bounceRate < 0.55) parts.push(`low bounce ${(bounceRate * 100).toFixed(0)}%`);
      opportunityReason = parts.join(' · ');
    }

    return {
      query: q.query,
      landing_page: q.primary_page,
      pages_count: q.pages.size,
      clicks: q.clicks,
      impressions: q.impressions,
      ctr,
      position,
      real_visitors: realVisitors,
      bounce_rate: bounceRate,
      avg_duration_ms: beh?.avg_duration_ms ?? null,
      conversions,
      conversion_rate: convRate,
      revenue_usd: revenueUsd,
      rpv,
      is_opportunity: opportunityScore > 0,
      opportunity_score: opportunityScore,
      estimated_extra_clicks: estimatedExtraClicks,
      opportunity_reason: opportunityReason,
    };
  });

  const opportunities = queries
    .filter((q) => q.is_opportunity)
    .sort((a, b) => b.opportunity_score - a.opportunity_score || b.impressions - a.impressions)
    .slice(0, 25);

  const sortedQueries = [...queries]
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
    .slice(0, limit);

  const pages = [...byPage.values()]
    .map((p) => {
      const denom = p.impressions > 0 ? p.impressions : 1;
      const position = round(p.weighted_pos / denom, 2);
      const ctr = p.impressions > 0 ? round(p.clicks / p.impressions, 4) : 0;
      const beh = landingMap.get(p.page);
      return {
        page: p.page,
        top_query: p.top_query,
        query_count: p.queries.size,
        clicks: p.clicks,
        impressions: p.impressions,
        ctr,
        position,
        real_visitors: beh?.visitors ?? 0,
        bounce_rate: beh?.bounce_rate ?? null,
        avg_duration_ms: beh?.avg_duration_ms ?? null,
        conversions: beh?.conversions ?? 0,
        conversion_rate: beh?.conversion_rate ?? 0,
        revenue_usd: beh?.revenue_usd ?? 0,
        rpv: beh?.rpv ?? 0,
      };
    })
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
    .slice(0, limit);

  return {
    period: { start: period.start, end: period.end },
    connection,
    summary: {
      total_clicks: totalClicks,
      total_impressions: totalImpressions,
      avg_ctr: totalImpressions > 0 ? round(totalClicks / totalImpressions, 4) : 0,
      avg_position: totalImpressions > 0 ? round(totalWeightedPos / totalImpressions, 2) : 0,
      unique_queries: byQuery.size,
      unique_pages: byPage.size,
      opportunities_count: opportunities.length,
    },
    opportunities,
    queries: sortedQueries,
    pages,
  };
}

// ===========================================================================
// 2. SAVED SEGMENTS & DUAL-SEGMENT SIDE-BY-SIDE COMPARISON
// ===========================================================================

function sanitizeFilters(raw: unknown): Filter[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((f) => f && typeof f === 'object' && typeof (f as Filter).dim === 'string' && typeof (f as Filter).value === 'string' && FILTERABLE.has((f as Filter).dim))
    .slice(0, 8)
    .map((f) => {
      const item = f as Filter;
      const op: 'include' | 'exclude' = item.op === 'exclude' ? 'exclude' : 'include';
      const values = Array.isArray(item.values)
        ? item.values.filter((v): v is string => typeof v === 'string').slice(0, 20)
        : undefined;
      return values && values.length ? { dim: item.dim, value: item.value, values, op } : { dim: item.dim, value: item.value, op };
    });
}

export async function listSegments(db: D1Database, siteId: string): Promise<{
  segments: SavedSegmentView[];
  presets: readonly SavedSegmentView[];
}> {
  let segments: SavedSegmentView[] = [];
  try {
    const rows = await db.prepare(
      `SELECT id, site_id, name, description, filters_json, color, created_at, updated_at
       FROM saved_segments WHERE site_id = ? ORDER BY created_at DESC LIMIT 60`,
    ).bind(siteId).all<{
      id: string; site_id: string; name: string; description: string | null;
      filters_json: string; color: string; created_at: number; updated_at: number;
    }>();
    segments = rows.results.map((r) => {
      let filters: Filter[] = [];
      try { filters = sanitizeFilters(JSON.parse(r.filters_json)); } catch { filters = []; }
      return {
        id: r.id,
        site_id: r.site_id,
        name: r.name,
        description: r.description || '',
        filters,
        color: r.color || '#2563eb',
        is_preset: false,
        created_at: r.created_at,
        updated_at: r.updated_at,
      };
    });
  } catch {
    segments = [];
  }
  return { segments, presets: STARTER_SEGMENT_PRESETS };
}

export async function upsertSegment(
  db: D1Database,
  siteId: string,
  input: { id?: string; name?: string; description?: string; filters?: unknown; color?: string },
  now: number = Date.now(),
): Promise<SavedSegmentView> {
  const name = String(input.name ?? '').trim().slice(0, 80);
  if (!name) throw new ApiError(400, 'segment name is required');
  const filters = sanitizeFilters(input.filters);
  if (filters.length === 0) throw new ApiError(400, 'at least one valid filter is required');
  const description = String(input.description ?? '').trim().slice(0, 200);
  const rawColor = String(input.color ?? '#2563eb').trim();
  const color = /^#[0-9a-fA-F]{3,8}$/.test(rawColor) ? rawColor : '#2563eb';
  const id = typeof input.id === 'string' && /^seg_[A-Za-z0-9_-]{4,32}$/.test(input.id)
    ? input.id
    : randId('seg');

  await db.prepare(`
    INSERT INTO saved_segments (id, site_id, name, description, filters_json, color, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      filters_json = excluded.filters_json,
      color = excluded.color,
      updated_at = excluded.updated_at
  `).bind(id, siteId, name, description, JSON.stringify(filters), color, now, now).run();

  return { id, site_id: siteId, name, description, filters, color, is_preset: false, created_at: now, updated_at: now };
}

export async function deleteSegment(db: D1Database, siteId: string, segId: string): Promise<{ ok: boolean }> {
  await db.prepare('DELETE FROM saved_segments WHERE site_id = ? AND id = ?').bind(siteId, segId).run();
  return { ok: true };
}

export interface ResolvedSegment {
  id: string;
  name: string;
  color: string;
  filters: Filter[];
}

export async function resolveSegmentSpec(
  db: D1Database,
  siteId: string,
  raw: string | null | undefined,
  fallbackLabel: string,
  fallbackColor: string,
): Promise<ResolvedSegment> {
  const s = (raw || '').trim();
  if (!s || s === 'all') {
    return { id: 'all', name: 'All Visitors', color: fallbackColor, filters: [] };
  }
  const preset = STARTER_SEGMENT_PRESETS.find((p) => p.id === s);
  if (preset) {
    return { id: preset.id, name: preset.name, color: preset.color, filters: sanitizeFilters(preset.filters) };
  }
  if (/^seg_[A-Za-z0-9_-]{4,32}$/.test(s)) {
    const row = await db.prepare('SELECT id, name, filters_json, color FROM saved_segments WHERE site_id = ? AND id = ?')
      .bind(siteId, s).first<{ id: string; name: string; filters_json: string; color: string }>();
    if (!row) throw new ApiError(404, `segment not found: ${s}`);
    let filters: Filter[] = [];
    try { filters = sanitizeFilters(JSON.parse(row.filters_json)); } catch { filters = []; }
    return { id: row.id, name: row.name, color: row.color || fallbackColor, filters };
  }
  // Inline JSON Filter[] or { name, filters, color }
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed)) {
      return { id: 'inline', name: fallbackLabel, color: fallbackColor, filters: sanitizeFilters(parsed) };
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as { id?: string; name?: string; color?: string; filters?: unknown };
      return {
        id: obj.id || 'inline',
        name: String(obj.name || fallbackLabel).slice(0, 80),
        color: typeof obj.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(obj.color) ? obj.color : fallbackColor,
        filters: sanitizeFilters(obj.filters),
      };
    }
  } catch { /* fall through */ }
  throw new ApiError(400, `invalid segment specifier: ${s.slice(0, 60)}`);
}

async function segmentRetentionSummary(
  db: D1Database,
  siteId: string,
  period: Period,
  filters: Filter[],
): Promise<{ returning_share: number; d1_retention: number | null; d7_retention: number | null }> {
  const sf = seFilter(filters, undefined, { siteId, startTs: period.startTs, endTs: period.endTs });
  // Identify distinct clean visitors in this segment during period
  const visRows = await db.prepare(`
    SELECT visitor_id, COUNT(*) AS sess_in_period, MIN(started_at) AS first_in_period
    FROM sessions
    WHERE site_id = ? AND started_at >= ? AND started_at < ? AND verdict NOT IN ('bot','crawler')${sf.sql ? ` AND ${sf.sql}` : ''}
    GROUP BY visitor_id
    LIMIT 5000
  `).bind(siteId, period.startTs, period.endTs, ...sf.binds).all<{
    visitor_id: string; sess_in_period: number; first_in_period: number;
  }>();

  if (visRows.results.length === 0) {
    return { returning_share: 0, d1_retention: null, d7_retention: null };
  }

  const vids = visRows.results.map((r) => r.visitor_id);
  const vidSet = new Set(vids);

  // Returning share: visitors who have >=2 lifetime sessions
  const multiRows = await db.prepare(`
    SELECT visitor_id, COUNT(*) AS tot FROM sessions
    WHERE site_id = ? AND verdict NOT IN ('bot','crawler')
    GROUP BY visitor_id HAVING COUNT(*) >= 2
  `).bind(siteId).all<{ visitor_id: string; tot: number }>();
  const returningSet = new Set(multiRows.results.map((r) => r.visitor_id));
  let returningCount = 0;
  for (const v of vids) if (returningSet.has(v)) returningCount++;
  const returningShare = round(returningCount / vids.length, 4);

  // Compute D1 & D7 retention across matched visitors using session timestamps
  const allSess = await db.prepare(`
    SELECT visitor_id, started_at FROM sessions
    WHERE site_id = ? AND started_at >= ? AND started_at < ? AND verdict NOT IN ('bot','crawler')
    ORDER BY started_at ASC LIMIT 20000
  `).bind(siteId, period.startTs, period.endTs + 8 * 86_400_000).all<{ visitor_id: string; started_at: number }>();

  const daysByVid = new Map<string, Set<string>>();
  for (const s of allSess.results) {
    if (!vidSet.has(s.visitor_id)) continue;
    const d = localYMD(s.started_at, period.tz);
    const key = dayStr(d.y, d.m0, d.d);
    let set = daysByVid.get(s.visitor_id);
    if (!set) { set = new Set(); daysByVid.set(s.visitor_id, set); }
    set.add(key);
  }

  let d1Den = 0, d1Num = 0, d7Den = 0, d7Num = 0;
  const nowDay = localYMD(period.now, period.tz);
  const nowDayStr = dayStr(nowDay.y, nowDay.m0, nowDay.d);

  for (const [, set] of daysByVid) {
    const sorted = [...set].sort();
    if (!sorted.length) continue;
    const [y, m, d] = sorted[0].split('-').map(Number);
    const d1 = addDays(y, m - 1, d, 1);
    const d1Str = dayStr(d1.y, d1.m0, d1.d);
    if (d1Str <= nowDayStr) {
      d1Den++;
      if (set.has(d1Str)) d1Num++;
    }
    const d7 = addDays(y, m - 1, d, 7);
    const d7Str = dayStr(d7.y, d7.m0, d7.d);
    if (d7Str <= nowDayStr) {
      d7Den++;
      if (set.has(d7Str)) d7Num++;
    }
  }

  return {
    returning_share: returningShare,
    d1_retention: d1Den > 0 ? round(d1Num / d1Den, 4) : null,
    d7_retention: d7Den > 0 ? round(d7Num / d7Den, 4) : null,
  };
}

export async function compareSegments(
  db: D1Database,
  siteId: string,
  period: Period,
  segARaw: string | null,
  segBRaw: string | null,
  opts: { metric?: string; interval?: string } = {},
) {
  const [segA, segB] = await Promise.all([
    resolveSegmentSpec(db, siteId, segARaw, 'Segment A', '#2563eb'),
    resolveSegmentSpec(db, siteId, segBRaw, 'Segment B', '#10b981'),
  ]);
  const metric = opts.metric || 'uv';
  const interval = opts.interval || 'day';

  const [ovA, ovB, tsA, tsB, retA, retB] = await Promise.all([
    overview(db, siteId, period, segA.filters, false),
    overview(db, siteId, period, segB.filters, false),
    timeseries(db, siteId, metric, period, interval, segA.filters, false),
    timeseries(db, siteId, metric, period, interval, segB.filters, false),
    segmentRetentionSummary(db, siteId, period, segA.filters),
    segmentRetentionSummary(db, siteId, period, segB.filters),
  ]);

  const enrichKpis = (ov: typeof ovA, ret: typeof retA) => {
    const cleanUv = Number(ov.uv_clean || ov.uv || 0);
    const convs = Number(ov.conversions || 0);
    const rev = Number(ov.revenue || 0);
    return {
      uv: Number(ov.uv || 0),
      uv_clean: cleanUv,
      pv: Number(ov.pv || 0),
      sessions: Number(ov.sessions || 0),
      bounce_rate: ov.bounce_rate,
      avg_duration_ms: ov.avg_duration_ms,
      visit_duration_ms: ov.visit_duration_ms,
      conversions: convs,
      conversion_rate: cleanUv > 0 ? round(convs / cleanUv, 4) : 0,
      revenue: rev,
      rpv: cleanUv > 0 ? round(rev / cleanUv, 2) : 0,
      returning_share: ret.returning_share,
      d1_retention: ret.d1_retention,
      d7_retention: ret.d7_retention,
    };
  };

  const kpiA = enrichKpis(ovA, retA);
  const kpiB = enrichKpis(ovB, retB);

  const series = (tsA.points || []).map((pt, idx) => ({
    label: pt.label,
    day: (pt as { day?: string }).day,
    status: pt.status,
    a: pt.value ?? 0,
    b: tsB.points?.[idx]?.value ?? 0,
  }));

  return {
    period: { start: period.start, end: period.end },
    metric,
    interval,
    segment_a: { ...segA, kpis: kpiA },
    segment_b: { ...segB, kpis: kpiB },
    deltas: {
      uv: deltaPct(kpiA.uv, kpiB.uv),
      pv: deltaPct(kpiA.pv, kpiB.pv),
      sessions: deltaPct(kpiA.sessions, kpiB.sessions),
      bounce_rate: deltaPct(kpiA.bounce_rate, kpiB.bounce_rate),
      avg_duration_ms: deltaPct(kpiA.avg_duration_ms, kpiB.avg_duration_ms),
      visit_duration_ms: deltaPct(kpiA.visit_duration_ms, kpiB.visit_duration_ms),
      conversion_rate: deltaPct(kpiA.conversion_rate, kpiB.conversion_rate),
      rpv: deltaPct(kpiA.rpv, kpiB.rpv),
      returning_share: deltaPct(kpiA.returning_share, kpiB.returning_share),
      d7_retention: deltaPct(kpiA.d7_retention, kpiB.d7_retention),
    },
    series,
  };
}

// ===========================================================================
// 3. ULTRA-LIGHT AUTO EVENTS ($outbound, $download, $site_search)
// ===========================================================================

export async function autoEventsAnalytics(
  db: D1Database,
  siteId: string,
  period: Period,
  filters: Filter[] = [],
  limit = 25,
) {
  const cap = Math.min(Math.max(limit, 5), 100);
  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length === 0) {
    return {
      period: { start: period.start, end: period.end },
      summary: {
        outbound_clicks: 0, outbound_targets: 0,
        downloads: 0, download_files: 0,
        searches: 0, unique_queries: 0, zero_result_searches: 0,
      },
      outbound: [],
      downloads: [],
      site_search: [],
    };
  }

  const ef = evFilter(filters, undefined, { siteId, startTs: period.startTs, endTs: period.endTs });
  const u = unionOver(
    tables, 'event, visitor_id, path, props', siteId, period.startTs, period.endTs,
    `event IN ('$outbound', 'outbound_click', '$download', '$site_search') AND verdict NOT IN ('bot','crawler')${ef.sql ? ` AND ${ef.sql}` : ''}`,
    ef.binds,
  );
  const res = await db.prepare(`SELECT event, visitor_id, path, props FROM (${u.sql}) LIMIT 25000`)
    .bind(...u.binds).all<{ event: string; visitor_id: string; path: string; props: string | null }>();

  const outMap = new Map<string, { target: string; host: string; clicks: number; vids: Set<string> }>();
  const dlMap = new Map<string, { file: string; ext: string; host: string; downloads: number; vids: Set<string> }>();
  const srchMap = new Map<string, { query: string; searches: number; vids: Set<string>; zero_results: number }>();

  let totalOut = 0, totalDl = 0, totalSrch = 0, totalZero = 0;

  for (const r of res.results) {
    if (!r.props) continue;
    let p: Record<string, unknown>;
    try { p = JSON.parse(r.props) as Record<string, unknown>; } catch { continue; }

    if (r.event === '$outbound' || r.event === 'outbound_click') {
      const href = String(p.href || '').trim();
      if (!href) continue;
      const target = href.replace(/^https?:\/\//i, '').slice(0, 120);
      const host = (typeof p.host === 'string' && p.host ? p.host : target.split('/')[0]).toLowerCase();
      totalOut++;
      let acc = outMap.get(target);
      if (!acc) { acc = { target, host, clicks: 0, vids: new Set() }; outMap.set(target, acc); }
      acc.clicks++;
      acc.vids.add(r.visitor_id);
    } else if (r.event === '$download') {
      const file = String(p.file || '').trim().slice(0, 120);
      if (!file) continue;
      const ext = (typeof p.ext === 'string' && p.ext ? p.ext : file.split('.').pop() || '').toLowerCase();
      const host = typeof p.host === 'string' ? p.host : '';
      totalDl++;
      let acc = dlMap.get(file);
      if (!acc) { acc = { file, ext, host, downloads: 0, vids: new Set() }; dlMap.set(file, acc); }
      acc.downloads++;
      acc.vids.add(r.visitor_id);
    } else if (r.event === '$site_search') {
      const q = String(p.q ?? p.query ?? '').trim().toLowerCase().slice(0, 80);
      if (!q) continue;
      const isZero = p.results === 0 || p.zero === true || p.zero === 1;
      totalSrch++;
      if (isZero) totalZero++;
      let acc = srchMap.get(q);
      if (!acc) { acc = { query: q, searches: 0, vids: new Set(), zero_results: 0 }; srchMap.set(q, acc); }
      acc.searches++;
      acc.vids.add(r.visitor_id);
      if (isZero) acc.zero_results++;
    }
  }

  return {
    period: { start: period.start, end: period.end },
    summary: {
      outbound_clicks: totalOut,
      outbound_targets: outMap.size,
      downloads: totalDl,
      download_files: dlMap.size,
      searches: totalSrch,
      unique_queries: srchMap.size,
      zero_result_searches: totalZero,
    },
    outbound: [...outMap.values()]
      .map((a) => ({ target: a.target, host: a.host, clicks: a.clicks, visitors: a.vids.size }))
      .sort((a, b) => b.clicks - a.clicks)
      .slice(0, cap),
    downloads: [...dlMap.values()]
      .map((a) => ({ file: a.file, ext: a.ext, host: a.host, downloads: a.downloads, visitors: a.vids.size }))
      .sort((a, b) => b.downloads - a.downloads)
      .slice(0, cap),
    site_search: [...srchMap.values()]
      .map((a) => ({
        query: a.query,
        searches: a.searches,
        visitors: a.vids.size,
        zero_results: a.zero_results,
        zero_result_rate: a.searches > 0 ? round(a.zero_results / a.searches, 4) : 0,
      }))
      .sort((a, b) => b.searches - a.searches)
      .slice(0, cap),
  };
}

// ===========================================================================
// 4. OPT-IN ANONYMOUS FORM ABANDONMENT ANALYTICS
// ===========================================================================

export async function formAbandonmentAnalytics(
  db: D1Database,
  siteId: string,
  period: Period,
  filters: Filter[] = [],
) {
  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length === 0) {
    return {
      period: { start: period.start, end: period.end },
      summary: { total_forms: 0, total_starts: 0, total_submits: 0, total_abandons: 0, completion_rate: 0 },
      forms: [],
    };
  }

  const ef = evFilter(filters, undefined, { siteId, startTs: period.startTs, endTs: period.endTs });
  const u = unionOver(
    tables, 'event, visitor_id, session_id, path, props', siteId, period.startTs, period.endTs,
    `event IN ('form_start', 'form_submit', '$form_abandon') AND verdict NOT IN ('bot','crawler')${ef.sql ? ` AND ${ef.sql}` : ''}`,
    ef.binds,
  );
  const res = await db.prepare(`SELECT event, visitor_id, session_id, path, props FROM (${u.sql}) LIMIT 20000`)
    .bind(...u.binds).all<{ event: string; visitor_id: string; session_id: string; path: string; props: string | null }>();

  interface FieldAcc { field: string; focuses: number; blurs: number; abandons_last: number }
  interface FormAcc {
    form: string; path: string; starts: number; submits: number; explicit_abandons: number;
    vids: Set<string>; fields: Map<string, FieldAcc>;
  }
  const map = new Map<string, FormAcc>();

  const getForm = (form: string, path: string): FormAcc => {
    let acc = map.get(form);
    if (!acc) {
      acc = { form, path, starts: 0, submits: 0, explicit_abandons: 0, vids: new Set(), fields: new Map() };
      map.set(form, acc);
    }
    return acc;
  };
  const getField = (acc: FormAcc, name: string): FieldAcc => {
    let f = acc.fields.get(name);
    if (!f) { f = { field: name, focuses: 0, blurs: 0, abandons_last: 0 }; acc.fields.set(name, f); }
    return f;
  };

  for (const r of res.results) {
    let p: Record<string, unknown> = {};
    if (r.props) { try { p = JSON.parse(r.props) as Record<string, unknown>; } catch { p = {}; } }
    const formName = String(p.form || `form@${r.path}`).slice(0, 64);
    const acc = getForm(formName, r.path);
    acc.vids.add(r.visitor_id);

    if (r.event === 'form_start') {
      acc.starts++;
    } else if (r.event === 'form_submit') {
      acc.submits++;
    } else if (r.event === '$form_abandon') {
      acc.explicit_abandons++;
      const last = typeof p.last === 'string' && p.last.trim() ? p.last.trim().slice(0, 40) : '';
      if (last) getField(acc, last).abandons_last++;
    }

    if (p.fields && typeof p.fields === 'object') {
      for (const [k, v] of Object.entries(p.fields as Record<string, unknown>)) {
        const n = Number(v);
        if (k && Number.isFinite(n) && n > 0) getField(acc, k.slice(0, 40)).focuses += Math.min(Math.round(n), 500);
      }
    }
    if (p.blurs && typeof p.blurs === 'object') {
      for (const [k, v] of Object.entries(p.blurs as Record<string, unknown>)) {
        const n = Number(v);
        if (k && Number.isFinite(n) && n > 0) getField(acc, k.slice(0, 40)).blurs += Math.min(Math.round(n), 500);
      }
    }
  }

  let totalStarts = 0, totalSubmits = 0, totalAbandons = 0;
  const forms = [...map.values()].map((acc) => {
    const starts = Math.max(acc.starts, acc.submits + acc.explicit_abandons);
    const abandons = Math.max(acc.explicit_abandons, Math.max(0, starts - acc.submits));
    const completionRate = starts > 0 ? round(Math.min(1, acc.submits / starts), 4) : 0;
    const abandonRate = starts > 0 ? round(Math.min(1, abandons / starts), 4) : 0;
    totalStarts += starts;
    totalSubmits += acc.submits;
    totalAbandons += abandons;

    const totalLastAbandons = [...acc.fields.values()].reduce((s, f) => s + f.abandons_last, 0) || 1;
    const fields = [...acc.fields.values()]
      .map((f) => ({
        field: f.field,
        focuses: f.focuses,
        blurs: f.blurs,
        abandons_last_touched: f.abandons_last,
        dropoff_share: f.abandons_last > 0 ? round(f.abandons_last / totalLastAbandons, 4) : 0,
      }))
      .sort((a, b) => b.abandons_last_touched - a.abandons_last_touched || b.focuses - a.focuses);

    const topDrop = fields.find((f) => f.abandons_last_touched > 0)?.field ?? null;
    return {
      form: acc.form,
      path: acc.path,
      visitors: acc.vids.size,
      starts,
      submits: acc.submits,
      abandons,
      completion_rate: completionRate,
      abandon_rate: abandonRate,
      top_dropoff_field: topDrop,
      fields,
    };
  }).sort((a, b) => b.starts - a.starts);

  return {
    period: { start: period.start, end: period.end },
    summary: {
      total_forms: forms.length,
      total_starts: totalStarts,
      total_submits: totalSubmits,
      total_abandons: totalAbandons,
      completion_rate: totalStarts > 0 ? round(Math.min(1, totalSubmits / totalStarts), 4) : 0,
    },
    forms,
  };
}

// ===========================================================================
// 5. STREAMING DATA EXPORT (CSV / NDJSON) & R2 AUTO-BACKUP SNAPSHOTS
// ===========================================================================

export type ExportDataset = 'events' | 'sessions' | 'rollups' | 'revenue';
export type ExportFormat = 'csv' | 'ndjson';

const EXPORT_COLUMNS: Record<ExportDataset, string[]> = {
  events: [
    'eid', 'ts', 'event', 'visitor_id', 'session_id', 'user_id', 'path', 'hostname',
    'ref_domain', 'utm_source', 'utm_medium', 'utm_campaign', 'country', 'region', 'city',
    'browser', 'os', 'device_type', 'duration_ms', 'scroll_depth', 'revenue_usd', 'currency',
    'verdict', 'bot_score', 'http_status', 'release', 'source_channel', 'props',
  ],
  sessions: [
    'session_id', 'visitor_id', 'user_id', 'entry_page', 'exit_page', 'entry_host',
    'pageviews', 'events_count', 'duration_ms', 'is_bounce', 'source', 'medium',
    'campaign', 'channel', 'country', 'device_type', 'verdict', 'bot_score',
    'started_at', 'last_active_at',
  ],
  rollups: [
    'day', 'pv', 'uv', 'sessions', 'bounce_rate', 'bounce_rate_single',
    'avg_duration_ms', 'visit_duration_ms',
    'clean_count', 'suspect_count', 'bot_count', 'crawler_count', 'conversions', 'revenue_usd',
  ],
  revenue: [
    'order_id', 'ts', 'visitor_id', 'session_id', 'user_id', 'amount', 'currency',
    'amount_usd', 'product', 'source', 'channel', 'campaign', 'landing_page', 'provider',
  ],
};

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

async function fetchExportPage(
  db: D1Database,
  siteId: string,
  period: Period,
  dataset: ExportDataset,
  offset: number,
  pageSize: number,
): Promise<Array<Record<string, unknown>>> {
  const cols = EXPORT_COLUMNS[dataset].join(', ');
  if (dataset === 'events') {
    const tables = await eventTables(db, period.startTs, period.endTs);
    if (tables.length === 0) return [];
    const u = unionOver(tables, cols, siteId, period.startTs, period.endTs);
    const r = await db.prepare(`SELECT ${cols} FROM (${u.sql}) ORDER BY ts ASC LIMIT ? OFFSET ?`)
      .bind(...u.binds, pageSize, offset).all<Record<string, unknown>>();
    return r.results;
  }
  if (dataset === 'sessions') {
    const r = await db.prepare(
      `SELECT ${cols} FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ? ORDER BY started_at ASC LIMIT ? OFFSET ?`,
    ).bind(siteId, period.startTs, period.endTs, pageSize, offset).all<Record<string, unknown>>();
    return r.results;
  }
  if (dataset === 'rollups') {
    const r = await db.prepare(
      `SELECT ${cols} FROM rollup_site_daily WHERE site_id = ? AND day >= ? AND day <= ? ORDER BY day ASC LIMIT ? OFFSET ?`,
    ).bind(siteId, period.start, period.end, pageSize, offset).all<Record<string, unknown>>();
    return r.results;
  }
  // revenue
  const r = await db.prepare(
    `SELECT ${cols} FROM revenue_events WHERE site_id = ? AND ts >= ? AND ts < ? ORDER BY ts ASC LIMIT ? OFFSET ?`,
  ).bind(siteId, period.startTs, period.endTs, pageSize, offset).all<Record<string, unknown>>();
  return r.results;
}

export function createExportStreamResponse(
  db: D1Database,
  siteId: string,
  period: Period,
  rawDataset: string | null,
  rawFormat: string | null,
): Response {
  const dataset: ExportDataset = (['events', 'sessions', 'rollups', 'revenue'] as const).includes(rawDataset as ExportDataset)
    ? (rawDataset as ExportDataset)
    : 'events';
  const format: ExportFormat = rawFormat === 'ndjson' || rawFormat === 'jsonl' ? 'ndjson' : 'csv';
  const cols = EXPORT_COLUMNS[dataset];
  const ext = format === 'ndjson' ? 'ndjson' : 'csv';
  const filename = `pvuv-${siteId}-${dataset}-${period.start}_${period.end}.${ext}`;
  const contentType = format === 'ndjson' ? 'application/x-ndjson; charset=utf-8' : 'text/csv; charset=utf-8';
  const encoder = new TextEncoder();

  const PAGE_SIZE = 500;
  const MAX_ROWS = 50_000;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        if (format === 'csv') {
          controller.enqueue(encoder.encode(cols.join(',') + '\n'));
        }
        let offset = 0;
        while (offset < MAX_ROWS) {
          const rows = await fetchExportPage(db, siteId, period, dataset, offset, PAGE_SIZE);
          if (rows.length === 0) break;
          let chunk = '';
          if (format === 'csv') {
            for (const row of rows) {
              chunk += cols.map((c) => csvCell(row[c])).join(',') + '\n';
            }
          } else {
            for (const row of rows) {
              chunk += JSON.stringify(row) + '\n';
            }
          }
          controller.enqueue(encoder.encode(chunk));
          offset += rows.length;
          if (rows.length < PAGE_SIZE) break;
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': contentType,
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
    },
  });
}

export async function listBackupStatus(db: D1Database, siteId: string, hasR2Bucket: boolean) {
  let snapshots: Array<Record<string, unknown>> = [];
  try {
    const r = await db.prepare(`
      SELECT id, site_id, snapshot_day, storage_type, object_key, row_counts, bytes, status, error, created_at
      FROM backup_snapshots WHERE site_id = ? ORDER BY created_at DESC LIMIT 30
    `).bind(siteId).all<Record<string, unknown>>();
    snapshots = r.results.map((s) => {
      let counts: unknown = null;
      if (typeof s.row_counts === 'string') { try { counts = JSON.parse(s.row_counts); } catch { counts = null; } }
      return { ...s, row_counts: counts };
    });
  } catch {
    snapshots = [];
  }
  return {
    r2_configured: hasR2Bucket,
    message: hasR2Bucket
      ? 'R2 自动备份已启用，每日定时写入压缩 NDJSON 快照'
      : '未绑定 R2 桶，支持随时手动/API 导出',
    snapshots,
  };
}

async function gzipText(text: string): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    return new TextEncoder().encode(text);
  }
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

export async function runSiteR2Backup(
  db: D1Database,
  bucket: R2Bucket | undefined,
  siteId: string,
  day: string,
  now: number = Date.now(),
) {
  if (!bucket) {
    return { ok: false, r2_configured: false, message: '未绑定 R2 桶，支持随时手动/API 导出' };
  }
  const startTs = Date.parse(`${day}T00:00:00.000Z`);
  const endTs = startTs + 86_400_000;
  const period: Period = { start: day, end: day, startTs, endTs, tz: 'UTC', now };
  const id = randId('bkp');
  const objectKey = `backups/${siteId}/${day}.ndjson.gz`;

  try {
    const [events, sessions, rollups, revenue] = await Promise.all([
      fetchExportPage(db, siteId, period, 'events', 0, 5000),
      fetchExportPage(db, siteId, period, 'sessions', 0, 5000),
      fetchExportPage(db, siteId, period, 'rollups', 0, 100),
      fetchExportPage(db, siteId, period, 'revenue', 0, 1000),
    ]);
    const lines: string[] = [];
    for (const r of events) lines.push(JSON.stringify({ _type: 'event', ...r }));
    for (const r of sessions) lines.push(JSON.stringify({ _type: 'session', ...r }));
    for (const r of rollups) lines.push(JSON.stringify({ _type: 'rollup', ...r }));
    for (const r of revenue) lines.push(JSON.stringify({ _type: 'revenue', ...r }));
    const payload = await gzipText(lines.join('\n') + (lines.length ? '\n' : ''));
    await bucket.put(objectKey, payload, {
      httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
      customMetadata: { site_id: siteId, snapshot_day: day },
    });
    const counts = { events: events.length, sessions: sessions.length, rollups: rollups.length, revenue: revenue.length };
    await db.prepare(`
      INSERT INTO backup_snapshots (id, site_id, snapshot_day, storage_type, object_key, row_counts, bytes, status, created_at)
      VALUES (?, ?, ?, 'r2', ?, ?, ?, 'ok', ?)
    `).bind(id, siteId, day, objectKey, JSON.stringify(counts), payload.byteLength, now).run();
    return { ok: true, r2_configured: true, id, object_key: objectKey, bytes: payload.byteLength, row_counts: counts };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    await db.prepare(`
      INSERT INTO backup_snapshots (id, site_id, snapshot_day, storage_type, object_key, bytes, status, error, created_at)
      VALUES (?, ?, ?, 'r2', ?, 0, 'error', ?, ?)
    `).bind(id, siteId, day, objectKey, msg, now).run().catch(() => {});
    return { ok: false, r2_configured: true, error: msg };
  }
}

// ===========================================================================
// 6. FIRST-PARTY ANTI-ADBLOCKER PROXY CONNECTIVITY VERIFIER
// ===========================================================================

export async function verifyFirstPartyProxy(
  rawProxyBase: string,
  fetchImpl: typeof fetch = fetch,
) {
  const parsed = validateProxyBaseUrl(rawProxyBase);
  if (!parsed) {
    throw new ApiError(400, 'proxy_base must be a public https:// URL (e.g. https://example.com/_pvuv)');
  }
  const base = parsed.toString().replace(/\/+$/, '');
  const scriptUrl = `${base}/f.js`;
  const ingestUrl = `${base}/in`;

  const probe = async (url: string, init: RequestInit) => {
    const t0 = Date.now();
    try {
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetchImpl(url, { ...init, signal: ctrl.signal });
      clearTimeout(tm);
      const latency_ms = Date.now() - t0;
      const ct = res.headers.get('content-type') || '';
      const text = init.method === 'GET' ? (await res.text()).slice(0, 200) : '';
      return { ok: true, status: res.status, latency_ms, content_type: ct, snippet: text };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        latency_ms: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const [scriptProbe, ingestProbe] = await Promise.all([
    probe(scriptUrl, { method: 'GET', headers: { accept: 'application/javascript,*/*' } }),
    probe(ingestUrl, { method: 'OPTIONS', headers: { origin: parsed.origin } }),
  ]);

  const scriptOk = scriptProbe.ok && scriptProbe.status === 200 && (
    (scriptProbe.content_type || '').includes('javascript') || (scriptProbe.snippet || '').includes('_pv_') || (scriptProbe.snippet || '').includes('use strict')
  );
  const ingestOk = ingestProbe.ok && [200, 204, 405].includes(ingestProbe.status);

  return {
    ok: scriptOk && ingestOk,
    proxy_base: base,
    script_check: {
      url: scriptUrl,
      ok: scriptOk,
      status: scriptProbe.status,
      latency_ms: scriptProbe.latency_ms,
      error: scriptProbe.ok ? (scriptOk ? null : 'unexpected response (not f.js)') : scriptProbe.error,
    },
    ingest_check: {
      url: ingestUrl,
      ok: ingestOk,
      status: ingestProbe.status,
      latency_ms: ingestProbe.latency_ms,
      error: ingestProbe.ok ? (ingestOk ? null : `HTTP ${ingestProbe.status}`) : ingestProbe.error,
    },
  };
}
