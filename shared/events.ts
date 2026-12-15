/**
 * Event wire format + persisted row shape + monthly-partition helpers.
 *
 * - IncomingEvent: what f.js POSTs to /in (PROJECT_PLAN.md §5)
 * - EventRow:      fully enriched+scored row, the Queue message payload,
 *                  matching events_YYYYMM columns (§9.2)
 * - eventsTableDDL / eventInsertSQL: the consumer creates next-month tables
 *   on demand from this template. KEEP IN SYNC with shared/schema.sql.
 */

import type { Verdict, ScoreStage, XPayload } from './flags';

// ---------------------------------------------------------------------------
// Wire format (client → /in). Content-Type: text/plain, single or array ≤10.
// ---------------------------------------------------------------------------

export interface IncomingEvent {
  /** site_id */
  s: string;
  /** event name: pageview / page_leave / outbound_click / custom */
  e: string;
  /** full page URL */
  u: string;
  /** referrer */
  r?: string;
  vid: string;
  sid: string;
  uid?: string;
  /** screen width/height */
  sw?: number;
  sh?: number;
  lang?: string;
  /** custom properties (revenue/currency reserved — §4.2) */
  p?: Record<string, unknown>;
  /** duration_ms (page_leave) */
  d?: number;
  /** scroll_depth 0–100 (page_leave) */
  sd?: number;
  /** had_interaction 0/1 — ANY of mousemove/touchstart/scroll/keydown */
  hi?: 0 | 1;
  /** had_pointer 0/1 — pointer or keyboard ONLY (mousemove/touchstart/keydown).
   *  Split out from `hi` because a programmatic scroll is free for a headless
   *  scraper (they scroll to trigger lazy-loading), so `hi` alone cannot tell a
   *  human from a bot: production measured 12–56% of bot-verdicted sessions
   *  carrying hi=1, and one site where the suspect bucket interacted MORE than
   *  the clean bucket. Absent (undefined) from an older loader — see
   *  EventRow.had_pointer for why that must stay distinguishable from 0. */
  hp?: 0 | 1;
  /** authenticity signals, obfuscated (§4.4, shared/flags.ts XF) */
  x?: XPayload;
  /** first-touch attribution snapshot from _pv_ft (§3) */
  ft?: { s?: string; m?: string; c?: string; r?: string };
  /** Core Web Vitals snapshot — sent once per page load, on the first
   *  behavior carrier (page_pulse or page_leave, whichever comes first) */
  wv?: { lcp?: number; cls?: number; inp?: number; fcp?: number; ttfb?: number };
  /** JS error count since the last report (behavior carriers only) */
  er?: number;
  /** rage-click bursts since the last report */
  rg?: number;
  /** dead clicks since the last report */
  dc?: number;
  /** quick-back (<3s rapid bounce/back) count since the last report */
  qb?: number;
  /** HTTP status code of the document (e.g. 404 for Not Found pages) */
  st?: number;
  /** optional app release/version tag (data-release) */
  rel?: string;
  /** client unix ms */
  ts?: number;
}

/** SDK batches at most this many events per request (§5). */
export const MAX_BATCH_EVENTS = 10;
/** Server-side hard cap per request (defensive). */
export const MAX_REQUEST_EVENTS = 25;

// ---------------------------------------------------------------------------
// Persisted row (Queue payload; column order matches EVENT_COLUMNS)
// ---------------------------------------------------------------------------

