/**
 * Phase 4: Deep User Behavior & Post-Mortem Engine query layer.
 * Shared by workers/api (token/session auth) and workers/console (owner session).
 *
 * Covers:
 *   1. User Paths / Sankey Flow (forward & backward, pages / pages+events)
 *   2. Friction & UX Diagnostics (rage clicks, dead clicks, quick backs, JS errors, Page Friction Score)
 *   3. Retention Cohorts (D1/D3/D7/D14/D30 & W1–W4) + New vs Returning vs Power Visitors
 *   4. Scroll Depth Funnel (25/50/75/90% + median) & Element Click Map
 *   5. Real Visitor Sessions Feed with Intent Score & Chronological Behavior Diary
 *   6. Revenue Attribution & RPV Analytics
 *   7. Timeline Annotations CRUD
 */

import { localYMD, localDaySpansInRange, addDays, dayStr, weekdayMon0 } from '../../../shared/tz';
import { RESERVED_EVENTS_SQL, unionAllBalanced } from '../../../shared/events';
import { canonicalSource } from '../../../shared/source';
import {
  eventTables, unionOver, evFilter, seFilter, buildLocalDayCaseSql, roundRate, ApiError, breakdown,
  hybridSplit, fallbackCapStartDay, recentPastSpans, resolveContiguousLiveRuns,
  type Period, type Filter,
} from './queries';

// ---------------------------------------------------------------------------
// 1. User Paths / Sankey Flow
// ---------------------------------------------------------------------------

export interface PathsOptions {
  direction?: 'forward' | 'backward' | string | null;
  mode?: 'pages' | 'pages_events' | string | null;
  anchor?: string | null;
  depth?: number;
  top?: number;
}

interface RawSeqRow {
  session_id: string;
  visitor_id: string;
  event: string;
  path: string;
  ts: number;
  country: string | null;
  device_type: string | null;
  source: string | null;
}

const EXIT_NODE = '(Exit)';
const ENTRY_NODE = '(Direct Entry)';
const OTHER_NODE = '(Other)';

function nodeToken(event: string, path: string): string {
  return event === 'pageview' ? (path || '/') : `ev:${event}`;
}

function nodeDisplay(token: string): { label: string; kind: 'page' | 'event' | 'exit' | 'other' } {
  if (token === EXIT_NODE || token === ENTRY_NODE) return { label: token, kind: 'exit' };
  if (token === OTHER_NODE) return { label: token, kind: 'other' };
  if (token.startsWith('ev:')) return { label: token.slice(3), kind: 'event' };
  return { label: token, kind: 'page' };
}

async function fetchCleanSequences(
  db: D1Database, siteId: string, period: Period, includeEvents: boolean, filters: Filter[],
) {
  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length === 0) return { sessions: new Map<string, { visitor_id: string; steps: Array<{ token: string; ts: number }>; country: string | null; device_type: string | null; source: string | null }>(), topPages: [] as string[], topEvents: [] as string[] };

  const fctx = { siteId, startTs: period.startTs, endTs: period.endTs };
  const ef = evFilter(filters, undefined, fctx);
  const evPred = includeEvents
    ? `(event = 'pageview' OR event NOT IN (${RESERVED_EVENTS_SQL}))`
    : `event = 'pageview'`;
  const extra = `verdict NOT IN ('bot','crawler') AND ${evPred}${ef.sql ? ` AND ${ef.sql}` : ''}`;
  const u = unionOver(tables, 'session_id, visitor_id, event, path, ts, country, device_type, utm_source, ref_domain', siteId, period.startTs, period.endTs, extra, ef.binds);

  // Walk index in reverse chronological order (ts DESC) so D1 never filesorts
  // 300k+ rows by UUID session_id, then re-order chronologically in memory so
  // recent journeys are always faithfully represented.
  const rows = await db.prepare(`
    SELECT session_id, visitor_id, event, path, ts, country, device_type,
           COALESCE(utm_source, ref_domain) AS source
    FROM (${u.sql})
    ORDER BY ts DESC
    LIMIT 20000
  `).bind(...u.binds).all<RawSeqRow>();

  const ordered = rows.results.slice().sort((a, b) => a.ts - b.ts);

  const sessions = new Map<string, {
    visitor_id: string;
    steps: Array<{ token: string; ts: number }>;
    country: string | null;
    device_type: string | null;
    source: string | null;
  }>();
  const pageFreq = new Map<string, number>();
  const eventFreq = new Map<string, number>();

  for (const r of ordered) {
    const token = nodeToken(r.event, r.path);
    if (r.event === 'pageview') pageFreq.set(r.path || '/', (pageFreq.get(r.path || '/') || 0) + 1);
    else eventFreq.set(r.event, (eventFreq.get(r.event) || 0) + 1);

    let s = sessions.get(r.session_id);
    if (!s) {
      s = { visitor_id: r.visitor_id, steps: [], country: r.country, device_type: r.device_type, source: r.source };
      sessions.set(r.session_id, s);
    }
    // Collapse consecutive duplicate steps (reloads / double fires)
    const prev = s.steps[s.steps.length - 1];
    if (!prev || prev.token !== token) {
      s.steps.push({ token, ts: r.ts });
    }
  }

  const topPages = [...pageFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k]) => k);
  const topEvents = [...eventFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k]) => k);
  return { sessions, topPages, topEvents };
}

export async function userPaths(
  db: D1Database, siteId: string, period: Period, opts: PathsOptions = {}, filters: Filter[] = [],
) {
  const direction: 'forward' | 'backward' = opts.direction === 'backward' ? 'backward' : 'forward';
  const mode: 'pages' | 'pages_events' = opts.mode === 'pages_events' ? 'pages_events' : 'pages';
  const depth = Math.min(Math.max(Math.round(opts.depth ?? 4), 2), 5);
  const topN = Math.min(Math.max(Math.round(opts.top ?? 5), 3), 8);

  const { sessions, topPages, topEvents } = await fetchCleanSequences(db, siteId, period, mode === 'pages_events', filters);
  let anchor = (opts.anchor ?? '').trim();
  if (direction === 'backward' && !anchor) {
    anchor = (mode === 'pages_events' && topEvents.length ? `ev:${topEvents[0]}` : topPages[0]) || '';
  }

  // Extract aligned step sequences of length <= depth
  const chains: Array<{ sid: string; vid: string; seq: string[]; endedEarly: boolean }> = [];
  for (const [sid, s] of sessions.entries()) {
    const toks = s.steps.map((x) => x.token);
    if (toks.length === 0) continue;
    if (direction === 'forward') {
      let startIdx = 0;
      if (anchor) {
        startIdx = toks.indexOf(anchor);
        if (startIdx < 0) continue;
      }
      const slice = toks.slice(startIdx, startIdx + depth);
      const endedEarly = slice.length < depth;
      if (endedEarly) slice.push(EXIT_NODE);
      chains.push({ sid, vid: s.visitor_id, seq: slice, endedEarly });
    } else {
      const targetIdx = toks.indexOf(anchor);
      if (targetIdx < 0) continue;
      const before = toks.slice(Math.max(0, targetIdx - (depth - 1)), targetIdx + 1);
      // Right-align target to column depth - 1; prepend ENTRY_NODE if started closer to target
      const padded: string[] = [];
      if (before.length < depth) padded.push(ENTRY_NODE);
      padded.push(...before);
      const offset = depth - padded.length;
      const seq = new Array<string>(depth).fill('');
      for (let i = 0; i < padded.length; i++) seq[offset + i] = padded[i];
      chains.push({ sid, vid: s.visitor_id, seq, endedEarly: false });
    }
  }

  // Count per-column raw token weights to decide top-N per column
  const colCounts: Array<Map<string, number>> = Array.from({ length: depth }, () => new Map());
  for (const c of chains) {
    for (let col = 0; col < c.seq.length && col < depth; col++) {
      const tok = c.seq[col];
      if (!tok) continue;
      colCounts[col].set(tok, (colCounts[col].get(tok) || 0) + 1);
    }
  }

  const keptPerCol: Array<Set<string>> = colCounts.map((m) => {
    const sorted = [...m.entries()]
      .filter(([k]) => k !== EXIT_NODE && k !== ENTRY_NODE)
      .sort((a, b) => b[1] - a[1]);
    const keep = new Set(sorted.slice(0, topN).map(([k]) => k));
    keep.add(EXIT_NODE);
    keep.add(ENTRY_NODE);
    if (anchor) keep.add(anchor);
    return keep;
  });

  // Collapse tail into OTHER_NODE and aggregate nodes + edges
  const nodeTotals = new Map<string, { col: number; token: string; count: number; exit_count: number }>();
  const linkTotals = new Map<string, { source: string; target: string; col: number; value: number }>();

  for (const c of chains) {
    const norm: string[] = [];
    for (let col = 0; col < c.seq.length && col < depth; col++) {
      const tok = c.seq[col];
      if (!tok) { norm.push(''); continue; }
      norm.push(keptPerCol[col].has(tok) ? tok : OTHER_NODE);
    }
    for (let col = 0; col < norm.length; col++) {
      const tok = norm[col];
      if (!tok) continue;
      const id = `${col}::${tok}`;
      let n = nodeTotals.get(id);
      if (!n) { n = { col, token: tok, count: 0, exit_count: 0 }; nodeTotals.set(id, n); }
      n.count++;
      if (col + 1 < norm.length && norm[col + 1] === EXIT_NODE) n.exit_count++;

      if (col + 1 < norm.length && norm[col + 1]) {
        const tgtId = `${col + 1}::${norm[col + 1]}`;
        const ek = `${id}-->${tgtId}`;
        let l = linkTotals.get(ek);
        if (!l) { l = { source: id, target: tgtId, col, value: 0 }; linkTotals.set(ek, l); }
        l.value++;
      }
    }
  }

  const matched = chains.length;
  const colTotal = new Array<number>(depth).fill(0);
  for (const n of nodeTotals.values()) colTotal[n.col] += n.count;

  const nodes = [...nodeTotals.entries()]
    .map(([id, n]) => {
      const disp = nodeDisplay(n.token);
      return {
        id,
        col: n.col,
        token: n.token,
        label: disp.label,
        kind: disp.kind,
        count: n.count,
        share: matched ? Math.round((n.count / matched) * 1000) / 1000 : 0,
        exit_count: n.exit_count,
        exit_rate: n.count && n.token !== EXIT_NODE ? Math.round((n.exit_count / n.count) * 1000) / 1000 : 0,
      };
    })
    .sort((a, b) => a.col - b.col || (a.kind === 'exit' ? 1 : b.kind === 'exit' ? -1 : b.count - a.count));

  const links = [...linkTotals.values()]
    .map((l) => {
      const src = nodeTotals.get(l.source);
      return {
        ...l,
        share: src && src.count ? Math.round((l.value / src.count) * 1000) / 1000 : 0,
      };
    })
    .sort((a, b) => a.col - b.col || b.value - a.value);

  return {
    direction,
    mode,
    anchor: anchor || null,
    depth,
    sessions_total: sessions.size,
    matched_sessions: matched,
    anchors: { pages: topPages, events: topEvents },
    nodes,
    links,
  };
}

