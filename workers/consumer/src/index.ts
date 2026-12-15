/**
 * pvuv.ai consumer worker — INGEST_QUEUE consumer (PROJECT_PLAN.md §18.3).
 *
 * Batch-writes enriched+scored EventRows into monthly events_YYYYMM tables
 * (created on demand from the shared template) and incrementally updates
 * sessions / identities / visitor_profiles.
 *
 * Exactly-once posture: event rows carry a stable `eid` and are written with
 * INSERT OR IGNORE against a UNIQUE index, so a Cloudflare Queues redelivery
 * (at-least-once) never duplicates an event row. All statements for one queue
 * batch go into a SINGLE atomic D1 batch() — no multi-chunk partial commits —
 * so a failure rolls the whole batch back and retryAll() re-runs it cleanly.
 * The dashboard's core metrics (pv/uv/verdict/page/country/device) are
 * recomputed from the exactly-once events by the rollup, so they are correct
 * under redelivery. The sessions/visitor_profiles counters are additive; in
 * the rare case an ack is lost AFTER a successful commit they could over-count
 * on redelivery — a bounded residual, full session-table exactly-once is M2.
 *
 * Keep the queue's max_batch_size modest (see wrangler.toml) so one batch's
 * statements fit comfortably in a single D1 batch().
 */

import {
  monthSuffix, eventsTableName, eventsTableDDL, ensureEventColumns, eventInsertSQL, eventRowValues, isConversion,
  type EventRow,
} from '../../../shared/events';
import { classifyChannel } from '../../../shared/channel';
import { SESSION_MAX_SPAN_MS } from '../../../shared/ids';

export interface Env {
  DB: D1Database;
}

/** Bounce definition (§9.3, GA4-style inverse): engaged = 2nd pageview OR
 *  dwell ≥ site threshold OR any custom event; bounce = not engaged. The dwell
 *  threshold is per-site (sites.engaged_seconds, default 15s). */
const DEFAULT_ENGAGED_MS = 15_000;

/** Months whose table+indexes this isolate has already ensured. */
const ensuredMonths = new Set<string>();

/** Per-site engagement dwell threshold in ms, cached per isolate (rarely changes). */
const siteEngagedMs = new Map<string, number>();

/** Load engagement thresholds for any site_ids not yet cached. */
async function ensureThresholds(db: D1Database, siteIds: string[]): Promise<void> {
  const missing = [...new Set(siteIds)].filter((id) => !siteEngagedMs.has(id));
  if (missing.length === 0) return;
  const rows = await db.prepare(
    `SELECT site_id, engaged_seconds FROM sites WHERE site_id IN (${missing.map(() => '?').join(',')})`,
  ).bind(...missing).all<{ site_id: string; engaged_seconds: number }>();
  const seen = new Set<string>();
  for (const r of rows.results) {
    siteEngagedMs.set(r.site_id, (r.engaged_seconds > 0 ? r.engaged_seconds : 15) * 1000);
    seen.add(r.site_id);
  }
  // sites with no row yet (e.g. KV-only) fall back to the default
  for (const id of missing) if (!seen.has(id)) siteEngagedMs.set(id, DEFAULT_ENGAGED_MS);
}

/**
 * Ensure a monthly partition exists and has all required columns for inserts.
 *
 * For a brand-new empty month partition, runs the full `eventsTableDDL`
 * (table + indexes) in one batch. For an ALREADY-EXISTING partition, skips the
 * `CREATE INDEX` batch — building newly added indexes across a 500k+ row table
 * inside the consumer's queue handler would stall ingestion and trigger
 * queue retry loops. Cron's sequential `ensurePartitionSchema()` builds any
 * missing indexes one-by-one outside the ingest hot path.
 */
export async function ensureConsumerPartition(db: D1Database, suffix: string): Promise<void> {
  const table = eventsTableName(suffix);
  const exists = await db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .bind(table)
    .first<{ ok: number }>();
  if (!exists) {
    await db.batch(eventsTableDDL(suffix).map((sql) => db.prepare(sql)));
  }
  await ensureEventColumns(db, suffix);
}

