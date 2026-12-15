/**
 * Hourly rollup (PROJECT_PLAN.md §9.1, §9.3, §18.4).
 *
 * Recomputes each site's rollup_page_daily / rollup_source_daily /
 * rollup_site_daily for its recent LOCAL calendar days, from raw events +
 * sessions. Every rollup row's `day` is the site's local day (in the site's
 * fixed timezone), because unique-visitor counts can't be re-bucketed into a
 * different timezone after the fact — so the timezone is chosen at site
 * creation and the daily buckets follow it.
 *
 * Idempotent (INSERT OR REPLACE keyed by the tables' primary keys), so it is
 * safe to run hourly. Each run recomputes the site's local today + yesterday
 * to keep the current day fresh and settle the just-closed day. A local day's
 * UTC span can straddle a month boundary, so events are read from a UNION of
 * the covering monthly partitions.
 *
 * Clean bucket = verdict NOT IN ('bot','crawler') (§9.3).
 */

import type { Env } from './index';
import {
  localYMD, localDaySpan, addDays, dayStr, safeTimezone, parseDayStr, type LocalDaySpan,
} from '../../../shared/tz';
import { SESSION_IDLE_MS, SESSION_MAX_SPAN_MS, sessionEngagedDurationSql, sessionVisitDurationSql } from '../../../shared/ids';
import { FLAG, FAKE_SEARCH_MASK, searchRefDomainSql } from '../../../shared/flags';
import { monthSuffix, eventsTableName, eventsIndexDDL, ensureEventColumns, RESERVED_EVENTS_SQL, unionAllBalanced } from '../../../shared/events';

/**
 * Determine which local calendar days should be rolled up for a site at `now`.
 *
 * Always includes BOTH the site's local today AND local yesterday regardless of
 * local hour or timezone (UTC-12..UTC+14), so crossing midnight in any non-UTC
 * timezone (e.g. Asia/Shanghai at 16:00 UTC) or missing an early-morning run
 * can never leave yesterday unrolled or stale. Also auto-heals local `today - 2`
 * (48h lookback) when that day is missing from `rollup_site_daily` and the site
 * already existed before that day ended.
 */
export function selectRollupDaysForSite(
  now: number,
  tz?: string | null,
  opts?: { existingDays?: ReadonlySet<string>; settledV3Days?: ReadonlySet<string>; createdAt?: number | null },
): LocalDaySpan[] {
  const zone = safeTimezone(tz);
  const t = localYMD(now, zone);
  const y = addDays(t.y, t.m0, t.d, -1);
  const todaySpan = localDaySpan(zone, t.y, t.m0, t.d);
  const ydaySpan = localDaySpan(zone, y.y, y.m0, y.d);
  const spans: LocalDaySpan[] = [todaySpan];

  // Skip re-rolling yesterday every hour once we are >=3h past local midnight
  // AND yesterday already has a finalized v3 rollup row (daily batch's
  // settleYesterday() also re-settles it once/day). Preserves exact legacy
  // behavior whenever `settledV3Days` is omitted (e.g. unit tests & backfill).
  const localHour = Math.floor((now - todaySpan.startTs) / 3_600_000);
  const ydayAlreadySettled = !!opts?.settledV3Days && localHour >= 3 && opts.settledV3Days.has(ydaySpan.day);
  if (!ydayAlreadySettled) {
    spans.push(ydaySpan);
  }

  if (opts?.existingDays) {
    const d2 = addDays(t.y, t.m0, t.d, -2);
    const d2Span = localDaySpan(zone, d2.y, d2.m0, d2.d);
    const existedThen = opts.createdAt == null || opts.createdAt < d2Span.endTs;
    if (existedThen && !opts.existingDays.has(d2Span.day)) {
      spans.push(d2Span);
    }
  }
  return spans;
}

export async function runHourlyRollup(env: Env, now = Date.now()): Promise<void> {
  const existing = await existingEventTables(env.DB);
  await ensurePartitionSchema(env, existing, { now }); // cheap + idempotent + 6h fail cooldown
  await backfillHotColumnsOnce(env);          // one-time (0012); no-op after first run
  // A session is "closed" (no further interaction/leave can arrive) once it has
  // been idle past the session window — only then is "no page_leave" final.
  const idleCutoff = now - SESSION_IDLE_MS;

  const sites = await env.DB
    .prepare("SELECT site_id, COALESCE(timezone, 'UTC') AS timezone, created_at FROM sites WHERE status = 'active' AND deleted_at IS NULL")
    .all<{ site_id: string; timezone: string; created_at: number | null }>();

  // One lightweight lookup of recent rollup_site_daily keys (+ rollup_version)
  // so missing days within 48h are healed AND already-settled v3 yesterdays
  // aren't redundantly re-scanned 21 times/day.
  const lookbackYmd = localYMD(now - 4 * 86_400_000, 'UTC');
  const lookbackDay = dayStr(lookbackYmd.y, lookbackYmd.m0, lookbackYmd.d);
  const existingDaysBySite = new Map<string, Set<string>>();
  const settledV3BySite = new Map<string, Set<string>>();
  try {
    let rolled: { results: Array<{ site_id: string; day: string; rollup_version?: number }> };
    try {
      rolled = await env.DB
        .prepare('SELECT site_id, day, COALESCE(rollup_version, 0) AS rollup_version FROM rollup_site_daily WHERE day >= ?')
        .bind(lookbackDay)
        .all<{ site_id: string; day: string; rollup_version: number }>();
    } catch {
      rolled = await env.DB
        .prepare('SELECT site_id, day FROM rollup_site_daily WHERE day >= ?')
        .bind(lookbackDay)
        .all<{ site_id: string; day: string }>();
    }
    for (const r of rolled.results) {
      let s = existingDaysBySite.get(r.site_id);
      if (!s) { s = new Set(); existingDaysBySite.set(r.site_id, s); }
      s.add(r.day);
      if ((r.rollup_version ?? 0) >= 3) {
        let v3 = settledV3BySite.get(r.site_id);
        if (!v3) { v3 = new Set(); settledV3BySite.set(r.site_id, v3); }
        v3.add(r.day);
      }
    }
  } catch { /* non-fatal: today + yesterday still run unconditionally */ }

  for (const site of sites.results) {
    const spans = selectRollupDaysForSite(now, site.timezone, {
      existingDays: existingDaysBySite.get(site.site_id) ?? new Set(),
      settledV3Days: settledV3BySite.get(site.site_id) ?? new Set(),
      createdAt: site.created_at,
    });
    for (const span of spans) {
      try {
        await rollupSiteDay(env.DB, site.site_id, span.day, span.startTs, span.endTs, existing, idleCutoff, now);
      } catch (err) {
        // Isolate per-(site, day) failures so one transient error never aborts other sites.
        console.error(`rollup: failed for ${site.site_id} ${span.day}`, err);
      }
    }
  }

  // Run one-time historical backfills AFTER fresh today+yesterday rollups so
  // historical backfill work can never starve or delay live hourly rollups.
  await backfillPerfColumnsOnce(env);         // one-time (0032); no-op after first run
  await backfillV33RollupsOnce(env);          // one-time (0033); no-op after caught up
  await backfillVisitorDailyConvOnce(env);    // one-time (PR #15); populates visitor_daily.conversions
}

export interface BackfillRollupsResult {
  sites_processed: number;
  days_processed: number;
  errors: string[];
}

/**
 * Idempotent rollup backfill for one or more local calendar days across active
 * sites (or a specific subset of site_ids), using each site's `sites.timezone`.
 */
export async function backfillRollups(
  db: D1Database,
  opts?: { days?: string[]; siteIds?: string[]; now?: number },
): Promise<BackfillRollupsResult> {
  const now = opts?.now ?? Date.now();
  const idleCutoff = now - SESSION_IDLE_MS;
  const existing = await existingEventTables(db);
  // Ensure existing partitions carry latest columns & covering partial indexes (0032/PR #15)
  await ensurePartitionSchema({ DB: db } as Env, existing, { now });

  const validDays: Array<{ y: number; m0: number; d: number }> = [];
  if (opts?.days && opts.days.length > 0) {
    const seen = new Set<string>();
    for (const raw of opts.days.slice(0, 31)) {
      const parsed = parseDayStr(raw.trim());
      if (!parsed) continue;
      const key = dayStr(parsed.y, parsed.m0, parsed.d);
      if (seen.has(key)) continue;
      seen.add(key);
      validDays.push(parsed);
    }
  }

  let sql = "SELECT site_id, COALESCE(timezone, 'UTC') AS timezone FROM sites WHERE status = 'active' AND deleted_at IS NULL";
  const binds: unknown[] = [];
  if (opts?.siteIds && opts.siteIds.length > 0) {
    const uniqueIds = [...new Set(opts.siteIds)];
    sql += ` AND site_id IN (${uniqueIds.map(() => '?').join(',')})`;
    binds.push(...uniqueIds);
  }
  const sites = await db.prepare(sql).bind(...binds).all<{ site_id: string; timezone: string }>();

  let daysProcessed = 0;
  const errors: string[] = [];
  for (const site of sites.results) {
    const zone = safeTimezone(site.timezone);
    const spans = validDays.length > 0
      ? validDays.map((ymd) => localDaySpan(zone, ymd.y, ymd.m0, ymd.d))
      : selectRollupDaysForSite(now, zone);
    for (const span of spans) {
      try {
        await rollupSiteDay(db, site.site_id, span.day, span.startTs, span.endTs, existing, idleCutoff, now);
        daysProcessed++;
      } catch (err) {
        errors.push(`${site.site_id} ${span.day}: ${String(err)}`);
      }
    }
  }

  return {
    sites_processed: sites.results.length,
    days_processed: daysProcessed,
    errors,
  };
}