export async function pathNodeVisitors(
  db: D1Database, siteId: string, period: Period,
  opts: PathsOptions & { node: string; col: number; limit?: number },
  filters: Filter[] = [],
) {
  const direction: 'forward' | 'backward' = opts.direction === 'backward' ? 'backward' : 'forward';
  const mode: 'pages' | 'pages_events' = opts.mode === 'pages_events' ? 'pages_events' : 'pages';
  const depth = Math.min(Math.max(Math.round(opts.depth ?? 4), 2), 5);
  const col = Math.min(Math.max(Math.round(opts.col ?? 0), 0), depth - 1);
  const targetToken = (opts.node || '').trim();
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 150);

  const { sessions, topPages, topEvents } = await fetchCleanSequences(db, siteId, period, mode === 'pages_events', filters);
  let anchor = (opts.anchor ?? '').trim();
  if (direction === 'backward' && !anchor) {
    anchor = (mode === 'pages_events' && topEvents.length ? `ev:${topEvents[0]}` : topPages[0]) || '';
  }

  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  let total = 0;
  let droppedCount = 0;
  const visitors: Array<{
    visitor_id: string; session_id: string; ts: number;
    country: string | null; device_type: string | null; source: string | null;
    next_step: string; dropped: boolean;
  }> = [];

  for (const [sid, s] of sessions.entries()) {
    const toks = s.steps.map((x) => x.token);
    if (!toks.length) continue;
    let slice: string[] = [];
    let stepTs = s.steps[0].ts;
    if (direction === 'forward') {
      const startIdx = anchor ? toks.indexOf(anchor) : 0;
      if (startIdx < 0) continue;
      slice = toks.slice(startIdx, startIdx + depth);
      if (slice.length < depth) slice.push(EXIT_NODE);
      stepTs = s.steps[Math.min(startIdx + col, s.steps.length - 1)]?.ts ?? stepTs;
    } else {
      const idx = toks.indexOf(anchor);
      if (idx < 0) continue;
      const before = toks.slice(Math.max(0, idx - (depth - 1)), idx + 1);
      const padded = before.length < depth ? [ENTRY_NODE, ...before] : before;
      const offset = depth - padded.length;
      slice = new Array<string>(depth).fill('');
      for (let i = 0; i < padded.length; i++) slice[offset + i] = padded[i];
      stepTs = s.steps[idx]?.ts ?? stepTs;
    }

    if (slice[col] !== targetToken) continue;
    total++;
    const prevTok = col > 0 && slice[col - 1] ? slice[col - 1] : ENTRY_NODE;
    const nextTok = col + 1 < slice.length && slice[col + 1] ? slice[col + 1] : EXIT_NODE;
    incoming.set(prevTok, (incoming.get(prevTok) || 0) + 1);
    outgoing.set(nextTok, (outgoing.get(nextTok) || 0) + 1);
    const dropped = nextTok === EXIT_NODE;
    if (dropped) droppedCount++;
    if (visitors.length < limit) {
      visitors.push({
        visitor_id: s.visitor_id,
        session_id: sid,
        ts: stepTs,
        country: s.country,
        device_type: s.device_type,
        source: s.source ? canonicalSource(s.source) : null,
        next_step: nodeDisplay(nextTok).label,
        dropped,
      });
    }
  }

  visitors.sort((a, b) => Number(b.dropped) - Number(a.dropped) || b.ts - a.ts);
  const toList = (m: Map<string, number>) =>
    [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
      .map(([tok, n]) => ({ token: tok, label: nodeDisplay(tok).label, count: n, share: total ? Math.round((n / total) * 1000) / 1000 : 0 }));

  return {
    node: targetToken,
    label: nodeDisplay(targetToken).label,
    col,
    total,
    dropoff_count: droppedCount,
    dropoff_rate: total ? Math.round((droppedCount / total) * 1000) / 1000 : 0,
    incoming: toList(incoming),
    outgoing: toList(outgoing),
    visitors,
  };
}

// ---------------------------------------------------------------------------
// 2. Friction & UX Diagnostics (Rage, Dead, Quick Back, JS Errors, Score)
// ---------------------------------------------------------------------------

interface ParsedErrorInfo {
  message: string;
  filename: string;
}

function splitErrorMessage(raw: string): ParsedErrorInfo {
  const s = String(raw || '').trim();
  const m = s.match(/^(.*)\s+\(([^()]{1,48})\)$/);
  if (m) return { message: m[1].trim(), filename: m[2].trim() };
  return { message: s, filename: '' };
}

const FRICTION_EVENT_PRED =
  "event IN ('page_leave','page_pulse') AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0) AND verdict NOT IN ('bot','crawler')";
const QUICK_BACK_INFERRED_PRED =
  "event = 'page_leave' AND COALESCE(quick_back_count, 0) = 0 AND duration_ms > 0 AND duration_ms < 3000 AND verdict NOT IN ('bot','crawler')";

function scoreFrictionPage(p: {
  pv: number; uv: number; rage: number; dead: number; quick_backs: number; errors: number;
}): { friction_score: number; top_issue: string } {
  const denom = Math.max(p.pv, p.uv, 1);
  const weighted = p.errors * 3.5 + p.rage * 2.5 + p.dead * 1.5 + p.quick_backs * 1.0;
  const friction_score = weighted > 0
    ? Math.min(100, Math.round((weighted / denom) * 45 + Math.min(35, Math.log1p(weighted) * 12)))
    : 0;
  const issues: Array<[string, number]> = [
    ['js_error', p.errors * 3],
    ['rage_click', p.rage * 2.5],
    ['dead_click', p.dead * 1.5],
    ['quick_back', p.quick_backs],
  ];
  issues.sort((a, b) => b[1] - a[1]);
  return { friction_score, top_issue: issues[0][1] > 0 ? issues[0][0] : 'none' };
}

export interface BriefingFrictionResult {
  summary: {
    total_rage: number;
    total_dead: number;
    total_quick_backs: number;
    total_errors: number;
  };
  pages: Array<{
    path: string;
    rage: number;
    dead: number;
    quick_backs: number;
    errors: number;
    friction_score: number;
    top_issue: string;
  }>;
  errors: Array<{ pages?: string[] }>;
}

/**
 * Lightweight friction summary tailored to `siteBriefing()`.
 *
 * Computes the exact same `total_rage`, `total_dead`, `total_quick_backs`,
 * `total_errors`, and ranked `top_page` / `top_issue` as `frictionDiagnostics()`,
 * while running strictly sequentially (max 1 concurrent D1 query) and skipping
 * four heavy scans that `siteBriefing()` never displays:
 *   - duplicate `pvSiteRow` (30d pageview DISTINCT scan)
 *   - duplicate `frSiteRow` (friction DISTINCT scan)
 *   - full `breakdown('page')` (`sessions` bounce/exit + `revenue_events` + `page_leave`/`page_pulse`)
 *   - `propsRows LIMIT 4000` (4,000 wide heap JSON reads)
 */
export async function briefingFrictionSummary(
  db: D1Database,
  siteId: string,
  period: Period,
): Promise<BriefingFrictionResult> {
  const empty: BriefingFrictionResult = {
    summary: { total_rage: 0, total_dead: 0, total_quick_backs: 0, total_errors: 0 },
    pages: [],
    errors: [],
  };
  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length === 0) return empty;

  const frU = unionOver(
    tables,
    'path, rage_count, dead_count, err_count, quick_back_count',
    siteId,
    period.startTs,
    period.endTs,
    FRICTION_EVENT_PRED,
  );
  const frPageRows = await db.prepare(`
    SELECT COALESCE(NULLIF(path, ''), '/') AS path,
           COALESCE(SUM(COALESCE(rage_count, 0)), 0) AS rage,
           COALESCE(SUM(COALESCE(dead_count, 0)), 0) AS dead,
           COALESCE(SUM(COALESCE(err_count, 0)), 0) AS errors,
           COALESCE(SUM(COALESCE(quick_back_count, 0)), 0) AS quick_backs
    FROM (${frU.sql})
    GROUP BY 1
  `).bind(...frU.binds).all<{
    path: string; rage: number; dead: number; errors: number; quick_backs: number;
  }>();

  const qbU = unionOver(tables, 'path', siteId, period.startTs, period.endTs, QUICK_BACK_INFERRED_PRED);
  const qbPageRows = await db.prepare(`
    SELECT COALESCE(NULLIF(path, ''), '/') AS path,
           COUNT(*) AS qb
    FROM (${qbU.sql})
    GROUP BY 1
  `).bind(...qbU.binds).all<{ path: string; qb: number }>();

  type BriefingPageAcc = {
    path: string; pv: number; uv: number;
    rage: number; dead: number; quick_backs: number; errors: number;
  };
  const pageMap = new Map<string, BriefingPageAcc>();
  const getPage = (p: string): BriefingPageAcc => {
    let acc = pageMap.get(p);
    if (!acc) {
      acc = { path: p, pv: 0, uv: 0, rage: 0, dead: 0, quick_backs: 0, errors: 0 };
      pageMap.set(p, acc);
    }
    return acc;
  };

  let totalRage = 0, totalDead = 0, totalQb = 0, totalErr = 0;
  for (const r of frPageRows.results) {
    const rage = r.rage || 0;
    const dead = r.dead || 0;
    const errors = r.errors || 0;
    const quickBacks = r.quick_backs || 0;
    if (rage + dead + errors + quickBacks <= 0) continue;
    const pg = getPage(r.path);
    pg.rage += rage;
    pg.dead += dead;
    pg.errors += errors;
    pg.quick_backs += quickBacks;
    totalRage += rage;
    totalDead += dead;
    totalErr += errors;
    totalQb += quickBacks;
  }
  for (const r of qbPageRows.results) {
    const qb = r.qb || 0;
    if (qb <= 0) continue;
    const pg = getPage(r.path);
    pg.quick_backs += qb;
    totalQb += qb;
  }

  // Only fetch lightweight page PV/UV denominators when >= 2 friction pages compete
  // for `top_page` ranking — uses rollup_page_daily + contiguous live pageviews only
  // (never touches sessions, revenue_events, page_leave, or props).
  if (pageMap.size > 1) {
    const split = hybridSplit(period);
    let populatedFromHybrid = false;
    if (!period.subDay && split.hasPast) {
      const rolledRes = await db.prepare(
        'SELECT day FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?',
      ).bind(siteId, split.pastStart, split.pastEnd).all<{ day: string }>();
      const rolledDays = new Set(rolledRes.results.map((r) => r.day));
      if (rolledDays.size > 0) {
        populatedFromHybrid = true;
        const rpRows = await db.prepare(`
          SELECT day, COALESCE(NULLIF(path, ''), '/') AS path,
                 COALESCE(SUM(pv_clean), 0) AS pv,
                 COALESCE(SUM(uv_clean), 0) AS uv
          FROM rollup_page_daily
          WHERE site_id = ? AND day BETWEEN ? AND ?
          GROUP BY day, COALESCE(NULLIF(path, ''), '/')
        `).bind(siteId, split.pastStart, split.pastEnd).all<{
          day: string; path: string; pv: number; uv: number;
        }>();
        for (const r of rpRows.results) {
          if (!rolledDays.has(r.day)) continue;
          const pg = pageMap.get(r.path);
          if (pg) {
            pg.pv += r.pv || 0;
            pg.uv += r.uv || 0;
          }
        }
        const missingPast = recentPastSpans(period, split.pastStart, split.pastEnd)
          .filter((sp) => !rolledDays.has(sp.day));
        const liveRuns = await resolveContiguousLiveRuns(db, siteId, missingPast, split.today);
        for (const run of liveRuns) {
          for (let i = 0; i < run.spans.length; i += 60) {
            const chunkSpans = run.spans.slice(i, i + 60);
            const chunkStart = chunkSpans[0].startTs;
            const chunkEnd = chunkSpans[chunkSpans.length - 1].endTs;
            const liveTables = await eventTables(db, chunkStart, chunkEnd);
            if (liveTables.length === 0) continue;
            const dayCase = buildLocalDayCaseSql(chunkSpans, 'ts');
            const pvU = unionOver(
              liveTables,
              'ts, path, visitor_id',
              siteId,
              chunkStart,
              chunkEnd,
              "event = 'pageview' AND verdict NOT IN ('bot','crawler')",
            );
            const liveRows = await db.prepare(`
              SELECT ${dayCase} AS local_day,
                     COALESCE(NULLIF(path, ''), '/') AS path,
                     COUNT(*) AS pv,
                     COUNT(DISTINCT visitor_id) AS uv
              FROM (${pvU.sql})
              GROUP BY local_day, COALESCE(NULLIF(path, ''), '/')
            `).bind(...pvU.binds).all<{ local_day: string | null; path: string; pv: number; uv: number }>();
            for (const r of liveRows.results) {
              if (!r.local_day || rolledDays.has(r.local_day)) continue;
              const pg = pageMap.get(r.path);
              if (pg) {
                pg.pv += r.pv || 0;
                pg.uv += r.uv || 0;
              }
            }
          }
        }
      }
    }
    if (!populatedFromHybrid) {
      const pvU = unionOver(
        tables,
        'path, visitor_id',
        siteId,
        period.startTs,
        period.endTs,
        "event = 'pageview' AND verdict NOT IN ('bot','crawler')",
      );
      const liveRows = await db.prepare(`
        SELECT COALESCE(NULLIF(path, ''), '/') AS path,
               COUNT(*) AS pv,
               COUNT(DISTINCT visitor_id) AS uv
        FROM (${pvU.sql})
        GROUP BY 1
      `).bind(...pvU.binds).all<{ path: string; pv: number; uv: number }>();
      for (const r of liveRows.results) {
        const pg = pageMap.get(r.path);
        if (pg) {
          pg.pv += r.pv || 0;
          pg.uv += r.uv || 0;
        }
      }
    }
  }

  const pages = [...pageMap.values()]
    .map((p) => {
      const scored = scoreFrictionPage(p);
      return {
        path: p.path,
        rage: p.rage,
        dead: p.dead,
        quick_backs: p.quick_backs,
        errors: p.errors,
        friction_score: scored.friction_score,
        top_issue: scored.top_issue,
      };
    })
    .sort((a, b) => b.friction_score - a.friction_score || (b.errors + b.rage + b.dead + b.quick_backs) - (a.errors + a.rage + a.dead + a.quick_backs))
    .slice(0, 10);

  return {
    summary: {
      total_rage: totalRage,
      total_dead: totalDead,
      total_quick_backs: totalQb,
      total_errors: totalErr,
    },
    pages,
    errors: [],
  };
}