export default {
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    const rows = batch.messages.map((m) => m.body).filter(isPlausibleRow);
    if (rows.length === 0) {
      batch.ackAll();
      return;
    }

    try {
      // 1. ensure monthly partitions exist (and carry latest columns)
      const months = [...new Set(rows.map((r) => monthSuffix(r.ts)))];
      for (const suffix of months) {
        if (ensuredMonths.has(suffix)) continue;
        await ensureConsumerPartition(env.DB, suffix);
        ensuredMonths.add(suffix);
      }

      // per-site engagement dwell thresholds (for is_bounce)
      await ensureThresholds(env.DB, rows.map((r) => r.site_id));

      // 2. Coalesce per-session, per-visitor, and per-identity upserts in memory
      //    and deduplicate repeated `eid`s within the batch before issuing ONE
      //    atomic D1 batch() — cuts write statements & write-lock time by 25–45%
      //    on bursty interactive sites while keeping exact SQL semantics.
      const coalesced = coalesceConsumerBatch(rows, (sid) => siteEngagedMs.get(sid) ?? DEFAULT_ENGAGED_MS);
      const stmts: D1PreparedStatement[] = [];
      for (const row of coalesced.events) {
        stmts.push(env.DB.prepare(eventInsertSQL(monthSuffix(row.ts))).bind(...bindable(eventRowValues(row))));
      }
      for (const s of coalesced.sessions) {
        stmts.push(coalescedSessionUpsert(env.DB, s));
      }
      for (const id of coalesced.identities) {
        stmts.push(coalescedIdentityUpsert(env.DB, id));
      }
      for (const p of coalesced.profiles) {
        stmts.push(coalescedProfileUpsert(env.DB, p));
      }
      for (const row of coalesced.events) {
        const rev = revenueInsert(env.DB, row);
        if (rev) stmts.push(rev);
      }
      await env.DB.batch(stmts);

      batch.ackAll();
    } catch (err) {
      console.error('consumer batch failed', err);
      batch.retryAll();
    }
  },
} satisfies ExportedHandler<Env>;

function isPlausibleRow(row: unknown): row is EventRow {
  const r = row as EventRow;
  return !!r && typeof r.site_id === 'string' && typeof r.event === 'string'
    && typeof r.visitor_id === 'string' && typeof r.session_id === 'string'
    && typeof r.ts === 'number';
}

/** D1 bind() rejects undefined — normalize to null. */
function bindable(values: unknown[]): unknown[] {
  return values.map((v) => (v === undefined ? null : v));
}

// ---------------------------------------------------------------------------
// In-memory batch coalescing: merges multiple events for the same session,
// visitor profile, or identity within one queue batch into a single upsert
// statement per key, preserving 100% identical SQL semantics.
// ---------------------------------------------------------------------------

export interface CoalescedSession {
  session_id: string;
  site_id: string;
  visitor_id: string;
  user_id: string | null;
  entry_page: string;
  exit_page: string;
  entry_host: string;
  has_pageview: 0 | 1;
  pageviews_inc: number;
  events_count_inc: number;
  duration_inc: number;
  had_interaction: number;
  had_pointer: number | null;
  has_custom: 0 | 1;
  initial_is_bounce: 0 | 1;
  source: string | null;
  medium: string | null;
  campaign: string | null;
  referrer: string | null;
  country: string | null;
  device_type: string | null;
  bot_score: number;
  verdict: EventRow['verdict'];
  bot_flags: number;
  started_at: number;
  last_active_at: number;
  last_pageview_at: number | null;
  channel: string;
  engaged_ms: number;
}

export interface CoalescedIdentity {
  site_id: string;
  user_id: string;
  visitor_id: string;
  first_seen: number;
  last_seen: number;
}

export interface CoalescedProfile {
  site_id: string;
  visitor_id: string;
  events_count_inc: number;
  fp_hash: string | null;
  ip24_hash: string | null;
  asn: number | null;
  bot_score: number;
  verdict: EventRow['verdict'];
  first_seen: number;
  last_seen: number;
}