export interface EventRow {
  /** stable dedup key (server-derived from the event tuple) — a UNIQUE index
   *  + INSERT OR IGNORE makes event writes exactly-once under queue redelivery */
  eid: string;
  site_id: string;
  event: string;
  visitor_id: string;
  session_id: string;
  user_id: string | null;
  url: string;
  hostname: string;
  path: string;
  referrer: string | null;
  ref_domain: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  click_id: string | null;
  click_id_type: string | null;
  extra_params: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  browser: string | null;
  os: string | null;
  device_type: string | null;
  screen_w: number | null;
  screen_h: number | null;
  lang: string | null;
  ip_hash: string | null;
  ip24_hash: string | null;
  asn: number | null;
  asn_type: string | null;
  fp_hash: string | null;
  duration_ms: number | null;
  scroll_depth: number | null;
  had_interaction: number;
  /** Pointer/keyboard interaction only. NULL means UNKNOWN — the loader that
   *  sent this event predates the split — and must never be read as "no
   *  pointer": for the ~1h the cached f.js takes to roll over, every real
   *  visitor would otherwise look like a zero-interaction bot. Only an explicit
   *  0 is evidence. */
  had_pointer: number | null;
  revenue: number | null;
  revenue_usd: number | null;
  currency: string | null;
  props: string | null;
  ft_source: string | null;
  ft_medium: string | null;
  ft_campaign: string | null;
  ft_referrer: string | null;
  bot_score: number;
  verdict: Verdict;
  bot_flags: number;
  score_stage: ScoreStage;
  /** crawler category from the owner-imported bot directory (§6.6) — purely
   *  descriptive, never feeds scoring or the ad-guard decision */
  bot_category: string | null;
  /** Core Web Vitals (first behavior carrier of the initial load; NULL elsewhere) */
  lcp_ms: number | null;
  cls: number | null;
  inp_ms: number | null;
  fcp_ms: number | null;
  ttfb_ms: number | null;
  /** frustration/error deltas (behavior carriers only; NULL elsewhere) */
  err_count: number | null;
  rage_count: number | null;
  dead_count: number | null;
  quick_back_count: number | null;
  /** transport fingerprint (JA4-inspired, own implementation): keyed hash of
   *  TLS version|cipher|extensions-sha1|hello-length|http protocol. Server-
   *  observed, spoof-resistant; clusters sessions across rotating IPs. */
  tls_fp: string | null;
  /** smoothed TCP RTT to the edge in ms (request.cf.clientTcpRtt) */
  tcp_rtt: number | null;
  /** negotiated HTTP protocol (e.g. HTTP/2, HTTP/3, HTTP/1.1) */
  http_protocol: string | null;
  /** HTTP status code when reported (e.g. 404) */
  http_status: number | null;
  /** optional release/version tag */
  release: string | null;
  /** A/B experiment key on exposure events */
  experiment: string | null;
  /** A/B experiment variant key on exposure events */
  variant: string | null;
  /** ingestion channel: 'sdk' (browser) or 's2s' (server-side API) */
  source_channel?: string | null;
  ts: number;
  created_at: number;
}

export const EVENT_COLUMNS = [
  'eid',
  'site_id', 'event', 'visitor_id', 'session_id', 'user_id',
  'url', 'hostname', 'path', 'referrer', 'ref_domain',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'click_id', 'click_id_type', 'extra_params',
  'country', 'region', 'city',
  'browser', 'os', 'device_type',
  'screen_w', 'screen_h', 'lang',
  'ip_hash', 'ip24_hash', 'asn', 'asn_type', 'fp_hash',
  'duration_ms', 'scroll_depth', 'had_interaction', 'had_pointer',
  'revenue', 'revenue_usd', 'currency', 'props',
  'ft_source', 'ft_medium', 'ft_campaign', 'ft_referrer',
  'bot_score', 'verdict', 'bot_flags', 'score_stage', 'bot_category',
  'lcp_ms', 'cls', 'inp_ms', 'fcp_ms', 'ttfb_ms',
  'err_count', 'rage_count', 'dead_count', 'quick_back_count',
  'tls_fp', 'tcp_rtt', 'http_protocol',
  'http_status', 'release', 'experiment', 'variant',
  'source_channel',
  'ts', 'created_at',
] as const satisfies readonly (keyof EventRow)[];