export async function frictionDiagnostics(
  db: D1Database, siteId: string, period: Period, filters: Filter[] = [],
) {
  const empty = {
    summary: {
      total_rage: 0, total_dead: 0, total_quick_backs: 0, total_errors: 0,
      affected_visitors: 0, clean_visitors: 0, affected_share: 0, friction_score: 0,
    },
    pages: [] as Array<{
      path: string; pv: number; uv: number;
      rage: number; dead: number; quick_backs: number; errors: number;
      affected_visitors: number; friction_score: number; top_issue: string;
    }>,
    errors: [] as Array<{
      message: string; filename: string; count: number; visitors: number;
      pages: string[]; browsers: string[]; oses: string[]; last_seen: number;
    }>,
    elements: [] as Array<{
      path: string; target: string; clicks: number; dead: number; rage: number; dead_ratio: number;
    }>,
    sampled_details: false,
  };

  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length === 0) return empty;
  const fctx = { siteId, startTs: period.startTs, endTs: period.endTs };
  const ef = evFilter(filters, undefined, fctx);
  const fSql = ef.sql ? ` AND ${ef.sql}` : '';

  // 1. Exact full-period friction totals & per-page counts via SQL over the
  //    partial covering index idx_evYYYYMM_friction (NEVER truncated by a 20k
  //    raw-row cap, eliminating 10x undercounting on busy sites!).
  const frPred = `${FRICTION_EVENT_PRED}${fSql}`;
  const frU = unionOver(tables, 'path, visitor_id, rage_count, dead_count, err_count, quick_back_count', siteId, period.startTs, period.endTs, frPred, ef.binds);

  // 2. Exact inferred <3s quick-backs on page_leave rows without explicit SDK quick_back_count
  const qbPred = `${QUICK_BACK_INFERRED_PRED}${fSql}`;
  const qbU = unionOver(tables, 'path, visitor_id', siteId, period.startTs, period.endTs, qbPred, ef.binds);

  // 3. Clean visitor denominator via covering index idx_evYYYYMM_pv_agg +
  //    per-page pv/uv via hybrid rollup_page_daily breakdown (avoids scanning
  //    7d/30d raw pageview heap rows!).
  const pvPred = `event = 'pageview' AND verdict NOT IN ('bot','crawler')${fSql}`;
  const pvSiteU = unionOver(tables, 'visitor_id', siteId, period.startTs, period.endTs, pvPred, ef.binds);

  // 4. Bounded recent sample of friction-carrying props JSON ONLY (for error
  //    message strings & dead/rage clicked element labels)
  const DETAIL_LIMIT = 4000;
  const propsPred = `${frPred} AND props IS NOT NULL`;
  const propsU = unionOver(tables, 'visitor_id, path, browser, os, ts, props', siteId, period.startTs, period.endTs, propsPred, ef.binds);

  // Stage into two waves of 3 queries to avoid bursting 6 simultaneous D1 queries
  const [frPageRows, frSiteRow, pvSiteRow] = await Promise.all([
    db.prepare(`
      SELECT COALESCE(NULLIF(path, ''), '/') AS path,
             COALESCE(SUM(COALESCE(rage_count, 0)), 0) AS rage,
             COALESCE(SUM(COALESCE(dead_count, 0)), 0) AS dead,
             COALESCE(SUM(COALESCE(err_count, 0)), 0) AS errors,
             COALESCE(SUM(COALESCE(quick_back_count, 0)), 0) AS quick_backs,
             COUNT(DISTINCT visitor_id) AS affected_visitors
      FROM (${frU.sql})
      GROUP BY 1
    `).bind(...frU.binds).all<{
      path: string; rage: number; dead: number; errors: number; quick_backs: number; affected_visitors: number;
    }>(),
    db.prepare(`
      SELECT COUNT(DISTINCT visitor_id) AS affected_visitors
      FROM (${frU.sql})
    `).bind(...frU.binds).first<{ affected_visitors: number }>(),
    db.prepare(`SELECT COUNT(DISTINCT visitor_id) AS uv FROM (${pvSiteU.sql})`)
      .bind(...pvSiteU.binds).first<{ uv: number }>(),
  ]);

  const [qbPageRows, pageBd, propsRows] = await Promise.all([
    db.prepare(`
      SELECT COALESCE(NULLIF(path, ''), '/') AS path,
             COUNT(*) AS qb,
             COUNT(DISTINCT visitor_id) AS qb_visitors
      FROM (${qbU.sql})
      GROUP BY 1
    `).bind(...qbU.binds).all<{ path: string; qb: number; qb_visitors: number }>(),
    breakdown(db, siteId, 'page', period, 100, null, filters),
    db.prepare(`
      SELECT visitor_id, path, browser, os, ts, props
      FROM (${propsU.sql})
      ORDER BY ts DESC LIMIT ?
    `).bind(...propsU.binds, DETAIL_LIMIT).all<{
      visitor_id: string; path: string; browser: string | null; os: string | null; ts: number; props: string | null;
    }>(),
  ]);

  type PageAcc = {
    path: string; pv: number; uv: number;
    rage: number; dead: number; quick_backs: number; errors: number;
    affected_visitors: number;
  };
  const pageMap = new Map<string, PageAcc>();
  const getPage = (p: string): PageAcc => {
    let acc = pageMap.get(p);
    if (!acc) {
      acc = { path: p, pv: 0, uv: 0, rage: 0, dead: 0, quick_backs: 0, errors: 0, affected_visitors: 0 };
      pageMap.set(p, acc);
    }
    return acc;
  };

  for (const rawRow of (pageBd.rows || []) as Array<{ path?: string; pv?: number; uv?: number; pv_clean?: number; uv_clean?: number }>) {
    const p = rawRow.path || '/';
    const pg = getPage(p);
    pg.pv += Number(rawRow.pv_clean ?? rawRow.pv ?? 0);
    pg.uv += Number(rawRow.uv_clean ?? rawRow.uv ?? 0);
  }

  let totalRage = 0, totalDead = 0, totalQb = 0, totalErr = 0;
  for (const r of frPageRows.results) {
    const pg = getPage(r.path);
    pg.rage += r.rage || 0;
    pg.dead += r.dead || 0;
    pg.errors += r.errors || 0;
    pg.quick_backs += r.quick_backs || 0;
    pg.affected_visitors += r.affected_visitors || 0;
    totalRage += r.rage || 0;
    totalDead += r.dead || 0;
    totalErr += r.errors || 0;
    totalQb += r.quick_backs || 0;
  }

  let inferredQbVisitors = 0;
  for (const r of qbPageRows.results) {
    const pg = getPage(r.path);
    pg.quick_backs += r.qb || 0;
    const nextAff = pg.affected_visitors + (r.qb_visitors || 0);
    pg.affected_visitors = pg.uv > 0 ? Math.min(pg.uv, nextAff) : nextAff;
    totalQb += r.qb || 0;
    inferredQbVisitors += r.qb_visitors || 0;
  }

  // Parse bounded recent props sample for grouped JS error messages & click targets
  const errGroups = new Map<string, {
    message: string; filename: string; count: number;
    visitors: Set<string>; pages: Set<string>; browsers: Set<string>; oses: Set<string>; last_seen: number;
  }>();
  const elMap = new Map<string, { path: string; target: string; clicks: number; dead: number; rage: number }>();

  for (const r of propsRows.results) {
    if (!r.props) continue;
    const path = r.path || '/';
    try {
      const p = JSON.parse(r.props) as {
        err?: Array<{ m?: string; n?: number }>;
        ck?: Array<{ s?: string; n?: number; d?: number; r?: number }>;
      };
      if (Array.isArray(p.err)) {
        for (const e of p.err) {
          if (!e?.m) continue;
          const info = splitErrorMessage(e.m);
          const gk = `${info.message}||${info.filename}`;
          let g = errGroups.get(gk);
          if (!g) {
            g = {
              message: info.message, filename: info.filename, count: 0,
              visitors: new Set(), pages: new Set(), browsers: new Set(), oses: new Set(), last_seen: r.ts,
            };
            errGroups.set(gk, g);
          }
          g.count += e.n || 1;
          g.visitors.add(r.visitor_id);
          g.pages.add(path);
          if (r.browser) g.browsers.add(r.browser);
          if (r.os) g.oses.add(r.os);
          if (r.ts > g.last_seen) g.last_seen = r.ts;
        }
      }
      if (Array.isArray(p.ck)) {
        for (const c of p.ck) {
          if (!c?.s) continue;
          const ek = `${path}\0${c.s}`;
          let el = elMap.get(ek);
          if (!el) { el = { path, target: c.s, clicks: 0, dead: 0, rage: 0 }; elMap.set(ek, el); }
          el.clicks += c.n || 0;
          el.dead += c.d || 0;
          el.rage += c.r || 0;
        }
      }
    } catch { /* ignore */ }
  }

  const pages = [...pageMap.values()]
    .filter((p) => p.pv > 0 || p.rage + p.dead + p.quick_backs + p.errors > 0)
    .map((p) => {
      const scored = scoreFrictionPage(p);
      return {
        path: p.path,
        pv: p.pv,
        uv: p.uv,
        rage: p.rage,
        dead: p.dead,
        quick_backs: p.quick_backs,
        errors: p.errors,
        affected_visitors: p.affected_visitors,
        friction_score: scored.friction_score,
        top_issue: scored.top_issue,
      };
    })
    .sort((a, b) => b.friction_score - a.friction_score || (b.errors + b.rage + b.dead + b.quick_backs) - (a.errors + a.rage + a.dead + a.quick_backs))
    .slice(0, 30);

  const errors = [...errGroups.values()]
    .map((g) => ({
      message: g.message,
      filename: g.filename,
      count: g.count,
      visitors: g.visitors.size,
      pages: [...g.pages].slice(0, 5),
      browsers: [...g.browsers].slice(0, 5),
      oses: [...g.oses].slice(0, 5),
      last_seen: g.last_seen,
    }))
    .sort((a, b) => b.visitors - a.visitors || b.count - a.count)
    .slice(0, 50);

  const elements = [...elMap.values()]
    .filter((e) => e.dead > 0 || e.rage > 0)
    .map((e) => ({
      ...e,
      dead_ratio: e.clicks > 0 ? Math.round((e.dead / e.clicks) * 1000) / 1000 : (e.dead > 0 ? 1 : 0),
    }))
    .sort((a, b) => (b.rage * 2 + b.dead) - (a.rage * 2 + a.dead))
    .slice(0, 30);

  const uvTotal = Math.max(pvSiteRow?.uv ?? 0, frSiteRow?.affected_visitors ?? 0);
  const affectedFinal = frSiteRow?.affected_visitors ? Math.min(uvTotal || frSiteRow.affected_visitors, Math.max(frSiteRow.affected_visitors, inferredQbVisitors)) : Math.min(uvTotal || inferredQbVisitors, inferredQbVisitors);
  const affectedShare = uvTotal > 0 ? Math.round((affectedFinal / uvTotal) * 1000) / 1000 : 0;
  const siteScore = uvTotal > 0 && (totalRage + totalDead + totalQb + totalErr) > 0
    ? Math.min(100, Math.round(affectedShare * 70 + Math.min(30, Math.log1p(totalErr * 3 + totalRage * 2 + totalDead + totalQb) * 8)))
    : 0;

  return {
    summary: {
      total_rage: totalRage,
      total_dead: totalDead,
      total_quick_backs: totalQb,
      total_errors: totalErr,
      affected_visitors: affectedFinal,
      clean_visitors: uvTotal,
      affected_share: affectedShare,
      friction_score: siteScore,
    },
    pages,
    errors,
    elements,
    sampled_details: propsRows.results.length >= DETAIL_LIMIT,
  };
}