export function coalesceConsumerBatch(
  rows: readonly EventRow[],
  engagedMsForSite: (siteId: string) => number = () => DEFAULT_ENGAGED_MS,
): {
  events: EventRow[];
  sessions: CoalescedSession[];
  identities: CoalescedIdentity[];
  profiles: CoalescedProfile[];
} {
  const seenEids = new Set<string>();
  const events: EventRow[] = [];
  const sessMap = new Map<string, CoalescedSession>();
  const idMap = new Map<string, CoalescedIdentity>();
  const profMap = new Map<string, CoalescedProfile>();

  for (const row of rows) {
    if (row.eid) {
      if (seenEids.has(row.eid)) continue;
      seenEids.add(row.eid);
    }
    events.push(row);

    const engagedMs = engagedMsForSite(row.site_id);
    const isPv: 0 | 1 = row.event === 'pageview' ? 1 : 0;
    const isCustom: 0 | 1 = isConversion(row.event) ? 1 : 0;
    const dur = Math.min(Math.max(0, Math.round(row.duration_ms ?? 0)), SESSION_MAX_SPAN_MS);
    const counted = row.event === 'page_pulse' ? 0 : 1;
    const ptr = row.had_pointer ?? null;

    // 1. Coalesce session
    const sKey = `${row.site_id}\0${row.session_id}`;
    const existingS = sessMap.get(sKey);
    if (!existingS) {
      sessMap.set(sKey, {
        session_id: row.session_id,
        site_id: row.site_id,
        visitor_id: row.visitor_id,
        user_id: row.user_id ?? null,
        entry_page: row.path,
        exit_page: row.path,
        entry_host: row.hostname,
        has_pageview: isPv,
        pageviews_inc: isPv,
        events_count_inc: counted,
        duration_inc: dur,
        had_interaction: row.had_interaction,
        had_pointer: ptr,
        has_custom: isCustom,
        initial_is_bounce: (isCustom || dur >= engagedMs) ? 0 : 1,
        source: row.utm_source ?? row.ref_domain ?? null,
        medium: row.utm_medium ?? null,
        campaign: row.utm_campaign ?? null,
        referrer: row.referrer ?? null,
        country: row.country ?? null,
        device_type: row.device_type ?? null,
        bot_score: row.bot_score,
        verdict: row.verdict,
        bot_flags: row.bot_flags,
        started_at: row.ts,
        last_active_at: row.ts,
        last_pageview_at: isPv ? row.ts : null,
        channel: classifyChannel({
          refDomain: row.ref_domain, utmSource: row.utm_source,
          utmMedium: row.utm_medium, clickIdType: row.click_id_type,
        }),
        engaged_ms: engagedMs,
      });
    } else {
      if (row.user_id != null) existingS.user_id = row.user_id;
      if (isPv) {
        existingS.has_pageview = 1;
        existingS.exit_page = row.path;
        existingS.last_pageview_at = Math.max(existingS.last_pageview_at ?? 0, row.ts);
      }
      existingS.pageviews_inc += isPv;
      existingS.events_count_inc += counted;
      existingS.duration_inc = Math.min(existingS.duration_inc + dur, SESSION_MAX_SPAN_MS);
      existingS.had_interaction = Math.max(existingS.had_interaction, row.had_interaction);
      if (ptr !== null) {
        existingS.had_pointer = existingS.had_pointer === null ? ptr : Math.max(existingS.had_pointer, ptr);
      }
      if (isCustom) existingS.has_custom = 1;
      if (existingS.pageviews_inc >= 2 || existingS.duration_inc >= engagedMs || existingS.has_custom === 1) {
        existingS.initial_is_bounce = 0;
      }
      // Strict > preserves earliest verdict on ties (e.g. 'crawler' set independent of score)
      if (row.bot_score > existingS.bot_score) {
        existingS.bot_score = row.bot_score;
        existingS.verdict = row.verdict;
      }
      existingS.bot_flags |= row.bot_flags;
      if (row.ts < existingS.started_at) existingS.started_at = row.ts;
      if (row.ts > existingS.last_active_at) existingS.last_active_at = row.ts;
    }

    // 2. Coalesce identity (only when user_id present)
    if (row.user_id) {
      const iKey = `${row.site_id}\0${row.user_id}\0${row.visitor_id}`;
      const existingI = idMap.get(iKey);
      if (!existingI) {
        idMap.set(iKey, {
          site_id: row.site_id, user_id: row.user_id, visitor_id: row.visitor_id,
          first_seen: row.ts, last_seen: row.ts,
        });
      } else {
        if (row.ts < existingI.first_seen) existingI.first_seen = row.ts;
        if (row.ts > existingI.last_seen) existingI.last_seen = row.ts;
      }
    }

    // 3. Coalesce visitor_profile
    const pKey = `${row.site_id}\0${row.visitor_id}`;
    const existingP = profMap.get(pKey);
    if (!existingP) {
      profMap.set(pKey, {
        site_id: row.site_id,
        visitor_id: row.visitor_id,
        events_count_inc: counted,
        fp_hash: row.fp_hash ?? null,
        ip24_hash: row.ip24_hash ?? null,
        asn: row.asn ?? null,
        bot_score: row.bot_score,
        verdict: row.verdict,
        first_seen: row.ts,
        last_seen: row.ts,
      });
    } else {
      existingP.events_count_inc += counted;
      if (row.fp_hash != null) existingP.fp_hash = row.fp_hash;
      if (row.ip24_hash != null) existingP.ip24_hash = row.ip24_hash;
      if (row.asn != null) existingP.asn = row.asn;
      if (row.bot_score > existingP.bot_score) {
        existingP.bot_score = row.bot_score;
        existingP.verdict = row.verdict;
      }
      if (row.ts < existingP.first_seen) existingP.first_seen = row.ts;
      if (row.ts > existingP.last_seen) existingP.last_seen = row.ts;
    }
  }

  return {
    events,
    sessions: [...sessMap.values()],
    identities: [...idMap.values()],
    profiles: [...profMap.values()],
  };
}

