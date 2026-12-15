/**
 * Unified Authentication, Scoped Agent Key Verification, Site Isolation & Audit
 * shared by the api worker and the console worker (including Remote MCP /mcp).
 *
 * Lives outside worker entry modules — workerd only allows handler exports there.
 */

import { hmacSign, hmacVerify, parseCookies } from '../../../shared/ids';
import { bearerFrom, hashToken, looksLikeApiToken } from '../../../shared/tokens';
import {
  AGENT_SCOPES,
  canAccessSite,
  hasScope,
  looksLikeAgentKey,
  parseScopesJson,
  parseSiteIdsJson,
  sha256Hex,
  type AgentScope,
} from '../../../shared/agent-keys';
import { ApiError } from './queries';

/** Console session cookie name. */
export const SESSION_COOKIE = '_pvc_s';

/** Debounce interval for `last_used_at` telemetry writes on auth lookups so
 *  bursty console / MCP requests do not generate write contention on D1. */
export const LAST_USED_DEBOUNCE_MS = 5 * 60_000;

/** True when an error reflects transient D1 overload/busy/network failure
 *  rather than an invalid credential or missing optional schema. */
export function isTransientDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /D1_ERROR|D1_RESET|D1_TIMEOUT|overloaded|too many resources|database is locked|SQLITE_BUSY|timed?\s*out|temporarily unavailable/i.test(msg);
}

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such table|no such column/i.test(msg);
}

async function retryAuthLookupOnce<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isTransientDbError(err)) throw err;
    await new Promise((r) => setTimeout(r, 120));
    return await fn();
  }
}

export interface AuthEnv {
  DB: D1Database;
  HMAC_KEY: string;
  API_TOKEN?: string;
}

export interface CallerIdentity {
  kind: 'session' | 'master' | 'legacy_token' | 'agent_key';
  ownerId: string | null;       // null only for deployment-wide master API_TOKEN
  keyId: string | null;
  keyName: string;
  scopes: AgentScope[];
  siteIds: string[] | null;     // null = all owner's sites; else explicit allowlist
}

const ALL_SCOPES: AgentScope[] = [...AGENT_SCOPES];

/** Verify the console-issued session cookie (b64url(JSON{u,exp}).sig) → user id. */
export async function verifySession(secret: string, cookieHeader: string | null): Promise<string | null> {
  const raw = parseCookies(cookieHeader)[SESSION_COOKIE];
  if (!raw) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  // domain-separated: must match the console signer's `session|` prefix
  if (!(await hmacVerify(secret, `session|${payload}`, raw.slice(dot + 1)))) return null;
  try {
    const s = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { u: string; exp: number };
    if (typeof s.u !== 'string' || typeof s.exp !== 'number' || s.exp < Date.now()) return null;
    return s.u;
  } catch {
    return null;
  }
}

async function resolveScopedAgentKey(
  db: D1Database,
  plaintext: string,
  now: number,
): Promise<CallerIdentity | null> {
  const keyHash = await sha256Hex(plaintext);
  let row: {
    id: string;
    owner_id: string;
    name: string;
    scopes_json: string;
    site_ids_json: string | null;
    last_used_at: number | null;
    expires_at: number | null;
    revoked_at: number | null;
  } | null = null;
  try {
    row = await retryAuthLookupOnce(() => db
      .prepare(
        'SELECT id, owner_id, name, scopes_json, site_ids_json, last_used_at, expires_at, revoked_at FROM agent_api_keys WHERE key_hash = ?',
      )
      .bind(keyHash)
      .first());
  } catch (err) {
    if (isMissingSchemaError(err)) return null;
    // Never mask D1 overload / transient DB errors as 401 Unauthorized —
    // doing so causes MCP clients to invalidate valid bearer tokens.
    throw new ApiError(503, 'database temporarily overloaded, retry shortly');
  }
  if (!row) return null;
  if (row.revoked_at != null) return null;
  if (row.expires_at != null && row.expires_at <= now) return null;

  if (row.last_used_at == null || now - row.last_used_at >= LAST_USED_DEBOUNCE_MS) {
    try {
      await db.prepare('UPDATE agent_api_keys SET last_used_at = ? WHERE id = ?').bind(now, row.id).run();
    } catch { /* telemetry only */ }
  }

  return {
    kind: 'agent_key',
    ownerId: row.owner_id,
    keyId: row.id,
    keyName: row.name,
    scopes: parseScopesJson(row.scopes_json),
    siteIds: parseSiteIdsJson(row.site_ids_json),
  };
}

