/**
 * Phase 5: Agent Collaboration Engine core business logic.
 * Shared by workers/api, workers/console, Remote MCP (/mcp), and workers/cron.
 *
 * Covers:
 *  1. getSiteDiagnosisBundle — 1-call high-leverage aggregator (~80% token savings)
 *  2. Optimization Ledger + Agent Handoff Packet + 48h/7d Auto-Verification Loop
 *  3. Proactive Anomaly & Crash Alert Engine (rules, cooldowns, 5 webhook formats, test alert)
 *  4. Agent Onboarding Kit (create/fetch site + archetype event plan + prompt) & Ingestion Verification
 *  5. Scoped Agent Key & Audit Log helpers
 */

import { localYMD, dayStr } from '../../../shared/tz';
import { generateSiteId } from '../../../shared/ids';
import { CONFIG } from '../../../shared/config.gen';
import { inferBuildingArchetype } from '../../../shared/tycoon';
import { RESERVED_EVENTS_SQL } from '../../../shared/events';
import {
  parsePeriod, siteTimezone, eventTables, overview, vitals, trackingHealth,
  breakdown, funnel, ApiError, type Period, type FunnelStep,
} from './queries';
import {
  frictionDiagnostics, listAnnotations, createAnnotation, sessionsFeed, sessionTimeline,
} from './deep-queries';
import { siteBriefing } from './street-queries';
import { normalizeSiteLifecycle } from './site-lifecycle';

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function randId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return `${prefix}_${s}`;
}

function parseDomainsSafe(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseFunnelStepsSafe(raw?: string | null): FunnelStep[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((s) => s && (s.type === 'page' || s.type === 'event') && typeof s.value === 'string')
      .slice(0, 8)
      .map((s) => ({ type: s.type, value: s.value }));
  } catch {
    return [];
  }
}

/** Validate webhook URL (reject non-http(s) and obvious local/metadata SSRF targets unless allowLocal). */
export function validateWebhookUrl(raw: string, allowLocal = false): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed.length > 1000) throw new ApiError(400, 'valid webhook_url is required');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ApiError(400, 'invalid webhook_url format');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ApiError(400, 'webhook_url must use http:// or https://');
  }
  if (!allowLocal) {
    const h = parsed.hostname.toLowerCase();
    if (
      h === 'localhost'
      || h === '127.0.0.1'
      || h === '0.0.0.0'
      || h === '[::1]'
      || h === '::1'
      || h === '169.254.169.254'
      || h.endsWith('.internal')
      || /^10\./.test(h)
      || /^192\.168\./.test(h)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    ) {
      throw new ApiError(400, 'webhook_url cannot target private/loopback network hosts');
    }
  }
  return trimmed;
}

// ============================================================================
// 1. High-Leverage 1-Call Aggregator: get_site_diagnosis_bundle
// ============================================================================

export async function getSiteDiagnosisBundle(
  db: D1Database,
  siteId: string,
  periodToken = '7d',
  now: number = Date.now(),
) {
  const meta = await db
    .prepare('SELECT site_id, name, allowed_domains, timezone, lifecycle_status, status_changed_at, parked, parked_at FROM sites WHERE site_id = ?')
    .bind(siteId)
    .first<{
      site_id: string; name: string; allowed_domains: string | null; timezone: string | null;
      lifecycle_status: string | null; status_changed_at: number | null;
      parked: number | null; parked_at: number | null;
    }>();
  if (!meta) throw new ApiError(404, 'site not found');

  const tz = meta.timezone || 'UTC';
  const period = parsePeriod(periodToken || '7d', tz, now);
  const domains = parseDomainsSafe(meta.allowed_domains);

  // Compute core diagnostics ONCE, then synthesize briefing reusing ov/fr/vt/p404
  // (eliminates duplicating overview + friction + vitals + 404 scans in parallel!).
  const [ov, fr, vt, th, p404, anns, savedFunnels, activeOpts] = await Promise.all([
    overview(db, siteId, period, [], true),
    frictionDiagnostics(db, siteId, period, []),
    vitals(db, siteId, period, []),
    trackingHealth(db, siteId, period),
    breakdown(db, siteId, 'page_404', period, 10, null, []),
    listAnnotations(db, siteId),
    db.prepare('SELECT funnel_id, name, steps FROM funnels WHERE site_id = ? ORDER BY updated_at DESC LIMIT 3')
      .bind(siteId)
      .all<{ funnel_id: string; name: string; steps: string }>()
      .then((r) => r.results)
      .catch(() => [] as Array<{ funnel_id: string; name: string; steps: string }>),
    listOptimizationItems(db, siteId, { activeOnly: true, limit: 20 }),
  ]);
  const brief = await siteBriefing(
    db,
    { site_id: siteId, name: meta.name, allowed_domains: meta.allowed_domains },
    period,
    { ov, fr, vt, p404Bd: p404 },
  );

  // Evaluate primary saved funnel to surface the biggest drop-off step
  let biggestFunnelDropoff: Record<string, unknown> | null = null;
  for (const sf of savedFunnels) {
    const steps = parseFunnelStepsSafe(sf.steps);
    if (steps.length < 2) continue;
    try {
      const fres = await funnel(db, siteId, period, steps, [], {});
      const fsteps = fres.steps || [];
      let bestDrop = -1;
      for (let i = 0; i < fsteps.length - 1; i++) {
        const cur = fsteps[i];
        const next = fsteps[i + 1];
        const dropped = Number(cur.dropped ?? Math.max(0, (cur.visitors || 0) - (next.visitors || 0)));
        if (dropped > bestDrop && (cur.visitors || 0) > 0) {
          bestDrop = dropped;
          biggestFunnelDropoff = {
            funnel_id: sf.funnel_id,
            funnel_name: sf.name,
            step_index: i,
            from_step: `${cur.type}:${cur.value}`,
            to_step: `${next.type}:${next.value}`,
            entered: cur.visitors,
            converted: next.visitors,
            dropped,
            drop_rate: Math.round((dropped / Math.max(cur.visitors, 1)) * 1000) / 10,
            friction: cur.friction ?? null,
          };
        }
      }
      if (biggestFunnelDropoff) break;
    } catch { /* skip broken funnel */ }
  }

  const topFrictionPages = (fr.pages || []).slice(0, 5);
  const topJsErrors = (fr.errors || []).slice(0, 5);
  const worstVitalsRoutes = (vt.pages || []).slice(0, 5);
  const top404Urls = ((p404.rows || []) as Array<{ path?: string; pv?: number; uv?: number; top_referrer?: string }>)
    .slice(0, 10)
    .map((r) => ({ path: r.path, hits: r.pv || 0, visitors: r.uv || 0, top_referrer: r.top_referrer || null }));

  const thEvents = (th.events || []) as Array<{
    event_name: string; status: string; source: string; count_period: number; last_seen: number | null; issues?: string[];
  }>;
  const missingTracking = thEvents.filter((e) => e.status === 'missing');
  const staleTracking = thEvents.filter((e) => e.status === 'stale');

  const humanPv = (ov.clean_count || 0) + (ov.suspect_count || 0);
  const humanShare = ov.pv > 0 ? Math.round((humanPv / ov.pv) * 1000) / 10 : null;

  // Synthesize top actionable recommendations
  const recommendedActions: Array<{ priority: number; source_type: string; title: string; target_path: string | null; metric_key: string; baseline_value: number }> = [];
  if (topJsErrors.length > 0) {
    const e0 = topJsErrors[0];
    recommendedActions.push({
      priority: 1,
      source_type: 'error',
      title: `Fix JS error: ${e0.message.slice(0, 80)}`,
      target_path: e0.pages?.[0] || '/',
      metric_key: 'error_count',
      baseline_value: e0.count,
    });
  }
  if (topFrictionPages.length > 0 && topFrictionPages[0].friction_score >= 15) {
    const p0 = topFrictionPages[0];
    recommendedActions.push({
      priority: 2,
      source_type: 'friction',
      title: `Reduce UX friction on ${p0.path} (score ${p0.friction_score}, ${p0.top_issue})`,
      target_path: p0.path,
      metric_key: 'friction_score',
      baseline_value: p0.friction_score,
    });
  }
  if (top404Urls.length > 0) {
    const u0 = top404Urls[0];
    recommendedActions.push({
      priority: 3,
      source_type: '404',
      title: `Add redirect or restore 404 route ${u0.path} (${u0.hits} hits)`,
      target_path: u0.path || '/',
      metric_key: '404_count',
      baseline_value: u0.hits,
    });
  }
  if (missingTracking.length > 0) {
    recommendedActions.push({
      priority: 4,
      source_type: 'tracking',
      title: `Repair missing tracking event: ${missingTracking[0].event_name}`,
      target_path: '/',
      metric_key: 'friction_score',
      baseline_value: 0,
    });
  }

  return {
    site: {
      site_id: meta.site_id,
      name: meta.name,
      domains,
      timezone: tz,
      ...normalizeSiteLifecycle(meta),
    },
    period: { token: periodToken || '7d', start: period.start, end: period.end },
    kpis: {
      pv: ov.pv,
      uv: ov.uv,
      uv_clean: ov.uv_clean,
      sessions: ov.sessions,
      bounce_rate: ov.bounce_rate,
      avg_duration_ms: ov.avg_duration_ms,
      visit_duration_ms: ov.visit_duration_ms,
      human_share: humanShare,
      blocked_bots: (ov.bot_count || 0) + (ov.crawler_count || 0),
      conversions: ov.conversions || 0,
      revenue: ov.revenue || 0,
      rpv: ov.rpv || 0,
      deltas: 'deltas' in ov ? ov.deltas : null,
    },
    business_grade: {
      grade: brief.business_grade,
      score: brief.grade_score,
      has_data: brief.has_data,
      sub_scores: brief.sub_scores,
      level: brief.level,
      priority_fix: brief.bullets.priority_fix,
    },
    top_friction_pages: topFrictionPages,
    top_js_errors: topJsErrors,
    biggest_funnel_dropoff: biggestFunnelDropoff,
    vitals_p75: brief.vitals_snapshot,
    worst_vitals_routes: worstVitalsRoutes,
    tracking_health_issues: {
      missing: missingTracking,
      stale: staleTracking,
      core: th.core || [],
    },
    top_404_urls: top404Urls,
    recent_annotations: (anns.annotations || []).slice(0, 10),
    active_optimization_items: activeOpts.items,
    recommended_actions: recommendedActions,
  };
}

