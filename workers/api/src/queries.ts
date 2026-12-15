/**
 * Query layer shared by the api worker (token/owner auth) and the console
 * worker (same-origin session auth) — PROJECT_PLAN.md §10, M1 subset (§18.5).
 *
 * Freshness model (M1): the dashboard is REAL-TIME. Totals, breakdowns, quality
 * and the live-visitor count are computed directly from the raw monthly events
 * tables + the (consumer-maintained, live) sessions table, so opening or
 * refreshing the page always reflects the newest data — nothing waits for the
 * hourly rollup. The only place the pre-aggregated rollup_* tables are read is
 * the per-day TIMESERIES history (which needs each day bucketed in the site's
 * timezone — exactly what the rollup precomputes): past days come from the
 * rollup, and today is recomputed live and appended. So the rollup's job is to
 * make historical chart reads cheap, never to gate current numbers.
 */

import { FLAG, ALL_FLAGS, FAKE_SEARCH_MASK, searchRefDomainSql, type FlagName } from '../../../shared/flags';
import {
  localYMD, localMidnightUtc, localDaySpan, localDaySpansInRange,
  addDays, weekdayMon0, dayStr, tzOffsetMs, safeTimezone, type LocalDaySpan,
} from '../../../shared/tz';
import { monthSuffix, ensureEventColumns, RESERVED_EVENTS_SQL, unionAllBalanced } from '../../../shared/events';
import { sessionEngagedDurationSql, sessionVisitDurationSql } from '../../../shared/ids';
import { CONFIG } from '../../../shared/config.gen';
import { canonicalSource } from '../../../shared/source';
import { AI_DOMAINS, isAiDomain } from '../../../shared/channel';
import { matchBuiltinBot, isAiCrawlerCategory } from '../../../shared/botdir';

// ---------------------------------------------------------------------------
// periods: "7d" | "30d" | "90d" | calendar presets → inclusive day range
// ---------------------------------------------------------------------------

export interface Period {
  start: string; // YYYY-MM-DD (site-local)
  end: string;
  startTs: number;
  endTs: number; // exclusive
  tz: string;    // site timezone the range is expressed in
  now: number;   // server instant the range was resolved at (for today-split)
  subDay?: boolean; // rolling intraday window (e.g. last 24h): chart uses hour/minute buckets only
}

type YMD = { y: number; m0: number; d: number };

/**
 * Resolve a period token to an inclusive day range in the SITE'S timezone
 * (analytics are keyed on the site's local calendar day, matching the daily
 * rollups). `start`/`end` are local day strings; `startTs`/`endTs` are the UTC
 * instants bounding them (for raw-events queries). Supports rolling windows
 * (`7d`/`30d`/`90d`, up to 730d) and calendar presets: today, yesterday,
 * this_week, last_week, this_month, last_month, this_year.
 */
export function parsePeriod(raw: string | null, tz = 'UTC', now: number = Date.now()): Period {
  const zone = safeTimezone(tz);
  const today = localYMD(now, zone);
  const token = (raw ?? '30d').toLowerCase();

  // rolling intraday window: the last 24 hours, snapped to LOCAL clock-hour
  // boundaries so the hourly chart buckets line up with their "HH:00" labels
  // (an unaligned start would mislabel every bucket by up to 59 min). Covers the
  // 24 clock-hours ending with the current (partial) hour.
  if (token === '24h') {
    const H = 3_600_000;
    const off = tzOffsetMs(now, zone);
    const curHourStart = Math.floor((now + off) / H) * H - off; // start of now's local hour (UTC ms)
    const startTs = curHourStart - 23 * H;
    const endTs = curHourStart + H;                             // end of the current local hour (24 buckets)
    const s = localYMD(startTs, zone);
    const e = localYMD(endTs - 1, zone);
    return {
      start: dayStr(s.y, s.m0, s.d), end: dayStr(e.y, e.m0, e.d),
      startTs, endTs, tz: zone, now, subDay: true,
    };
  }

  let start: YMD = today;
  let end: YMD = today;

  const custom = token.match(/^(?:custom:)?(\d{4}-\d{2}-\d{2})(?::|\.\.)(\d{4}-\d{2}-\d{2})$/);
  const rolling = token.match(/^(\d{1,4})d$/);
  if (custom) {
    const parseYmd = (s: string): YMD | null => {
      const [y, m, d] = s.split('-').map(Number);
      if (!y || m < 1 || m > 12 || d < 1 || d > 31) return null;
      const dt = new Date(Date.UTC(y, m - 1, d));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
      return { y, m0: m - 1, d };
    };
    const s = parseYmd(custom[1]);
    const e = parseYmd(custom[2]);
    if (s && e) {
      const sMs = Date.UTC(s.y, s.m0, s.d);
      const eMs = Date.UTC(e.y, e.m0, e.d);
      const lo = sMs <= eMs ? s : e;
      const hi = sMs <= eMs ? e : s;
      // cap span at 730 days to keep D1 queries bounded
      const maxStart = addDays(hi.y, hi.m0, hi.d, -729);
      start = Date.UTC(lo.y, lo.m0, lo.d) < Date.UTC(maxStart.y, maxStart.m0, maxStart.d) ? maxStart : lo;
      end = hi;
    } else {
      start = addDays(today.y, today.m0, today.d, -29);
    }
  } else if (rolling) {
    const days = Math.min(parseInt(rolling[1], 10) || 30, 730);
    start = addDays(today.y, today.m0, today.d, -(days - 1));
  } else {
    switch (token) {
      case 'today': break;
      case 'yesterday': start = end = addDays(today.y, today.m0, today.d, -1); break;
      case 'this_week': start = addDays(today.y, today.m0, today.d, -weekdayMon0(today.y, today.m0, today.d)); break;
      case 'last_week': {
        const mon = addDays(today.y, today.m0, today.d, -weekdayMon0(today.y, today.m0, today.d));
        end = addDays(mon.y, mon.m0, mon.d, -1);
        start = addDays(mon.y, mon.m0, mon.d, -7);
        break;
      }
      case 'this_month': start = { y: today.y, m0: today.m0, d: 1 }; break;
      case 'last_month': {
        const firstThis = { y: today.y, m0: today.m0, d: 1 };
        end = addDays(firstThis.y, firstThis.m0, firstThis.d, -1);
        start = { y: end.y, m0: end.m0, d: 1 };
        break;
      }
      case 'this_year': start = { y: today.y, m0: 0, d: 1 }; break;
      default: start = addDays(today.y, today.m0, today.d, -29); // 30d
    }
  }

  const endNext = addDays(end.y, end.m0, end.d, 1);
  return {
    start: dayStr(start.y, start.m0, start.d),
    end: dayStr(end.y, end.m0, end.d),
    startTs: localMidnightUtc(zone, start.y, start.m0, start.d),
    endTs: localMidnightUtc(zone, endNext.y, endNext.m0, endNext.d),
    tz: zone,
    now,
  };
}

/** Compute the immediately preceding period of equal length (for Period-over-Period comparison). */
export function previousPeriod(period: Period): Period {
  if (period.subDay) {
    const span = Math.max(3_600_000, period.endTs - period.startTs);
    const endTs = period.startTs;
    const startTs = endTs - span;
    const s = localYMD(startTs, period.tz);
    const e = localYMD(endTs - 1, period.tz);
    return {
      start: dayStr(s.y, s.m0, s.d),
      end: dayStr(e.y, e.m0, e.d),
      startTs,
      endTs,
      tz: period.tz,
      now: period.now,
      subDay: true,
    };
  }
  const [sy, sm, sd] = period.start.split('-').map(Number);
  const days = Math.max(1, Math.round((Date.parse(`${period.end}T00:00:00Z`) - Date.parse(`${period.start}T00:00:00Z`)) / 86_400_000) + 1);
  const prevStart = addDays(sy, sm - 1, sd, -days);
  const prevEnd = addDays(sy, sm - 1, sd, -1);
  return {
    start: dayStr(prevStart.y, prevStart.m0, prevStart.d),
    end: dayStr(prevEnd.y, prevEnd.m0, prevEnd.d),
    startTs: localMidnightUtc(period.tz, prevStart.y, prevStart.m0, prevStart.d),
    endTs: localMidnightUtc(period.tz, sy, sm - 1, sd),
    tz: period.tz,
    now: period.now,
  };
}

/** A site's fixed display/aggregation timezone (defaults to UTC). */
export async function siteTimezone(db: D1Database, siteId: string): Promise<string> {
  const row = await db.prepare('SELECT timezone FROM sites WHERE site_id = ?').bind(siteId).first<{ timezone: string }>();
  return row?.timezone || 'UTC';
}

// ---------------------------------------------------------------------------
// raw-events helpers
// ---------------------------------------------------------------------------

// Per-isolate cache of the partition list. Nearly every dashboard request calls
// eventTables(), so this sqlite_master lookup was one of the most-executed
// statements against the database (816 calls in one D1 analytics window) even
// though its answer changes at most once a month. The set is only ever GROWN,
// by the consumer, when the first event of a new month arrives.
//
// Staleness can therefore only ever HIDE a partition, never invent one — and
// the only partition that can appear while an isolate is alive is the current
// month's. So the cache is bypassed whenever it does not already contain the
// current month: a month rollover is picked up on the very next request instead
// of after the TTL, and the TTL only covers the case where nothing can change.
let partitionCache: { names: string[]; at: number } | null = null;
const PARTITION_TTL_MS = 60_000;
/** Partitions whose late columns (0013..0022) have been verified in this isolate. */
const ensuredPartitions = new Set<string>();

/** Clear in-isolate partition discovery cache (used by tests creating fresh in-memory DBs). */
export function resetPartitionCacheForTests(): void {
  partitionCache = null;
  ensuredPartitions.clear();
}

/** Existing events_YYYYMM tables overlapping a UTC [startTs, endTs) span. */
export async function eventTables(db: D1Database, startTs: number, endTs: number): Promise<string[]> {
  const now = Date.now();
  const fresh = partitionCache
    && now - partitionCache.at < PARTITION_TTL_MS
    && partitionCache.names.includes(`events_${monthSuffix(now)}`);
  if (!fresh) {
    const rows = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'events_[0-9][0-9][0-9][0-9][0-9][0-9]'")
      .all<{ name: string }>();
    partitionCache = { names: rows.results.map((r) => r.name), at: now };
  }
  const lo = monthSuffix(startTs);
  const hi = monthSuffix(endTs - 1);
  const matched = partitionCache!.names
    .filter((n) => { const s = n.slice(7); return s >= lo && s <= hi; })
    .sort();
  for (const tbl of matched) {
    if (ensuredPartitions.has(tbl)) continue;
    try {
      await ensureEventColumns(db, tbl.slice(7));
      ensuredPartitions.add(tbl);
    } catch { /* non-fatal — table may be read-only or migrated by consumer */ }
  }
  return matched;
}

/** A UNION-ALL over month partitions scoped to one site + UTC span, so a
 *  COUNT(DISTINCT …) runs ONCE across all months (exact, no cross-month
 *  double-count) without streaming rows into the isolate. */
export function unionOver(tables: string[], cols: string, siteId: string, startTs: number, endTs: number, extra = '', extraBinds: unknown[] = []):
  { sql: string; binds: unknown[] } {
  const parts = tables.map((t) => `SELECT ${cols} FROM ${t} WHERE site_id = ? AND ts >= ? AND ts < ?${extra ? ` AND ${extra}` : ''}`);
  return { sql: unionAllBalanced(parts), binds: tables.flatMap(() => [siteId, startTs, endTs, ...extraBinds]) };
}

// ---------------------------------------------------------------------------
// Faceted filtering (Plausible-style): click any dimension value to narrow the
// whole dashboard; filters stack (AND). When ≥1 filter is active every metric
// is computed LIVE from raw events + sessions (rollups are pre-aggregated and
// can't be filtered). Event-derived metrics use the event column; session-
// derived metrics (bounce/dwell/sources) use the matching session column.
// ---------------------------------------------------------------------------

/** `values` (optional) widens the match to any of several raw keys — the
 *  console sends it when one display row folds several stored sources
 *  (www.google.com + google.com.hk + google → "Google").
 *  `op` defaults to 'include'; 'exclude' negates the filter NULL-safely. */
export interface Filter { dim: string; value: string; values?: string[]; op?: 'include' | 'exclude'; }

interface FilterCtx { siteId: string; startTs: number; endTs: number }

/** dim → raw-events WHERE fragment (+binds). Every predicate is written so
 *  wrapping it in `NOT (...)` for exclude filters preserves NULL rows rather
 *  than dropping them under SQL three-valued logic. */
const EVENT_FILTER: Record<string, (v: string, ctx?: FilterCtx) => { sql: string; binds: unknown[] }> = {
  page: (v) => ({ sql: "COALESCE(path, '') = ?", binds: [v] }),
  country: (v) => v === '(unknown)' ? { sql: "(country IS NULL OR country = '')", binds: [] } : { sql: "COALESCE(country, '') = ?", binds: [v] },
  device: (v) => v === '(unknown)' ? { sql: "(device_type IS NULL OR device_type = '')", binds: [] } : { sql: "COALESCE(device_type, '') = ?", binds: [v] },
  browser: (v) => v === '(unknown)' ? { sql: "(browser IS NULL OR browser = '')", binds: [] } : { sql: "COALESCE(browser, '') = ?", binds: [v] },
  os: (v) => v === '(unknown)' ? { sql: "(os IS NULL OR os = '')", binds: [] } : { sql: "COALESCE(os, '') = ?", binds: [v] },
  region: (v) => v === '(unknown)' ? { sql: "(region IS NULL OR region = '')", binds: [] } : { sql: "COALESCE(region, '') = ?", binds: [v] },
  city: (v) => v === '(unknown)' ? { sql: "(city IS NULL OR city = '')", binds: [] } : { sql: "COALESCE(city, '') = ?", binds: [v] },
  source: (v) => v === '(direct)'
    ? { sql: "(utm_source IS NULL AND ref_domain IS NULL)", binds: [] }
    : { sql: "COALESCE(utm_source, ref_domain, '') = ?", binds: [v] },
  channel: (v, ctx) => ctx
    ? {
        sql: "session_id IN (SELECT session_id FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ? AND COALESCE(channel, '(unknown)') = ?)",
        binds: [ctx.siteId, ctx.startTs - 86_400_000, ctx.endTs, v],
      }
    : { sql: '1=1', binds: [] },
  utm_source: (v) => ({ sql: "COALESCE(utm_source, '') = ?", binds: [v] }),
  utm_campaign: (v) => ({ sql: "COALESCE(utm_campaign, '') = ?", binds: [v] }),
  utm_medium: (v) => ({ sql: "COALESCE(utm_medium, '') = ?", binds: [v] }),
  utm_term: (v) => ({ sql: "COALESCE(utm_term, '') = ?", binds: [v] }),
  utm_content: (v) => ({ sql: "COALESCE(utm_content, '') = ?", binds: [v] }),
  ft_source: (v) => ({ sql: "COALESCE(ft_source, '') = ?", binds: [v] }),
  ft_medium: (v) => ({ sql: "COALESCE(ft_medium, '') = ?", binds: [v] }),
  ft_campaign: (v) => ({ sql: "COALESCE(ft_campaign, '') = ?", binds: [v] }),
  source_channel: (v) => ({ sql: "COALESCE(source_channel, 'sdk') = ?", binds: [v] }),
  visitor_type: (v, ctx) => ctx
    ? (v === 'returning'
      ? { sql: 'visitor_id IN (SELECT visitor_id FROM sessions WHERE site_id = ? GROUP BY visitor_id HAVING COUNT(*) >= 2)', binds: [ctx.siteId] }
      : { sql: 'visitor_id NOT IN (SELECT visitor_id FROM sessions WHERE site_id = ? GROUP BY visitor_id HAVING COUNT(*) >= 2)', binds: [ctx.siteId] })
    : { sql: '1=1', binds: [] },
};

/** dim → sessions WHERE fragment (+binds). Dims not stored on sessions
 *  (utm_term/content, ft_*) can't constrain session-derived metrics. */
const SESSION_FILTER: Record<string, (v: string, ctx?: FilterCtx) => { sql: string; binds: unknown[] }> = {
  page: (v) => ({ sql: "COALESCE(entry_page, '') = ?", binds: [v] }),
  country: (v) => v === '(unknown)' ? { sql: "(country IS NULL OR country = '')", binds: [] } : { sql: "COALESCE(country, '') = ?", binds: [v] },
  device: (v) => v === '(unknown)' ? { sql: "(device_type IS NULL OR device_type = '')", binds: [] } : { sql: "COALESCE(device_type, '') = ?", binds: [v] },
  source: (v) => v === '(direct)' ? { sql: 'source IS NULL', binds: [] } : { sql: "COALESCE(source, '') = ?", binds: [v] },
  channel: (v) => ({ sql: "COALESCE(channel, '(unknown)') = ?", binds: [v] }),
  utm_source: (v) => ({ sql: "COALESCE(source, '') = ?", binds: [v] }),
  utm_campaign: (v) => ({ sql: "COALESCE(campaign, '') = ?", binds: [v] }),
  utm_medium: (v) => ({ sql: "COALESCE(medium, '') = ?", binds: [v] }),
  visitor_type: (v, ctx) => ctx
    ? (v === 'returning'
      ? { sql: 'visitor_id IN (SELECT visitor_id FROM sessions WHERE site_id = ? GROUP BY visitor_id HAVING COUNT(*) >= 2)', binds: [ctx.siteId] }
      : { sql: 'visitor_id NOT IN (SELECT visitor_id FROM sessions WHERE site_id = ? GROUP BY visitor_id HAVING COUNT(*) >= 2)', binds: [ctx.siteId] })
    : { sql: '1=1', binds: [] },
};

/** Filterable dims the UI may send. */
export const FILTERABLE = new Set(Object.keys(EVENT_FILTER));

/** Build a combined AND WHERE fragment for the given target, optionally
 *  skipping include-filters on one dim (used by breakdown so a dimension isn't
 *  self-filtered when clicking an item; exclude-filters ALWAYS apply so
 *  clicking ⊘ hides that row everywhere immediately). */
function buildWhere(
  map: Record<string, (v: string, ctx?: FilterCtx) => { sql: string; binds: unknown[] }>,
  filters: Filter[], skipDim?: string, ctx?: FilterCtx,
): { sql: string; binds: unknown[] } {
  const parts: string[] = [];
  const binds: unknown[] = [];
  for (const f of filters) {
    if (skipDim && f.dim === skipDim && f.op !== 'exclude') continue;
    const fn = map[f.dim];
    if (!fn) continue; // dim not representable on this target → not constrained
    const vals = f.values && f.values.length ? f.values : [f.value];
    const alts = vals.map((v) => fn(v, ctx));
    const expr = alts.length === 1 ? alts[0].sql : `(${alts.map((a) => a.sql).join(' OR ')})`;
    parts.push(f.op === 'exclude' ? `NOT (${expr})` : expr);
    for (const a of alts) binds.push(...a.binds);
  }
  return { sql: parts.join(' AND '), binds };
}

export const evFilter = (filters: Filter[], skipDim?: string, ctx?: FilterCtx) => buildWhere(EVENT_FILTER, filters, skipDim, ctx);
export const seFilter = (filters: Filter[], skipDim?: string, ctx?: FilterCtx) => buildWhere(SESSION_FILTER, filters, skipDim, ctx);

/** Site-level pageview aggregates over a UTC span, live from raw events.
 *  Mirrors the rollup's definitions exactly (clean = verdict NOT bot/crawler). */
interface SiteAgg {
  pv: number; uv: number; sessions: number;
  uv_clean: number; uv_suspect: number; uv_bot: number; uv_crawler: number;
  clean_count: number; suspect_count: number; bot_count: number; crawler_count: number;
  conversions: number; revenue: number;
  // hot flag tallies (mirror rollup_site_daily columns) — computed in the same
  // scan so the live/filtered path matches the pre-aggregated one exactly.
  dc: number; zero: number; fake: number; search_ref: number;
}
const zeroAgg = (): SiteAgg => ({
  pv: 0, uv: 0, sessions: 0,
  uv_clean: 0, uv_suspect: 0, uv_bot: 0, uv_crawler: 0,
  clean_count: 0, suspect_count: 0, bot_count: 0, crawler_count: 0,
  conversions: 0, revenue: 0, dc: 0, zero: 0, fake: 0, search_ref: 0,
});
/** Round a non-negative ratio cleanly while preserving precision for small
 *  non-zero values (e.g. $4.99 / 48,563 clean visitors = 0.0001 instead of 0). */
export function roundRate(num: number, den: number, baseDigits = 4): number {
  if (den <= 0 || num <= 0) return 0;
  const raw = num / den;
  const factor = 10 ** baseDigits;
  if (raw < 1 / factor) return Number(raw.toPrecision(2));
  return Math.round(raw * factor) / factor;
}

interface PageviewAgg {
  pv: number; uv: number; sessions: number;
  uv_clean: number; uv_suspect: number; uv_bot: number; uv_crawler: number;
  clean_count: number; suspect_count: number; bot_count: number; crawler_count: number;
}
const zeroPvAgg = (): PageviewAgg => ({
  pv: 0, uv: 0, sessions: 0,
  uv_clean: 0, uv_suspect: 0, uv_bot: 0, uv_crawler: 0,
  clean_count: 0, suspect_count: 0, bot_count: 0, crawler_count: 0,
});

/** Pageview-only aggregate over a UTC span. Filters `event = 'pageview'` and
 *  projects only (visitor_id, session_id, verdict) so unfiltered scans run
 *  entirely off the covering partial index idx_evYYYYMM_pv_agg (zero heap
 *  lookups — 15x–50x faster on high-volume interactive/game sites). */
async function eventsPageviewAgg(
  db: D1Database,
  siteId: string,
  startTs: number,
  endTs: number,
  filters: Filter[] = [],
): Promise<PageviewAgg> {
  const tables = await eventTables(db, startTs, endTs);
  if (tables.length === 0) return zeroPvAgg();
  const ef = evFilter(filters, undefined, { siteId, startTs, endTs });
  const extra = `event = 'pageview'${ef.sql ? ` AND ${ef.sql}` : ''}`;
  const u = unionOver(tables, 'visitor_id, session_id, verdict', siteId, startTs, endTs, extra, ef.binds);
  const row = await db.prepare(`
    SELECT
      COUNT(*) AS pv,
      COUNT(DISTINCT visitor_id) AS uv,
      COUNT(DISTINCT CASE WHEN verdict = 'clean' THEN visitor_id END) AS uv_clean,
      COUNT(DISTINCT CASE WHEN verdict = 'suspect' THEN visitor_id END) AS uv_suspect,
      COUNT(DISTINCT CASE WHEN verdict = 'bot' THEN visitor_id END) AS uv_bot,
      COUNT(DISTINCT CASE WHEN verdict = 'crawler' THEN visitor_id END) AS uv_crawler,
      COUNT(DISTINCT session_id) AS sessions,
      COALESCE(SUM(verdict = 'clean'), 0) AS clean_count,
      COALESCE(SUM(verdict = 'suspect'), 0) AS suspect_count,
      COALESCE(SUM(verdict = 'bot'), 0) AS bot_count,
      COALESCE(SUM(verdict = 'crawler'), 0) AS crawler_count
    FROM (${u.sql})
  `).bind(...u.binds).first<PageviewAgg>();
  return row ?? zeroPvAgg();
}

