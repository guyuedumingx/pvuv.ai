/**
 * Timezone helpers for analytics aggregation (PROJECT_PLAN.md §9).
 *
 * Analytics are bucketed by each site's LOCAL calendar day. Unique-visitor
 * counts cannot be re-bucketed into a different timezone after the fact
 * (distinct counts don't decompose), so the site's timezone is fixed at
 * creation and every daily rollup is keyed on that timezone's calendar day.
 *
 * All functions use the platform Intl database (IANA zones), so DST and
 * half-hour/45-min offsets are handled correctly.
 */

const DAY_MS = 86400e3;

/** Normalize an optional/unknown timezone string to a valid IANA zone (fallback UTC). */
export function safeTimezone(tz?: string | null): string {
  return tz && isValidTimezone(tz) ? tz : 'UTC';
}

/** Offset (ms) of a timezone at a given instant: local wall-clock − UTC. */
export function tzOffsetMs(instant: number, tz: string): number {
  const zone = safeTimezone(tz);
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', // force 00–23 so midnight is never "24"
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    // `hourCycle` is valid at runtime but missing from the pinned TS lib
  } as Intl.DateTimeFormatOptions);
  const p: Record<string, string> = {};
  for (const part of dtf.formatToParts(new Date(instant))) p[part.type] = part.value;
  let hour = parseInt(p.hour, 10);
  if (hour === 24) hour = 0; // defensive: some ICU builds still emit 24 at midnight
  const asUTC = Date.UTC(+p.year, +p.month - 1, +p.day, hour, +p.minute, +p.second);
  return asUTC - instant;
}

/** Local calendar Y / M(0-based) / D of an instant, in tz. */
export function localYMD(instant: number, tz: string): { y: number; m0: number; d: number } {
  const zone = safeTimezone(tz);
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const p: Record<string, string> = {};
  for (const part of dtf.formatToParts(new Date(instant))) p[part.type] = part.value;
  return { y: +p.year, m0: +p.month - 1, d: +p.day };
}

/** Local hour-of-day (0–23) of an instant in tz (ICU-safe: normalizes 24 → 0). */
export function localHour(instant: number, tz: string): number {
  const zone = safeTimezone(tz);
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hour: '2-digit', hourCycle: 'h23',
    } as Intl.DateTimeFormatOptions);
    const part = dtf.formatToParts(new Date(instant)).find((x) => x.type === 'hour');
    const h = part ? parseInt(part.value, 10) : NaN;
    if (!Number.isFinite(h)) return new Date(instant).getUTCHours();
    return h === 24 ? 0 : ((h % 24) + 24) % 24;
  } catch {
    return new Date(instant).getUTCHours();
  }
}

/** Strictly parse a YYYY-MM-DD calendar date string. */
export function parseDayStr(day: string): { y: number; m0: number; d: number } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const [y, m, d] = day.split('-').map(Number);
  if (!y || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return { y, m0: m - 1, d };
}

/** UTC instant of local midnight (00:00) for calendar day (y, m0, d) in tz. */
export function localMidnightUtc(tz: string, y: number, m0: number, d: number): number {
  const guess = Date.UTC(y, m0, d);
  const off = tzOffsetMs(guess, tz);
  let t = guess - off;
  const off2 = tzOffsetMs(t, tz); // refine across a DST transition
  if (off2 !== off) t = guess - off2;
  return t;
}

export function dayStr(y: number, m0: number, d: number): string {
  return `${y}-${String(m0 + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Shift a calendar day by whole days (calendar-safe, no DST drift). */
export function addDays(y: number, m0: number, d: number, delta: number): { y: number; m0: number; d: number } {
  const dt = new Date(Date.UTC(y, m0, d) + delta * DAY_MS);
  return { y: dt.getUTCFullYear(), m0: dt.getUTCMonth(), d: dt.getUTCDate() };
}

/** Weekday of a calendar date, Monday = 0. */
export function weekdayMon0(y: number, m0: number, d: number): number {
  return (new Date(Date.UTC(y, m0, d)).getUTCDay() + 6) % 7;
}

export interface LocalDaySpan {
  day: string;
  startTs: number;
  endTs: number;
}

/** UTC [start, end) span of a site-local calendar day, plus its day string. */
export function localDaySpan(tz: string, y: number, m0: number, d: number): LocalDaySpan {
  const zone = safeTimezone(tz);
  const next = addDays(y, m0, d, 1);
  return {
    day: dayStr(y, m0, d),
    startTs: localMidnightUtc(zone, y, m0, d),
    endTs: localMidnightUtc(zone, next.y, next.m0, next.d),
  };
}

/** Enumerate exact DST-aware local day spans for inclusive YYYY-MM-DD range [startDay, endDay]. */
export function localDaySpansInRange(tz: string, startDay: string, endDay: string, maxDays = 735): LocalDaySpan[] {
  const s = parseDayStr(startDay);
  const e = parseDayStr(endDay);
  if (!s || !e || startDay > endDay) return [];
  const zone = safeTimezone(tz);
  const out: LocalDaySpan[] = [];
  let cur = s;
  for (let i = 0; i < maxDays; i++) {
    const span = localDaySpan(zone, cur.y, cur.m0, cur.d);
    out.push(span);
    if (span.day >= endDay) break;
    cur = addDays(cur.y, cur.m0, cur.d, 1);
  }
  return out;
}

/** Validate an IANA timezone id (e.g. "Asia/Shanghai", "UTC"). */
export function isValidTimezone(tz: string): boolean {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