// ---------------------------------------------------------------------------
// Conversions (§4.2): every event that isn't a lifecycle event is a custom
// "goal". Shared so consumer / rollup / query layer agree on the definition.
// ---------------------------------------------------------------------------

// page_pulse = the periodic behavior carrier (incremental dwell/scroll/click
// deltas, so data survives a lost leave beacon); form_start/form_submit are
// auto-collected — abandonment is DERIVED (starts − submits) or captured via
// opt-in $form_abandon; auto outbound/download/site_search & experiment
// exposures / 404 markers are non-goals so they never distort business
// conversion metrics.
export const RESERVED_EVENTS = [
  'pageview', 'page_leave', 'page_pulse', 'outbound_click', 'identify',
  'form_start', 'form_submit', '404', '$experiment', 'exposure', 'experiment_exposure',
  '$outbound', '$download', '$site_search', '$form_abandon',
] as const;
export function isConversion(event: string): boolean {
  return !(RESERVED_EVENTS as readonly string[]).includes(event);
}
/** SQL list literal, e.g. `'pageview','page_leave',…` — for `event NOT IN (…)`. */
export const RESERVED_EVENTS_SQL = RESERVED_EVENTS.map((e) => `'${e}'`).join(',');

// ---------------------------------------------------------------------------
// Monthly partitioning (§9.1): events_YYYYMM, UTC month of the event ts
// ---------------------------------------------------------------------------

