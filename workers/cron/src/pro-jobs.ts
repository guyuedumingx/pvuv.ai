/**
 * Phase 6: Scheduled Cron Jobs — Daily GSC Sync & Optional R2 Auto-Backup.
 *
 * Both jobs are strictly guarded and non-fatal:
 *  - Missing Google credentials or network blips never disrupt rollup/batch.
 *  - Missing optional R2 binding (`BACKUP_BUCKET`) cleanly reports & skips.
 */

import { syncSiteGsc, runSiteR2Backup } from '../../api/src/pro-queries';
import { addDays, dayStr, localYMD } from '../../../shared/tz';

export interface ProCronEnv {
  DB: D1Database;
  HMAC_KEY?: string;
  BACKUP_BUCKET?: R2Bucket;
}

/** Sync yesterday + last 7 days of Google Search Console metrics for every connected site. */
export async function runDailyGscSync(env: ProCronEnv, now: number = Date.now()): Promise<{
  sites_checked: number;
  synced_sites: number;
  total_rows: number;
  errors: number;
}> {
  if (!env.HMAC_KEY) {
    return { sites_checked: 0, synced_sites: 0, total_rows: 0, errors: 0 };
  }
  let rows: Array<{ site_id: string }> = [];
  try {
    const res = await env.DB.prepare(`
      SELECT c.site_id FROM gsc_connections c
      JOIN sites s ON s.site_id = c.site_id
      WHERE c.auth_type IN ('service_account', 'oauth')
        AND c.credentials_enc IS NOT NULL
        AND s.status = 'active' AND s.deleted_at IS NULL
    `).all<{ site_id: string }>();
    rows = res.results;
  } catch {
    return { sites_checked: 0, synced_sites: 0, total_rows: 0, errors: 0 };
  }

  let syncedSites = 0, totalRows = 0, errors = 0;
  for (const r of rows) {
    try {
      const res = await syncSiteGsc(env.DB, env.HMAC_KEY, r.site_id, { days: 7 }, fetch, now);
      if (res.ok) {
        syncedSites++;
        totalRows += res.synced_rows;
      } else {
        errors++;
      }
    } catch (err) {
      errors++;
      console.error(`gsc sync failed for ${r.site_id}`, err);
    }
  }
  return { sites_checked: rows.length, synced_sites: syncedSites, total_rows: totalRows, errors };
}

/** Write compressed daily NDJSON snapshots to R2 if `BACKUP_BUCKET` is bound. */
export async function runDailyR2Backups(env: ProCronEnv, now: number = Date.now()): Promise<{
  r2_configured: boolean;
  day: string;
  sites_backed_up: number;
  errors: number;
}> {
  const today = localYMD(now, 'UTC');
  const y = addDays(today.y, today.m0, today.d, -1);
  const ymd = dayStr(y.y, y.m0, y.d);

  if (!env.BACKUP_BUCKET) {
    return { r2_configured: false, day: ymd, sites_backed_up: 0, errors: 0 };
  }

  let sites: Array<{ site_id: string }> = [];
  try {
    const res = await env.DB.prepare(
      "SELECT site_id FROM sites WHERE status = 'active' AND deleted_at IS NULL AND name != '__pvuv_selftest'",
    ).all<{ site_id: string }>();
    sites = res.results;
  } catch {
    return { r2_configured: true, day: ymd, sites_backed_up: 0, errors: 0 };
  }

  let backedUp = 0, errors = 0;
  for (const s of sites) {
    const res = await runSiteR2Backup(env.DB, env.BACKUP_BUCKET, s.site_id, ymd, now);
    if (res.ok) backedUp++;
    else errors++;
  }
  return { r2_configured: true, day: ymd, sites_backed_up: backedUp, errors };
}