/**
 * Keep every existing month partition structurally current — add columns and
 * indexes that later migrations introduced.
 *
 * A migration can only name the partitions that existed when it was written,
 * and the consumer issues DDL only for the month it is actively writing, so
 * back-months would otherwise never gain anything added later (migration 0012's
 * index, 0013's bot_category column, and whatever comes next). Runs every hour
 * because it is cheap and fully idempotent: CREATE INDEX IF NOT EXISTS is a
 * no-op once present, and each ADD COLUMN is guarded by a PRAGMA check (SQLite
 * has no ADD COLUMN IF NOT EXISTS). Failures are logged, never fatal — a broken
 * partition must not stop the rollup for every site.
 */
export const INDEX_FAIL_COOLDOWN_MS = 6 * 3_600_000;
const INDEX_COOLDOWN_PREFIX = 'index_ensure_cooldown:';

export async function ensurePartitionSchema(
  env: Env,
  existing: Set<string>,
  opts?: { now?: number; cooldownMs?: number },
): Promise<void> {
  const now = opts?.now ?? Date.now();
  const cooldownMs = opts?.cooldownMs ?? INDEX_FAIL_COOLDOWN_MS;

  for (const table of existing) {
    const suffix = table.slice('events_'.length);
    try {
      // same repair the consumer applies before writing (shared EVENT_LATE_COLUMNS),
      // so back-months nobody is currently writing to also stay current
      await ensureEventColumns(env.DB, suffix);
    } catch (err) {
      console.error(`rollup: column ensure failed for ${table}`, err);
    }

    // Check which indexes already exist before issuing DDL: on already-indexed
    // partitions this runs zero CREATE INDEX statements (and zero settings reads),
    // and when new indexes are added to a large 500k+ row partition we build them
    // one-by-one outside a single D1 batch() so each completed index commits
    // immediately instead of rolling back all indexes if one exceeds D1's budget.
    let existingIndexes = new Set<string>();
    try {
      const idxRows = await env.DB
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
        .bind(table)
        .all<{ name: string }>();
      existingIndexes = new Set(idxRows.results.map((r) => r.name));
    } catch (err) {
      console.error(`rollup: index discovery failed for ${table}`, err);
    }

    const missingDdls: Array<{ name: string; sql: string }> = [];
    for (const sql of eventsIndexDDL(suffix)) {
      const match = sql.match(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z0-9_]+)/i);
      const idxName = match?.[1] ?? 'unknown';
      if (match && existingIndexes.has(idxName)) continue;
      missingDdls.push({ name: idxName, sql });
    }
    if (missingDdls.length === 0) continue;

    // Per-partition failure cooldown (default 6h): if building an index on a
    // multi-million-row partition timed out, skip retrying every :05 cron tick
    // to prevent periodic write-lock thrashing.
    const cooldownKey = `${INDEX_COOLDOWN_PREFIX}${table}`;
    let hadPriorCooldown = false;
    if (cooldownMs > 0) {
      try {
        const rawTs = await readSetting(env.DB, cooldownKey);
        const lastFailTs = rawTs ? Number(rawTs) : 0;
        if (Number.isFinite(lastFailTs) && lastFailTs > 0) {
          hadPriorCooldown = true;
          if (now - lastFailTs < cooldownMs) {
            console.log(`rollup: skipping index ensure for ${table} (6h cooldown active after prior failure)`);
            continue;
          }
        }
      } catch { /* instance_settings optional in minimal unit fixtures */ }
    }

    let hadIndexFailure = false;
    for (const item of missingDdls) {
      try {
        await env.DB.prepare(item.sql).run();
      } catch (err) {
        hadIndexFailure = true;
        console.error(`rollup: index ensure failed for ${table} (${item.name})`, err);
      }
    }

    if (cooldownMs > 0) {
      try {
        if (hadIndexFailure) {
          await writeSetting(env.DB, cooldownKey, String(now));
        } else if (hadPriorCooldown) {
          await writeSetting(env.DB, cooldownKey, '0');
        }
      } catch { /* instance_settings optional in minimal unit fixtures */ }
    }
  }
}

const BACKFILL_FLAG = 'rollup_hotcols_backfilled_v12';
const BACKFILL_CURSOR = 'rollup_hotcols_cursor_v12';
/** Max (site, day) rows rebuilt per hourly run — keeps the one-time backfill
 *  well inside a cron invocation's budget on deployments with many site-days.
 *  Progress is checkpointed, so it resumes on the next run instead of redoing
 *  the whole sweep (and never finishing). */
const BACKFILL_DAYS_PER_RUN = 60;

const readSetting = async (db: D1Database, key: string): Promise<string | null> => {
  const r = await db.prepare('SELECT value FROM instance_settings WHERE key = ?').bind(key).first<{ value: string }>();
  return r?.value ?? null;
};
const writeSetting = (db: D1Database, key: string, value: string): Promise<unknown> => db.prepare(`
  INSERT INTO instance_settings (key, value, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`).bind(key, value, Date.now()).run();

/** One-time, guarded maintenance for migration 0012:
 *
 *  1. Create the new (site_id, event, ts) index on EVERY existing month
 *     partition. The migration can only name the initial month, and the
 *     consumer only issues DDL for months it is actively writing — so
 *     back-months would otherwise never gain the index and keep full-scanning.
 *  2. Backfill the eight new rollup_site_daily columns. ALTER TABLE ADD COLUMN
 *     defaults them to 0 on existing rows and the hourly job only revisits
 *     today+yesterday, so without this alerts/adguard would undercount every
 *     older day. Rewrites ONLY those eight columns (never pv/uv/bounce/sources).
 *
 *  Retention-safe: a day whose raw partition was already dropped is skipped and
 *  stays 0 — exactly what the old raw scan produced for a missing partition.
 *  Resumable: work is capped per run and the cursor is checkpointed; the done
 *  flag is set only once a run finds nothing left to do. */
async function backfillHotColumnsOnce(env: Env): Promise<void> {
  let cursor: string;
  try {
    if (await readSetting(env.DB, BACKFILL_FLAG) === '1') return;
    cursor = await readSetting(env.DB, BACKFILL_CURSOR) ?? '';
  } catch { return; } // instance_settings not present → skip quietly

  const existing = await existingEventTables(env.DB);

  // backfill the new columns, resuming after the cursor, capped per run.
  //    Ordering by (site_id, day) makes "> cursor" a stable resume point.
  const rows = await env.DB.prepare(`
    SELECT r.site_id AS site_id, r.day AS day, COALESCE(s.timezone, 'UTC') AS timezone
    FROM rollup_site_daily r LEFT JOIN sites s ON s.site_id = r.site_id
    WHERE r.site_id || '|' || r.day > ?
    ORDER BY r.site_id, r.day LIMIT ?
  `).bind(cursor, BACKFILL_DAYS_PER_RUN).all<{ site_id: string; day: string; timezone: string }>();

  for (const row of rows.results) {
    const [y, m, d] = row.day.split('-').map(Number);
    if (y && m && d) {
      const span = localDaySpan(row.timezone || 'UTC', y, m - 1, d);
      const tables = tablesForSpan(span.startTs, span.endTs, existing);
      if (tables.length > 0) { // else raw dropped by retention → leave 0
        const tallyParts = tables.map((tb) =>
          `SELECT event, bot_flags, ref_domain FROM ${tb} WHERE site_id = ? AND ts >= ? AND ts < ?`);
        const tallyBinds = tables.flatMap(() => [row.site_id, span.startTs, span.endTs]);
        await env.DB.batch([
          env.DB.prepare(`
            UPDATE rollup_site_daily SET (dc_pv, zero_pv, fake_pv, search_ref_pv) = (
              SELECT ${HOT_TALLY_SQL} FROM (${unionAllBalanced(tallyParts)})
            ) WHERE site_id = ? AND day = ?
          `).bind(...tallyBinds, row.site_id, row.day),
          engagedUpdate(env.DB, tables, row.site_id, span.startTs, span.endTs, row.day),
        ]);
      }
    }
    cursor = `${row.site_id}|${row.day}`;
  }

  if (rows.results.length < BACKFILL_DAYS_PER_RUN) {
    await writeSetting(env.DB, BACKFILL_FLAG, '1'); // caught up — never run again
    console.log('rollup: 0012 hot-column backfill complete');
  } else {
    await writeSetting(env.DB, BACKFILL_CURSOR, cursor);
    console.log(`rollup: 0012 backfill progress → ${cursor}`);
  }
}

