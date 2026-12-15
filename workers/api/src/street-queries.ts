/**
 * Concept C (3D Tactile Clay Isometric "Site Street / 经营街区") backend query layer.
 * Shared by workers/api (token/session auth) and workers/console (owner session).
 *
 * Endpoints powered:
 *   1. sitesStreetSummary(db, sites, periodToken) — ONE fast batched pass for `/sites` Street View
 *      returning per-site visitors, pageviews, human_share, blocked_bots, goals_count,
 *      revenue_total, friction_count, top_source, hourly_visitors[24], business_grade, level.
 *   2. siteBriefing(db, site, period) — Restrained Business Grade & Daily Briefing drawer for `/site`.
 */

import { localYMD, localDaySpan, localDaySpansInRange, addDays, dayStr, tzOffsetMs, safeTimezone } from '../../../shared/tz';
import { RESERVED_EVENTS_SQL, unionAllBalanced } from '../../../shared/events';
import { sessionEngagedDurationSql } from '../../../shared/ids';
import { canonicalSource } from '../../../shared/source';
import {
  computeSiteLevel, inferBuildingArchetype, computeBusinessGrade, computeStreetGrade,
  type BuildingArchetype, type BusinessGradeLetter, type GradeSubScores, type LevelInfo,
} from '../../../shared/tycoon';
import { parsePeriod, eventTables, buildLocalDayCaseSql, groupMissingSpansBySiteSet, resolveSiteCreatedAt, roundRate, overview, vitals, breakdown, timeseries, type Period } from './queries';
import { briefingFrictionSummary, type BriefingFrictionResult } from './deep-queries';
import { normalizeSiteLifecycle, type SiteLifecycleStatus } from './site-lifecycle';

export interface StreetSiteMeta {
  site_id: string;
  name?: string;
  allowed_domains?: string | null;
  timezone?: string | null;
  created_at?: number | null;
  lifecycle_status?: string | null;
  status_changed_at?: number | null;
  parked?: number | boolean | null;
  parked_at?: number | null;
}

export interface HourlyBucket {
  slot: number;      // 0..23 index in the returned sequence
  hour: number;      // local clock hour 0..23
  label: string;     // "00:00" .. "23:00"
  visitors: number;
  pageviews: number;
  conversions: number;
  bots: number;
}

export interface Hourly24hAggregate {
  hour: number;      // local clock hour 0..23
  label: string;     // "00:00" .. "23:00"
  visitors: number;
  conversions: number;
  bots: number;
}

export interface SiteSourceMix {
  search: number;
  ai: number;
  direct: number;
  other: number;
}

export interface StreetSiteSummary {
  site_id: string;
  visitors: number;
  uv: number;
  uv_clean: number;
  pageviews: number;
  pv: number;
  sessions: number;
  clean_count: number;
  suspect_count: number;
  bot_count: number;
  crawler_count: number;
  human_share: number | null; // 0..100 rounded to 1 decimal, null when pv=0
  blocked_bots: number;
  goals_count: number;
  revenue_total: number;
  rpv: number;
  friction_count: number;
  friction_breakdown: {
    rage: number;
    dead: number;
    errors: number;
    quick_backs: number;
    hits_404: number;
  };
  top_source: string | null;
  top_source_visitors: number;
  source_mix: SiteSourceMix;
  hourly_visitors: HourlyBucket[];
  business_grade: BusinessGradeLetter;
  grade_score: number;
  has_data: boolean;
  sub_scores: GradeSubScores;
  level: 1 | 2 | 3 | 4 | 5;
  level_info: LevelInfo;
  archetype_default: BuildingArchetype;
  lifecycle_status: SiteLifecycleStatus;
  status_changed_at: number | null;
  parked: boolean;
  parked_at: number | null;
  sandboxed: boolean;
}

export interface StreetSummaryResponse {
  period: { token: string; start: string; end: string; sub_day: boolean };
  uv_approx: boolean;
  hourly_labels: string[];
  hourly24h: Hourly24hAggregate[];
  totals: {
    visitors: number;
    pageviews: number;
    blocked_bots: number;
    human_share: number | null;
    goals_count: number;
    revenue_total: number;
    friction_count: number;
    business_grade: BusinessGradeLetter;
    grade_score: number;
  };
  sites: StreetSiteSummary[];
}

const SUMMARY_CHUNK = 50;
const RAW_WINDOW_CAP_DAYS = 31;

function parseDomainsSafe(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function hybridSplitLocal(period: Period) {
  const t = localYMD(period.now, period.tz);
  const todayStr = dayStr(t.y, t.m0, t.d);
  const includesToday = period.start <= todayStr && todayStr <= period.end;
  const y = addDays(t.y, t.m0, t.d, -1);
  const ydayStr = dayStr(y.y, y.m0, y.d);
  const pastEnd = period.end < todayStr ? period.end : ydayStr;
  return {
    hasPast: !period.subDay && period.start <= pastEnd,
    pastStart: period.start,
    pastEnd,
    today: period.subDay
      ? { day: todayStr, startTs: period.startTs, endTs: period.endTs }
      : (includesToday ? localDaySpan(period.tz, t.y, t.m0, t.d) : null),
  };
}

function buildHourOrder(period: Period): Array<{ hour: number; label: string }> {
  if (period.subDay) {
    const off = tzOffsetMs(period.now, period.tz);
    const startLocalHour = Math.floor((period.startTs + off) / 3_600_000) % 24;
    const base = ((startLocalHour % 24) + 24) % 24;
    return Array.from({ length: 24 }, (_, idx) => {
      const h = (base + idx) % 24;
      return { hour: h, label: `${String(h).padStart(2, '0')}:00` };
    });
  }
  return Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    label: `${String(h).padStart(2, '0')}:00`,
  }));
}

interface SiteAcc {
  meta: StreetSiteMeta;
  pv: number;
  uv: number;
  uv_clean: number;
  sessions: number;
  clean_count: number;
  suspect_count: number;
  bot_count: number;
  crawler_count: number;
  goals_count: number;
  event_revenue: number;
  ledger_revenue: number;
  rage: number;
  dead: number;
  errors: number;
  quick_backs: number;
  hits_404: number;
  bounce_num: number;
  bounce_den: number;
  dur_num: number;
  dur_den: number;
  lcp_sum: number; lcp_n: number;
  cls_sum: number; cls_n: number;
  inp_sum: number; inp_n: number;
  sources: Map<string, number>;
  hourlyByClock: Array<{ visitors: number; pageviews: number; conversions: number; bots: number }>;
  hourOrder: Array<{ hour: number; label: string }>;
}

function emptyAcc(meta: StreetSiteMeta, hourOrder: Array<{ hour: number; label: string }>): SiteAcc {
  return {
    meta,
    pv: 0, uv: 0, uv_clean: 0, sessions: 0,
    clean_count: 0, suspect_count: 0, bot_count: 0, crawler_count: 0,
    goals_count: 0, event_revenue: 0, ledger_revenue: 0,
    rage: 0, dead: 0, errors: 0, quick_backs: 0, hits_404: 0,
    bounce_num: 0, bounce_den: 0, dur_num: 0, dur_den: 0,
    lcp_sum: 0, lcp_n: 0, cls_sum: 0, cls_n: 0, inp_sum: 0, inp_n: 0,
    sources: new Map(),
    hourlyByClock: Array.from({ length: 24 }, () => ({ visitors: 0, pageviews: 0, conversions: 0, bots: 0 })),
    hourOrder,
  };
}

const SEARCH_SRC_RE = /google|bing|duckduckgo|yahoo|baidu|yandex|ecosia|brave|startpage|qwant|sogou|so\.com|naver/i;
const AI_SRC_RE = /chatgpt|openai|perplexity|claude|anthropic|gemini|copilot|deepseek|poe|phind|you\.com|kagi|grok|kimi|doubao|mistral/i;

function classifySourceMix(sources: Map<string, number>): SiteSourceMix {
  let search = 0;
  let ai = 0;
  let direct = 0;
  let other = 0;
  for (const [src, cnt] of sources.entries()) {
    const n = Math.max(0, Number(cnt) || 0);
    if (!n) continue;
    if (src === '(direct)' || src === 'Direct') direct += n;
    else if (AI_SRC_RE.test(src)) ai += n;
    else if (SEARCH_SRC_RE.test(src)) search += n;
    else other += n;
  }
  return { search, ai, direct, other };
}

/**
 * Batched per-site summary for Concept C "Site Street / 经营街区".
 * Executes ~4 indexed batched D1 queries across all sites instead of N*K per-site queries.
 */