// ---------------------------------------------------------------------------
// 3. Retention Cohorts (D1/D3/D7/D14/D30 & W1–W4) + New vs Returning vs Power
// ---------------------------------------------------------------------------

export interface RetentionOptions {
  granularity?: 'day' | 'week' | string | null;
  channel?: string | null;
  entry_page?: string | null;
}

function weekKey(ymd: { y: number; m0: number; d: number }): string {
  const mon = addDays(ymd.y, ymd.m0, ymd.d, -weekdayMon0(ymd.y, ymd.m0, ymd.d));
  return dayStr(mon.y, mon.m0, mon.d);
}

function dayDiffStr(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Collapse sorted YYYY-MM-DD day strings into maximal contiguous [start, end] runs. */
function coalesceCalendarDays(sortedDays: readonly string[]): Array<{ start: string; end: string }> {
  const ranges: Array<{ start: string; end: string }> = [];
  for (const d of sortedDays) {
    const prev = ranges[ranges.length - 1];
    if (prev) {
      if (prev.end === d) continue;
      const [y, m, day] = prev.end.split('-').map(Number);
      const nxt = addDays(y, m - 1, day, 1);
      if (dayStr(nxt.y, nxt.m0, nxt.d) === d) {
        prev.end = d;
        continue;
      }
    }
    ranges.push({ start: d, end: d });
  }
  return ranges;
}

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CONV_CTE_BINDS = 65; // leaves >=35 binds below D1's 100-bind hard limit for vis_win/rev_v/filters

function isMissingRevenueTableErr(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table\b.*revenue_events/i.test(msg);
}

/**
 * Hybrid `conv_v` CTE for `retentionCohorts`:
 * Reads completed conversion-verified past days from compact `visitor_daily`
 * (where `SUM(visitor_daily.conversions) === rollup_site_daily.conversions`)
 * and scans `events_YYYYMM` ONLY for today and any unverified contiguous runs
 * (using partial covering index `idx_evYYYYMM_conv` and `unionAllBalanced`).
 *
 * Uses ALL verified days (including verified 0-conversion days) when collapsing
 * calendar ranges AND inlines strictly validated YYYY-MM-DD literals so sparse
 * 90d/this_year/730d queries fold into 1 range with only 1 bind (never exceeding
 * D1's 100-variable cap).
 */
async function buildRetentionConvCte(
  db: D1Database,
  siteId: string,
  period: Period,
): Promise<{ cteSql: string; binds: unknown[] }> {
  const rawFallback = async (): Promise<{ cteSql: string; binds: unknown[] }> => {
    const tables = await eventTables(db, period.startTs, period.endTs);
    if (tables.length === 0) {
      return { cteSql: 'conv_v AS (SELECT NULL AS visitor_id, 0 AS cv WHERE 0),', binds: [] };
    }
    const inlineTs = tables.length * 3 > MAX_CONV_CTE_BINDS;
    const lo = Math.trunc(period.startTs);
    const hi = Math.trunc(period.endTs);
    const arms = tables.map((t) =>
      inlineTs
        ? `SELECT visitor_id FROM ${t} WHERE site_id = ? AND ts >= ${lo} AND ts < ${hi} AND verdict NOT IN ('bot','crawler') AND event NOT IN (${RESERVED_EVENTS_SQL})`
        : `SELECT visitor_id FROM ${t} WHERE site_id = ? AND ts >= ? AND ts < ? AND verdict NOT IN ('bot','crawler') AND event NOT IN (${RESERVED_EVENTS_SQL})`,
    );
    return {
      cteSql: `conv_v AS (
        SELECT visitor_id, COUNT(*) AS cv
        FROM (${unionAllBalanced(arms)})
        GROUP BY visitor_id
      ),`,
      binds: inlineTs
        ? tables.map(() => siteId)
        : tables.flatMap(() => [siteId, period.startTs, period.endTs]),
    };
  };

  if (period.subDay) return rawFallback();
  const split = hybridSplit(period);
  if (!split.hasPast) return rawFallback();

  let rollRows: Array<{ day: string; conversions: number }>;
  let vdRows: Array<{ day: string; conversions: number }>;
  try {
    const [rRes, vRes] = await Promise.all([
      db.prepare(
        'SELECT day, COALESCE(conversions, 0) AS conversions FROM rollup_site_daily WHERE site_id = ? AND day BETWEEN ? AND ?',
      ).bind(siteId, split.pastStart, split.pastEnd).all<{ day: string; conversions: number }>(),
      db.prepare(
        'SELECT day, COALESCE(SUM(conversions), 0) AS conversions FROM visitor_daily WHERE site_id = ? AND day BETWEEN ? AND ? AND conversions > 0 GROUP BY day',
      ).bind(siteId, split.pastStart, split.pastEnd).all<{ day: string; conversions: number }>(),
    ]);
    rollRows = rRes.results;
    vdRows = vRes.results;
  } catch {
    return rawFallback();
  }

  if (rollRows.length === 0) return rawFallback();

  const vdSumByDay = new Map(vdRows.map((r) => [r.day, r.conversions || 0]));
  const verifiedDays = new Set<string>();
  let hasVerifiedPositive = false;
  for (const r of rollRows) {
    if (!ISO_DAY_RE.test(r.day)) continue;
    const expected = r.conversions || 0;
    const actual = vdSumByDay.get(r.day) ?? 0;
    if (actual === expected) {
      verifiedDays.add(r.day);
      if (expected > 0) hasVerifiedPositive = true;
    }
  }

  const capDay = fallbackCapStartDay(period);
  if (rollRows.some((r) => r.day < capDay && !verifiedDays.has(r.day))) {
    return rawFallback();
  }
  if (verifiedDays.size === 0) return rawFallback();

  const convArms: string[] = [];
  const convBinds: unknown[] = [];

  if (hasVerifiedPositive) {
    // Collapse ALL verified days (including verified 0-conversion days, which
    // hold 0 rows with conversions > 0 in visitor_daily) so sparse 90d/this_year
    // conversion calendars fold into 1 contiguous range with strictly 1 bind.
    const sortedVerified = [...verifiedDays].sort();
    const ranges = coalesceCalendarDays(sortedVerified);
    const minDay = ranges[0].start;
    const maxDay = ranges[ranges.length - 1].end;
    if (ranges.length === 1) {
      convArms.push(
        `SELECT visitor_id, SUM(conversions) AS cv FROM visitor_daily WHERE site_id = ? AND day >= '${minDay}' AND day <= '${maxDay}' AND conversions > 0 GROUP BY visitor_id`,
      );
      convBinds.push(siteId);
    } else {
      const orClause = ranges.map((rg) => `(day >= '${rg.start}' AND day <= '${rg.end}')`).join(' OR ');
      convArms.push(
        `SELECT visitor_id, SUM(conversions) AS cv FROM visitor_daily WHERE site_id = ? AND day >= '${minDay}' AND day <= '${maxDay}' AND conversions > 0 AND (${orClause}) GROUP BY visitor_id`,
      );
      convBinds.push(siteId);
    }
  }

  const missingPast = recentPastSpans(period, split.pastStart, split.pastEnd)
    .filter((sp) => !verifiedDays.has(sp.day));
  const liveRuns = await resolveContiguousLiveRuns(db, siteId, missingPast, split.today);
  const livePairs: Array<{ table: string; startTs: number; endTs: number }> = [];
  for (const run of liveRuns) {
    const runTables = await eventTables(db, run.startTs, run.endTs);
    for (const t of runTables) {
      livePairs.push({ table: t, startTs: run.startTs, endTs: run.endTs });
    }
  }

  // Hard D1 bind-budget guard: if shattered live runs would exceed our safe
  // bind budget (65, leaving >=35 binds below D1's 100-bind hard limit), fall
  // back cleanly to bounded rawFallback (or inline integer timestamps if needed).
  if (convBinds.length + livePairs.length * 3 > MAX_CONV_CTE_BINDS) {
    if (convBinds.length + livePairs.length <= MAX_CONV_CTE_BINDS) {
      for (const lp of livePairs) {
        const lo = Math.trunc(lp.startTs);
        const hi = Math.trunc(lp.endTs);
        convArms.push(
          `SELECT visitor_id, COUNT(*) AS cv FROM ${lp.table} WHERE site_id = ? AND ts >= ${lo} AND ts < ${hi} AND verdict NOT IN ('bot','crawler') AND event NOT IN (${RESERVED_EVENTS_SQL}) GROUP BY visitor_id`,
        );
        convBinds.push(siteId);
      }
    } else {
      return rawFallback();
    }
  } else {
    for (const lp of livePairs) {
      convArms.push(
        `SELECT visitor_id, COUNT(*) AS cv FROM ${lp.table} WHERE site_id = ? AND ts >= ? AND ts < ? AND verdict NOT IN ('bot','crawler') AND event NOT IN (${RESERVED_EVENTS_SQL}) GROUP BY visitor_id`,
      );
      convBinds.push(siteId, lp.startTs, lp.endTs);
    }
  }

  if (convArms.length === 0) {
    return { cteSql: 'conv_v AS (SELECT NULL AS visitor_id, 0 AS cv WHERE 0),', binds: [] };
  }
  if (convArms.length === 1) {
    return { cteSql: `conv_v AS (${convArms[0]}),`, binds: convBinds };
  }
  return {
    cteSql: `conv_v AS (
      SELECT visitor_id, SUM(cv) AS cv
      FROM (${unionAllBalanced(convArms)})
      GROUP BY visitor_id
    ),`,
    binds: convBinds,
  };
}

export async function retentionCohorts(
  db: D1Database, siteId: string, period: Period, opts: RetentionOptions = {},
) {
  const granularity: 'day' | 'week' = opts.granularity === 'week' ? 'week' : 'day';
  const channelFilter = (opts.channel || '').trim() || null;
  const entryFilter = (opts.entry_page || '').trim() || null;
  const tz = period.tz || 'UTC';
  const todayYmd = localYMD(period.now, tz);
  const todayStr = dayStr(todayYmd.y, todayYmd.m0, todayYmd.d);
  const todayWeekStr = weekKey(todayYmd);

  // Lookback window for cohorts: at least 35 days (day) or 56 days (week), capped
  // at 95 days so the local-day SQL CASE stays compact and fast on D1.
  const minLookbackDays = granularity === 'week' ? 56 : 35;
  const rawLookbackStartTs = Math.min(period.startTs, period.now - minLookbackDays * 86_400_000);
  const lookbackStartTs = Math.max(rawLookbackStartTs, period.endTs - 95 * 86_400_000);
  const lookbackYmd = localYMD(lookbackStartTs, tz);
  const lookbackMinDay = dayStr(lookbackYmd.y, lookbackYmd.m0, lookbackYmd.d);
  const lookbackMinWeek = weekKey(lookbackYmd);
  const endYmd = localYMD(Math.max(lookbackStartTs, period.endTs - 1), tz);
  const endDayStr = dayStr(endYmd.y, endYmd.m0, endYmd.d);

  const spans = localDaySpansInRange(tz, lookbackMinDay, endDayStr);
  const dayCase = buildLocalDayCaseSql(spans, 's.started_at');
  const weekCase = spans.length === 0 ? 'NULL' : `CASE ${spans.map((sp) => {
    const [y, m, d] = sp.day.split('-').map(Number);
    const wk = weekKey({ y, m0: m - 1, d });
    return `WHEN s.started_at >= ${Math.trunc(sp.startTs)} AND s.started_at < ${Math.trunc(sp.endTs)} THEN '${wk}'`;
  }).join(' ')} ELSE NULL END`;

  const bucketExpr = granularity === 'week' ? weekCase : dayCase;
  const offsets = granularity === 'week' ? [1, 2, 3, 4] : [1, 3, 7, 14, 30];
  const prefix = granularity === 'week' ? 'W' : 'D';

  // Aggregate ALL clean sessions inside SQLite (zero 30k-row ASC truncation that
  // previously dropped recent days on >30k-session sites!). Returns only <=14
  // cohort rows + 3 segment rows + channel/entry facets over the wire.
  const chFilterSql = channelFilter ? ' AND vf.first_ch = ?' : '';
  const epFilterSql = entryFilter ? ' AND vf.first_ep = ?' : '';
  const filterBinds: unknown[] = [];
  if (channelFilter) filterBinds.push(channelFilter);
  if (entryFilter) filterBinds.push(entryFilter);

  const retColsSql = granularity === 'week'
    ? offsets.map((off) => `COUNT(DISTINCT CASE WHEN vb.b = date(vf.cohort_key, '+${off * 7} day') THEN vf.visitor_id END) AS r_${off}`).join(', ')
    : offsets.map((off) => off === 1
      ? `COUNT(DISTINCT CASE WHEN vb.b = date(vf.cohort_key, '+1 day') THEN vf.visitor_id END) AS r_1`
      : `COUNT(DISTINCT CASE WHEN vb.b >= date(vf.cohort_key, '+${off} day') THEN vf.visitor_id END) AS r_${off}`).join(', ');

  const cohortLimit = granularity === 'week' ? 8 : 14;
  const minCohortKey = granularity === 'week' ? lookbackMinWeek : lookbackMinDay;

  const cohortRows = await db.prepare(`
      WITH vis_b AS MATERIALIZED (
        SELECT s.visitor_id, ${bucketExpr} AS b,
               MIN(s.started_at) AS min_ts,
               MIN(CAST(s.started_at AS TEXT) || '|' || COALESCE(s.channel, 'direct')) AS ch_pair,
               MIN(CAST(s.started_at AS TEXT) || '|' || COALESCE(s.entry_page, '/')) AS ep_pair
        FROM sessions s
        WHERE s.site_id = ? AND s.verdict NOT IN ('bot','crawler')
          AND s.started_at >= ? AND s.started_at < ?
        GROUP BY s.visitor_id, b
      ),
      vis_first AS (
        SELECT vb.visitor_id,
               MIN(vb.b) AS cohort_key,
               MIN(CASE WHEN vp.first_seen IS NOT NULL AND vp.first_seen < vb.min_ts THEN vp.first_seen ELSE vb.min_ts END) AS first_ts,
               SUBSTR(MIN(vb.ch_pair), INSTR(MIN(vb.ch_pair), '|') + 1) AS first_ch,
               SUBSTR(MIN(vb.ep_pair), INSTR(MIN(vb.ep_pair), '|') + 1) AS first_ep
        FROM vis_b vb
        LEFT JOIN visitor_profiles vp ON vp.site_id = ? AND vp.visitor_id = vb.visitor_id
        WHERE vb.b IS NOT NULL
        GROUP BY vb.visitor_id
      )
      SELECT vf.cohort_key AS cohort,
             COUNT(DISTINCT vf.visitor_id) AS size,
             ${retColsSql}
      FROM vis_first vf
      JOIN vis_b vb ON vb.visitor_id = vf.visitor_id
      WHERE vf.first_ts >= ? AND vf.cohort_key >= ?${chFilterSql}${epFilterSql}
      GROUP BY vf.cohort_key
      ORDER BY vf.cohort_key DESC
      LIMIT ?
    `).bind(siteId, lookbackStartTs, period.endTs, siteId, lookbackStartTs, minCohortKey, ...filterBinds, cohortLimit)
    .all<Record<string, unknown>>();

  const [chRows, epRows] = await Promise.all([
    db.prepare(`
      SELECT COALESCE(channel, 'direct') AS k, COUNT(DISTINCT visitor_id) AS n
      FROM sessions
      WHERE site_id = ? AND verdict NOT IN ('bot','crawler')
        AND started_at >= ? AND started_at < ?
      GROUP BY 1 ORDER BY n DESC LIMIT 20
    `).bind(siteId, lookbackStartTs, period.endTs).all<{ k: string; n: number }>(),
    db.prepare(`
      SELECT COALESCE(entry_page, '/') AS k, COUNT(DISTINCT visitor_id) AS n
      FROM sessions
      WHERE site_id = ? AND verdict NOT IN ('bot','crawler')
        AND started_at >= ? AND started_at < ?
      GROUP BY 1 ORDER BY n DESC LIMIT 20
    `).bind(siteId, lookbackStartTs, period.endTs).all<{ k: string; n: number }>(),
  ]);

  const avgNum = offsets.map(() => 0);
  const avgDen = offsets.map(() => 0);
  const cohorts = cohortRows.results.map((r) => {
    const ck = String(r.cohort);
    const size = Number(r.size) || 0;
    const buckets = offsets.map((off, idx) => {
      const [y, m, d] = ck.split('-').map(Number);
      const tgt = addDays(y, m - 1, d, granularity === 'week' ? off * 7 : off);
      const targetKey = dayStr(tgt.y, tgt.m0, tgt.d);
      const mature = granularity === 'week' ? targetKey <= todayWeekStr : targetKey <= todayStr;
      if (!mature) {
        return { label: `${prefix}${off}`, offset: off, retained: 0, rate: null as number | null, mature: false };
      }
      const retained = Number(r[`r_${off}`]) || 0;
      avgNum[idx] += retained;
      avgDen[idx] += size;
      return {
        label: `${prefix}${off}`,
        offset: off,
        retained,
        rate: size > 0 ? Math.round((retained / size) * 1000) / 1000 : 0,
        mature: true,
      };
    });
    return { cohort: ck, size, buckets };
  });

  const averages = offsets.map((off, idx) => ({
    label: `${prefix}${off}`,
    offset: off,
    rate: avgDen[idx] > 0 ? Math.round((avgNum[idx] / avgDen[idx]) * 1000) / 1000 : null,
  }));

  // Build New vs Returning vs Power Visitors breakdown in SQL (0 row cap!)
  type SegKey = 'new' | 'returning' | 'power';
  type SegRow = {
    seg: SegKey; visitors: number; sessions: number; pv: number; dur_ms: number;
    converters: number; conversions: number; revenue: number;
  };
  const { cteSql: convCte, binds: convBinds } = await buildRetentionConvCte(db, siteId, period);

  const buildSegSql = (withRev: boolean) => `
    WITH vis_win AS (
      SELECT s.visitor_id,
             COUNT(DISTINCT ${dayCase}) AS active_days,
             MIN(s.started_at) AS min_ts,
             SUBSTR(MIN(CAST(s.started_at AS TEXT) || '|' || COALESCE(s.channel, 'direct')), INSTR(MIN(CAST(s.started_at AS TEXT) || '|' || COALESCE(s.channel, 'direct')), '|') + 1) AS first_ch,
             SUBSTR(MIN(CAST(s.started_at AS TEXT) || '|' || COALESCE(s.entry_page, '/')), INSTR(MIN(CAST(s.started_at AS TEXT) || '|' || COALESCE(s.entry_page, '/')), '|') + 1) AS first_ep,
             SUM(CASE WHEN s.started_at >= ? AND s.started_at < ? THEN 1 ELSE 0 END) AS p_sess,
             SUM(CASE WHEN s.started_at >= ? AND s.started_at < ? THEN COALESCE(s.pageviews, 0) ELSE 0 END) AS p_pv,
             SUM(CASE WHEN s.started_at >= ? AND s.started_at < ? THEN COALESCE(s.duration_ms, 0) ELSE 0 END) AS p_dur
      FROM sessions s
      WHERE s.site_id = ? AND s.verdict NOT IN ('bot','crawler')
        AND s.started_at >= ? AND s.started_at < ?
      GROUP BY s.visitor_id
      HAVING p_sess > 0
    ),
    ${convCte}
    ${withRev
      ? `rev_v AS (SELECT visitor_id, COALESCE(SUM(amount_usd), 0) AS rv FROM revenue_events WHERE site_id = ? AND ts >= ? AND ts < ? AND visitor_id IS NOT NULL GROUP BY visitor_id),`
      : `rev_v AS (SELECT NULL AS visitor_id, 0.0 AS rv WHERE 0),`}
    classified AS (
      SELECT vw.visitor_id, vw.p_sess, vw.p_pv, vw.p_dur,
             COALESCE(c.cv, 0) AS cv, COALESCE(r.rv, 0) AS rv,
             CASE
               WHEN vw.active_days >= 4 OR MAX(COALESCE(vp.sessions_count, 0), vw.active_days, vw.p_sess) >= 5 THEN 'power'
               WHEN (CASE WHEN vp.first_seen IS NOT NULL AND vp.first_seen < vw.min_ts THEN vp.first_seen ELSE vw.min_ts END) < ?
                    OR vw.active_days >= 2
                    OR MAX(COALESCE(vp.sessions_count, 0), vw.active_days, vw.p_sess) >= 2 THEN 'returning'
               ELSE 'new'
             END AS seg
      FROM vis_win vw
      LEFT JOIN visitor_profiles vp ON vp.site_id = ? AND vp.visitor_id = vw.visitor_id
      LEFT JOIN conv_v c ON c.visitor_id = vw.visitor_id
      LEFT JOIN rev_v r ON r.visitor_id = vw.visitor_id
      WHERE 1=1${channelFilter ? ' AND vw.first_ch = ?' : ''}${entryFilter ? ' AND vw.first_ep = ?' : ''}
    )
    SELECT seg,
           COUNT(*) AS visitors,
           COALESCE(SUM(p_sess), 0) AS sessions,
           COALESCE(SUM(p_pv), 0) AS pv,
           COALESCE(SUM(p_dur), 0) AS dur_ms,
           COALESCE(SUM(CASE WHEN cv > 0 OR rv > 0 THEN 1 ELSE 0 END), 0) AS converters,
           COALESCE(SUM(cv), 0) AS conversions,
           COALESCE(SUM(rv), 0) AS revenue
    FROM classified
    GROUP BY seg
  `;

  let segRows: SegRow[] = [];
  const baseSegBinds = [
    period.startTs, period.endTs, period.startTs, period.endTs, period.startTs, period.endTs,
    siteId, lookbackStartTs, period.endTs,
    ...convBinds,
  ];
  try {
    const res = await db.prepare(buildSegSql(true))
      .bind(...baseSegBinds, siteId, period.startTs, period.endTs, period.startTs, siteId, ...filterBinds)
      .all<SegRow>();
    segRows = res.results;
  } catch (err) {
    if (!isMissingRevenueTableErr(err)) throw err;
    const res = await db.prepare(buildSegSql(false))
      .bind(...baseSegBinds, period.startTs, siteId, ...filterBinds)
      .all<SegRow>();
    segRows = res.results;
  }

  const segMap = new Map(segRows.map((r) => [r.seg, r]));
  const periodTotalVisitors = segRows.reduce((s, r) => s + (r.visitors || 0), 0);
  const segments = (['new', 'returning', 'power'] as SegKey[]).map((key) => {
    const a = segMap.get(key) ?? { seg: key, visitors: 0, sessions: 0, pv: 0, dur_ms: 0, converters: 0, conversions: 0, revenue: 0 };
    return {
      segment: key,
      visitors: a.visitors,
      share: periodTotalVisitors > 0 ? Math.round((a.visitors / periodTotalVisitors) * 1000) / 1000 : 0,
      sessions: a.sessions,
      pv_per_session: a.sessions > 0 ? Math.round((a.pv / a.sessions) * 100) / 100 : 0,
      avg_duration_ms: a.sessions > 0 ? Math.round(a.dur_ms / a.sessions) : 0,
      conversions: a.conversions,
      conversion_rate: a.visitors > 0 ? Math.round((a.converters / a.visitors) * 1000) / 1000 : 0,
      revenue_usd: Math.round(a.revenue * 100) / 100,
    };
  });

  return {
    granularity,
    channel: channelFilter,
    entry_page: entryFilter,
    offsets: offsets.map((o) => `${prefix}${o}`),
    cohorts,
    averages,
    segments,
    available_channels: chRows.results.map((r) => r.k),
    available_entry_pages: epRows.results.map((r) => r.k),
  };
}

// ---------------------------------------------------------------------------
// 4. Lightweight Scroll Depth & Element Click Map
// ---------------------------------------------------------------------------

export async function scrollAndClicks(
  db: D1Database, siteId: string, period: Period,
  opts: { path?: string | null; limit?: number } = {},
  filters: Filter[] = [],
) {
  const focusPath = (opts.path || '').trim() || null;
  const limit = Math.min(Math.max(opts.limit ?? 25, 5), 100);
  const empty = {
    path: focusPath,
    summary: { samples: 0, median_scroll: 0, avg_dwell_ms: 0, reach_25: 0, reach_50: 0, reach_75: 0, reach_90: 0, total_clicks: 0, rage: 0, dead: 0, quick_backs: 0, errors: 0 },
    pages: [] as Array<{
      path: string; samples: number; median_scroll: number; avg_dwell_ms: number;
      reach_25: number; reach_50: number; reach_75: number; reach_90: number;
      clicks: number; rage: number; dead: number; errors: number;
    }>,
    elements: [] as Array<{
      path: string; target: string; clicks: number; unique_visitors: number;
      dead_clicks: number; rage_clicks: number; dead_ratio: number;
    }>,
  };

  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length === 0) return empty;
  const fctx = { siteId, startTs: period.startTs, endTs: period.endTs };
  const ef = evFilter(filters, focusPath ? 'page' : undefined, fctx);
  const pathCond = focusPath ? ' AND path = ?' : '';
  const extraBinds = focusPath ? [...ef.binds, focusPath] : ef.binds;
  const extra = `verdict NOT IN ('bot','crawler') AND event IN ('pageview','page_pulse','page_leave')${ef.sql ? ` AND ${ef.sql}` : ''}${pathCond}`;
  const u = unionOver(tables, 'ts, visitor_id, session_id, event, path, duration_ms, scroll_depth, rage_count, dead_count, err_count, quick_back_count, props', siteId, period.startTs, period.endTs, extra, extraBinds);

  const rows = await db.prepare(`SELECT * FROM (${u.sql}) ORDER BY ts DESC LIMIT 20000`).bind(...u.binds).all<{
    visitor_id: string; session_id: string; event: string; path: string;
    duration_ms: number | null; scroll_depth: number | null;
    rage_count: number | null; dead_count: number | null; err_count: number | null;
    quick_back_count: number | null; props: string | null;
  }>();

  // Group max scroll + dwell per (session_id, path) so each visit contributes once to reach funnel
  type VisitPage = { path: string; maxScroll: number; hasScroll: boolean; dwell: number };
  const visitPages = new Map<string, VisitPage>();
  const pageStats = new Map<string, { clicks: number; rage: number; dead: number; qb: number; errors: number }>();
  const elMap = new Map<string, { path: string; target: string; clicks: number; visitors: Set<string>; dead: number; rage: number }>();

  let totalClicks = 0, totalRage = 0, totalDead = 0, totalQb = 0, totalErr = 0;

  for (const r of rows.results) {
    const path = r.path || '/';
    const vk = `${r.session_id}\0${path}`;
    let vp = visitPages.get(vk);
    if (!vp) { vp = { path, maxScroll: 0, hasScroll: false, dwell: 0 }; visitPages.set(vk, vp); }
    if (r.scroll_depth != null) { vp.maxScroll = Math.max(vp.maxScroll, r.scroll_depth); vp.hasScroll = true; }
    if (r.duration_ms && r.duration_ms > 0) vp.dwell += r.duration_ms;

    let ps = pageStats.get(path);
    if (!ps) { ps = { clicks: 0, rage: 0, dead: 0, qb: 0, errors: 0 }; pageStats.set(path, ps); }
    const rg = r.rage_count || 0, dc = r.dead_count || 0, er = r.err_count || 0;
    const qb = (r.quick_back_count || 0) || (r.event === 'page_leave' && r.duration_ms != null && r.duration_ms > 0 && r.duration_ms < 3000 ? 1 : 0);
    ps.rage += rg; ps.dead += dc; ps.qb += qb; ps.errors += er;
    totalRage += rg; totalDead += dc; totalQb += qb; totalErr += er;

    if (r.props) {
      try {
        const p = JSON.parse(r.props) as { ck?: Array<{ s?: string; n?: number; d?: number; r?: number }> };
        if (Array.isArray(p.ck)) {
          for (const c of p.ck) {
            if (!c?.s) continue;
            const n = c.n || 1;
            ps.clicks += n;
            totalClicks += n;
            const ek = `${path}\0${c.s}`;
            let el = elMap.get(ek);
            if (!el) { el = { path, target: c.s, clicks: 0, visitors: new Set(), dead: 0, rage: 0 }; elMap.set(ek, el); }
            el.clicks += n;
            el.visitors.add(r.visitor_id);
            el.dead += c.d || 0;
            el.rage += c.r || 0;
          }
        }
      } catch { /* ignore */ }
    }
  }

  const median = (arr: number[]) => {
    if (!arr.length) return 0;
    arr.sort((a, b) => a - b);
    const mid = Math.floor(arr.length / 2);
    return arr.length % 2 ? arr[mid] : Math.round((arr[mid - 1] + arr[mid]) / 2);
  };

  // Group visitPages by path
  const byPath = new Map<string, VisitPage[]>();
  const allScrolls: number[] = [];
  let allDwellSum = 0;
  let allSamples = 0;
  let allR25 = 0, allR50 = 0, allR75 = 0, allR90 = 0;

  for (const vp of visitPages.values()) {
    let list = byPath.get(vp.path);
    if (!list) { list = []; byPath.set(vp.path, list); }
    list.push(vp);
    allSamples++;
    allDwellSum += vp.dwell;
    const sc = vp.maxScroll;
    if (vp.hasScroll) allScrolls.push(sc);
    if (sc >= 25) allR25++;
    if (sc >= 50) allR50++;
    if (sc >= 75) allR75++;
    if (sc >= 90) allR90++;
  }

  const rate = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 1000 : 0);

  const pages = [...byPath.entries()].map(([path, list]) => {
    const n = list.length;
    const scrolls = list.filter((x) => x.hasScroll).map((x) => x.maxScroll);
    const dwellSum = list.reduce((a, x) => a + x.dwell, 0);
    const r25 = list.filter((x) => x.maxScroll >= 25).length;
    const r50 = list.filter((x) => x.maxScroll >= 50).length;
    const r75 = list.filter((x) => x.maxScroll >= 75).length;
    const r90 = list.filter((x) => x.maxScroll >= 90).length;
    const ps = pageStats.get(path) || { clicks: 0, rage: 0, dead: 0, qb: 0, errors: 0 };
    return {
      path,
      samples: n,
      median_scroll: median(scrolls),
      avg_dwell_ms: n > 0 ? Math.round(dwellSum / n) : 0,
      reach_25: rate(r25, n),
      reach_50: rate(r50, n),
      reach_75: rate(r75, n),
      reach_90: rate(r90, n),
      clicks: ps.clicks,
      rage: ps.rage,
      dead: ps.dead,
      errors: ps.errors,
    };
  }).sort((a, b) => b.samples - a.samples).slice(0, limit);

  const elements = [...elMap.values()]
    .map((e) => ({
      path: e.path,
      target: e.target,
      clicks: e.clicks,
      unique_visitors: e.visitors.size,
      dead_clicks: e.dead,
      rage_clicks: e.rage,
      dead_ratio: e.clicks > 0 ? Math.round((e.dead / e.clicks) * 1000) / 1000 : 0,
    }))
    .sort((a, b) => b.clicks - a.clicks)
    .slice(0, limit);

  return {
    path: focusPath,
    summary: {
      samples: allSamples,
      median_scroll: median(allScrolls),
      avg_dwell_ms: allSamples > 0 ? Math.round(allDwellSum / allSamples) : 0,
      reach_25: rate(allR25, allSamples),
      reach_50: rate(allR50, allSamples),
      reach_75: rate(allR75, allSamples),
      reach_90: rate(allR90, allSamples),
      total_clicks: totalClicks,
      rage: totalRage,
      dead: totalDead,
      quick_backs: totalQb,
      errors: totalErr,
    },
    pages,
    elements,
  };
}