const PERF_BACKFILL_FLAG = 'rollup_perfcols_backfilled_v32';
const PERF_BACKFILL_CURSOR = 'rollup_perfcols_cursor_v32';
const PERF_BACKFILL_DAYS_PER_RUN = 6;

/** One-time, resumable backfill for migration 0032: populates the additive
 *  per-verdict UV, friction, 404, vitals columns on rollup_site_daily (marking
 *  rollup_version = 2) and fills rollup_site_hourly for already-rolled-up days.
 *
 *  Failure-safe:
 *  - Decouples hourly rollup and daily perf-column UPDATE into separate D1
 *    operations so a heavy site-day stays inside D1's per-request budget,
 *    and only marks `rollup_version = 2` once BOTH succeed.
 *  - Never advances the persisted cursor past a failed `(site_id, day)` and
 *    never sets `rollup_perfcols_backfilled_v32 = '1'` unless zero rows remain
 *    with `COALESCE(rollup_version, 0) < 2`. */
export async function backfillPerfColumnsOnce(env: Env): Promise<void> {
  let cursor: string;
  try {
    if (await readSetting(env.DB, PERF_BACKFILL_FLAG) === '1') return;
    cursor = await readSetting(env.DB, PERF_BACKFILL_CURSOR) ?? '';
  } catch { return; }

  const existing = await existingEventTables(env.DB);
  let rows: { results: Array<{ site_id: string; day: string; timezone: string }> };
  try {
    rows = await env.DB.prepare(`
      SELECT r.site_id AS site_id, r.day AS day, COALESCE(s.timezone, 'UTC') AS timezone
      FROM rollup_site_daily r LEFT JOIN sites s ON s.site_id = r.site_id
      WHERE COALESCE(r.rollup_version, 0) < 2 AND r.site_id || '|' || r.day > ?
      ORDER BY r.site_id, r.day LIMIT ?
    `).bind(cursor, PERF_BACKFILL_DAYS_PER_RUN).all<{ site_id: string; day: string; timezone: string }>();
  } catch {
    return; // pre-0032 schema
  }

  let safeCursor = cursor;
  let hadFailure = false;

  for (const row of rows.results) {
    const key = `${row.site_id}|${row.day}`;
    const [y, m, d] = row.day.split('-').map(Number);
    let ok = true;
    if (y && m && d) {
      const span = localDaySpan(row.timezone || 'UTC', y, m - 1, d);
      const tables = tablesForSpan(span.startTs, span.endTs, existing);
      if (tables.length > 0) {
        try {
          // 1. Populate rollup_site_hourly first as its own small batch.
          await env.DB.batch(hourlyRollupStmts(env.DB, tables, row.site_id, row.day, span.startTs, span.endTs));
          // 2. Only once hourly succeeds, populate daily v32 columns and set rollup_version = 2.
          const ev = eventSpan(
            tables,
            'site_id, ts, event, visitor_id, verdict, rage_count, dead_count, err_count, quick_back_count, http_status, lcp_ms, cls, inp_ms',
            row.site_id,
            span.startTs,
            span.endTs,
          );
          await env.DB.prepare(`
            UPDATE rollup_site_daily SET
              (uv_clean, uv_suspect, uv_bot, uv_crawler,
               rage_count, dead_count, err_count, quick_back_count, hits_404,
               lcp_sum, lcp_n, cls_sum, cls_n, inp_sum, inp_n, rollup_version) = (
                SELECT
                  ${PERF_COLS_SQL}, 2
                FROM ${ev.sql}
              )
            WHERE site_id = ? AND day = ?
          `).bind(...ev.binds, row.site_id, row.day).run();
        } catch (err) {
          ok = false;
          hadFailure = true;
          console.error(`rollup: 0032 backfill failed for ${row.site_id} ${row.day}`, err);
        }
      } else {
        try {
          await env.DB.prepare('UPDATE rollup_site_daily SET rollup_version = 2 WHERE site_id = ? AND day = ?')
            .bind(row.site_id, row.day).run();
        } catch (err) {
          ok = false;
          hadFailure = true;
          console.error(`rollup: 0032 backfill mark-empty failed for ${row.site_id} ${row.day}`, err);
        }
      }
    }
    // Only advance the checkpoint while no earlier row in this batch has failed,
    // so failed rows are guaranteed to be retried on the next hourly run while
    // later rows that already succeeded are skipped via `rollup_version < 2`.
    if (ok && !hadFailure) {
      safeCursor = key;
    }
  }

  if (hadFailure) {
    if (safeCursor !== cursor) {
      await writeSetting(env.DB, PERF_BACKFILL_CURSOR, safeCursor);
    }
    console.log(`rollup: 0032 backfill had failures; holding cursor at ${safeCursor || '(start)'}`);
    return;
  }

  if (rows.results.length < PERF_BACKFILL_DAYS_PER_RUN) {
    const remaining = await env.DB
      .prepare('SELECT COUNT(*) AS n FROM rollup_site_daily WHERE COALESCE(rollup_version, 0) < 2')
      .first<{ n: number }>();
    if ((remaining?.n ?? 0) === 0) {
      await writeSetting(env.DB, PERF_BACKFILL_FLAG, '1');
      console.log('rollup: 0032 perf-column backfill complete');
    } else {
      // Earlier rows still need backfill (e.g. written before cursor): reset cursor.
      await writeSetting(env.DB, PERF_BACKFILL_CURSOR, '');
      console.log(`rollup: 0032 backfill found ${remaining?.n} remaining < v2 rows; resetting cursor`);
    }
  } else {
    await writeSetting(env.DB, PERF_BACKFILL_CURSOR, safeCursor);
    console.log(`rollup: 0032 backfill progress → ${safeCursor}`);
  }
}

const V33_BACKFILL_FLAG = 'rollup_v33_backfilled';
const V33_BACKFILL_CURSOR = 'rollup_v33_cursor';
const V33_BACKFILL_DAYS_PER_RUN = 4;

/**
 * One-time, resumable, failure-safe backfill for migration 0033:
 * populates `rollup_goal_daily`, `rollup_dim_daily`, `rollup_site_hourly.revenue_usd`,
 * and exact `sess_*` sums on `rollup_site_daily`, upgrading `rollup_version` to 3
 * ONLY after every sub-step succeeds for a given `(site_id, day)`.
 */