// ============================================================================
// 2. Optimization Ledger + Agent Handoff + 48h/7d Verification Loop
// ============================================================================

const VALID_SOURCE_TYPES = new Set(['friction', 'error', '404', 'funnel', 'tracking', 'vitals', 'manual']);
const VALID_METRIC_KEYS = new Set([
  'friction_score', 'error_count', '404_count', 'bounce_rate', 'funnel_step_conversion', 'human_share', 'lcp_p75',
]);
const VALID_OPT_STATUSES = new Set([
  'open', 'handed_off', 'deployed', 'verified_improved', 'verified_unchanged', 'verified_regressed', 'dismissed',
]);

export interface OptimizationItemRow {
  id: string;
  site_id: string;
  title: string;
  source_type: string;
  target_path: string | null;
  metric_key: string;
  baseline_value: number | null;
  target_direction: 'down' | 'up';
  status: string;
  annotation_id: number | null;
  verify_window_hours: number;
  deployed_at: number | null;
  verified_at: number | null;
  post_value: number | null;
  delta_pct: number | null;
  verdict_summary: string | null;
  agent_context_json: string | null;
  created_at: number;
}

function defaultDirectionForMetric(metricKey: string): 'down' | 'up' {
  if (metricKey === 'funnel_step_conversion' || metricKey === 'human_share') return 'up';
  return 'down';
}

export async function listOptimizationItems(
  db: D1Database,
  siteId: string,
  opts: { status?: string | null; activeOnly?: boolean; limit?: number } = {},
): Promise<{ items: OptimizationItemRow[] }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const where = ['site_id = ?'];
  const binds: unknown[] = [siteId];
  if (opts.activeOnly) {
    where.push("status IN ('open', 'handed_off', 'deployed')");
  } else if (opts.status && VALID_OPT_STATUSES.has(opts.status)) {
    where.push('status = ?');
    binds.push(opts.status);
  }
  try {
    const res = await db
      .prepare(`SELECT * FROM optimization_items WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .bind(...binds, limit)
      .all<OptimizationItemRow>();
    return { items: res.results };
  } catch {
    return { items: [] };
  }
}

export async function measureMetricInSpan(
  db: D1Database,
  siteId: string,
  metricKey: string,
  targetPath: string | null,
  startTs: number,
  endTs: number,
  tz: string,
  agentContext?: Record<string, unknown> | null,
): Promise<number> {
  const sYmd = localYMD(startTs, tz);
  const eYmd = localYMD(Math.max(startTs, endTs - 1), tz);
  const period: Period = {
    start: dayStr(sYmd.y, sYmd.m0, sYmd.d),
    end: dayStr(eYmd.y, eYmd.m0, eYmd.d),
    startTs,
    endTs,
    tz,
    now: endTs,
    subDay: endTs - startTs <= 86_400_000,
  };

  if (metricKey === 'friction_score') {
    const fr = await frictionDiagnostics(db, siteId, period, []);
    if (targetPath) {
      const page = (fr.pages || []).find((p) => p.path === targetPath);
      return page ? page.friction_score : 0;
    }
    return fr.summary?.friction_score ?? 0;
  }

  if (metricKey === 'error_count') {
    const tables = await eventTables(db, startTs, endTs);
    if (!tables.length) return 0;
    let total = 0;
    for (const t of tables) {
      const pathSql = targetPath ? ' AND path = ?' : '';
      const binds = targetPath ? [siteId, startTs, endTs, targetPath] : [siteId, startTs, endTs];
      const row = await db
        .prepare(
          `SELECT COALESCE(SUM(COALESCE(err_count, 0)), 0) AS n FROM ${t}
           WHERE site_id = ? AND ts >= ? AND ts < ? AND verdict NOT IN ('bot','crawler')${pathSql}`,
        )
        .bind(...binds)
        .first<{ n: number }>();
      total += Number(row?.n ?? 0);
    }
    return total;
  }

  if (metricKey === '404_count') {
    const tables = await eventTables(db, startTs, endTs);
    if (!tables.length) return 0;
    let total = 0;
    for (const t of tables) {
      const pathSql = targetPath ? ' AND path = ?' : '';
      const binds = targetPath ? [siteId, startTs, endTs, targetPath] : [siteId, startTs, endTs];
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS n FROM ${t}
           WHERE site_id = ? AND ts >= ? AND ts < ? AND verdict NOT IN ('bot','crawler')
             AND (event = '404' OR http_status = 404)${pathSql}`,
        )
        .bind(...binds)
        .first<{ n: number }>();
      total += Number(row?.n ?? 0);
    }
    return total;
  }

  if (metricKey === 'bounce_rate') {
    const pathSql = targetPath ? ' AND entry_page = ?' : '';
    const binds = targetPath ? [siteId, startTs, endTs, targetPath] : [siteId, startTs, endTs];
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN is_bounce = 1 THEN 1 ELSE 0 END), 0) AS b
         FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?
           AND verdict NOT IN ('bot','crawler')${pathSql}`,
      )
      .bind(...binds)
      .first<{ n: number; b: number }>();
    if (!row || !row.n) return 0;
    return Math.round((row.b / row.n) * 1000) / 10; // percentage 0..100
  }

  if (metricKey === 'human_share') {
    const tables = await eventTables(db, startTs, endTs);
    if (!tables.length) return 0;
    let pv = 0;
    let human = 0;
    for (const t of tables) {
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS pv,
             COALESCE(SUM(CASE WHEN verdict IN ('clean','suspect') THEN 1 ELSE 0 END), 0) AS human
           FROM ${t} WHERE site_id = ? AND ts >= ? AND ts < ? AND event = 'pageview'`,
        )
        .bind(siteId, startTs, endTs)
        .first<{ pv: number; human: number }>();
      pv += Number(row?.pv ?? 0);
      human += Number(row?.human ?? 0);
    }
    return pv > 0 ? Math.round((human / pv) * 1000) / 10 : 0;
  }

  if (metricKey === 'lcp_p75') {
    const vt = await vitals(db, siteId, period, []);
    if (targetPath) {
      const pg = (vt.pages || []).find((p) => p.path === targetPath);
      if (pg?.lcp_p75 != null) return Math.round(pg.lcp_p75);
    }
    const m = (vt.metrics as Record<string, { p75?: number | null }> | undefined)?.lcp_ms;
    return m?.p75 != null ? Math.round(m.p75) : 0;
  }

  if (metricKey === 'funnel_step_conversion') {
    let steps: FunnelStep[] = [];
    const ctxSteps = agentContext?.steps;
    if (Array.isArray(ctxSteps)) steps = parseFunnelStepsSafe(JSON.stringify(ctxSteps));
    if (!steps.length && typeof agentContext?.funnel_id === 'string') {
      const frow = await db
        .prepare('SELECT steps FROM funnels WHERE site_id = ? AND funnel_id = ?')
        .bind(siteId, agentContext.funnel_id)
        .first<{ steps: string }>();
      if (frow) steps = parseFunnelStepsSafe(frow.steps);
    }
    if (steps.length >= 2) {
      const res = await funnel(db, siteId, period, steps, [], {});
      const idx = Math.min(Math.max(Number(agentContext?.step_index ?? 0), 0), steps.length - 2);
      const fromV = res.steps?.[idx]?.visitors ?? 0;
      const toV = res.steps?.[idx + 1]?.visitors ?? 0;
      return fromV > 0 ? Math.round((toV / fromV) * 1000) / 10 : 0;
    }
    return 0;
  }

  return 0;
}

export function evaluateOptimizationVerdict(
  metricKey: string,
  baselineValue: number,
  postValue: number,
  direction: 'down' | 'up',
  windowHours: number,
): {
  status: 'verified_improved' | 'verified_unchanged' | 'verified_regressed';
  delta_pct: number;
  verdict_summary: string;
} {
  let deltaPct: number;
  if (baselineValue === 0 && postValue === 0) {
    deltaPct = 0;
  } else if (baselineValue === 0) {
    deltaPct = postValue > 0 ? 100 : -100;
  } else {
    deltaPct = Math.round(((postValue - baselineValue) / Math.abs(baselineValue)) * 1000) / 10;
  }

  let status: 'verified_improved' | 'verified_unchanged' | 'verified_regressed' = 'verified_unchanged';
  if (Math.abs(deltaPct) >= 5) {
    const movedInRightDirection = direction === 'down' ? postValue < baselineValue : postValue > baselineValue;
    status = movedInRightDirection ? 'verified_improved' : 'verified_regressed';
  }

  const winLabel = windowHours >= 168 ? `${Math.round(windowHours / 24)}d` : `${windowHours}h`;
  const sign = deltaPct > 0 ? '+' : '';
  const verb = status === 'verified_improved' ? 'Improved' : status === 'verified_regressed' ? 'Regressed' : 'Unchanged';
  const verdict_summary = `${verb}: ${metricKey} ${baselineValue} → ${postValue} (${sign}${deltaPct}%) over ${winLabel} post-release window.`;

  return { status, delta_pct: deltaPct, verdict_summary };
}