export async function sitesStreetSummary(
  db: D1Database,
  sites: StreetSiteMeta[],
  periodToken: string | null,
  now: number = Date.now(),
): Promise<StreetSummaryResponse> {
  const token = (periodToken || 'today').trim() || 'today';
  const defaultPeriod = parsePeriod(token, safeTimezone(sites[0]?.timezone), now);
  const defaultHourOrder = buildHourOrder(defaultPeriod);

  if (sites.length === 0) {
    return {
      period: { token, start: defaultPeriod.start, end: defaultPeriod.end, sub_day: !!defaultPeriod.subDay },
      uv_approx: false,
      hourly_labels: defaultHourOrder.map((x) => x.label),
      hourly24h: defaultHourOrder.map((x) => ({ hour: x.hour, label: x.label, visitors: 0, conversions: 0, bots: 0 })),
      totals: {
        visitors: 0, pageviews: 0, blocked_bots: 0, human_share: null,
        goals_count: 0, revenue_total: 0, friction_count: 0,
        business_grade: '–', grade_score: 0,
      },
      sites: [],
    };
  }

  let uvApprox = false;
  const createdAtMap = await resolveSiteCreatedAt(db, sites);
  const accMap = new Map<string, SiteAcc>();
  const byTz = new Map<string, StreetSiteMeta[]>();

  for (const s of sites) {
    const tz = safeTimezone(s.timezone);
    const list = byTz.get(tz) ?? [];
    list.push(s);
    byTz.set(tz, list);
  }

  for (const [tz, group] of byTz) {
    const period = parsePeriod(token, tz, now);
    const split = hybridSplitLocal(period);
    const hourOrder = buildHourOrder(period);
    const offsetMs = tzOffsetMs(now, tz);
    if (split.hasPast && period.start !== period.end) uvApprox = true;

    for (const s of group) {
      accMap.set(s.site_id, emptyAcc(s, hourOrder));
    }

    // Raw scan fallback window capped to <=31 days so 90d/this_year stays fast on D1
    const rawStartTs = Math.max(period.startTs, period.endTs - RAW_WINDOW_CAP_DAYS * 86_400_000);
    const rawEndTs = period.endTs;
    const rawStartYmd = localYMD(rawStartTs, tz);
    const rawEndYmd = localYMD(Math.max(rawStartTs, rawEndTs - 1), tz);
    const pastFallbackSpans = (!period.subDay && split.hasPast)
      ? localDaySpansInRange(
          tz,
          dayStr(rawStartYmd.y, rawStartYmd.m0, rawStartYmd.d) > split.pastStart
            ? dayStr(rawStartYmd.y, rawStartYmd.m0, rawStartYmd.d)
            : split.pastStart,
          split.pastEnd,
        )
      : [];

    for (let i = 0; i < group.length; i += SUMMARY_CHUNK) {
      const chunk = group.slice(i, i + SUMMARY_CHUNK);
      const ids = chunk.map((s) => s.site_id);
      const marks = ids.map(() => '?').join(',');

      // Track rolled-up days per site:
      //  - rolledUpDays: day has core rollup_site_daily row (pv/uv/sessions/verdicts/goals/rev) + rollup_source_daily
      //  - perfRolledDays: day has v32 rollup columns (uv_clean/friction/404/vitals + rollup_site_hourly)
      //  - v3SessRolledDays: day has v33 exact clean session bounce/dwell sums (rollup_version >= 3)
      const rolledUpDays = new Map<string, Set<string>>();
      const perfRolledDays = new Map<string, Set<string>>();
      const v3SessRolledDays = new Map<string, Set<string>>();
      // Sites with any rolled-up day BEFORE the 31-day fallback cap that is still
      // rollup_version < 3 must fall back to full-period sessions aggregation for
      // bounce/dwell so >31d history is never silently dropped during v3 rollout.
      const preCapUnbackfilledEngSites = new Set<string>();
      const pastFallbackStartDay = pastFallbackSpans.length > 0 ? pastFallbackSpans[0].day : null;

      // 1. Read rollup_site_daily FIRST (fast PK lookup) so we know EXACTLY which
      //    past days are already pre-aggregated and avoid scanning 30 days of raw
      //    events only to discard them!
      if (split.hasPast) {
        type RollupStreetRow = {
          site_id: string; day: string; pv: number; uv: number; sessions: number;
          clean_count: number; suspect_count: number; bot_count: number; crawler_count: number;
          conversions: number; revenue_usd: number;
          uv_clean?: number; rage_count?: number; dead_count?: number; err_count?: number;
          quick_back_count?: number; hits_404?: number;
          lcp_sum?: number; lcp_n?: number; cls_sum?: number; cls_n?: number; inp_sum?: number; inp_n?: number;
          rollup_version?: number;
          sess_clean?: number; sess_clean_bounces?: number; sess_clean_dur_ms?: number;
        };
        let rows: { results: RollupStreetRow[] };
        try {
          rows = await db.prepare(`
            SELECT site_id, day,
              COALESCE(pv, 0) AS pv,
              COALESCE(uv, 0) AS uv,
              COALESCE(sessions, 0) AS sessions,
              COALESCE(clean_count, 0) AS clean_count,
              COALESCE(suspect_count, 0) AS suspect_count,
              COALESCE(bot_count, 0) AS bot_count,
              COALESCE(crawler_count, 0) AS crawler_count,
              COALESCE(conversions, 0) AS conversions,
              COALESCE(revenue_usd, 0) AS revenue_usd,
              COALESCE(uv_clean, 0) AS uv_clean,
              COALESCE(rage_count, 0) AS rage_count,
              COALESCE(dead_count, 0) AS dead_count,
              COALESCE(err_count, 0) AS err_count,
              COALESCE(quick_back_count, 0) AS quick_back_count,
              COALESCE(hits_404, 0) AS hits_404,
              COALESCE(lcp_sum, 0) AS lcp_sum, COALESCE(lcp_n, 0) AS lcp_n,
              COALESCE(cls_sum, 0) AS cls_sum, COALESCE(cls_n, 0) AS cls_n,
              COALESCE(inp_sum, 0) AS inp_sum, COALESCE(inp_n, 0) AS inp_n,
              COALESCE(rollup_version, 0) AS rollup_version,
              COALESCE(sess_clean, 0) AS sess_clean,
              COALESCE(sess_clean_bounces, 0) AS sess_clean_bounces,
              COALESCE(sess_clean_dur_ms, 0) AS sess_clean_dur_ms
            FROM rollup_site_daily
            WHERE site_id IN (${marks}) AND day BETWEEN ? AND ?
          `).bind(...ids, split.pastStart, split.pastEnd).all<RollupStreetRow>();
        } catch {
          try {
            rows = await db.prepare(`
              SELECT site_id, day,
                COALESCE(pv, 0) AS pv,
                COALESCE(uv, 0) AS uv,
                COALESCE(sessions, 0) AS sessions,
                COALESCE(clean_count, 0) AS clean_count,
                COALESCE(suspect_count, 0) AS suspect_count,
                COALESCE(bot_count, 0) AS bot_count,
                COALESCE(crawler_count, 0) AS crawler_count,
                COALESCE(conversions, 0) AS conversions,
                COALESCE(revenue_usd, 0) AS revenue_usd,
                COALESCE(uv_clean, 0) AS uv_clean,
                COALESCE(rage_count, 0) AS rage_count,
                COALESCE(dead_count, 0) AS dead_count,
                COALESCE(err_count, 0) AS err_count,
                COALESCE(quick_back_count, 0) AS quick_back_count,
                COALESCE(hits_404, 0) AS hits_404,
                COALESCE(lcp_sum, 0) AS lcp_sum, COALESCE(lcp_n, 0) AS lcp_n,
                COALESCE(cls_sum, 0) AS cls_sum, COALESCE(cls_n, 0) AS cls_n,
                COALESCE(inp_sum, 0) AS inp_sum, COALESCE(inp_n, 0) AS inp_n,
                COALESCE(rollup_version, 0) AS rollup_version
              FROM rollup_site_daily
              WHERE site_id IN (${marks}) AND day BETWEEN ? AND ?
            `).bind(...ids, split.pastStart, split.pastEnd).all<RollupStreetRow>();
          } catch {
            rows = await db.prepare(`
              SELECT site_id, day,
                COALESCE(pv, 0) AS pv,
                COALESCE(uv, 0) AS uv,
                COALESCE(sessions, 0) AS sessions,
                COALESCE(clean_count, 0) AS clean_count,
                COALESCE(suspect_count, 0) AS suspect_count,
                COALESCE(bot_count, 0) AS bot_count,
                COALESCE(crawler_count, 0) AS crawler_count,
                COALESCE(conversions, 0) AS conversions,
                COALESCE(revenue_usd, 0) AS revenue_usd
              FROM rollup_site_daily
              WHERE site_id IN (${marks}) AND day BETWEEN ? AND ?
            `).bind(...ids, split.pastStart, split.pastEnd).all<RollupStreetRow>();
          }
        }
        for (const r of rows.results) {
          const a = accMap.get(r.site_id);
          if (!a) continue;
          let daySet = rolledUpDays.get(r.site_id);
          if (!daySet) { daySet = new Set(); rolledUpDays.set(r.site_id, daySet); }
          daySet.add(r.day);
          a.pv += r.pv; a.uv += r.uv; a.sessions += r.sessions;
          a.clean_count += r.clean_count; a.suspect_count += r.suspect_count;
          a.bot_count += r.bot_count; a.crawler_count += r.crawler_count;
          a.goals_count += r.conversions;
          a.event_revenue += r.revenue_usd;
          if ((r.rollup_version ?? 0) >= 2) {
            let pSet = perfRolledDays.get(r.site_id);
            if (!pSet) { pSet = new Set(); perfRolledDays.set(r.site_id, pSet); }
            pSet.add(r.day);
            a.uv_clean += r.uv_clean || 0;
            a.rage += r.rage_count || 0;
            a.dead += r.dead_count || 0;
            a.errors += r.err_count || 0;
            a.quick_backs += r.quick_back_count || 0;
            a.hits_404 += r.hits_404 || 0;
            a.lcp_sum += r.lcp_sum || 0; a.lcp_n += r.lcp_n || 0;
            a.cls_sum += r.cls_sum || 0; a.cls_n += r.cls_n || 0;
            a.inp_sum += r.inp_sum || 0; a.inp_n += r.inp_n || 0;
          } else {
            a.uv_clean += r.pv > 0 ? Math.round(r.uv * (r.clean_count / r.pv)) : 0;
          }
          if ((r.rollup_version ?? 0) >= 3) {
            let sSet = v3SessRolledDays.get(r.site_id);
            if (!sSet) { sSet = new Set(); v3SessRolledDays.set(r.site_id, sSet); }
            sSet.add(r.day);
            const sc = r.sess_clean || 0;
            a.bounce_num += r.sess_clean_bounces || 0;
            a.bounce_den += sc;
            a.dur_num += r.sess_clean_dur_ms || 0;
            a.dur_den += sc;
          } else if (pastFallbackStartDay && r.day < pastFallbackStartDay) {
            preCapUnbackfilledEngSites.add(r.site_id);
          }
        }
        // Reset partial v3 engagement sums for sites that will use full-period sessions fallback.
        for (const sid of preCapUnbackfilledEngSites) {
          const a = accMap.get(sid);
          if (!a) continue;
          a.bounce_num = 0;
          a.bounce_den = 0;
          a.dur_num = 0;
          a.dur_den = 0;
        }
      }

      const tasks: Array<Promise<void>> = [];

      // 1b. Read pre-aggregated hourly buckets from rollup_site_hourly for v32+ past days
      if (split.hasPast && perfRolledDays.size > 0) {
        tasks.push((async () => {
          try {
            const hRows = await db.prepare(`
              SELECT site_id, day, hour, visitors, pageviews, conversions, bots
              FROM rollup_site_hourly
              WHERE site_id IN (${marks}) AND day BETWEEN ? AND ?
            `).bind(...ids, split.pastStart, split.pastEnd).all<{
              site_id: string; day: string; hour: number;
              visitors: number; pageviews: number; conversions: number; bots: number;
            }>();
            for (const hr of hRows.results) {
              if (!perfRolledDays.get(hr.site_id)?.has(hr.day)) continue;
              const a = accMap.get(hr.site_id);
              if (!a) continue;
              const idx = ((Number(hr.hour) % 24) + 24) % 24;
              const slot = a.hourlyByClock[idx];
              slot.visitors += hr.visitors || 0;
              slot.pageviews += hr.pageviews || 0;
              slot.conversions += hr.conversions || 0;
              slot.bots += hr.bots || 0;
            }
          } catch { /* rollup_site_hourly optional pre-0032 */ }
        })());
      }

      // 1c. Read pre-aggregated top sources from rollup_source_daily for rolled-up past days
      if (split.hasPast && rolledUpDays.size > 0) {
        tasks.push((async () => {
          try {
            const rsRows = await db.prepare(`
              SELECT site_id, day, COALESCE(source, '(direct)') AS src,
                COALESCE(SUM(uv_clean), 0) AS uv
              FROM rollup_source_daily
              WHERE site_id IN (${marks}) AND day BETWEEN ? AND ?
              GROUP BY site_id, day, src
            `).bind(...ids, split.pastStart, split.pastEnd).all<{
              site_id: string; day: string; src: string; uv: number;
            }>();
            for (const r of rsRows.results) {
              if (!rolledUpDays.get(r.site_id)?.has(r.day)) continue;
              const a = accMap.get(r.site_id);
              if (!a) continue;
              const canon = r.src === '(direct)' ? '(direct)' : (canonicalSource(r.src) || r.src);
              a.sources.set(canon, (a.sources.get(canon) || 0) + (r.uv || 0));
            }
          } catch { /* fallback handled by raw scan */ }
        })());
      }

      // 2. Revenue ledger (SDK + Stripe/webhook)
      tasks.push((async () => {
        try {
          const rows = await db.prepare(`
            SELECT site_id, COALESCE(SUM(amount_usd), 0) AS rev
            FROM revenue_events
            WHERE site_id IN (${marks}) AND ts >= ? AND ts < ?
            GROUP BY site_id
          `).bind(...ids, period.startTs, period.endTs).all<{ site_id: string; rev: number }>();
          for (const r of rows.results) {
            const a = accMap.get(r.site_id);
            if (a) a.ledger_revenue += r.rev || 0;
          }
        } catch { /* pre-0023 table missing */ }
      })());

      // 3. Sessions table: ONLY scan live spans NOT already served from
      //    rollup_site_daily (v3 engagement sums) or rollup_source_daily (sources).
      //    Cuts 7d/30d sessions scan from 157k+ rows down to today only (~12k)!
      if (period.subDay) {
        tasks.push((async () => {
          const [engRows, srcRows] = await Promise.all([
            db.prepare(`
              SELECT site_id,
                COUNT(*) AS n,
                COALESCE(SUM(CASE WHEN is_bounce = 1 THEN 1 ELSE 0 END), 0) AS bounces,
                COALESCE(SUM(${sessionEngagedDurationSql()}), 0) AS dur_sum,
                COUNT(*) AS dur_n
              FROM sessions
              WHERE site_id IN (${marks}) AND started_at >= ? AND started_at < ?
                AND verdict NOT IN ('bot','crawler')
              GROUP BY site_id
            `).bind(...ids, period.startTs, period.endTs).all<{
              site_id: string; n: number; bounces: number; dur_sum: number; dur_n: number;
            }>(),
            db.prepare(`
              SELECT site_id, COALESCE(source, '(direct)') AS src,
                COUNT(DISTINCT visitor_id) AS uv
              FROM sessions
              WHERE site_id IN (${marks}) AND started_at >= ? AND started_at < ?
                AND verdict NOT IN ('bot','crawler')
              GROUP BY site_id, src
            `).bind(...ids, period.startTs, period.endTs).all<{
              site_id: string; src: string; uv: number;
            }>(),
          ]);

          for (const r of engRows.results) {
            const a = accMap.get(r.site_id);
            if (!a) continue;
            a.bounce_num += r.bounces || 0;
            a.bounce_den += r.n || 0;
            a.dur_num += r.dur_sum || 0;
            a.dur_den += r.dur_n || 0;
          }
          for (const r of srcRows.results) {
            const a = accMap.get(r.site_id);
            if (!a) continue;
            const canon = r.src === '(direct)' ? '(direct)' : (canonicalSource(r.src) || r.src);
            a.sources.set(canon, (a.sources.get(canon) || 0) + (r.uv || 0));
          }
        })());
      } else {
        const runLiveEng = async (targetIds: string[], spans: Array<{ day: string; startTs: number; endTs: number }>, isToday: boolean) => {
          if (targetIds.length === 0 || spans.length === 0) return;
          const loTs = spans[0].startTs;
          const hiTs = spans[spans.length - 1].endTs;
          const tMarks = targetIds.map(() => '?').join(',');
          const dayCase = buildLocalDayCaseSql(spans, 'started_at');
          const engRows = await db.prepare(`
            SELECT site_id, ${dayCase} AS local_day,
              COUNT(*) AS n,
              COALESCE(SUM(CASE WHEN is_bounce = 1 THEN 1 ELSE 0 END), 0) AS bounces,
              COALESCE(SUM(${sessionEngagedDurationSql()}), 0) AS dur_sum
            FROM sessions
            WHERE site_id IN (${tMarks}) AND started_at >= ? AND started_at < ?
              AND verdict NOT IN ('bot','crawler')
            GROUP BY site_id, local_day
          `).bind(...targetIds, loTs, hiTs).all<{
            site_id: string; local_day: string | null; n: number; bounces: number; dur_sum: number;
          }>();
          for (const r of engRows.results) {
            if (!r.local_day) continue;
            if (!isToday && v3SessRolledDays.get(r.site_id)?.has(r.local_day)) continue;
            const a = accMap.get(r.site_id);
            if (!a) continue;
            a.bounce_num += r.bounces || 0;
            a.bounce_den += r.n || 0;
            a.dur_num += r.dur_sum || 0;
            a.dur_den += r.n || 0;
          }
        };

        const runLiveSrc = async (targetIds: string[], spans: Array<{ day: string; startTs: number; endTs: number }>, isToday: boolean) => {
          if (targetIds.length === 0 || spans.length === 0) return;
          const loTs = spans[0].startTs;
          const hiTs = spans[spans.length - 1].endTs;
          const tMarks = targetIds.map(() => '?').join(',');
          const dayCase = buildLocalDayCaseSql(spans, 'started_at');
          const srcRows = await db.prepare(`
            SELECT site_id, ${dayCase} AS local_day, COALESCE(source, '(direct)') AS src,
              COUNT(DISTINCT visitor_id) AS uv
            FROM sessions
            WHERE site_id IN (${tMarks}) AND started_at >= ? AND started_at < ?
              AND verdict NOT IN ('bot','crawler')
            GROUP BY site_id, local_day, src
          `).bind(...targetIds, loTs, hiTs).all<{
            site_id: string; local_day: string | null; src: string; uv: number;
          }>();
          for (const r of srcRows.results) {
            if (!r.local_day) continue;
            if (!isToday && rolledUpDays.get(r.site_id)?.has(r.local_day)) continue;
            const a = accMap.get(r.site_id);
            if (!a) continue;
            const canon = r.src === '(direct)' ? '(direct)' : (canonicalSource(r.src) || r.src);
            a.sources.set(canon, (a.sources.get(canon) || 0) + (r.uv || 0));
          }
        };

        const fullEngIds = ids.filter((sid) => preCapUnbackfilledEngSites.has(sid));
        const hybridEngIds = ids.filter((sid) => !preCapUnbackfilledEngSites.has(sid));

        if (fullEngIds.length > 0) {
          tasks.push((async () => {
            const fMarks = fullEngIds.map(() => '?').join(',');
            const engRows = await db.prepare(`
              SELECT site_id,
                COUNT(*) AS n,
                COALESCE(SUM(CASE WHEN is_bounce = 1 THEN 1 ELSE 0 END), 0) AS bounces,
                COALESCE(SUM(${sessionEngagedDurationSql()}), 0) AS dur_sum
              FROM sessions
              WHERE site_id IN (${fMarks}) AND started_at >= ? AND started_at < ?
                AND verdict NOT IN ('bot','crawler')
              GROUP BY site_id
            `).bind(...fullEngIds, period.startTs, period.endTs).all<{
              site_id: string; n: number; bounces: number; dur_sum: number;
            }>();
            for (const r of engRows.results) {
              const a = accMap.get(r.site_id);
              if (!a) continue;
              a.bounce_num += r.bounces || 0;
              a.bounce_den += r.n || 0;
              a.dur_num += r.dur_sum || 0;
              a.dur_den += r.n || 0;
            }
          })());
        }

        if (split.today) {
          if (hybridEngIds.length > 0) tasks.push(runLiveEng(hybridEngIds, [split.today], true));
          tasks.push(runLiveSrc(ids, [split.today], true));
        }
        const engPastGroups = groupMissingSpansBySiteSet(pastFallbackSpans, (sp) =>
          hybridEngIds.filter((sid) => {
            if (v3SessRolledDays.get(sid)?.has(sp.day)) return false;
            const created = createdAtMap.get(sid);
            if (created != null && sp.endTs <= created) return false;
            return true;
          }),
        );
        for (const grp of engPastGroups) {
          tasks.push(runLiveEng(grp.siteIds, grp.spans, false));
        }
        const srcPastGroups = groupMissingSpansBySiteSet(pastFallbackSpans, (sp) =>
          ids.filter((sid) => {
            if (rolledUpDays.get(sid)?.has(sp.day)) return false;
            const created = createdAtMap.get(sid);
            if (created != null && sp.endTs <= created) return false;
            return true;
          }),
        );
        for (const grp of srcPastGroups) {
          tasks.push(runLiveSrc(grp.siteIds, grp.spans, false));
        }
      }

      // Helper to run targeted partial-index raw scans ONLY for a specific set
      // of sites and local day spans (today, or specific unrolled past days).
      // `perfScope` strictly partitions acceptance across callers so two passes
      // can NEVER accumulate the same (site_id, local_day) twice:
      //   - 'subday': rolling 24h window
      //   - 'today':  local today ONLY
      //   - 'unrolled': past days with NO rollup_site_daily row
      //   - 'perf_only': past days WITH rollup_site_daily row whose rollup_version < 2
      //
      // When `todaySettledUntilTs` is set (v33 settled hours on today's 24h day),
      // the merged goal+hourly-goal query and hrPvRows scan ONLY `[settledUntil, endTs)`
      // (typically <= 1h instead of 24h, cutting 1.14M rows_read down to ~25k!).
      const runLiveSpan = async (
        targetIds: string[],
        spans: Array<{ day: string; startTs: number; endTs: number }>,
        mode: {
          needCore: boolean;
          needPerf: boolean;
          isSubDay: boolean;
          perfScope: 'subday' | 'today' | 'unrolled' | 'perf_only';
          todaySettledUntilTs?: number;
          todaySettledHours?: number;
        },
      ) => {
        if (targetIds.length === 0 || (!mode.isSubDay && spans.length === 0)) return;
        const loTs = mode.isSubDay ? rawStartTs : spans[0].startTs;
        const hiTs = mode.isSubDay ? rawEndTs : spans[spans.length - 1].endTs;
        const tables = await eventTables(db, loTs, hiTs);
        if (tables.length === 0) return;

        const subChunk = Math.max(1, Math.min(targetIds.length, Math.floor(90 / Math.max(1, tables.length)) - 2));
        const dayCase = mode.isSubDay ? 'NULL' : buildLocalDayCaseSql(spans);
        const settledUntil = mode.todaySettledUntilTs && mode.todaySettledUntilTs > loTs && mode.todaySettledUntilTs < hiTs
          ? mode.todaySettledUntilTs : null;
        const settledHours = settledUntil ? (mode.todaySettledHours ?? 0) : 0;
        const tailLoTs = settledUntil ?? loTs;
        const tailTables = settledUntil ? await eventTables(db, tailLoTs, hiTs) : tables;
        // Exact 0..23 local hour index when scanning today's 24h window with settled hours
        const hourExpr = settledUntil
          ? `MIN(23, MAX(0, CAST(((ts - ${Math.trunc(loTs)}) / 3600000) AS INTEGER)))`
          : `(CAST(((ts + ${Math.trunc(offsetMs)}) / 3600000) AS INTEGER) % 24)`;

        for (let j = 0; j < targetIds.length; j += subChunk) {
          const sub = targetIds.slice(j, j + subChunk);
          const subMarks = sub.map(() => '?').join(',');
          const subTasks: Array<Promise<void>> = [];

          const acceptCoreDay = (sid: string, localDay: string | null): boolean => {
            if (mode.perfScope === 'subday') return true;
            if (!localDay) return false;
            if (mode.perfScope === 'today') return !!split.today && localDay === split.today.day;
            if (mode.perfScope === 'unrolled') {
              return split.hasPast && localDay >= split.pastStart && localDay <= split.pastEnd
                && !rolledUpDays.get(sid)?.has(localDay);
            }
            return false;
          };

          const acceptPerfDay = (sid: string, localDay: string | null): boolean => {
            if (mode.perfScope === 'subday') return true;
            if (!localDay) return false;
            if (mode.perfScope === 'today') return !!split.today && localDay === split.today.day;
            const isPastInRange = split.hasPast && localDay >= split.pastStart && localDay <= split.pastEnd;
            if (!isPastInRange) return false;
            const hasCore = !!rolledUpDays.get(sid)?.has(localDay);
            const hasPerf = !!perfRolledDays.get(sid)?.has(localDay);
            if (mode.perfScope === 'unrolled') return !hasCore;
            if (mode.perfScope === 'perf_only') return hasCore && !hasPerf;
            return false;
          };

          // A. Core pageviews (covering partial index idx_evYYYYMM_pv_agg!)
          if (mode.needCore) {
            subTasks.push((async () => {
              const pvUnion = tables.map(
                (t) => `SELECT site_id, ts, visitor_id, session_id, verdict FROM ${t} WHERE site_id IN (${subMarks}) AND event = 'pageview' AND ts >= ? AND ts < ?`,
              );
              const pvBinds = tables.flatMap(() => [...sub, loTs, hiTs]);
              const pvRows = await db.prepare(`
                SELECT site_id, ${dayCase} AS local_day,
                  COUNT(*) AS live_pv,
                  COUNT(DISTINCT visitor_id) AS live_uv,
                  COUNT(DISTINCT CASE WHEN verdict = 'clean' THEN visitor_id END) AS live_uv_clean,
                  COUNT(DISTINCT session_id) AS live_sessions,
                  COALESCE(SUM(verdict = 'clean'), 0) AS live_clean,
                  COALESCE(SUM(verdict = 'suspect'), 0) AS live_suspect,
                  COALESCE(SUM(verdict = 'bot'), 0) AS live_bot,
                  COALESCE(SUM(verdict = 'crawler'), 0) AS live_crawler
                FROM (${unionAllBalanced(pvUnion)})
                GROUP BY site_id, local_day
              `).bind(...pvBinds).all<{
                site_id: string; local_day: string | null;
                live_pv: number; live_uv: number; live_uv_clean: number; live_sessions: number;
                live_clean: number; live_suspect: number; live_bot: number; live_crawler: number;
              }>();
              for (const r of pvRows.results) {
                if (!acceptCoreDay(r.site_id, r.local_day)) continue;
                const a = accMap.get(r.site_id);
                if (!a) continue;
                a.pv += r.live_pv; a.uv += r.live_uv; a.uv_clean += r.live_uv_clean;
                a.sessions += r.live_sessions;
                a.clean_count += r.live_clean; a.suspect_count += r.live_suspect;
                a.bot_count += r.live_bot; a.crawler_count += r.live_crawler;
              }
            })());
          }

          // A2. SINGLE merged goals + revenue + hourly conversions query!
          //     Replaces the previous TWO duplicate 570k-row scans (goalUnion + hrGoalRows)
          //     AND restricts to `[settledUntil, endTs)` when today has v33 settled hours.
          if ((mode.needCore || mode.needPerf) && tailTables.length > 0) {
            subTasks.push((async () => {
              const goalUnion = tailTables.map(
                (t) => `SELECT site_id, ts, event, revenue_usd FROM ${t} WHERE site_id IN (${subMarks}) AND verdict NOT IN ('bot','crawler') AND (event NOT IN (${RESERVED_EVENTS_SQL}) OR revenue_usd IS NOT NULL) AND ts >= ? AND ts < ?`,
              );
              const goalBinds = tailTables.flatMap(() => [...sub, tailLoTs, hiTs]);
              const goalRows = await db.prepare(`
                SELECT site_id, ${dayCase} AS local_day,
                  ${hourExpr} AS hour_slot,
                  COALESCE(SUM(CASE WHEN event NOT IN (${RESERVED_EVENTS_SQL}) THEN 1 ELSE 0 END), 0) AS live_goals,
                  COALESCE(SUM(COALESCE(revenue_usd, 0)), 0) AS live_rev
                FROM (${unionAllBalanced(goalUnion)})
                GROUP BY site_id, local_day, hour_slot
              `).bind(...goalBinds).all<{
                site_id: string; local_day: string | null; hour_slot: number; live_goals: number; live_rev: number;
              }>();
              for (const r of goalRows.results) {
                const idx = ((Number(r.hour_slot) % 24) + 24) % 24;
                if (settledUntil && idx < settledHours) continue;
                const a = accMap.get(r.site_id);
                if (!a) continue;
                if (mode.needCore && acceptCoreDay(r.site_id, r.local_day)) {
                  a.goals_count += r.live_goals || 0;
                  a.event_revenue += r.live_rev || 0;
                }
                if (mode.needPerf && acceptPerfDay(r.site_id, r.local_day)) {
                  a.hourlyByClock[idx].conversions += r.live_goals || 0;
                }
              }
            })());
          }

          // B. Friction, 404, Vitals & Hourly PV buckets — each uses its dedicated
          //    partial covering index (idx_evYYYYMM_friction / _404 / _vitals / _pv_agg).
          if (mode.needPerf) {
            for (const table of tables) {
              subTasks.push((async () => {
                const needHrPvOnTable = !settledUntil || tailTables.includes(table);
                const [frRows, h404Rows, vitRows, hrPvRows] = await Promise.all([
                  db.prepare(`
                    SELECT site_id, ${dayCase} AS local_day,
                      COALESCE(SUM(COALESCE(rage_count, 0)), 0) AS rage_count,
                      COALESCE(SUM(COALESCE(dead_count, 0)), 0) AS dead_count,
                      COALESCE(SUM(COALESCE(err_count, 0)), 0) AS err_count,
                      COALESCE(SUM(COALESCE(quick_back_count, 0)), 0) AS quick_back_count
                    FROM ${table}
                    WHERE site_id IN (${subMarks})
                      AND event IN ('page_leave','page_pulse')
                      AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0)
                      AND verdict NOT IN ('bot','crawler')
                      AND ts >= ? AND ts < ?
                    GROUP BY site_id, local_day
                  `).bind(...sub, loTs, hiTs).all<{
                    site_id: string; local_day: string | null;
                    rage_count: number; dead_count: number; err_count: number; quick_back_count: number;
                  }>(),
                  db.prepare(`
                    SELECT site_id, ${dayCase} AS local_day, COUNT(*) AS hits_404
                    FROM ${table}
                    WHERE site_id IN (${subMarks})
                      AND (http_status = 404 OR event = '404')
                      AND verdict NOT IN ('bot','crawler')
                      AND ts >= ? AND ts < ?
                    GROUP BY site_id, local_day
                  `).bind(...sub, loTs, hiTs).all<{ site_id: string; local_day: string | null; hits_404: number }>(),
                  db.prepare(`
                    SELECT site_id, ${dayCase} AS local_day,
                      COALESCE(SUM(CASE WHEN lcp_ms > 0 AND lcp_ms < 60000 THEN lcp_ms ELSE 0 END), 0) AS lcp_sum,
                      COALESCE(SUM(CASE WHEN lcp_ms > 0 AND lcp_ms < 60000 THEN 1 ELSE 0 END), 0) AS lcp_n,
                      COALESCE(SUM(CASE WHEN cls >= 0 AND cls < 10 THEN cls ELSE 0 END), 0) AS cls_sum,
                      COALESCE(SUM(CASE WHEN cls >= 0 AND cls < 10 THEN 1 ELSE 0 END), 0) AS cls_n,
                      COALESCE(SUM(CASE WHEN inp_ms > 0 AND inp_ms < 60000 THEN inp_ms ELSE 0 END), 0) AS inp_sum,
                      COALESCE(SUM(CASE WHEN inp_ms > 0 AND inp_ms < 60000 THEN 1 ELSE 0 END), 0) AS inp_n
                    FROM ${table}
                    WHERE site_id IN (${subMarks})
                      AND event IN ('page_leave','page_pulse')
                      AND (lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL OR fcp_ms IS NOT NULL OR ttfb_ms IS NOT NULL)
                      AND verdict NOT IN ('bot','crawler')
                      AND ts >= ? AND ts < ?
                    GROUP BY site_id, local_day
                  `).bind(...sub, loTs, hiTs).all<{
                    site_id: string; local_day: string | null;
                    lcp_sum: number; lcp_n: number; cls_sum: number; cls_n: number; inp_sum: number; inp_n: number;
                  }>(),
                  needHrPvOnTable
                    ? db.prepare(`
                        SELECT site_id, ${dayCase} AS local_day,
                          ${hourExpr} AS hour_slot,
                          COUNT(DISTINCT CASE WHEN verdict NOT IN ('bot','crawler') THEN visitor_id END) AS visitors,
                          COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0) AS pageviews,
                          COALESCE(SUM(CASE WHEN verdict IN ('bot','crawler') THEN 1 ELSE 0 END), 0) AS bots
                        FROM ${table}
                        WHERE site_id IN (${subMarks}) AND event = 'pageview' AND ts >= ? AND ts < ?
                        GROUP BY site_id, local_day, hour_slot
                      `).bind(...sub, tailLoTs, hiTs).all<{
                        site_id: string; local_day: string | null; hour_slot: number;
                        visitors: number; pageviews: number; bots: number;
                      }>()
                    : Promise.resolve({ results: [] as Array<{ site_id: string; local_day: string | null; hour_slot: number; visitors: number; pageviews: number; bots: number }> }),
                ]);

                for (const r of frRows.results) {
                  if (!acceptPerfDay(r.site_id, r.local_day)) continue;
                  const a = accMap.get(r.site_id);
                  if (!a) continue;
                  a.rage += r.rage_count; a.dead += r.dead_count;
                  a.errors += r.err_count; a.quick_backs += r.quick_back_count;
                }
                for (const r of h404Rows.results) {
                  if (!acceptPerfDay(r.site_id, r.local_day)) continue;
                  const a = accMap.get(r.site_id);
                  if (a) a.hits_404 += r.hits_404;
                }
                for (const r of vitRows.results) {
                  if (!acceptPerfDay(r.site_id, r.local_day)) continue;
                  const a = accMap.get(r.site_id);
                  if (!a) continue;
                  a.lcp_sum += r.lcp_sum; a.lcp_n += r.lcp_n;
                  a.cls_sum += r.cls_sum; a.cls_n += r.cls_n;
                  a.inp_sum += r.inp_sum; a.inp_n += r.inp_n;
                }
                for (const hr of hrPvRows.results) {
                  if (!acceptPerfDay(hr.site_id, hr.local_day)) continue;
                  const idx = ((Number(hr.hour_slot) % 24) + 24) % 24;
                  if (settledUntil && idx < settledHours) continue;
                  const a = accMap.get(hr.site_id);
                  if (!a) continue;
                  const slot = a.hourlyByClock[idx];
                  slot.visitors += hr.visitors || 0;
                  slot.pageviews += hr.pageviews || 0;
                  slot.bots += hr.bots || 0;
                }
              })());
            }
          }

          await Promise.all(subTasks);
        }
      };

      // 4. Schedule ONLY the minimal raw scans actually needed, strictly
      //    pruned by each site's created_at and grouped by identical site sets
      //    with mutually disjoint perfScope domains (zero 2x double-counting
      //    and zero Cartesian bounding-box pollution on 30d queries!).
      if (period.subDay) {
        tasks.push(runLiveSpan(ids, [], { needCore: true, needPerf: true, isSubDay: true, perfScope: 'subday' }));
      } else {
        if (split.today) {
          const todaySpan = split.today;
          // Check v33 settled-hour watermark on today's 24h non-DST window so
          // settled hours read from rollup_site_hourly (<1ms) and live goal+hourly
          // scans cover ONLY the unsettled tail (~1h instead of 24h!).
          const settledGroups = new Map<number, string[]>();
          const unsettledTodayIds: string[] = [];
          const settledHoursBySite = new Map<string, number>();
          if (todaySpan.endTs - todaySpan.startTs === 86_400_000) {
            try {
              const tMeta = await db.prepare(`
                SELECT site_id, COALESCE(rollup_version, 0) AS rollup_version,
                       COALESCE(hourly_settled_until_ts, 0) AS settled_until
                FROM rollup_site_daily
                WHERE site_id IN (${marks}) AND day = ?
              `).bind(...ids, todaySpan.day).all<{ site_id: string; rollup_version: number; settled_until: number }>();
              const metaBySite = new Map(tMeta.results.map((r) => [r.site_id, r]));
              for (const sid of ids) {
                const m = metaBySite.get(sid);
                const su = m?.settled_until ?? 0;
                if (
                  m && m.rollup_version >= 3
                  && su > todaySpan.startTs && su < todaySpan.endTs
                  && (su - todaySpan.startTs) % 3_600_000 === 0
                ) {
                  const sh = Math.floor((su - todaySpan.startTs) / 3_600_000);
                  if (sh >= 1 && sh <= 23) {
                    settledHoursBySite.set(sid, sh);
                    let arr = settledGroups.get(su);
                    if (!arr) { arr = []; settledGroups.set(su, arr); }
                    arr.push(sid);
                    continue;
                  }
                }
                unsettledTodayIds.push(sid);
              }
            } catch {
              unsettledTodayIds.push(...ids);
            }
          } else {
            unsettledTodayIds.push(...ids);
          }

          if (settledHoursBySite.size > 0) {
            const settledIds = [...settledHoursBySite.keys()];
            const sMarks = settledIds.map(() => '?').join(',');
            tasks.push((async () => {
              const hRows = await db.prepare(`
                SELECT site_id, hour, visitors, pageviews, conversions, bots, COALESCE(revenue_usd, 0) AS revenue_usd
                FROM rollup_site_hourly
                WHERE site_id IN (${sMarks}) AND day = ?
              `).bind(...settledIds, todaySpan.day).all<{
                site_id: string; hour: number;
                visitors: number; pageviews: number; conversions: number; bots: number; revenue_usd: number;
              }>();
              for (const hr of hRows.results) {
                const sh = settledHoursBySite.get(hr.site_id);
                if (sh == null || hr.hour < 0 || hr.hour >= sh) continue;
                const a = accMap.get(hr.site_id);
                if (!a) continue;
                a.goals_count += hr.conversions || 0;
                a.event_revenue += hr.revenue_usd || 0;
                const slot = a.hourlyByClock[hr.hour];
                if (slot) {
                  slot.visitors += hr.visitors || 0;
                  slot.pageviews += hr.pageviews || 0;
                  slot.conversions += hr.conversions || 0;
                  slot.bots += hr.bots || 0;
                }
              }
            })());
            for (const [su, sids] of settledGroups) {
              const sh = Math.floor((su - todaySpan.startTs) / 3_600_000);
              tasks.push(runLiveSpan(sids, [todaySpan], {
                needCore: true, needPerf: true, isSubDay: false, perfScope: 'today',
                todaySettledUntilTs: su, todaySettledHours: sh,
              }));
            }
          }
          if (unsettledTodayIds.length > 0) {
            tasks.push(runLiveSpan(unsettledTodayIds, [todaySpan], { needCore: true, needPerf: true, isSubDay: false, perfScope: 'today' }));
          }
        }
        const coreGroups = groupMissingSpansBySiteSet(pastFallbackSpans, (sp) =>
          ids.filter((sid) => {
            if (rolledUpDays.get(sid)?.has(sp.day)) return false;
            const created = createdAtMap.get(sid);
            if (created != null && sp.endTs <= created) return false;
            return true;
          }),
        );
        const perfOnlyGroups = groupMissingSpansBySiteSet(pastFallbackSpans, (sp) =>
          ids.filter((sid) => {
            if (!rolledUpDays.get(sid)?.has(sp.day)) return false;
            if (perfRolledDays.get(sid)?.has(sp.day)) return false;
            return true;
          }),
        );
        for (const grp of coreGroups) {
          tasks.push(runLiveSpan(grp.siteIds, grp.spans, { needCore: true, needPerf: true, isSubDay: false, perfScope: 'unrolled' }));
        }
        for (const grp of perfOnlyGroups) {
          tasks.push(runLiveSpan(grp.siteIds, grp.spans, { needCore: false, needPerf: true, isSubDay: false, perfScope: 'perf_only' }));
        }
      }

      await Promise.all(tasks);
    }
  }

  // Identify #1 top traffic site for flagship promotion in multi-site towns
  let topSiteId: string | null = null;
  let topSiteUv = 0;
  for (const s of sites) {
    const a = accMap.get(s.site_id)!;
    if (a.uv > topSiteUv) {
      topSiteUv = a.uv;
      topSiteId = s.site_id;
    }
  }

  // Finalize per-site summaries + street totals + hourly24h aggregate
  const outSites: StreetSiteSummary[] = [];
  const hourly24h: Hourly24hAggregate[] = defaultHourOrder.map((ho) => ({
    hour: ho.hour,
    label: ho.label,
    visitors: 0,
    conversions: 0,
    bots: 0,
  }));
  let totVisitors = 0;
  let totPageviews = 0;
  let totHumanPv = 0;
  let totBlockedBots = 0;
  let totGoals = 0;
  let totRevenue = 0;
  let totFriction = 0;

  for (const s of sites) {
    const a = accMap.get(s.site_id)!;
    const domains = parseDomainsSafe(s.allowed_domains);
    const revenueTotal = Math.round(Math.max(a.ledger_revenue, a.event_revenue) * 100) / 100;
    const blockedBots = a.bot_count + a.crawler_count;
    const humanPv = a.clean_count + a.suspect_count;
    const humanShare = a.pv > 0 ? Math.round((humanPv / a.pv) * 1000) / 10 : null;
    const frictionCount = a.rage + a.dead + a.errors + a.quick_backs + a.hits_404;

    // Pick top non-direct source if available, else direct
    let topSource: string | null = null;
    let topSourceVisitors = 0;
    const sortedSrc = [...a.sources.entries()].sort((x, y) => y[1] - x[1]);
    const nonDirect = sortedSrc.find(([k]) => k !== '(direct)');
    const bestSrc = nonDirect || sortedSrc[0];
    if (bestSrc) {
      topSource = bestSrc[0];
      topSourceVisitors = bestSrc[1];
    }
    const sourceMix = classifySourceMix(a.sources);

    const bounceRate = a.bounce_den > 0 ? a.bounce_num / a.bounce_den : null;
    const avgDurationMs = a.dur_den > 0 ? Math.round(a.dur_num / a.dur_den) : null;
    const avgLcp = a.lcp_n > 0 ? a.lcp_sum / a.lcp_n : null;
    const avgCls = a.cls_n > 0 ? a.cls_sum / a.cls_n : null;
    const avgInp = a.inp_n > 0 ? a.inp_sum / a.inp_n : null;

    // Clean visitor count combines exact live/v32 counts with proportional pre-0032 estimates
    const uvClean = Math.min(a.uv, a.uv_clean);
    const visitors = a.uv;
    const rpv = roundRate(revenueTotal, uvClean || visitors, 2);

    const gradeRes = computeBusinessGrade({
      visitors: uvClean || visitors,
      pageviews: a.pv,
      clean_count: a.clean_count,
      suspect_count: a.suspect_count,
      bot_count: a.bot_count,
      crawler_count: a.crawler_count,
      friction_count: frictionCount,
      js_errors: a.errors,
      goals_count: a.goals_count,
      revenue_total: revenueTotal,
      bounce_rate: bounceRate,
      avg_duration_ms: avgDurationMs,
      lcp_ms: avgLcp,
      cls: avgCls,
      inp_ms: avgInp,
    });

    const levelInfo = computeSiteLevel(visitors);
    const archetypeDefault = inferBuildingArchetype({
      site_id: s.site_id,
      name: s.name,
      domains,
      level: levelInfo.level,
      isTopFlagship: sites.length > 1 && topSiteId === s.site_id && topSiteUv > 0 && levelInfo.level >= 3,
    });

    const hourlyVisitors: HourlyBucket[] = a.hourOrder.map((ho, idx) => {
      const b = a.hourlyByClock[ho.hour];
      if (hourly24h[idx]) {
        hourly24h[idx].visitors += b.visitors;
        hourly24h[idx].conversions += b.conversions;
        hourly24h[idx].bots += b.bots;
      }
      return {
        slot: idx,
        hour: ho.hour,
        label: ho.label,
        visitors: b.visitors,
        pageviews: b.pageviews,
        conversions: b.conversions,
        bots: b.bots,
      };
    });

    totVisitors += visitors;
    totPageviews += a.pv;
    totHumanPv += humanPv;
    totBlockedBots += blockedBots;
    totGoals += a.goals_count;
    totRevenue += revenueTotal;
    totFriction += frictionCount;

    outSites.push({
      site_id: s.site_id,
      visitors,
      uv: a.uv,
      uv_clean: uvClean,
      pageviews: a.pv,
      pv: a.pv,
      sessions: a.sessions,
      clean_count: a.clean_count,
      suspect_count: a.suspect_count,
      bot_count: a.bot_count,
      crawler_count: a.crawler_count,
      human_share: humanShare,
      blocked_bots: blockedBots,
      goals_count: a.goals_count,
      revenue_total: revenueTotal,
      rpv,
      friction_count: frictionCount,
      friction_breakdown: {
        rage: a.rage,
        dead: a.dead,
        errors: a.errors,
        quick_backs: a.quick_backs,
        hits_404: a.hits_404,
      },
      top_source: topSource,
      top_source_visitors: topSourceVisitors,
      source_mix: sourceMix,
      hourly_visitors: hourlyVisitors,
      business_grade: gradeRes.grade,
      grade_score: gradeRes.score,
      has_data: gradeRes.has_data,
      sub_scores: gradeRes.sub_scores,
      level: levelInfo.level,
      level_info: levelInfo,
      archetype_default: archetypeDefault,
      ...normalizeSiteLifecycle(s),
    });
  }

  const streetGrade = computeStreetGrade(outSites);
  const totHumanShare = totPageviews > 0 ? Math.round((totHumanPv / totPageviews) * 1000) / 10 : null;

  return {
    period: { token, start: defaultPeriod.start, end: defaultPeriod.end, sub_day: !!defaultPeriod.subDay },
    uv_approx: uvApprox,
    hourly_labels: defaultHourOrder.map((x) => x.label),
    hourly24h,
    totals: {
      visitors: totVisitors,
      pageviews: totPageviews,
      blocked_bots: totBlockedBots,
      human_share: totHumanShare,
      goals_count: totGoals,
      revenue_total: Math.round(totRevenue * 100) / 100,
      friction_count: totFriction,
      business_grade: streetGrade.grade,
      grade_score: streetGrade.score,
    },
    sites: outSites,
  };
}