export async function backfillV33RollupsOnce(env: Env): Promise<void> {
  let cursor: string;
  try {
    if (await readSetting(env.DB, V33_BACKFILL_FLAG) === '1') return;
    cursor = await readSetting(env.DB, V33_BACKFILL_CURSOR) ?? '';
  } catch { return; }

  const existing = await existingEventTables(env.DB);
  let rows: { results: Array<{ site_id: string; day: string; timezone: string; rollup_version: number }> };
  try {
    // Probe v33 schema via sess_total column so pre-0033 DBs return quietly.
    // Unified with the remaining-count check (`COALESCE(rollup_version, 0) < 3`)
    // so any 0/1/2 row advances cleanly to v3 without ever resetting the cursor infinitely.
    rows = await env.DB.prepare(`
      SELECT r.site_id AS site_id, r.day AS day,
             COALESCE(s.timezone, 'UTC') AS timezone,
             COALESCE(r.rollup_version, 0) AS rollup_version
      FROM rollup_site_daily r LEFT JOIN sites s ON s.site_id = r.site_id
      WHERE COALESCE(r.rollup_version, 0) < 3
        AND r.sess_total >= 0
        AND r.site_id || '|' || r.day > ?
      ORDER BY r.site_id, r.day LIMIT ?
    `).bind(cursor, V33_BACKFILL_DAYS_PER_RUN).all<{ site_id: string; day: string; timezone: string; rollup_version: number }>();
  } catch {
    return; // pre-0033 schema
  }

  let safeCursor = cursor;
  let hadFailure = false;

  for (const row of rows.results) {
    const key = `${row.site_id}|${row.day}`;
    const [y, m, d] = row.day.split('-').map(Number);
    let ok = true;
    if (y && m && d) {
      const span = localDaySpan(row.timezone || 'UTC', y, m - 1, d);
      const tables = tablesForSpan(span.startTs, span.endTs, existing);
      if (tables.length > 0) {
        try {
          // If this row was still < v2, populate v32 perf columns first so promoting to v3 never leaves uv_clean/friction/vitals zeroed
          if (row.rollup_version < 2) {
            const ev = eventSpan(
              tables,
              'site_id, ts, event, visitor_id, verdict, rage_count, dead_count, err_count, quick_back_count, http_status, lcp_ms, cls, inp_ms',
              row.site_id,
              span.startTs,
              span.endTs,
            );
            await env.DB.prepare(`
              UPDATE rollup_site_daily SET
                (uv_clean, uv_suspect, uv_bot, uv_crawler,
                 rage_count, dead_count, err_count, quick_back_count, hits_404,
                 lcp_sum, lcp_n, cls_sum, cls_n, inp_sum, inp_n, rollup_version) = (
                  SELECT ${PERF_COLS_SQL}, 2 FROM ${ev.sql}
                )
              WHERE site_id = ? AND day = ?
            `).bind(...ev.binds, row.site_id, row.day).run();
          }
          await env.DB.batch(hourlyRollupStmts(env.DB, tables, row.site_id, row.day, span.startTs, span.endTs, true));
          await env.DB.batch(goalAndDimRollupStmts(env.DB, tables, row.site_id, row.day, span.startTs, span.endTs));
          try {
            const vdConv = visitorDailyConvStmts(env.DB, tables, row.site_id, row.day, span.startTs, span.endTs);
            if (vdConv.length > 0) {
              await env.DB.batch([
                env.DB.prepare('UPDATE visitor_daily SET conversions = 0 WHERE site_id = ? AND day = ? AND conversions != 0')
                  .bind(row.site_id, row.day),
                ...vdConv,
              ]);
            }
          } catch { /* visitor_daily optional prior to migration 0023 */ }
          await env.DB.prepare(`
            UPDATE rollup_site_daily SET
              (sess_total, sess_clean, sess_bounces, sess_bounces_single, sess_clean_bounces,
               sess_dur_ms, sess_visit_dur_ms, sess_clean_dur_ms, rollup_version) = (
                SELECT
                  COUNT(*),
                  COALESCE(SUM(CASE WHEN s.verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0),
                  COALESCE(SUM(CASE WHEN s.is_bounce = 1 THEN 1 ELSE 0 END), 0),
                  COALESCE(SUM(CASE WHEN s.pageviews <= 1 THEN 1 ELSE 0 END), 0),
                  COALESCE(SUM(CASE WHEN s.verdict NOT IN ('bot','crawler') AND s.is_bounce = 1 THEN 1 ELSE 0 END), 0),
                  COALESCE(SUM(${sessionEngagedDurationSql('s')}), 0),
                  COALESCE(SUM(${sessionVisitDurationSql('s')}), 0),
                  COALESCE(SUM(CASE WHEN s.verdict NOT IN ('bot','crawler') THEN ${sessionEngagedDurationSql('s')} ELSE 0 END), 0),
                  3
                FROM sessions s WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?
              )
            WHERE site_id = ? AND day = ?
          `).bind(row.site_id, span.startTs, span.endTs, row.site_id, row.day).run();
        } catch (err) {
          ok = false;
          hadFailure = true;
          console.error(`rollup: 0033 backfill failed for ${row.site_id} ${row.day}`, err);
        }
      } else {
        try {
          await env.DB.prepare('UPDATE rollup_site_daily SET rollup_version = 3 WHERE site_id = ? AND day = ?')
            .bind(row.site_id, row.day).run();
        } catch (err) {
          ok = false;
          hadFailure = true;
          console.error(`rollup: 0033 backfill mark-empty failed for ${row.site_id} ${row.day}`, err);
        }
      }
    }
    if (ok && !hadFailure) safeCursor = key;
  }

  if (hadFailure) {
    if (safeCursor !== cursor) await writeSetting(env.DB, V33_BACKFILL_CURSOR, safeCursor);
    console.log(`rollup: 0033 backfill had failures; holding cursor at ${safeCursor || '(start)'}`);
    return;
  }

  if (rows.results.length < V33_BACKFILL_DAYS_PER_RUN) {
    const remaining = await env.DB
      .prepare('SELECT COUNT(*) AS n FROM rollup_site_daily WHERE COALESCE(rollup_version, 0) < 3')
      .first<{ n: number }>();
    if ((remaining?.n ?? 0) === 0) {
      await writeSetting(env.DB, V33_BACKFILL_FLAG, '1');
      console.log('rollup: 0033 v3 rollup backfill complete');
    } else {
      await writeSetting(env.DB, V33_BACKFILL_CURSOR, '');
      console.log(`rollup: 0033 backfill found ${remaining?.n} remaining < v3 rows; resetting cursor`);
    }
  } else {
    await writeSetting(env.DB, V33_BACKFILL_CURSOR, safeCursor);
    console.log(`rollup: 0033 backfill progress → ${safeCursor}`);
  }
}

const VD_CONV_BACKFILL_FLAG = 'vd_conv_backfilled_v1';
const VD_CONV_BACKFILL_CURSOR = 'vd_conv_cursor_v1';
const VD_CONV_BACKFILL_DAYS_PER_RUN = 8;

interface VdConvCursor {
  day: string;
  site_id: string;
}

function parseVdConvCursor(raw: string | null): VdConvCursor | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as Partial<VdConvCursor>;
    if (typeof obj?.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.day) && typeof obj?.site_id === 'string' && obj.site_id.length > 0) {
      return { day: obj.day, site_id: obj.site_id };
    }
  } catch { /* ignore legacy/invalid cursor and restart safely from newest day */ }
  return null;
}

/**
 * One-time, resumable backfill for `visitor_daily.conversions`:
 * - Orders **newest day first** (`ORDER BY r.day DESC, r.site_id ASC`) so hot
 *   30d windows on active sites (e.g. Hy9hdxr5) backfill immediately instead of
 *   being starved behind older months or alphabetically earlier sites.
 * - Uses a strict two-column tuple cursor `(r.day < ? OR (r.day = ? AND r.site_id > ?))`
 *   stored as JSON so variable-length `site_id` values never suffer string-concat
 *   lexicographic skew.
 * - Supports targeted single-site gentle backfill via `opts.siteId` without
 *   disturbing the global cron cursor/flag.
 */