// ---------------------------------------------------------------------------
// 5. Real Visitor Sessions Feed + Intent Score + Behavior Diary Timeline
// ---------------------------------------------------------------------------

export type IntentTier = 'cold' | 'warm' | 'hot' | 'converted';

const GOAL_EVENT_RE = /(purchase|checkout_complete|payment|paid|revenue|subscribe|signup|sign_up|register|submit|unlock|download|create_done|order|convert|complete|book|buy|share|save|post)/i;
const VIEW_ONLY_EVENT_RE = /^(view|show|open|load|init|ready|ping|heartbeat|scroll|hover|focus|back|close|dismiss|toggle|peek|enter|leave|impression)/i;
const SYSTEM_EVENTS = new Set([
  'pageview', 'page_leave', 'page_pulse', 'outbound_click', 'identify',
  'form_start', 'form_submit', '404', '$experiment', 'exposure', 'experiment_exposure',
]);

async function loadConversionGoals(db: D1Database, siteId: string): Promise<Set<string>> {
  const goals = new Set<string>();
  try {
    const rows = await db.prepare('SELECT steps FROM funnels WHERE site_id = ?').bind(siteId).all<{ steps: string }>();
    for (const r of rows.results) {
      try {
        const steps = JSON.parse(r.steps) as Array<{ type?: string; value?: string }>;
        if (Array.isArray(steps) && steps.length) {
          const last = steps[steps.length - 1];
          if (last?.type === 'event' && last.value) goals.add(last.value);
        }
      } catch { /* ignore */ }
    }
  } catch { /* funnels table optional */ }
  return goals;
}