/** Custom-event (goal) & event-level revenue aggregate over a UTC span. */
async function eventsGoalsAgg(
  db: D1Database,
  siteId: string,
  startTs: number,
  endTs: number,
  filters: Filter[] = [],
): Promise<{ conversions: number; revenue: number }> {
  const tables = await eventTables(db, startTs, endTs);
  if (tables.length === 0) return { conversions: 0, revenue: 0 };
  const ef = evFilter(filters, undefined, { siteId, startTs, endTs });
  const extra = `verdict NOT IN ('bot','crawler') AND (event NOT IN (${RESERVED_EVENTS_SQL}) OR revenue_usd IS NOT NULL)${ef.sql ? ` AND ${ef.sql}` : ''}`;
  const u = unionOver(tables, 'event, revenue_usd', siteId, startTs, endTs, extra, ef.binds);
  const row = await db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN event NOT IN (${RESERVED_EVENTS_SQL}) THEN 1 ELSE 0 END), 0) AS conversions,
      COALESCE(SUM(COALESCE(revenue_usd, 0)), 0) AS revenue
    FROM (${u.sql})
  `).bind(...u.binds).first<{ conversions: number; revenue: number }>();
  return row ?? { conversions: 0, revenue: 0 };
}

async function eventsSiteAgg(
  db: D1Database,
  siteId: string,
  startTs: number,
  endTs: number,
  filters: Filter[] = [],
  includeGoals = true,
): Promise<SiteAgg> {
  const tables = await eventTables(db, startTs, endTs);
  if (tables.length === 0) return zeroAgg();
  const ef = evFilter(filters, undefined, { siteId, startTs, endTs });
  const pvExtra = `event = 'pageview'${ef.sql ? ` AND ${ef.sql}` : ''}`;
  const pvU = unionOver(tables, 'visitor_id, session_id, verdict, bot_flags, ref_domain', siteId, startTs, endTs, pvExtra, ef.binds);
  const [pvRow, goalRow] = await Promise.all([
    db.prepare(`
      SELECT
        COUNT(*) AS pv,
        COUNT(DISTINCT visitor_id) AS uv,
        COUNT(DISTINCT CASE WHEN verdict = 'clean' THEN visitor_id END) AS uv_clean,
        COUNT(DISTINCT CASE WHEN verdict = 'suspect' THEN visitor_id END) AS uv_suspect,
        COUNT(DISTINCT CASE WHEN verdict = 'bot' THEN visitor_id END) AS uv_bot,
        COUNT(DISTINCT CASE WHEN verdict = 'crawler' THEN visitor_id END) AS uv_crawler,
        COUNT(DISTINCT session_id) AS sessions,
        COALESCE(SUM(verdict = 'clean'), 0) AS clean_count,
        COALESCE(SUM(verdict = 'suspect'), 0) AS suspect_count,
        COALESCE(SUM(verdict = 'bot'), 0) AS bot_count,
        COALESCE(SUM(verdict = 'crawler'), 0) AS crawler_count,
        COALESCE(SUM(CASE WHEN (bot_flags & ${FLAG.DATACENTER_ASN}) != 0 THEN 1 ELSE 0 END), 0) AS dc,
        COALESCE(SUM(CASE WHEN (bot_flags & ${FLAG.ZERO_INTERACTION_NO_LEAVE}) != 0 THEN 1 ELSE 0 END), 0) AS zero,
        COALESCE(SUM(CASE WHEN (bot_flags & ${FAKE_SEARCH_MASK}) != 0 THEN 1 ELSE 0 END), 0) AS fake,
        COALESCE(SUM(CASE WHEN ${searchRefDomainSql('ref_domain')} THEN 1 ELSE 0 END), 0) AS search_ref
      FROM (${pvU.sql})
    `).bind(...pvU.binds).first<Omit<SiteAgg, 'conversions' | 'revenue'>>(),
    includeGoals ? eventsGoalsAgg(db, siteId, startTs, endTs, filters) : Promise.resolve({ conversions: 0, revenue: 0 }),
  ]);
  if (!pvRow) return { ...zeroAgg(), ...goalRow };
  return { ...pvRow, ...goalRow };
}

/** Site pageview aggregate + hot flag tallies over the period, served from
 *  rollup_site_daily for completed days with live raw only for the current day
 *  (no filters) — avoiding a whole-period raw scan. With any filter active there
 *  is no matching rollup, so it falls back to a fully-live scan.
 *
 *  Every COUNT-style field is SUMMABLE and therefore exact across days. The two
 *  DISTINCT fields — `uv` (visitors) and `sessions` — are NOT: a visitor or a
 *  midnight-straddling session counted on two days sums to an upper bound. So
 *  callers must not use them where exactness matters:
 *    - alerts' "pages / visitor" divides BY uv, where an over-count only lowers
 *      the ratio → more conservative, never a false alarm;
 *    - alerts' session-share checks deliberately use sessionAgg's exact
 *      sessions-table count instead of this field.
 *  `overview` still computes both live, so the headline numbers stay exact. */
/** Cap live fallback scans for missing past rollup days so 90d/this_year stays fast on D1. */
const MISSING_ROLLUP_FALLBACK_DAYS = 31;

/**
 * Build a safe SQL `CASE` expression mapping `ts` (epoch ms) to its site-local
 * `YYYY-MM-DD` day string using precomputed DST-aware UTC spans. Uses zero
 * bind parameters so batched queries stay well inside D1's 100-bind limit.
 */
export function buildLocalDayCaseSql(spans: readonly LocalDaySpan[], tsCol = 'ts'): string {
  if (spans.length === 0) return 'NULL';
  const clauses = spans.map((sp) => {
    if (!Number.isFinite(sp.startTs) || !Number.isFinite(sp.endTs) || !/^\d{4}-\d{2}-\d{2}$/.test(sp.day)) {
      throw new Error(`invalid local day span: ${JSON.stringify(sp)}`);
    }
    return `WHEN ${tsCol} >= ${Math.trunc(sp.startTs)} AND ${tsCol} < ${Math.trunc(sp.endTs)} THEN '${sp.day}'`;
  });
  return `CASE ${clauses.join(' ')} ELSE NULL END`;
}

/** Earliest local day covered by `recentPastSpans` (31-day live fallback cap). */
export function fallbackCapStartDay(period: Period): string {
  const capStartTs = Math.max(period.startTs, period.endTs - MISSING_ROLLUP_FALLBACK_DAYS * 86_400_000);
  const capYmd = localYMD(capStartTs, period.tz);
  return dayStr(capYmd.y, capYmd.m0, capYmd.d);
}

/** Local day spans within [pastStart, pastEnd] that fall inside the live raw fallback cap. */
export function recentPastSpans(period: Period, pastStart: string, pastEnd: string): LocalDaySpan[] {
  const capDay = fallbackCapStartDay(period);
  const effectiveStart = capDay > pastStart ? capDay : pastStart;
  if (effectiveStart > pastEnd) return [];
  return localDaySpansInRange(period.tz, effectiveStart, pastEnd);
}

/** Parse `sites.created_at` safely from epoch ms, epoch seconds, or ISO string. */
export function parseCreatedAtMs(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw < 1e12 ? Math.round(raw * 1000) : raw;
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      if (!Number.isFinite(n) || n <= 0) return null;
      return n < 1e12 ? Math.round(n * 1000) : n;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export interface ContiguousSpanRun {
  spans: LocalDaySpan[];
  startTs: number;
  endTs: number;
}

/**
 * Split local day spans into maximal contiguous time runs so live fallback
 * queries NEVER build a `[minStart, maxEnd)` bounding box that bridges across
 * already rolled-up days (e.g. pre-creation empty days + today bridging across
 * 15 rolled-up days, or a mid-range unrolled gap + today).
 */
export function coalesceContiguousSpans(spans: readonly LocalDaySpan[]): ContiguousSpanRun[] {
  if (spans.length === 0) return [];
  const sorted = spans.slice().sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs);
  const runs: ContiguousSpanRun[] = [];
  for (const sp of sorted) {
    if (sp.endTs <= sp.startTs) continue;
    const prev = runs[runs.length - 1];
    if (prev && sp.startTs <= prev.endTs) {
      if (prev.spans[prev.spans.length - 1].day !== sp.day) {
        prev.spans.push(sp);
      }
      if (sp.endTs > prev.endTs) prev.endTs = sp.endTs;
    } else {
      runs.push({ spans: [sp], startTs: sp.startTs, endTs: sp.endTs });
    }
  }
  return runs;
}

/** 24-hour safety margin before `sites.created_at` so timezone shifts or early
 *  ingestion near site creation never drop legitimate events while still pruning
 *  long pre-creation empty tails on newer sites. */
const CREATED_AT_SAFETY_MARGIN_MS = 86_400_000;

/**
 * Prune strictly pre-creation empty past spans (with a 24h safety buffer),
 * append `today` (if present), and group into maximal contiguous runs so live
 * fallback scans NEVER cross already rolled-up days.
 */
export async function resolveContiguousLiveRuns(
  db: D1Database,
  siteId: string,
  pastMissing: readonly LocalDaySpan[],
  today: LocalDaySpan | null = null,
): Promise<ContiguousSpanRun[]> {
  let filteredPast = pastMissing;
  if (pastMissing.length > 0) {
    const createdMap = await resolveSiteCreatedAt(db, [{ site_id: siteId }]);
    const createdAt = createdMap.get(siteId);
    if (createdAt != null) {
      const cutoff = createdAt - CREATED_AT_SAFETY_MARGIN_MS;
      filteredPast = pastMissing.filter((sp) => sp.endTs > cutoff);
    }
  }
  const combined: LocalDaySpan[] = [...filteredPast];
  if (today) combined.push(today);
  return coalesceContiguousSpans(combined);
}

/**
 * Group contiguous local day spans that share the EXACT same missing-site set
 * into non-overlapping `{ siteIds, spans }` batches.
 *
 * Eliminates Cartesian bounding-box pollution where a site already 100% rolled
 * up on Dec 1–6 was pulled into a multi-site `[Nov 8..Dec 6]` raw scan because
 * of pre-creation November days or a sibling site's missing Dec 6 row.
 */
export function groupMissingSpansBySiteSet(
  spans: readonly LocalDaySpan[],
  siteIdsForDay: (sp: LocalDaySpan) => string[],
): Array<{ siteIds: string[]; spans: LocalDaySpan[] }> {
  const out: Array<{ key: string; siteIds: string[]; spans: LocalDaySpan[] }> = [];
  for (const sp of spans) {
    const sids = siteIdsForDay(sp).slice().sort();
    if (sids.length === 0) continue;
    const key = sids.join('\0');
    const prev = out[out.length - 1];
    if (prev && prev.key === key && prev.spans[prev.spans.length - 1].endTs === sp.startTs) {
      prev.spans.push(sp);
    } else {
      out.push({ key, siteIds: sids, spans: [sp] });
    }
  }
  return out.map(({ siteIds, spans: sp }) => ({ siteIds, spans: sp }));
}

/** Resolve missing `created_at` timestamps from `sites` in one PK lookup so
 *  pre-creation days are never treated as unrolled missing days. */
export async function resolveSiteCreatedAt(
  db: D1Database,
  sites: ReadonlyArray<{ site_id: string; created_at?: number | string | null }>,
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const missing: string[] = [];
  for (const s of sites) {
    const parsed = parseCreatedAtMs(s.created_at);
    if (parsed != null) {
      map.set(s.site_id, parsed);
    } else if (s.created_at === undefined) {
      missing.push(s.site_id);
    }
  }
  for (let i = 0; i < missing.length; i += SUMMARY_CHUNK) {
    const chunk = missing.slice(i, i + SUMMARY_CHUNK);
    try {
      const rows = await db.prepare(
        `SELECT site_id, created_at FROM sites WHERE site_id IN (${chunk.map(() => '?').join(',')})`,
      ).bind(...chunk).all<{ site_id: string; created_at: number | string | null }>();
      for (const r of rows.results) {
        const parsed = parseCreatedAtMs(r.created_at);
        if (parsed != null) {
          map.set(r.site_id, parsed);
        }
      }
    } catch { /* optional in synthetic unit fixtures without sites rows */ }
  }
  return map;
}

async function siteAggHybrid(
  db: D1Database,
  siteId: string,
  period: Period,
  filters: Filter[] = [],
  includeGoals = true,
): Promise<SiteAgg> {
  if (filters.length || period.subDay) return eventsSiteAgg(db, siteId, period.startTs, period.endTs, filters, includeGoals);
  const split = hybridSplit(period);
  const acc = zeroAgg();
  if (split.hasPast) {
    const rows = await db.prepare(`
      SELECT day, pv, uv, sessions, clean_count, suspect_count, bot_count, crawler_count,
             conversions, revenue_usd, dc_pv, zero_pv, fake_pv, search_ref_pv
      FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?
    `).bind(siteId, split.pastStart, split.pastEnd).all<{
      day: string; pv: number; uv: number; sessions: number; clean_count: number; suspect_count: number;
      bot_count: number; crawler_count: number; conversions: number; revenue_usd: number;
      dc_pv: number; zero_pv: number; fake_pv: number; search_ref_pv: number;
    }>();
    const rolledDays = new Set<string>();
    for (const r of rows.results) {
      rolledDays.add(r.day);
      acc.pv += r.pv; acc.uv += r.uv; acc.sessions += r.sessions;
      acc.clean_count += r.clean_count; acc.suspect_count += r.suspect_count;
      acc.bot_count += r.bot_count; acc.crawler_count += r.crawler_count;
      acc.conversions += r.conversions; acc.revenue += r.revenue_usd;
      acc.dc += r.dc_pv; acc.zero += r.zero_pv; acc.fake += r.fake_pv; acc.search_ref += r.search_ref_pv;
    }

    const missingSpans = recentPastSpans(period, split.pastStart, split.pastEnd)
      .filter((sp) => !rolledDays.has(sp.day));
    const missingRuns = await resolveContiguousLiveRuns(db, siteId, missingSpans);
    for (const run of missingRuns) {
      const tables = await eventTables(db, run.startTs, run.endTs);
      if (tables.length === 0) continue;
      const extra = includeGoals ? '' : "event = 'pageview'";
      const u = unionOver(tables, 'ts, event, visitor_id, session_id, verdict, revenue_usd, bot_flags, ref_domain', siteId, run.startTs, run.endTs, extra);
      const dayCase = buildLocalDayCaseSql(run.spans);
      const fbRows = await db.prepare(`
        SELECT
          ${dayCase} AS local_day,
          COALESCE(SUM(event = 'pageview'), 0) AS pv,
          COUNT(DISTINCT CASE WHEN event = 'pageview' THEN visitor_id END) AS uv,
          COUNT(DISTINCT CASE WHEN event = 'pageview' THEN session_id END) AS sessions,
          COALESCE(SUM(event = 'pageview' AND verdict = 'clean'), 0) AS clean_count,
          COALESCE(SUM(event = 'pageview' AND verdict = 'suspect'), 0) AS suspect_count,
          COALESCE(SUM(event = 'pageview' AND verdict = 'bot'), 0) AS bot_count,
          COALESCE(SUM(event = 'pageview' AND verdict = 'crawler'), 0) AS crawler_count,
          COALESCE(SUM(CASE WHEN event NOT IN (${RESERVED_EVENTS_SQL}) AND verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0) AS conversions,
          COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN revenue_usd ELSE 0 END), 0) AS revenue,
          COALESCE(SUM(CASE WHEN event = 'pageview' AND (bot_flags & ${FLAG.DATACENTER_ASN}) != 0 THEN 1 ELSE 0 END), 0) AS dc,
          COALESCE(SUM(CASE WHEN event = 'pageview' AND (bot_flags & ${FLAG.ZERO_INTERACTION_NO_LEAVE}) != 0 THEN 1 ELSE 0 END), 0) AS zero,
          COALESCE(SUM(CASE WHEN event = 'pageview' AND (bot_flags & ${FAKE_SEARCH_MASK}) != 0 THEN 1 ELSE 0 END), 0) AS fake,
          COALESCE(SUM(CASE WHEN event = 'pageview' AND ${searchRefDomainSql('ref_domain')} THEN 1 ELSE 0 END), 0) AS search_ref
        FROM (${u.sql})
        GROUP BY local_day
      `).bind(...u.binds).all<SiteAgg & { local_day: string | null }>();
      for (const r of fbRows.results) {
        if (!r.local_day || rolledDays.has(r.local_day)) continue;
        acc.pv += r.pv; acc.uv += r.uv; acc.sessions += r.sessions;
        acc.clean_count += r.clean_count; acc.suspect_count += r.suspect_count;
        acc.bot_count += r.bot_count; acc.crawler_count += r.crawler_count;
        acc.conversions += r.conversions; acc.revenue += r.revenue;
        acc.dc += r.dc; acc.zero += r.zero; acc.fake += r.fake; acc.search_ref += r.search_ref;
      }
    }
  }
  if (split.today) {
    const ev = await eventsSiteAgg(db, siteId, split.today.startTs, split.today.endTs, [], includeGoals);
    acc.pv += ev.pv; acc.uv += ev.uv; acc.sessions += ev.sessions;
    acc.clean_count += ev.clean_count; acc.suspect_count += ev.suspect_count;
    acc.bot_count += ev.bot_count; acc.crawler_count += ev.crawler_count;
    acc.conversions += ev.conversions; acc.revenue += ev.revenue;
    acc.dc += ev.dc; acc.zero += ev.zero; acc.fake += ev.fake; acc.search_ref += ev.search_ref;
  }
  return acc;
}

/** Session-derived metrics over a UTC span (live sessions table): both bounce
 *  definitions (GA4 engagement-based + single-page) and avg dwell. */
async function sessionAgg(db: D1Database, siteId: string, startTs: number, endTs: number, filters: Filter[] = []):
  Promise<{ bounce_rate: number | null; bounce_rate_single: number | null; avg_duration_ms: number | null; visit_duration_ms: number | null; sessions: number }> {
  const sf = seFilter(filters, undefined, { siteId, startTs, endTs });
  const row = await db.prepare(`
    SELECT
      COUNT(*) AS sessions,
      ROUND(AVG(CASE WHEN is_bounce = 1 THEN 1.0 ELSE 0.0 END), 4) AS bounce_rate,
      ROUND(AVG(CASE WHEN pageviews <= 1 THEN 1.0 ELSE 0.0 END), 4) AS bounce_rate_single,
      CAST(AVG(${sessionEngagedDurationSql()}) AS INTEGER) AS avg_duration_ms,
      -- Unified visit duration (shared with rollup_site_daily): reflects
      -- single-page & exit-page dwell while bounding abandoned background tabs
      -- and guaranteeing visit_duration_ms >= avg_duration_ms.
      CAST(AVG(${sessionVisitDurationSql()}) AS INTEGER) AS visit_duration_ms
    FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?${sf.sql ? ` AND ${sf.sql}` : ''}
  `).bind(siteId, startTs, endTs, ...sf.binds).first<{ bounce_rate: number | null; bounce_rate_single: number | null; avg_duration_ms: number | null; visit_duration_ms: number | null; sessions: number }>();
  return row ?? { bounce_rate: null, bounce_rate_single: null, avg_duration_ms: null, visit_duration_ms: null, sessions: 0 };
}

/** Hybrid session aggregate (migration 0033): combines exact integer session
 *  sums from rollup_site_daily (rollup_version >= 3) for completed past days
 *  with live sessions ONLY for today and any non-v3 past days — bit-for-bit
 *  identical to scanning 7d/30d sessions while reading >90% fewer rows. */
async function sessionAggHybrid(
  db: D1Database,
  siteId: string,
  period: Period,
  filters: Filter[] = [],
): Promise<{ bounce_rate: number | null; bounce_rate_single: number | null; avg_duration_ms: number | null; visit_duration_ms: number | null; sessions: number }> {
  if (filters.length || period.subDay) {
    return sessionAgg(db, siteId, period.startTs, period.endTs, filters);
  }
  const split = hybridSplit(period);
  if (!split.hasPast) {
    return sessionAgg(db, siteId, period.startTs, period.endTs);
  }

  let rollRows: Array<{
    day: string; rollup_version: number;
    sess_total: number; sess_bounces: number; sess_bounces_single: number;
    sess_dur_ms: number; sess_visit_dur_ms: number;
  }>;
  try {
    const res = await db.prepare(`
      SELECT day, COALESCE(rollup_version, 0) AS rollup_version,
             COALESCE(sess_total, 0) AS sess_total,
             COALESCE(sess_bounces, 0) AS sess_bounces,
             COALESCE(sess_bounces_single, 0) AS sess_bounces_single,
             COALESCE(sess_dur_ms, 0) AS sess_dur_ms,
             COALESCE(sess_visit_dur_ms, 0) AS sess_visit_dur_ms
      FROM rollup_site_daily
      WHERE site_id = ? AND day BETWEEN ? AND ?
    `).bind(siteId, split.pastStart, split.pastEnd).all<{
      day: string; rollup_version: number;
      sess_total: number; sess_bounces: number; sess_bounces_single: number;
      sess_dur_ms: number; sess_visit_dur_ms: number;
    }>();
    rollRows = res.results;
  } catch {
    return sessionAgg(db, siteId, period.startTs, period.endTs);
  }

  // Guard partial v3 rollout on >31d queries (90d / this_year): if any rolled-up
  // day older than the 31-day live fallback cap is still < v3, fall back safely
  // to the full sessions scan so historical days are never silently dropped.
  const capDay = fallbackCapStartDay(period);
  if (rollRows.some((r) => r.rollup_version < 3 && r.day < capDay)) {
    return sessionAgg(db, siteId, period.startTs, period.endTs);
  }
  const v3Rows = rollRows.filter((r) => r.rollup_version >= 3);
  if (v3Rows.length === 0) {
    return sessionAgg(db, siteId, period.startTs, period.endTs);
  }

  const v3Days = new Set<string>();
  let total = 0, bounces = 0, bouncesSingle = 0, durSum = 0, visitDurSum = 0;
  for (const r of v3Rows) {
    v3Days.add(r.day);
    total += r.sess_total || 0;
    bounces += r.sess_bounces || 0;
    bouncesSingle += r.sess_bounces_single || 0;
    durSum += r.sess_dur_ms || 0;
    visitDurSum += r.sess_visit_dur_ms || 0;
  }

  const missingSpans = recentPastSpans(period, split.pastStart, split.pastEnd)
    .filter((sp) => !v3Days.has(sp.day));
  const missingRuns = await resolveContiguousLiveRuns(db, siteId, missingSpans);
  for (const run of missingRuns) {
    const dayCase = buildLocalDayCaseSql(run.spans, 'started_at');
    const fb = await db.prepare(`
      SELECT ${dayCase} AS local_day,
        COUNT(*) AS sessions,
        COALESCE(SUM(CASE WHEN is_bounce = 1 THEN 1 ELSE 0 END), 0) AS bounces,
        COALESCE(SUM(CASE WHEN pageviews <= 1 THEN 1 ELSE 0 END), 0) AS bounces_single,
        COALESCE(SUM(${sessionEngagedDurationSql()}), 0) AS dur_sum,
        COALESCE(SUM(${sessionVisitDurationSql()}), 0) AS vdur_sum
      FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?
      GROUP BY local_day
    `).bind(siteId, run.startTs, run.endTs).all<{
      local_day: string | null; sessions: number; bounces: number;
      bounces_single: number; dur_sum: number; vdur_sum: number;
    }>();
    for (const r of fb.results) {
      if (!r.local_day || v3Days.has(r.local_day)) continue;
      total += r.sessions || 0;
      bounces += r.bounces || 0;
      bouncesSingle += r.bounces_single || 0;
      durSum += r.dur_sum || 0;
      visitDurSum += r.vdur_sum || 0;
    }
  }

  if (split.today) {
    const sr = await sessionRaw(db, siteId, split.today.startTs, split.today.endTs);
    total += sr.sessions;
    bounces += sr.bounces;
    bouncesSingle += sr.bounces_single;
    durSum += sr.duration_sum;
    visitDurSum += sr.visit_duration_sum;
  }

  if (total <= 0) {
    return { bounce_rate: null, bounce_rate_single: null, avg_duration_ms: null, visit_duration_ms: null, sessions: 0 };
  }
  return {
    sessions: total,
    bounce_rate: Math.round((bounces / total) * 1e4) / 1e4,
    bounce_rate_single: Math.round((bouncesSingle / total) * 1e4) / 1e4,
    avg_duration_ms: Math.trunc(durSum / total),
    visit_duration_ms: Math.trunc(visitDurSum / total),
  };
}

/** Split a period into [past days → rollup] and [today → live], in site tz.
 *  Today is always computed live and never read from the rollup, so the two
 *  sources never overlap (no double-count). Rolling sub-day periods (e.g. 24h)
 *  are computed purely live over [startTs, endTs). */
export function hybridSplit(period: Period): { hasPast: boolean; pastStart: string; pastEnd: string; today: { day: string; startTs: number; endTs: number } | null } {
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

// ---------------------------------------------------------------------------
// GET /sites/summary — one row per site for the site LIST.
//
// The list used to call /overview once per site, and overview() is a fully-live
// raw scan of the whole period. With a dozen sites that is a dozen concurrent
// whole-period scans, and one busy site (261k pageviews in a day) makes the
// whole grid sit on "…" for a long time.
//
// Two things fix it. Completed days come from rollup_site_daily, which the
// hourly job already maintains — no raw scan at all. And every site is
// aggregated in ONE pass per partition instead of one query per site.
//
// The `site_id IN (…)` predicate is not a filter so much as a plan hint: the
// partitions are indexed on (site_id, ts), so a ts-only window cannot use the
// index and degenerates into a full partition scan.
//
// Sites are grouped by timezone, because "today" is a site-local day and a
// deployment can hold sites in different zones. In practice that is one group.
//
// uv is exact for a single-day period and a per-day sum across a multi-day one
// (a visitor on three days counts three times) — the same approximation the
// per-day timeseries makes, and the reason the dashboard, not this list, is the
// authoritative number.
// ---------------------------------------------------------------------------

export interface SiteSummary {
  site_id: string;
  pv: number; uv: number; uv_clean: number; sessions: number;
  clean_count: number; suspect_count: number; bot_count: number; crawler_count: number;
}

const SUMMARY_ZERO = (site_id: string): SiteSummary =>
  ({ site_id, pv: 0, uv: 0, uv_clean: 0, sessions: 0, clean_count: 0, suspect_count: 0, bot_count: 0, crawler_count: 0 });

/** Chunk size for the site_id IN-list: D1 allows 100 bound parameters per
 *  statement and each partition query also binds the window. */
const SUMMARY_CHUNK = 60;

export async function sitesSummary(
  db: D1Database,
  sites: { site_id: string; timezone?: string | null; created_at?: number | null }[],
  periodToken: string | null,
  now: number = Date.now(),
): Promise<{ sites: SiteSummary[]; uv_approx: boolean }> {
  const out = new Map<string, SiteSummary>();
  for (const s of sites) out.set(s.site_id, SUMMARY_ZERO(s.site_id));
  if (sites.length === 0) return { sites: [], uv_approx: false };
  // uv is a per-day sum whenever multiple calendar days contribute
  let uvApprox = false;

  const createdAtMap = await resolveSiteCreatedAt(db, sites);

  const byTz = new Map<string, string[]>();
  for (const s of sites) {
    const tz = safeTimezone(s.timezone);
    (byTz.get(tz) ?? byTz.set(tz, []).get(tz)!).push(s.site_id);
  }

  for (const [tz, ids] of byTz) {
    const period = parsePeriod(periodToken, tz, now);
    const split = hybridSplit(period);
    if (split.hasPast && period.start !== period.end) uvApprox = true;

    const pastFallbackSpans = split.hasPast ? recentPastSpans(period, split.pastStart, split.pastEnd) : [];

    for (let i = 0; i < ids.length; i += SUMMARY_CHUNK) {
      const chunk = ids.slice(i, i + SUMMARY_CHUNK);
      const marks = chunk.map(() => '?').join(',');
      const rolledUpDays = new Map<string, Set<string>>();

      if (split.hasPast) {
        type RollupSumRow = {
          site_id: string; day: string;
          pv: number; uv: number; uv_clean?: number; rollup_version?: number; sessions: number;
          clean_count: number; suspect_count: number; bot_count: number; crawler_count: number;
        };
        let rows: { results: RollupSumRow[] };
        try {
          rows = await db.prepare(`
            SELECT site_id, day,
              COALESCE(pv, 0) AS pv,
              COALESCE(uv, 0) AS uv,
              COALESCE(uv_clean, 0) AS uv_clean,
              COALESCE(rollup_version, 0) AS rollup_version,
              COALESCE(sessions, 0) AS sessions,
              COALESCE(clean_count, 0) AS clean_count,
              COALESCE(suspect_count, 0) AS suspect_count,
              COALESCE(bot_count, 0) AS bot_count,
              COALESCE(crawler_count, 0) AS crawler_count
            FROM rollup_site_daily
            WHERE site_id IN (${marks}) AND day BETWEEN ? AND ?
          `).bind(...chunk, split.pastStart, split.pastEnd).all<RollupSumRow>();
        } catch {
          rows = await db.prepare(`
            SELECT site_id, day,
              COALESCE(pv, 0) AS pv,
              COALESCE(uv, 0) AS uv,
              COALESCE(sessions, 0) AS sessions,
              COALESCE(clean_count, 0) AS clean_count,
              COALESCE(suspect_count, 0) AS suspect_count,
              COALESCE(bot_count, 0) AS bot_count,
              COALESCE(crawler_count, 0) AS crawler_count
            FROM rollup_site_daily
            WHERE site_id IN (${marks}) AND day BETWEEN ? AND ?
          `).bind(...chunk, split.pastStart, split.pastEnd).all<RollupSumRow>();
        }
        for (const r of rows.results) {
          let set = rolledUpDays.get(r.site_id);
          if (!set) { set = new Set(); rolledUpDays.set(r.site_id, set); }
          set.add(r.day);
          const uvClean = (r.rollup_version ?? 0) >= 2
            ? (r.uv_clean ?? 0)
            : (r.pv > 0 ? Math.round(r.uv * (r.clean_count / r.pv)) : 0);
          addSummary(out, {
            site_id: r.site_id, pv: r.pv, uv: r.uv, uv_clean: uvClean, sessions: r.sessions,
            clean_count: r.clean_count, suspect_count: r.suspect_count,
            bot_count: r.bot_count, crawler_count: r.crawler_count,
          });
        }
      }

      if (period.subDay) {
        const rawTables = await eventTables(db, period.startTs, period.endTs);
        if (rawTables.length > 0) {
          const subChunk = Math.max(1, Math.min(chunk.length, Math.floor(90 / Math.max(1, rawTables.length)) - 2));
          for (let j = 0; j < chunk.length; j += subChunk) {
            const sub = chunk.slice(j, j + subChunk);
            const subMarks = sub.map(() => '?').join(',');
            const unionParts = rawTables.map(
              (t) => `SELECT site_id, visitor_id, session_id, verdict FROM ${t} WHERE site_id IN (${subMarks}) AND event = 'pageview' AND ts >= ? AND ts < ?`,
            );
            const unionBinds = rawTables.flatMap(() => [...sub, period.startTs, period.endTs]);
            const rows = await db.prepare(`
              SELECT site_id,
                COUNT(*) AS pv,
                COUNT(DISTINCT visitor_id) AS uv,
                COUNT(DISTINCT CASE WHEN verdict = 'clean' THEN visitor_id END) AS uv_clean,
                COUNT(DISTINCT session_id) AS sessions,
                COALESCE(SUM(verdict = 'clean'), 0) AS clean_count,
                COALESCE(SUM(verdict = 'suspect'), 0) AS suspect_count,
                COALESCE(SUM(verdict = 'bot'), 0) AS bot_count,
                COALESCE(SUM(verdict = 'crawler'), 0) AS crawler_count
              FROM (${unionAllBalanced(unionParts)})
              GROUP BY site_id
            `).bind(...unionBinds).all<SiteSummary>();
            for (const r of rows.results) addSummary(out, r);
          }
        }
      } else {
        // Only scan raw events for today + any specific past day genuinely
        // missing from rollup_site_daily AFTER each site's created_at, grouped
        // by identical missing-site sets (never Cartesian-merged across days!).
        const pastGroups = groupMissingSpansBySiteSet(pastFallbackSpans, (sp) =>
          chunk.filter((sid) => {
            if (rolledUpDays.get(sid)?.has(sp.day)) return false;
            const created = createdAtMap.get(sid);
            if (created != null && sp.endTs <= created) return false;
            return true;
          }),
        );

        const runLiveBatch = async (targetIds: string[], spans: LocalDaySpan[]) => {
          if (targetIds.length === 0 || spans.length === 0) return;
          const loTs = spans[0].startTs;
          const hiTs = spans[spans.length - 1].endTs;
          const tables = await eventTables(db, loTs, hiTs);
          if (tables.length === 0) return;
          const subChunk = Math.max(1, Math.min(targetIds.length, Math.floor(90 / Math.max(1, tables.length)) - 2));
          const dayCase = buildLocalDayCaseSql(spans);
          for (let j = 0; j < targetIds.length; j += subChunk) {
            const sub = targetIds.slice(j, j + subChunk);
            const subMarks = sub.map(() => '?').join(',');
            const unionParts = tables.map(
              (t) => `SELECT site_id, ts, visitor_id, session_id, verdict FROM ${t} WHERE site_id IN (${subMarks}) AND event = 'pageview' AND ts >= ? AND ts < ?`,
            );
            const unionBinds = tables.flatMap(() => [...sub, loTs, hiTs]);
            const rows = await db.prepare(`
              SELECT site_id,
                ${dayCase} AS local_day,
                COUNT(*) AS pv,
                COUNT(DISTINCT visitor_id) AS uv,
                COUNT(DISTINCT CASE WHEN verdict = 'clean' THEN visitor_id END) AS uv_clean,
                COUNT(DISTINCT session_id) AS sessions,
                COALESCE(SUM(verdict = 'clean'), 0) AS clean_count,
                COALESCE(SUM(verdict = 'suspect'), 0) AS suspect_count,
                COALESCE(SUM(verdict = 'bot'), 0) AS bot_count,
                COALESCE(SUM(verdict = 'crawler'), 0) AS crawler_count
              FROM (${unionAllBalanced(unionParts)})
              GROUP BY site_id, local_day
            `).bind(...unionBinds).all<SiteSummary & { local_day: string | null }>();
            for (const r of rows.results) {
              if (!r.local_day) continue;
              const isToday = !!split.today && r.local_day === split.today.day;
              const isPastInRange = split.hasPast && r.local_day >= split.pastStart && r.local_day <= split.pastEnd;
              if (!isToday && !isPastInRange) continue;
              if (isPastInRange && rolledUpDays.get(r.site_id)?.has(r.local_day)) continue;
              addSummary(out, r);
            }
          }
        };

        if (split.today) await runLiveBatch(chunk, [split.today]);
        for (const grp of pastGroups) {
          await runLiveBatch(grp.siteIds, grp.spans);
        }
      }
    }
  }
  return { sites: [...out.values()], uv_approx: uvApprox };
}

function addSummary(out: Map<string, SiteSummary>, r: SiteSummary): void {
  const cur = out.get(r.site_id);
  if (!cur) return;
  cur.pv += r.pv; cur.uv += r.uv; cur.uv_clean += r.uv_clean; cur.sessions += r.sessions;
  cur.clean_count += r.clean_count; cur.suspect_count += r.suspect_count;
  cur.bot_count += r.bot_count; cur.crawler_count += r.crawler_count;
}

// ---------------------------------------------------------------------------
// GET /sites/:id/overview  — real-time totals over the whole span
// ---------------------------------------------------------------------------

async function revenueSiteSummary(db: D1Database, siteId: string, startTs: number, endTs: number): Promise<{ revenue: number; orders: number; paying_visitors: number }> {
  try {
    const r = await db.prepare(`
      SELECT COALESCE(SUM(amount_usd), 0) AS revenue,
             COUNT(*) AS orders,
             COUNT(DISTINCT COALESCE(visitor_id, user_id, order_id)) AS paying_visitors
      FROM revenue_events
      WHERE site_id = ? AND ts >= ? AND ts < ?
    `).bind(siteId, startTs, endTs).first<{ revenue: number; orders: number; paying_visitors: number }>();
    return {
      revenue: Math.round((r?.revenue ?? 0) * 100) / 100,
      orders: r?.orders ?? 0,
      paying_visitors: r?.paying_visitors ?? 0,
    };
  } catch {
    return { revenue: 0, orders: 0, paying_visitors: 0 };
  }
}

function pctDelta(cur: number | null, prev: number | null): number | null {
  if (cur == null || prev == null || prev === 0) return null;
  return Math.round(((cur - prev) / Math.abs(prev)) * 1000) / 10; // percent e.g. +18.4
}

/**
 * Exact today conversions + event revenue using settled completed hours from
 * `rollup_site_hourly` (`hour < settledHours`) plus live `eventsGoalsAgg` ONLY
 * for the unsettled tail `[settledUntilTs, today.endTs)` (typically <= 1 hour).
 *
 * Cuts `eventsGoalsAgg(today)` on high-volume interactive sites (e.g. Hy9hdxr5)
 * from ~570k rows / 1.17s down to ~25k rows / ~45ms with ZERO overlap and ZERO
 * DST drift (only activates on exact 24h non-DST days with rollup_version >= 3).
 */
async function todayGoalsHybrid(
  db: D1Database,
  siteId: string,
  today: { day: string; startTs: number; endTs: number },
): Promise<{ conversions: number; revenue: number }> {
  if (today.endTs - today.startTs === 86_400_000) {
    try {
      const meta = await db.prepare(`
        SELECT COALESCE(rollup_version, 0) AS rollup_version,
               COALESCE(hourly_settled_until_ts, 0) AS settled_until
        FROM rollup_site_daily WHERE site_id = ? AND day = ?
      `).bind(siteId, today.day).first<{ rollup_version: number; settled_until: number }>();
      const settledUntil = meta?.settled_until ?? 0;
      if (
        meta && meta.rollup_version >= 3
        && settledUntil > today.startTs && settledUntil < today.endTs
        && (settledUntil - today.startTs) % 3_600_000 === 0
      ) {
        const settledHours = Math.floor((settledUntil - today.startTs) / 3_600_000);
        if (settledHours >= 1 && settledHours <= 23) {
          const [settled, tail] = await Promise.all([
            db.prepare(`
              SELECT COALESCE(SUM(conversions), 0) AS conversions,
                     COALESCE(SUM(COALESCE(revenue_usd, 0)), 0) AS revenue
              FROM rollup_site_hourly
              WHERE site_id = ? AND day = ? AND hour >= 0 AND hour < ?
            `).bind(siteId, today.day, settledHours).first<{ conversions: number; revenue: number }>(),
            eventsGoalsAgg(db, siteId, settledUntil, today.endTs),
          ]);
          return {
            conversions: (settled?.conversions ?? 0) + tail.conversions,
            revenue: (settled?.revenue ?? 0) + tail.revenue,
          };
        }
      }
    } catch {
      /* pre-0033 schema fallback */
    }
  }
  return eventsGoalsAgg(db, siteId, today.startTs, today.endTs);
}

async function overviewGoalsHybrid(
  db: D1Database,
  siteId: string,
  period: Period,
  filters: Filter[],
): Promise<{ conversions: number; revenue: number; rollupFallbackPv: PageviewAgg | null }> {
  if (filters.length || period.subDay) {
    const g = await eventsGoalsAgg(db, siteId, period.startTs, period.endTs, filters);
    return { ...g, rollupFallbackPv: null };
  }
  const split = hybridSplit(period);
  if (!split.hasPast) {
    const g = split.today
      ? await todayGoalsHybrid(db, siteId, split.today)
      : await eventsGoalsAgg(db, siteId, period.startTs, period.endTs);
    return { ...g, rollupFallbackPv: null };
  }
  let conversions = 0;
  let revenue = 0;
  const rolledDays = new Set<string>();
  const fbPv = zeroPvAgg();
  type RollRow = {
    day: string; pv: number; uv: number; sessions: number;
    uv_clean?: number; uv_suspect?: number; uv_bot?: number; uv_crawler?: number; rollup_version?: number;
    clean_count: number; suspect_count: number; bot_count: number; crawler_count: number;
    conversions: number; revenue_usd: number;
  };
  let rows: { results: RollRow[] };
  try {
    rows = await db.prepare(`
      SELECT day, pv, uv, sessions, uv_clean, uv_suspect, uv_bot, uv_crawler, rollup_version,
             clean_count, suspect_count, bot_count, crawler_count, conversions, revenue_usd
      FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?
    `).bind(siteId, split.pastStart, split.pastEnd).all<RollRow>();
  } catch {
    rows = await db.prepare(`
      SELECT day, pv, uv, sessions,
             clean_count, suspect_count, bot_count, crawler_count, conversions, revenue_usd
      FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?
    `).bind(siteId, split.pastStart, split.pastEnd).all<RollRow>();
  }
  for (const r of rows.results) {
    rolledDays.add(r.day);
    conversions += r.conversions || 0;
    revenue += r.revenue_usd || 0;
    fbPv.pv += r.pv || 0;
    fbPv.uv += r.uv || 0;
    fbPv.sessions += r.sessions || 0;
    fbPv.clean_count += r.clean_count || 0;
    fbPv.suspect_count += r.suspect_count || 0;
    fbPv.bot_count += r.bot_count || 0;
    fbPv.crawler_count += r.crawler_count || 0;
    if ((r.rollup_version ?? 0) >= 2) {
      fbPv.uv_clean += r.uv_clean || 0;
      fbPv.uv_suspect += r.uv_suspect || 0;
      fbPv.uv_bot += r.uv_bot || 0;
      fbPv.uv_crawler += r.uv_crawler || 0;
    } else if (r.pv > 0) {
      fbPv.uv_clean += Math.round(r.uv * (r.clean_count / r.pv));
    }
  }

  const missingSpans = recentPastSpans(period, split.pastStart, split.pastEnd)
    .filter((sp) => !rolledDays.has(sp.day));
  const missingRuns = await resolveContiguousLiveRuns(db, siteId, missingSpans);
  for (const run of missingRuns) {
    const tables = await eventTables(db, run.startTs, run.endTs);
    if (tables.length === 0) continue;
    const extra = `verdict NOT IN ('bot','crawler') AND (event NOT IN (${RESERVED_EVENTS_SQL}) OR revenue_usd IS NOT NULL)`;
    const u = unionOver(tables, 'ts, event, revenue_usd', siteId, run.startTs, run.endTs, extra);
    const dayCase = buildLocalDayCaseSql(run.spans);
    const fbRows = await db.prepare(`
      SELECT ${dayCase} AS local_day,
        COALESCE(SUM(CASE WHEN event NOT IN (${RESERVED_EVENTS_SQL}) THEN 1 ELSE 0 END), 0) AS conversions,
        COALESCE(SUM(COALESCE(revenue_usd, 0)), 0) AS revenue
      FROM (${u.sql}) GROUP BY local_day
    `).bind(...u.binds).all<{ local_day: string | null; conversions: number; revenue: number }>();
    for (const r of fbRows.results) {
      if (!r.local_day || rolledDays.has(r.local_day)) continue;
      conversions += r.conversions || 0;
      revenue += r.revenue || 0;
    }
  }
  if (split.today) {
    const todayGoals = await todayGoalsHybrid(db, siteId, split.today);
    conversions += todayGoals.conversions;
    revenue += todayGoals.revenue;
  }
  return { conversions, revenue, rollupFallbackPv: fbPv.pv > 0 ? fbPv : null };
}

async function overviewBase(db: D1Database, siteId: string, period: Period, filters: Filter[] = [], includeMeta = true) {
  // Stage 4 queries into 2 gentle pairs (max 2 concurrent D1 queries) so heavy
  // 30d windows and compare=true / briefing calls never saturate single-threaded D1.
  const [pvAgg, goalsRes] = await Promise.all([
    eventsPageviewAgg(db, siteId, period.startTs, period.endTs, filters),
    overviewGoalsHybrid(db, siteId, period, filters),
  ]);
  const [s, revLedger] = await Promise.all([
    sessionAggHybrid(db, siteId, period, filters),
    filters.length ? Promise.resolve({ revenue: 0, orders: 0, paying_visitors: 0 }) : revenueSiteSummary(db, siteId, period.startTs, period.endTs),
  ]);
  // If raw partitions were retention-purged (or rollup-only fixture), fall back to rollup totals
  const pv = pvAgg.pv > 0 || !goalsRes.rollupFallbackPv ? pvAgg : goalsRes.rollupFallbackPv;
  const ev = { ...pv, conversions: goalsRes.conversions, revenue: goalsRes.revenue };
  // Merge revenue_events ledger (SDK + server webhooks) with raw event fallback without double-counting
  const revenue = Math.round(Math.max(revLedger.revenue, ev.revenue) * 100) / 100;
  const payingVisitors = revLedger.paying_visitors || (ev.revenue > 0 ? Math.min(ev.conversions || 1, ev.uv_clean || ev.uv || 1) : 0);
  const orders = revLedger.orders || (ev.revenue > 0 ? Math.max(1, ev.conversions) : 0);
  const humanUv = (ev.uv_clean != null ? ev.uv_clean : ev.uv) || 0;
  const rpv = roundRate(revenue, humanUv, 2);
  const revenueConversionRate = roundRate(payingVisitors, humanUv, 4);

  let hasWebhookSecret = false;
  if (includeMeta) {
    try {
      const wh = await db.prepare('SELECT webhook_secret IS NOT NULL AS has_wh FROM sites WHERE site_id = ?').bind(siteId).first<{ has_wh: number }>();
      hasWebhookSecret = !!wh?.has_wh;
    } catch { /* pre-0023 */ }
  }

  return {
    period: { start: period.start, end: period.end },
    pv: ev.pv, uv: ev.uv, sessions: ev.sessions,
    uv_clean: ev.uv_clean, uv_suspect: ev.uv_suspect,
    uv_bot: ev.uv_bot, uv_crawler: ev.uv_crawler,
    bounce_rate: s.bounce_rate, bounce_rate_single: s.bounce_rate_single,
    avg_duration_ms: s.avg_duration_ms, visit_duration_ms: s.visit_duration_ms,
    clean_count: ev.clean_count, suspect_count: ev.suspect_count,
    bot_count: ev.bot_count, crawler_count: ev.crawler_count,
    conversions: ev.conversions,
    revenue,
    orders,
    paying_visitors: payingVisitors,
    rpv,
    revenue_conversion_rate: revenueConversionRate,
    has_webhook_secret: hasWebhookSecret,
  };
}

export async function overview(db: D1Database, siteId: string, period: Period, filters: Filter[] = [], compare = false) {
  const base = await overviewBase(db, siteId, period, filters, true);
  if (!compare) return base;

  const humanUv = (base.uv_clean != null ? base.uv_clean : base.uv) || 0;
  const humanShare = base.pv ? (base.clean_count + base.suspect_count) / base.pv : null;
  const prevP = previousPeriod(period);
  const prev = await overviewBase(db, siteId, prevP, filters, false);
  const prevHumanUv = (prev.uv_clean != null ? prev.uv_clean : prev.uv) || 0;
  const prevHumanShare = prev.pv ? (prev.clean_count + prev.suspect_count) / prev.pv : null;

  return {
    ...base,
    previous: {
      period: prev.period,
      pv: prev.pv, uv: prev.uv, uv_clean: prev.uv_clean, sessions: prev.sessions,
      bounce_rate: prev.bounce_rate, bounce_rate_single: prev.bounce_rate_single,
      avg_duration_ms: prev.avg_duration_ms, visit_duration_ms: prev.visit_duration_ms,
      human_share: prevHumanShare,
      conversions: prev.conversions, revenue: prev.revenue, rpv: prev.rpv,
    },
    deltas: {
      uv: pctDelta(humanUv, prevHumanUv),
      sessions: pctDelta(base.sessions, prev.sessions),
      pv: pctDelta(base.pv, prev.pv),
      bounce_rate: pctDelta(base.bounce_rate, prev.bounce_rate),
      avg_duration_ms: pctDelta(base.avg_duration_ms, prev.avg_duration_ms),
      visit_duration_ms: pctDelta(base.visit_duration_ms, prev.visit_duration_ms),
      human_share: pctDelta(humanShare, prevHumanShare),
      revenue: pctDelta(base.revenue, prev.revenue),
      rpv: pctDelta(base.rpv, prev.rpv),
    },
  };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/realtime — visitors active in the last N minutes (live)
// ---------------------------------------------------------------------------

/** Distinct human visitors + pageviews in the last `windowMin` minutes, with a
 *  per-minute pageview sparkline plus a 5-minute active count (`online_5m`). */
export async function realtime(db: D1Database, siteId: string, now: number, windowMin = 30) {
  const startTs = now - windowMin * 60_000;
  const start5m = now - 5 * 60_000;
  const empty = { window_minutes: windowMin, online: 0, online_5m: 0, pageviews: 0, minutes: new Array(windowMin).fill(0) };
  const tables = await eventTables(db, startTs, now + 1);
  if (tables.length === 0) return empty;
  // The clean-only predicate is pushed into the partition scan (every figure on
  // this endpoint is clean-bucket), so bot rows are dropped by the index walk
  // rather than carried into the aggregate.
  const u = unionOver(tables, 'event, visitor_id, ts', siteId, startTs, now + 1, "verdict NOT IN ('bot','crawler')");

  const rows = await db.prepare(`
    WITH ev AS MATERIALIZED (${u.sql})
    SELECT -1 AS m,
           COUNT(DISTINCT visitor_id) AS n,
           COALESCE(SUM(event = 'pageview'), 0) AS pv
      FROM ev
    UNION ALL
    SELECT -2 AS m,
           COUNT(DISTINCT CASE WHEN ts >= ? THEN visitor_id END) AS n,
           0 AS pv
      FROM ev
    UNION ALL
    SELECT CAST((ts - ?) / 60000 AS INTEGER) AS m, COUNT(*) AS n, 0 AS pv
      FROM ev WHERE event = 'pageview'
     GROUP BY m
  `).bind(...u.binds, start5m, startTs).all<{ m: number; n: number; pv: number }>();

  const minutes = new Array(windowMin).fill(0);
  let online = 0;
  let online5m = 0;
  let pageviews = 0;
  for (const r of rows.results) {
    if (r.m === -1) { online = r.n; pageviews = r.pv; }
    else if (r.m === -2) { online5m = r.n; }
    else if (r.m >= 0 && r.m < windowMin) minutes[r.m] = r.n;
  }
  return { window_minutes: windowMin, online, online_5m: online5m, pageviews, minutes };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/timeseries?metric=pv&interval=day  — rollup history + live today
// ---------------------------------------------------------------------------

const TS_METRICS = new Set([
  'pv', 'uv', 'uv_clean', 'sessions', 'bounce_rate', 'bounce_rate_single',
  'avg_duration_ms', 'visit_duration_ms', 'pv_per_visitor', 'human_share',
  'bot_count', 'suspect_count', 'crawler_count', 'clean_count',
]);
const TS_INTERVALS = new Set(['minute', 'hour', 'day', 'week', 'month']);
const RATE_METRICS = new Set(['bounce_rate', 'bounce_rate_single', 'avg_duration_ms', 'visit_duration_ms', 'pv_per_visitor']);

/** All calendar-day labels from start..end inclusive ('YYYY-MM-DD' strings). */
function enumerateDays(start: string, end: string): string[] {
  const out: string[] = [];
  let t = Date.parse(`${start}T00:00:00Z`);
  const endT = Date.parse(`${end}T00:00:00Z`);
  for (let i = 0; t <= endT && i < 800; i++, t += 86400e3) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

// A per-bucket accumulator carrying enough to derive ANY metric (counts sum;
// rate metrics keep weighted numerator/denominator so buckets can be merged).
interface Acc {
  pv: number; uv: number; uv_clean: number; sessions: number;
  bounce_num: number; bounce_den: number; bs_num: number; bs_den: number;
  dur_num: number; dur_den: number; vdur_num: number; vdur_den: number;
  clean: number; suspect: number; bot: number; crawler: number;
}
const emptyAcc = (): Acc => ({ pv: 0, uv: 0, uv_clean: 0, sessions: 0, bounce_num: 0, bounce_den: 0, bs_num: 0, bs_den: 0, dur_num: 0, dur_den: 0, vdur_num: 0, vdur_den: 0, clean: 0, suspect: 0, bot: 0, crawler: 0 });
function addAcc(dst: Acc, s: Acc): void {
  dst.pv += s.pv; dst.uv += s.uv; dst.uv_clean += s.uv_clean; dst.sessions += s.sessions;
  dst.bounce_num += s.bounce_num; dst.bounce_den += s.bounce_den;
  dst.bs_num += s.bs_num; dst.bs_den += s.bs_den;
  dst.dur_num += s.dur_num; dst.dur_den += s.dur_den;
  dst.vdur_num += s.vdur_num; dst.vdur_den += s.vdur_den;
  dst.clean += s.clean; dst.suspect += s.suspect; dst.bot += s.bot; dst.crawler += s.crawler;
}
function metricOf(a: Acc, metric: string): number | null {
  switch (metric) {
    case 'pv': return a.pv;
    case 'uv': return a.uv;
    case 'uv_clean': return a.uv_clean;
    case 'sessions': return a.sessions;
    case 'clean_count': return a.clean;
    case 'suspect_count': return a.suspect;
    case 'bot_count': return a.bot;
    case 'crawler_count': return a.crawler;
    case 'bounce_rate': return a.bounce_den ? Math.round((a.bounce_num / a.bounce_den) * 1e4) / 1e4 : null;
    case 'bounce_rate_single': return a.bs_den ? Math.round((a.bs_num / a.bs_den) * 1e4) / 1e4 : null;
    case 'avg_duration_ms': return a.dur_den ? Math.round(a.dur_num / a.dur_den) : null;
    case 'visit_duration_ms': return a.vdur_den ? Math.round(a.vdur_num / a.vdur_den) : null;
    case 'pv_per_visitor': return a.uv ? Math.round((a.pv / a.uv) * 100) / 100 : null;
    case 'human_share': return a.pv ? Math.round(((a.clean + a.suspect) / a.pv) * 1e4) / 1e4 : null;
    default: return 0;
  }
}

/** Raw session counts over a span (exact bounce/dwell numerators). */
async function sessionRaw(db: D1Database, siteId: string, startTs: number, endTs: number, filters: Filter[] = []):
  Promise<{ sessions: number; bounces: number; bounces_single: number; duration_sum: number; visit_duration_sum: number; visit_duration_n: number }> {
  const sf = seFilter(filters, undefined, { siteId, startTs, endTs });
  const r = await db.prepare(`
    SELECT COUNT(*) AS sessions,
           COALESCE(SUM(is_bounce), 0) AS bounces,
           COALESCE(SUM(CASE WHEN pageviews <= 1 THEN 1 ELSE 0 END), 0) AS bounces_single,
           COALESCE(SUM(${sessionEngagedDurationSql()}), 0) AS duration_sum,
           COALESCE(SUM(${sessionVisitDurationSql()}), 0) AS visit_duration_sum,
           COUNT(*) AS visit_duration_n
    FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?${sf.sql ? ` AND ${sf.sql}` : ''}
  `).bind(siteId, startTs, endTs, ...sf.binds).first<{ sessions: number; bounces: number; bounces_single: number; duration_sum: number; visit_duration_sum: number; visit_duration_n: number }>();
  return r ?? { sessions: 0, bounces: 0, bounces_single: 0, duration_sum: 0, visit_duration_sum: 0, visit_duration_n: 0 };
}

/**
 * Metric-over-time series. `interval` controls the bucket size and defaults to
 * 'day'. minute/hour buckets are computed live from raw events + sessions;
 * day/week/month are built from the daily rollup (past) + live today, then
 * regrouped. Every metric (incl. derived pv_per_visitor) is supported.
 */
export async function timeseries(db: D1Database, siteId: string, metric: string, period: Period, interval = 'day', filters: Filter[] = [], compare = false) {
  if (!TS_METRICS.has(metric)) throw new ApiError(400, `unknown metric: ${metric}`);
  if (!TS_INTERVALS.has(interval)) throw new ApiError(400, `unknown interval: ${interval}`);
  // a rolling intraday window (last 24h) can't use day/week/month rollup buckets
  // (that would pull whole calendar days) — force an intraday bucket size.
  if (period.subDay && interval !== 'minute' && interval !== 'hour') interval = 'hour';
  const points = interval === 'minute' || interval === 'hour'
    ? await subDaySeries(db, siteId, period, interval, metric, filters)
    : await calendarSeries(db, siteId, period, interval, metric, filters);
  if (!compare) return { metric, interval, points };
  const prevP = previousPeriod(period);
  const prevPoints = interval === 'minute' || interval === 'hour'
    ? await subDaySeries(db, siteId, prevP, interval, metric, filters)
    : await calendarSeries(db, siteId, prevP, interval, metric, filters);
  return {
    metric, interval, points,
    previous: { period: { start: prevP.start, end: prevP.end }, points: prevPoints },
  };
}

/** minute/hour buckets, live from raw events (+ sessions for rate metrics). */
async function subDaySeries(db: D1Database, siteId: string, period: Period, interval: string, metric: string, filters: Filter[] = []) {
  const step = interval === 'minute' ? 60_000 : 3_600_000;
  const n = Math.round((period.endTs - period.startTs) / step);
  if (n > 2000) throw new ApiError(400, 'range too large for this interval');
  const accs = Array.from({ length: n }, emptyAcc);
  const fctx = { siteId, startTs: period.startTs, endTs: period.endTs };
  const ef = evFilter(filters, undefined, fctx);
  const sf = seFilter(filters, undefined, fctx);

  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length) {
    const extra = `event = 'pageview'${ef.sql ? ` AND ${ef.sql}` : ''}`;
    const u = unionOver(tables, 'visitor_id, session_id, verdict, ts', siteId, period.startTs, period.endTs, extra, ef.binds);
    const rows = await db.prepare(`
      SELECT CAST((ts - ?) / ? AS INTEGER) AS b,
        COUNT(*) AS pv,
        COUNT(DISTINCT visitor_id) AS uv,
        COUNT(DISTINCT CASE WHEN verdict = 'clean' THEN visitor_id END) AS uv_clean,
        COUNT(DISTINCT session_id) AS sessions,
        COALESCE(SUM(verdict = 'clean'), 0) AS clean,
        COALESCE(SUM(verdict = 'suspect'), 0) AS suspect,
        COALESCE(SUM(verdict = 'bot'), 0) AS bot,
        COALESCE(SUM(verdict = 'crawler'), 0) AS crawler
      FROM (${u.sql}) GROUP BY b
    `).bind(period.startTs, step, ...u.binds).all<Acc & { b: number }>();
    for (const r of rows.results) {
      const a = accs[r.b];
      if (a) { a.pv = r.pv; a.uv = r.uv; a.uv_clean = r.uv_clean; a.sessions = r.sessions; a.clean = r.clean; a.suspect = r.suspect; a.bot = r.bot; a.crawler = r.crawler; }
    }
  }

  if (metric === 'bounce_rate' || metric === 'bounce_rate_single'
      || metric === 'avg_duration_ms' || metric === 'visit_duration_ms') {
    const rows = await db.prepare(`
      SELECT CAST((started_at - ?) / ? AS INTEGER) AS b,
        COUNT(*) AS sc, COALESCE(SUM(is_bounce), 0) AS bc,
        COALESCE(SUM(CASE WHEN pageviews <= 1 THEN 1 ELSE 0 END), 0) AS bsc,
        COALESCE(SUM(${sessionEngagedDurationSql()}), 0) AS ds,
        COALESCE(SUM(${sessionVisitDurationSql()}), 0) AS vds,
        COUNT(*) AS vdn
      FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ?${sf.sql ? ` AND ${sf.sql}` : ''} GROUP BY b
    `).bind(period.startTs, step, siteId, period.startTs, period.endTs, ...sf.binds).all<{ b: number; sc: number; bc: number; bsc: number; ds: number; vds: number; vdn: number }>();
    for (const r of rows.results) {
      const a = accs[r.b];
      if (a) {
        a.bounce_num = r.bc; a.bounce_den = r.sc; a.bs_num = r.bsc; a.bs_den = r.sc;
        a.dur_num = r.ds; a.dur_den = r.sc; a.vdur_num = r.vds; a.vdur_den = r.vdn;
      }
    }
  }

  const multiDay = period.endTs - period.startTs > 86400e3;
  return accs.map((a, i) => {
    const start = period.startTs + i * step;
    const dYmd = localYMD(start, period.tz);
    const day = dayStr(dYmd.y, dYmd.m0, dYmd.d);
    // 'future' = bucket hasn't begun; 'partial' = in progress (contains now);
    // 'complete' = fully elapsed. Lets the chart dash/omit non-final buckets.
    const status = start >= period.now ? 'future' : (start + step > period.now ? 'partial' : 'complete');
    // pv/invalid ride along on every point (already in the accumulator, no extra
    // query) so the chart can show WHEN bad traffic happened — a short burst vs
    // spread across the day — independently of the selected metric's unit.
    return {
      label: subDayLabel(start, period.tz, interval, multiDay), day, value: metricOf(a, metric), status,
      pv: a.pv, invalid: a.suspect + a.bot,
    };
  });
}

/** day/week/month buckets. Day = rollup history + live today (exact per day).
 *  week/month = computed EXACTLY from raw events per bucket, because distinct
 *  visitor counts don't decompose across days (summing daily uv overcounts) and
 *  daily rollup rates would be mis-weighted when merged. */
async function calendarSeries(db: D1Database, siteId: string, period: Period, interval: string, metric: string, filters: Filter[] = []) {
  const t = localYMD(period.now, period.tz);
  const today = dayStr(t.y, t.m0, t.d);

  // group the period's days into buckets, tracking each bucket's day span
  const order: Array<{ label: string; min: string; max: string }> = [];
  const byKey = new Map<string, { label: string; min: string; max: string }>();
  for (const day of enumerateDays(period.start, period.end)) {
    const [key, label] = bucketKey(day, interval);
    let bk = byKey.get(key);
    if (!bk) { bk = { label, min: day, max: day }; byKey.set(key, bk); order.push(bk); }
    bk.max = day; // enumerateDays is chronological
  }
  const statusOf = (b: { min: string; max: string }) => b.max < today ? 'complete' : (b.min > today ? 'future' : 'partial');

  // Unfiltered day interval uses the fast rollup path; any active filter forces
  // live per-day computation (rollups are pre-aggregated and can't be filtered).
  const needSess = metric === 'bounce_rate' || metric === 'bounce_rate_single'
    || metric === 'avg_duration_ms' || metric === 'visit_duration_ms';
  if (interval === 'day' && filters.length === 0) {
    const daily = await dailyAccs(db, siteId, period, needSess);
    return order.map((b) => {
      const a = daily.get(b.min) ?? emptyAcc();
      // pv/invalid must ride along here too — this fast path returns early, and
      // omitting them made the chart's invalid strip vanish on the day interval
      return { label: b.label, day: b.min, day_end: b.max, value: metricOf(a, metric), status: statusOf(b), pv: a.pv, invalid: a.suspect + a.bot };
    });
  }

  // week/month (or filtered day): exact from raw events (+ sessions for rate
  // metrics) per bucket, because distinct visitor counts don't decompose.
  const out: Array<{ label: string; day: string; day_end: string; value: number | null; status: string; pv: number; invalid: number }> = [];
  for (const b of order) {
    const [y1, m1, d1] = b.min.split('-').map(Number);
    const [y2, m2, d2] = b.max.split('-').map(Number);
    const startTs = localMidnightUtc(period.tz, y1, m1 - 1, d1);
    const nxt = addDays(y2, m2 - 1, d2, 1);
    const endTs = localMidnightUtc(period.tz, nxt.y, nxt.m0, nxt.d);
    const ev = await eventsPageviewAgg(db, siteId, startTs, endTs, filters);
    const a = emptyAcc();
    a.pv = ev.pv; a.uv = ev.uv; a.uv_clean = ev.uv_clean; a.sessions = ev.sessions;
    a.clean = ev.clean_count; a.suspect = ev.suspect_count; a.bot = ev.bot_count; a.crawler = ev.crawler_count;
    if (needSess) {
      const sr = await sessionRaw(db, siteId, startTs, endTs, filters);
      a.bounce_num = sr.bounces; a.bounce_den = sr.sessions;
      a.bs_num = sr.bounces_single; a.bs_den = sr.sessions;
      a.dur_num = sr.duration_sum; a.dur_den = sr.sessions;
      a.vdur_num = sr.visit_duration_sum; a.vdur_den = sr.visit_duration_n;
    }
    out.push({
      label: b.label, day: b.min, day_end: b.max, value: metricOf(a, metric), status: statusOf(b),
      pv: a.pv, invalid: a.suspect + a.bot,
    });
  }
  return out;
}

/** Per-day accumulators over the period: rollup for past days, live today. */
async function dailyAccs(db: D1Database, siteId: string, period: Period, needSess = true): Promise<Map<string, Acc>> {
  const split = hybridSplit(period);
  const map = new Map<string, Acc>();
  if (split.hasPast) {
    type DailyRollRow = {
      day: string; pv: number; uv: number; uv_clean?: number; rollup_version?: number; sessions: number;
      bounce_rate: number | null; bounce_rate_single: number | null;
      avg_duration_ms: number | null; visit_duration_ms: number | null;
      clean_count: number; suspect_count: number; bot_count: number; crawler_count: number;
    };
    let rows: { results: DailyRollRow[] };
    try {
      rows = await db.prepare(`
        SELECT day, pv, uv, uv_clean, rollup_version, sessions, bounce_rate, bounce_rate_single, avg_duration_ms, visit_duration_ms, clean_count, suspect_count, bot_count, crawler_count
        FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?
      `).bind(siteId, split.pastStart, split.pastEnd).all<DailyRollRow>();
    } catch {
      rows = await db.prepare(`
        SELECT day, pv, uv, sessions, bounce_rate, bounce_rate_single, avg_duration_ms, visit_duration_ms, clean_count, suspect_count, bot_count, crawler_count
        FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?
      `).bind(siteId, split.pastStart, split.pastEnd).all<DailyRollRow>();
    }
    for (const r of rows.results) {
      const a = emptyAcc();
      a.pv = r.pv; a.uv = r.uv; a.sessions = r.sessions;
      a.uv_clean = (r.rollup_version ?? 0) >= 2
        ? (r.uv_clean ?? 0)
        : (r.pv > 0 ? Math.round(r.uv * (r.clean_count / r.pv)) : 0);
      a.clean = r.clean_count; a.suspect = r.suspect_count; a.bot = r.bot_count; a.crawler = r.crawler_count;
      if (r.bounce_rate != null) { a.bounce_num = r.bounce_rate * r.sessions; a.bounce_den = r.sessions; }
      if (r.bounce_rate_single != null) { a.bs_num = r.bounce_rate_single * r.sessions; a.bs_den = r.sessions; }
      if (r.avg_duration_ms != null) { a.dur_num = r.avg_duration_ms * r.sessions; a.dur_den = r.sessions; }
      if (r.visit_duration_ms != null) { a.vdur_num = r.visit_duration_ms * r.sessions; a.vdur_den = r.sessions; }
      map.set(r.day, a);
    }

    // Live raw fallback for any recent past local day missing from rollup_site_daily
    const missingSpans = recentPastSpans(period, split.pastStart, split.pastEnd)
      .filter((sp) => !map.has(sp.day));
    const missingRuns = await resolveContiguousLiveRuns(db, siteId, missingSpans);
    for (const run of missingRuns) {
      const tables = await eventTables(db, run.startTs, run.endTs);
      if (tables.length === 0) continue;
      const u = unionOver(tables, 'ts, visitor_id, session_id, verdict', siteId, run.startTs, run.endTs, "event = 'pageview'");
      const dayCase = buildLocalDayCaseSql(run.spans);
      const fbEv = await db.prepare(`
        SELECT
          ${dayCase} AS local_day,
          COUNT(*) AS pv,
          COUNT(DISTINCT visitor_id) AS uv,
          COUNT(DISTINCT CASE WHEN verdict = 'clean' THEN visitor_id END) AS uv_clean,
          COUNT(DISTINCT session_id) AS sessions,
          COALESCE(SUM(verdict = 'clean'), 0) AS clean_count,
          COALESCE(SUM(verdict = 'suspect'), 0) AS suspect_count,
          COALESCE(SUM(verdict = 'bot'), 0) AS bot_count,
          COALESCE(SUM(verdict = 'crawler'), 0) AS crawler_count
        FROM (${u.sql})
        GROUP BY local_day
      `).bind(...u.binds).all<{
        local_day: string | null; pv: number; uv: number; uv_clean: number; sessions: number;
        clean_count: number; suspect_count: number; bot_count: number; crawler_count: number;
      }>();
      const foundDays = fbEv.results.filter((r) => r.local_day && !map.has(r.local_day));
      if (foundDays.length > 0) {
        const sessByDay = new Map<string, { sessions: number; bounces: number; bounces_single: number; duration_sum: number; visit_duration_sum: number; visit_duration_n: number }>();
        if (needSess) {
          const foundSpans = run.spans.filter((sp) => foundDays.some((r) => r.local_day === sp.day));
          for (const sRun of coalesceContiguousSpans(foundSpans)) {
            const sessDayCase = buildLocalDayCaseSql(sRun.spans, 'started_at');
            const fbSess = await db.prepare(`
              SELECT
                ${sessDayCase} AS local_day,
                COUNT(*) AS sessions,
                COALESCE(SUM(is_bounce = 1), 0) AS bounces,
                COALESCE(SUM(pageviews <= 1), 0) AS bounces_single,
                COALESCE(SUM(${sessionEngagedDurationSql()}), 0) AS duration_sum,
                COALESCE(SUM(${sessionVisitDurationSql()}), 0) AS visit_duration_sum,
                COUNT(*) AS visit_duration_n
              FROM sessions
              WHERE site_id = ? AND started_at >= ? AND started_at < ?
              GROUP BY local_day
            `).bind(siteId, sRun.startTs, sRun.endTs).all<{
              local_day: string | null; sessions: number; bounces: number; bounces_single: number;
              duration_sum: number; visit_duration_sum: number; visit_duration_n: number;
            }>();
            for (const s of fbSess.results) {
              if (s.local_day) sessByDay.set(s.local_day, s);
            }
          }
        }
        for (const r of foundDays) {
          const a = emptyAcc();
          a.pv = r.pv; a.uv = r.uv; a.uv_clean = r.uv_clean; a.sessions = r.sessions;
          a.clean = r.clean_count; a.suspect = r.suspect_count; a.bot = r.bot_count; a.crawler = r.crawler_count;
          const sr = sessByDay.get(r.local_day!);
          if (sr) {
            a.bounce_num = sr.bounces; a.bounce_den = sr.sessions;
            a.bs_num = sr.bounces_single; a.bs_den = sr.sessions;
            a.dur_num = sr.duration_sum; a.dur_den = sr.sessions;
            a.vdur_num = sr.visit_duration_sum; a.vdur_den = sr.visit_duration_n;
          }
          map.set(r.local_day!, a);
        }
      }
    }
  }
  if (split.today) {
    const ev = await eventsPageviewAgg(db, siteId, split.today.startTs, split.today.endTs);
    const a = emptyAcc();
    a.pv = ev.pv; a.uv = ev.uv; a.uv_clean = ev.uv_clean; a.sessions = ev.sessions;
    a.clean = ev.clean_count; a.suspect = ev.suspect_count; a.bot = ev.bot_count; a.crawler = ev.crawler_count;
    if (needSess) {
      const sr = await sessionRaw(db, siteId, split.today.startTs, split.today.endTs);
      a.bounce_num = sr.bounces; a.bounce_den = sr.sessions; a.bs_num = sr.bounces_single; a.bs_den = sr.sessions;
      a.dur_num = sr.duration_sum; a.dur_den = sr.sessions;
      a.vdur_num = sr.visit_duration_sum; a.vdur_den = sr.visit_duration_n;
    }
    map.set(split.today.day, a);
  }
  return map;
}

/** Bucket key + label for a day string under a day/week/month interval. */
function bucketKey(day: string, interval: string): [string, string] {
  if (interval === 'month') return [day.slice(0, 7), day.slice(0, 7)];
  if (interval === 'week') {
    const [y, m, d] = day.split('-').map(Number);
    const mon = addDays(y, m - 1, d, -weekdayMon0(y, m - 1, d));
    const key = dayStr(mon.y, mon.m0, mon.d);
    return [key, key.slice(5)];
  }
  return [day, day.slice(5)]; // day → MM-DD
}

/** Local-time label for a minute/hour bucket start instant. */
function subDayLabel(instant: number, tz: string, interval: string, withDate: boolean): string {
  const p: Record<string, string> = {};
  for (const part of new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  } as Intl.DateTimeFormatOptions).formatToParts(new Date(instant))) p[part.type] = part.value;
  const hm = interval === 'minute' ? `${p.hour}:${p.minute}` : `${p.hour}:00`;
  return withDate ? `${p.month}-${p.day} ${hm}` : hm;
}

// ---------------------------------------------------------------------------
// GET /sites/:id/breakdown?dim=page|source|utm_campaign|country|device  (live)
// ---------------------------------------------------------------------------

// Longest entry-page IN list the bounce lookup will build. D1 allows 100 bound
// parameters per statement; this leaves ample room for the site/window binds
// and every filter the dashboard can stack.
const BOUNCE_IN_MAX = 60;

async function revenueMapByCol(
  db: D1Database, siteId: string, period: Period, col: 'source' | 'channel' | 'campaign' | 'landing_page',
): Promise<Map<string, { revenue: number; paying_visitors: number }>> {
  const out = new Map<string, { revenue: number; paying_visitors: number }>();
  try {
    const expr = col === 'source' ? "COALESCE(NULLIF(source, ''), '(direct)')"
      : col === 'channel' ? "COALESCE(NULLIF(channel, ''), '(unknown)')"
      : col === 'landing_page' ? "COALESCE(NULLIF(landing_page, ''), '/')"
      : "COALESCE(campaign, '')";
    const rows = await db.prepare(`
      SELECT ${expr} AS k,
             ROUND(COALESCE(SUM(amount_usd), 0), 2) AS revenue,
             COUNT(DISTINCT COALESCE(visitor_id, user_id, order_id)) AS paying_visitors
      FROM revenue_events
      WHERE site_id = ? AND ts >= ? AND ts < ?
      GROUP BY k
    `).bind(siteId, period.startTs, period.endTs).all<{ k: string; revenue: number; paying_visitors: number }>();
    for (const r of rows.results) out.set(r.k, { revenue: r.revenue ?? 0, paying_visitors: r.paying_visitors ?? 0 });
  } catch { /* revenue_events table optional pre-0023 */ }
  return out;
}

export async function breakdown(db: D1Database, siteId: string, dim: string, period: Period, limit: number, key: string | null = null, filters: Filter[] = []) {
  limit = Math.min(Math.max(Number.isFinite(limit) ? limit : 20, 1), 1000); // NaN → default; cap high so full-data exports aren't truncated
  // active filters narrow every row; the grouped dim itself is excluded so the
  // list still shows all of its values within the other filters.
  const fctx = { siteId, startTs: period.startTs, endTs: period.endTs };
  const ef = evFilter(filters, dim, fctx);
  const sf = seFilter(filters, dim, fctx);

  // referrer drill-down: the specific referring URLs behind ONE source (the
  // `key`), from the live sessions table. '(direct)' means no referrer.
  if (dim === 'referrer') {
    const direct = key === '(direct)' || key == null || key === '';
    const rows = await db.prepare(`
      SELECT COALESCE(NULLIF(referrer, ''), '(none)') AS key,
        COALESCE(SUM(pageviews), 0) AS pv,
        COUNT(DISTINCT visitor_id) AS uv,
        COUNT(*) AS sessions,
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN pageviews ELSE 0 END), 0) AS pv_clean
      FROM sessions
      WHERE site_id = ? AND started_at >= ? AND started_at < ?
        AND ${direct ? 'source IS NULL' : 'source = ?'}
      GROUP BY 1 ORDER BY sessions DESC LIMIT ?
    `).bind(...(direct ? [siteId, period.startTs, period.endTs, limit] : [siteId, period.startTs, period.endTs, key, limit])).all();
    return { dim, key, rows: rows.results };
  }

  // page: hybrid rollup_page_daily (rolled-up past days) + live events/sessions
  // (today + missing past days) when unfiltered; live events with explicit
  // event IN ('pageview','page_leave','page_pulse') filter otherwise so high-
  // volume custom events never pollute the scan.
  if (dim === 'page') {
    type PageRow = {
      hostname: string; path: string;
      pv: number; uv: number; sessions: number; pv_clean: number; uv_clean: number;
      total_duration_ms: number; bounces: number;
    };
    const split = hybridSplit(period);
    if (filters.length === 0 && !period.subDay && split.hasPast) {
      const rolledRes = await db.prepare(
        'SELECT day FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?',
      ).bind(siteId, split.pastStart, split.pastEnd).all<{ day: string }>();
      const rolledDays = new Set(rolledRes.results.map((r) => r.day));
      const acc = new Map<string, PageRow>();
      const addPage = (r: PageRow) => {
        const k = `${r.hostname}\0${r.path}`;
        const cur = acc.get(k);
        if (!cur) {
          acc.set(k, {
            hostname: r.hostname, path: r.path,
            pv: r.pv, uv: r.uv, sessions: r.sessions,
            pv_clean: r.pv_clean, uv_clean: r.uv_clean,
            total_duration_ms: r.total_duration_ms, bounces: r.bounces,
          });
        } else {
          cur.pv += r.pv; cur.uv += r.uv; cur.sessions += r.sessions;
          cur.pv_clean += r.pv_clean; cur.uv_clean += r.uv_clean;
          cur.total_duration_ms += r.total_duration_ms; cur.bounces += r.bounces;
        }
      };

      if (rolledDays.size > 0) {
        const rpRows = await db.prepare(`
          SELECT hostname, path,
            COALESCE(SUM(pv), 0) AS pv,
            COALESCE(SUM(uv), 0) AS uv,
            COALESCE(SUM(sessions), 0) AS sessions,
            COALESCE(SUM(pv_clean), 0) AS pv_clean,
            COALESCE(SUM(uv_clean), 0) AS uv_clean,
            COALESCE(SUM(total_duration_ms), 0) AS total_duration_ms,
            COALESCE(SUM(bounces), 0) AS bounces
          FROM rollup_page_daily
          WHERE site_id = ? AND day BETWEEN ? AND ?
          GROUP BY hostname, path
          ORDER BY pv DESC LIMIT ?
        `).bind(siteId, split.pastStart, split.pastEnd, Math.max(limit * 3, 200)).all<PageRow>();
        for (const r of rpRows.results) addPage(r);
      }

      const missingPast = recentPastSpans(period, split.pastStart, split.pastEnd)
        .filter((sp) => !rolledDays.has(sp.day));
      const liveRuns = await resolveContiguousLiveRuns(db, siteId, missingPast, split.today);
      const bMap = new Map<string, number>();
      for (const run of liveRuns) {
        const tables = await eventTables(db, run.startTs, run.endTs);
        if (tables.length === 0) continue;
        const extra = "event IN ('pageview','page_leave','page_pulse')";
        const u = unionOver(tables, 'ts, event, visitor_id, session_id, verdict, hostname, path, duration_ms', siteId, run.startTs, run.endTs, extra);
        const dayCase = buildLocalDayCaseSql(run.spans);
        const sessDayCase = buildLocalDayCaseSql(run.spans, 'started_at');
        const [evRows, bRows] = await Promise.all([
          db.prepare(`
            SELECT ${dayCase} AS local_day, hostname, path,
              COALESCE(SUM(event = 'pageview'), 0) AS pv,
              COUNT(DISTINCT CASE WHEN event = 'pageview' THEN visitor_id END) AS uv,
              COUNT(DISTINCT CASE WHEN event = 'pageview' THEN session_id END) AS sessions,
              COALESCE(SUM(event = 'pageview' AND verdict NOT IN ('bot','crawler')), 0) AS pv_clean,
              COUNT(DISTINCT CASE WHEN event = 'pageview' AND verdict NOT IN ('bot','crawler') THEN visitor_id END) AS uv_clean,
              COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') THEN COALESCE(duration_ms, 0) ELSE 0 END), 0) AS total_duration_ms
            FROM (${u.sql})
            GROUP BY local_day, hostname, path
          `).bind(...u.binds).all<Omit<PageRow, 'bounces'> & { local_day: string | null }>(),
          db.prepare(`
            SELECT ${sessDayCase} AS local_day, entry_host AS hostname, entry_page AS path, COUNT(*) AS bounces
            FROM sessions
            WHERE site_id = ? AND is_bounce = 1 AND started_at >= ? AND started_at < ?
            GROUP BY local_day, entry_host, entry_page
          `).bind(siteId, run.startTs, run.endTs).all<{ local_day: string | null; hostname: string | null; path: string | null; bounces: number }>(),
        ]);
        for (const b of bRows.results) {
          if (!b.local_day || rolledDays.has(b.local_day) || !b.hostname || !b.path) continue;
          const k = `${b.hostname}\0${b.path}`;
          bMap.set(k, (bMap.get(k) ?? 0) + b.bounces);
        }
        for (const r of evRows.results) {
          if (!r.local_day || rolledDays.has(r.local_day)) continue;
          if (r.pv === 0 && r.total_duration_ms === 0) continue;
          addPage({ ...r, bounces: 0 });
        }
      }
      for (const [k, b] of bMap) {
        const cur = acc.get(k);
        if (cur) cur.bounces += b;
      }

      const revMap = await revenueMapByCol(db, siteId, period, 'landing_page');
      const rows = [...acc.values()]
        .filter((r) => r.pv > 0)
        .sort((a, b) => b.pv - a.pv)
        .slice(0, limit)
        .map((r) => {
          const rv = revMap.get(r.path);
          const uv = Number(r.uv_clean ?? r.uv ?? 0);
          return {
            ...r,
            revenue: rv?.revenue ?? 0,
            paying_visitors: rv?.paying_visitors ?? 0,
            rpv: rv ? roundRate(rv.revenue, uv, 2) : 0,
          };
        });
      return { dim, rows };
    }

    const tables = await eventTables(db, period.startTs, period.endTs);
    if (tables.length === 0) return { dim, rows: [] };
    const pageExtra = `event IN ('pageview','page_leave','page_pulse')${ef.sql ? ` AND ${ef.sql}` : ''}`;
    const u = unionOver(tables, 'event, visitor_id, session_id, verdict, hostname, path, duration_ms', siteId, period.startTs, period.endTs, pageExtra, ef.binds);
    const res = await db.prepare(`
      SELECT hostname, path,
        COALESCE(SUM(event = 'pageview'), 0) AS pv,
        COUNT(DISTINCT CASE WHEN event = 'pageview' THEN visitor_id END) AS uv,
        COUNT(DISTINCT CASE WHEN event = 'pageview' THEN session_id END) AS sessions,
        COALESCE(SUM(event = 'pageview' AND verdict NOT IN ('bot','crawler')), 0) AS pv_clean,
        COUNT(DISTINCT CASE WHEN event = 'pageview' AND verdict NOT IN ('bot','crawler') THEN visitor_id END) AS uv_clean,
        COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') THEN COALESCE(duration_ms, 0) ELSE 0 END), 0) AS total_duration_ms
      FROM (${u.sql})
      GROUP BY hostname, path ORDER BY pv DESC LIMIT ?
    `).bind(...u.binds, limit).all<Record<string, unknown> & { hostname: string; path: string }>();

    const paths = [...new Set(res.results.map((r) => r.path))];
    const narrow = paths.length > 0 && paths.length <= BOUNCE_IN_MAX
      ? { sql: ` AND entry_page IN (${paths.map(() => '?').join(',')})`, binds: paths }
      : { sql: '', binds: [] as string[] };
    const bounceRows = res.results.length === 0 ? { results: [] as { hostname: string; path: string; bounces: number }[] } : await db.prepare(`
      SELECT entry_host AS hostname, entry_page AS path, COUNT(*) AS bounces
      FROM sessions
      WHERE site_id = ? AND is_bounce = 1 AND started_at >= ? AND started_at < ?${narrow.sql}${sf.sql ? ` AND ${sf.sql}` : ''}
      GROUP BY entry_host, entry_page
    `).bind(siteId, period.startTs, period.endTs, ...narrow.binds, ...sf.binds).all<{ hostname: string; path: string; bounces: number }>();
    const bmap = new Map(bounceRows.results.map((r) => [`${r.hostname}\0${r.path}`, r.bounces]));
    const revMap = await revenueMapByCol(db, siteId, period, 'landing_page');
    const rows = res.results.map((r) => {
      const rv = revMap.get(r.path);
      const uv = Number(r.uv_clean ?? r.uv ?? 0);
      return {
        ...r,
        bounces: bmap.get(`${r.hostname}\0${r.path}`) ?? 0,
        revenue: rv?.revenue ?? 0,
        paying_visitors: rv?.paying_visitors ?? 0,
        rpv: rv ? roundRate(rv.revenue, uv, 2) : 0,
      };
    });
    return { dim, rows };
  }

  // source / campaign / channel: hybrid rollup_source_daily for past days +
  // live sessions only for today / missing past days (eliminates 7d/30d full
  // sessions scans on busy sites while preserving exact revenue & RPV).
  if (dim === 'source' || dim === 'utm_campaign' || dim === 'channel') {
    if ((dim === 'source' || dim === 'utm_campaign') && !filters.length && !period.subDay) {
      const split = hybridSplit(period);
      if (split.hasPast) {
        type SrcAcc = { key: string; pv: number; uv: number; sessions: number; pv_clean: number; uv_clean: number };
        const rolledDayRows = await db.prepare(
          'SELECT day FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?',
        ).bind(siteId, split.pastStart, split.pastEnd).all<{ day: string }>();
        const rolledDays = new Set(rolledDayRows.results.map((r) => r.day));
        if (rolledDays.size > 0) {
          const col = dim === 'source' ? 'source' : 'campaign';
          const campPred = dim === 'utm_campaign' ? " AND campaign IS NOT NULL AND campaign != ''" : '';
          const [rollRows, revMap] = await Promise.all([
            db.prepare(`
              SELECT day, ${col} AS key,
                COALESCE(SUM(pv), 0) AS pv,
                COALESCE(SUM(uv), 0) AS uv,
                COALESCE(SUM(sessions), 0) AS sessions,
                COALESCE(SUM(pv_clean), 0) AS pv_clean,
                COALESCE(SUM(uv_clean), 0) AS uv_clean
              FROM rollup_source_daily
              WHERE site_id = ? AND day BETWEEN ? AND ?${campPred}
              GROUP BY day, ${col}
            `).bind(siteId, split.pastStart, split.pastEnd).all<SrcAcc & { day: string }>(),
            revenueMapByCol(db, siteId, period, dim === 'source' ? 'source' : 'campaign'),
          ]);
          const acc = new Map<string, SrcAcc>();
          const addSrc = (r: SrcAcc) => {
            if (!r.key) return;
            const cur = acc.get(r.key);
            if (!cur) {
              acc.set(r.key, {
                key: r.key, pv: r.pv || 0, uv: r.uv || 0,
                sessions: r.sessions || 0, pv_clean: r.pv_clean || 0, uv_clean: r.uv_clean || 0,
              });
            } else {
              cur.pv += r.pv || 0; cur.uv += r.uv || 0; cur.sessions += r.sessions || 0;
              cur.pv_clean += r.pv_clean || 0; cur.uv_clean += r.uv_clean || 0;
            }
          };
          for (const r of rollRows.results) {
            if (rolledDays.has(r.day)) addSrc(r);
          }

          const missingPast = recentPastSpans(period, split.pastStart, split.pastEnd)
            .filter((sp) => !rolledDays.has(sp.day));
          const liveRuns = await resolveContiguousLiveRuns(db, siteId, missingPast, split.today);
          const keyExprLive = dim === 'source' ? "COALESCE(source, '(direct)')" : "COALESCE(campaign, '')";
          for (const run of liveRuns) {
            const dayCase = buildLocalDayCaseSql(run.spans, 'started_at');
            const liveRows = await db.prepare(`
              SELECT ${dayCase} AS local_day, ${keyExprLive} AS key,
                COALESCE(SUM(pageviews), 0) AS pv,
                COUNT(DISTINCT visitor_id) AS uv,
                COUNT(*) AS sessions,
                COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN pageviews ELSE 0 END), 0) AS pv_clean,
                COUNT(DISTINCT CASE WHEN verdict NOT IN ('bot','crawler') THEN visitor_id END) AS uv_clean
              FROM sessions
              WHERE site_id = ? AND started_at >= ? AND started_at < ?${campPred}
              GROUP BY local_day, key
            `).bind(siteId, run.startTs, run.endTs).all<SrcAcc & { local_day: string | null }>();
            for (const r of liveRows.results) {
              if (!r.local_day || rolledDays.has(r.local_day)) continue;
              addSrc(r);
            }
          }

          const out = [...acc.values()]
            .sort((a, b) => b.pv - a.pv)
            .slice(0, limit)
            .map((r) => {
              const rv = revMap.get(r.key);
              const uv = Number(r.uv_clean ?? r.uv ?? 0);
              return {
                ...r,
                revenue: rv?.revenue ?? 0,
                paying_visitors: rv?.paying_visitors ?? 0,
                rpv: rv ? roundRate(rv.revenue, uv, 2) : 0,
              };
            });
          return { dim, rows: out };
        }
      }
    }

    const keyExpr = dim === 'source' ? "COALESCE(source, '(direct)')"
      : dim === 'channel' ? "COALESCE(channel, '(unknown)')"
      : "COALESCE(campaign, '')";
    const [rows, revMap] = await Promise.all([
      db.prepare(`
        SELECT ${keyExpr} AS key,
          COALESCE(SUM(pageviews), 0) AS pv,
          COUNT(DISTINCT visitor_id) AS uv,
          COUNT(*) AS sessions,
          COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN pageviews ELSE 0 END), 0) AS pv_clean,
          COUNT(DISTINCT CASE WHEN verdict NOT IN ('bot','crawler') THEN visitor_id END) AS uv_clean
        FROM sessions
        WHERE site_id = ? AND started_at >= ? AND started_at < ?
          ${dim === 'utm_campaign' ? "AND campaign IS NOT NULL AND campaign != ''" : ''}${sf.sql ? ` AND ${sf.sql}` : ''}
        GROUP BY key ORDER BY pv DESC LIMIT ?
      `).bind(siteId, period.startTs, period.endTs, ...sf.binds, limit).all<Record<string, unknown> & { key: string }>(),
      revenueMapByCol(db, siteId, period, dim === 'source' ? 'source' : dim === 'channel' ? 'channel' : 'campaign'),
    ]);
    const out = rows.results.map((r) => {
      const rv = revMap.get(r.key);
      const uv = Number(r.uv_clean ?? r.uv ?? 0);
      return {
        ...r,
        revenue: rv?.revenue ?? 0,
        paying_visitors: rv?.paying_visitors ?? 0,
        rpv: rv ? roundRate(rv.revenue, uv, 2) : 0,
      };
    });
    return { dim, rows: out };
  }

  // Helper: read v3 pre-aggregated low-cardinality pageview dimension breakdown
  // from rollup_dim_daily for completed v3 days + live events for today/missing.
  const tryRollupDimBreakdown = async (
    dimName: string,
    liveSelectCols: string,
    liveKeyExpr: string,
    liveExtra: string,
  ): Promise<Array<{ key: string; pv: number; uv: number; pv_clean: number }> | null> => {
    if (filters.length || period.subDay) return null;
    const split = hybridSplit(period);
    if (!split.hasPast) return null;
    let v3Days: Set<string>;
    let rollRows: Array<{ day: string; key: string; pv: number; uv: number; pv_clean: number }>;
    try {
      const [allRollRes, dimRes] = await Promise.all([
        db.prepare(
          'SELECT day, COALESCE(rollup_version, 0) AS rollup_version FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?',
        ).bind(siteId, split.pastStart, split.pastEnd).all<{ day: string; rollup_version: number }>(),
        db.prepare(
          'SELECT day, value AS key, pv, uv, pv_clean FROM rollup_dim_daily WHERE site_id = ? AND dim = ? AND day BETWEEN ? AND ?',
        ).bind(siteId, dimName, split.pastStart, split.pastEnd).all<{ day: string; key: string; pv: number; uv: number; pv_clean: number }>(),
      ]);
      // Guard partial v3 rollout on >31d queries: never silently drop <v3 days older than 31d cap
      const capDay = fallbackCapStartDay(period);
      if (allRollRes.results.some((r) => r.rollup_version < 3 && r.day < capDay)) return null;
      v3Days = new Set(allRollRes.results.filter((r) => r.rollup_version >= 3).map((r) => r.day));
      if (v3Days.size === 0) return null;
      rollRows = dimRes.results;
    } catch {
      return null;
    }
    const acc = new Map<string, { key: string; pv: number; uv: number; pv_clean: number }>();
    const add = (k: string, pv: number, uv: number, pvClean: number) => {
      const cur = acc.get(k);
      if (!cur) acc.set(k, { key: k, pv, uv, pv_clean: pvClean });
      else { cur.pv += pv; cur.uv += uv; cur.pv_clean += pvClean; }
    };
    for (const r of rollRows) {
      if (v3Days.has(r.day)) add(r.key, r.pv || 0, r.uv || 0, r.pv_clean || 0);
    }
    const missingPast = recentPastSpans(period, split.pastStart, split.pastEnd)
      .filter((sp) => !v3Days.has(sp.day));
    const liveRuns = await resolveContiguousLiveRuns(db, siteId, missingPast, split.today);
    for (const run of liveRuns) {
      const tables = await eventTables(db, run.startTs, run.endTs);
      if (tables.length === 0) continue;
      const dayCase = buildLocalDayCaseSql(run.spans);
      const u = unionOver(tables, `ts, ${liveSelectCols}, visitor_id, verdict`, siteId, run.startTs, run.endTs, liveExtra);
      const live = await db.prepare(`
        SELECT ${dayCase} AS local_day, ${liveKeyExpr} AS key,
               COUNT(*) AS pv,
               COUNT(DISTINCT visitor_id) AS uv,
               COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0) AS pv_clean
        FROM (${u.sql})
        GROUP BY local_day, key
      `).bind(...u.binds).all<{ local_day: string | null; key: string; pv: number; uv: number; pv_clean: number }>();
      for (const r of live.results) {
        if (!r.local_day || v3Days.has(r.local_day)) continue;
        add(r.key, r.pv || 0, r.uv || 0, r.pv_clean || 0);
      }
    }
    return [...acc.values()].sort((a, b) => b.pv - a.pv).slice(0, limit);
  };

  // UTM detail + first-touch dimensions, straight from the pageview events
  // (only rows actually tagged with that param; the huge untagged bucket is
  // excluded). utm_source/utm_campaign come from the sessions table above.
  const EVENT_DIMS: Record<string, string> = {
    utm_source: 'utm_source', utm_medium: 'utm_medium', utm_term: 'utm_term', utm_content: 'utm_content',
    ft_source: 'ft_source', ft_medium: 'ft_medium', ft_campaign: 'ft_campaign',
    // crawler category from the imported directory (§6.6). NULL/'' is excluded
    // by the shared predicate below, so this lists only identified crawlers —
    // human traffic never appears here.
    bot_category: 'bot_category',
  };
  if (Object.prototype.hasOwnProperty.call(EVENT_DIMS, dim)) {
    const col = EVENT_DIMS[dim];
    if (dim === 'bot_category') {
      const hybrid = await tryRollupDimBreakdown(
        'bot_category',
        'bot_category AS k',
        'k',
        "event = 'pageview' AND bot_category > ''",
      );
      if (hybrid) return { dim, rows: hybrid };
    }
    const tables = await eventTables(db, period.startTs, period.endTs);
    if (tables.length === 0) return { dim, rows: [] };
    // `bot_category > ''` lets SQLite seek idx_evYYYYMM_botcat (site_id, bot_category, ts)
    const nonEmptyPred = dim === 'bot_category' ? "bot_category > ''" : `${col} IS NOT NULL AND ${col} != ''`;
    const u = unionOver(tables, `${col} AS k, visitor_id, verdict`, siteId, period.startTs, period.endTs, `event = 'pageview' AND ${nonEmptyPred}${ef.sql ? ` AND ${ef.sql}` : ''}`, ef.binds);
    const rows = await db.prepare(`
      SELECT k AS key,
             COUNT(*) AS pv,
             COUNT(DISTINCT visitor_id) AS uv,
             COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0) AS pv_clean
      FROM (${u.sql})
      GROUP BY k ORDER BY pv DESC LIMIT ?
    `).bind(...u.binds, limit).all();
    return { dim, rows: rows.results };
  }

  // country / device / browser / os / region / city: hybrid rollup_dim_daily
  // for low-cardinality dims (country/device/browser/os) on multi-day unfiltered
  // windows + live raw for today / filtered / high-cardinality region & city.
  const SIMPLE_EVENT_DIMS: Record<string, string> = {
    country: 'country', device: 'device_type', browser: 'browser',
    os: 'os', region: 'region', city: 'city',
  };
  const ROLLED_SIMPLE_DIMS = new Set(['country', 'device', 'browser', 'os']);
  if (Object.prototype.hasOwnProperty.call(SIMPLE_EVENT_DIMS, dim)) {
    const col = SIMPLE_EVENT_DIMS[dim];
    if (ROLLED_SIMPLE_DIMS.has(dim)) {
      const hybrid = await tryRollupDimBreakdown(
        dim,
        `${col} AS k`,
        "COALESCE(NULLIF(k, ''), '(unknown)')",
        "event = 'pageview'",
      );
      if (hybrid) return { dim, rows: hybrid };
    }
    const tables = await eventTables(db, period.startTs, period.endTs);
    if (tables.length === 0) return { dim, rows: [] };
    const extra = `event = 'pageview'${ef.sql ? ` AND ${ef.sql}` : ''}`;
    const u = unionOver(tables, `${col} AS k, visitor_id, verdict`, siteId, period.startTs, period.endTs, extra, ef.binds);
    const rows = await db.prepare(`
      SELECT COALESCE(NULLIF(k, ''), '(unknown)') AS key,
             COUNT(*) AS pv,
             COUNT(DISTINCT visitor_id) AS uv,
             COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0) AS pv_clean
      FROM (${u.sql})
      GROUP BY key ORDER BY pv DESC LIMIT ?
    `).bind(...u.binds, limit).all();
    return { dim, rows: rows.results };
  }

  // screen-size buckets (Plausible-style "Size"), from the pageview's viewport width
  if (dim === 'size') {
    const bucket = `CASE
      WHEN screen_w IS NULL OR screen_w = 0 THEN '(unknown)'
      WHEN screen_w < 576 THEN 'Mobile (< 576px)'
      WHEN screen_w < 992 THEN 'Tablet (576–991px)'
      WHEN screen_w < 1440 THEN 'Laptop (992–1439px)'
      ELSE 'Desktop (≥ 1440px)' END`;
    const hybrid = await tryRollupDimBreakdown('size', 'screen_w', bucket, "event = 'pageview'");
    if (hybrid) return { dim, rows: hybrid };
    const tables = await eventTables(db, period.startTs, period.endTs);
    if (tables.length === 0) return { dim, rows: [] };
    const extra = `event = 'pageview'${ef.sql ? ` AND ${ef.sql}` : ''}`;
    const u = unionOver(tables, 'screen_w, visitor_id, verdict', siteId, period.startTs, period.endTs, extra, ef.binds);
    const rows = await db.prepare(`
      SELECT ${bucket} AS key,
             COUNT(*) AS pv,
             COUNT(DISTINCT visitor_id) AS uv,
             COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0) AS pv_clean
      FROM (${u.sql})
      GROUP BY key ORDER BY pv DESC LIMIT ?
    `).bind(...u.binds, limit).all();
    return { dim, rows: rows.results };
  }

  // entry / exit pages: session-level (which page began / ended the visit)
  if (dim === 'entry_page' || dim === 'exit_page') {
    const col = dim === 'entry_page' ? 'entry_page' : 'exit_page';
    const rows = await db.prepare(`
      SELECT COALESCE(NULLIF(${col}, ''), '(unknown)') AS key,
             COALESCE(SUM(pageviews), 0) AS pv,
             COUNT(DISTINCT visitor_id) AS uv,
             COUNT(*) AS sessions,
             COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN pageviews ELSE 0 END), 0) AS pv_clean
      FROM sessions
      WHERE site_id = ? AND started_at >= ? AND started_at < ?${sf.sql ? ` AND ${sf.sql}` : ''}
      GROUP BY key ORDER BY sessions DESC LIMIT ?
    `).bind(siteId, period.startTs, period.endTs, ...sf.binds, limit).all();
    return { dim, rows: rows.results };
  }

  // 404 pages: pageviews carrying http_status = 404 OR explicit '404' events,
  // with top referring URL so the owner can fix broken links immediately.
  if (dim === 'page_404' || dim === '404') {
    const tables = await eventTables(db, period.startTs, period.endTs);
    if (tables.length === 0) return { dim, rows: [] };
    const extra = `(http_status = 404 OR event = '404')${ef.sql ? ` AND ${ef.sql}` : ''}`;
    const u = unionOver(tables, 'hostname, path, visitor_id, verdict, referrer', siteId, period.startTs, period.endTs, extra, ef.binds);
    const rows = await db.prepare(`
      SELECT path, hostname,
             COUNT(*) AS pv,
             COUNT(DISTINCT visitor_id) AS uv,
             COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0) AS pv_clean,
             MAX(CASE WHEN referrer IS NOT NULL AND referrer != '' THEN referrer END) AS top_referrer
      FROM (${u.sql})
      GROUP BY hostname, path ORDER BY pv DESC LIMIT ?
    `).bind(...u.binds, limit).all();
    return { dim, rows: rows.results };
  }

  // AI assistants referrals: sessions whose channel = 'ai' OR whose source
  // matches a known AI assistant domain (ChatGPT, Perplexity, Claude, Gemini,
  // Copilot, DeepSeek, Grok, Kimi, etc.).
  if (dim === 'ai_assistant') {
    const aiPlaceholders = AI_DOMAINS.map(() => '?').join(',');
    const rows = await db.prepare(`
      SELECT COALESCE(source, '(unknown)') AS key,
             COALESCE(SUM(pageviews), 0) AS pv,
             COUNT(DISTINCT visitor_id) AS uv,
             COUNT(*) AS sessions,
             COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN pageviews ELSE 0 END), 0) AS pv_clean
      FROM sessions
      WHERE site_id = ? AND started_at >= ? AND started_at < ?
        AND (channel = 'ai' OR LOWER(COALESCE(source, '')) IN (${aiPlaceholders}))
        ${sf.sql ? ` AND ${sf.sql}` : ''}
      GROUP BY key ORDER BY pv DESC LIMIT ?
    `).bind(siteId, period.startTs, period.endTs, ...AI_DOMAINS, ...sf.binds, limit).all<{
      key: string; pv: number; uv: number; sessions: number; pv_clean: number;
    }>();
    // canonicalize and merge legacy host variants (chat.openai.com -> chatgpt.com)
    const merged = new Map<string, { key: string; pv: number; uv: number; sessions: number; pv_clean: number }>();
    for (const r of rows.results) {
      const c = canonicalSource(r.key) || r.key;
      const cur = merged.get(c);
      if (!cur) merged.set(c, { ...r, key: c });
      else { cur.pv += r.pv; cur.uv += r.uv; cur.sessions += r.sessions; cur.pv_clean += r.pv_clean; }
    }
    return { dim, rows: [...merged.values()].sort((a, b) => b.pv - a.pv).slice(0, limit) };
  }

  // AI crawlers & verified bots: merges JS-observed crawlers (rollup_dim_daily
  // + live today events_YYYYMM) with Cloudflare edge HTML user agents.
  if (dim === 'ai_crawler') {
    type CrawlerRow = { key: string; category: string; pv: number; uv: number; edge_requests: number; ai: boolean };
    const map = new Map<string, CrawlerRow>();
    const add = (key: string, category: string, pv: number, uv: number, edgeReq: number) => {
      const cur = map.get(key);
      if (!cur) map.set(key, { key, category, pv, uv, edge_requests: edgeReq, ai: isAiCrawlerCategory(category) });
      else { cur.pv += pv; cur.uv += uv; cur.edge_requests += edgeReq; }
    };
    const hybridCrawlers = await tryRollupDimBreakdown(
      'ai_crawler',
      'bot_category',
      "COALESCE(NULLIF(bot_category, ''), 'crawler')",
      "event = 'pageview' AND (bot_category > '' OR verdict = 'crawler')",
    );
    if (hybridCrawlers) {
      for (const r of hybridCrawlers) add(r.key, r.key, r.pv, r.uv, 0);
    } else {
      const tables = await eventTables(db, period.startTs, period.endTs);
      if (tables.length > 0) {
        const u = unionOver(tables, 'bot_category, verdict, visitor_id', siteId, period.startTs, period.endTs,
          `event = 'pageview' AND (bot_category IS NOT NULL AND bot_category != '' OR verdict = 'crawler')${ef.sql ? ` AND ${ef.sql}` : ''}`, ef.binds);
        const evRows = await db.prepare(`
          SELECT COALESCE(NULLIF(bot_category, ''), 'crawler') AS cat,
                 COUNT(*) AS pv, COUNT(DISTINCT visitor_id) AS uv
          FROM (${u.sql}) GROUP BY cat ORDER BY pv DESC LIMIT 40
        `).bind(...u.binds).all<{ cat: string; pv: number; uv: number }>();
        for (const r of evRows.results) add(r.cat, r.cat, r.pv, r.uv, 0);
      }
    }
    try {
      const edgeAgents = await db.prepare(`
        SELECT user_agent, COALESCE(SUM(requests), 0) AS reqs
        FROM rollup_edge_agent_daily WHERE site_id = ? AND day BETWEEN ? AND ?
        GROUP BY user_agent ORDER BY reqs DESC LIMIT 120
      `).bind(siteId, period.start, period.end).all<{ user_agent: string; reqs: number }>();
      for (const a of edgeAgents.results) {
        const hit = matchBuiltinBot(a.user_agent);
        if (hit) add(hit.name, hit.category, 0, 0, a.reqs);
      }
    } catch { /* edge table optional */ }
    const rows = [...map.values()]
      .sort((a, b) => (b.pv + b.edge_requests) - (a.pv + a.edge_requests))
      .slice(0, limit);
    return { dim, rows };
  }

  // goals: custom (non-lifecycle) event names — fires, visitors, revenue.
  // Hybrid rollup_goal_daily (migration 0033) for v3 past days + live today,
  // eliminating 2M–4M row scans on 7d/30d queries for high-volume sites.
  if (dim === 'goal') {
    if (!filters.length && !period.subDay) {
      const split = hybridSplit(period);
      if (split.hasPast) {
        try {
          const [allRollRes, goalRes] = await Promise.all([
            db.prepare(
              'SELECT day, COALESCE(rollup_version, 0) AS rollup_version FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?',
            ).bind(siteId, split.pastStart, split.pastEnd).all<{ day: string; rollup_version: number }>(),
            db.prepare(
              'SELECT day, event AS key, count AS pv, uv, count_clean AS pv_clean, revenue_usd AS revenue FROM rollup_goal_daily WHERE site_id = ? AND day BETWEEN ? AND ?',
            ).bind(siteId, split.pastStart, split.pastEnd).all<{
              day: string; key: string; pv: number; uv: number; pv_clean: number; revenue: number;
            }>(),
          ]);
          const capDay = fallbackCapStartDay(period);
          const hasPreCapNonV3 = allRollRes.results.some((r) => r.rollup_version < 3 && r.day < capDay);
          const v3Days = hasPreCapNonV3
            ? new Set<string>()
            : new Set(allRollRes.results.filter((r) => r.rollup_version >= 3).map((r) => r.day));
          if (v3Days.size > 0) {
            const acc = new Map<string, { key: string; pv: number; uv: number; pv_clean: number; revenue: number }>();
            const addGoal = (r: { key: string; pv: number; uv: number; pv_clean: number; revenue: number }) => {
              const cur = acc.get(r.key);
              if (!cur) {
                acc.set(r.key, {
                  key: r.key, pv: r.pv || 0, uv: r.uv || 0,
                  pv_clean: r.pv_clean || 0, revenue: r.revenue || 0,
                });
              } else {
                cur.pv += r.pv || 0; cur.uv += r.uv || 0; cur.pv_clean += r.pv_clean || 0; cur.revenue += r.revenue || 0;
              }
            };
            for (const r of goalRes.results) {
              if (v3Days.has(r.day)) addGoal(r);
            }
            const missingPast = recentPastSpans(period, split.pastStart, split.pastEnd)
              .filter((sp) => !v3Days.has(sp.day));
            const liveRuns = await resolveContiguousLiveRuns(db, siteId, missingPast, split.today);
            for (const run of liveRuns) {
              const tables = await eventTables(db, run.startTs, run.endTs);
              if (tables.length === 0) continue;
              const dayCase = buildLocalDayCaseSql(run.spans);
              const u = unionOver(tables, 'ts, event AS k, visitor_id, verdict, revenue_usd', siteId, run.startTs, run.endTs,
                `event NOT IN (${RESERVED_EVENTS_SQL})`);
              const liveRows = await db.prepare(`
                SELECT ${dayCase} AS local_day, k AS key,
                       COUNT(*) AS pv,
                       COUNT(DISTINCT visitor_id) AS uv,
                       COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0) AS pv_clean,
                       COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN revenue_usd ELSE 0 END), 0) AS revenue
                FROM (${u.sql})
                GROUP BY local_day, k
              `).bind(...u.binds).all<{ local_day: string | null; key: string; pv: number; uv: number; pv_clean: number; revenue: number }>();
              for (const r of liveRows.results) {
                if (!r.local_day || v3Days.has(r.local_day)) continue;
                addGoal(r);
              }
            }
            const rows = [...acc.values()].sort((a, b) => b.pv - a.pv).slice(0, limit);
            return { dim, rows };
          }
        } catch {
          /* pre-0033 fallback */
        }
      }
    }
    const tables = await eventTables(db, period.startTs, period.endTs);
    if (tables.length === 0) return { dim, rows: [] };
    const u = unionOver(tables, 'event AS k, visitor_id, verdict, revenue_usd', siteId, period.startTs, period.endTs,
      `event NOT IN (${RESERVED_EVENTS_SQL})${ef.sql ? ` AND ${ef.sql}` : ''}`, ef.binds);
    const rows = await db.prepare(`
      SELECT k AS key,
             COUNT(*) AS pv,
             COUNT(DISTINCT visitor_id) AS uv,
             COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0) AS pv_clean,
             COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN revenue_usd ELSE 0 END), 0) AS revenue
      FROM (${u.sql})
      GROUP BY k ORDER BY pv DESC LIMIT ?
    `).bind(...u.binds, limit).all();
    return { dim, rows: rows.results };
  }

  // Phase 6: auto-tracked outbound links, file downloads, and site search terms
  if (dim === 'outbound' || dim === 'download' || dim === 'site_search') {
    const tables = await eventTables(db, period.startTs, period.endTs);
    if (tables.length === 0) return { dim, rows: [] };
    const evPred = dim === 'outbound'
      ? "event IN ('$outbound', 'outbound_click')"
      : dim === 'download'
        ? "event = '$download'"
        : "event = '$site_search'";
    const u = unionOver(tables, 'visitor_id, props', siteId, period.startTs, period.endTs,
      `${evPred} AND verdict NOT IN ('bot','crawler')${ef.sql ? ` AND ${ef.sql}` : ''}`, ef.binds);
    const raw = await db.prepare(`SELECT visitor_id, props FROM (${u.sql}) LIMIT 20000`).bind(...u.binds)
      .all<{ visitor_id: string; props: string | null }>();
    const map = new Map<string, { key: string; pv: number; vids: Set<string>; extra?: string; zero: number }>();
    for (const r of raw.results) {
      if (!r.props) continue;
      let p: Record<string, unknown>;
      try { p = JSON.parse(r.props) as Record<string, unknown>; } catch { continue; }
      let k = '';
      let extra: string | undefined;
      let isZero = false;
      if (dim === 'outbound') {
        const href = String(p.href || '').trim();
        if (!href) continue;
        k = href.replace(/^https?:\/\//i, '').slice(0, 120);
        extra = typeof p.host === 'string' ? p.host : k.split('/')[0];
      } else if (dim === 'download') {
        const file = String(p.file || '').trim();
        if (!file) continue;
        k = file.slice(0, 120);
        extra = typeof p.ext === 'string' ? p.ext.toLowerCase() : (file.split('.').pop()?.toLowerCase() || '');
      } else {
        const q = String(p.q ?? p.query ?? '').trim().toLowerCase();
        if (!q) continue;
        k = q.slice(0, 80);
        isZero = p.results === 0 || p.zero === true || p.zero === 1;
      }
      let agg = map.get(k);
      if (!agg) { agg = { key: k, pv: 0, vids: new Set(), extra, zero: 0 }; map.set(k, agg); }
      agg.pv++;
      agg.vids.add(r.visitor_id);
      if (isZero) agg.zero++;
    }
    const rows = [...map.values()]
      .map((a) => ({
        key: a.key,
        pv: a.pv,
        pv_clean: a.pv,
        uv: a.vids.size,
        ...(dim === 'outbound' ? { host: a.extra || '' } : {}),
        ...(dim === 'download' ? { ext: a.extra || '' } : {}),
        ...(dim === 'site_search' ? { zero_results: a.zero, zero_result_rate: a.pv > 0 ? Math.round((a.zero / a.pv) * 1000) / 1000 : 0 } : {}),
      }))
      .sort((a, b) => b.pv - a.pv)
      .slice(0, limit);
    return { dim, rows };
  }

  throw new ApiError(400, `unknown dim: ${dim}`);
}

// ---------------------------------------------------------------------------
// GET /sites/:id/quality — verdict split (live), daily series, fired-flag counts
// ---------------------------------------------------------------------------

export async function quality(db: D1Database, siteId: string, period: Period, filters: Filter[] = []) {
  const ef = evFilter(filters, undefined, { siteId, startTs: period.startTs, endTs: period.endTs });

  type DailyQualityRow = {
    day: string; pv: number; bot_count: number; suspect_count: number; crawler_count: number; clean_count: number;
  };
  const daily: DailyQualityRow[] = [];
  let totals = { clean: 0, suspect: 0, bot: 0, crawler: 0 };

  if (period.subDay || filters.length) {
    const ev = await eventsPageviewAgg(db, siteId, period.startTs, period.endTs, filters);
    totals = { clean: ev.clean_count, suspect: ev.suspect_count, bot: ev.bot_count, crawler: ev.crawler_count };
    for (const day of enumerateDays(period.start, period.end)) {
      const [y, m, d] = day.split('-').map(Number);
      const nxt = addDays(y, m - 1, d, 1);
      const s = Math.max(localMidnightUtc(period.tz, y, m - 1, d), period.startTs);
      const e = Math.min(localMidnightUtc(period.tz, nxt.y, nxt.m0, nxt.d), period.endTs);
      if (e <= s) continue;
      const t = await eventsPageviewAgg(db, siteId, s, e, filters);
      daily.push({ day, pv: t.pv, bot_count: t.bot_count, suspect_count: t.suspect_count, crawler_count: t.crawler_count, clean_count: t.clean_count });
    }
  } else {
    // Verdict counts are 100% summable across days: build daily from rollup
    // (past) + live fallback for missing past days + live today (covering
    // index), then sum daily to get exact totals with zero duplicate full scans!
    const split = hybridSplit(period);
    const byDay = new Map<string, DailyQualityRow>();
    if (split.hasPast) {
      const rows = await db.prepare(`
        SELECT day, pv, bot_count, suspect_count, crawler_count, clean_count
        FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ? ORDER BY day
      `).bind(siteId, split.pastStart, split.pastEnd).all<DailyQualityRow>();
      for (const r of rows.results) byDay.set(r.day, r);

      const missingSpans = recentPastSpans(period, split.pastStart, split.pastEnd)
        .filter((sp) => !byDay.has(sp.day));
      const missingRuns = await resolveContiguousLiveRuns(db, siteId, missingSpans);
      for (const run of missingRuns) {
        const tables = await eventTables(db, run.startTs, run.endTs);
        if (tables.length === 0) continue;
        const u = unionOver(tables, 'ts, verdict', siteId, run.startTs, run.endTs, "event = 'pageview'");
        const dayCase = buildLocalDayCaseSql(run.spans);
        const fb = await db.prepare(`
          SELECT ${dayCase} AS day,
            COUNT(*) AS pv,
            COALESCE(SUM(verdict = 'bot'), 0) AS bot_count,
            COALESCE(SUM(verdict = 'suspect'), 0) AS suspect_count,
            COALESCE(SUM(verdict = 'crawler'), 0) AS crawler_count,
            COALESCE(SUM(verdict = 'clean'), 0) AS clean_count
          FROM (${u.sql}) GROUP BY day
        `).bind(...u.binds).all<DailyQualityRow & { day: string | null }>();
        for (const r of fb.results) {
          if (r.day && !byDay.has(r.day)) byDay.set(r.day, r as DailyQualityRow);
        }
      }
    }
    if (split.today) {
      const t = await eventsPageviewAgg(db, siteId, split.today.startTs, split.today.endTs);
      byDay.set(split.today.day, {
        day: split.today.day, pv: t.pv,
        bot_count: t.bot_count, suspect_count: t.suspect_count,
        crawler_count: t.crawler_count, clean_count: t.clean_count,
      });
    }
    for (const day of [...byDay.keys()].sort()) {
      const r = byDay.get(day)!;
      daily.push(r);
      totals.clean += r.clean_count || 0;
      totals.suspect += r.suspect_count || 0;
      totals.bot += r.bot_count || 0;
      totals.crawler += r.crawler_count || 0;
    }
  }

  // Flag bit histogram: restricting to `bot_flags != 0` yields 100% identical
  // bit counts while allowing SQLite/D1 to use the covering partial index
  // idx_evYYYYMM_pv_flags (skipping ~90% clean unflagged rows & all heap reads).
  const flagCols = ALL_FLAGS.map((n) => `SUM(CASE WHEN bot_flags & ${FLAG[n]} THEN 1 ELSE 0 END) AS ${n}`).join(', ');
  const flags: Record<string, number> = {};
  for (const table of await eventTables(db, period.startTs, period.endTs)) {
    const row = await db.prepare(
      `SELECT ${flagCols} FROM ${table} WHERE site_id = ? AND event = 'pageview' AND bot_flags != 0 AND ts >= ? AND ts < ?${ef.sql ? ` AND ${ef.sql}` : ''}`,
    ).bind(siteId, period.startTs, period.endTs, ...ef.binds).first<Record<FlagName, number>>();
    for (const n of ALL_FLAGS) flags[n] = (flags[n] ?? 0) + (row?.[n] ?? 0);
  }

  return { totals, daily, flags };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/alerts — rule-based "this data looks wrong" checks over the
// selected period. Self-contained (no external baseline); thresholds from
// config [alerts]. min_pageviews mutes small samples so quiet sites stay quiet.
// ---------------------------------------------------------------------------

const ALERT_DEFAULTS = {
  min_pageviews: 50, invalid_share: 0.30, datacenter_share: 0.25,
  fake_search_share: 0.10, zero_interaction_share: 0.40, bounce_low: 0.05,
  pages_per_visitor_high: 15, source_concentration: 0.60,
};

export interface Alert {
  id: string;
  severity: 'warning' | 'critical';
  /** English title + detail. Kept verbatim for API/MCP consumers and as the
   *  console's fallback; the console prefers `values` so it can render the same
   *  sentence in the viewer's language instead of shipping a pre-formatted
   *  English string it cannot translate. */
  title: string;
  detail: string;
  /** already-formatted substitution values for the localized template */
  values?: Record<string, string>;
}

/** Filter dimensions that make the source-concentration alert tautological. */
const SOURCE_DIMS = new Set(['source', 'channel', 'referrer', 'utm_source', 'ft_source']);

export async function alerts(db: D1Database, siteId: string, period: Period, filters: Filter[] = []) {
  const A = { ...ALERT_DEFAULTS, ...(CONFIG.alerts ?? {}) };
  // pv/verdicts + the flag tallies (datacenter / no-interaction / forged-search
  // + search-referred pageviews) all come from one hybrid read: completed days
  // from rollup_site_daily, only the current day live. `includeGoals = false`
  // skips the heavy 570k-row eventsGoalsAgg scan that alerts() never reads.
  const ev = await siteAggHybrid(db, siteId, period, filters, false);
  const pv = ev.pv;
  const dc = ev.dc, zero = ev.zero, fake = ev.fake, searchPv = ev.search_ref;

  const stats = {
    pv, search_pv: searchPv, fake_search: fake, datacenter: dc,
    zero_interaction: zero, invalid: ev.suspect_count + ev.bot_count,
  };
  // thresholds ride along so the dashboard can show every monitored ratio
  // ALWAYS — with how far it is from its line — not only once it trips (§11).
  if (pv < A.min_pageviews) return { alerts: [] as Alert[], pv, stats, thresholds: A, muted: true, filtered: filters.length > 0 };

  const s = await sessionAggHybrid(db, siteId, period, filters);
  const sf = seFilter(filters, undefined, { siteId, startTs: period.startTs, endTs: period.endTs });
  let topSrc: { key: string; n: number } | null = null;
  const groupedAway = filters.some((f) => SOURCE_DIMS.has(f.dim));
  if (!groupedAway && s.sessions >= 30) {
    let usedHybridSrc = false;
    if (!filters.length && !period.subDay) {
      const split = hybridSplit(period);
      if (split.hasPast) {
        const rolledDayRows = await db.prepare(
          'SELECT day FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?',
        ).bind(siteId, split.pastStart, split.pastEnd).all<{ day: string }>();
        const rolledDays = new Set(rolledDayRows.results.map((r) => r.day));
        if (rolledDays.size > 0) {
          usedHybridSrc = true;
          const srcCounts = new Map<string, number>();
          const rollSrc = await db.prepare(`
            SELECT day, source AS key, COALESCE(SUM(sessions), 0) AS n
            FROM rollup_source_daily
            WHERE site_id = ? AND day BETWEEN ? AND ? AND source IS NOT NULL AND source != '(direct)'
            GROUP BY day, source
          `).bind(siteId, split.pastStart, split.pastEnd).all<{ day: string; key: string; n: number }>();
          for (const r of rollSrc.results) {
            if (rolledDays.has(r.day)) srcCounts.set(r.key, (srcCounts.get(r.key) ?? 0) + (r.n || 0));
          }
          const missingPast = recentPastSpans(period, split.pastStart, split.pastEnd)
            .filter((sp) => !rolledDays.has(sp.day));
          const liveRuns = await resolveContiguousLiveRuns(db, siteId, missingPast, split.today);
          for (const run of liveRuns) {
            const dayCase = buildLocalDayCaseSql(run.spans, 'started_at');
            const liveSrc = await db.prepare(`
              SELECT ${dayCase} AS local_day, source AS key, COUNT(*) AS n
              FROM sessions
              WHERE site_id = ? AND started_at >= ? AND started_at < ? AND source IS NOT NULL
              GROUP BY local_day, source
            `).bind(siteId, run.startTs, run.endTs).all<{ local_day: string | null; key: string; n: number }>();
            for (const r of liveSrc.results) {
              if (!r.local_day || rolledDays.has(r.local_day)) continue;
              srcCounts.set(r.key, (srcCounts.get(r.key) ?? 0) + (r.n || 0));
            }
          }
          for (const [key, n] of srcCounts) {
            if (!topSrc || n > topSrc.n) topSrc = { key, n };
          }
        }
      }
    }
    if (!usedHybridSrc) {
      topSrc = await db.prepare(
        `SELECT source AS key, COUNT(*) AS n FROM sessions
         WHERE site_id = ? AND started_at >= ? AND started_at < ? AND source IS NOT NULL${sf.sql ? ` AND ${sf.sql}` : ''}
         GROUP BY source ORDER BY n DESC LIMIT 1`,
      ).bind(siteId, period.startTs, period.endTs, ...sf.binds).first<{ key: string; n: number }>();
    }
  }

  const out: Alert[] = [];
  const pct = (x: number) => (x * 100).toFixed(1) + '%';
  const sev = (ratio: number): Alert['severity'] => (ratio >= 2 ? 'critical' : 'warning');
  const add = (id: string, ratio: number, title: string, detail: string, values?: Record<string, string>) =>
    out.push({ id, severity: sev(ratio), title, detail, values });

  const invalid = (ev.suspect_count + ev.bot_count) / pv;
  if (invalid > A.invalid_share) add('invalid_share', invalid / A.invalid_share,
    'High invalid-traffic share', `${pct(invalid)} of pageviews are bot/suspect (alert above ${pct(A.invalid_share)}).`,
    { share: pct(invalid), threshold: pct(A.invalid_share) });

  const dcShare = dc / pv;
  if (dcShare > A.datacenter_share) add('datacenter', dcShare / A.datacenter_share,
    'Lots of datacenter traffic', `${pct(dcShare)} of pageviews come from cloud/hosting IPs (alert above ${pct(A.datacenter_share)}).`,
    { share: pct(dcShare), threshold: pct(A.datacenter_share) });

  const fakeShare = fake / pv;
  if (fakeShare > A.fake_search_share) add('fake_search', fakeShare / A.fake_search_share,
    'Forged search-referrer traffic', `${pct(fakeShare)} of pageviews claim a search referrer but look forged (alert above ${pct(A.fake_search_share)}).`,
    { share: pct(fakeShare), threshold: pct(A.fake_search_share) });

  const zeroShare = zero / pv;
  // "interaction" here is the pointer/keyboard channel (migration 0021), not a
  // scroll — a headless scraper scrolls, so the old wording promised more than
  // the signal delivered
  if (zeroShare > A.zero_interaction_share) add('zero_interaction', zeroShare / A.zero_interaction_share,
    'Many no-interaction visits', `${pct(zeroShare)} of pageviews had no pointer / keyboard input and no leave signal (alert above ${pct(A.zero_interaction_share)}).`,
    { share: pct(zeroShare), threshold: pct(A.zero_interaction_share) });

  if (s.bounce_rate_single != null && s.sessions >= 30 && s.bounce_rate_single < A.bounce_low)
    out.push({ id: 'bounce_low', severity: 'warning', title: 'Implausibly low bounce rate',
      detail: `Single-page bounce is only ${pct(s.bounce_rate_single)} — real audiences rarely fall below ${pct(A.bounce_low)}; often automated multi-hit traffic.`,
      values: { share: pct(s.bounce_rate_single), threshold: pct(A.bounce_low) } });

  const ppv = ev.uv ? pv / ev.uv : 0;
  if (ppv > A.pages_per_visitor_high) add('pages_per_visitor', ppv / A.pages_per_visitor_high,
    'Very high pages per visitor', `${ppv.toFixed(1)} pages/visitor (alert above ${A.pages_per_visitor_high}) — can indicate scraping.`,
    { value: ppv.toFixed(1), threshold: String(A.pages_per_visitor_high) });

  // Concentration is only a finding about UNFILTERED traffic. Filter the
  // dashboard to one source and this alert fires at 100% by construction —
  // "ChatGPT is 100% of sessions" is a restatement of the filter, not a
  // diagnosis. The other alerts stay meaningful on a slice ("this slice is 80%
  // bot" is worth knowing), so only this one is suppressed.
  if (topSrc && s.sessions >= 30 && !groupedAway) {
    // denominator from the SAME table+predicate as topSrc.n, so the share stays
    // exact — ev.sessions is a per-day sum and would inflate the denominator
    const share = topSrc.n / s.sessions;
    if (share > A.source_concentration) add('source_concentration', share / A.source_concentration,
      'One source dominates', `“${topSrc.key}” is ${pct(share)} of sessions (alert above ${pct(A.source_concentration)}) — check for referral spam or forged referrers.`,
      { key: String(topSrc.key), share: pct(share), threshold: pct(A.source_concentration) });
  }

  // the console labels the panel when the numbers describe a slice, not the site
  return { alerts: out, pv, stats, thresholds: A, muted: false, filtered: filters.length > 0 };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/anomalies — recent baseline-anomaly reports (daily cron output,
// §6.4). Not period-scoped: always the most recent flags, newest/biggest first.
// ---------------------------------------------------------------------------

export async function anomalies(db: D1Database, siteId: string, limit = 40) {
  const rows = await db.prepare(
    `SELECT day, dimension, baseline, actual, deviation, evidence
     FROM anomaly_reports WHERE site_id = ? AND status = 'pending'
     ORDER BY day DESC, deviation DESC LIMIT ?`,
  ).bind(siteId, Math.min(Math.max(Number.isFinite(limit) ? limit : 40, 1), 100))
    .all<{ day: string; dimension: string; baseline: number; actual: number; deviation: number; evidence: string }>();
  return {
    anomalies: rows.results.map((r) => {
      let ev: { kind?: string; message?: string; top_sig?: string; unit?: string; dim?: string } = {};
      try { ev = JSON.parse(r.evidence || '{}'); } catch { /* malformed → fall back to dimension */ }
      return {
        day: r.day, dimension: r.dimension, baseline: r.baseline, actual: r.actual,
        deviation: r.deviation, kind: ev.kind ?? 'spike', message: ev.message ?? r.dimension,
        // structured extras (distribution findings) — lets the console localise
        top_sig: ev.top_sig ?? null, unit: ev.unit ?? null,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/funnel?steps=<json> — ordered conversion funnel (M3).
// A step is { type:'page', value:'/path' } or { type:'event', value:'signup' }.
// A visitor reaches step k when the FIRST occurrence of each step 0..k is
// non-decreasing in time (t0 ≤ t1 ≤ … ≤ tk) — "first-occurrence" ordering,
// computed entirely in SQL (per-visitor step mins, then monotonic counts).
// ---------------------------------------------------------------------------

export interface FunnelStep { type: 'page' | 'event'; value: string }

export interface FunnelOptions {
  breakdown?: string | null;
  /** 'ordered' (default: t0 <= t1 <= ... <= tk) or 'any' (all steps 0..k matched in any order) */
  order?: 'ordered' | 'any' | string | null;
  /** conversion window from step 0: 'period' (default) | '1h' | '1d' | '7d' | '30d' */
  window?: 'period' | '1h' | '1d' | '7d' | '30d' | string | null;
  /** 'clean' (verdict='clean', default) or 'human' (verdict NOT IN ('bot','crawler')) */
  traffic?: 'clean' | 'human' | string | null;
  /** 'all' (default) or 'new' (first_seen within this period) */
  visitors?: 'all' | 'new' | string | null;
}

const FUNNEL_WINDOW_MS: Record<string, number> = {
  '1h': 3_600_000,
  '1d': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};

/** Event columns the funnel CTE needs: step matching, the behaviour deltas that
 *  explain a drop, and the dimensions a segment breakdown can group by. */
const FUNNEL_EV_COLS = [
  'visitor_id', 'ts', 'event', 'path', 'duration_ms', 'scroll_depth',
  'err_count', 'rage_count', 'dead_count', 'quick_back_count',
  'country', 'device_type', 'browser', 'os',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'ref_domain',
  'release', 'props',
].join(', ');

/** Segment dimensions a funnel can be broken down by (all live on the event
 *  row, so one CTE covers them). A visitor's value is the FIRST one seen. */
const FUNNEL_SEG: Record<string, string> = {
  source: "COALESCE(utm_source, ref_domain, '(direct)')",
  medium: "COALESCE(NULLIF(utm_medium, ''), '(none)')",
  campaign: "COALESCE(NULLIF(utm_campaign, ''), '(none)')",
  keyword: "COALESCE(NULLIF(utm_term, ''), '(none)')",
  landing: "COALESCE(NULLIF(path, ''), '(unknown)')",
  country: "COALESCE(NULLIF(country, ''), '(unknown)')",
  device: "COALESCE(NULLIF(device_type, ''), '(unknown)')",
  browser: "COALESCE(NULLIF(browser, ''), '(unknown)')",
  os: "COALESCE(NULLIF(os, ''), '(unknown)')",
  release: "COALESCE(NULLIF(release, ''), NULLIF(json_extract(props, '$.release'), ''), '(none)')",
};
export const FUNNEL_BREAKDOWNS = Object.keys(FUNNEL_SEG);

/** Earliest-by-ts value of `expr` within a GROUP BY visitor (zero-padded ts
 *  prefix makes the lexical MIN the chronological first, then it is sliced off). */
const firstBy = (expr: string, cond?: string) =>
  `SUBSTR(MIN(${cond ? `CASE WHEN ${cond} THEN ` : ''}printf('%020d', ts) || ${expr}${cond ? ' END' : ''}), 21)`;

/** SQL that matches one funnel step (one bind: the step value). */
const stepMatch = (s: FunnelStep) => (s.type === 'page' ? "event = 'pageview' AND path = ?" : 'event = ?');

/** "Reached step k" — ordered or any-order, optionally bounded by a conversion window. */
function reachedSQL(k: number, order: 'ordered' | 'any', windowMs: number | null): string {
  const c = ['t0 IS NOT NULL'];
  for (let j = 1; j <= k; j++) {
    c.push(`t${j} IS NOT NULL`);
    if (order === 'ordered') {
      c.push(`t${j} >= t${j - 1}`);
      if (windowMs != null) c.push(`(t${j} - t0) <= ${windowMs}`);
    } else if (windowMs != null) {
      c.push(`ABS(t${j} - t0) <= ${windowMs}`);
    }
  }
  return c.join(' AND ');
}

function normalizeFunnelOpts(opts: FunnelOptions = {}) {
  const order: 'ordered' | 'any' = opts.order === 'any' ? 'any' : 'ordered';
  const windowKey = opts.window && opts.window in FUNNEL_WINDOW_MS ? opts.window : 'period';
  const windowMs = windowKey in FUNNEL_WINDOW_MS ? FUNNEL_WINDOW_MS[windowKey] : null;
  const traffic: 'clean' | 'human' = opts.traffic === 'human' ? 'human' : 'clean';
  const visitors: 'all' | 'new' = opts.visitors === 'new' ? 'new' : 'all';
  const segDim = opts.breakdown && FUNNEL_SEG[opts.breakdown] ? opts.breakdown : null;
  return { order, windowKey, windowMs, traffic, visitors, segDim };
}

function funnelCte(
  steps: FunnelStep[], tables: string[], siteId: string, period: Period,
  filters: Filter[], opts: FunnelOptions = {}, segDim?: string | null,
): { sql: string; binds: unknown[] } {
  const norm = normalizeFunnelOpts(opts);
  const ef = evFilter(filters, undefined, { siteId, startTs: period.startTs, endTs: period.endTs });
  const conds: string[] = [];
  const extraBinds: unknown[] = [];
  conds.push(norm.traffic === 'human' ? "verdict NOT IN ('bot','crawler')" : "verdict = 'clean'");
  if (norm.visitors === 'new') {
    conds.push('visitor_id IN (SELECT visitor_id FROM visitor_profiles WHERE site_id = ? AND first_seen >= ? AND first_seen < ?)');
    extraBinds.push(siteId, period.startTs, period.endTs);
  }
  if (ef.sql) { conds.push(ef.sql); extraBinds.push(...ef.binds); }
  const u = unionOver(tables, FUNNEL_EV_COLS, siteId, period.startTs, period.endTs, conds.join(' AND '), extraBinds);

  const binds: unknown[] = [...u.binds];
  const cols: string[] = [];
  steps.forEach((s, i) => {
    const m = stepMatch(s);
    binds.push(s.value);
    cols.push(`MIN(CASE WHEN ${m} THEN ts END) AS t${i}`);
    binds.push(s.value);
    cols.push(`${firstBy("COALESCE(path,'')", m)} AS p${i}`);
  });
  cols.push(`${firstBy("COALESCE(country,'')")} AS v_country`);
  cols.push(`${firstBy("COALESCE(device_type,'')")} AS v_device`);
  if (segDim) {
    const segCond = segDim === 'landing' ? "event = 'pageview'" : undefined;
    cols.push(`${firstBy(FUNNEL_SEG[segDim], segCond)} AS seg`);
  }

  const ladder = steps.map((_, i) => i).reverse()
    .map((k) => `WHEN ${reachedSQL(k, norm.order, norm.windowMs)} THEN ${k}`).join(' ');

  return {
    binds,
    sql: `WITH RECURSIVE ev AS (${u.sql}),
      per AS (SELECT visitor_id, ${cols.join(', ')} FROM ev GROUP BY visitor_id),
      reach AS (SELECT *, CASE ${ladder} ELSE -1 END AS last_step FROM per)`,
  };
}

export interface FunnelFriction {
  droppers: number;
  avg_dwell_ms: number | null;
  avg_scroll: number | null;
  rage_visitors: number; dead_visitors: number; err_visitors: number; quick_back_visitors: number;
  rage: number; dead: number; err: number; quick_backs: number;
  top_error?: string | null;
  top_dead_el?: string | null;
}

export async function funnel(
  db: D1Database, siteId: string, period: Period, steps: FunnelStep[],
  filters: Filter[] = [], opts: FunnelOptions = {},
) {
  const clean = steps
    .filter((s) => s && (s.type === 'page' || s.type === 'event') && typeof s.value === 'string' && s.value)
    .slice(0, 8);
  if (clean.length < 2) throw new ApiError(400, 'funnel needs 2–8 steps');
  const norm = normalizeFunnelOpts(opts);
  const segDim = norm.segDim;

  const empty = {
    steps: clean.map((s) => ({ ...s, visitors: 0, dropped: 0, median_gap_ms: null, friction: null })),
    breakdown: null,
    revenue_summary: { revenue: 0, orders: 0, paying_visitors: 0, rpv: 0 },
    clean_only: norm.traffic === 'clean',
    options: { order: norm.order, window: norm.windowKey, traffic: norm.traffic, visitors: norm.visitors },
  };
  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length === 0) return empty;

  const N = clean.length;
  const cte = funnelCte(clean, tables, siteId, period, filters, opts);

  const gapCase = clean.slice(1).map((_, k) => {
    const i = k + 1;
    const expr = norm.order === 'any' ? `ABS(r.t${i} - r.t${i - 1})` : `r.t${i} - r.t${i - 1}`;
    return `WHEN ${i} THEN ${expr}`;
  }).join(' ');
  const ladderRows = await db.prepare(`${cte.sql},
    idx(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM idx WHERE i < ${N - 1}),
    cnt AS (
      SELECT idx.i AS i, COALESCE(SUM(CASE WHEN r.last_step >= idx.i THEN 1 ELSE 0 END), 0) AS c
      FROM idx LEFT JOIN reach r ON r.last_step >= idx.i
      GROUP BY idx.i
    ),
    g AS (
      SELECT idx.i AS i, CASE idx.i ${gapCase} END AS gp
      FROM idx JOIN reach r ON idx.i >= 1 AND r.last_step >= idx.i
    ),
    gm AS (SELECT i, MAX(CASE WHEN q <= 1 THEN gp END) AS med
           FROM (SELECT i, gp, NTILE(2) OVER (PARTITION BY i ORDER BY gp) AS q FROM g)
           GROUP BY i)
    SELECT cnt.i AS i, cnt.c AS c, gm.med AS med FROM cnt LEFT JOIN gm ON gm.i = cnt.i ORDER BY cnt.i
  `).bind(...cte.binds).all<{ i: number; c: number; med: number | null }>();

  const counts = new Array(N).fill(0);
  const gapMs: Array<number | null> = new Array(N).fill(null);
  for (const r of ladderRows.results) { counts[r.i] = r.c ?? 0; gapMs[r.i] = r.med ?? null; }

  const frictionByStep = new Map<number, FunnelFriction>();
  try {
    const pathCase = clean.map((_, i) => `WHEN ${i} THEN r.p${i}`).join(' ');
    const tsCase = clean.map((_, i) => `WHEN ${i} THEN r.t${i}`).join(' ');
    const fr = await db.prepare(`${cte.sql},
      fr AS (
        SELECT r.last_step AS i, r.visitor_id AS vid,
               SUM(COALESCE(e.duration_ms, 0)) AS dwell,
               MAX(COALESCE(e.scroll_depth, 0)) AS scr,
               SUM(COALESCE(e.rage_count, 0)) AS rage,
               SUM(COALESCE(e.dead_count, 0)) AS dead,
               SUM(COALESCE(e.err_count, 0)) AS err,
               MAX(COALESCE(e.quick_back_count, 0), CASE WHEN SUM(COALESCE(e.duration_ms, 0)) > 0 AND SUM(COALESCE(e.duration_ms, 0)) < 3000 THEN 1 ELSE 0 END) AS qb
        FROM reach r JOIN ev e ON e.visitor_id = r.visitor_id
        WHERE r.last_step >= 0
          AND e.path = CASE r.last_step ${pathCase} END
          AND e.ts >= CASE r.last_step ${tsCase} END
        GROUP BY r.last_step, r.visitor_id
      )
      SELECT i, COUNT(*) AS n, AVG(dwell) AS avg_dwell, AVG(NULLIF(scr, 0)) AS avg_scroll,
             SUM(rage > 0) AS nr, SUM(dead > 0) AS nd, SUM(err > 0) AS ne, SUM(qb > 0) AS nq,
             SUM(rage) AS rage, SUM(dead) AS dead, SUM(err) AS err, SUM(qb) AS qb
      FROM fr GROUP BY i
    `).bind(...cte.binds).all<Record<string, number>>();
    for (const r of fr.results) {
      frictionByStep.set(r.i, {
        droppers: r.n ?? 0,
        avg_dwell_ms: r.avg_dwell != null ? Math.round(r.avg_dwell) : null,
        avg_scroll: r.avg_scroll != null ? Math.round(r.avg_scroll) : null,
        rage_visitors: r.nr ?? 0, dead_visitors: r.nd ?? 0, err_visitors: r.ne ?? 0, quick_back_visitors: r.nq ?? 0,
        rage: r.rage ?? 0, dead: r.dead ?? 0, err: r.err ?? 0, quick_backs: r.qb ?? 0,
        top_error: null, top_dead_el: null,
      });
    }
    // Sample top JS error message and dead-clicked element for steps with errors/dead clicks
    const detailRows = await db.prepare(`${cte.sql}
      SELECT r.last_step AS i, e.props AS props
      FROM reach r JOIN ev e ON e.visitor_id = r.visitor_id
      WHERE r.last_step >= 0 AND r.last_step < ${N - 1}
        AND e.path = CASE r.last_step ${pathCase} END
        AND e.ts >= CASE r.last_step ${tsCase} END
        AND (COALESCE(e.err_count, 0) > 0 OR COALESCE(e.dead_count, 0) > 0)
        AND e.props IS NOT NULL
      LIMIT 120
    `).bind(...cte.binds).all<{ i: number; props: string }>();
    const errCounts = new Map<number, Map<string, number>>();
    const deadCounts = new Map<number, Map<string, number>>();
    for (const d of detailRows.results) {
      try {
        const p = JSON.parse(d.props) as { err?: Array<{ m?: string; n?: number }>; ck?: Array<{ s?: string; d?: number }> };
        if (Array.isArray(p.err)) {
          let em = errCounts.get(d.i); if (!em) { em = new Map(); errCounts.set(d.i, em); }
          for (const item of p.err) if (item?.m) em.set(item.m, (em.get(item.m) || 0) + (item.n || 1));
        }
        if (Array.isArray(p.ck)) {
          let dm = deadCounts.get(d.i); if (!dm) { dm = new Map(); deadCounts.set(d.i, dm); }
          for (const item of p.ck) if (item?.s && item.d) dm.set(item.s, (dm.get(item.s) || 0) + item.d);
        }
      } catch { /* ignore malformed props */ }
    }
    for (const [stepIdx, f] of frictionByStep.entries()) {
      const em = errCounts.get(stepIdx);
      if (em && em.size) f.top_error = [...em.entries()].sort((a, b) => b[1] - a[1])[0][0].slice(0, 120);
      const dm = deadCounts.get(stepIdx);
      if (dm && dm.size) f.top_dead_el = [...dm.entries()].sort((a, b) => b[1] - a[1])[0][0].slice(0, 64);
    }
  } catch (err) {
    console.error('funnel friction unavailable', err);
  }

  // Revenue attributed to visitors who completed the funnel
  let revenueSummary = { revenue: 0, orders: 0, paying_visitors: 0, rpv: 0 };
  try {
    const revRow = await db.prepare(`${cte.sql}
      SELECT ROUND(COALESCE(SUM(rv.amount_usd), 0), 2) AS revenue,
             COUNT(rv.id) AS orders,
             COUNT(DISTINCT rv.visitor_id) AS paying_visitors
      FROM reach r
      JOIN revenue_events rv ON rv.site_id = ? AND rv.visitor_id = r.visitor_id
        AND rv.ts >= ? AND rv.ts < ?
      WHERE r.last_step >= ${N - 1}
    `).bind(...cte.binds, siteId, period.startTs, period.endTs).first<{ revenue: number; orders: number; paying_visitors: number }>();
    if (revRow) {
      const entered = counts[0] || 0;
      revenueSummary = {
        revenue: revRow.revenue ?? 0,
        orders: revRow.orders ?? 0,
        paying_visitors: revRow.paying_visitors ?? 0,
        rpv: entered > 0 ? Math.round(((revRow.revenue ?? 0) / entered) * 100) / 100 : 0,
      };
    }
  } catch { /* revenue_events optional pre-0023 */ }

  const stepsOut = clean.map((s, i) => ({
    type: s.type, value: s.value,
    visitors: counts[i],
    dropped: i < N - 1 ? Math.max(counts[i] - counts[i + 1], 0) : 0,
    median_gap_ms: gapMs[i],
    friction: i < N - 1 ? frictionByStep.get(i) ?? null : null,
  }));

  // ── optional per-segment ladder
  let breakdown: { dim: string; rows: Array<{ key: string; counts: number[]; conv: number }> } | null = null;
  if (segDim) {
    const segCte = funnelCte(clean, tables, siteId, period, filters, opts, segDim);
    const sums = clean.map((_, i) => `SUM(last_step >= ${i}) AS c${i}`).join(', ');
    const rows = await db.prepare(`${segCte.sql}
      SELECT COALESCE(NULLIF(seg, ''), '(unknown)') AS key, ${sums}
      FROM reach WHERE last_step >= 0 GROUP BY key ORDER BY c0 DESC LIMIT 12
    `).bind(...segCte.binds).all<Record<string, string | number>>();
    breakdown = {
      dim: segDim,
      rows: rows.results.map((r) => {
        const cs = clean.map((_, i) => Number(r[`c${i}`] ?? 0));
        return { key: String(r.key), counts: cs, conv: cs[0] ? cs[N - 1] / cs[0] : 0 };
      }),
    };
  }

  return {
    steps: stepsOut,
    breakdown,
    revenue_summary: revenueSummary,
    clean_only: norm.traffic === 'clean',
    options: { order: norm.order, window: norm.windowKey, traffic: norm.traffic, visitors: norm.visitors },
  };
}

export async function funnelDropoff(
  db: D1Database, siteId: string, period: Period, steps: FunnelStep[],
  stepIndex: number, filters: Filter[] = [], limit = 50, opts: FunnelOptions = {},
) {
  const clean = steps
    .filter((s) => s && (s.type === 'page' || s.type === 'event') && typeof s.value === 'string' && s.value)
    .slice(0, 8);
  if (clean.length < 2) throw new ApiError(400, 'funnel needs 2–8 steps');
  const i = Math.min(Math.max(stepIndex, 0), clean.length - 2);
  const n = Math.min(Math.max(limit, 1), 200);

  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length === 0) return { step: i, rows: [] };

  const cte = funnelCte(clean, tables, siteId, period, filters, opts);
  const rows = await db.prepare(`${cte.sql}
    SELECT visitor_id, t${i} AS reached_at, v_country AS country, v_device AS device_type
    FROM reach WHERE last_step = ${i} ORDER BY reached_at DESC LIMIT ?
  `).bind(...cte.binds, n).all<Record<string, unknown>>();

  return { step: i, rows: rows.results };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/traffic?verdict=&min_score=&limit= — drill-down list (§11.2)
// ---------------------------------------------------------------------------

const VERDICT_BY_RANK: Record<number, string> = { 4: 'bot', 3: 'crawler', 2: 'suspect', 1: 'clean' };

// ---------------------------------------------------------------------------
// GET /sites/:id/ctit — conversion-timing distribution (CTIT paradigm from
// mobile attribution, applied to web): time from session start to each goal
// event, clean traffic only. Two fraud shapes to watch: a spike in the 0–10s
// bucket (injection-like — conversions faster than a human can act) and a
// near-flat distribution at volume (flooding-like — no natural clustering).
// Only the spike is auto-flagged; flatness needs volume and stays visual.
// ---------------------------------------------------------------------------

const CTIT_BUCKETS: Array<{ key: string; label: string; maxMs: number }> = [
  { key: 'b0', label: '<10s', maxMs: 10_000 },
  { key: 'b1', label: '10–30s', maxMs: 30_000 },
  { key: 'b2', label: '30–60s', maxMs: 60_000 },
  { key: 'b3', label: '1–3m', maxMs: 180_000 },
  { key: 'b4', label: '3–10m', maxMs: 600_000 },
  { key: 'b5', label: '>10m', maxMs: Number.MAX_SAFE_INTEGER },
];
/** Auto-flag threshold: ≥30 conversions and ≥30% inside 10s of session start. */
const CTIT_MIN_N = 30;
const CTIT_FAST_SHARE = 0.3;

/** Max rows pulled into a single-pass percentile/histogram computation so high-
 *  volume sites (hundreds of thousands of custom events or vitals rows) never
 *  trigger D1's 10s overload window while keeping p50/p75 within <0.5% error. */
const CTIT_SAMPLE_LIMIT = 10_000;
const VITALS_SAMPLE_LIMIT = 12_000;

/** Exact NTILE(4)-equivalent quartile helper over an ascending numeric array.
 *  q=2 → p50 (median), q=3 → p75. Matches SQLite MAX(CASE WHEN NTILE(4) <= q). */
function quartileAt(sorted: number[], q: 2 | 3): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  if (n < 4) return q === 3 ? sorted[n - 1] : sorted[Math.floor((n - 1) / 2)];
  const idx = Math.min(n - 1, Math.ceil((n * q) / 4) - 1);
  return sorted[idx];
}

export async function conversionTiming(db: D1Database, siteId: string, period: Period) {
  const empty = { n: 0, fast_share: null as number | null, median_ms: null as number | null, buckets: [] as unknown[], flag: null as string | null, sampled: false };
  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length === 0) return empty;

  // Single bounded pass (most recent custom events joined to their sessions)
  // computes both bucket histogram and median without sorting 250k+ rows twice.
  const parts = tables.map((t) => `
    SELECT e.ts AS ts, e.ts - s.started_at AS delta FROM ${t} e
    JOIN sessions s ON s.site_id = e.site_id AND s.session_id = e.session_id
    WHERE e.site_id = ? AND e.ts >= ? AND e.ts < ?
      AND e.event NOT IN (${RESERVED_EVENTS_SQL})
      AND e.verdict NOT IN ('bot','crawler')
      AND e.ts >= s.started_at`);
  const binds = tables.flatMap(() => [siteId, period.startTs, period.endTs]);
  const res = await db.prepare(`
    SELECT delta FROM (${unionAllBalanced(parts)})
    ORDER BY ts DESC LIMIT ?
  `).bind(...binds, CTIT_SAMPLE_LIMIT).all<{ delta: number }>();

  const deltas: number[] = [];
  const counts = CTIT_BUCKETS.map(() => 0);
  for (const r of res.results) {
    const d = Number(r.delta);
    if (!Number.isFinite(d) || d < 0) continue;
    deltas.push(d);
    for (let i = 0; i < CTIT_BUCKETS.length; i++) {
      if (d < CTIT_BUCKETS[i].maxMs) { counts[i]++; break; }
    }
  }
  const n = deltas.length;
  if (!n) return empty;
  deltas.sort((a, b) => a - b);
  const p50 = quartileAt(deltas, 2);
  const fastShare = counts[0] / n;
  return {
    n,
    fast_share: Math.round(fastShare * 1e4) / 1e4,
    median_ms: p50,
    buckets: CTIT_BUCKETS.map((b, i) => ({ label: b.label, n: counts[i] })),
    flag: n >= CTIT_MIN_N && fastShare >= CTIT_FAST_SHARE ? 'fast_spike' : null,
    sampled: res.results.length >= CTIT_SAMPLE_LIMIT,
  };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/vitals — Core Web Vitals (p75 + Google rating), clean traffic
// only. Values ride the initial load's first behavior carrier, so each row is
// one measured page load. Computed in ONE bounded pass over idx_evYYYYMM_vitals
// (replacing 6 full-partition NTILE(4) scans that overloaded D1 on busy sites).
// ---------------------------------------------------------------------------

/** Google's CWV thresholds: [good ≤, poor >] per metric. */
const VITAL_THRESHOLDS: Record<string, [number, number]> = {
  lcp_ms: [2500, 4000], cls: [0.1, 0.25], inp_ms: [200, 500],
  fcp_ms: [1800, 3000], ttfb_ms: [800, 1800],
};
const vitalRating = (metric: string, v: number | null): string | null => {
  if (v == null) return null;
  const t = VITAL_THRESHOLDS[metric];
  return v <= t[0] ? 'good' : v <= t[1] ? 'needs_improvement' : 'poor';
};

export async function vitals(db: D1Database, siteId: string, period: Period, filters: Filter[] = []) {
  const tables = await eventTables(db, period.startTs, period.endTs);
  const empty = { metrics: {}, pages: [], samples: 0, sampled: false };
  if (tables.length === 0) return empty;
  const ef = evFilter(filters, undefined, { siteId, startTs: period.startTs, endTs: period.endTs });
  // Predicate matches idx_evYYYYMM_vitals partial index exactly.
  const base = `event IN ('page_leave','page_pulse')
    AND (lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL OR fcp_ms IS NOT NULL OR ttfb_ms IS NOT NULL)
    AND verdict NOT IN ('bot','crawler')`
    + (ef.sql ? ` AND ${ef.sql}` : '');
  const u = unionOver(tables, 'ts, hostname, path, lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms', siteId, period.startTs, period.endTs, base, ef.binds);

  const res = await db.prepare(`
    SELECT hostname, path, lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms
    FROM (${u.sql})
    ORDER BY ts DESC LIMIT ?
  `).bind(...u.binds, VITALS_SAMPLE_LIMIT).all<{
    hostname: string; path: string;
    lcp_ms: number | null; cls: number | null; inp_ms: number | null; fcp_ms: number | null; ttfb_ms: number | null;
  }>();

  const cols = Object.keys(VITAL_THRESHOLDS) as Array<'lcp_ms' | 'cls' | 'inp_ms' | 'fcp_ms' | 'ttfb_ms'>;
  const buckets: Record<string, number[]> = { lcp_ms: [], cls: [], inp_ms: [], fcp_ms: [], ttfb_ms: [] };
  const pageLcp = new Map<string, { hostname: string; path: string; vals: number[] }>();

  for (const r of res.results) {
    for (const col of cols) {
      const v = r[col];
      if (v != null && Number.isFinite(Number(v))) buckets[col].push(Number(v));
    }
    if (r.lcp_ms != null && Number.isFinite(Number(r.lcp_ms))) {
      const k = `${r.hostname}\0${r.path}`;
      let entry = pageLcp.get(k);
      if (!entry) { entry = { hostname: r.hostname, path: r.path, vals: [] }; pageLcp.set(k, entry); }
      entry.vals.push(Number(r.lcp_ms));
    }
  }

  const metrics: Record<string, { p75: number | null; count: number; rating: string | null }> = {};
  let samples = 0;
  for (const col of cols) {
    const arr = buckets[col];
    arr.sort((a, b) => a - b);
    const p75 = quartileAt(arr, 3);
    metrics[col] = { p75, count: arr.length, rating: vitalRating(col, p75) };
    samples = Math.max(samples, arr.length);
  }

  // slowest pages by LCP p75 (≥3 measured loads so one outlier isn't a "page")
  const pages: Array<{ hostname: string; path: string; n: number; lcp_p75: number; rating: string | null }> = [];
  for (const entry of pageLcp.values()) {
    if (entry.vals.length < 3) continue;
    entry.vals.sort((a, b) => a - b);
    const p75 = quartileAt(entry.vals, 3);
    if (p75 == null) continue;
    pages.push({
      hostname: entry.hostname,
      path: entry.path,
      n: entry.vals.length,
      lcp_p75: p75,
      rating: vitalRating('lcp_ms', p75),
    });
  }
  pages.sort((a, b) => b.lcp_p75 - a.lcp_p75);

  return {
    metrics,
    samples,
    sampled: res.results.length >= VITALS_SAMPLE_LIMIT,
    pages: pages.slice(0, 10),
  };
}

export async function traffic(
  db: D1Database, siteId: string, period: Period,
  opts: { verdict?: string | null; minScore?: number; limit?: number },
  filters: Filter[] = [],
) {
  const limit = Math.min(Math.max(Number.isFinite(opts.limit) ? opts.limit! : 50, 1), 1000);
  const conds = ['site_id = ?', 'ts >= ?', 'ts < ?'];
  const binds: unknown[] = [siteId, period.startTs, period.endTs];
  if (opts.verdict && ['clean', 'suspect', 'bot', 'crawler'].includes(opts.verdict)) {
    conds.push('verdict = ?');
    binds.push(opts.verdict);
  }
  if (opts.minScore !== undefined && !Number.isNaN(opts.minScore)) {
    conds.push('bot_score >= ?');
    binds.push(opts.minScore);
  }
  const ef = evFilter(filters, undefined, { siteId, startTs: period.startTs, endTs: period.endTs });
  if (ef.sql) { conds.push(ef.sql); binds.push(...ef.binds); }

  // Aggregate by VISITOR (not per event): worst score/verdict, OR'd evidence
  // flags (bits are disjoint, so Σ MAX(flags & bit) = bitwise OR), event/session
  // counts, and a representative agent. Group per month table, then merge the
  // same visitor across months in the isolate.
  const flagsOr = ALL_FLAGS.map((n) => `MAX(bot_flags & ${FLAG[n]})`).join(' + ');
  type V = {
    visitor_id: string; events: number; sessions: number; bot_score: number;
    flags_or: number; verdict_rank: number; last_ts: number; first_ts: number;
    country: string | null; browser: string | null; os: string | null; asn_type: string | null; path: string | null;
  };
  const acc = new Map<string, V>();
  for (const table of await eventTables(db, period.startTs, period.endTs)) {
    const rows = await db.prepare(`
      SELECT visitor_id,
        COUNT(*) AS events,
        COUNT(DISTINCT session_id) AS sessions,
        MAX(bot_score) AS bot_score,
        (${flagsOr}) AS flags_or,
        MAX(CASE verdict WHEN 'bot' THEN 4 WHEN 'crawler' THEN 3 WHEN 'suspect' THEN 2 ELSE 1 END) AS verdict_rank,
        MAX(ts) AS last_ts, MIN(ts) AS first_ts,
        MAX(country) AS country, MAX(browser) AS browser, MAX(os) AS os,
        MAX(asn_type) AS asn_type, MAX(path) AS path
      FROM ${table} WHERE ${conds.join(' AND ')}
      GROUP BY visitor_id ORDER BY bot_score DESC LIMIT ?
    `).bind(...binds, limit).all<V>();
    for (const r of rows.results) {
      const p = acc.get(r.visitor_id);
      if (!p) { acc.set(r.visitor_id, r); continue; }
      p.events += r.events; p.sessions += r.sessions;
      p.bot_score = Math.max(p.bot_score, r.bot_score);
      p.flags_or |= r.flags_or;
      p.verdict_rank = Math.max(p.verdict_rank, r.verdict_rank);
      if (r.last_ts > p.last_ts) { p.last_ts = r.last_ts; p.path = r.path; }
      p.first_ts = Math.min(p.first_ts, r.first_ts);
      p.country ??= r.country; p.browser ??= r.browser; p.os ??= r.os; p.asn_type ??= r.asn_type;
    }
  }
  const rows = [...acc.values()]
    .sort((a, b) => b.bot_score - a.bot_score || b.last_ts - a.last_ts)
    .slice(0, limit)
    .map((v) => ({
      visitor_id: v.visitor_id, events: v.events, sessions: v.sessions,
      bot_score: v.bot_score, bot_flags: v.flags_or, verdict: VERDICT_BY_RANK[v.verdict_rank] ?? 'clean',
      last_ts: v.last_ts, first_ts: v.first_ts,
      country: v.country, browser: v.browser, os: v.os, asn_type: v.asn_type, path: v.path,
    }));
  return { rows };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/visitors?path=&limit= — visitor finder (journey entry point)
// ---------------------------------------------------------------------------

const VERDICT_OF_RANK: Record<number, string> = { 1: 'clean', 2: 'suspect', 3: 'crawler', 4: 'bot' };

/** Visitors active in the period, newest activity first. With `path`, only
 *  visitors who had a pageview on that path (exact match; trailing '*' =
 *  prefix) — answers "who opened the payment page?" — and the aggregates then
 *  cover just the matching events. Verdict shown is the visitor's worst. */
export async function visitorsList(
  db: D1Database, siteId: string, period: Period,
  opts: { path?: string | null; limit?: number; verdict?: string | null },
) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length === 0) return { path: opts.path ?? null, rows: [] };
  const wantRank = Number(Object.keys(VERDICT_OF_RANK).find((k) => VERDICT_OF_RANK[Number(k)] === opts.verdict) ?? -1);
  const verdictCond = wantRank > 0 ? ' AND vrank = ?' : '';
  const verdictBinds = wantRank > 0 ? [wantRank] : [];

  let pathCond = '';
  const pathBinds: unknown[] = [];
  if (opts.path) {
    if (opts.path.endsWith('*')) {
      pathCond = " AND path LIKE ? || '%'";
      pathBinds.push(opts.path.slice(0, -1));
    } else {
      pathCond = ' AND path = ?';
      pathBinds.push(opts.path);
    }
  }
  const parts = tables.map((t) =>
    `SELECT visitor_id, session_id, event, verdict, country, device_type, browser, os, path, ts FROM ${t}
     WHERE site_id = ? AND ts >= ? AND ts < ?${pathCond}`);
  const binds = tables.flatMap(() => [siteId, period.startTs, period.endTs, ...pathBinds]);

  const rows = await db.prepare(`
    SELECT visitor_id,
      COALESCE(SUM(event = 'pageview'), 0) AS pv,
      COUNT(DISTINCT session_id) AS sessions,
      MIN(ts) AS first_ts, MAX(ts) AS last_ts,
      MAX(CASE verdict WHEN 'bot' THEN 4 WHEN 'crawler' THEN 3 WHEN 'suspect' THEN 2 ELSE 1 END) AS vrank,
      MAX(country) AS country, MAX(device_type) AS device_type,
      MAX(browser) AS browser, MAX(os) AS os,
      COALESCE(SUM(event NOT IN ('pageview','page_leave','page_pulse','outbound_click','identify')), 0) AS goals
    FROM (${unionAllBalanced(parts)})
    GROUP BY visitor_id
    HAVING pv > 0${verdictCond}
    ORDER BY last_ts DESC LIMIT ?
  `).bind(...binds, ...verdictBinds, limit).all<Record<string, unknown> & { vrank: number }>();

  return {
    path: opts.path ?? null,
    rows: rows.results.map(({ vrank, ...r }) => ({ ...r, verdict: VERDICT_OF_RANK[vrank] ?? 'clean' })),
  };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/visitors/:vid/profile
// ---------------------------------------------------------------------------

/** Event-trail cap for the journey timeline (newest first). */
const PROFILE_EVENTS_MAX = 300;

export async function visitorProfile(db: D1Database, siteId: string, vid: string, period: Period) {
  const profile = await db.prepare(
    'SELECT * FROM visitor_profiles WHERE site_id = ? AND visitor_id = ?',
  ).bind(siteId, vid).first();

  const sessions = await db.prepare(`
    SELECT session_id, entry_page, exit_page, pageviews, duration_ms, had_interaction, had_pointer,
           is_bounce, source, medium, campaign, bot_score, verdict, started_at, last_active_at
    FROM sessions WHERE site_id = ? AND visitor_id = ? ORDER BY started_at DESC LIMIT 50
  `).bind(siteId, vid).all();

  // session_id groups the timeline; hostname disambiguates multi-domain sites;
  // props carries custom-event payloads (e.g. revenue) for display.
  // page_pulse rows are included: they carry the per-page behavior deltas
  // (dwell, errors, rage/dead clicks, click targets) the timeline folds into
  // each pageview. The behavior columns arrived late (migration 0017) — a
  // partition that predates them falls back to the base column set.
  const BASE_COLS = `ts, event, session_id, hostname, path, referrer, duration_ms, scroll_depth,
             had_interaction, props, bot_score, verdict, bot_flags, score_stage`;
  const events: unknown[] = [];
  for (const table of (await eventTables(db, period.startTs, period.endTs)).reverse()) {
    if (events.length >= PROFILE_EVENTS_MAX) break;
    const sql = (cols: string) =>
      `SELECT ${cols} FROM ${table} WHERE site_id = ? AND visitor_id = ? ORDER BY ts DESC LIMIT ?`;
    let rows;
    try {
      rows = await db.prepare(sql(`${BASE_COLS}, err_count, rage_count, dead_count`)).bind(siteId, vid, PROFILE_EVENTS_MAX - events.length).all();
    } catch {
      rows = await db.prepare(sql(BASE_COLS)).bind(siteId, vid, PROFILE_EVENTS_MAX - events.length).all();
    }
    events.push(...rows.results);
  }

  // one line of identity context for the journey header (latest pageview wins)
  let context: Record<string, unknown> | null = null;
  for (const table of (await eventTables(db, period.startTs, period.endTs)).reverse()) {
    context = await db.prepare(`
      SELECT country, region, city, device_type, browser, os, screen_w, screen_h, lang, asn_type
      FROM ${table} WHERE site_id = ? AND visitor_id = ? AND event = 'pageview' ORDER BY ts DESC LIMIT 1
    `).bind(siteId, vid).first<Record<string, unknown>>();
    if (context) break;
  }

  return { profile, sessions: sessions.results, events, context };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/adguard — ad-protection impact estimate & panel data (§7.5,
// §11.5). For each tier (loose/balanced/strict) it estimates the block rate and
// a false-positive rate ("share of blocked traffic that shows human-interaction
// traits", §7.5), plus the block-reason distribution, top blocked source
// channels, and the daily block-volume trend. All from stored verdicts/flags —
// a preview of what a tier would do, so owners can tune before enforcing.
//
// Tier block sets (mirrors the SDK's client-side decision, §7.2):
//   loose    — block every non-clean pageview
//   balanced — block bot/crawler always; suspect only without interaction
//   strict   — additionally block clean pageviews that showed no interaction
// "Engaged" ≈ the zero-interaction-and-no-leave flag is NOT set (best available
// proxy for a human-interaction trait at ad-decision time).
// ---------------------------------------------------------------------------

export async function adguardImpact(db: D1Database, siteId: string, period: Period) {
  const acc: Record<'clean' | 'suspect' | 'bot' | 'crawler', { n: number; eng: number }> = {
    clean: { n: 0, eng: 0 }, suspect: { n: 0, eng: 0 }, bot: { n: 0, eng: 0 }, crawler: { n: 0, eng: 0 },
  };

  // Verdict counts + "engaged" pageviews (session showed human interaction —
  // pointer/keyboard, read from sessions.had_pointer; what balanced/
  // strict gate on and what the fp estimate measures). Completed days come from
  // rollup_site_daily's pre-aggregated columns; only the current day runs the
  // events↔sessions JOIN live. Previously this JOIN scanned the WHOLE period on
  // every dashboard load — the single heaviest query on the page.
  const split = hybridSplit(period);
  if (split.hasPast) {
    const r = await db.prepare(`
      SELECT COALESCE(SUM(clean_count),0) AS cn, COALESCE(SUM(suspect_count),0) AS sn,
             COALESCE(SUM(bot_count),0) AS bn, COALESCE(SUM(crawler_count),0) AS crn,
             COALESCE(SUM(clean_eng_pv),0) AS ce, COALESCE(SUM(suspect_eng_pv),0) AS se,
             COALESCE(SUM(bot_eng_pv),0) AS be, COALESCE(SUM(crawler_eng_pv),0) AS cre
      FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?
    `).bind(siteId, split.pastStart, split.pastEnd).first<{
      cn: number; sn: number; bn: number; crn: number; ce: number; se: number; be: number; cre: number;
    }>();
    if (r) {
      acc.clean.n += r.cn; acc.clean.eng += r.ce;
      acc.suspect.n += r.sn; acc.suspect.eng += r.se;
      acc.bot.n += r.bn; acc.bot.eng += r.be;
      acc.crawler.n += r.crn; acc.crawler.eng += r.cre;
    }
  }
  if (split.today) {
    for (const t of await eventTables(db, split.today.startTs, split.today.endTs)) {
      const rows = await db.prepare(`
        SELECT e.verdict AS verdict, COUNT(*) AS n,
          SUM(CASE WHEN COALESCE(s.had_pointer, s.had_interaction) = 1 THEN 1 ELSE 0 END) AS eng
        FROM ${t} e LEFT JOIN sessions s ON s.site_id = e.site_id AND s.session_id = e.session_id
        WHERE e.site_id = ? AND e.event = 'pageview' AND e.ts >= ? AND e.ts < ?
        GROUP BY e.verdict
      `).bind(siteId, split.today.startTs, split.today.endTs).all<{ verdict: string; n: number; eng: number }>();
      for (const r of rows.results) {
        const a = acc[r.verdict as keyof typeof acc];
        if (a) { a.n += r.n; a.eng += r.eng; }
      }
    }
  }

  // block-reason flag histogram over would-be-blocked (non-clean) pageviews —
  // kept as a scan (the non-clean subset is small and served by the verdict
  // index); rolling up all flag bits per day isn't worth the storage.
  const flags: Record<string, number> = {};
  const fcols = ALL_FLAGS.map((n) => `SUM(CASE WHEN bot_flags & ${FLAG[n]} THEN 1 ELSE 0 END) AS ${n}`).join(', ');
  for (const t of await eventTables(db, period.startTs, period.endTs)) {
    const fr = await db.prepare(
      `SELECT ${fcols} FROM ${t} WHERE site_id = ? AND event = 'pageview' AND verdict != 'clean' AND ts >= ? AND ts < ?`,
    ).bind(siteId, period.startTs, period.endTs).first<Record<FlagName, number>>();
    for (const n of ALL_FLAGS) flags[n] = (flags[n] ?? 0) + (fr?.[n] ?? 0);
  }

  const pv = acc.clean.n + acc.suspect.n + acc.bot.n + acc.crawler.n;
  const botcra = acc.bot.n + acc.crawler.n;
  const engBotcra = acc.bot.eng + acc.crawler.eng;
  const tier = (block: number, engBlocked: number) => ({
    block, block_rate: pv ? block / pv : 0, fp_rate: block ? engBlocked / block : 0,
  });
  const tiers = {
    // engaged-in-blocked: balanced/strict block only the NON-engaged of the
    // conditional bucket (suspect / clean), so those contribute 0 engaged.
    loose: tier(acc.suspect.n + botcra, acc.suspect.eng + engBotcra),
    balanced: tier(botcra + (acc.suspect.n - acc.suspect.eng), engBotcra),
    strict: tier(acc.suspect.n + botcra + (acc.clean.n - acc.clean.eng), acc.suspect.eng + engBotcra),
  };

  const src = await db.prepare(`
    SELECT COALESCE(source, '(direct)') AS source, COUNT(*) AS sessions, COALESCE(SUM(pageviews), 0) AS pv
    FROM sessions WHERE site_id = ? AND started_at >= ? AND started_at < ? AND verdict != 'clean'
    GROUP BY COALESCE(source, '(direct)') ORDER BY sessions DESC LIMIT 8
  `).bind(siteId, period.startTs, period.endTs).all<{ source: string; sessions: number; pv: number }>();

  const trend = await db.prepare(`
    SELECT day, COALESCE(bot_count, 0) + COALESCE(crawler_count, 0) + COALESCE(suspect_count, 0) AS blocked
    FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ? ORDER BY day
  `).bind(siteId, period.start, period.end).all<{ day: string; blocked: number }>();

  const reasons = ALL_FLAGS.map((n) => ({ flag: n, n: flags[n] ?? 0 }))
    .filter((r) => r.n > 0).sort((a, b) => b.n - a.n).slice(0, 8);
  const modeRow = await db.prepare('SELECT adguard_mode FROM sites WHERE site_id = ?')
    .bind(siteId).first<{ adguard_mode: string }>();

  return {
    pv, current_mode: modeRow?.adguard_mode ?? 'off',
    verdicts: { clean: acc.clean.n, suspect: acc.suspect.n, bot: acc.bot.n, crawler: acc.crawler.n },
    tiers, reasons, sources: src.results, trend: trend.results,
  };
}

// ---------------------------------------------------------------------------
// GET /v1/ranking — cross-site clean-traffic ranking (§14). Server-token only.
//
// An optional adapter for an external ranking/scoring system. It reads only
// FILTERED (clean) rollup data — bots and verified crawlers are already out of
// clean_count, and so are suspects (clean = verdict 'clean'). Each site's clean
// pageviews are split into INTERNAL (referred by another site in this same
// deployment — trusted mutual visits) vs EXTERNAL, and the default ranking
// `score` is external clean pageviews, so mutual visits between owned sites
// cannot inflate the ranking (§14). All fields are exposed so an external
// system can apply its own formula.
// ---------------------------------------------------------------------------

export interface RankingSite {
  site_id: string;
  name: string;
  pv: number;
  clean_pv: number;
  invalid_pv: number;
  sessions: number;
  human_share: number;   // clean_pv / pv (0..1)
  quality_score: number; // round(human_share * 100)
  internal_pv: number;   // clean pv referred by another owned site (mutual)
  external_pv: number;   // clean pv from outside — the ranking basis
  score: number;         // default ranking score = external_pv
  lifecycle_status: 'active' | 'sandbox' | 'parked';
  status_changed_at: number | null;
  parked: boolean;
  sandboxed: boolean;
}

export async function ranking(
  db: D1Database,
  period: Period,
  limit = 100,
  ownerId?: string,
  periodToken?: string | null,
) {
  const siteRows = await db.prepare(
    "SELECT site_id, name, allowed_domains, owner_id, COALESCE(timezone, 'UTC') AS timezone, created_at, lifecycle_status, status_changed_at, parked, parked_at FROM sites WHERE status = 'active' AND deleted_at IS NULL AND name != '__pvuv_selftest'",
  ).all<{
    site_id: string; name: string; allowed_domains: string; owner_id: string; timezone: string;
    created_at: number | null;
    lifecycle_status: string | null; status_changed_at: number | null;
    parked: number | null; parked_at: number | null;
  }>();

  // Owned-domain set across the WHOLE deployment — internal-referral detection
  // is global (a visit from owner A's site to owner B's is still an internal
  // mutual hop), even when the caller only wants one owner's sites listed.
  const owned: string[] = [];
  for (const s of siteRows.results) {
    try {
      const ds = JSON.parse(s.allowed_domains || '[]');
      if (Array.isArray(ds)) for (const d of ds) if (typeof d === 'string' && d) owned.push(d.toLowerCase());
    } catch { /* skip malformed allowed_domains */ }
  }
  const ownedSet = new Set(owned);
  const isOwned = (source: string | null): boolean => {
    if (!source) return false;
    const h = source.toLowerCase();
    if (ownedSet.has(h)) return true;
    for (const d of owned) if (h === d || h.endsWith('.' + d)) return true; // subdomain of an owned site
    return false;
  };

  const targetSites = ownerId ? siteRows.results.filter((s) => s.owner_id === ownerId) : siteRows.results;
  const totals = new Map<string, { pv: number; clean_pv: number; invalid_pv: number; sessions: number }>();
  const splitMap = new Map<string, { internal: number; external: number }>();
  const addTot = (sid: string, pv: number, cleanPv: number, invalidPv: number, sessions: number) => {
    const cur = totals.get(sid) ?? { pv: 0, clean_pv: 0, invalid_pv: 0, sessions: 0 };
    cur.pv += pv; cur.clean_pv += cleanPv; cur.invalid_pv += invalidPv; cur.sessions += sessions;
    totals.set(sid, cur);
  };
  const addSplit = (sid: string, src: string | null, pvc: number) => {
    const cur = splitMap.get(sid) ?? { internal: 0, external: 0 };
    if (isOwned(src)) cur.internal += pvc; else cur.external += pvc;
    splitMap.set(sid, cur);
  };

  const createdAtMap = new Map<string, number>();
  for (const s of targetSites) {
    const parsed = parseCreatedAtMs(s.created_at);
    if (parsed != null) {
      createdAtMap.set(s.site_id, parsed);
    }
  }

  // Group sites by timezone so Asia/Shanghai sites use their own local day
  // windows (not UTC), and fuse rollup history + live today / missing days so
  // `period=today` and cross-timezone periods match Card View & Street View!
  const byTz = new Map<string, string[]>();
  for (const s of targetSites) {
    const tz = periodToken !== undefined ? safeTimezone(s.timezone) : period.tz;
    (byTz.get(tz) ?? byTz.set(tz, []).get(tz)!).push(s.site_id);
  }

  for (const [tz, ids] of byTz) {
    const tzPeriod = periodToken !== undefined ? parsePeriod(periodToken, tz, period.now) : period;
    const sp = hybridSplit(tzPeriod);
    const pastFallbackSpans = sp.hasPast ? recentPastSpans(tzPeriod, sp.pastStart, sp.pastEnd) : [];

    for (let i = 0; i < ids.length; i += SUMMARY_CHUNK) {
      const chunk = ids.slice(i, i + SUMMARY_CHUNK);
      const marks = chunk.map(() => '?').join(',');
      const rolledUpDays = new Map<string, Set<string>>();

      if (sp.hasPast) {
        const [tRows, sRows] = await Promise.all([
          db.prepare(`
            SELECT site_id, day,
              COALESCE(pv, 0) AS pv,
              COALESCE(clean_count, 0) + COALESCE(suspect_count, 0) AS clean_pv,
              COALESCE(bot_count, 0) + COALESCE(crawler_count, 0) AS invalid_pv,
              COALESCE(sessions, 0) AS sessions
            FROM rollup_site_daily WHERE site_id IN (${marks}) AND day BETWEEN ? AND ?
          `).bind(...chunk, sp.pastStart, sp.pastEnd).all<{
            site_id: string; day: string; pv: number; clean_pv: number; invalid_pv: number; sessions: number;
          }>(),
          db.prepare(`
            SELECT site_id, source, COALESCE(SUM(pv_clean), 0) AS pvc
            FROM rollup_source_daily WHERE site_id IN (${marks}) AND day BETWEEN ? AND ?
            GROUP BY site_id, source
          `).bind(...chunk, sp.pastStart, sp.pastEnd).all<{ site_id: string; source: string | null; pvc: number }>(),
        ]);
        for (const r of tRows.results) {
          let set = rolledUpDays.get(r.site_id);
          if (!set) { set = new Set(); rolledUpDays.set(r.site_id, set); }
          set.add(r.day);
          addTot(r.site_id, r.pv, r.clean_pv, r.invalid_pv, r.sessions);
        }
        for (const r of sRows.results) addSplit(r.site_id, r.source, r.pvc);
      }

      const runLiveSpan = async (targetIds: string[], spans: LocalDaySpan[], isSubDay: boolean) => {
        if (targetIds.length === 0) return;
        const loTs = isSubDay ? tzPeriod.startTs : spans[0].startTs;
        const hiTs = isSubDay ? tzPeriod.endTs : spans[spans.length - 1].endTs;
        const tables = await eventTables(db, loTs, hiTs);
        const subChunk = Math.max(1, Math.min(targetIds.length, Math.floor(90 / Math.max(1, tables.length)) - 2));
        for (let j = 0; j < targetIds.length; j += subChunk) {
          const sub = targetIds.slice(j, j + subChunk);
          const subMarks = sub.map(() => '?').join(',');
          const dayCase = isSubDay ? 'NULL' : buildLocalDayCaseSql(spans);
          const sessDayCase = isSubDay ? 'NULL' : buildLocalDayCaseSql(spans, 'started_at');

          if (tables.length > 0) {
            const unionParts = tables.map(
              (t) => `SELECT site_id, ts, session_id, verdict FROM ${t} WHERE site_id IN (${subMarks}) AND event = 'pageview' AND ts >= ? AND ts < ?`,
            );
            const unionBinds = tables.flatMap(() => [...sub, loTs, hiTs]);
            const evRows = await db.prepare(`
              SELECT site_id, ${dayCase} AS local_day,
                COUNT(*) AS pv,
                COALESCE(SUM(verdict NOT IN ('bot','crawler')), 0) AS clean_pv,
                COALESCE(SUM(verdict IN ('bot','crawler')), 0) AS invalid_pv,
                COUNT(DISTINCT session_id) AS sessions
              FROM (${unionAllBalanced(unionParts)})
              GROUP BY site_id, local_day
            `).bind(...unionBinds).all<{
              site_id: string; local_day: string | null; pv: number; clean_pv: number; invalid_pv: number; sessions: number;
            }>();
            for (const r of evRows.results) {
              if (!isSubDay) {
                if (!r.local_day) continue;
                const isToday = !!sp.today && r.local_day === sp.today.day;
                const isPastInRange = sp.hasPast && r.local_day >= sp.pastStart && r.local_day <= sp.pastEnd;
                if (!isToday && !isPastInRange) continue;
                if (isPastInRange && rolledUpDays.get(r.site_id)?.has(r.local_day)) continue;
              }
              addTot(r.site_id, r.pv, r.clean_pv, r.invalid_pv, r.sessions);
            }
          }

          const srcRows = await db.prepare(`
            SELECT site_id, ${sessDayCase} AS local_day,
              COALESCE(source, '(direct)') AS source,
              COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN pageviews ELSE 0 END), 0) AS pvc
            FROM sessions
            WHERE site_id IN (${subMarks}) AND started_at >= ? AND started_at < ?
            GROUP BY site_id, local_day, source
          `).bind(...sub, loTs, hiTs).all<{ site_id: string; local_day: string | null; source: string | null; pvc: number }>();
          for (const r of srcRows.results) {
            if (!isSubDay) {
              if (!r.local_day) continue;
              const isToday = !!sp.today && r.local_day === sp.today.day;
              const isPastInRange = sp.hasPast && r.local_day >= sp.pastStart && r.local_day <= sp.pastEnd;
              if (!isToday && !isPastInRange) continue;
              if (isPastInRange && rolledUpDays.get(r.site_id)?.has(r.local_day)) continue;
            }
            addSplit(r.site_id, r.source, r.pvc);
          }
        }
      };

      if (tzPeriod.subDay) {
        await runLiveSpan(chunk, [], true);
      } else {
        if (sp.today) await runLiveSpan(chunk, [sp.today], false);
        const pastGroups = groupMissingSpansBySiteSet(pastFallbackSpans, (ms) =>
          chunk.filter((sid) => {
            if (rolledUpDays.get(sid)?.has(ms.day)) return false;
            const created = createdAtMap.get(sid);
            if (created != null && ms.endTs <= created) return false;
            return true;
          }),
        );
        for (const grp of pastGroups) {
          await runLiveSpan(grp.siteIds, grp.spans, false);
        }
      }
    }
  }

  const out: RankingSite[] = [];
  for (const s of targetSites) {
    const t = totals.get(s.site_id) ?? { pv: 0, clean_pv: 0, invalid_pv: 0, sessions: 0 };
    const sp = splitMap.get(s.site_id) ?? { internal: 0, external: 0 };
    const human_share = t.pv ? t.clean_pv / t.pv : 0;
    out.push({
      site_id: s.site_id, name: s.name,
      pv: t.pv, clean_pv: t.clean_pv, invalid_pv: t.invalid_pv, sessions: t.sessions,
      human_share: Math.round(human_share * 1000) / 1000,
      quality_score: Math.round(human_share * 100),
      internal_pv: sp.internal, external_pv: sp.external,
      score: sp.external,
      ...(() => {
        const raw = typeof s.lifecycle_status === 'string' ? s.lifecycle_status.trim().toLowerCase() : '';
        const ls: 'active' | 'sandbox' | 'parked' =
          raw === 'sandbox' || raw === 'parked' || raw === 'active'
            ? raw
            : (s.parked ? 'parked' : 'active');
        const changedAt = ls === 'active'
          ? null
          : (s.status_changed_at ?? (ls === 'parked' ? s.parked_at ?? null : null));
        return {
          lifecycle_status: ls,
          status_changed_at: changedAt,
          parked: ls === 'parked',
          sandboxed: ls === 'sandbox',
        };
      })(),
    });
  }
  out.sort((a, b) => b.score - a.score || b.clean_pv - a.clean_pv);
  const cap = Math.min(Math.max(Number.isFinite(limit) ? limit : 100, 1), 500);
  return { period: { start: period.start, end: period.end }, sites: out.slice(0, cap) };
}

// ---------------------------------------------------------------------------
// Cloudflare edge requests (§6.7) — optional, populated only when the deployer
// has configured a read-only Cloudflare API token.
// ---------------------------------------------------------------------------

export interface EdgeDay {
  day: string;
  requests: number;       // all edge requests (assets included)
  html_requests: number;  // HTML responses — the population a pageview belongs to
  pv: number;             // browser pageviews the beacon recorded that day
  gap: number;            // html_requests − pv, floored at 0
}

/**
 * Edge requests vs browser pageviews for a period.
 *
 * The gap is the headline: HTML that Cloudflare served but that never reported
 * a pageview, i.e. fetched without running JavaScript. Both sides are keyed on
 * the SITE'S local day, so they are directly comparable.
 *
 * Only completed days exist here — the pull runs daily and deliberately skips
 * today, whose edge counts are still accumulating. `days` is therefore shorter
 * than the requested period, which is honest rather than padded with zeroes
 * that would read as "no crawlers today".
 */
export async function edge(db: D1Database, siteId: string, period: Period) {
  const empty = {
    period: { start: period.start, end: period.end },
    available: false, zone: null,
    totals: { requests: 0, html_requests: 0, pv: 0, gap: 0, gap_share: 0 },
    days: [] as EdgeDay[], agents: [] as Array<{ user_agent: string; requests: number }>,
  };
  // migration 0015 not applied yet (an existing deployment upgrading in place)
  // — an optional panel must not be able to break the dashboard around it
  try {
    await db.prepare('SELECT 1 FROM rollup_edge_daily LIMIT 1').first();
  } catch {
    return empty;
  }

  const [edgeRows, pvRows, agentRows] = await Promise.all([
    db.prepare(`
      SELECT day, COALESCE(requests, 0) AS requests, COALESCE(html_requests, 0) AS html_requests, zone_tag
      FROM rollup_edge_daily WHERE site_id = ? AND day BETWEEN ? AND ? ORDER BY day
    `).bind(siteId, period.start, period.end).all<{ day: string; requests: number; html_requests: number; zone_tag: string | null }>(),
    db.prepare(`
      SELECT day, COALESCE(pv, 0) AS pv FROM rollup_site_daily
      WHERE site_id = ? AND day BETWEEN ? AND ?
    `).bind(siteId, period.start, period.end).all<{ day: string; pv: number }>(),
    db.prepare(`
      SELECT user_agent, COALESCE(SUM(requests), 0) AS requests
      FROM rollup_edge_agent_daily WHERE site_id = ? AND day BETWEEN ? AND ?
      GROUP BY user_agent ORDER BY requests DESC LIMIT 40
    `).bind(siteId, period.start, period.end).all<{ user_agent: string; requests: number }>(),
  ]);

  const pvByDay = new Map(pvRows.results.map((r) => [r.day, r.pv]));
  const days: EdgeDay[] = edgeRows.results.map((r) => {
    const pv = pvByDay.get(r.day) ?? 0;
    return {
      day: r.day,
      requests: r.requests,
      html_requests: r.html_requests,
      pv,
      // floored: a day where the beacon reported MORE pageviews than the edge
      // served HTML is a measurement artifact (SPA route changes fire a
      // pageview with no new HTML request), not negative crawler traffic
      gap: Math.max(0, r.html_requests - pv),
    };
  });

  const sum = (k: keyof EdgeDay): number => days.reduce((n, d) => n + (d[k] as number), 0);
  const html = sum('html_requests');
  const pv = sum('pv');
  return {
    period: { start: period.start, end: period.end },
    // no configured token, or no completed day pulled yet
    available: days.length > 0,
    zone: edgeRows.results[edgeRows.results.length - 1]?.zone_tag ?? null,
    totals: {
      requests: sum('requests'),
      html_requests: html,
      pv,
      gap: Math.max(0, html - pv),
      // share of served HTML that never ran JavaScript
      gap_share: html ? Math.round(Math.max(0, html - pv) / html * 1000) / 1000 : 0,
    },
    days,
    agents: agentRows.results,
  };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/growth — Phase 2: Channel growth, compare, arrival, milestones
// ---------------------------------------------------------------------------

export interface GrowthOptions {
  range?: string | null;   // 'launch' | '30d' | '90d' | '180d' | 'period'
  metric?: string | null;  // 'uv' | 'pv'
  mode?: string | null;    // 'daily' | 'avg7' | 'cumulative'
  scale?: string | null;   // 'actual' | 'peak'
}

export async function growth(
  db: D1Database, siteId: string, period: Period, opts: GrowthOptions = {},
) {
  const tz = period.tz || 'UTC';
  const now = period.now;
  const todayYmd = localYMD(now, tz);
  const todayStr = dayStr(todayYmd.y, todayYmd.m0, todayYmd.d);

  const range = ['launch', '30d', '90d', '180d', 'period'].includes(opts.range ?? '') ? opts.range! : 'launch';
  const metric = opts.metric === 'pv' ? 'pv' : 'uv';
  const mode = ['daily', 'avg7', 'cumulative'].includes(opts.mode ?? '') ? opts.mode! : 'daily';
  const scale = opts.scale === 'peak' ? 'peak' : 'actual';

  // Discover launch date from earliest observed data (rollup, sessions, or site.created_at)
  const [siteRow, minRollup, minSess] = await Promise.all([
    db.prepare('SELECT created_at FROM sites WHERE site_id = ?').bind(siteId).first<{ created_at: number }>(),
    db.prepare('SELECT MIN(day) AS d FROM rollup_site_daily WHERE site_id = ? AND pv > 0').bind(siteId).first<{ d: string | null }>(),
    db.prepare("SELECT MIN(started_at) AS ts FROM sessions WHERE site_id = ? AND verdict NOT IN ('bot','crawler')").bind(siteId).first<{ ts: number | null }>(),
  ]);

  const candidates: string[] = [];
  if (minRollup?.d) candidates.push(minRollup.d);
  if (minSess?.ts) {
    const y = localYMD(minSess.ts, tz);
    candidates.push(dayStr(y.y, y.m0, y.d));
  }
  const createdMs = parseCreatedAtMs(siteRow?.created_at);
  if (!candidates.length && createdMs != null) {
    const y = localYMD(createdMs, tz);
    candidates.push(dayStr(y.y, y.m0, y.d));
  }
  candidates.sort();
  const launchDay = candidates[0] || todayStr;

  const parseDay = (s: string) => {
    const [y, m, d] = s.split('-').map(Number);
    return { y, m0: m - 1, d };
  };
  let startDay = launchDay;
  let endDay = todayStr;
  if (range === 'period') {
    startDay = period.start;
    endDay = period.end > todayStr ? todayStr : period.end;
  } else if (range === '30d' || range === '90d' || range === '180d') {
    const span = range === '30d' ? 29 : range === '90d' ? 89 : 179;
    const ld = parseDay(launchDay);
    const cap = addDays(ld.y, ld.m0, ld.d, span);
    const capStr = dayStr(cap.y, cap.m0, cap.d);
    endDay = capStr < todayStr ? capStr : todayStr;
  }
  if (startDay > endDay) startDay = endDay;

  let days = enumerateDays(startDay, endDay);
  if (days.length > 366) {
    days = days.slice(days.length - 366);
    startDay = days[0];
  }
  const dayIndex = new Map(days.map((d, i) => [d, i]));

  const sd = parseDay(startDay);
  const ed = parseDay(endDay);
  const edNext = addDays(ed.y, ed.m0, ed.d, 1);
  const startTs = localMidnightUtc(tz, sd.y, sd.m0, sd.d);
  const endTs = localMidnightUtc(tz, edNext.y, edNext.m0, edNext.d);

  // Pull clean daily source numbers from rollup_source_daily for past days
  const rollupRows = await db.prepare(`
    SELECT day, source, COALESCE(SUM(uv_clean), 0) AS uv, COALESCE(SUM(pv_clean), 0) AS pv
    FROM rollup_source_daily
    WHERE site_id = ? AND day BETWEEN ? AND ? AND (uv_clean > 0 OR pv_clean > 0)
    GROUP BY day, source
  `).bind(siteId, startDay, endDay).all<{ day: string; source: string; uv: number; pv: number }>();

  const rollupDays = new Set<string>();
  const channelMap = new Map<string, { uv: number[]; pv: number[]; firstTs?: number }>();
  const ensureChan = (key: string) => {
    let entry = channelMap.get(key);
    if (!entry) {
      entry = { uv: new Array(days.length).fill(0), pv: new Array(days.length).fill(0) };
      channelMap.set(key, entry);
    }
    return entry;
  };
  const normSource = (raw: string | null | undefined): string => {
    if (!raw || raw === '(direct)') return 'Direct';
    return canonicalSource(raw) || raw;
  };

  for (const r of rollupRows.results) {
    if (r.day === todayStr) continue; // always compute today live below
    const idx = dayIndex.get(r.day);
    if (idx === undefined) continue;
    rollupDays.add(r.day);
    const c = ensureChan(normSource(r.source));
    c.uv[idx] += r.uv;
    c.pv[idx] += r.pv;
  }

  // Live sessions fallback for today AND any past days not yet present in
  // rollup_source_daily: prune pre-creation empty days, split into tight
  // contiguous runs (never bridging across already rolled-up days!), and
  // aggregate in SQL by (local_day, source) so high-volume sites never hit a
  // raw LIMIT truncation that drops today's data to 0.
  const missingPastSpans: LocalDaySpan[] = [];
  let todaySpan: LocalDaySpan | null = null;
  for (const d of days) {
    if (d === todayStr) {
      todaySpan = localDaySpan(tz, todayYmd.y, todayYmd.m0, todayYmd.d);
    } else if (!rollupDays.has(d)) {
      const pd = parseDay(d);
      missingPastSpans.push(localDaySpan(tz, pd.y, pd.m0, pd.d));
    }
  }
  const liveRuns = await resolveContiguousLiveRuns(db, siteId, missingPastSpans, todaySpan);
  const GROWTH_RUN_SPAN_CHUNK = 60;
  for (const run of liveRuns) {
    for (let i = 0; i < run.spans.length; i += GROWTH_RUN_SPAN_CHUNK) {
      const chunkSpans = run.spans.slice(i, i + GROWTH_RUN_SPAN_CHUNK);
      const chunkStart = chunkSpans[0].startTs;
      const chunkEnd = chunkSpans[chunkSpans.length - 1].endTs;
      const dayCase = buildLocalDayCaseSql(chunkSpans, 'started_at');
      const liveRows = await db.prepare(`
        SELECT ${dayCase} AS local_day,
               COALESCE(source, '(direct)') AS source,
               COUNT(DISTINCT visitor_id) AS uv,
               COALESCE(SUM(CASE WHEN COALESCE(pageviews, 0) > 0 THEN pageviews ELSE 1 END), 0) AS pv,
               MIN(started_at) AS first_ts
        FROM sessions
        WHERE site_id = ? AND started_at >= ? AND started_at < ? AND verdict NOT IN ('bot','crawler')
        GROUP BY local_day, COALESCE(source, '(direct)')
      `).bind(siteId, chunkStart, chunkEnd).all<{
        local_day: string | null; source: string; uv: number; pv: number; first_ts: number | null;
      }>();

      for (const r of liveRows.results) {
        if (!r.local_day) continue;
        if (r.local_day !== todayStr && rollupDays.has(r.local_day)) continue;
        const idx = dayIndex.get(r.local_day);
        if (idx === undefined) continue;
        const key = normSource(r.source);
        const c = ensureChan(key);
        if (r.first_ts != null && (c.firstTs == null || r.first_ts < c.firstTs)) c.firstTs = r.first_ts;
        c.pv[idx] += r.pv || 0;
        c.uv[idx] += r.uv || 0;
      }
    }
  }

  // Build channel summaries (first_day, regular_day, totals, peaks)
  const dayDiff = (a: string, b: string) => {
    const pa = parseDay(a), pb = parseDay(b);
    return Math.round((Date.UTC(pb.y, pb.m0, pb.d) - Date.UTC(pa.y, pa.m0, pa.d)) / 86_400_000);
  };

  type ChannelSeries = {
    key: string;
    total_uv: number; total_pv: number;
    peak_uv: number; peak_pv: number;
    days_active: number;
    first_day: string | null;
    regular_day: string | null;
    major: boolean;
    uv: number[]; pv: number[];
  };
  const allChannels: ChannelSeries[] = [];
  for (const [key, data] of channelMap.entries()) {
    const total_uv = data.uv.reduce((a, b) => a + b, 0);
    const total_pv = data.pv.reduce((a, b) => a + b, 0);
    if (total_uv === 0 && total_pv === 0) continue;
    let firstIdx = -1;
    let regularIdx = -1;
    let daysActive = 0;
    for (let i = 0; i < days.length; i++) {
      if (data.uv[i] > 0 || data.pv[i] > 0) {
        if (firstIdx < 0) firstIdx = i;
        daysActive++;
      }
      if (regularIdx < 0) {
        let winActive = 0;
        for (let j = Math.max(0, i - 6); j <= i; j++) {
          if (data.uv[j] > 0 || data.pv[j] > 0) winActive++;
        }
        if (winActive >= 3) regularIdx = i;
      }
    }
    allChannels.push({
      key,
      total_uv, total_pv,
      peak_uv: Math.max(...data.uv, 0),
      peak_pv: Math.max(...data.pv, 0),
      days_active: daysActive,
      first_day: firstIdx >= 0 ? days[firstIdx] : null,
      regular_day: regularIdx >= 0 ? days[regularIdx] : null,
      major: false,
      uv: data.uv, pv: data.pv,
    });
  }
  allChannels.sort((a, b) => b.total_uv - a.total_uv || b.total_pv - a.total_pv);
  const grandUv = allChannels.reduce((s, c) => s + c.total_uv, 0) || 1;
  allChannels.forEach((c, idx) => {
    c.major = idx < 5 || (idx < 8 && c.total_uv / grandUv >= 0.03);
  });
  const channels = allChannels.slice(0, 20);

  // Crawler first sightings (hybrid rollup_dim_daily[dim='ai_crawler'] for v3
  // rolled-up past days + 2-arm indexed events_YYYYMM scan ONLY for today /
  // non-v3 gaps, merged with rollup_edge_agent_daily).
  type CrawlerSighting = { name: string; category: string; first_day: string; hits: number };
  const crawlerMap = new Map<string, CrawlerSighting>();
  const noteCrawler = (name: string, category: string, day: string, hits: number) => {
    if (!dayIndex.has(day) || hits <= 0) return;
    const cur = crawlerMap.get(name);
    if (!cur) crawlerMap.set(name, { name, category, first_day: day, hits });
    else {
      if (day < cur.first_day) cur.first_day = day;
      cur.hits += hits;
    }
  };

  // Query one monthly partition via two disjoint indexed arms (idx_evYYYYMM_botcat
  // + idx_evYYYYMM_verdict) so SQLite NEVER falls back to an unindexed OR scan over
  // millions of wide event rows. Unary `+` prevents SQLite from choosing the wider
  // idx_evYYYYMM_pv_agg index on the 70-col schema both before and after ANALYZE.
  // Each statement has exactly 2 compound SELECT terms (<= D1 limit 5) and 6 binds (<= 100).
  const queryCrawlerPartitionGrouped = async (
    table: string,
    spans: readonly LocalDaySpan[],
    spanStartTs: number,
    spanEndTs: number,
    skipDays?: Set<string>,
  ) => {
    const dayCase = buildLocalDayCaseSql(spans, 'ts');
    const cRows = await db.prepare(`
      SELECT ${dayCase} AS local_day, cat, COUNT(*) AS n
      FROM (
        SELECT bot_category AS cat, ts FROM ${table}
        WHERE site_id = ? AND bot_category > '' AND +ts >= ? AND +ts < ? AND +event = 'pageview'
        UNION ALL
        SELECT 'crawler' AS cat, ts FROM ${table}
        WHERE site_id = ? AND verdict = 'crawler' AND ts >= ? AND ts < ? AND +event = 'pageview'
          AND (bot_category IS NULL OR bot_category = '')
      )
      GROUP BY local_day, cat
    `).bind(siteId, spanStartTs, spanEndTs, siteId, spanStartTs, spanEndTs).all<{
      local_day: string | null; cat: string; n: number;
    }>();
    for (const r of cRows.results) {
      if (!r.local_day || (skipDays && skipDays.has(r.local_day))) continue;
      noteCrawler(r.cat, r.cat, r.local_day, r.n || 0);
    }
  };

  const queryCrawlerPartitionSpan = async (table: string, spanStartTs: number, spanEndTs: number) => {
    const cRows = await db.prepare(`
      SELECT cat, MIN(ts) AS first_ts, COUNT(*) AS n
      FROM (
        SELECT bot_category AS cat, ts FROM ${table}
        WHERE site_id = ? AND bot_category > '' AND +ts >= ? AND +ts < ? AND +event = 'pageview'
        UNION ALL
        SELECT 'crawler' AS cat, ts FROM ${table}
        WHERE site_id = ? AND verdict = 'crawler' AND ts >= ? AND ts < ? AND +event = 'pageview'
          AND (bot_category IS NULL OR bot_category = '')
      )
      GROUP BY cat
    `).bind(siteId, spanStartTs, spanEndTs, siteId, spanStartTs, spanEndTs).all<{
      cat: string; first_ts: number | null; n: number;
    }>();
    for (const r of cRows.results) {
      if (!r.first_ts) continue;
      const y = localYMD(r.first_ts, tz);
      noteCrawler(r.cat, r.cat, dayStr(y.y, y.m0, y.d), r.n || 0);
    }
  };

  const ydayYmd = addDays(todayYmd.y, todayYmd.m0, todayYmd.d, -1);
  const ydayStr = dayStr(ydayYmd.y, ydayYmd.m0, ydayYmd.d);
  const crawlerPastEnd = endDay < todayStr ? endDay : ydayStr;
  const crawlerHasPast = startDay <= crawlerPastEnd;
  const crawlerIncludesToday = startDay <= todayStr && todayStr <= endDay;

  let usedHybridCrawlers = false;
  if (crawlerHasPast) {
    try {
      const [allRollRes, dimRes] = await Promise.all([
        db.prepare(
          'SELECT day, COALESCE(rollup_version, 0) AS rollup_version FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?',
        ).bind(siteId, startDay, crawlerPastEnd).all<{ day: string; rollup_version: number }>(),
        db.prepare(
          "SELECT day, value AS cat, pv FROM rollup_dim_daily WHERE site_id = ? AND dim = 'ai_crawler' AND day BETWEEN ? AND ?",
        ).bind(siteId, startDay, crawlerPastEnd).all<{ day: string; cat: string; pv: number }>(),
      ]);
      // Guard partial v3 rollout on >31d queries: never silently drop <v3 days older than 31d cap
      const capStartTs = Math.max(startTs, endTs - MISSING_ROLLUP_FALLBACK_DAYS * 86_400_000);
      const capYmd = localYMD(capStartTs, tz);
      const capDay = dayStr(capYmd.y, capYmd.m0, capYmd.d);
      const hasOldNonV3 = allRollRes.results.some((r) => r.rollup_version < 3 && r.day < capDay);
      const v3Days = new Set(allRollRes.results.filter((r) => r.rollup_version >= 3).map((r) => r.day));
      if (!hasOldNonV3 && v3Days.size > 0) {
        usedHybridCrawlers = true;
        for (const r of dimRes.results) {
          if (v3Days.has(r.day) && r.pv > 0) noteCrawler(r.cat, r.cat, r.day, r.pv);
        }
        const missingCrawlerPast: LocalDaySpan[] = [];
        for (const d of days) {
          if (d >= capDay && d <= crawlerPastEnd && !v3Days.has(d)) {
            const pd = parseDay(d);
            missingCrawlerPast.push(localDaySpan(tz, pd.y, pd.m0, pd.d));
          }
        }
        const crawlerTodaySpan = crawlerIncludesToday
          ? localDaySpan(tz, todayYmd.y, todayYmd.m0, todayYmd.d)
          : null;
        const crawlerRuns = await resolveContiguousLiveRuns(db, siteId, missingCrawlerPast, crawlerTodaySpan);
        for (const run of crawlerRuns) {
          for (let i = 0; i < run.spans.length; i += GROWTH_RUN_SPAN_CHUNK) {
            const chunkSpans = run.spans.slice(i, i + GROWTH_RUN_SPAN_CHUNK);
            const chunkStart = chunkSpans[0].startTs;
            const chunkEnd = chunkSpans[chunkSpans.length - 1].endTs;
            const tables = await eventTables(db, chunkStart, chunkEnd);
            for (const table of tables) {
              await queryCrawlerPartitionGrouped(table, chunkSpans, chunkStart, chunkEnd, v3Days);
            }
          }
        }
      }
    } catch {
      /* pre-0033 schema without rollup_dim_daily → fall back to indexed 2-arm live scan */
    }
  }
  if (!usedHybridCrawlers) {
    const tables = await eventTables(db, startTs, endTs);
    for (const table of tables) {
      await queryCrawlerPartitionSpan(table, startTs, endTs);
    }
  }
  try {
    const eRows = await db.prepare(`
      SELECT user_agent, MIN(day) AS first_day, SUM(requests) AS n
      FROM rollup_edge_agent_daily WHERE site_id = ? AND day BETWEEN ? AND ?
      GROUP BY user_agent ORDER BY n DESC LIMIT 100
    `).bind(siteId, startDay, endDay).all<{ user_agent: string; first_day: string; n: number }>();
    for (const r of eRows.results) {
      const hit = matchBuiltinBot(r.user_agent);
      if (hit && r.first_day) noteCrawler(hit.name, hit.category, r.first_day, r.n);
    }
  } catch { /* edge table optional */ }
  const crawlers = [...crawlerMap.values()].sort((a, b) => a.first_day.localeCompare(b.first_day) || b.hits - a.hits);

  // Order of arrival: chronological merge of sources & crawlers
  const orderOfArrival = [
    ...channels.filter((c) => c.first_day).map((c) => ({
      kind: 'source' as const,
      name: c.key,
      category: isAiDomain(c.key) ? 'ai' : c.key === 'Direct' ? 'direct' : 'referral',
      first_day: c.first_day!,
      regular_day: c.regular_day,
      days_since_launch: Math.max(0, dayDiff(launchDay, c.first_day!)),
      total_uv: c.total_uv,
      total_pv: c.total_pv,
    })),
    ...crawlers.map((cr) => ({
      kind: 'crawler' as const,
      name: cr.name,
      category: cr.category,
      first_day: cr.first_day,
      regular_day: null as string | null,
      days_since_launch: Math.max(0, dayDiff(launchDay, cr.first_day)),
      total_uv: cr.hits,
      total_pv: cr.hits,
    })),
  ].sort((a, b) => a.first_day.localeCompare(b.first_day) || b.total_uv - a.total_uv);

  // Automatic milestones
  const milestones: Array<{ id: string; title: string; day: string; detail: string; value?: number }> = [];
  // Aggregate daily clean visitors across all channels
  const dailyTotalUv = days.map((_, i) => channels.reduce((s, c) => s + c.uv[i], 0));
  const firstDayIdx = dailyTotalUv.findIndex((v) => v > 0);
  if (firstDayIdx >= 0) {
    const topFirst = channels.filter((c) => c.uv[firstDayIdx] > 0).sort((a, b) => b.uv[firstDayIdx] - a.uv[firstDayIdx])[0];
    milestones.push({
      id: 'first_visitor',
      title: 'First clean visitor',
      day: days[firstDayIdx],
      detail: topFirst ? topFirst.key : 'Direct',
      value: dailyTotalUv[firstDayIdx],
    });
  }
  let cum = 0;
  const targets = [10, 100, 1000, 10000];
  let ti = 0;
  let peakVal = 0, peakIdx = -1;
  for (let i = 0; i < days.length; i++) {
    cum += dailyTotalUv[i];
    if (dailyTotalUv[i] > peakVal) { peakVal = dailyTotalUv[i]; peakIdx = i; }
    while (ti < targets.length && cum >= targets[ti]) {
      milestones.push({
        id: `cum_${targets[ti]}`,
        title: `${targets[ti].toLocaleString('en-US')} cumulative visitors`,
        day: days[i],
        detail: `${Math.max(0, dayDiff(launchDay, days[i]))}d after launch`,
        value: targets[ti],
      });
      ti++;
    }
  }
  // First organic search / first AI assistant / first social from sessions
  try {
    const chFirst = await db.prepare(`
      SELECT channel, MIN(started_at) AS first_ts, source
      FROM sessions
      WHERE site_id = ? AND verdict NOT IN ('bot','crawler')
        AND channel IN ('organic_search', 'ai', 'organic_social')
      GROUP BY channel
    `).bind(siteId).all<{ channel: string; first_ts: number; source: string | null }>();
    for (const r of chFirst.results) {
      if (!r.first_ts) continue;
      const y = localYMD(r.first_ts, tz);
      const d = dayStr(y.y, y.m0, y.d);
      if (r.channel === 'organic_search') {
        milestones.push({ id: 'first_search', title: 'First organic search visit', day: d, detail: normSource(r.source) });
      } else if (r.channel === 'ai') {
        milestones.push({ id: 'first_ai', title: 'First AI assistant referral', day: d, detail: normSource(r.source) });
      } else if (r.channel === 'organic_social') {
        milestones.push({ id: 'first_social', title: 'First social referral', day: d, detail: normSource(r.source) });
      }
    }
  } catch { /* non-fatal */ }
  if (crawlers.length > 0) {
    milestones.push({
      id: 'first_crawler',
      title: 'First crawler sighting',
      day: crawlers[0].first_day,
      detail: crawlers[0].name,
      value: crawlers[0].hits,
    });
  }
  if (peakIdx >= 0 && peakVal > 0) {
    milestones.push({
      id: 'peak_day',
      title: 'Best single day',
      day: days[peakIdx],
      detail: `${peakVal.toLocaleString('en-US')} clean visitors`,
      value: peakVal,
    });
  }
  milestones.sort((a, b) => a.day.localeCompare(b.day));

  return {
    range, metric, mode, scale,
    launch_day: launchDay,
    period: { start: startDay, end: endDay },
    days,
    channels,
    crawlers,
    order_of_arrival: orderOfArrival,
    milestones,
  };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/tracking_health — Phase 2: Tracking plan vs live telemetry
// ---------------------------------------------------------------------------

export async function trackingHealth(db: D1Database, siteId: string, period: Period) {
  const now = period.now;
  const recent7d = now - 7 * 86_400_000;
  const recent30d = now - 30 * 86_400_000;
  const scanStart = Math.min(period.startTs, recent30d);
  const scanEnd = Math.max(period.endTs, now + 1);
  const tables = await eventTables(db, scanStart, scanEnd);

  // 1. Load tracking_plans (gracefully handles pre-migration state)
  let planned: Array<{ event_name: string; description: string | null; required_props: string | null }> = [];
  try {
    const r = await db.prepare(
      'SELECT event_name, description, required_props FROM tracking_plans WHERE site_id = ? ORDER BY created_at',
    ).bind(siteId).all<{ event_name: string; description: string | null; required_props: string | null }>();
    planned = r.results;
  } catch { /* table not yet created */ }

  // 2. Load saved funnels' event steps
  const funnelEventNames = new Map<string, string[]>();
  try {
    const fRows = await db.prepare('SELECT name, steps FROM funnels WHERE site_id = ?').bind(siteId).all<{ name: string; steps: string }>();
    for (const f of fRows.results) {
      let steps: FunnelStep[] = [];
      try { steps = JSON.parse(f.steps); } catch { continue; }
      for (const s of steps) {
        if (s && s.type === 'event' && s.value) {
          const list = funnelEventNames.get(s.value) ?? [];
          list.push(f.name);
          funnelEventNames.set(s.value, list);
        }
      }
    }
  } catch { /* non-fatal */ }

  // 3. Core telemetry checks + observed custom events
  type CoreCheck = { key: string; label: string; status: 'healthy' | 'stale' | 'missing'; count: number; last_seen: number | null };
  const core: CoreCheck[] = [
    { key: 'pageview', label: 'Pageviews', status: 'missing', count: 0, last_seen: null },
    { key: 'behavior', label: 'Dwell & scroll', status: 'missing', count: 0, last_seen: null },
    { key: 'vitals', label: 'Web Vitals', status: 'missing', count: 0, last_seen: null },
    { key: 'page_404', label: '404 tracking', status: 'missing', count: 0, last_seen: null },
    { key: 'experiments', label: 'Experiment exposures', status: 'missing', count: 0, last_seen: null },
  ];

  type ObsEvent = {
    count_period: number; visitors_period: number; count_30d: number;
    last_seen: number | null; props_seen: Set<string>;
  };
  const observed = new Map<string, ObsEvent>();
  let topPages: Array<{ path: string; uv: number }> = [];

  if (tables.length > 0) {
    const uAll = unionOver(tables, 'event, visitor_id, path, verdict, lcp_ms, cls, inp_ms, http_status, experiment, props, ts', siteId, scanStart, scanEnd);

    const coreRow = await db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN event = 'pageview' AND ts >= ? AND ts < ? THEN 1 ELSE 0 END), 0) AS pv_n,
        MAX(CASE WHEN event = 'pageview' THEN ts END) AS pv_last,
        COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND ts >= ? AND ts < ? THEN 1 ELSE 0 END), 0) AS bh_n,
        MAX(CASE WHEN event IN ('page_leave','page_pulse') THEN ts END) AS bh_last,
        COALESCE(SUM(CASE WHEN (lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL) AND ts >= ? AND ts < ? THEN 1 ELSE 0 END), 0) AS wv_n,
        MAX(CASE WHEN lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL THEN ts END) AS wv_last,
        COALESCE(SUM(CASE WHEN (http_status = 404 OR event = '404') AND ts >= ? AND ts < ? THEN 1 ELSE 0 END), 0) AS st404_n,
        MAX(CASE WHEN http_status = 404 OR event = '404' THEN ts END) AS st404_last,
        COALESCE(SUM(CASE WHEN (experiment IS NOT NULL OR event IN ('$experiment','exposure','experiment_exposure')) AND ts >= ? AND ts < ? THEN 1 ELSE 0 END), 0) AS exp_n,
        MAX(CASE WHEN experiment IS NOT NULL OR event IN ('$experiment','exposure','experiment_exposure') THEN ts END) AS exp_last
      FROM (${uAll.sql})
    `).bind(
      period.startTs, period.endTs,
      period.startTs, period.endTs,
      period.startTs, period.endTs,
      period.startTs, period.endTs,
      period.startTs, period.endTs,
      ...uAll.binds,
    ).first<Record<string, number | null>>();

    const setCore = (idx: number, count: number | null, last: number | null) => {
      core[idx].count = count ?? 0;
      core[idx].last_seen = last ?? null;
      core[idx].status = last && last >= recent7d ? 'healthy' : last ? 'stale' : 'missing';
    };
    if (coreRow) {
      setCore(0, coreRow.pv_n, coreRow.pv_last);
      setCore(1, coreRow.bh_n, coreRow.bh_last);
      setCore(2, coreRow.wv_n, coreRow.wv_last);
      setCore(3, coreRow.st404_n, coreRow.st404_last);
      setCore(4, coreRow.exp_n, coreRow.exp_last);
    }

    const evRows = await db.prepare(`
      SELECT event,
             COALESCE(SUM(CASE WHEN ts >= ? AND ts < ? THEN 1 ELSE 0 END), 0) AS n_period,
             COUNT(DISTINCT CASE WHEN ts >= ? AND ts < ? THEN visitor_id END) AS uv_period,
             COUNT(*) AS n_30d,
             MAX(ts) AS last_seen
      FROM (${uAll.sql})
      WHERE event NOT IN (${RESERVED_EVENTS_SQL}) AND verdict NOT IN ('bot','crawler')
      GROUP BY event ORDER BY n_30d DESC LIMIT 60
    `).bind(period.startTs, period.endTs, period.startTs, period.endTs, ...uAll.binds)
      .all<{ event: string; n_period: number; uv_period: number; n_30d: number; last_seen: number | null }>();

    for (const r of evRows.results) {
      observed.set(r.event, {
        count_period: r.n_period, visitors_period: r.uv_period,
        count_30d: r.n_30d, last_seen: r.last_seen, props_seen: new Set(),
      });
    }

    // Sample props keys from the most recent custom events
    const propSamples = await db.prepare(`
      SELECT event, props FROM (${uAll.sql})
      WHERE event NOT IN (${RESERVED_EVENTS_SQL}) AND props IS NOT NULL
      ORDER BY ts DESC LIMIT 120
    `).bind(...uAll.binds).all<{ event: string; props: string }>();
    for (const r of propSamples.results) {
      const o = observed.get(r.event);
      if (!o) continue;
      try {
        const obj = JSON.parse(r.props);
        if (obj && typeof obj === 'object') {
          for (const k of Object.keys(obj)) o.props_seen.add(k);
        }
      } catch { /* ignore */ }
    }

    // Top pages for auto-suggested funnels
    const pgRows = await db.prepare(`
      SELECT path, COUNT(DISTINCT visitor_id) AS uv
      FROM (${uAll.sql})
      WHERE event = 'pageview' AND verdict NOT IN ('bot','crawler') AND ts >= ? AND ts < ?
      GROUP BY path ORDER BY uv DESC LIMIT 5
    `).bind(...uAll.binds, period.startTs, period.endTs).all<{ path: string; uv: number }>();
    topPages = pgRows.results;
  }

  // Merge planned + funnel + detected events
  type HealthItem = {
    event_name: string;
    source: 'plan' | 'funnel' | 'detected';
    description: string;
    required_props: string[];
    props_seen: string[];
    count_period: number;
    visitors_period: number;
    count_30d: number;
    last_seen: number | null;
    status: 'healthy' | 'stale' | 'missing';
    issues: string[];
  };
  const items = new Map<string, HealthItem>();

  const buildItem = (
    name: string, source: 'plan' | 'funnel' | 'detected', description: string, reqProps: string[],
  ): HealthItem => {
    const obs = observed.get(name);
    const propsSeen = obs ? [...obs.props_seen].slice(0, 12) : [];
    const issues: string[] = [];
    let status: 'healthy' | 'stale' | 'missing';
    if (!obs || obs.count_30d === 0) {
      status = 'missing';
      issues.push('No events received in the last 30 days');
    } else if (!obs.last_seen || obs.last_seen < recent7d) {
      status = 'stale';
      issues.push('No events received in the last 7 days');
    } else {
      status = 'healthy';
    }
    const missingProps = reqProps.filter((p) => !obs || !obs.props_seen.has(p));
    if (missingProps.length > 0) {
      issues.push(`Missing properties: ${missingProps.join(', ')}`);
      if (status === 'healthy') status = 'stale';
    }
    return {
      event_name: name, source, description, required_props: reqProps, props_seen: propsSeen,
      count_period: obs?.count_period ?? 0, visitors_period: obs?.visitors_period ?? 0,
      count_30d: obs?.count_30d ?? 0, last_seen: obs?.last_seen ?? null,
      status, issues,
    };
  };

  for (const p of planned) {
    let req: string[] = [];
    if (p.required_props) {
      try { const arr = JSON.parse(p.required_props); if (Array.isArray(arr)) req = arr.map(String); } catch { /* ignore */ }
    }
    items.set(p.event_name, buildItem(p.event_name, 'plan', p.description || '', req));
  }
  for (const [evName, fNames] of funnelEventNames.entries()) {
    if (!items.has(evName)) {
      items.set(evName, buildItem(evName, 'funnel', `Used in funnel: ${fNames.join(', ')}`, []));
    }
  }
  for (const evName of observed.keys()) {
    if (!items.has(evName)) {
      items.set(evName, buildItem(evName, 'detected', 'Auto-detected custom event', []));
    }
  }

  const events = [...items.values()].sort((a, b) => {
    const rank = { missing: 0, stale: 1, healthy: 2 };
    return rank[a.status] - rank[b.status] || b.count_30d - a.count_30d;
  });

  // Suggested funnels built from what the site actually sends
  const suggested: Array<{ name: string; steps: FunnelStep[] }> = [];
  const homePath = topPages.find((p) => p.path === '/')?.path ?? topPages[0]?.path ?? '/';
  const liveGoals = [...observed.entries()].sort((a, b) => b[1].visitors_period - a[1].visitors_period);
  for (const [goalName] of liveGoals.slice(0, 3)) {
    suggested.push({
      name: `${homePath} → ${goalName}`,
      steps: [{ type: 'page', value: homePath }, { type: 'event', value: goalName }],
    });
  }
  if (suggested.length === 0 && topPages.length >= 2) {
    suggested.push({
      name: `${topPages[0].path} → ${topPages[1].path}`,
      steps: [{ type: 'page', value: topPages[0].path }, { type: 'page', value: topPages[1].path }],
    });
  }

  const healthy = events.filter((e) => e.status === 'healthy').length;
  const stale = events.filter((e) => e.status === 'stale').length;
  const missing = events.filter((e) => e.status === 'missing').length;

  return {
    summary: { healthy, stale, missing, total: events.length },
    core,
    events,
    suggested_funnels: suggested,
  };
}