export async function backfillVisitorDailyConvOnce(
  env: Env,
  opts?: { siteId?: string; maxDays?: number },
): Promise<{ processed: number; skipped: number; done: boolean }> {
  const targetedSite = opts?.siteId?.trim() || null;
  const budget = Math.max(1, Math.min(opts?.maxDays ?? VD_CONV_BACKFILL_DAYS_PER_RUN, 31));
  const scanLimit = Math.max(40, budget * 5);

  let cursor: VdConvCursor | null = null;
  if (!targetedSite) {
    try {
      if (await readSetting(env.DB, VD_CONV_BACKFILL_FLAG) === '1') {
        return { processed: 0, skipped: 0, done: true };
      }
      cursor = parseVdConvCursor(await readSetting(env.DB, VD_CONV_BACKFILL_CURSOR));
    } catch {
      return { processed: 0, skipped: 0, done: false };
    }
  }

  const existing = await existingEventTables(env.DB);
  let rows: { results: Array<{ site_id: string; day: string; timezone: string; conversions: number }> };
  try {
    // Probe visitor_daily existence up front so pre-0023 DBs exit quietly.
    await env.DB.prepare('SELECT conversions FROM visitor_daily LIMIT 1').first();
    if (targetedSite) {
      rows = await env.DB.prepare(`
        SELECT r.site_id AS site_id, r.day AS day,
               COALESCE(s.timezone, 'UTC') AS timezone,
               COALESCE(r.conversions, 0) AS conversions
        FROM rollup_site_daily r LEFT JOIN sites s ON s.site_id = r.site_id
        WHERE r.site_id = ? AND COALESCE(r.conversions, 0) > 0
        ORDER BY r.day DESC, r.site_id ASC LIMIT ?
      `).bind(targetedSite, scanLimit).all<{ site_id: string; day: string; timezone: string; conversions: number }>();
    } else if (cursor) {
      rows = await env.DB.prepare(`
        SELECT r.site_id AS site_id, r.day AS day,
               COALESCE(s.timezone, 'UTC') AS timezone,
               COALESCE(r.conversions, 0) AS conversions
        FROM rollup_site_daily r LEFT JOIN sites s ON s.site_id = r.site_id
        WHERE COALESCE(r.conversions, 0) > 0
          AND (r.day < ? OR (r.day = ? AND r.site_id > ?))
        ORDER BY r.day DESC, r.site_id ASC LIMIT ?
      `).bind(cursor.day, cursor.day, cursor.site_id, scanLimit)
        .all<{ site_id: string; day: string; timezone: string; conversions: number }>();
    } else {
      rows = await env.DB.prepare(`
        SELECT r.site_id AS site_id, r.day AS day,
               COALESCE(s.timezone, 'UTC') AS timezone,
               COALESCE(r.conversions, 0) AS conversions
        FROM rollup_site_daily r LEFT JOIN sites s ON s.site_id = r.site_id
        WHERE COALESCE(r.conversions, 0) > 0
        ORDER BY r.day DESC, r.site_id ASC LIMIT ?
      `).bind(scanLimit).all<{ site_id: string; day: string; timezone: string; conversions: number }>();
    }
  } catch {
    return { processed: 0, skipped: 0, done: false };
  }

  let safeCursor: VdConvCursor | null = cursor;
  let processed = 0;
  let skipped = 0;
  let hitBudget = false;
  let hadFailure = false;

  for (const row of rows.results) {
    if (processed >= budget) {
      hitBudget = true;
      break;
    }
    const nextCursor: VdConvCursor = { day: row.day, site_id: row.site_id };
    try {
      const vd = await env.DB.prepare(
        'SELECT COALESCE(SUM(conversions), 0) AS n FROM visitor_daily WHERE site_id = ? AND day = ? AND conversions > 0',
      ).bind(row.site_id, row.day).first<{ n: number }>();
      if ((vd?.n ?? 0) === row.conversions) {
        skipped++;
        if (!hadFailure) safeCursor = nextCursor;
        continue;
      }
      const [y, m, d] = row.day.split('-').map(Number);
      if (y && m && d) {
        const span = localDaySpan(row.timezone || 'UTC', y, m - 1, d);
        const tables = tablesForSpan(span.startTs, span.endTs, existing);
        if (tables.length > 0) {
          const stmts = visitorDailyConvStmts(env.DB, tables, row.site_id, row.day, span.startTs, span.endTs);
          await env.DB.batch([
            env.DB.prepare('UPDATE visitor_daily SET conversions = 0 WHERE site_id = ? AND day = ? AND conversions != 0')
              .bind(row.site_id, row.day),
            ...stmts,
          ]);
          processed++;
        }
      }
      if (!hadFailure) safeCursor = nextCursor;
    } catch (err) {
      hadFailure = true;
      console.error(`rollup: vd_conv backfill failed for ${row.site_id} ${row.day}`, err);
      break;
    }
  }

  const done = !hadFailure && !hitBudget && rows.results.length < scanLimit;
  if (targetedSite) {
    return { processed, skipped, done };
  }

  const cursorChanged = safeCursor != null
    && (!cursor || safeCursor.day !== cursor.day || safeCursor.site_id !== cursor.site_id);

  if (hadFailure) {
    if (cursorChanged) await writeSetting(env.DB, VD_CONV_BACKFILL_CURSOR, JSON.stringify(safeCursor));
    return { processed, skipped, done: false };
  }

  if (done) {
    await writeSetting(env.DB, VD_CONV_BACKFILL_FLAG, '1');
    console.log('rollup: visitor_daily.conversions backfill complete');
  } else if (cursorChanged) {
    await writeSetting(env.DB, VD_CONV_BACKFILL_CURSOR, JSON.stringify(safeCursor));
    console.log(`rollup: visitor_daily.conversions backfill progress → ${safeCursor!.day} ${safeCursor!.site_id}`);
  }
  return { processed, skipped, done };
}

/** All existing events_YYYYMM partitions. */
export async function existingEventTables(db: D1Database): Promise<Set<string>> {
  const rows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'events_[0-9][0-9][0-9][0-9][0-9][0-9]'")
    .all<{ name: string }>();
  return new Set(rows.results.map((r) => r.name));
}

/** Monthly partitions covering a UTC [start, end) span that actually exist. */
function tablesForSpan(startTs: number, endTs: number, existing: Set<string>): string[] {
  const months = new Set([monthSuffix(startTs), monthSuffix(endTs - 1)]);
  return [...months].map(eventsTableName).filter((t) => existing.has(t));
}

/** A UNION-ALL subquery over the span's partitions, scoped to one site. */
function eventSpan(tables: string[], cols: string, siteId: string, startTs: number, endTs: number):
  { sql: string; binds: unknown[] } {
  const parts = tables.map((t) => `SELECT ${cols} FROM ${t} WHERE site_id = ? AND ts >= ? AND ts < ?`);
  return { sql: `(${unionAllBalanced(parts)})`, binds: tables.flatMap(() => [siteId, startTs, endTs]) };
}

// Hot flag-tally SUM expressions over pageview rows (dc_pv, zero_pv, fake_pv,
// search_ref_pv, in column order) — shared by the rollup INSERT and the one-time
// backfill so the two can never drift. Must mirror the alerts scan exactly.
// COALESCE so a day with no matching rows stores 0 rather than NULL (the
// backfill's subquery yields a single all-NULL row when a site had no traffic).
const HOT_TALLY_SQL =
  `COALESCE(SUM(CASE WHEN event = 'pageview' AND (bot_flags & ${FLAG.DATACENTER_ASN}) != 0 THEN 1 ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event = 'pageview' AND (bot_flags & ${FLAG.ZERO_INTERACTION_NO_LEAVE}) != 0 THEN 1 ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event = 'pageview' AND (bot_flags & ${FAKE_SEARCH_MASK}) != 0 THEN 1 ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event = 'pageview' AND ${searchRefDomainSql('ref_domain')} THEN 1 ELSE 0 END), 0)`;

/** Additive 0032 per-verdict UV, friction, 404, and Core Web Vitals sums —
 *  shared between rollupSiteDay() and backfillPerfColumnsOnce().
 *  Friction & vitals match street-queries.ts / deep-queries.ts strictly by
 *  filtering to event IN ('page_leave','page_pulse'). */
const PERF_COLS_SQL =
  `COUNT(DISTINCT CASE WHEN event = 'pageview' AND verdict = 'clean' THEN visitor_id END),
   COUNT(DISTINCT CASE WHEN event = 'pageview' AND verdict = 'suspect' THEN visitor_id END),
   COUNT(DISTINCT CASE WHEN event = 'pageview' AND verdict = 'bot' THEN visitor_id END),
   COUNT(DISTINCT CASE WHEN event = 'pageview' AND verdict = 'crawler' THEN visitor_id END),
   COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') THEN COALESCE(rage_count, 0) ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') THEN COALESCE(dead_count, 0) ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') THEN COALESCE(err_count, 0) ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') THEN COALESCE(quick_back_count, 0) ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') AND (event = '404' OR http_status = 404) THEN 1 ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') AND lcp_ms > 0 AND lcp_ms < 60000 THEN lcp_ms ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') AND lcp_ms > 0 AND lcp_ms < 60000 THEN 1 ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') AND cls >= 0 AND cls < 10 THEN cls ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') AND cls >= 0 AND cls < 10 THEN 1 ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') AND inp_ms > 0 AND inp_ms < 60000 THEN inp_ms ELSE 0 END), 0),
   COALESCE(SUM(CASE WHEN event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') AND inp_ms > 0 AND inp_ms < 60000 THEN 1 ELSE 0 END), 0)`;