function isConversionEvent(event: string, goals: Set<string>, revenueUsd?: number | null): boolean {
  if ((revenueUsd || 0) > 0 || event === 'revenue') return true;
  if (SYSTEM_EVENTS.has(event)) return false;
  if (goals.has(event)) return true;
  const norm = event.replace(/^[a-z]{1,4}_/i, '');
  if (VIEW_ONLY_EVENT_RE.test(norm)) return false;
  return GOAL_EVENT_RE.test(event);
}

export function computeIntentScore(input: {
  duration_ms: number;
  pageviews: number;
  max_scroll: number;
  clicks: number;
  form_starts: number;
  product_events?: number;
  had_pointer: boolean;
  is_returning: boolean;
  conversions: number;
  revenue_usd: number;
}): { score: number; tier: IntentTier } {
  if (input.conversions > 0 || input.revenue_usd > 0) {
    return { score: 100, tier: 'converted' };
  }
  let score = 0;
  // Dwell (0–30)
  if (input.duration_ms >= 180_000) score += 30;
  else if (input.duration_ms >= 60_000) score += 22;
  else if (input.duration_ms >= 30_000) score += 15;
  else if (input.duration_ms >= 15_000) score += 8;
  else if (input.duration_ms > 0) score += 3;
  // Page depth (0–25)
  if (input.pageviews >= 4) score += 25;
  else if (input.pageviews === 3) score += 18;
  else if (input.pageviews === 2) score += 12;
  else if (input.pageviews === 1) score += 4;
  // Scroll depth (0–15)
  if (input.max_scroll >= 75) score += 15;
  else if (input.max_scroll >= 50) score += 10;
  else if (input.max_scroll >= 25) score += 5;
  // Key interactions + in-app product engagement (0–20)
  let inter = 0;
  if (input.form_starts > 0) inter += 15;
  if (input.clicks >= 3) inter += 10;
  else if (input.clicks >= 1) inter += 5;
  if ((input.product_events || 0) >= 3) inter += 14;
  else if ((input.product_events || 0) >= 1) inter += 7;
  if (input.had_pointer) inter += 5;
  score += Math.min(20, inter);
  // Returning bonus (0–10)
  if (input.is_returning) score += 10;

  score = Math.min(99, Math.max(0, score));
  const tier: IntentTier = score >= 55 ? 'hot' : score >= 25 ? 'warm' : 'cold';
  return { score, tier };
}

