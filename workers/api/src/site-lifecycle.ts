/**
 * 3-state site lifecycle helpers (`active` | `sandbox` | `parked`).
 *
 * Strictly orthogonal to `sites.status` / `sites.deleted_at` (the recycle bin):
 * both `sandbox` and `parked` sites continue 100% normal event ingestion,
 * consumer processing, hourly rollups, and analytics queries, while being
 * collapsed/hidden by default in two dedicated sections in the console UI.
 */

import { ApiError } from './queries';

export const SITE_LIFECYCLE_STATUSES = ['active', 'sandbox', 'parked'] as const;
export type SiteLifecycleStatus = (typeof SITE_LIFECYCLE_STATUSES)[number];
export type SiteLifecycleFilter = 'all' | SiteLifecycleStatus;

const LIFECYCLE_SET = new Set<string>(SITE_LIFECYCLE_STATUSES);

export interface SiteLifecycleRowLike {
  lifecycle_status?: string | null;
  status_changed_at?: number | null;
  parked?: number | boolean | null;
  parked_at?: number | null;
}

export interface SiteLifecycleFields {
  lifecycle_status: SiteLifecycleStatus;
  status_changed_at: number | null;
  parked: boolean;
  parked_at: number | null;
  sandboxed: boolean;
}

export interface SiteLifecycleUpdateResult extends SiteLifecycleFields {
  ok: true;
  site_id: string;
  name: string;
  domains: string[];
  timezone: string;
  previous_status: SiteLifecycleStatus;
  changed: boolean;
}

export function normalizeSiteLifecycle(row: SiteLifecycleRowLike): SiteLifecycleFields {
  const raw = typeof row.lifecycle_status === 'string' ? row.lifecycle_status.trim().toLowerCase() : '';
  let lifecycle_status: SiteLifecycleStatus;
  if (LIFECYCLE_SET.has(raw)) {
    lifecycle_status = raw as SiteLifecycleStatus;
  } else {
    lifecycle_status = row.parked ? 'parked' : 'active';
  }

  let status_changed_at: number | null = null;
  if (lifecycle_status !== 'active') {
    if (typeof row.status_changed_at === 'number' && Number.isFinite(row.status_changed_at)) {
      status_changed_at = row.status_changed_at;
    } else if (lifecycle_status === 'parked' && typeof row.parked_at === 'number' && Number.isFinite(row.parked_at)) {
      status_changed_at = row.parked_at;
    }
  }

  const parked = lifecycle_status === 'parked';
  const sandboxed = lifecycle_status === 'sandbox';

  return {
    lifecycle_status,
    status_changed_at,
    parked,
    parked_at: parked ? status_changed_at : null,
    sandboxed,
  };
}

export function parseIncludeParked(raw: unknown, defaultValue = true): boolean {
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  const s = String(raw).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  return defaultValue;
}

export function parseLifecycleFilter(raw: unknown): SiteLifecycleFilter {
  if (raw === undefined || raw === null || raw === '') return 'all';
  const s = String(raw).trim().toLowerCase();
  if (s === 'all') return 'all';
  if (LIFECYCLE_SET.has(s)) return s as SiteLifecycleStatus;
  throw new ApiError(400, "invalid lifecycle_status filter: expected 'all', 'active', 'sandbox', or 'parked'");
}

/**
 * Build SQL WHERE clauses + binds for filtering sites by lifecycle_status
 * (plus backward-compatible `include_parked=false` when lifecycle_status='all').
 */
export function buildLifecycleWhereClause(opts: {
  lifecycleStatus?: unknown;
  includeParked?: unknown;
  alias?: string;
}): { clauses: string[]; binds: unknown[] } {
  const prefix = opts.alias ? `${opts.alias}.` : '';
  const filter = parseLifecycleFilter(opts.lifecycleStatus);
  const clauses: string[] = [];
  const binds: unknown[] = [];

  if (filter !== 'all') {
    clauses.push(`COALESCE(${prefix}lifecycle_status, CASE WHEN COALESCE(${prefix}parked, 0) = 1 THEN 'parked' ELSE 'active' END) = ?`);
    binds.push(filter);
  } else if (!parseIncludeParked(opts.includeParked, true)) {
    clauses.push(`COALESCE(${prefix}lifecycle_status, CASE WHEN COALESCE(${prefix}parked, 0) = 1 THEN 'parked' ELSE 'active' END) != 'parked'`);
  }

  return { clauses, binds };
}