function hourlyRollupStmts(
  db: D1Database,
  tables: string[],
  siteId: string,
  day: string,
  startTs: number,
  endTs: number,
  withRevenue = true,
): D1PreparedStatement[] {
  const cols = withRevenue
    ? 'site_id, ts, event, visitor_id, verdict, revenue_usd'
    : 'site_id, ts, event, visitor_id, verdict';
  const parts = tables.map(
    (tb) => `SELECT ${cols} FROM ${tb} WHERE site_id = ? AND ts >= ? AND ts < ?`,
  );
  const binds = tables.flatMap(() => [siteId, startTs, endTs]);
  if (!withRevenue) {
    return [
      db.prepare('DELETE FROM rollup_site_hourly WHERE site_id = ? AND day = ?').bind(siteId, day),
      db.prepare(`
        INSERT OR REPLACE INTO rollup_site_hourly
          (site_id, day, hour, visitors, pageviews, conversions, bots)
        SELECT site_id, ?,
          MIN(23, MAX(0, CAST(((ts - ?) / 3600000) AS INTEGER))) AS hour,
          COUNT(DISTINCT CASE WHEN event = 'pageview' AND verdict NOT IN ('bot','crawler') THEN visitor_id END),
          COALESCE(SUM(CASE WHEN event = 'pageview' AND verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0),
          COALESCE(SUM(CASE WHEN event NOT IN (${RESERVED_EVENTS_SQL}) AND verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0),
          COALESCE(SUM(CASE WHEN event = 'pageview' AND verdict IN ('bot','crawler') THEN 1 ELSE 0 END), 0)
        FROM (${unionAllBalanced(parts)})
        GROUP BY site_id, hour
      `).bind(day, startTs, ...binds),
    ];
  }
  return [
    db.prepare('DELETE FROM rollup_site_hourly WHERE site_id = ? AND day = ?').bind(siteId, day),
    db.prepare(`
      INSERT OR REPLACE INTO rollup_site_hourly
        (site_id, day, hour, visitors, pageviews, conversions, bots, revenue_usd)
      SELECT site_id, ?,
        MIN(23, MAX(0, CAST(((ts - ?) / 3600000) AS INTEGER))) AS hour,
        COUNT(DISTINCT CASE WHEN event = 'pageview' AND verdict NOT IN ('bot','crawler') THEN visitor_id END),
        COALESCE(SUM(CASE WHEN event = 'pageview' AND verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN event NOT IN (${RESERVED_EVENTS_SQL}) AND verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN event = 'pageview' AND verdict IN ('bot','crawler') THEN 1 ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') AND (event NOT IN (${RESERVED_EVENTS_SQL}) OR revenue_usd IS NOT NULL) THEN COALESCE(revenue_usd, 0) ELSE 0 END), 0)
      FROM (${unionAllBalanced(parts)})
      GROUP BY site_id, hour
    `).bind(day, startTs, ...binds),
  ];
}

/**
 * Populate `rollup_goal_daily` + `rollup_dim_daily` (7 low-cardinality pageview
 * dims) for one `(site_id, day)` in a single compact batch.
 * Uses `WITH pv AS MATERIALIZED` so the day's pageviews are read ONLY ONCE
 * across all 7 dimensions.
 */
function goalAndDimRollupStmts(
  db: D1Database,
  tables: string[],
  siteId: string,
  day: string,
  startTs: number,
  endTs: number,
): D1PreparedStatement[] {
  const goalParts = tables.map(
    (tb) => `SELECT event, visitor_id, verdict, revenue_usd FROM ${tb} WHERE site_id = ? AND event NOT IN (${RESERVED_EVENTS_SQL}) AND ts >= ? AND ts < ?`,
  );
  const goalBinds = tables.flatMap(() => [siteId, startTs, endTs]);

  const pvParts = tables.map(
    (tb) => `SELECT visitor_id, verdict, country, device_type, browser, os, screen_w, bot_category FROM ${tb} WHERE site_id = ? AND event = 'pageview' AND ts >= ? AND ts < ?`,
  );
  const pvBinds = tables.flatMap(() => [siteId, startTs, endTs]);

  const sizeExpr = `CASE
    WHEN screen_w IS NULL OR screen_w = 0 THEN '(unknown)'
    WHEN screen_w < 576 THEN 'Mobile (< 576px)'
    WHEN screen_w < 992 THEN 'Tablet (576–991px)'
    WHEN screen_w < 1440 THEN 'Laptop (992–1439px)'
    ELSE 'Desktop (≥ 1440px)' END`;

  const pvUnionSql = unionAllBalanced(pvParts);

  return [
    db.prepare('DELETE FROM rollup_goal_daily WHERE site_id = ? AND day = ?').bind(siteId, day),
    db.prepare(`
      INSERT OR REPLACE INTO rollup_goal_daily
        (site_id, day, event, count, uv, count_clean, revenue_usd)
      SELECT ?, ?, event,
        COUNT(*),
        COUNT(DISTINCT visitor_id),
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN COALESCE(revenue_usd, 0) ELSE 0 END), 0)
      FROM (${unionAllBalanced(goalParts)})
      GROUP BY event
    `).bind(siteId, day, ...goalBinds),
    db.prepare('DELETE FROM rollup_dim_daily WHERE site_id = ? AND day = ?').bind(siteId, day),
    // Split 7 dimensions into 4 + 3 arms so every compound SELECT stays strictly
    // within Cloudflare D1's SQLITE_MAX_COMPOUND_SELECT = 5 compile-time limit.
    db.prepare(`
      WITH pv AS MATERIALIZED (${pvUnionSql})
      INSERT OR REPLACE INTO rollup_dim_daily (site_id, day, dim, value, pv, uv, pv_clean)
      SELECT ?, ?, 'country', COALESCE(NULLIF(country, ''), '(unknown)'),
        COUNT(*), COUNT(DISTINCT visitor_id),
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0)
      FROM pv GROUP BY COALESCE(NULLIF(country, ''), '(unknown)')
      UNION ALL
      SELECT ?, ?, 'device', COALESCE(NULLIF(device_type, ''), '(unknown)'),
        COUNT(*), COUNT(DISTINCT visitor_id),
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0)
      FROM pv GROUP BY COALESCE(NULLIF(device_type, ''), '(unknown)')
      UNION ALL
      SELECT ?, ?, 'browser', COALESCE(NULLIF(browser, ''), '(unknown)'),
        COUNT(*), COUNT(DISTINCT visitor_id),
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0)
      FROM pv GROUP BY COALESCE(NULLIF(browser, ''), '(unknown)')
      UNION ALL
      SELECT ?, ?, 'os', COALESCE(NULLIF(os, ''), '(unknown)'),
        COUNT(*), COUNT(DISTINCT visitor_id),
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0)
      FROM pv GROUP BY COALESCE(NULLIF(os, ''), '(unknown)')
    `).bind(
      ...pvBinds,
      siteId, day,
      siteId, day,
      siteId, day,
      siteId, day,
    ),
    db.prepare(`
      WITH pv AS MATERIALIZED (${pvUnionSql})
      INSERT OR REPLACE INTO rollup_dim_daily (site_id, day, dim, value, pv, uv, pv_clean)
      SELECT ?, ?, 'size', ${sizeExpr},
        COUNT(*), COUNT(DISTINCT visitor_id),
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0)
      FROM pv GROUP BY ${sizeExpr}
      UNION ALL
      SELECT ?, ?, 'bot_category', bot_category,
        COUNT(*), COUNT(DISTINCT visitor_id),
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0)
      FROM pv WHERE bot_category IS NOT NULL AND bot_category != '' GROUP BY bot_category
      UNION ALL
      SELECT ?, ?, 'ai_crawler', COALESCE(NULLIF(bot_category, ''), 'crawler'),
        COUNT(*), COUNT(DISTINCT visitor_id),
        COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0)
      FROM pv WHERE (bot_category IS NOT NULL AND bot_category != '') OR verdict = 'crawler'
      GROUP BY COALESCE(NULLIF(bot_category, ''), 'crawler')
    `).bind(
      ...pvBinds,
      siteId, day,
      siteId, day,
      siteId, day,
    ),
  ];
}

/**
 * Exact per-visitor non-bot/crawler custom-event conversion upsert for
 * `visitor_daily(site_id, day, visitor_id)`. Matches `rollup_site_daily.conversions`
 * and `retentionCohorts`'s `conv_v` definition bit-for-bit (including midnight-
 * crossing conversions where the session started on the previous local day).
 * Uses `unionAllBalanced()` so compound SELECT stays <= D1's 5-term cap.
 */
export function visitorDailyConvStmts(
  db: D1Database,
  tables: string[],
  siteId: string,
  day: string,
  startTs: number,
  endTs: number,
): D1PreparedStatement[] {
  if (tables.length === 0) return [];
  const convParts = tables.map((t) =>
    `SELECT visitor_id FROM ${t} WHERE site_id = ? AND ts >= ? AND ts < ? AND verdict NOT IN ('bot','crawler') AND event NOT IN (${RESERVED_EVENTS_SQL})`,
  );
  const convBinds = tables.flatMap(() => [siteId, startTs, endTs]);
  return [
    db.prepare(`
      INSERT INTO visitor_daily
        (site_id, day, visitor_id, channel, entry_page, sessions, pageviews, conversions)
      SELECT ?, ?, visitor_id, NULL, NULL, 0, 0, COUNT(*)
      FROM (${unionAllBalanced(convParts)})
      GROUP BY visitor_id
      ON CONFLICT(site_id, day, visitor_id) DO UPDATE SET conversions = excluded.conversions
    `).bind(siteId, day, ...convBinds),
  ];
}