export async function sessionsFeed(
  db: D1Database, siteId: string, period: Period,
  opts: { preset?: string | null; intent?: string | null; path?: string | null; limit?: number } = {},
  filters: Filter[] = [],
) {
  const preset = (opts.preset || 'all').toLowerCase();
  const intentFilter = (opts.intent || '').toLowerCase() || null;
  const pathFilter = (opts.path || '').trim() || null;
  const limit = Math.min(Math.max(opts.limit ?? 40, 1), 100);
  const fctx = { siteId, startTs: period.startTs, endTs: period.endTs };
  const sf = seFilter(filters, undefined, fctx);

  const sessRows = await db.prepare(`
    SELECT s.session_id, s.visitor_id, s.entry_page, s.exit_page, s.pageviews,
           s.events_count, s.duration_ms, s.had_interaction, s.had_pointer, s.is_bounce,
           s.source, s.channel, s.campaign, s.country, s.device_type, s.verdict,
           s.started_at, s.last_active_at,
           vp.first_seen AS vp_first_seen, vp.sessions_count AS vp_sessions
    FROM sessions s
    LEFT JOIN visitor_profiles vp ON vp.site_id = s.site_id AND vp.visitor_id = s.visitor_id
    WHERE s.site_id = ? AND s.verdict NOT IN ('bot','crawler')
      AND s.started_at >= ? AND s.started_at < ?
      ${sf.sql ? ` AND ${sf.sql.replace(/\b(entry_page|country|device_type|source|channel|campaign|medium)\b/g, 's.$1')}` : ''}
    ORDER BY s.started_at DESC
    LIMIT 250
  `).bind(siteId, period.startTs, period.endTs, ...sf.binds).all<{
    session_id: string; visitor_id: string; entry_page: string | null; exit_page: string | null;
    pageviews: number; events_count: number; duration_ms: number; had_interaction: number;
    had_pointer: number | null; is_bounce: number | null; source: string | null; channel: string | null;
    campaign: string | null; country: string | null; device_type: string | null; verdict: string;
    started_at: number; last_active_at: number; vp_first_seen: number | null; vp_sessions: number | null;
  }>();

  if (sessRows.results.length === 0) {
    return { summary: { total: 0, hot_unconverted: 0, friction_sessions: 0, converted: 0 }, sessions: [] };
  }

  // Enrich sessions with scroll, clicks, custom events, friction & errors from events_YYYYMM
  const goals = await loadConversionGoals(db, siteId);
  const sids = sessRows.results.map((r) => r.session_id);
  const enrichMap = new Map<string, {
    max_scroll: number; clicks: number; form_starts: number; conversions: number;
    custom_events: Set<string>; paths: Set<string>; revenue_usd: number;
    rage: number; dead: number; qb: number; errors: number;
    browser: string | null; os: string | null; city: string | null;
  }>();

  const tables = await eventTables(db, period.startTs, period.endTs);
  if (tables.length > 0) {
    // Process in chunks of 60 session_ids to respect D1's 100 bind parameter cap
    for (let i = 0; i < sids.length; i += 60) {
      const chunk = sids.slice(i, i + 60);
      const ph = chunk.map(() => '?').join(',');
      const u = unionOver(
        tables,
        'session_id, event, path, scroll_depth, duration_ms, rage_count, dead_count, err_count, quick_back_count, revenue_usd, props, browser, os, city',
        siteId, period.startTs, period.endTs,
        `session_id IN (${ph})`, chunk,
      );
      const evRows = await db.prepare(`SELECT * FROM (${u.sql})`).bind(...u.binds).all<{
        session_id: string; event: string; path: string; scroll_depth: number | null;
        duration_ms: number | null; rage_count: number | null; dead_count: number | null;
        err_count: number | null; quick_back_count: number | null; revenue_usd: number | null;
        props: string | null; browser: string | null; os: string | null; city: string | null;
      }>();
      for (const e of evRows.results) {
        let a = enrichMap.get(e.session_id);
        if (!a) {
          a = {
            max_scroll: 0, clicks: 0, form_starts: 0, conversions: 0,
            custom_events: new Set(), paths: new Set(), revenue_usd: 0,
            rage: 0, dead: 0, qb: 0, errors: 0, browser: null, os: null, city: null,
          };
          enrichMap.set(e.session_id, a);
        }
        if (e.path) a.paths.add(e.path);
        if (e.scroll_depth != null) a.max_scroll = Math.max(a.max_scroll, e.scroll_depth);
        if (e.event === 'form_start') a.form_starts++;
        if (e.browser && !a.browser) a.browser = e.browser;
        if (e.os && !a.os) a.os = e.os;
        if (e.city && !a.city) a.city = e.city;
        a.rage += e.rage_count || 0;
        a.dead += e.dead_count || 0;
        a.errors += e.err_count || 0;
        a.qb += (e.quick_back_count || 0) || (e.event === 'page_leave' && e.duration_ms != null && e.duration_ms > 0 && e.duration_ms < 3000 ? 1 : 0);
        if (e.revenue_usd && e.revenue_usd > 0) a.revenue_usd += e.revenue_usd;
        if (!SYSTEM_EVENTS.has(e.event)) {
          a.custom_events.add(e.event);
          if (isConversionEvent(e.event, goals, e.revenue_usd)) a.conversions++;
        }
        if (e.props) {
          try {
            const p = JSON.parse(e.props) as { ck?: Array<{ n?: number }> };
            if (Array.isArray(p.ck)) for (const c of p.ck) a.clicks += c.n || 1;
          } catch { /* ignore */ }
        }
      }
    }
  }

  // Also pull webhook revenue attributed to these sessions
  try {
    for (let i = 0; i < sids.length; i += 60) {
      const chunk = sids.slice(i, i + 60);
      const revRows = await db.prepare(`
        SELECT session_id, COALESCE(SUM(amount_usd), 0) AS rev
        FROM revenue_events WHERE site_id = ? AND session_id IN (${chunk.map(() => '?').join(',')})
        GROUP BY session_id
      `).bind(siteId, ...chunk).all<{ session_id: string; rev: number }>();
      for (const r of revRows.results) {
        const a = enrichMap.get(r.session_id);
        if (a) a.revenue_usd = Math.max(a.revenue_usd, r.rev || 0);
      }
    }
  } catch { /* revenue_events optional */ }

  let hotUnconverted = 0, frictionCount = 0, convertedCount = 0;

  const built = sessRows.results.map((s) => {
    const e = enrichMap.get(s.session_id);
    const isReturning = (s.vp_first_seen != null && s.vp_first_seen < s.started_at - 60_000) || (s.vp_sessions != null && s.vp_sessions > 1);
    const maxScroll = e?.max_scroll ?? 0;
    const clicks = e?.clicks ?? 0;
    const formStarts = e?.form_starts ?? 0;
    const conversions = e?.conversions ?? 0;
    const revenueUsd = Math.round((e?.revenue_usd ?? 0) * 100) / 100;
    const rage = e?.rage ?? 0;
    const dead = e?.dead ?? 0;
    const qb = e?.qb ?? 0;
    const errors = e?.errors ?? 0;
    const frictionTotal = rage + dead + qb + errors;

    const intent = computeIntentScore({
      duration_ms: s.duration_ms || 0,
      pageviews: s.pageviews || 0,
      max_scroll: maxScroll,
      clicks,
      form_starts: formStarts,
      product_events: e ? e.custom_events.size : 0,
      had_pointer: (s.had_pointer ?? s.had_interaction) === 1,
      is_returning: isReturning,
      conversions,
      revenue_usd: revenueUsd,
    });

    if (intent.tier === 'converted') convertedCount++;
    else if (intent.tier === 'hot' || (intent.tier === 'warm' && intent.score >= 40)) hotUnconverted++;
    if (frictionTotal > 0) frictionCount++;

    return {
      session_id: s.session_id,
      visitor_id: s.visitor_id,
      started_at: s.started_at,
      last_active_at: s.last_active_at,
      country: s.country,
      city: e?.city ?? null,
      device_type: s.device_type,
      browser: e?.browser ?? null,
      os: e?.os ?? null,
      source: s.source ? canonicalSource(s.source) : null,
      channel: s.channel || 'direct',
      entry_page: s.entry_page || '/',
      exit_page: s.exit_page || s.entry_page || '/',
      paths: e ? [...e.paths] : [s.entry_page || '/'],
      is_returning: isReturning,
      pageviews: s.pageviews || 0,
      duration_ms: s.duration_ms || 0,
      max_scroll: maxScroll,
      clicks,
      events_count: s.events_count || 0,
      custom_events: e ? [...e.custom_events].slice(0, 5) : [],
      conversions,
      revenue_usd: revenueUsd,
      rage, dead, quick_backs: qb, errors,
      friction_total: frictionTotal,
      intent_score: intent.score,
      intent_tier: intent.tier,
    };
  });

  const filtered = built.filter((s) => {
    if (pathFilter && !s.paths.some((p) => p === pathFilter || p.startsWith(pathFilter))) return false;
    if (preset === 'hot_unconverted') return s.intent_tier !== 'converted' && s.intent_score >= 40;
    if (preset === 'friction') return s.friction_total > 0;
    if (preset === 'converted') return s.intent_tier === 'converted';
    if (intentFilter && s.intent_tier !== intentFilter) return false;
    return true;
  });

  if (preset === 'hot_unconverted') filtered.sort((a, b) => b.intent_score - a.intent_score || b.started_at - a.started_at);
  else if (preset === 'friction') filtered.sort((a, b) => b.friction_total - a.friction_total || b.started_at - a.started_at);

  return {
    summary: {
      total: built.length,
      hot_unconverted: hotUnconverted,
      friction_sessions: frictionCount,
      converted: convertedCount,
    },
    sessions: filtered.slice(0, limit),
  };
}