export async function createOptimizationItem(
  db: D1Database,
  siteId: string,
  body: Record<string, unknown>,
  now: number = Date.now(),
): Promise<OptimizationItemRow> {
  const title = String(body.title ?? '').trim().slice(0, 180);
  if (!title) throw new ApiError(400, 'title is required');

  const sourceType = VALID_SOURCE_TYPES.has(String(body.source_type ?? 'manual'))
    ? String(body.source_type)
    : 'manual';
  const metricKey = VALID_METRIC_KEYS.has(String(body.metric_key ?? 'friction_score'))
    ? String(body.metric_key)
    : 'friction_score';
  const targetPath = body.target_path != null && String(body.target_path).trim() !== ''
    ? String(body.target_path).trim().slice(0, 300)
    : null;
  const targetDirection: 'down' | 'up' = body.target_direction === 'up' || body.target_direction === 'down'
    ? body.target_direction
    : defaultDirectionForMetric(metricKey);
  const rawWin = Number(body.verify_window_hours ?? 48);
  const verifyWindowHours = rawWin >= 120 ? 168 : Math.min(Math.max(Math.round(rawWin) || 48, 1), 168);

  const agentContext = body.agent_context && typeof body.agent_context === 'object'
    ? (body.agent_context as Record<string, unknown>)
    : null;

  let baselineValue: number | null = typeof body.baseline_value === 'number' && Number.isFinite(body.baseline_value)
    ? body.baseline_value
    : null;
  if (baselineValue === null) {
    const tz = await siteTimezone(db, siteId);
    baselineValue = await measureMetricInSpan(
      db, siteId, metricKey, targetPath, now - verifyWindowHours * 3_600_000, now, tz, agentContext,
    );
  }

  const status = body.status === 'handed_off' ? 'handed_off' : 'open';
  const id = randId('opt');
  const ctxJson = agentContext ? JSON.stringify(agentContext).slice(0, 4000) : null;

  await db
    .prepare(
      `INSERT INTO optimization_items (
        id, site_id, title, source_type, target_path, metric_key, baseline_value,
        target_direction, status, verify_window_hours, agent_context_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id, siteId, title, sourceType, targetPath, metricKey, baselineValue,
      targetDirection, status, verifyWindowHours, ctxJson, now,
    )
    .run();

  return {
    id,
    site_id: siteId,
    title,
    source_type: sourceType,
    target_path: targetPath,
    metric_key: metricKey,
    baseline_value: baselineValue,
    target_direction: targetDirection,
    status,
    annotation_id: null,
    verify_window_hours: verifyWindowHours,
    deployed_at: null,
    verified_at: null,
    post_value: null,
    delta_pct: null,
    verdict_summary: null,
    agent_context_json: ctxJson,
    created_at: now,
  };
}

export async function updateOptimizationItem(
  db: D1Database,
  siteId: string,
  itemId: string,
  body: Record<string, unknown>,
  now: number = Date.now(),
): Promise<OptimizationItemRow> {
  const existing = await db
    .prepare('SELECT * FROM optimization_items WHERE id = ? AND site_id = ?')
    .bind(itemId, siteId)
    .first<OptimizationItemRow>();
  if (!existing) throw new ApiError(404, 'optimization item not found');

  const nextStatus = body.status !== undefined && VALID_OPT_STATUSES.has(String(body.status))
    ? String(body.status)
    : existing.status;
  const nextWindow = body.verify_window_hours !== undefined
    ? (Number(body.verify_window_hours) >= 120 ? 168 : Math.min(Math.max(Math.round(Number(body.verify_window_hours)) || 48, 1), 168))
    : existing.verify_window_hours;

  let deployedAt = existing.deployed_at;
  let annotationId = existing.annotation_id;
  if (nextStatus === 'deployed') {
    deployedAt = typeof body.deployed_at === 'number' && Number.isFinite(body.deployed_at)
      ? Math.round(body.deployed_at)
      : (existing.deployed_at ?? now);

    // Automatically drop a linked release annotation unless explicitly disabled
    if (annotationId == null && body.create_annotation !== false) {
      const tz = await siteTimezone(db, siteId);
      const ymd = localYMD(deployedAt, tz);
      const ann = await createAnnotation(db, siteId, {
        event_date: dayStr(ymd.y, ymd.m0, ymd.d),
        title: String(body.annotation_title ?? `Fix: ${existing.title}`).slice(0, 140),
        category: 'release',
        url: typeof body.release_url === 'string' ? body.release_url : null,
      }, now);
      annotationId = ann.id;
    }
  }
  if (typeof body.annotation_id === 'number' && Number.isFinite(body.annotation_id)) {
    annotationId = Math.round(body.annotation_id);
  }
  const verdictSummary = body.verdict_summary !== undefined
    ? String(body.verdict_summary).slice(0, 500)
    : existing.verdict_summary;

  await db
    .prepare(
      `UPDATE optimization_items
       SET status = ?, verify_window_hours = ?, deployed_at = ?, annotation_id = ?, verdict_summary = ?
       WHERE id = ? AND site_id = ?`,
    )
    .bind(nextStatus, nextWindow, deployedAt, annotationId, verdictSummary, itemId, siteId)
    .run();

  return {
    ...existing,
    status: nextStatus,
    verify_window_hours: nextWindow,
    deployed_at: deployedAt,
    annotation_id: annotationId,
    verdict_summary: verdictSummary,
  };
}

/** Verify one optimization item immediately (used by cron when window elapses, or manual trigger). */
export async function verifyOptimizationItem(
  db: D1Database,
  item: OptimizationItemRow,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
  notifyWebhooks = true,
): Promise<OptimizationItemRow> {
  const tz = await siteTimezone(db, item.site_id);
  const windowMs = Math.max(1, item.verify_window_hours || 48) * 3_600_000;
  const startTs = item.deployed_at ?? (now - windowMs);
  const endTs = Math.min(now, startTs + windowMs);
  let ctx: Record<string, unknown> | null = null;
  if (item.agent_context_json) {
    try { ctx = JSON.parse(item.agent_context_json); } catch { ctx = null; }
  }

  const postValue = await measureMetricInSpan(
    db, item.site_id, item.metric_key, item.target_path, startTs, Math.max(endTs, startTs + 1000), tz, ctx,
  );
  const baseline = item.baseline_value ?? 0;
  const verdict = evaluateOptimizationVerdict(
    item.metric_key, baseline, postValue, item.target_direction, item.verify_window_hours || 48,
  );

  await db
    .prepare(
      `UPDATE optimization_items
       SET status = ?, verified_at = ?, post_value = ?, delta_pct = ?, verdict_summary = ?
       WHERE id = ? AND site_id = ?`,
    )
    .bind(verdict.status, now, postValue, verdict.delta_pct, verdict.verdict_summary, item.id, item.site_id)
    .run();

  const updated: OptimizationItemRow = {
    ...item,
    status: verdict.status,
    verified_at: now,
    post_value: postValue,
    delta_pct: verdict.delta_pct,
    verdict_summary: verdict.verdict_summary,
  };

  if (notifyWebhooks) {
    try {
      const site = await db
        .prepare('SELECT owner_id, name FROM sites WHERE site_id = ?')
        .bind(item.site_id)
        .first<{ owner_id: string; name: string }>();
      if (site) {
        const hooks = await db
          .prepare('SELECT * FROM agent_handoff_webhooks WHERE owner_id = ? AND enabled = 1')
          .bind(site.owner_id)
          .all<{ id: string; webhook_url: string; webhook_format: string; auth_header: string | null }>();
        for (const wh of hooks.results) {
          const severity = verdict.status === 'verified_regressed' ? 'critical' : verdict.status === 'verified_improved' ? 'info' : 'warn';
          const payload = formatWebhookPayload(wh.webhook_format, {
            event: 'pvuv.optimization_verified',
            rule_id: item.id,
            rule_type: 'optimization_verification',
            severity,
            site_id: item.site_id,
            site_name: site.name,
            title: `[Verification ${verdict.status.replace('verified_', '').toUpperCase()}] ${item.title}`,
            summary: verdict.verdict_summary,
            metrics: {
              metric_key: item.metric_key,
              target_path: item.target_path,
              baseline_value: baseline,
              post_value: postValue,
              delta_pct: verdict.delta_pct,
            },
            dashboard_url: `/site.html?id=${encodeURIComponent(item.site_id)}#behavior`,
            triggered_at: new Date(now).toISOString(),
          });
          const headers: Record<string, string> = { 'content-type': 'application/json' };
          if (wh.auth_header) headers.authorization = wh.auth_header;
          await fetchImpl(wh.webhook_url, { method: 'POST', headers, body: JSON.stringify(payload) }).catch(() => {});
        }
      }
    } catch { /* non-fatal */ }
  }

  return updated;
}

/** Cron runner: verify all deployed optimization items whose verification window has elapsed. */
export async function runOptimizationVerifications(
  db: D1Database,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
): Promise<{ checked: number; verified: number; results: Array<{ id: string; status: string; delta_pct: number | null }> }> {
  let due: OptimizationItemRow[] = [];
  try {
    const res = await db
      .prepare(
        `SELECT * FROM optimization_items
         WHERE status = 'deployed'
           AND deployed_at IS NOT NULL
           AND (deployed_at + (verify_window_hours * 3600000)) <= ?
         ORDER BY deployed_at ASC
         LIMIT 50`,
      )
      .bind(now)
      .all<OptimizationItemRow>();
    due = res.results;
  } catch {
    return { checked: 0, verified: 0, results: [] };
  }

  const results: Array<{ id: string; status: string; delta_pct: number | null }> = [];
  for (const item of due) {
    try {
      const updated = await verifyOptimizationItem(db, item, now, fetchImpl, true);
      results.push({ id: updated.id, status: updated.status, delta_pct: updated.delta_pct });
    } catch (err) {
      console.error('optimization verify failed', item.id, err);
    }
  }
  return { checked: due.length, verified: results.length, results };
}