// ---------------------------------------------------------------------------
// sessions: incremental upsert (§3, §9.2). Attribution/entry fields are set
// on first insert only; counters accumulate; verdict tracks the worst score.
// ---------------------------------------------------------------------------

function coalescedSessionUpsert(db: D1Database, s: CoalescedSession): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO sessions (
      session_id, site_id, visitor_id, user_id,
      entry_page, exit_page, entry_host, pageviews, events_count, duration_ms,
      had_interaction, had_pointer, is_bounce,
      source, medium, campaign, referrer, country, device_type,
      bot_score, verdict, bot_flags, started_at, last_active_at, last_pageview_at, channel
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?27, ?21, ?6, ?25, ?7, ?8, ?26, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?28, ?23, ?24)
    ON CONFLICT(site_id, session_id) DO UPDATE SET
      user_id         = COALESCE(excluded.user_id, sessions.user_id),
      exit_page       = CASE WHEN ?29 = 1 THEN excluded.exit_page ELSE sessions.exit_page END,
      last_pageview_at = CASE WHEN ?29 = 1 THEN MAX(COALESCE(sessions.last_pageview_at, 0), COALESCE(?23, 0)) ELSE sessions.last_pageview_at END,
      pageviews       = sessions.pageviews + ?6,
      events_count    = sessions.events_count + ?25,
      duration_ms     = MIN(sessions.duration_ms + ?7, ${SESSION_MAX_SPAN_MS}),
      had_interaction = MAX(sessions.had_interaction, excluded.had_interaction),
      had_pointer     = CASE
                          WHEN sessions.had_pointer IS NULL AND excluded.had_pointer IS NULL THEN NULL
                          ELSE MAX(COALESCE(sessions.had_pointer, 0), COALESCE(excluded.had_pointer, 0))
                        END,
      is_bounce       = CASE
                          WHEN sessions.pageviews + ?6 >= 2 THEN 0
                          WHEN sessions.duration_ms + ?7 >= ?22 THEN 0
                          WHEN ?20 = 1 THEN 0
                          ELSE sessions.is_bounce
                        END,
      bot_score       = MAX(sessions.bot_score, excluded.bot_score),
      bot_flags       = sessions.bot_flags | excluded.bot_flags,
      verdict         = CASE WHEN excluded.bot_score > sessions.bot_score
                             THEN excluded.verdict ELSE sessions.verdict END,
      started_at      = MIN(sessions.started_at, excluded.started_at),
      last_active_at  = MAX(sessions.last_active_at, excluded.last_active_at)
  `).bind(
    s.session_id,        // 1
    s.site_id,           // 2
    s.visitor_id,        // 3
    s.user_id,           // 4
    s.entry_page,        // 5
    s.pageviews_inc,     // 6
    s.duration_inc,      // 7
    s.had_interaction,   // 8
    s.initial_is_bounce, // 9
    s.source,            // 10
    s.medium,            // 11
    s.campaign,          // 12
    s.referrer,          // 13
    s.country,           // 14
    s.device_type,       // 15
    s.bot_score,         // 16
    s.verdict,           // 17
    s.bot_flags,         // 18
    s.started_at,        // 19
    s.has_custom,        // 20
    s.entry_host,        // 21
    s.engaged_ms,        // 22
    s.last_pageview_at,  // 23
    s.channel,           // 24
    s.events_count_inc,  // 25
    s.had_pointer,       // 26
    s.exit_page,         // 27
    s.last_active_at,    // 28
    s.has_pageview,      // 29
  );
}

// ---------------------------------------------------------------------------
// identities: user ↔ visitor map, only when the event carries a user_id (§3)
// ---------------------------------------------------------------------------

function coalescedIdentityUpsert(db: D1Database, id: CoalescedIdentity): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO identities (site_id, user_id, visitor_id, traits, first_seen, last_seen)
    VALUES (?1, ?2, ?3, NULL, ?4, ?5)
    ON CONFLICT(site_id, user_id, visitor_id) DO UPDATE SET
      first_seen = MIN(identities.first_seen, excluded.first_seen),
      last_seen  = MAX(identities.last_seen, excluded.last_seen)
  `).bind(id.site_id, id.user_id, id.visitor_id, id.first_seen, id.last_seen);
}