// ---------------------------------------------------------------------------
// Single-site Daily Business Briefing (`/site` header badge + drawer)
// ---------------------------------------------------------------------------

export interface SiteBriefingResponse {
  site_id: string;
  site_name: string;
  period: { start: string; end: string };
  visitors: number;
  uv_clean: number;
  pageviews: number;
  human_share: number | null;
  blocked_bots: number;
  goals_count: number;
  revenue_total: number;
  rpv: number;
  level: 1 | 2 | 3 | 4 | 5;
  level_info: LevelInfo;
  archetype_default: BuildingArchetype;
  business_grade: BusinessGradeLetter;
  grade_score: number;
  has_data: boolean;
  sub_scores: GradeSubScores;
  vitals_snapshot: {
    lcp_p75: number | null;
    cls_p75: number | null;
    inp_p75: number | null;
    ttfb_p75: number | null;
    samples: number;
  };
  friction_summary: {
    total: number;
    rage: number;
    dead: number;
    quick_backs: number;
    errors: number;
    hits_404: number;
    top_page: string | null;
    top_issue: string | null;
    top_404_path: string | null;
  };
  bullets: {
    highlight: {
      kind: 'revenue' | 'source' | 'peak' | 'idle';
      detail_en: string;
      detail_zh: string;
    };
    priority_fix: {
      kind: 'js_error' | 'ux_friction' | 'page_404' | 'vitals' | 'bots' | 'healthy';
      severity: 'ok' | 'warn' | 'bad';
      target_hash: string;
      detail_en: string;
      detail_zh: string;
    };
    period_delta: {
      uv_delta_pct: number | null;
      pv_delta_pct: number | null;
      human_delta_pct: number | null;
      cur_uv: number;
      prev_uv: number;
      detail_en: string;
      detail_zh: string;
    };
  };
}