export function monthSuffix(tsMs: number): string {
  const d = new Date(tsMs);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function eventsTableName(suffix: string): string {
  if (!/^\d{6}$/.test(suffix)) throw new Error(`bad month suffix: ${suffix}`);
  return `events_${suffix}`;
}

/**
 * DDL for one month partition — same template as shared/schema.sql
 * (which creates the initial month via migrations). IF NOT EXISTS makes it
 * safe to run on every consumer batch for an unseen month.
 */
/**
 * Index DDL for one month partition. Split out from eventsTableDDL so existing
 * partitions can be brought up to date with newly-added indexes without
 * re-issuing the CREATE TABLE (the consumer only ensures months it is actively
 * writing, so back-months would otherwise never gain a new index).
 * All IF NOT EXISTS → safe to re-run.
 */
export function eventsIndexDDL(suffix: string): string[] {
  const t = eventsTableName(suffix);
  return [
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_ev${suffix}_eid ON ${t}(eid)`,
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_site_ts ON ${t}(site_id, ts)`,
    // covers the ubiquitous site_id + event='pageview' + ts-range scans
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_site_ev_ts ON ${t}(site_id, event, ts)`,
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_visitor ON ${t}(site_id, visitor_id)`,
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_session ON ${t}(session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_verdict ON ${t}(site_id, verdict, ts)`,
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_path    ON ${t}(site_id, path)`,
    // crawler-category breakdown (0013)
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_botcat ON ${t}(site_id, bot_category, ts)`,
    // experiment exposures (0022)
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_exp ON ${t}(site_id, experiment, ts)`,
    // partial covering indexes for high-volume queries (0032): eliminate wide-row
    // table scans when pageviews are a small fraction of total events (e.g. games).
    // Include `event` + projected cols so SQLite selects COVERING INDEX on the
    // 70-column events_YYYYMM schema (where ts is col 68 >= 63) without ANALYZE.
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_pv_agg ON ${t}(site_id, event, ts, visitor_id, session_id, verdict) WHERE event = 'pageview'`,
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_pv_flags ON ${t}(site_id, event, ts, bot_flags, verdict) WHERE event = 'pageview' AND bot_flags != 0`,
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_404 ON ${t}(site_id, ts, hostname, path, visitor_id, verdict, referrer, http_status, event) WHERE http_status = 404 OR event = '404'`,
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_vitals ON ${t}(site_id, ts, hostname, path, verdict, lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms, event) WHERE event IN ('page_leave','page_pulse') AND (lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL OR fcp_ms IS NOT NULL OR ttfb_ms IS NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_friction ON ${t}(site_id, ts, path, visitor_id, verdict, rage_count, dead_count, err_count, quick_back_count, event) WHERE event IN ('page_leave','page_pulse') AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0)`,
    // partial covering index for custom conversion/goal queries (retentionCohorts
    // live tail, visitor_daily conversion rollup/backfill): includes all 5
    // referenced cols so SQLite chooses COVERING INDEX on the 70-col schema
    // both before and after ANALYZE without wide heap lookups.
    `CREATE INDEX IF NOT EXISTS idx_ev${suffix}_conv ON ${t}(site_id, ts, visitor_id, verdict, event) WHERE event NOT IN (${RESERVED_EVENTS_SQL})`,
  ];
}

/**
 * Columns added to the partition template AFTER the initial release.
 *
 * A migration can only ALTER the partitions that existed when it was written,
 * and the consumer reuses an existing month table as-is — so a deployer whose
 * current month table predates the migration would have every insert into it
 * fail with "no such column" and silently lose those events. Both the consumer
 * (before writing) and the hourly cron (for back-months) repair partitions from
 * this list, so a partition is never written to while structurally stale.
 *
 * Append here whenever a column is added to eventsTableDDL below.
 */
export const EVENT_LATE_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: 'bot_category', ddl: 'TEXT' }, // migration 0013
  // Core Web Vitals — migration 0016
  { name: 'lcp_ms', ddl: 'INTEGER' },
  { name: 'cls', ddl: 'REAL' },
  { name: 'inp_ms', ddl: 'INTEGER' },
  { name: 'fcp_ms', ddl: 'INTEGER' },
  { name: 'ttfb_ms', ddl: 'INTEGER' },
  // frustration/error signals — migration 0017
  { name: 'err_count', ddl: 'INTEGER' },
  { name: 'rage_count', ddl: 'INTEGER' },
  { name: 'dead_count', ddl: 'INTEGER' },
  // transport fingerprint — migration 0018
  { name: 'tls_fp', ddl: 'TEXT' },
  { name: 'tcp_rtt', ddl: 'INTEGER' },
  { name: 'http_protocol', ddl: 'TEXT' },
  // pointer/keyboard interaction, split out of had_interaction — migration 0021
  { name: 'had_pointer', ddl: 'INTEGER' },
  // 404 tracking, release tag, A/B experiment exposures — migration 0022
  { name: 'http_status', ddl: 'INTEGER' },
  { name: 'release', ddl: 'TEXT' },
  { name: 'experiment', ddl: 'TEXT' },
  { name: 'variant', ddl: 'TEXT' },
  // quick-back friction signal — migration 0023
  { name: 'quick_back_count', ddl: 'INTEGER' },
  // ingestion channel ('sdk' | 's2s') — migration 0025
  { name: 'source_channel', ddl: 'TEXT' },
];

/** Minimal structural shape of what this helper needs from D1, so shared/ does
 *  not depend on the Workers global types. */
interface ColumnQueryable {
  prepare(sql: string): { all(): Promise<{ results: Array<{ name?: unknown }> }>; run(): Promise<unknown> };
}

/** Add any missing late columns to one partition. Idempotent: SQLite has no
 *  ADD COLUMN IF NOT EXISTS, so existing columns are detected first. */
export async function ensureEventColumns(db: ColumnQueryable, suffix: string): Promise<void> {
  const t = eventsTableName(suffix);
  const cols = await db.prepare(`PRAGMA table_info(${t})`).all();
  const have = new Set(cols.results.map((c) => String(c.name)));
  for (const col of EVENT_LATE_COLUMNS) {
    if (!have.has(col.name)) {
      await db.prepare(`ALTER TABLE ${t} ADD COLUMN ${col.name} ${col.ddl}`).run();
      console.log(`schema: added ${t}.${col.name}`);
    }
  }
}