export async function sessionTimeline(
  db: D1Database, siteId: string, sessionId: string, period: Period,
) {
  const sess = await db.prepare(`
    SELECT s.*, vp.first_seen AS vp_first_seen, vp.sessions_count AS vp_sessions
    FROM sessions s
    LEFT JOIN visitor_profiles vp ON vp.site_id = s.site_id AND vp.visitor_id = s.visitor_id
    WHERE s.site_id = ? AND s.session_id = ?
    LIMIT 1
  `).bind(siteId, sessionId).first<Record<string, unknown>>();
  if (!sess) throw new ApiError(404, 'session not found');

  const startTs = Math.min(period.startTs, Number(sess.started_at) - 3_600_000);
  const endTs = Math.max(period.endTs, Number(sess.last_active_at || sess.started_at) + 3_600_000);
  const tables = await eventTables(db, startTs, endTs);

  type EvRow = {
    ts: number; event: string; path: string; referrer: string | null;
    duration_ms: number | null; scroll_depth: number | null;
    rage_count: number | null; dead_count: number | null; err_count: number | null;
    quick_back_count: number | null; revenue_usd: number | null; currency: string | null;
    props: string | null; browser: string | null; os: string | null; city: string | null;
  };
  let events: EvRow[] = [];
  if (tables.length) {
    const u = unionOver(
      tables,
      'ts, event, path, referrer, duration_ms, scroll_depth, rage_count, dead_count, err_count, quick_back_count, revenue_usd, currency, props, browser, os, city',
      siteId, startTs, endTs, 'session_id = ?', [sessionId],
    );
    const res = await db.prepare(`SELECT * FROM (${u.sql}) ORDER BY ts ASC LIMIT 300`).bind(...u.binds).all<EvRow>();
    events = res.results;
  }

  // Fold into chronological Behavior Diary entries
  type DiaryStep = {
    kind: 'page' | 'event' | 'form' | 'outbound' | 'revenue';
    ts: number;
    path: string;
    label: string;
    dwell_ms: number;
    max_scroll: number | null;
    clicks: Array<{ target: string; count: number; dead: number; rage: number }>;
    errors: string[];
    rage: number;
    dead: number;
    quick_back: number;
    detail?: string;
    revenue_usd?: number;
  };

  const goals = await loadConversionGoals(db, siteId);
  const diary: DiaryStep[] = [];
  let curPage: DiaryStep | null = null;
  let totalClicks = 0, maxScroll = 0, formStarts = 0, conversions = 0, revenueUsd = 0;
  const prodEvents = new Set<string>();

  for (const ev of events) {
    if (ev.event === 'pageview') {
      curPage = {
        kind: 'page', ts: ev.ts, path: ev.path || '/', label: ev.path || '/',
        dwell_ms: 0, max_scroll: null, clicks: [], errors: [], rage: 0, dead: 0, quick_back: 0,
      };
      diary.push(curPage);
      continue;
    }
    if (ev.event === 'page_pulse' || ev.event === 'page_leave') {
      if (!curPage || curPage.path !== (ev.path || '/')) {
        curPage = {
          kind: 'page', ts: ev.ts, path: ev.path || '/', label: ev.path || '/',
          dwell_ms: 0, max_scroll: null, clicks: [], errors: [], rage: 0, dead: 0, quick_back: 0,
        };
        diary.push(curPage);
      }
      if (ev.duration_ms && ev.duration_ms > 0) curPage.dwell_ms += ev.duration_ms;
      if (ev.scroll_depth != null) {
        curPage.max_scroll = Math.max(curPage.max_scroll ?? 0, ev.scroll_depth);
        maxScroll = Math.max(maxScroll, ev.scroll_depth);
      }
      curPage.rage += ev.rage_count || 0;
      curPage.dead += ev.dead_count || 0;
      curPage.quick_back += (ev.quick_back_count || 0) || (ev.event === 'page_leave' && ev.duration_ms != null && ev.duration_ms > 0 && ev.duration_ms < 3000 ? 1 : 0);
      if (ev.props) {
        try {
          const p = JSON.parse(ev.props) as { ck?: Array<{ s?: string; n?: number; d?: number; r?: number }>; err?: Array<{ m?: string; n?: number }> };
          if (Array.isArray(p.ck)) {
            for (const c of p.ck) {
              if (!c?.s) continue;
              totalClicks += c.n || 1;
              const ex = curPage.clicks.find((x) => x.target === c.s);
              if (ex) { ex.count += c.n || 1; ex.dead += c.d || 0; ex.rage += c.r || 0; }
              else curPage.clicks.push({ target: c.s, count: c.n || 1, dead: c.d || 0, rage: c.r || 0 });
            }
          }
          if (Array.isArray(p.err)) {
            for (const er of p.err) if (er?.m && !curPage.errors.includes(er.m)) curPage.errors.push(er.m);
          }
        } catch { /* ignore */ }
      }
      continue;
    }

    let detail = '';
    if (ev.props) {
      try {
        const p = JSON.parse(ev.props) as Record<string, unknown>;
        if (ev.event === 'outbound_click' && p.href) detail = String(p.href);
        else if ((ev.event === 'form_start' || ev.event === 'form_submit') && p.form) detail = String(p.form);
        else {
          detail = Object.entries(p)
            .filter(([k]) => !['ck', 'err', 'mm'].includes(k))
            .slice(0, 4)
            .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
            .join(' · ');
        }
      } catch { /* ignore */ }
    }

    if (ev.event === 'form_start') formStarts++;
    const isRev = ev.event === 'revenue' || (ev.revenue_usd != null && ev.revenue_usd > 0);
    if (isRev && ev.revenue_usd) revenueUsd += ev.revenue_usd;
    if (!SYSTEM_EVENTS.has(ev.event)) {
      prodEvents.add(ev.event);
      if (isConversionEvent(ev.event, goals, ev.revenue_usd)) conversions++;
    }

    diary.push({
      kind: isRev ? 'revenue' : ev.event === 'outbound_click' ? 'outbound' : (ev.event === 'form_start' || ev.event === 'form_submit') ? 'form' : 'event',
      ts: ev.ts,
      path: ev.path || '/',
      label: ev.event,
      dwell_ms: 0,
      max_scroll: null,
      clicks: [],
      errors: [],
      rage: 0,
      dead: 0,
      quick_back: 0,
      detail: detail || undefined,
      revenue_usd: ev.revenue_usd ?? undefined,
    });
  }

  // Merge any server-side webhook revenue events tied to this session
  try {
    const revRows = await db.prepare(
      'SELECT order_id, amount_usd, currency, product, provider, ts FROM revenue_events WHERE site_id = ? AND session_id = ? ORDER BY ts ASC',
    ).bind(siteId, sessionId).all<{ order_id: string; amount_usd: number; currency: string; product: string | null; provider: string; ts: number }>();
    for (const r of revRows.results) {
      if (r.provider !== 'sdk') {
        revenueUsd += r.amount_usd;
        conversions++;
        diary.push({
          kind: 'revenue', ts: r.ts, path: String(sess.exit_page || '/'),
          label: `revenue (${r.provider})`, dwell_ms: 0, max_scroll: null, clicks: [], errors: [],
          rage: 0, dead: 0, quick_back: 0,
          detail: [r.product, `order=${r.order_id}`].filter(Boolean).join(' · '),
          revenue_usd: r.amount_usd,
        });
      }
    }
    diary.sort((a, b) => a.ts - b.ts);
  } catch { /* optional */ }

  const isReturning = (sess.vp_first_seen != null && Number(sess.vp_first_seen) < Number(sess.started_at) - 60_000)
    || (sess.vp_sessions != null && Number(sess.vp_sessions) > 1);
  const intent = computeIntentScore({
    duration_ms: Number(sess.duration_ms || 0),
    pageviews: Number(sess.pageviews || 0),
    max_scroll: maxScroll,
    clicks: totalClicks,
    form_starts: formStarts,
    product_events: prodEvents.size,
    had_pointer: (sess.had_pointer ?? sess.had_interaction) === 1,
    is_returning: isReturning,
    conversions,
    revenue_usd: revenueUsd,
  });

  const firstEv = events[0];
  return {
    session: {
      session_id: String(sess.session_id),
      visitor_id: String(sess.visitor_id),
      started_at: Number(sess.started_at),
      last_active_at: Number(sess.last_active_at || sess.started_at),
      source: sess.source ? canonicalSource(String(sess.source)) : null,
      channel: String(sess.channel || 'direct'),
      country: (sess.country as string | null) ?? null,
      city: firstEv?.city ?? null,
      device_type: (sess.device_type as string | null) ?? null,
      browser: firstEv?.browser ?? null,
      os: firstEv?.os ?? null,
      pageviews: Number(sess.pageviews || 0),
      duration_ms: Number(sess.duration_ms || 0),
      max_scroll: maxScroll,
      is_returning: isReturning,
      intent_score: intent.score,
      intent_tier: intent.tier,
      revenue_usd: Math.round(revenueUsd * 100) / 100,
    },
    diary,
  };
}

// ---------------------------------------------------------------------------
// 6. Revenue Attribution & RPV Analytics
// ---------------------------------------------------------------------------

export async function revenueAnalytics(
  db: D1Database, siteId: string, period: Period,
) {
  let hasSecret = false;
  try {
    const s = await db.prepare('SELECT webhook_secret IS NOT NULL AS h FROM sites WHERE site_id = ?').bind(siteId).first<{ h: number }>();
    hasSecret = !!s?.h;
  } catch { /* pre-0023 */ }

  const uvRow = await db.prepare(`
    SELECT COUNT(DISTINCT visitor_id) AS uv
    FROM sessions WHERE site_id = ? AND verdict NOT IN ('bot','crawler')
      AND started_at >= ? AND started_at < ?
  `).bind(siteId, period.startTs, period.endTs).first<{ uv: number }>();
  const cleanVisitors = uvRow?.uv ?? 0;

  let rows: Array<{
    order_id: string; visitor_id: string | null; session_id: string | null;
    amount: number; currency: string; amount_usd: number; product: string | null;
    source: string | null; channel: string | null; campaign: string | null;
    landing_page: string | null; provider: string; ts: number;
  }> = [];
  try {
    const res = await db.prepare(`
      SELECT order_id, visitor_id, session_id, amount, currency, amount_usd, product,
             source, channel, campaign, landing_page, provider, ts
      FROM revenue_events
      WHERE site_id = ? AND ts >= ? AND ts < ?
      ORDER BY ts DESC
      LIMIT 5000
    `).bind(siteId, period.startTs, period.endTs).all<typeof rows[number]>();
    rows = res.results;
  } catch { /* pre-0023 */ }

  let totalRev = 0;
  const payingSet = new Set<string>();
  const agg = (keyFn: (r: typeof rows[number]) => string) => {
    const m = new Map<string, { key: string; revenue: number; orders: number; visitors: Set<string> }>();
    for (const r of rows) {
      const k = keyFn(r);
      let a = m.get(k);
      if (!a) { a = { key: k, revenue: 0, orders: 0, visitors: new Set() }; m.set(k, a); }
      a.revenue += r.amount_usd || 0;
      a.orders++;
      a.visitors.add(r.visitor_id || r.order_id);
    }
    return [...m.values()]
      .map((a) => ({ key: a.key, revenue: Math.round(a.revenue * 100) / 100, orders: a.orders, paying_visitors: a.visitors.size }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 15);
  };

  for (const r of rows) {
    totalRev += r.amount_usd || 0;
    payingSet.add(r.visitor_id || r.order_id);
  }
  totalRev = Math.round(totalRev * 100) / 100;
  const payingVisitors = payingSet.size;
  const orders = rows.length;

  return {
    has_webhook_secret: hasSecret,
    summary: {
      revenue: totalRev,
      orders,
      paying_visitors: payingVisitors,
      clean_visitors: cleanVisitors,
      rpv: roundRate(totalRev, cleanVisitors, 2),
      conversion_rate: roundRate(payingVisitors, cleanVisitors, 4),
      aov: orders > 0 ? Math.round((totalRev / orders) * 100) / 100 : 0,
    },
    by_source: agg((r) => (r.source ? (canonicalSource(r.source) ?? r.source) : '(direct)')),
    by_channel: agg((r) => r.channel || 'direct'),
    by_page: agg((r) => r.landing_page || '/'),
    by_campaign: agg((r) => r.campaign || '(none)').filter((r) => r.key !== '(none)'),
    by_product: agg((r) => r.product || '(unspecified)'),
    recent_orders: rows.slice(0, 30),
  };
}

// ---------------------------------------------------------------------------
// 7. Timeline Annotations CRUD
// ---------------------------------------------------------------------------

const VALID_ANN_CATS = new Set(['release', 'marketing', 'incident', 'note']);

export interface AnnotationRow {
  id: number;
  site_id: string;
  event_date: string;
  title: string;
  category: 'release' | 'marketing' | 'incident' | 'note';
  url: string | null;
  created_at: number;
}

export async function listAnnotations(
  db: D1Database, siteId: string, startDate?: string | null, endDate?: string | null,
): Promise<{ annotations: AnnotationRow[] }> {
  try {
    if (startDate && endDate) {
      const rows = await db.prepare(`
        SELECT id, site_id, event_date, title, category, url, created_at
        FROM annotations
        WHERE site_id = ? AND event_date BETWEEN ? AND ?
        ORDER BY event_date DESC, created_at DESC LIMIT 200
      `).bind(siteId, startDate, endDate).all<AnnotationRow>();
      return { annotations: rows.results };
    }
    const rows = await db.prepare(`
      SELECT id, site_id, event_date, title, category, url, created_at
      FROM annotations
      WHERE site_id = ?
      ORDER BY event_date DESC, created_at DESC LIMIT 200
    `).bind(siteId).all<AnnotationRow>();
    return { annotations: rows.results };
  } catch {
    return { annotations: [] };
  }
}

export async function createAnnotation(
  db: D1Database, siteId: string,
  body: { event_date?: string; title?: string; category?: string; url?: string | null },
  nowMs: number = Date.now(),
): Promise<AnnotationRow> {
  const eventDate = String(body.event_date ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) throw new ApiError(400, 'event_date must be YYYY-MM-DD');
  const title = String(body.title ?? '').trim().slice(0, 140);
  if (!title) throw new ApiError(400, 'title is required');
  const cat = VALID_ANN_CATS.has(String(body.category ?? 'release'))
    ? (String(body.category ?? 'release') as AnnotationRow['category'])
    : 'release';
  const rawUrl = body.url ? String(body.url).trim().slice(0, 500) : null;
  const url = rawUrl && /^https?:\/\//i.test(rawUrl) ? rawUrl : null;

  const res = await db.prepare(`
    INSERT INTO annotations (site_id, event_date, title, category, url, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(siteId, eventDate, title, cat, url, nowMs).run();

  const id = Number(res.meta?.last_row_id ?? 0);
  return { id, site_id: siteId, event_date: eventDate, title, category: cat, url, created_at: nowMs };
}

export async function updateAnnotation(
  db: D1Database, siteId: string, id: number,
  body: { event_date?: string; title?: string; category?: string; url?: string | null },
): Promise<AnnotationRow> {
  if (!Number.isFinite(id) || id <= 0) throw new ApiError(400, 'invalid annotation id');
  const existing = await db.prepare(
    'SELECT id, site_id, event_date, title, category, url, created_at FROM annotations WHERE site_id = ? AND id = ?',
  ).bind(siteId, id).first<AnnotationRow>();
  if (!existing) throw new ApiError(404, 'annotation not found');

  const eventDate = body.event_date !== undefined ? String(body.event_date).trim() : existing.event_date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) throw new ApiError(400, 'event_date must be YYYY-MM-DD');
  const title = body.title !== undefined ? String(body.title).trim().slice(0, 140) : existing.title;
  if (!title) throw new ApiError(400, 'title is required');
  const category = body.category !== undefined && VALID_ANN_CATS.has(String(body.category))
    ? (String(body.category) as AnnotationRow['category'])
    : existing.category;
  const url = body.url !== undefined
    ? (body.url && /^https?:\/\//i.test(String(body.url).trim()) ? String(body.url).trim().slice(0, 500) : null)
    : existing.url;

  await db.prepare(`
    UPDATE annotations SET event_date = ?, title = ?, category = ?, url = ?
    WHERE site_id = ? AND id = ?
  `).bind(eventDate, title, category, url, siteId, id).run();

  return { ...existing, event_date: eventDate, title, category, url };
}

export async function deleteAnnotation(db: D1Database, siteId: string, id: number): Promise<{ ok: boolean }> {
  if (!Number.isFinite(id) || id <= 0) throw new ApiError(400, 'invalid annotation id');
  await db.prepare('DELETE FROM annotations WHERE site_id = ? AND id = ?').bind(siteId, id).run();
  return { ok: true };
}