function fmtPctSigned(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return '–';
  const r = Math.round(v * 10) / 10;
  return `${r > 0 ? '+' : ''}${r}%`;
}

function fmtUsdCompact(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return '$0.00';
  if (v < 0.01) return `$${Number(v.toPrecision(2))}`;
  return `$${v.toFixed(2)}`;
}

export interface SiteBriefingPrecomputed {
  ov?: Awaited<ReturnType<typeof overview>>;
  fr?: BriefingFrictionResult;
  vt?: Awaited<ReturnType<typeof vitals>>;
  p404Bd?: Awaited<ReturnType<typeof breakdown>>;
}

export async function siteBriefing(
  db: D1Database,
  site: { site_id: string; name: string; allowed_domains?: string | null },
  period: Period,
  precomputed?: SiteBriefingPrecomputed,
): Promise<SiteBriefingResponse> {
  const isSingleDay = period.start === period.end || !!period.subDay;
  // Stage into gentle, bounded-concurrency waves (<= 2 logical sub-calls, <= 3
  // raw D1 queries in-flight) so standalone 30d/90d /briefing never floods
  // single-threaded Cloudflare D1 into a 503 overload.
  // Wave 1 (alone): overview(compare=true) runs 2+2 staged pairs internally.
  const ov = precomputed?.ov
    ? precomputed.ov
    : await overview(db, site.site_id, period, [], true);

  // Wave 2 (max 2 light rollup-backed calls): only needed when revenue == 0
  // because revenue > 0 always renders Bullet 1 as kind='revenue'.
  let srcBd: { rows?: unknown[] } = { rows: [] };
  let tsSeries: { points?: unknown[] } = { points: [] };
  if ((ov.revenue || 0) <= 0) {
    [srcBd, tsSeries] = await Promise.all([
      breakdown(db, site.site_id, 'source', period, 8, null, []),
      timeseries(db, site.site_id, 'uv_clean', period, isSingleDay ? 'hour' : 'day', [], false),
    ]);
  }

  // Wave 3 (max 2 sparse partial-covering-index calls).
  const [vt, p404Bd] = await Promise.all([
    precomputed?.vt ? Promise.resolve(precomputed.vt) : vitals(db, site.site_id, period, []),
    precomputed?.p404Bd ? Promise.resolve(precomputed.p404Bd) : breakdown(db, site.site_id, 'page_404', period, 5, null, []),
  ]);

  // Wave 4 (sequential lightweight friction summary: max 1 query at a time,
  // skipping frictionDiagnostics' duplicate pvSiteRow, frSiteRow, breakdown('page')
  // sessions/revenue joins, and 4,000-row props JSON scan that briefing never uses).
  const fr = precomputed?.fr
    ? precomputed.fr
    : await briefingFrictionSummary(db, site.site_id, period);

  const hits404 = (p404Bd.rows || []).reduce((acc, r) => acc + (Number((r as { pv?: number }).pv) || 0), 0);
  const top404Row = (p404Bd.rows || [])[0] as { path?: string; pv?: number } | undefined;
  const top404Path = top404Row?.path || null;

  const frSum = fr.summary;
  const frictionTotal = frSum.total_rage + frSum.total_dead + frSum.total_quick_backs + frSum.total_errors + hits404;
  const topFrPage = (fr.pages || []).find((p) => (p.rage + p.dead + p.errors + p.quick_backs) > 0) || null;

  const vMetrics = (vt.metrics || {}) as Record<string, { p75?: number | null } | undefined>;
  const lcpP75 = vMetrics.lcp_ms?.p75 ?? null;
  const clsP75 = vMetrics.cls?.p75 ?? null;
  const inpP75 = vMetrics.inp_ms?.p75 ?? null;
  const ttfbP75 = vMetrics.ttfb_ms?.p75 ?? null;

  const blockedBots = (ov.bot_count || 0) + (ov.crawler_count || 0);
  const humanPv = (ov.clean_count || 0) + (ov.suspect_count || 0);
  const humanShare = ov.pv > 0 ? Math.round((humanPv / ov.pv) * 1000) / 10 : null;
  const uvClean = ov.uv_clean != null ? ov.uv_clean : (ov.uv || 0);

  const gradeRes = computeBusinessGrade({
    visitors: uvClean || ov.uv || 0,
    pageviews: ov.pv || 0,
    clean_count: ov.clean_count || 0,
    suspect_count: ov.suspect_count || 0,
    bot_count: ov.bot_count || 0,
    crawler_count: ov.crawler_count || 0,
    friction_count: frictionTotal,
    js_errors: frSum.total_errors,
    goals_count: ov.conversions || 0,
    revenue_total: ov.revenue || 0,
    bounce_rate: ov.bounce_rate,
    avg_duration_ms: ov.avg_duration_ms,
    lcp_ms: lcpP75,
    cls: clsP75,
    inp_ms: inpP75,
    ttfb_ms: ttfbP75,
  });

  const levelInfo = computeSiteLevel(ov.uv || 0);
  const archetypeDefault = inferBuildingArchetype({
    site_id: site.site_id,
    name: site.name,
    domains: parseDomainsSafe(site.allowed_domains),
    level: levelInfo.level,
  });

  // Bullet 1: Today's Highlight (always based on clean human traffic, never crediting forged bots)
  const srcRows = ((srcBd.rows || []) as Array<{ key?: string; uv?: number; uv_clean?: number; pv_clean?: number }>)
    .map((r) => ({ key: r.key, uv_clean: Number(r.uv_clean ?? 0), pv_clean: Number(r.pv_clean ?? 0) }))
    .filter((r) => r.uv_clean > 0)
    .sort((a, b) => b.uv_clean - a.uv_clean);
  const topNonDirect = srcRows.find((r) => r.key && r.key !== '(direct)' && r.key !== 'Direct');
  const peakPt = (tsSeries.points || []).reduce<{ label: string; v: number } | null>((best, pt) => {
    const val = Number((pt as { v?: number; value?: number }).v ?? (pt as { value?: number }).value ?? 0);
    const lbl = String((pt as { label?: string; day?: string }).label || (pt as { day?: string }).day || '');
    if (!best || val > best.v) return { label: lbl, v: val };
    return best;
  }, null);

  let highlight: SiteBriefingResponse['bullets']['highlight'];
  if ((ov.revenue || 0) > 0) {
    const rpvStr = fmtUsdCompact(ov.rpv || 0);
    const evCount = ov.conversions || 0;
    const evLabelEn = evCount > (ov.pv || 0) ? 'custom event(s)' : 'goal event(s)';
    const evLabelZh = evCount > (ov.pv || 0) ? '次自定义事件' : '次目标事件';
    highlight = {
      kind: 'revenue',
      detail_en: `Generated $${ov.revenue.toFixed(2)} across ${ov.orders || 1} order(s) (RPV ${rpvStr}) with ${evCount.toLocaleString('en-US')} ${evLabelEn}.`,
      detail_zh: `本期达成 $${ov.revenue.toFixed(2)} 收入（${ov.orders || 1} 笔订单，RPV ${rpvStr}），累计 ${evCount.toLocaleString('en-US')} ${evLabelZh}。`,
    };
  } else if (topNonDirect && topNonDirect.uv_clean > 0 && (uvClean <= 0 || topNonDirect.uv_clean >= Math.max(2, Math.ceil(uvClean * 0.15)))) {
    const share = uvClean > 0 ? Math.min(100, Math.round((topNonDirect.uv_clean / uvClean) * 100)) : 0;
    const srcName = canonicalSource(topNonDirect.key) || topNonDirect.key!;
    const peakNoteEn = peakPt && peakPt.v > 0 ? ` Peak traffic hit ${peakPt.v} visitors at ${peakPt.label}.` : '';
    const peakNoteZh = peakPt && peakPt.v > 0 ? `，高峰出现在 ${peakPt.label}（${peakPt.v} 访客）。` : '。';
    highlight = {
      kind: 'source',
      detail_en: `${srcName} leads clean acquisition with ${topNonDirect.uv_clean} human visitors${share > 0 ? ` (${share}% share)` : ''}.${peakNoteEn}`,
      detail_zh: `${srcName} 领跑真实引流，带来 ${topNonDirect.uv_clean} 位真人访客${share > 0 ? `（占 ${share}%）` : ''}${peakNoteZh}`,
    };
  } else if (peakPt && peakPt.v > 0) {
    highlight = {
      kind: 'peak',
      detail_en: `Peak traffic reached ${peakPt.v} visitors at ${peakPt.label} (${humanShare != null ? `${humanShare}% human` : 'active'}).`,
      detail_zh: `客流高峰出现在 ${peakPt.label}（${peakPt.v} 位访客${humanShare != null ? `，真人占比 ${humanShare}%` : ''}）。`,
    };
  } else {
    highlight = {
      kind: 'idle',
      detail_en: 'No visitors recorded in this window yet — switch to 7d/30d to inspect broader trends.',
      detail_zh: '本时段暂无访客记录，可切换近 7 天或 30 天查看整体经营趋势。',
    };
  }

  // Bullet 2: Top Priority Fix
  let priorityFix: SiteBriefingResponse['bullets']['priority_fix'];
  if (frSum.total_errors > 0) {
    const pg = topFrPage?.path || fr.errors[0]?.pages?.[0] || '/';
    priorityFix = {
      kind: 'js_error',
      severity: 'bad',
      target_hash: '#friction',
      detail_en: `${frSum.total_errors} JS error(s) detected (top page: ${pg}) — inspect Friction diagnostics.`,
      detail_zh: `检测到 ${frSum.total_errors} 次前端 JS 报错（高发页 ${pg}），建议优先排查体验诊断。`,
    };
  } else if (frSum.total_rage + frSum.total_dead + frSum.total_quick_backs > 0) {
    const pg = topFrPage?.path || '/';
    const cnt = frSum.total_rage + frSum.total_dead + frSum.total_quick_backs;
    priorityFix = {
      kind: 'ux_friction',
      severity: frSum.total_rage > 0 ? 'bad' : 'warn',
      target_hash: '#friction',
      detail_en: `${cnt} UX friction signal(s) on ${pg} (${frSum.total_rage} rage, ${frSum.total_dead} dead, ${frSum.total_quick_backs} quick-back).`,
      detail_zh: `${pg} 出现 ${cnt} 处体验摩擦（暴躁点击 ${frSum.total_rage} / 无效点击 ${frSum.total_dead} / 秒退 ${frSum.total_quick_backs}）。`,
    };
  } else if (hits404 > 0 && top404Path) {
    priorityFix = {
      kind: 'page_404',
      severity: 'warn',
      target_hash: '#overview',
      detail_en: `${hits404} 404 hit(s) recorded — top missing path is ${top404Path}.`,
      detail_zh: `捕获 ${hits404} 次 404 访问，最高频失效路径为 ${top404Path}，建议配置跳转。`,
    };
  } else if (lcpP75 != null && lcpP75 > 4000) {
    priorityFix = {
      kind: 'vitals',
      severity: 'warn',
      target_hash: '#vitals',
      detail_en: `LCP p75 is ${(lcpP75 / 1000).toFixed(2)}s (above 4.0s threshold) — check slowest pages in Web Vitals.`,
      detail_zh: `LCP p75 达 ${(lcpP75 / 1000).toFixed(2)}s（超出 4.0s 警戒线），建议在核心网页指标中优化慢页面。`,
    };
  } else if (humanShare != null && humanShare < 80 && blockedBots >= 5) {
    priorityFix = {
      kind: 'bots',
      severity: 'warn',
      target_hash: '#adguard',
      detail_en: `${blockedBots} bot/crawler hits lowered human share to ${humanShare}% — review Ad protection rules.`,
      detail_zh: `拦截/识别 ${blockedBots} 次机器人与爬虫访问（真人占比 ${humanShare}%），建议复核广告防护策略。`,
    };
  } else {
    priorityFix = {
      kind: 'healthy',
      severity: 'ok',
      target_hash: '#friction',
      detail_en: 'Zero UX friction, zero JS errors, and clean traffic — storefront is running smoothly.',
      detail_zh: '零体验摩擦、零 JS 报错且流量纯净，当前门店运转非常顺畅。',
    };
  }

  // Bullet 3: Period-over-Period Delta
  const prevObj = (ov as { previous?: { uv_clean?: number; uv?: number; pv?: number; human_share?: number | null } }).previous;
  const deltasObj = (ov as { deltas?: { uv?: number | null; pv?: number | null; human_share?: number | null } }).deltas;
  const prevUv = prevObj ? (prevObj.uv_clean ?? prevObj.uv ?? 0) : 0;
  const uvDelta = deltasObj?.uv ?? null;
  const pvDelta = deltasObj?.pv ?? null;
  const humanDelta = deltasObj?.human_share ?? null;

  let deltaEn: string;
  let deltaZh: string;
  if (uvDelta != null) {
    const dirEn = uvDelta > 0 ? 'up' : uvDelta < 0 ? 'down' : 'flat';
    const dirZh = uvDelta > 0 ? '增长' : uvDelta < 0 ? '回落' : '持平';
    deltaEn = `Clean visitors ${dirEn} ${fmtPctSigned(uvDelta)} vs previous period (${uvClean} vs ${prevUv}).`;
    deltaZh = `对比上一周期，真实访客${dirZh} ${fmtPctSigned(uvDelta)}（${uvClean} vs ${prevUv}）。`;
  } else if (uvClean > 0 && prevUv === 0) {
    deltaEn = `${uvClean} clean visitor(s) this period vs 0 in the previous period (new momentum).`;
    deltaZh = `本期新增 ${uvClean} 位真实访客（上一周期为 0），门店刚迎来新客流。`;
  } else {
    deltaEn = 'No baseline in the previous period yet for comparison.';
    deltaZh = '上一周期暂无对比基线，随着数据累积将自动计算环比变化。';
  }

  return {
    site_id: site.site_id,
    site_name: site.name,
    period: ov.period,
    visitors: ov.uv || 0,
    uv_clean: uvClean,
    pageviews: ov.pv || 0,
    human_share: humanShare,
    blocked_bots: blockedBots,
    goals_count: ov.conversions || 0,
    revenue_total: ov.revenue || 0,
    rpv: ov.rpv || 0,
    level: levelInfo.level,
    level_info: levelInfo,
    archetype_default: archetypeDefault,
    business_grade: gradeRes.grade,
    grade_score: gradeRes.score,
    has_data: gradeRes.has_data,
    sub_scores: gradeRes.sub_scores,
    vitals_snapshot: {
      lcp_p75: lcpP75,
      cls_p75: clsP75,
      inp_p75: inpP75,
      ttfb_p75: ttfbP75,
      samples: vt.samples || 0,
    },
    friction_summary: {
      total: frictionTotal,
      rage: frSum.total_rage,
      dead: frSum.total_dead,
      quick_backs: frSum.total_quick_backs,
      errors: frSum.total_errors,
      hits_404: hits404,
      top_page: topFrPage?.path || null,
      top_issue: topFrPage?.top_issue || null,
      top_404_path: top404Path,
    },
    bullets: {
      highlight,
      priority_fix: priorityFix,
      period_delta: {
        uv_delta_pct: uvDelta,
        pv_delta_pct: pvDelta,
        human_delta_pct: humanDelta,
        cur_uv: uvClean,
        prev_uv: prevUv,
        detail_en: deltaEn,
        detail_zh: deltaZh,
      },
    },
  };
}