// ---------------------------------------------------------------------------
// GET /sites/:id/experiments — Phase 3: A/B Testing + Significance + Bandit
// ---------------------------------------------------------------------------

export interface ExperimentsOptions {
  experiment?: string | null;
  goal?: string | null;
  window_days?: number;
  split?: 'even' | 'bandit' | string | null;
  traffic?: 'clean' | 'human' | string | null;
  where?: string | null;
}

/** Standard normal CDF via Abramowitz & Stegun 7.1.26 (error < 1.5e-7). */
function normalCdf(z: number): number {
  const x = z / Math.SQRT2;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

/** Two-sided p-value from two-proportion z-test. */
function twoPropTest(c1: number, n1: number, c2: number, n2: number): { z: number; p: number } {
  if (n1 <= 0 || n2 <= 0) return { z: 0, p: 1 };
  const p1 = c1 / n1;
  const p2 = c2 / n2;
  const pooled = (c1 + c2) / (n1 + n2);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
  if (se <= 0) return { z: 0, p: 1 };
  const z = (p2 - p1) / se;
  const p = Math.max(0, Math.min(1, 2 * (1 - normalCdf(Math.abs(z)))));
  return { z, p };
}

/** 95% Wilson score confidence interval for a binomial proportion. */
function wilsonCI(c: number, n: number): [number, number] {
  if (n <= 0) return [0, 0];
  const z = 1.959963984540054;
  const p = c / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

/** Deterministic Thompson-sampling probabilities via Beta(alpha, beta) draws
 *  using Marsaglia-Tsang Gamma sampling seeded from observed counts so
 *  refreshing the page gives stable recommendations. */
function thompsonProbs(variants: Array<{ conversions: number; visitors: number }>, samples = 1500): number[] {
  const k = variants.length;
  if (k === 0) return [];
  if (k === 1) return [1];
  let seed = 2166136261;
  for (const v of variants) {
    seed = Math.imul(seed ^ (v.visitors + 1), 16777619) >>> 0;
    seed = Math.imul(seed ^ (v.conversions + 1), 16777619) >>> 0;
  }
  const rand = () => {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const randNormal = () => {
    const u1 = Math.max(rand(), 1e-12);
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
  const sampleGamma = (shape: number): number => {
    if (shape < 1) return sampleGamma(shape + 1) * Math.pow(Math.max(rand(), 1e-12), 1 / shape);
    const d = shape - 1 / 3;
    const c = 1 / Math.sqrt(9 * d);
    for (let iter = 0; iter < 50; iter++) {
      const z = randNormal();
      const v = 1 + c * z;
      if (v <= 0) continue;
      const v3 = v * v * v;
      const u = rand();
      if (u < 1 - 0.0331 * z * z * z * z) return d * v3;
      if (Math.log(Math.max(u, 1e-12)) < 0.5 * z * z + d * (1 - v3 + Math.log(v3))) return d * v3;
    }
    return shape;
  };
  const wins = new Array(k).fill(0);
  for (let s = 0; s < samples; s++) {
    let bestI = 0, bestVal = -1;
    for (let i = 0; i < k; i++) {
      const a = 1 + Math.max(0, variants[i].conversions);
      const b = 1 + Math.max(0, variants[i].visitors - variants[i].conversions);
      const ga = sampleGamma(a);
      const gb = sampleGamma(b);
      const val = ga / (ga + gb);
      if (val > bestVal) { bestVal = val; bestI = i; }
    }
    wins[bestI]++;
  }
  return wins.map((w) => w / samples);
}

/** Parse `where key=val1,val2` property filter clauses (e.g. `product=unlock_699,single`). */
function parseWhereFilter(raw: string | null | undefined): Array<{ key: string; values: string[] }> {
  if (!raw || !raw.trim()) return [];
  const cleaned = raw.trim().replace(/^where\s+/i, '');
  const clauses: Array<{ key: string; values: string[] }> = [];
  for (const part of cleaned.split(/[;&\s]+/).filter(Boolean)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(key)) continue;
    const vals = part.slice(eq + 1).split(',').map((v) => v.trim()).filter(Boolean);
    if (vals.length) clauses.push({ key, values: vals });
  }
  return clauses.slice(0, 5);
}

function matchesWhere(propsJson: string | null, clauses: Array<{ key: string; values: string[] }>): boolean {
  if (clauses.length === 0) return true;
  if (!propsJson) return false;
  let obj: Record<string, unknown>;
  try { obj = JSON.parse(propsJson); } catch { return false; }
  if (!obj || typeof obj !== 'object') return false;
  for (const c of clauses) {
    const val = obj[c.key];
    if (val === undefined || val === null) return false;
    const strVal = String(val);
    if (!c.values.includes(strVal)) return false;
  }
  return true;
}

export async function experiments(
  db: D1Database, siteId: string, period: Period, opts: ExperimentsOptions = {},
) {
  const windowDays = [1, 2, 3, 7].includes(Number(opts.window_days)) ? Number(opts.window_days) : 3;
  const windowMs = windowDays * 86_400_000;
  const split: 'even' | 'bandit' = opts.split === 'bandit' ? 'bandit' : 'even';
  const traffic: 'clean' | 'human' = opts.traffic === 'human' ? 'human' : 'clean';
  const verdictCond = traffic === 'human' ? "verdict NOT IN ('bot','crawler')" : "verdict = 'clean'";
  const whereClauses = parseWhereFilter(opts.where);

  // Discover experiments & goals over the period (plus a 90d lookback for experiment names)
  const lookbackStart = Math.min(period.startTs, period.now - 90 * 86_400_000);
  const discoveryTables = await eventTables(db, lookbackStart, period.endTs);
  if (discoveryTables.length === 0) {
    return {
      experiments: [], available_goals: [], selected_experiment: null, selected_goal: null,
      options: { window_days: windowDays, split, traffic, where: opts.where || '' },
      variants: [], daily: [], srm_warning: false, total_exposed: 0,
    };
  }

  const uDisc = unionOver(discoveryTables, 'event, experiment, variant, props, ts', siteId, lookbackStart, period.endTs, verdictCond);
  const [expListRows, goalListRows] = await Promise.all([
    db.prepare(`
      SELECT COALESCE(NULLIF(experiment, ''), json_extract(props, '$.experiment'), json_extract(props, '$.exp')) AS exp_name,
             COUNT(*) AS hits, MAX(ts) AS last_ts
      FROM (${uDisc.sql})
      WHERE experiment IS NOT NULL
         OR (event IN ('$experiment', 'exposure', 'experiment_exposure') AND props IS NOT NULL)
      GROUP BY exp_name
      HAVING exp_name IS NOT NULL AND exp_name != ''
      ORDER BY last_ts DESC LIMIT 50
    `).bind(...uDisc.binds).all<{ exp_name: string; hits: number; last_ts: number }>(),
    db.prepare(`
      SELECT event AS goal_name, COUNT(*) AS hits
      FROM (${uDisc.sql})
      WHERE event NOT IN (${RESERVED_EVENTS_SQL})
      GROUP BY event ORDER BY hits DESC LIMIT 40
    `).bind(...uDisc.binds).all<{ goal_name: string; hits: number }>(),
  ]);

  const experimentsList = expListRows.results.map((r) => ({ name: r.exp_name, exposures: r.hits, last_seen: r.last_ts }));
  const availableGoals = goalListRows.results.map((r) => r.goal_name);

  const selectedExp = opts.experiment && experimentsList.some((e) => e.name === opts.experiment)
    ? opts.experiment
    : (experimentsList[0]?.name ?? null);
  const selectedGoal = opts.goal && opts.goal.trim()
    ? opts.goal.trim()
    : (availableGoals.find((g) => /purchase|buy|checkout|subscribe|signup/i.test(g)) ?? availableGoals[0] ?? 'purchase');

  if (!selectedExp) {
    return {
      experiments: experimentsList,
      available_goals: availableGoals,
      selected_experiment: null,
      selected_goal: selectedGoal,
      options: { window_days: windowDays, split, traffic, where: opts.where || '' },
      variants: [], daily: [], srm_warning: false, total_exposed: 0,
    };
  }

  // Pull first exposure per visitor within [period.startTs, period.endTs)
  const expTables = await eventTables(db, period.startTs, period.endTs);
  if (expTables.length === 0) {
    return {
      experiments: experimentsList, available_goals: availableGoals,
      selected_experiment: selectedExp, selected_goal: selectedGoal,
      options: { window_days: windowDays, split, traffic, where: opts.where || '' },
      variants: [], daily: [], srm_warning: false, total_exposed: 0,
    };
  }

  const expCond = `${verdictCond} AND COALESCE(NULLIF(experiment, ''), json_extract(props, '$.experiment'), json_extract(props, '$.exp')) = ?`;
  const uExp = unionOver(expTables, 'visitor_id, variant, props, ts', siteId, period.startTs, period.endTs, expCond, [selectedExp]);
  const expRows = await db.prepare(`
    SELECT visitor_id,
           COALESCE(NULLIF(variant, ''), json_extract(props, '$.variant'), json_extract(props, '$.variation'), json_extract(props, '$.arm')) AS var_name,
           ts
    FROM (${uExp.sql})
    ORDER BY ts ASC
    LIMIT 50000
  `).bind(...uExp.binds).all<{ visitor_id: string; var_name: string | null; ts: number }>();

  // First-exposure assignment: each visitor counts ONLY in the first variant they saw
  const assignment = new Map<string, { variant: string; ts: number; day: string }>();
  for (const r of expRows.results) {
    if (!r.var_name || assignment.has(r.visitor_id)) continue;
    const y = localYMD(r.ts, period.tz);
    assignment.set(r.visitor_id, { variant: r.var_name, ts: r.ts, day: dayStr(y.y, y.m0, y.d) });
  }

  // Pull goal events up to period.endTs + windowMs so late-period exposures get their window
  const goalEndTs = Math.min(period.now + 1, period.endTs + windowMs);
  const goalTables = await eventTables(db, period.startTs, goalEndTs);
  const converted = new Map<string, { revenue: number }>();
  if (assignment.size > 0 && goalTables.length > 0 && selectedGoal) {
    const uGoal = unionOver(goalTables, 'visitor_id, ts, revenue_usd, props', siteId, period.startTs, goalEndTs,
      `${verdictCond} AND event = ?`, [selectedGoal]);
    const gRows = await db.prepare(`
      SELECT visitor_id, ts, revenue_usd, props FROM (${uGoal.sql}) ORDER BY ts ASC LIMIT 50000
    `).bind(...uGoal.binds).all<{ visitor_id: string; ts: number; revenue_usd: number | null; props: string | null }>();
    for (const g of gRows.results) {
      const a = assignment.get(g.visitor_id);
      if (!a) continue;
      if (g.ts < a.ts || g.ts > a.ts + windowMs) continue;
      if (!matchesWhere(g.props, whereClauses)) continue;
      const cur = converted.get(g.visitor_id);
      const rev = typeof g.revenue_usd === 'number' ? g.revenue_usd : 0;
      if (!cur) converted.set(g.visitor_id, { revenue: rev });
      else cur.revenue += rev;
    }
  }

  // Aggregate per variant and per (day, variant)
  type VarAcc = { variant: string; visitors: number; conversions: number; revenue: number };
  const varMap = new Map<string, VarAcc>();
  const dailyMap = new Map<string, Map<string, { visitors: number; conversions: number }>>();
  for (const [vid, a] of assignment.entries()) {
    let v = varMap.get(a.variant);
    if (!v) { v = { variant: a.variant, visitors: 0, conversions: 0, revenue: 0 }; varMap.set(a.variant, v); }
    v.visitors++;
    const conv = converted.get(vid);
    if (conv) { v.conversions++; v.revenue += conv.revenue; }

    let dm = dailyMap.get(a.day);
    if (!dm) { dm = new Map(); dailyMap.set(a.day, dm); }
    let dv = dm.get(a.variant);
    if (!dv) { dv = { visitors: 0, conversions: 0 }; dm.set(a.variant, dv); }
    dv.visitors++;
    if (conv) dv.conversions++;
  }

  const sortedVars = [...varMap.values()].sort((a, b) => a.variant.localeCompare(b.variant));
  const controlIdx = Math.max(0, sortedVars.findIndex((v) => /^(control|a|baseline|default|0|original)$/i.test(v.variant)));
  const control = sortedVars[controlIdx] ?? null;

  // Thompson sampling probabilities + adaptive bandit split (with 5% exploration floor)
  const probs = thompsonProbs(sortedVars);
  const k = sortedVars.length;
  const floor = k > 1 ? Math.min(0.05, 0.25 / k) : 0;
  const recSplits = sortedVars.map((_, i) =>
    split === 'bandit' ? floor + (1 - floor * k) * probs[i] : (k ? 1 / k : 0),
  );

  // Sample Ratio Mismatch check (chi-squared against equal 1/k split)
  const totalExposed = sortedVars.reduce((s, v) => s + v.visitors, 0);
  let srmWarning = false;
  if (split === 'even' && k >= 2 && totalExposed >= 40) {
    const exp = totalExposed / k;
    const chi2 = sortedVars.reduce((s, v) => s + Math.pow(v.visitors - exp, 2) / exp, 0);
    // Conservative threshold for df = k-1 at p < 0.01 (chi2 > 6.63 for df=1, +3 per extra df)
    srmWarning = chi2 > 6.63 + (k - 2) * 3.0;
  }

  const variants = sortedVars.map((v, i) => {
    const rate = v.visitors ? v.conversions / v.visitors : 0;
    const [ciLow, ciHigh] = wilsonCI(v.conversions, v.visitors);
    const isControl = i === controlIdx;
    const ctrlRate = control && control.visitors ? control.conversions / control.visitors : 0;
    const liftPct = !isControl && ctrlRate > 0 ? ((rate - ctrlRate) / ctrlRate) * 100 : null;
    const { z, p } = !isControl && control
      ? twoPropTest(control.conversions, control.visitors, v.conversions, v.visitors)
      : { z: 0, p: 1 };
    const significant = !isControl && p < 0.05 && v.visitors >= 20 && (control?.visitors ?? 0) >= 20;
    return {
      variant: v.variant,
      is_control: isControl,
      visitors: v.visitors,
      conversions: v.conversions,
      rate: Math.round(rate * 10000) / 10000,
      revenue_usd: Math.round(v.revenue * 100) / 100,
      ci_low: Math.round(ciLow * 10000) / 10000,
      ci_high: Math.round(ciHigh * 10000) / 10000,
      lift_pct: liftPct != null ? Math.round(liftPct * 10) / 10 : null,
      z_score: Math.round(z * 100) / 100,
      p_value: Math.round(p * 10000) / 10000,
      confidence: Math.round((1 - p) * 1000) / 10,
      significant,
      prob_best: Math.round((probs[i] ?? 0) * 1000) / 10,
      recommended_split: Math.round((recSplits[i] ?? 0) * 1000) / 10,
    };
  });

  const daily = [...dailyMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, m]) => ({
      day,
      variants: Object.fromEntries([...m.entries()].map(([vn, val]) => [
        vn, { visitors: val.visitors, conversions: val.conversions, rate: val.visitors ? val.conversions / val.visitors : 0 },
      ])),
    }));

  return {
    experiments: experimentsList,
    available_goals: availableGoals,
    selected_experiment: selectedExp,
    selected_goal: selectedGoal,
    options: { window_days: windowDays, split, traffic, where: opts.where || '' },
    variants,
    daily,
    srm_warning: srmWarning,
    total_exposed: totalExposed,
  };
}

// ---------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