/**
 * Parse desired `SiteLifecycleStatus` from REST/MCP input body.
 * Accepts `{ lifecycle_status: 'active' | 'sandbox' | 'parked' }`,
 * `{ status: 'active' | 'sandbox' | 'parked' }`, or legacy boolean `{ parked: true | false }`.
 */
export function parseLifecycleTarget(
  input: Record<string, unknown>,
  defaultWhenEmpty?: SiteLifecycleStatus,
): SiteLifecycleStatus {
  const parsedValues: SiteLifecycleStatus[] = [];

  for (const field of ['lifecycle_status', 'status'] as const) {
    if (input[field] !== undefined && input[field] !== null) {
      const val = String(input[field]).trim().toLowerCase();
      if (LIFECYCLE_SET.has(val)) {
        parsedValues.push(val as SiteLifecycleStatus);
      } else {
        throw new ApiError(400, `invalid '${field}': expected 'active', 'sandbox', or 'parked'`);
      }
    }
  }

  if (input.parked !== undefined && input.parked !== null) {
    if (typeof input.parked === 'boolean') {
      parsedValues.push(input.parked ? 'parked' : 'active');
    } else if (input.parked === 0 || input.parked === 1) {
      parsedValues.push(input.parked === 1 ? 'parked' : 'active');
    } else {
      throw new ApiError(400, "invalid 'parked' value: expected boolean");
    }
  }

  if (parsedValues.length === 0) {
    if (defaultWhenEmpty !== undefined) return defaultWhenEmpty;
    throw new ApiError(400, "lifecycle_status / status ('active' | 'sandbox' | 'parked') is required");
  }

  const target = parsedValues[0];
  for (const v of parsedValues) {
    if (v !== target) {
      throw new ApiError(400, 'conflicting lifecycle fields: status/lifecycle_status and parked disagree');
    }
  }
  return target;
}

function parseDomainsSafe(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Set a site's lifecycle status (`active` | `sandbox` | `parked`).
 * Deliberately leaves `sites.status`, `sites.deleted_at`, and KV `SITE_CONFIG`
 * untouched so event ingestion and cron rollups remain 100% uninterrupted.
 */
export async function setSiteLifecycleStatus(
  db: D1Database,
  siteId: string,
  targetStatus: SiteLifecycleStatus,
  now: number = Date.now(),
): Promise<SiteLifecycleUpdateResult> {
  if (!LIFECYCLE_SET.has(targetStatus)) {
    throw new ApiError(400, "invalid lifecycle status: expected 'active', 'sandbox', or 'parked'");
  }

  const row = await db
    .prepare(
      'SELECT site_id, name, allowed_domains, timezone, status, deleted_at, lifecycle_status, status_changed_at, parked, parked_at FROM sites WHERE site_id = ?',
    )
    .bind(siteId)
    .first<{
      site_id: string;
      name: string;
      allowed_domains: string | null;
      timezone: string | null;
      status: string | null;
      deleted_at: number | null;
      lifecycle_status: string | null;
      status_changed_at: number | null;
      parked: number | null;
      parked_at: number | null;
    }>();

  if (!row) throw new ApiError(404, 'site not found');
  if (row.deleted_at != null || row.status === 'deleted') {
    throw new ApiError(400, 'cannot change lifecycle status for a site in the recycle bin; restore it first');
  }

  const prev = normalizeSiteLifecycle(row);
  const changed = prev.lifecycle_status !== targetStatus;
  const nextChangedAt = targetStatus === 'active'
    ? null
    : (!changed && prev.status_changed_at != null ? prev.status_changed_at : now);

  const nextParkedInt = targetStatus === 'parked' ? 1 : 0;
  const nextParkedAt = targetStatus === 'parked' ? nextChangedAt : null;

  await db
    .prepare(
      'UPDATE sites SET lifecycle_status = ?, status_changed_at = ?, parked = ?, parked_at = ? WHERE site_id = ?',
    )
    .bind(targetStatus, nextChangedAt, nextParkedInt, nextParkedAt, siteId)
    .run();

  return {
    ok: true,
    site_id: row.site_id,
    name: row.name,
    domains: parseDomainsSafe(row.allowed_domains),
    timezone: row.timezone || 'UTC',
    ...normalizeSiteLifecycle({
      lifecycle_status: targetStatus,
      status_changed_at: nextChangedAt,
      parked: nextParkedInt,
      parked_at: nextParkedAt,
    }),
    previous_status: prev.lifecycle_status,
    changed,
  };
}
