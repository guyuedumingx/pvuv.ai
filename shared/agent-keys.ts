/**
 * Phase 5: Scoped Agent API Keys (`pvuv_ak_...`) — SHA-256 hashed credentials
 * with fine-grained permission scopes and optional site allowlists.
 *
 * Plaintext keys are shown ONCE at creation and NEVER stored in D1.
 */

export const AGENT_KEY_PREFIX = 'pvuv_ak_';
const KEY_BYTES = 32;
const DISPLAY_CHARS = 6;

export const AGENT_SCOPES = [
  'read',
  'sql',
  'annotate',
  'write_sites',
  'webhooks',
  'admin',
] as const;

export type AgentScope = (typeof AGENT_SCOPES)[number];

const SCOPE_SET = new Set<string>(AGENT_SCOPES);

export const AGENT_KEY_PRESETS: Record<string, AgentScope[]> = {
  readonly: ['read', 'sql'],
  release: ['read', 'annotate'],
  ops: ['read', 'sql', 'annotate', 'write_sites', 'webhooks'],
  admin: ['read', 'sql', 'annotate', 'write_sites', 'webhooks', 'admin'],
};

export interface AgentApiKeyRow {
  id: string;
  owner_id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  scopes_json: string;
  site_ids_json: string | null;
  last_used_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

export interface AgentApiKeyPublic {
  id: string;
  name: string;
  key_prefix: string;
  scopes: AgentScope[];
  site_ids: string[] | null;
  last_used_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** SHA-256 hex digest using Web Crypto (works identically in Workers & Node 22+). */
export async function sha256Hex(plaintext: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(plaintext));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

export function looksLikeAgentKey(token: string): boolean {
  return token.startsWith(AGENT_KEY_PREFIX);
}

export function normalizeScopes(input: unknown): AgentScope[] {
  if (typeof input === 'string' && AGENT_KEY_PRESETS[input]) {
    return [...AGENT_KEY_PRESETS[input]];
  }
  const arr = Array.isArray(input) ? input : [];
  const out: AgentScope[] = [];
  for (const s of arr) {
    const k = String(s ?? '').trim();
    if (SCOPE_SET.has(k) && !out.includes(k as AgentScope)) {
      out.push(k as AgentScope);
    }
  }
  return out.length ? out : ['read'];
}

export function normalizeSiteIds(input: unknown): string[] | null {
  if (input == null || input === '' || input === '*') return null;
  const raw = Array.isArray(input) ? input : [input];
  const out: string[] = [];
  for (const item of raw) {
    const id = String(item ?? '').trim();
    if (!id || id === '*') return null;
    if (/^[A-Za-z0-9_-]{3,24}$/.test(id) && !out.includes(id)) out.push(id);
  }
  return out.length ? out : null;
}

export function parseScopesJson(raw: string | null | undefined): AgentScope[] {
  if (!raw) return ['read'];
  try {
    return normalizeScopes(JSON.parse(raw));
  } catch {
    return ['read'];
  }
}

export function parseSiteIdsJson(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    return normalizeSiteIds(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function hasScope(scopes: readonly string[], required: AgentScope): boolean {
  return scopes.includes('admin') || scopes.includes(required);
}

export function canAccessSite(siteIds: readonly string[] | null, siteId: string): boolean {
  if (siteIds === null) return true;
  return siteIds.includes(siteId);
}

export async function mintAgentKey(opts: {
  ownerId: string;
  name: string;
  scopes: unknown;
  siteIds?: unknown;
  expiresAt?: number | null;
  now?: number;
}): Promise<{
  plaintext: string;
  row: AgentApiKeyRow;
  publicView: AgentApiKeyPublic;
}> {
  const now = opts.now ?? Date.now();
  const secret = b64url(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
  const plaintext = AGENT_KEY_PREFIX + secret;
  const key_hash = await sha256Hex(plaintext);
  const scopes = normalizeScopes(opts.scopes);
  const siteIds = normalizeSiteIds(opts.siteIds);
  const id = 'ak_' + b64url(crypto.getRandomValues(new Uint8Array(9)));
  const name = String(opts.name ?? '').trim().slice(0, 80) || 'Agent key';
  const key_prefix = AGENT_KEY_PREFIX + secret.slice(0, DISPLAY_CHARS);
  const expires_at = typeof opts.expiresAt === 'number' && Number.isFinite(opts.expiresAt) && opts.expiresAt > now
    ? Math.round(opts.expiresAt)
    : null;

  const row: AgentApiKeyRow = {
    id,
    owner_id: opts.ownerId,
    name,
    key_prefix,
    key_hash,
    scopes_json: JSON.stringify(scopes),
    site_ids_json: siteIds ? JSON.stringify(siteIds) : null,
    last_used_at: null,
    expires_at,
    revoked_at: null,
    created_at: now,
  };

  return {
    plaintext,
    row,
    publicView: {
      id,
      name,
      key_prefix,
      scopes,
      site_ids: siteIds,
      last_used_at: null,
      expires_at,
      revoked_at: null,
      created_at: now,
    },
  };
}

export function toPublicAgentKey(row: Omit<AgentApiKeyRow, 'key_hash'> & { key_hash?: string }): AgentApiKeyPublic {
  return {
    id: row.id,
    name: row.name,
    key_prefix: row.key_prefix,
    scopes: parseScopesJson(row.scopes_json),
    site_ids: parseSiteIdsJson(row.site_ids_json),
    last_used_at: row.last_used_at ?? null,
    expires_at: row.expires_at ?? null,
    revoked_at: row.revoked_at ?? null,
    created_at: row.created_at,
  };
}