/** Row-value UPDATE that fills rollup_site_daily's four per-verdict engaged-
 *  pageview columns for one (site, day) in a single events↔sessions scan. Used
 *  by the hourly rollup and the one-time backfill. */
function engagedUpdate(db: D1Database, tables: string[], siteId: string, startTs: number, endTs: number, day: string): D1PreparedStatement {
  const parts = tables.map((tb) =>
    `SELECT site_id, session_id, verdict FROM ${tb} WHERE site_id = ? AND event = 'pageview' AND ts >= ? AND ts < ?`);
  const binds = tables.flatMap(() => [siteId, startTs, endTs]);
  return db.prepare(`
    UPDATE rollup_site_daily SET
      (clean_eng_pv, suspect_eng_pv, bot_eng_pv, crawler_eng_pv) = (
        SELECT
          COALESCE(SUM(CASE WHEN e.verdict = 'clean'   THEN 1 ELSE 0 END), 0),
          COALESCE(SUM(CASE WHEN e.verdict = 'suspect' THEN 1 ELSE 0 END), 0),
          COALESCE(SUM(CASE WHEN e.verdict = 'bot'     THEN 1 ELSE 0 END), 0),
          COALESCE(SUM(CASE WHEN e.verdict = 'crawler' THEN 1 ELSE 0 END), 0)
        FROM (${unionAllBalanced(parts)}) e
        JOIN sessions s ON s.site_id = e.site_id AND s.session_id = e.session_id
        -- pointer/keyboard, not "the page moved". had_interaction folded a
        -- programmatic scroll in with real input, which is free for a headless
        -- scraper — it made the ad-guard false-positive estimate measure how
        -- many blocked bots scrolled. Rows written before the split have
        -- had_pointer NULL and keep the old meaning rather than silently
        -- reading as "not engaged", which would understate the estimate.
        WHERE COALESCE(s.had_pointer, s.had_interaction) = 1
      )
    WHERE site_id = ? AND day = ?
  `).bind(...binds, siteId, day);
}