export function eventsTableDDL(suffix: string): string[] {
  const t = eventsTableName(suffix);
  return [
    `CREATE TABLE IF NOT EXISTS ${t} (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      eid           TEXT,
      site_id       TEXT NOT NULL,
      event         TEXT NOT NULL,
      visitor_id    TEXT NOT NULL,
      session_id    TEXT NOT NULL,
      user_id       TEXT,
      url           TEXT NOT NULL,
      hostname      TEXT NOT NULL,
      path          TEXT NOT NULL,
      referrer      TEXT,
      ref_domain    TEXT,
      utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, utm_term TEXT, utm_content TEXT,
      click_id TEXT, click_id_type TEXT,
      extra_params TEXT,
      country TEXT, region TEXT, city TEXT,
      browser TEXT, os TEXT, device_type TEXT,
      screen_w INTEGER, screen_h INTEGER,
      lang TEXT,
      ip_hash TEXT, ip24_hash TEXT,
      asn INTEGER, asn_type TEXT,
      fp_hash TEXT,
      duration_ms INTEGER, scroll_depth INTEGER, had_interaction INTEGER DEFAULT 0, had_pointer INTEGER,
      revenue REAL, revenue_usd REAL, currency TEXT,
      props TEXT,
      ft_source TEXT, ft_medium TEXT, ft_campaign TEXT, ft_referrer TEXT,
      bot_score INTEGER DEFAULT 0,
      verdict TEXT DEFAULT 'clean',
      bot_flags INTEGER DEFAULT 0,
      score_stage TEXT DEFAULT 'realtime',
      bot_category TEXT,
      lcp_ms INTEGER, cls REAL, inp_ms INTEGER, fcp_ms INTEGER, ttfb_ms INTEGER,
      err_count INTEGER, rage_count INTEGER, dead_count INTEGER, quick_back_count INTEGER,
      tls_fp TEXT, tcp_rtt INTEGER, http_protocol TEXT,
      http_status INTEGER, release TEXT, experiment TEXT, variant TEXT,
      source_channel TEXT,
      ts INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    ...eventsIndexDDL(suffix),
  ];
}

export function eventInsertSQL(suffix: string): string {
  const cols = EVENT_COLUMNS.join(', ');
  const marks = EVENT_COLUMNS.map(() => '?').join(', ');
  // OR IGNORE: a redelivered event (same eid) is a no-op, not a duplicate row
  return `INSERT OR IGNORE INTO ${eventsTableName(suffix)} (${cols}) VALUES (${marks})`;
}

export function eventRowValues(row: EventRow): unknown[] {
  return EVENT_COLUMNS.map((c) => row[c] ?? null);
}

/**
 * Cloudflare D1 compiles SQLite with SQLITE_MAX_COMPOUND_SELECT = 5
 * (empirically verified: 5 UNION ALL arms succeed; >= 6 fail with code 7500
 * "too many terms in compound SELECT").
 *
 * Joins `parts` with `UNION ALL` in a balanced subquery tree so no single
 * compound SELECT ever exceeds `maxTerms` arms while preserving column names
 * and left-to-right `?` bind order. For `parts.length <= maxTerms` (the
 * common 1–5 partition case), emits the exact flat `parts.join(' UNION ALL ')`
 * with zero extra subquery overhead.
 */
export const D1_MAX_COMPOUND_SELECT = 5;

export function unionAllBalanced(parts: readonly string[], maxTerms = D1_MAX_COMPOUND_SELECT): string {
  if (parts.length === 0) throw new Error('unionAllBalanced requires at least 1 SELECT part');
  const cap = Math.max(2, Math.floor(maxTerms));
  if (parts.length <= cap) return parts.join(' UNION ALL ');
  const next: string[] = [];
  for (let i = 0; i < parts.length; i += cap) {
    const chunk = parts.slice(i, i + cap);
    next.push(chunk.length === 1 ? chunk[0] : `SELECT * FROM (${chunk.join(' UNION ALL ')})`);
  }
  return unionAllBalanced(next, cap);
}