/** Build a structured Agent Diagnosis Packet (Markdown + JSON) with a sample affected session diary. */
export async function buildAgentDiagnosisPacket(
  db: D1Database,
  siteId: string,
  item: OptimizationItemRow,
  consoleOrigin: string,
  now: number = Date.now(),
) {
  const site = await db
    .prepare('SELECT name, allowed_domains, timezone FROM sites WHERE site_id = ?')
    .bind(siteId)
    .first<{ name: string; allowed_domains: string | null; timezone: string | null }>();
  const siteName = site?.name || siteId;
  const domains = parseDomainsSafe(site?.allowed_domains);
  const tz = site?.timezone || 'UTC';
  const period = parsePeriod('7d', tz, now);

  // Pull one real affected session diary for context when available
  let sampleDiary: { session_id: string; summary: string; steps: string[] } | null = null;
  try {
    const feed = await sessionsFeed(db, siteId, period, {
      preset: item.source_type === 'friction' || item.source_type === 'error' ? 'friction' : 'all',
      path: item.target_path || undefined,
      limit: 3,
    }, []);
    const firstSess = (feed.sessions || [])[0];
    if (firstSess?.session_id) {
      const tl = await sessionTimeline(db, siteId, firstSess.session_id, period);
      const t0 = tl.session?.started_at || tl.diary?.[0]?.ts || 0;
      const summaryParts = [
        tl.session?.source ? `source=${tl.session.source}` : '',
        tl.session?.country ? `country=${tl.session.country}` : '',
        tl.session?.device_type ? `device=${tl.session.device_type}` : '',
        tl.session?.duration_ms ? `dwell=${Math.round(tl.session.duration_ms / 1000)}s` : '',
      ].filter(Boolean);
      sampleDiary = {
        session_id: firstSess.session_id,
        summary: summaryParts.join(' · '),
        steps: (tl.diary || []).slice(0, 10).map((st) => {
          const offsetS = Math.max(0, Math.round((st.ts - t0) / 1000));
          const flags = [
            st.errors?.length ? `JS_ERR×${st.errors.length}: ${st.errors[0].slice(0, 60)}` : '',
            st.rage ? `RAGE×${st.rage}` : '',
            st.dead ? `DEAD×${st.dead}` : '',
            st.quick_back ? `QUICK_BACK×${st.quick_back}` : '',
            st.max_scroll != null ? `scroll=${st.max_scroll}%` : '',
          ].filter(Boolean).join(', ');
          return `[+${offsetS}s] ${st.label} ${st.path}${flags ? ` (${flags})` : ''}`;
        }),
      };
    }
  } catch { /* sample diary optional */ }

  let extraContext: Record<string, unknown> = {};
  if (item.agent_context_json) {
    try { extraContext = JSON.parse(item.agent_context_json); } catch { extraContext = {}; }
  }

  const origin = consoleOrigin.replace(/\/+$/, '');
  const verifyCmd = `curl -X PATCH "${origin}/api/sites/${siteId}/optimizations/${item.id}" \\\n  -H "Authorization: Bearer <YOUR_ANNOTATE_KEY>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"status":"deployed","verify_window_hours":${item.verify_window_hours},"release_url":"<PR_OR_DEPLOY_URL>"}'`;

  const lines = [
    `# PVUV Agent Diagnosis Packet`,
    '',
    `- **Site**: ${siteName} (\`${siteId}\`, ${domains.join(', ') || '–'})`,
    `- **Optimization ID**: \`${item.id}\``,
    `- **Issue**: ${item.title}`,
    `- **Category**: \`${item.source_type}\``,
    `- **Target Path / Element**: \`${item.target_path || '/'}\``,
    `- **Metric & Baseline**: \`${item.metric_key}\` = **${item.baseline_value ?? 0}** (goal: **${item.target_direction === 'down' ? 'decrease ↓' : 'increase ↑'}**)`,
    `- **Auto-Verification Window**: ${item.verify_window_hours}h post-release`,
    `- **Dashboard**: ${origin}/site.html?id=${encodeURIComponent(siteId)}#behavior`,
  ];
  if (Object.keys(extraContext).length > 0) {
    lines.push('', '## Diagnostic Details', '```json', JSON.stringify(extraContext, null, 2), '```');
  }
  if (sampleDiary && sampleDiary.steps.length > 0) {
    lines.push(
      '',
      `## Sample Affected Session Diary (\`${sampleDiary.session_id.slice(0, 12)}\`)`,
      sampleDiary.summary ? `> ${sampleDiary.summary}` : '',
      ...sampleDiary.steps.map((s) => `- ${s}`),
    );
  }
  lines.push(
    '',
    '## Required Post-Deploy Handoff Action',
    `After deploying your fix, mark \`${item.id}\` as \`deployed\` via MCP tool \`update_optimization_item\` (or HTTP below) so pvuv.ai drops a release annotation and automatically re-measures \`${item.metric_key}\` ${item.verify_window_hours}h later:`,
    '```bash',
    verifyCmd,
    '```',
  );

  return {
    item,
    site: { site_id: siteId, name: siteName, domains },
    sample_diary: sampleDiary,
    markdown: lines.filter((l) => l !== null).join('\n'),
  };
}