async function resolveLegacyApiToken(
  env: AuthEnv,
  plaintext: string,
  now: number,
): Promise<CallerIdentity | null> {
  const hash = await hashToken(env.HMAC_KEY, plaintext);
  let row: {
    token_id: string;
    owner_id: string;
    name: string;
    site_id: string | null;
    last_used_at: number | null;
    revoked_at: number | null;
  } | null = null;
  try {
    row = await retryAuthLookupOnce(() => env.DB
      .prepare('SELECT token_id, owner_id, name, site_id, last_used_at, revoked_at FROM api_tokens WHERE token_hash = ?')
      .bind(hash)
      .first());
  } catch (err) {
    if (isMissingSchemaError(err)) return null;
    throw new ApiError(503, 'database temporarily overloaded, retry shortly');
  }
  if (!row || row.revoked_at) return null;
  if (row.last_used_at == null || now - row.last_used_at >= LAST_USED_DEBOUNCE_MS) {
    try {
      await env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE token_id = ?').bind(now, row.token_id).run();
    } catch { /* telemetry only */ }
  }
  return {
    kind: 'legacy_token',
    ownerId: row.owner_id,
    keyId: row.token_id,
    keyName: row.name || 'API token',
    // Legacy personal tokens retain read + CI/CD release annotation permissions
    scopes: ['read', 'annotate'],
    siteIds: row.site_id ? [row.site_id] : null,
  };
}

/** Authenticate an incoming request via scoped `pvuv_ak_...` key, legacy `pvuv_...`
 *  token, deployment-wide master `API_TOKEN`, or signed console session cookie. */
export async function authenticateRequest(
  request: Request,
  env: AuthEnv,
  now: number = Date.now(),
): Promise<CallerIdentity> {
  const token = bearerFrom(request);
  if (token) {
    if (looksLikeAgentKey(token)) {
      const k = await resolveScopedAgentKey(env.DB, token, now);
      if (k) return k;
      throw new ApiError(401, 'bad or revoked agent key');
    }
    if (looksLikeApiToken(token)) {
      const t = await resolveLegacyApiToken(env, token, now);
      if (t) return t;
      // Fall through to check master API_TOKEN (setup.mjs can mint pvuv_-prefixed API_TOKEN)
    }
    if (env.API_TOKEN) {
      const [a, b] = await Promise.all([hmacSign(env.HMAC_KEY, token), hmacSign(env.HMAC_KEY, env.API_TOKEN)]);
      if (a === b) {
        return {
          kind: 'master',
          ownerId: null,
          keyId: 'master_token',
          keyName: 'Master API_TOKEN',
          scopes: ALL_SCOPES,
          siteIds: null,
        };
      }
    }
    throw new ApiError(401, 'bad token');
  }

  const user = await verifySession(env.HMAC_KEY, request.headers.get('cookie'));
  if (!user) throw new ApiError(401, 'auth required');
  return {
    kind: 'session',
    ownerId: user,
    keyId: `session:${user}`,
    keyName: 'Console session',
    scopes: ALL_SCOPES,
    siteIds: null,
  };
}

/** Enforce a required scope on the authenticated caller. */
export function assertScope(caller: CallerIdentity, required: AgentScope): void {
  if (!hasScope(caller.scopes, required)) {
    throw new ApiError(403, `insufficient scope: requires '${required}'`);
  }
}

/** Enforce both scope AND site access (key site allowlist + owner match). */
export async function authorizeSiteCaller(
  db: D1Database,
  caller: CallerIdentity,
  siteId: string,
  requiredScope: AgentScope = 'read',
): Promise<void> {
  assertScope(caller, requiredScope);
  if (!canAccessSite(caller.siteIds, siteId)) {
    throw new ApiError(403, 'key not valid for this site');
  }
  if (caller.ownerId !== null) {
    const site = await retryAuthLookupOnce(() => db
      .prepare('SELECT owner_id FROM sites WHERE site_id = ?')
      .bind(siteId)
      .first<{ owner_id: string }>());
    if (!site || site.owner_id !== caller.ownerId) {
      throw new ApiError(403, 'not your site');
    }
  }
}

/** Helper to filter site SQL queries to the caller's allowed owner & site_ids. */
export function callerSiteSqlFilter(caller: CallerIdentity, alias = ''): { clauses: string[]; binds: unknown[] } {
  const prefix = alias ? `${alias}.` : '';
  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (caller.ownerId !== null) {
    clauses.push(`${prefix}owner_id = ?`);
    binds.push(caller.ownerId);
  }
  if (caller.siteIds !== null) {
    if (caller.siteIds.length === 0) {
      clauses.push('1 = 0');
    } else {
      clauses.push(`${prefix}site_id IN (${caller.siteIds.map(() => '?').join(',')})`);
      binds.push(...caller.siteIds);
    }
  }
  return { clauses, binds };
}

/** Record an agent action in `agent_audit_log`. Never throws (audit telemetry must not fail requests). */
export async function recordAgentAudit(
  db: D1Database,
  caller: Pick<CallerIdentity, 'keyId' | 'keyName'>,
  action: string,
  siteId: string | null,
  summary: string,
  status: 'ok' | 'denied' | 'error' = 'ok',
  now: number = Date.now(),
): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO agent_audit_log (key_id, key_name, action, site_id, summary, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        caller.keyId ?? 'unknown',
        String(caller.keyName || 'unknown').slice(0, 80),
        String(action).slice(0, 80),
        siteId,
        String(summary || '').slice(0, 500),
        status,
        now,
      )
      .run();
  } catch {
    /* ignore pre-0024 or read-only fixture */
  }
}