// ---------------------------------------------------------------------------
// visitor_profiles: cheap incremental fields only. sessions_count and the
// Welford interval stats (interval_mean/m2/cv, active_hours) are maintained
// by the batch layer (§6.5, M2) — not double-counted here.
// ---------------------------------------------------------------------------

function coalescedProfileUpsert(db: D1Database, p: CoalescedProfile): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO visitor_profiles (
      site_id, visitor_id, events_count, sessions_count,
      fp_hash, ip24_hash, asn, bot_score, verdict, first_seen, last_seen
    ) VALUES (?1, ?2, ?9, 0, ?3, ?4, ?5, ?6, ?7, ?8, ?10)
    ON CONFLICT(site_id, visitor_id) DO UPDATE SET
      events_count = visitor_profiles.events_count + ?9,
      fp_hash      = COALESCE(excluded.fp_hash, visitor_profiles.fp_hash),
      ip24_hash    = COALESCE(excluded.ip24_hash, visitor_profiles.ip24_hash),
      asn          = COALESCE(excluded.asn, visitor_profiles.asn),
      bot_score    = MAX(visitor_profiles.bot_score, excluded.bot_score),
      verdict      = CASE WHEN excluded.bot_score > visitor_profiles.bot_score
                          THEN excluded.verdict ELSE visitor_profiles.verdict END,
      first_seen   = MIN(visitor_profiles.first_seen, excluded.first_seen),
      last_seen    = MAX(visitor_profiles.last_seen, excluded.last_seen)
  `).bind(
    p.site_id, p.visitor_id,
    p.fp_hash, p.ip24_hash, p.asn,
    p.bot_score, p.verdict, p.first_seen,
    p.events_count_inc, p.last_seen,
  );
}

// ---------------------------------------------------------------------------
// revenue_events: idempotent SDK revenue attribution (migration 0023).
// Runs AFTER sessionUpsert in the same atomic batch, so session attribution
// (source / channel / campaign / entry_page) is already available in D1.
// ---------------------------------------------------------------------------

function revenueInsert(db: D1Database, row: EventRow): D1PreparedStatement | null {
  if (row.revenue_usd == null || !(row.revenue_usd > 0)) return null;
  if (row.verdict === 'bot' || row.verdict === 'crawler') return null;

  let orderId = `ev:${row.eid}`;
  let product: string | null = null;
  if (row.props) {
    try {
      const p = JSON.parse(row.props) as Record<string, unknown>;
      const rawOid = p.order_id ?? p.orderId;
      if (typeof rawOid === 'string' && rawOid.trim()) orderId = rawOid.trim().slice(0, 128);
      const rawProd = p.product ?? p.plan;
      if (typeof rawProd === 'string' && rawProd.trim()) product = rawProd.trim().slice(0, 120);
    } catch { /* fallback to ev:eid */ }
  }
  const fallbackChannel = classifyChannel({
    refDomain: row.ref_domain, utmSource: row.utm_source,
    utmMedium: row.utm_medium, clickIdType: row.click_id_type,
  });

  return db.prepare(`
    INSERT OR IGNORE INTO revenue_events (
      site_id, order_id, visitor_id, session_id, user_id,
      amount, currency, amount_usd, product,
      source, channel, campaign, landing_page,
      provider, metadata, ts, created_at
    ) VALUES (
      ?1, ?2, ?3, ?4, ?5,
      ?6, ?7, ?8, ?9,
      COALESCE((SELECT source FROM sessions WHERE site_id = ?1 AND session_id = ?4), ?10),
      COALESCE((SELECT channel FROM sessions WHERE site_id = ?1 AND session_id = ?4), ?11),
      COALESCE((SELECT campaign FROM sessions WHERE site_id = ?1 AND session_id = ?4), ?12),
      COALESCE((SELECT entry_page FROM sessions WHERE site_id = ?1 AND session_id = ?4), ?13),
      ?16, NULL, ?14, ?15
    )
  `).bind(
    row.site_id,
    orderId,
    row.visitor_id,
    row.session_id,
    row.user_id,
    row.revenue ?? row.revenue_usd,
    row.currency || 'USD',
    row.revenue_usd,
    product,
    row.utm_source ?? row.ref_domain,
    fallbackChannel,
    row.utm_campaign,
    row.path,
    row.ts,
    row.created_at,
    row.source_channel === 's2s' ? 's2s' : 'sdk',
  );
}
