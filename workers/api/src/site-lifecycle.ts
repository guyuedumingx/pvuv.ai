/**
 * Site lifecycle helpers (`active` <-> `parked`).
 *
 * Parked sites are strictly orthogonal to `sites.status` / `sites.deleted_at`
 * (the recycle bin): parked sites continue 100% normal event ingestion,
 * consumer processing, hourly rollups, and analytics queries, while being
 * collapsed/hidden by default in the console UI.
 */

import { ApiError } from './queries';

export type SiteLifecycleStatus = 'active' | 'parked';

export interface SiteLifecycleFields {
  parked: boolean;
  parked_at: number | null;
  lifecycle_status: SiteLifecycleStatus;
}

export interface SiteLifecycleUpdateResult extends SiteLifecycleFields {
  ok: true;
  site_id: string;
  name: string;
  domains: string[];
  timezone: string;
  changed: boolean;
}

export function normalizeSiteLifecycle(row: {
  parked?: number | boolean | null;
  parked_at?: number | null;
}): SiteLifecycleFields {
  const parked = Boolean(row.parked);
  const parked_at = parked && typeof row.parked_at === 'number' && Number.isFinite(row.parked_at)
    ? row.parked_at
    : null;
  return {
    parked,
    parked_at,
    lifecycle_status: parked ? 'parked' : 'active',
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

/**
 * Parse desired `parked` boolean from REST/MCP input body.
 * Accepts `{ parked: boolean | 0 | 1 }`, `{ status: 'active' | 'parked' }`,
 * or `{ lifecycle_status: 'active' | 'parked' }`.
 */
export function parseParkedTarget(
  input: Record<string, unknown>,
  defaultWhenEmpty?: boolean,
): boolean {
  const parsedValues: boolean[] = [];

  if (input.parked !== undefined && input.parked !== null) {
    if (typeof input.parked === 'boolean') {
      parsedValues.push(input.parked);
    } else if (input.parked === 0 || input.parked === 1) {
      parsedValues.push(input.parked === 1);
    } else {
      throw new ApiError(400, "invalid 'parked' value: expected boolean");
    }
  }

  for (const field of ['lifecycle_status', 'status'] as const) {
    if (input[field] !== undefined && input[field] !== null) {
      const val = String(input[field]).trim().toLowerCase();
      if (val === 'parked') parsedValues.push(true);
      else if (val === 'active') parsedValues.push(false);
      else throw new ApiError(400, `invalid '${field}': expected 'active' or 'parked'`);
    }
  }

  if (parsedValues.length === 0) {
    if (defaultWhenEmpty !== undefined) return defaultWhenEmpty;
    throw new ApiError(400, "status ('active' | 'parked') or boolean 'parked' is required");
  }

  const target = parsedValues[0];
  for (const v of parsedValues) {
    if (v !== target) {
      throw new ApiError(400, 'conflicting lifecycle fields: parked and status disagree');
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
 * Toggle a site between `active` and `parked`.
 * Deliberately leaves `sites.status`, `sites.deleted_at`, and KV `SITE_CONFIG`
 * untouched so event ingestion and cron rollups remain 100% uninterrupted.
 */
export async function setSiteLifecycleStatus(
  db: D1Database,
  siteId: string,
  parked: boolean,
  now: number = Date.now(),
): Promise<SiteLifecycleUpdateResult> {
  const row = await db
    .prepare(
      'SELECT site_id, name, allowed_domains, timezone, status, deleted_at, parked, parked_at FROM sites WHERE site_id = ?',
    )
    .bind(siteId)
    .first<{
      site_id: string;
      name: string;
      allowed_domains: string | null;
      timezone: string | null;
      status: string | null;
      deleted_at: number | null;
      parked: number | null;
      parked_at: number | null;
    }>();

  if (!row) throw new ApiError(404, 'site not found');
  if (row.deleted_at != null || row.status === 'deleted') {
    throw new ApiError(400, 'cannot change parked status for a site in the recycle bin; restore it first');
  }

  const alreadyParked = Boolean(row.parked);
  const nextParkedInt = parked ? 1 : 0;
  const nextParkedAt = parked ? (alreadyParked && row.parked_at != null ? row.parked_at : now) : null;
  const changed = alreadyParked !== parked;

  await db
    .prepare('UPDATE sites SET parked = ?, parked_at = ? WHERE site_id = ?')
    .bind(nextParkedInt, nextParkedAt, siteId)
    .run();

  return {
    ok: true,
    site_id: row.site_id,
    name: row.name,
    domains: parseDomainsSafe(row.allowed_domains),
    timezone: row.timezone || 'UTC',
    ...normalizeSiteLifecycle({ parked: nextParkedInt, parked_at: nextParkedAt }),
    changed,
  };
}