export async function dispatchHandoffWebhook(
  db: D1Database,
  ownerId: string,
  siteId: string,
  item: OptimizationItemRow,
  consoleOrigin: string,
  webhookId?: string | null,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
) {
  const packet = await buildAgentDiagnosisPacket(db, siteId, item, consoleOrigin, now);
  const query = webhookId
    ? db.prepare('SELECT * FROM agent_handoff_webhooks WHERE id = ? AND owner_id = ?').bind(webhookId, ownerId)
    : db.prepare('SELECT * FROM agent_handoff_webhooks WHERE owner_id = ? AND enabled = 1 ORDER BY updated_at DESC LIMIT 1').bind(ownerId);
  const hook = await query.first<{
    id: string; name: string; webhook_url: string; webhook_format: string; auth_header: string | null;
  }>();
  if (!hook) {
    throw new ApiError(400, 'no enabled Agent Handoff Webhook configured (add one in Agent Collaboration Hub → Alerts & Handoff)');
  }

  const payload = formatWebhookPayload(hook.webhook_format, {
    event: 'pvuv.agent_handoff',
    rule_id: item.id,
    rule_type: item.source_type,
    severity: item.source_type === 'error' ? 'critical' : 'warn',
    site_id: siteId,
    site_name: packet.site.name,
    title: `[Agent Handoff] ${packet.site.name}: ${item.title}`,
    summary: packet.markdown,
    metrics: {
      optimization_id: item.id,
      metric_key: item.metric_key,
      target_path: item.target_path,
      baseline_value: item.baseline_value,
      target_direction: item.target_direction,
      verify_window_hours: item.verify_window_hours,
    },
    dashboard_url: `${consoleOrigin.replace(/\/+$/, '')}/site.html?id=${encodeURIComponent(siteId)}#behavior`,
    triggered_at: new Date(now).toISOString(),
  });

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (hook.auth_header) headers.authorization = hook.auth_header;

  let httpStatus = 0;
  let ok = false;
  let responsePreview = '';
  try {
    const res = await fetchImpl(hook.webhook_url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    httpStatus = res.status;
    ok = res.ok;
    responsePreview = (await res.text()).slice(0, 300);
  } catch (err) {
    responsePreview = err instanceof Error ? err.message : String(err);
  }

  if (ok && item.status === 'open') {
    await db
      .prepare("UPDATE optimization_items SET status = 'handed_off' WHERE id = ? AND site_id = ?")
      .bind(item.id, siteId)
      .run();
    item.status = 'handed_off';
  }

  return {
    ok,
    http_status: httpStatus,
    webhook_name: hook.name,
    response_preview: responsePreview,
    item,
    packet,
  };
}

// ============================================================================
// 3. Proactive Anomaly & Crash Alert Engine
// ============================================================================

export const ALERT_RULE_TYPES = [
  'traffic_drop',
  'traffic_zero',
  'traffic_spike',
  'js_error_spike',
  '404_spike',
  'human_share_drop',
  'revenue_received',
  'milestone_reached',
] as const;

export type AlertRuleType = (typeof ALERT_RULE_TYPES)[number];
const ALERT_TYPE_SET = new Set<string>(ALERT_RULE_TYPES);
const WEBHOOK_FORMATS = new Set(['generic', 'orca', 'slack', 'feishu', 'telegram']);

export interface AlertRuleRow {
  id: string;
  owner_id: string;
  site_id: string;
  name: string;
  rule_type: AlertRuleType;
  threshold_json: string;
  webhook_url: string;
  webhook_format: 'generic' | 'orca' | 'slack' | 'feishu' | 'telegram';
  cooldown_minutes: number;
  enabled: number;
  last_triggered_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface AlertPayloadInput {
  event: string;
  rule_id: string;
  rule_type: string;
  severity: 'info' | 'warn' | 'critical';
  site_id: string;
  site_name: string;
  title: string;
  summary: string;
  metrics: Record<string, unknown>;
  dashboard_url: string;
  triggered_at: string;
}

/** Format alert/handoff payload cleanly for Generic JSON, Orca, Slack, Feishu, and Telegram. */
export function formatWebhookPayload(format: string, a: AlertPayloadInput, extra?: { chat_id?: string }): Record<string, unknown> {
  const fmt = WEBHOOK_FORMATS.has(format) ? format : 'generic';

  if (fmt === 'orca') {
    return {
      event: a.event,
      source: 'pvuv.ai',
      severity: a.severity,
      site_id: a.site_id,
      site_name: a.site_name,
      rule_id: a.rule_id,
      rule_type: a.rule_type,
      title: a.title,
      message: a.summary,
      metrics: a.metrics,
      dashboard_url: a.dashboard_url,
      action_hint: `Call MCP get_site_diagnosis_bundle(site_id="${a.site_id}", period="24h") for full context.`,
      triggered_at: a.triggered_at,
    };
  }

  if (fmt === 'slack') {
    const emoji = a.severity === 'critical' ? '🚨' : a.severity === 'warn' ? '⚠️' : '✅';
    return {
      text: `${emoji} ${a.title}\n${a.summary}`,
      blocks: [
        { type: 'header', text: { type: 'plain_text', text: `${emoji} ${a.title}`.slice(0, 150) } },
        { type: 'section', text: { type: 'mrkdwn', text: `*Site:* ${a.site_name} (\`${a.site_id}\`)\n${a.summary.slice(0, 2600)}` } },
        { type: 'context', elements: [{ type: 'mrkdwn', text: `Rule: \`${a.rule_type}\` · ${a.triggered_at} · <${a.dashboard_url}|Open Dashboard>` }] },
      ],
    };
  }

  if (fmt === 'feishu') {
    const template = a.severity === 'critical' ? 'red' : a.severity === 'warn' ? 'orange' : 'green';
    return {
      msg_type: 'interactive',
      card: {
        header: {
          title: { tag: 'plain_text', content: a.title.slice(0, 120) },
          template,
        },
        elements: [
          {
            tag: 'markdown',
            content: `**站点**: ${a.site_name} (\`${a.site_id}\`)\n**规则**: \`${a.rule_type}\`\n\n${a.summary.slice(0, 2800)}\n\n[打开看板](${a.dashboard_url}) · ${a.triggered_at}`,
          },
        ],
      },
    };
  }

  if (fmt === 'telegram') {
    const escTg = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const emoji = a.severity === 'critical' ? '🚨' : a.severity === 'warn' ? '⚠️' : '✅';
    const body: Record<string, unknown> = {
      text: `${emoji} <b>${escTg(a.title)}</b>\nSite: <code>${escTg(a.site_name)}</code> (<code>${escTg(a.site_id)}</code>)\n\n${escTg(a.summary.slice(0, 3200))}\n\n${escTg(a.dashboard_url)}`,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };
    if (extra?.chat_id) body.chat_id = extra.chat_id;
    return body;
  }

  // generic JSON
  return {
    event: a.event,
    rule_id: a.rule_id,
    rule_type: a.rule_type,
    severity: a.severity,
    site_id: a.site_id,
    site_name: a.site_name,
    title: a.title,
    summary: a.summary,
    metrics: a.metrics,
    dashboard_url: a.dashboard_url,
    triggered_at: a.triggered_at,
  };
}

export async function listAlertRules(db: D1Database, ownerId: string | null, siteIds: string[] | null = null) {
  try {
    const where: string[] = [];
    const binds: unknown[] = [];
    if (ownerId) { where.push('owner_id = ?'); binds.push(ownerId); }
    const sql = `SELECT * FROM alert_rules${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 100`;
    const rows = (await db.prepare(sql).bind(...binds).all<AlertRuleRow>()).results;
    const filtered = siteIds
      ? rows.filter((r) => r.site_id === '*' || siteIds.includes(r.site_id))
      : rows;
    return {
      rules: filtered.map((r) => ({
        ...r,
        threshold: safeJsonObj(r.threshold_json),
        enabled: !!r.enabled,
      })),
    };
  } catch {
    return { rules: [] };
  }
}

export async function upsertAlertRule(
  db: D1Database,
  ownerId: string,
  body: Record<string, unknown>,
  now: number = Date.now(),
  allowLocalWebhook = false,
) {
  const ruleType = String(body.rule_type ?? '').trim();
  if (!ALERT_TYPE_SET.has(ruleType)) {
    throw new ApiError(400, `invalid rule_type: expected one of ${ALERT_RULE_TYPES.join(', ')}`);
  }
  const siteId = String(body.site_id ?? '*').trim() || '*';
  if (siteId !== '*' && !/^[A-Za-z0-9_-]{3,24}$/.test(siteId)) {
    throw new ApiError(400, 'invalid site_id');
  }
  const name = String(body.name ?? '').trim().slice(0, 100) || `${ruleType} alert`;
  const webhookUrl = validateWebhookUrl(String(body.webhook_url ?? ''), allowLocalWebhook);
  const webhookFormat = WEBHOOK_FORMATS.has(String(body.webhook_format ?? 'generic'))
    ? (String(body.webhook_format) as AlertRuleRow['webhook_format'])
    : 'generic';
  const cooldownMinutes = Math.min(Math.max(Math.round(Number(body.cooldown_minutes ?? 180)) || 180, 5), 10080);
  const enabled = body.enabled === false || body.enabled === 0 ? 0 : 1;
  const thresholdObj = body.threshold && typeof body.threshold === 'object'
    ? (body.threshold as Record<string, unknown>)
    : (typeof body.threshold_json === 'string' ? safeJsonObj(body.threshold_json) : {});
  const thresholdJson = JSON.stringify(thresholdObj).slice(0, 1000);

  const id = typeof body.id === 'string' && /^alr_[A-Za-z0-9_-]{4,32}$/.test(body.id)
    ? body.id
    : randId('alr');

  await db
    .prepare(
      `INSERT INTO alert_rules (
        id, owner_id, site_id, name, rule_type, threshold_json, webhook_url,
        webhook_format, cooldown_minutes, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        site_id = excluded.site_id,
        name = excluded.name,
        rule_type = excluded.rule_type,
        threshold_json = excluded.threshold_json,
        webhook_url = excluded.webhook_url,
        webhook_format = excluded.webhook_format,
        cooldown_minutes = excluded.cooldown_minutes,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at`,
    )
    .bind(
      id, ownerId, siteId, name, ruleType, thresholdJson, webhookUrl,
      webhookFormat, cooldownMinutes, enabled, now, now,
    )
    .run();

  return {
    id,
    owner_id: ownerId,
    site_id: siteId,
    name,
    rule_type: ruleType as AlertRuleType,
    threshold: thresholdObj,
    webhook_url: webhookUrl,
    webhook_format: webhookFormat,
    cooldown_minutes: cooldownMinutes,
    enabled: !!enabled,
    updated_at: now,
  };
}

function safeJsonObj(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function deliverAlert(
  db: D1Database,
  rule: Pick<AlertRuleRow, 'id' | 'rule_type' | 'webhook_url' | 'webhook_format' | 'threshold_json'>,
  alert: AlertPayloadInput,
  now: number,
  fetchImpl: FetchLike = fetch,
): Promise<{ ok: boolean; http_status: number; response_body: string; payload: Record<string, unknown> }> {
  const th = safeJsonObj(rule.threshold_json);
  const payload = formatWebhookPayload(rule.webhook_format, alert, {
    chat_id: typeof th.chat_id === 'string' ? th.chat_id : undefined,
  });

  let httpStatus = 0;
  let ok = false;
  let responseBody = '';
  try {
    const res = await fetchImpl(rule.webhook_url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    httpStatus = res.status;
    ok = res.ok;
    responseBody = (await res.text()).slice(0, 500);
  } catch (err) {
    responseBody = err instanceof Error ? err.message : String(err);
  }

  try {
    await db
      .prepare(
        `INSERT INTO alert_deliveries (
          rule_id, site_id, rule_type, severity, title, summary, payload_json, http_status, response_body, ok, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        rule.id, alert.site_id, rule.rule_type, alert.severity, alert.title.slice(0, 200),
        alert.summary.slice(0, 1500), JSON.stringify(payload).slice(0, 4000),
        httpStatus, responseBody.slice(0, 500), ok ? 1 : 0, now,
      )
      .run();
  } catch { /* ignore */ }

  return { ok, http_status: httpStatus, response_body: responseBody, payload };
}

export async function sendTestAlert(
  db: D1Database,
  rule: AlertRuleRow,
  consoleOrigin: string,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
) {
  let siteName = 'All Sites';
  if (rule.site_id !== '*') {
    const row = await db.prepare('SELECT name FROM sites WHERE site_id = ?').bind(rule.site_id).first<{ name: string }>();
    if (row?.name) siteName = row.name;
  }
  const alert: AlertPayloadInput = {
    event: 'pvuv.alert_test',
    rule_id: rule.id,
    rule_type: rule.rule_type,
    severity: 'info',
    site_id: rule.site_id,
    site_name: siteName,
    title: `[TEST] ${rule.name}`,
    summary: `Test alert from pvuv.ai proactive alert engine (${rule.rule_type}, format: ${rule.webhook_format}). If you see this message, webhook delivery is working!`,
    metrics: { test: true, rule_type: rule.rule_type, cooldown_minutes: rule.cooldown_minutes },
    dashboard_url: rule.site_id === '*'
      ? `${consoleOrigin.replace(/\/+$/, '')}/sites.html`
      : `${consoleOrigin.replace(/\/+$/, '')}/site.html?id=${encodeURIComponent(rule.site_id)}`,
    triggered_at: new Date(now).toISOString(),
  };
  return deliverAlert(db, rule, alert, now, fetchImpl);
}

interface SiteAlertEval {
  triggered: boolean;
  severity: 'info' | 'warn' | 'critical';
  title: string;
  summary: string;
  metrics: Record<string, unknown>;
}

async function evaluateRuleForSite(
  db: D1Database,
  rule: AlertRuleRow,
  site: { site_id: string; name: string; timezone: string },
  now: number,
): Promise<SiteAlertEval | null> {
  const th = safeJsonObj(rule.threshold_json);
  const windowHours = Math.min(Math.max(Number(th.window_hours ?? (rule.rule_type === 'traffic_zero' ? 3 : 24)), 1), 168);
  const winStart = now - windowHours * 3_600_000;
  const tables = await eventTables(db, winStart, now);

  if (rule.rule_type === 'js_error_spike') {
    const minErrors = Math.max(1, Number(th.threshold ?? th.min_errors ?? 5));
    let errors = 0;
    for (const t of tables) {
      const r = await db
        .prepare(`SELECT COALESCE(SUM(COALESCE(err_count, 0)), 0) AS n FROM ${t} WHERE site_id = ? AND ts >= ? AND ts < ? AND verdict NOT IN ('bot','crawler')`)
        .bind(site.site_id, winStart, now)
        .first<{ n: number }>();
      errors += Number(r?.n ?? 0);
    }
    if (errors >= minErrors) {
      return {
        triggered: true,
        severity: 'critical',
        title: `JS Error Spike on ${site.name}: ${errors} errors in ${windowHours}h`,
        summary: `${site.name} recorded ${errors} frontend JS errors in the last ${windowHours}h (threshold: ${minErrors}).`,
        metrics: { errors, threshold: minErrors, window_hours: windowHours },
      };
    }
    return null;
  }

  if (rule.rule_type === '404_spike') {
    const min404 = Math.max(1, Number(th.threshold ?? th.min_404 ?? 10));
    let hits = 0;
    for (const t of tables) {
      const r = await db
        .prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE site_id = ? AND ts >= ? AND ts < ? AND verdict NOT IN ('bot','crawler') AND (event = '404' OR http_status = 404)`)
        .bind(site.site_id, winStart, now)
        .first<{ n: number }>();
      hits += Number(r?.n ?? 0);
    }
    if (hits >= min404) {
      return {
        triggered: true,
        severity: 'warn',
        title: `404 Spike on ${site.name}: ${hits} missing-route hits in ${windowHours}h`,
        summary: `${site.name} hit ${hits} 404 pages in the last ${windowHours}h (threshold: ${min404}).`,
        metrics: { hits_404: hits, threshold: min404, window_hours: windowHours },
      };
    }
    return null;
  }

  if (rule.rule_type === 'human_share_drop') {
    const minHumanPct = Math.min(Math.max(Number(th.min_human_pct ?? th.threshold ?? 70), 1), 99);
    const minPv = Math.max(1, Number(th.min_pv ?? 20));
    let pv = 0;
    let human = 0;
    for (const t of tables) {
      const r = await db
        .prepare(`SELECT COUNT(*) AS pv, COALESCE(SUM(CASE WHEN verdict IN ('clean','suspect') THEN 1 ELSE 0 END), 0) AS h FROM ${t} WHERE site_id = ? AND ts >= ? AND ts < ? AND event = 'pageview'`)
        .bind(site.site_id, winStart, now)
        .first<{ pv: number; h: number }>();
      pv += Number(r?.pv ?? 0);
      human += Number(r?.h ?? 0);
    }
    if (pv >= minPv) {
      const sharePct = Math.round((human / pv) * 1000) / 10;
      if (sharePct < minHumanPct) {
        return {
          triggered: true,
          severity: 'warn',
          title: `Human Share Dropped on ${site.name}: ${sharePct}%`,
          summary: `Only ${sharePct}% of ${pv} pageviews in the last ${windowHours}h were human (threshold: >= ${minHumanPct}%).`,
          metrics: { human_share_pct: sharePct, pv, min_human_pct: minHumanPct, window_hours: windowHours },
        };
      }
    }
    return null;
  }

  if (rule.rule_type === 'revenue_received') {
    const minAmount = Math.max(0.01, Number(th.min_amount_usd ?? th.threshold ?? 0.01));
    try {
      const r = await db
        .prepare('SELECT COUNT(*) AS orders, COALESCE(SUM(amount_usd), 0) AS total FROM revenue_events WHERE site_id = ? AND ts >= ? AND ts < ?')
        .bind(site.site_id, winStart, now)
        .first<{ orders: number; total: number }>();
      const total = Math.round(Number(r?.total ?? 0) * 100) / 100;
      if (total >= minAmount && (r?.orders ?? 0) > 0) {
        return {
          triggered: true,
          severity: 'info',
          title: `Revenue Received on ${site.name}: $${total.toFixed(2)}`,
          summary: `${site.name} earned $${total.toFixed(2)} across ${r!.orders} order(s) in the last ${windowHours}h.`,
          metrics: { revenue_usd: total, orders: r!.orders, window_hours: windowHours },
        };
      }
    } catch { /* ignore */ }
    return null;
  }

  if (rule.rule_type === 'traffic_zero') {
    const min7dPv = Math.max(1, Number(th.min_7d_pv ?? 10));
    let recentPv = 0;
    for (const t of tables) {
      const r = await db
        .prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE site_id = ? AND ts >= ? AND ts < ? AND event = 'pageview' AND verdict NOT IN ('bot','crawler')`)
        .bind(site.site_id, winStart, now)
        .first<{ n: number }>();
      recentPv += Number(r?.n ?? 0);
    }
    if (recentPv === 0) {
      const prev7d = await db
        .prepare('SELECT COALESCE(SUM(pv), 0) AS pv FROM rollup_site_daily WHERE site_id = ? ORDER BY day DESC LIMIT 7')
        .bind(site.site_id)
        .first<{ pv: number }>();
      const base7d = Number(prev7d?.pv ?? 0);
      if (base7d >= min7dPv) {
        return {
          triggered: true,
          severity: 'critical',
          title: `Zero Traffic Alert on ${site.name} (${windowHours}h silent)`,
          summary: `${site.name} recorded 0 human pageviews in the last ${windowHours}h (7d rollup had ${base7d} PV). Check site uptime or f.js embed!`,
          metrics: { recent_pv: 0, baseline_7d_pv: base7d, window_hours: windowHours },
        };
      }
    }
    return null;
  }

  if (rule.rule_type === 'traffic_drop' || rule.rule_type === 'traffic_spike') {
    let curPv = 0;
    for (const t of tables) {
      const r = await db
        .prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE site_id = ? AND ts >= ? AND ts < ? AND event = 'pageview' AND verdict NOT IN ('bot','crawler')`)
        .bind(site.site_id, winStart, now)
        .first<{ n: number }>();
      curPv += Number(r?.n ?? 0);
    }
    const baseRow = await db
      .prepare('SELECT AVG(pv) AS avg_pv, COUNT(*) AS days FROM (SELECT pv FROM rollup_site_daily WHERE site_id = ? ORDER BY day DESC LIMIT 14)')
      .bind(site.site_id)
      .first<{ avg_pv: number | null; days: number }>();
    const avgDaily = Number(baseRow?.avg_pv ?? 0);
    const scaledBase = avgDaily * (windowHours / 24);
    const minBase = Math.max(1, Number(th.min_baseline_pv ?? 20));
    if (scaledBase < minBase || (baseRow?.days ?? 0) < 2) return null;

    const ratio = curPv / scaledBase;
    if (rule.rule_type === 'traffic_drop') {
      const dropRatio = Number(th.drop_ratio ?? th.threshold ?? 0.4);
      if (ratio <= dropRatio) {
        return {
          triggered: true,
          severity: 'critical',
          title: `Traffic Drop on ${site.name}: ${curPv} PV (${Math.round(ratio * 100)}% of baseline)`,
          summary: `${site.name} dropped to ${curPv} human PV in ${windowHours}h vs ${Math.round(scaledBase)} expected (${Math.round(ratio * 100)}%).`,
          metrics: { cur_pv: curPv, expected_pv: Math.round(scaledBase), ratio: Math.round(ratio * 100) / 100 },
        };
      }
    } else {
      const spikeRatio = Number(th.spike_ratio ?? th.threshold ?? 2.5);
      const minPv = Math.max(1, Number(th.min_pv ?? 30));
      if (curPv >= minPv && ratio >= spikeRatio) {
        return {
          triggered: true,
          severity: 'info',
          title: `Traffic Spike on ${site.name}: ${curPv} PV (${ratio.toFixed(1)}× baseline)`,
          summary: `${site.name} surged to ${curPv} human PV in ${windowHours}h — ${ratio.toFixed(1)}× the ${Math.round(scaledBase)} baseline!`,
          metrics: { cur_pv: curPv, expected_pv: Math.round(scaledBase), ratio: Math.round(ratio * 100) / 100 },
        };
      }
    }
    return null;
  }

  if (rule.rule_type === 'milestone_reached') {
    const targetVisitors = Math.max(1, Number(th.threshold_visitors ?? th.threshold ?? 100));
    const pToday = parsePeriod(String(th.period ?? 'today'), site.timezone, now);
    const ov = await overview(db, site.site_id, pToday, [], false);
    const uv = ov.uv_clean ?? ov.uv ?? 0;
    if (uv >= targetVisitors) {
      return {
        triggered: true,
        severity: 'info',
        title: `Milestone Reached on ${site.name}: ${uv} visitors!`,
        summary: `${site.name} crossed ${targetVisitors} human visitors (${uv} recorded in ${String(th.period ?? 'today')}).`,
        metrics: { visitors: uv, target_visitors: targetVisitors },
      };
    }
    return null;
  }

  return null;
}

/** Cron evaluator for all enabled proactive alert rules with per-(rule, site) cooldown deduplication. */
export async function evaluateAlertRules(
  db: D1Database,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
  consoleOrigin?: string,
): Promise<{ rules_checked: number; alerts_sent: number; skipped_cooldown: number }> {
  if (!consoleOrigin) {
    try {
      const domRow = await db
        .prepare("SELECT value FROM instance_settings WHERE key = 'primary_domain'")
        .first<{ value: string | null }>();
      const dom = domRow?.value?.trim();
      consoleOrigin = dom ? (dom.startsWith('http') ? dom : `https://${dom}`) : 'https://pvuv.ai';
    } catch {
      consoleOrigin = 'https://pvuv.ai';
    }
  }
  let rules: AlertRuleRow[] = [];
  try {
    rules = (await db.prepare('SELECT * FROM alert_rules WHERE enabled = 1 LIMIT 100').all<AlertRuleRow>()).results;
  } catch {
    return { rules_checked: 0, alerts_sent: 0, skipped_cooldown: 0 };
  }
  if (!rules.length) return { rules_checked: 0, alerts_sent: 0, skipped_cooldown: 0 };

  const activeSites = (
    await db
      .prepare("SELECT site_id, owner_id, name, COALESCE(timezone, 'UTC') AS timezone FROM sites WHERE status = 'active' AND deleted_at IS NULL AND name != '__pvuv_selftest'")
      .all<{ site_id: string; owner_id: string; name: string; timezone: string }>()
  ).results;

  let alertsSent = 0;
  let skippedCooldown = 0;

  for (const rule of rules) {
    const cooldownMs = Math.max(5, rule.cooldown_minutes || 180) * 60_000;
    const targets = activeSites.filter((s) =>
      s.owner_id === rule.owner_id && (rule.site_id === '*' || s.site_id === rule.site_id),
    );

    for (const site of targets) {
      // Per-(rule, site) cooldown check
      const lastDeliv = await db
        .prepare('SELECT MAX(created_at) AS ts FROM alert_deliveries WHERE rule_id = ? AND site_id = ? AND ok = 1')
        .bind(rule.id, site.site_id)
        .first<{ ts: number | null }>()
        .catch(() => null);
      const lastTs = lastDeliv?.ts ?? (rule.site_id !== '*' ? rule.last_triggered_at : null);
      if (lastTs != null && now - lastTs < cooldownMs) {
        skippedCooldown++;
        continue;
      }

      let evalRes: SiteAlertEval | null = null;
      try {
        evalRes = await evaluateRuleForSite(db, rule, site, now);
      } catch (err) {
        console.error('alert rule eval failed', rule.id, site.site_id, err);
        continue;
      }
      if (!evalRes || !evalRes.triggered) continue;

      const delivery = await deliverAlert(
        db,
        rule,
        {
          event: 'pvuv.alert',
          rule_id: rule.id,
          rule_type: rule.rule_type,
          severity: evalRes.severity,
          site_id: site.site_id,
          site_name: site.name,
          title: evalRes.title,
          summary: evalRes.summary,
          metrics: evalRes.metrics,
          dashboard_url: `${consoleOrigin.replace(/\/+$/, '')}/site.html?id=${encodeURIComponent(site.site_id)}`,
          triggered_at: new Date(now).toISOString(),
        },
        now,
        fetchImpl,
      );

      if (delivery.ok) {
        alertsSent++;
        await db
          .prepare('UPDATE alert_rules SET last_triggered_at = ? WHERE id = ?')
          .bind(now, rule.id)
          .run()
          .catch(() => {});
      }
    }
  }

  return { rules_checked: rules.length, alerts_sent: alertsSent, skipped_cooldown: skippedCooldown };
}

// ============================================================================
// 4. Agent Onboarding Kit & Self-Verification
// ============================================================================

type SiteArchetype = 'tool' | 'game' | 'content' | 'saas';

const ARCHETYPE_EVENTS: Record<SiteArchetype, Array<{ event_name: string; description: string; required_props: string[] }>> = {
  tool: [
    { event_name: 'tool_input_loaded', description: 'User uploaded or pasted input into the tool', required_props: ['format'] },
    { event_name: 'tool_process_complete', description: 'Core tool processing succeeded', required_props: ['duration_ms'] },
    { event_name: 'tool_export', description: 'User downloaded or copied the output', required_props: ['format'] },
    { event_name: 'upgrade_click', description: 'Clicked pro/upgrade CTA', required_props: ['placement'] },
  ],
  game: [
    { event_name: 'game_start', description: 'Player started a new round/session', required_props: ['mode'] },
    { event_name: 'round_complete', description: 'Player finished a round or generated wrapped card', required_props: ['score'] },
    { event_name: 'share_result', description: 'Player shared result card/link', required_props: ['channel'] },
    { event_name: 'unlock_click', description: 'Clicked paid unlock or cosmetic CTA', required_props: ['product'] },
  ],
  content: [
    { event_name: 'article_read_75', description: 'Reader scrolled past 75% of article', required_props: ['slug'] },
    { event_name: 'newsletter_signup', description: 'Reader subscribed to email list', required_props: ['source'] },
    { event_name: 'cta_click', description: 'Clicked primary inline or sidebar CTA', required_props: ['label'] },
    { event_name: 'share_click', description: 'Shared page to social or copied link', required_props: ['channel'] },
  ],
  saas: [
    { event_name: 'signup', description: 'User created an account', required_props: ['method'] },
    { event_name: 'onboarding_complete', description: 'User completed initial setup', required_props: ['steps'] },
    { event_name: 'feature_used', description: 'Activated a core product feature', required_props: ['feature'] },
    { event_name: 'checkout_start', description: 'Opened billing or Stripe checkout', required_props: ['plan'] },
  ],
};

function resolveArchetype(raw: unknown, name: string, domains: string[]): SiteArchetype {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'tool' || s === 'game' || s === 'content' || s === 'saas') return s;
  const inferred = inferBuildingArchetype({ site_id: 'new', name, domains, level: 3 });
  if (inferred === 'arcade' || inferred === 'racing' || inferred === 'puzzle') return 'game';
  if (inferred === 'tool' || inferred === 'starter' || inferred === 'cinema' || inferred === 'music') return 'tool';
  if (inferred === 'content' || inferred === 'gallery' || inferred === 'chalet' || inferred === 'bank') return 'content';
  return 'saas';
}

export async function onboardSiteForAgent(
  db: D1Database,
  ownerId: string,
  body: Record<string, unknown>,
  opts: { consoleOrigin: string; ingestHost: string; siteConfigKv?: KVNamespace },
  now: number = Date.now(),
) {
  const consoleOrigin = opts.consoleOrigin.replace(/\/+$/, '');
  const ingestHost = opts.ingestHost.replace(/^https?:\/\//, '').replace(/\/+$/, '') || 'in.pvuv.ai';

  let siteRow: {
    site_id: string; name: string; allowed_domains: string; timezone: string; adguard_mode: string; adclient: string | null;
  } | null = null;
  let created = false;

  const existingSiteId = typeof body.site_id === 'string' ? body.site_id.trim() : '';
  if (existingSiteId) {
    siteRow = await db
      .prepare("SELECT site_id, name, allowed_domains, timezone, adguard_mode, adclient FROM sites WHERE site_id = ? AND owner_id = ? AND deleted_at IS NULL")
      .bind(existingSiteId, ownerId)
      .first();
    if (!siteRow) throw new ApiError(404, 'site not found');
  } else {
    const rawDomains = Array.isArray(body.domains)
      ? body.domains
      : String(body.domains ?? body.domain ?? '').split(',');
    const domains = rawDomains
      .map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
      .filter((d) => /^[a-z0-9.-]+$/.test(d));
    const name = String(body.name ?? domains[0] ?? '').trim().slice(0, 100);
    if (!name || domains.length === 0) {
      throw new ApiError(400, 'either site_id, or name + at least one valid domain is required');
    }

    // Reuse existing active site matching the primary domain unless reuse_existing === false
    if (body.reuse_existing !== false) {
      const existingList = (
        await db
          .prepare("SELECT site_id, name, allowed_domains, timezone, adguard_mode, adclient FROM sites WHERE owner_id = ? AND deleted_at IS NULL AND status = 'active'")
          .bind(ownerId)
          .all<{ site_id: string; name: string; allowed_domains: string; timezone: string; adguard_mode: string; adclient: string | null }>()
      ).results;
      siteRow = existingList.find((s) => parseDomainsSafe(s.allowed_domains).includes(domains[0])) ?? null;
    }

    if (!siteRow) {
      const siteId = generateSiteId();
      const timezone = String(body.timezone ?? 'UTC').trim() || 'UTC';
      const adguardMode = ['off', 'loose', 'balanced', 'strict'].includes(String(body.adguard_mode ?? 'off'))
        ? String(body.adguard_mode)
        : 'off';
      const shadowUntil = now + Math.max(0, CONFIG.adguard.shadow_days) * 86_400_000;

      await db
        .prepare(
          `INSERT INTO sites (site_id, name, owner_id, allowed_domains, adguard_mode, adclient, timezone, engaged_seconds, shadow_until, created_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, 15, ?, ?)`,
        )
        .bind(siteId, name, ownerId, JSON.stringify(domains), adguardMode, timezone, shadowUntil, now)
        .run();

      if (opts.siteConfigKv) {
        await opts.siteConfigKv.put(`site:${siteId}`, JSON.stringify({
          site_id: siteId,
          allowed_domains: domains,
          adguard_mode: adguardMode,
          adclient: null,
          status: 'active',
          shadow_until: shadowUntil,
        }), { expirationTtl: 300 }).catch(() => {});
      }

      siteRow = {
        site_id: siteId,
        name,
        allowed_domains: JSON.stringify(domains),
        timezone,
        adguard_mode: adguardMode,
        adclient: null,
      };
      created = true;
    }
  }

  const domains = parseDomainsSafe(siteRow.allowed_domains);
  const archetype = resolveArchetype(body.archetype, siteRow.name, domains);
  const recEvents = ARCHETYPE_EVENTS[archetype];

  // Seed tracking plan rows if requested or newly created
  if (created || body.seed_tracking_plan === true) {
    for (const ev of recEvents) {
      await db
        .prepare(
          `INSERT INTO tracking_plans (site_id, event_name, description, required_props, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(site_id, event_name) DO NOTHING`,
        )
        .bind(siteRow.site_id, ev.event_name, ev.description, JSON.stringify(ev.required_props), now, now)
        .run()
        .catch(() => {});
    }
  }

  const attrs = [`data-site="${siteRow.site_id}"`, `data-api="https://${ingestHost}"`];
  if (siteRow.adguard_mode && siteRow.adguard_mode !== 'off') attrs.push(`data-adguard="${siteRow.adguard_mode}"`);
  if (siteRow.adclient) attrs.push(`data-adclient="${siteRow.adclient}"`);
  const embedSnippet = `<script defer src="${consoleOrigin}/f.js"\n        ${attrs.join('\n        ')}></script>`;

  const revenueSnippet = `window.pvuv && window.pvuv('revenue', { amount: 9.99, currency: 'USD', orderId: 'ord_' + Date.now(), product: 'pro_plan' });`;
  const experimentSnippet = `window.pvuv && window.pvuv('experiment', { experiment: 'hero_cta_v1', variant: 'B' });`;

  const recommendedEvents = recEvents.map((ev) => ({
    ...ev,
    snippet: `window.pvuv && window.pvuv('event', '${ev.event_name}', { ${ev.required_props.map((p) => `${p}: '...'`).join(', ')} });`,
  }));

  const codingAgentPrompt = [
    `# PVUV Analytics Integration Spec — ${siteRow.name} (\`${siteRow.site_id}\`)`,
    '',
    `## 1. Add Embed Script (before \`</head>\` in root layout)`,
    '```html',
    embedSnippet,
    '```',
    '',
    `## 2. Core Custom Events (Archetype: \`${archetype}\`)`,
    ...recommendedEvents.map((e) => `- **\`${e.event_name}\`** (${e.description}):\n  \`${e.snippet}\``),
    '',
    `## 3. Optional: Revenue Attribution & A/B Experiments`,
    '```js',
    '// Revenue (idempotent by orderId; or configure Stripe webhook in Console)',
    revenueSnippet,
    '// A/B experiment exposure',
    experimentSnippet,
    '```',
    '',
    `## 4. Tag Key CTAs for Click Map`,
    'Add `data-pvuv-zone="hero-cta"` (or similar concise zone IDs) to primary buttons.',
    '',
    `## 5. Self-Verify After Deploying`,
    `Open \`https://${domains[0] || 'your-site.com'}/?pvuv_test=1\` once in a browser, then invoke MCP tool \`verify_site_ingestion(site_id="${siteRow.site_id}", minutes=30)\` or call:`,
    '```bash',
    `curl -X POST "${consoleOrigin}/api/sites/${siteRow.site_id}/verify-ingestion" \\`,
    `  -H "Authorization: Bearer <YOUR_KEY>" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{"minutes":30}'`,
    '```',
    '',
    `## 6. Drop a Release Annotation`,
    `Invoke MCP tool \`create_annotation(site_id="${siteRow.site_id}", event_date="<YYYY-MM-DD>", title="Integrated pvuv analytics", category="release")\`.`,
  ].join('\n');

  return {
    created,
    site_id: siteRow.site_id,
    name: siteRow.name,
    domains,
    timezone: siteRow.timezone,
    archetype,
    embed_snippet: embedSnippet,
    recommended_events: recommendedEvents,
    revenue_snippet: revenueSnippet,
    experiment_snippet: experimentSnippet,
    dashboard_url: `${consoleOrigin}/site.html?id=${encodeURIComponent(siteRow.site_id)}`,
    coding_agent_prompt: codingAgentPrompt,
  };
}

export async function verifySiteIngestion(
  db: D1Database,
  siteId: string,
  opts: {
    minutes?: number;
    path?: string | null;
    event_name?: string | null;
    test_tag?: string | null;
    consoleOrigin?: string;
    checkSdk?: boolean;
  } = {},
  now: number = Date.now(),
  fetchImpl?: FetchLike,
) {
  const site = await db
    .prepare('SELECT site_id, name, allowed_domains, status, deleted_at FROM sites WHERE site_id = ?')
    .bind(siteId)
    .first<{ site_id: string; name: string; allowed_domains: string; status: string; deleted_at: number | null }>();
  if (!site) throw new ApiError(404, 'site not found');

  const minutes = Math.min(Math.max(Math.round(Number(opts.minutes ?? 60)) || 60, 1), 1440);
  const startTs = now - minutes * 60_000;
  const tables = await eventTables(db, startTs, now);

  let totalEvents = 0;
  let pageviews = 0;
  let customEvents = 0;
  let cleanEvents = 0;
  let matchedEvents = 0;
  let latestTs = 0;
  const eventNames = new Set<string>();
  const pathsSeen = new Set<string>();
  const recentRows: Array<{ ts: number; event: string; path: string; verdict: string; url: string }> = [];

  for (const t of tables) {
    const agg = await db
      .prepare(
        `SELECT COUNT(*) AS n,
           COALESCE(SUM(CASE WHEN event = 'pageview' THEN 1 ELSE 0 END), 0) AS pv,
           COALESCE(SUM(CASE WHEN event NOT IN (${RESERVED_EVENTS_SQL}) THEN 1 ELSE 0 END), 0) AS custom,
           COALESCE(SUM(CASE WHEN verdict = 'clean' THEN 1 ELSE 0 END), 0) AS clean,
           MAX(ts) AS last_ts
         FROM ${t} WHERE site_id = ? AND ts >= ? AND ts <= ?`,
      )
      .bind(siteId, startTs, now + 60_000)
      .first<{ n: number; pv: number; custom: number; clean: number; last_ts: number | null }>();
    totalEvents += Number(agg?.n ?? 0);
    pageviews += Number(agg?.pv ?? 0);
    customEvents += Number(agg?.custom ?? 0);
    cleanEvents += Number(agg?.clean ?? 0);
    if (agg?.last_ts && agg.last_ts > latestTs) latestTs = agg.last_ts;

    const filterClauses = ['site_id = ?', 'ts >= ?', 'ts <= ?'];
    const filterBinds: unknown[] = [siteId, startTs, now + 60_000];
    if (opts.path) { filterClauses.push('path = ?'); filterBinds.push(opts.path); }
    if (opts.event_name) { filterClauses.push('event = ?'); filterBinds.push(opts.event_name); }
    if (opts.test_tag) {
      filterClauses.push('(url LIKE ? OR props LIKE ?)');
      const like = `%${opts.test_tag}%`;
      filterBinds.push(like, like);
    }

    const matched = await db
      .prepare(`SELECT ts, event, path, verdict, url FROM ${t} WHERE ${filterClauses.join(' AND ')} ORDER BY ts DESC LIMIT 15`)
      .bind(...filterBinds)
      .all<{ ts: number; event: string; path: string; verdict: string; url: string }>();
    matchedEvents += matched.results.length;
    for (const r of matched.results) {
      eventNames.add(r.event);
      pathsSeen.add(r.path);
      recentRows.push(r);
    }
  }

  recentRows.sort((a, b) => b.ts - a.ts);

  const sessRow = await db
    .prepare('SELECT COUNT(*) AS n FROM sessions WHERE site_id = ? AND last_active_at >= ?')
    .bind(siteId, startTs)
    .first<{ n: number }>();
  const recentSessions = Number(sessRow?.n ?? 0);

  let sdkCheck: { ok: boolean; status: number; url: string } | null = null;
  if (opts.checkSdk && opts.consoleOrigin && fetchImpl) {
    const sdkUrl = `${opts.consoleOrigin.replace(/\/+$/, '')}/f.js`;
    try {
      const res = await fetchImpl(sdkUrl, { method: 'HEAD' });
      sdkCheck = { ok: res.ok, status: res.status, url: sdkUrl };
    } catch {
      sdkCheck = { ok: false, status: 0, url: sdkUrl };
    }
  }

  const siteActive = site.status === 'active' && site.deleted_at == null;
  const hasMatching = opts.path || opts.event_name || opts.test_tag ? matchedEvents > 0 : totalEvents > 0;
  const ok = siteActive && hasMatching;

  const checks = [
    { name: 'site_active', ok: siteActive, detail: siteActive ? 'Site is active' : `Site status is ${site.status}` },
    { name: 'events_ingested', ok: totalEvents > 0, detail: `${totalEvents} event(s) (${pageviews} PV, ${customEvents} custom, ${cleanEvents} clean) in last ${minutes}m` },
    { name: 'consumer_sessions', ok: recentSessions > 0 || totalEvents === 0, detail: `${recentSessions} session row(s) updated in last ${minutes}m` },
  ];
  if (opts.path || opts.event_name || opts.test_tag) {
    checks.push({
      name: 'filter_match',
      ok: matchedEvents > 0,
      detail: `${matchedEvents} event(s) matched filter (${[opts.path && `path=${opts.path}`, opts.event_name && `event=${opts.event_name}`, opts.test_tag && `tag=${opts.test_tag}`].filter(Boolean).join(', ')})`,
    });
  }
  if (sdkCheck) {
    checks.push({ name: 'sdk_delivery', ok: sdkCheck.ok, detail: `HEAD ${sdkCheck.url} → HTTP ${sdkCheck.status}` });
  }

  return {
    ok,
    site_id: siteId,
    site_name: site.name,
    allowed_domains: parseDomainsSafe(site.allowed_domains),
    window_minutes: minutes,
    totals: {
      events: totalEvents,
      pageviews,
      custom_events: customEvents,
      clean_events: cleanEvents,
      sessions: recentSessions,
      matched_events: matchedEvents,
    },
    latest_event_at: latestTs ? new Date(latestTs).toISOString() : null,
    lag_seconds: latestTs ? Math.max(0, Math.round((now - latestTs) / 1000)) : null,
    events_seen: [...eventNames].slice(0, 20),
    paths_seen: [...pathsSeen].slice(0, 20),
    recent_events: recentRows.slice(0, 10),
    checks,
    next_steps: ok
      ? ['Ingestion verified! Events are flowing through ingest → queue → consumer → D1 cleanly.']
      : [
        'Confirm <script defer src=".../f.js" data-site="..." data-api="..."> is present in the page HTML.',
        `Confirm the visiting hostname is listed in allowed_domains: ${parseDomainsSafe(site.allowed_domains).join(', ')}.`,
        'Check DevTools Network tab for POST /in returning 202/204.',
      ],
  };
}