export async function rollupSiteDay(
  db: D1Database, siteId: string, day: string, startTs: number, endTs: number, existing: Set<string>,
  idleCutoff = 0,
  now = Date.now(),
): Promise<void> {
  const tables = tablesForSpan(startTs, endTs, existing);
  if (tables.length === 0) return; // no events partition for this day yet

  // --- Batch 1: session-layer behavioral flag (§6.2 0x0040, §6.3) ----------
  // Run outside the main rollup batch to keep each D1 write-lock short so
  // concurrent dashboard reads are not blocked into 503s.
  const flagStmts: D1PreparedStatement[] = [];
  for (const tbl of tables) {
    flagStmts.push(db.prepare(`
      UPDATE ${tbl} SET bot_flags = bot_flags | ${FLAG.ZERO_INTERACTION_NO_LEAVE}
      WHERE site_id = ? AND event = 'pageview' AND ts >= ? AND ts < ?
        AND (bot_flags & ${FLAG.ZERO_INTERACTION_NO_LEAVE}) = 0
        AND verdict != 'crawler'
        AND session_id IN (
          SELECT session_id FROM sessions s
          WHERE s.site_id = ?
            AND s.started_at >= ? AND s.started_at < ?
            AND COALESCE(s.had_pointer, s.had_interaction) = 0
            AND COALESCE(s.duration_ms, 0) = 0
            AND COALESCE(s.last_pageview_at, s.started_at) < ?
        )
    `).bind(siteId, startTs, endTs, siteId, startTs - SESSION_MAX_SPAN_MS, endTs, idleCutoff));
  }
  if (flagStmts.length > 0) await db.batch(flagStmts);

  const stmts: D1PreparedStatement[] = [];

  // Atomically clear prior rollup rows for this (site, day) inside the same
  // D1 batch transaction before re-inserting, so timezone updates or days whose
  // page/source set shrunk never leave zombie rows behind.
  stmts.push(
    db.prepare('DELETE FROM rollup_page_daily WHERE site_id = ? AND day = ?').bind(siteId, day),
    db.prepare('DELETE FROM rollup_source_daily WHERE site_id = ? AND day = ?').bind(siteId, day),
    db.prepare('DELETE FROM rollup_site_daily WHERE site_id = ? AND day = ?').bind(siteId, day),
  );

  // --- rollup_page_daily ---------------------------------------------------
  const pageParts = tables.map(
    (t) => `SELECT site_id, event, visitor_id, session_id, verdict, hostname, path, duration_ms FROM ${t} WHERE site_id = ? AND event IN ('pageview','page_leave','page_pulse') AND ts >= ? AND ts < ?`,
  );
  const pageBinds = tables.flatMap(() => [siteId, startTs, endTs]);
  stmts.push(db.prepare(`
    INSERT OR REPLACE INTO rollup_page_daily
      (site_id, day, hostname, path, pv, uv, sessions, bounces, total_duration_ms, pv_clean, uv_clean)
    SELECT site_id, ?, hostname, path,
      SUM(event = 'pageview'),
      COUNT(DISTINCT CASE WHEN event = 'pageview' THEN visitor_id END),
      COUNT(DISTINCT CASE WHEN event = 'pageview' THEN session_id END),
      0,
      SUM(CASE WHEN event IN ('page_leave','page_pulse') THEN COALESCE(duration_ms, 0) ELSE 0 END),
      SUM(event = 'pageview' AND verdict NOT IN ('bot','crawler')),
      COUNT(DISTINCT CASE WHEN event = 'pageview' AND verdict NOT IN ('bot','crawler') THEN visitor_id END)
    FROM (${unionAllBalanced(pageParts)})
    GROUP BY site_id, hostname, path
  `).bind(day, ...pageBinds));

  // bounces: session-level, attributed to (hostname, entry_page); scoped to
  // this site + local day. Match hostname strictly — a NULL entry_host (only
  // possible for legacy pre-0003 sessions) is NOT matched to every hostname
  // row, which would double-count a shared path across hostnames.
  //
  // Counted ONCE for the whole day and joined, not once per page row. As a
  // correlated subquery this was O(pages x sessions): the plan showed a
  // CORRELATED SCALAR SUBQUERY re-scanning the day's sessions for every row of
  // rollup_page_daily, which on production measured 436k rows read per run and
  // 61% of all database time. The aggregate below is materialised once
  // (MATERIALIZE b in the plan), making it O(sessions + pages).
  //
  // Rows with no bounce keep the 0 written by the INSERT OR REPLACE above —
  // which runs first in the same batch and rewrites every (hostname, path)
  // that has events in the window — so the join needs no zeroing pass.
  const bounceIdx = stmts.length;
  stmts.push(db.prepare(`
    UPDATE rollup_page_daily SET bounces = b.n
    FROM (
      SELECT entry_host AS h, entry_page AS p, COUNT(*) AS n
      FROM sessions
      WHERE site_id = ? AND is_bounce = 1 AND started_at >= ? AND started_at < ?
      GROUP BY entry_host, entry_page
    ) AS b
    WHERE rollup_page_daily.site_id = ? AND rollup_page_daily.day = ?
      AND rollup_page_daily.hostname = b.h AND rollup_page_daily.path = b.p
  `).bind(siteId, startTs, endTs, siteId, day));

  // --- rollup_source_daily (from sessions) ---------------------------------
  stmts.push(db.prepare(`
    INSERT OR REPLACE INTO rollup_source_daily
      (site_id, day, source, medium, campaign, pv, uv, sessions, conversions, revenue_usd, pv_clean, uv_clean)
    SELECT site_id, ?,
      COALESCE(source, '(direct)'), COALESCE(medium, ''), COALESCE(campaign, ''),
      SUM(pageviews),
      COUNT(DISTINCT visitor_id),
      COUNT(*),
      0, 0,
      SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN pageviews ELSE 0 END),
      COUNT(DISTINCT CASE WHEN verdict NOT IN ('bot','crawler') THEN visitor_id END)
    FROM sessions
    WHERE site_id = ? AND started_at >= ? AND started_at < ?
    GROUP BY site_id, COALESCE(source, '(direct)'), COALESCE(medium, ''), COALESCE(campaign, '')
  `).bind(day, siteId, startTs, endTs));

  // --- rollup_site_daily ---------------------------------------------------
  const siteEv = eventSpan(
    tables,
    'site_id, event, visitor_id, session_id, verdict, revenue_usd, bot_flags, ref_domain, rage_count, dead_count, err_count, quick_back_count, http_status, lcp_ms, cls, inp_ms',
    siteId,
    startTs,
    endTs,
  );
  stmts.push(db.prepare(`
    INSERT OR REPLACE INTO rollup_site_daily
      (site_id, day, pv, uv, sessions, bounce_rate, avg_duration_ms, visit_duration_ms,
       bot_count, suspect_count, crawler_count, clean_count, conversions, revenue_usd,
       dc_pv, zero_pv, fake_pv, search_ref_pv,
       uv_clean, uv_suspect, uv_bot, uv_crawler,
       rage_count, dead_count, err_count, quick_back_count, hits_404,
       lcp_sum, lcp_n, cls_sum, cls_n, inp_sum, inp_n, rollup_version)
    SELECT site_id, ?,
      SUM(event = 'pageview'),
      COUNT(DISTINCT CASE WHEN event = 'pageview' THEN visitor_id END),
      COUNT(DISTINCT CASE WHEN event = 'pageview' THEN session_id END),
      NULL, NULL, NULL,
      SUM(event = 'pageview' AND verdict = 'bot'),
      SUM(event = 'pageview' AND verdict = 'suspect'),
      SUM(event = 'pageview' AND verdict = 'crawler'),
      SUM(event = 'pageview' AND verdict = 'clean'),
      -- conversions/revenue: custom (goal) events from non-bot/crawler traffic
      SUM(CASE WHEN event NOT IN (${RESERVED_EVENTS_SQL}) AND verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END),
      COALESCE(SUM(CASE WHEN verdict NOT IN ('bot','crawler') THEN revenue_usd ELSE 0 END), 0),
      -- hot flag tallies (shared HOT_TALLY_SQL — mirrors the alerts scan). bot_flags
      -- already carries the zero-interaction bit set earlier in this same batch.
      ${HOT_TALLY_SQL},
      ${PERF_COLS_SQL},
      2
    FROM ${siteEv.sql}
    GROUP BY site_id
  `).bind(day, ...siteEv.binds));

  // per-verdict engaged pageviews (session had a real interaction) — powers the
  // adguard fp_rate without the per-period events↔sessions JOIN on dashboard
  // load. INSERT OR REPLACE above reset these to 0; recompute them here (runs
  // after, in the same ordered batch).
  stmts.push(engagedUpdate(db, tables, siteId, startTs, endTs, day));

  // session-derived metrics (bounce rate §9.3, avg dwell). Two bounce rates:
  // GA4 engagement-based (is_bounce) and single-page (UA/Plausible style).
  // All four come from the same day of sessions, so they are computed in ONE
  // pass with a row-value assignment (the same form the hot-tally update above
  // uses) instead of four separate scalar subqueries each re-scanning the day.
  stmts.push(db.prepare(`
    UPDATE rollup_site_daily SET
      (bounce_rate, bounce_rate_single, avg_duration_ms, visit_duration_ms) = (
        SELECT
          ROUND(AVG(CASE WHEN s.is_bounce = 1 THEN 1.0 ELSE 0.0 END), 4),
          ROUND(AVG(CASE WHEN s.pageviews <= 1 THEN 1.0 ELSE 0.0 END), 4),
          CAST(AVG(${sessionEngagedDurationSql('s')}) AS INTEGER),
          -- Unified visit duration: combines active dwell with bounded
          -- pageview + exit-page activity span (single-page visits no longer
          -- collapse to 0 and visit_duration_ms >= avg_duration_ms holds).
          CAST(AVG(${sessionVisitDurationSql('s')}) AS INTEGER)
        FROM sessions s WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?
      )
    WHERE site_id = ? AND day = ?
  `).bind(siteId, startTs, endTs, siteId, day));

  try {
    await db.batch(stmts);
  } catch (err) {
    // The bounce update uses UPDATE ... FROM (SQLite >= 3.33). D1 is well past
    // that, but a batch failure here would cost a site its entire rollup for
    // the day, so rather than risk that on a parser difference we retry once
    // with the universally-supported correlated form. Every statement in the
    // batch is idempotent (INSERT OR REPLACE / flag-guarded UPDATEs), so the
    // retry is also the right response to a transient D1 error.
    console.error(`rollup ${siteId} ${day}: batch failed, retrying with the legacy bounce update`, err);
    stmts[bounceIdx] = db.prepare(`
      UPDATE rollup_page_daily SET bounces = (
        SELECT COUNT(*) FROM sessions s
        WHERE s.site_id = rollup_page_daily.site_id
          AND s.entry_page = rollup_page_daily.path
          AND s.entry_host = rollup_page_daily.hostname
          AND s.is_bounce = 1
          AND s.started_at >= ? AND s.started_at < ?
      )
      WHERE site_id = ? AND day = ?
    `).bind(startTs, endTs, siteId, day);
    await db.batch(stmts);
  }

  // --- Batch 3: rollup_site_hourly (0032 + 0033 revenue_usd) ---------------
  let hourlyWithRevOk = false;
  try {
    await db.batch(hourlyRollupStmts(db, tables, siteId, day, startTs, endTs, true));
    hourlyWithRevOk = true;
  } catch {
    try {
      await db.batch(hourlyRollupStmts(db, tables, siteId, day, startTs, endTs, false));
    } catch { /* table optional prior to migration 0032 */ }
  }

  // --- Batch 4: rollup_goal_daily + rollup_dim_daily + v3 publish (0033) ---
  // Only promote rollup_version = 3 and hourly_settled_until_ts ONCE hourly,
  // goal, dim, and exact session sums ALL succeed — prevents readers from ever
  // observing partial v3 tables on a transient failure or pre-0033 DB.
  if (hourlyWithRevOk) {
    try {
      await db.batch(goalAndDimRollupStmts(db, tables, siteId, day, startTs, endTs));
      // Compute settled-hour watermark ONLY for an in-progress 24h non-DST day
      // with >=2 min settle buffer past the completed hour boundary.
      let settledUntilTs = 0;
      if (endTs - startTs === 86_400_000 && now > startTs && now < endTs) {
        const settledHours = Math.floor((now - 120_000 - startTs) / 3_600_000);
        if (settledHours >= 1 && settledHours <= 23) {
          settledUntilTs = startTs + settledHours * 3_600_000;
        }
      }
      await db.prepare(`
        UPDATE rollup_site_daily SET
          (sess_total, sess_clean, sess_bounces, sess_bounces_single, sess_clean_bounces,
           sess_dur_ms, sess_visit_dur_ms, sess_clean_dur_ms,
           hourly_settled_until_ts, rollup_version) = (
            SELECT
              COUNT(*),
              COALESCE(SUM(CASE WHEN s.verdict NOT IN ('bot','crawler') THEN 1 ELSE 0 END), 0),
              COALESCE(SUM(CASE WHEN s.is_bounce = 1 THEN 1 ELSE 0 END), 0),
              COALESCE(SUM(CASE WHEN s.pageviews <= 1 THEN 1 ELSE 0 END), 0),
              COALESCE(SUM(CASE WHEN s.verdict NOT IN ('bot','crawler') AND s.is_bounce = 1 THEN 1 ELSE 0 END), 0),
              COALESCE(SUM(${sessionEngagedDurationSql('s')}), 0),
              COALESCE(SUM(${sessionVisitDurationSql('s')}), 0),
              COALESCE(SUM(CASE WHEN s.verdict NOT IN ('bot','crawler') THEN ${sessionEngagedDurationSql('s')} ELSE 0 END), 0),
              ?,
              3
            FROM sessions s WHERE s.site_id = ? AND s.started_at >= ? AND s.started_at < ?
          )
        WHERE site_id = ? AND day = ?
      `).bind(settledUntilTs, siteId, startTs, endTs, siteId, day).run();
    } catch { /* tables/columns optional prior to migration 0033 */ }
  }

  // --- Batch 5: visitor_daily (migration 0023): clean daily visitor activity + conversions ---
  try {
    await db.batch([
      db.prepare('DELETE FROM visitor_daily WHERE site_id = ? AND day = ?').bind(siteId, day),
      db.prepare(`
        INSERT OR REPLACE INTO visitor_daily
          (site_id, day, visitor_id, channel, entry_page, sessions, pageviews, conversions)
        SELECT site_id, ?, visitor_id,
          MIN(channel),
          MIN(entry_page),
          COUNT(*),
          COALESCE(SUM(pageviews), 0),
          0
        FROM sessions
        WHERE site_id = ? AND started_at >= ? AND started_at < ?
          AND verdict NOT IN ('bot','crawler')
        GROUP BY site_id, visitor_id
      `).bind(day, siteId, startTs, endTs),
      ...visitorDailyConvStmts(db, tables, siteId, day, startTs, endTs),
    ]);
  } catch { /* table optional prior to migration 0023 */ }
}
