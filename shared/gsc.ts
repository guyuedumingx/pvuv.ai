/**
 * Phase 6: Google Search Console (GSC) Auth, Encrypted Credential Storage,
 * Search Analytics Sync, and CSV/JSON Import Parser.
 *
 * 100% Web Crypto API (zero external npm deps) — runs natively in Cloudflare
 * Workers and Node 22+.
 */

export interface GscServiceAccountCreds {
  type: 'service_account';
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface GscOAuthCreds {
  type: 'oauth';
  client_id: string;
  client_secret: string;
  refresh_token: string;
  account_email?: string;
}

export type GscStoredCreds = GscServiceAccountCreds | GscOAuthCreds;

export interface GscMetricInput {
  date: string;       // YYYY-MM-DD
  query: string;
  page: string;       // normalized path (e.g. /pricing) or '/'
  country: string;    // ISO country code or ''
  device: string;     // desktop | mobile | tablet | ''
  clicks: number;
  impressions: number;
  ctr: number;        // 0..1
  position: number;   // >= 1
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str: string): Uint8Array {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveAesKey(hmacSecret: string, usages: ('encrypt' | 'decrypt')[]): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`pvuv:gsc:v1:${hmacSecret}`));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, usages);
}

/** Encrypt a JSON credential object with AES-256-GCM keyed from HMAC_KEY. */
export async function encryptGscCreds(hmacSecret: string, creds: GscStoredCreds): Promise<string> {
  const key = await deriveAesKey(hmacSecret, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const pt = new TextEncoder().encode(JSON.stringify(creds));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, pt);
  return `v1.${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}

/** Decrypt a stored GSC credential blob. Returns null if malformed or wrong key. */
export async function decryptGscCreds(hmacSecret: string, blob: string | null | undefined): Promise<GscStoredCreds | null> {
  if (!blob) return null;
  const parts = blob.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  try {
    const key = await deriveAesKey(hmacSecret, ['decrypt']);
    const iv = b64urlDecode(parts[1]);
    const ct = b64urlDecode(parts[2]);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      ct as BufferSource,
    );
    return JSON.parse(new TextDecoder().decode(pt)) as GscStoredCreds;
  } catch {
    return null;
  }
}

/** Convert PKCS#8 PEM private key to DER ArrayBuffer for Web Crypto. */
function pemToPkcs8(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Exchange Service Account JSON or OAuth Refresh Token for a short-lived Google access token. */
export async function getGoogleAccessToken(
  creds: GscStoredCreds,
  fetchImpl: typeof fetch = fetch,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  if (creds.type === 'oauth') {
    const body = new URLSearchParams({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token,
      grant_type: 'refresh_token',
    });
    const res = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await res.json().catch(() => ({})) as { access_token?: string; error_description?: string; error?: string };
    if (!res.ok || !data.access_token) {
      throw new Error(`Google OAuth token exchange failed (${res.status}): ${data.error_description || data.error || 'unknown'}`);
    }
    return data.access_token;
  }

  // Service Account RS256 JWT assertion
  const tokenUri = creds.token_uri || 'https://oauth2.googleapis.com/token';
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = b64url(new TextEncoder().encode(JSON.stringify({
    iss: creds.client_email,
    scope: 'https://www.googleapis.com/auth/webmasters.readonly',
    aud: tokenUri,
    iat: nowSec,
    exp: nowSec + 3600,
  })));
  const signingInput = `${header}.${claim}`;
  const pkcs8 = pemToPkcs8(creds.private_key);
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pkcs8 as BufferSource,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput));
  const assertion = `${signingInput}.${b64url(new Uint8Array(sig))}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const res = await fetchImpl(tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await res.json().catch(() => ({})) as { access_token?: string; error_description?: string; error?: string };
  if (!res.ok || !data.access_token) {
    throw new Error(`Google Service Account auth failed (${res.status}): ${data.error_description || data.error || 'unknown'}`);
  }
  return data.access_token;
}

/** Normalize a GSC page URL or path into a clean landing pathname matching D1 `sessions.entry_page`. */
export function normalizeGscPagePath(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return '/';
  if (s.startsWith('/')) {
    const clean = s.split(/[?#]/)[0] || '/';
    return clean.length > 1 ? clean.replace(/\/+$/, '') : '/';
  }
  try {
    const u = new URL(s);
    const p = u.pathname || '/';
    return p.length > 1 ? p.replace(/\/+$/, '') : '/';
  } catch {
    return '/' + s.replace(/^\/+/, '').split(/[?#]/)[0];
  }
}

/** Pull daily query+page+country+device metrics from Google Search Console Search Analytics API. */
export async function fetchGscSearchAnalytics(
  accessToken: string,
  propertyUrl: string,
  startDate: string,
  endDate: string,
  fetchImpl: typeof fetch = fetch,
  rowLimit = 5000,
): Promise<GscMetricInput[]> {
  const endpoint = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(propertyUrl)}/searchAnalytics/query`;
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      startDate,
      endDate,
      dimensions: ['date', 'query', 'page', 'country', 'device'],
      rowLimit: Math.min(Math.max(rowLimit, 1), 25000),
      dataState: 'all',
    }),
  });
  const data = await res.json().catch(() => ({})) as {
    rows?: Array<{ keys?: string[]; clicks?: number; impressions?: number; ctr?: number; position?: number }>;
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(`GSC API error (${res.status}): ${data.error?.message || 'request failed'}`);
  }
  const out: GscMetricInput[] = [];
  for (const r of data.rows ?? []) {
    const [date = '', query = '', page = '/', country = '', device = ''] = r.keys ?? [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !query) continue;
    const clicks = Math.max(0, Math.round(Number(r.clicks ?? 0)));
    const impressions = Math.max(0, Math.round(Number(r.impressions ?? 0)));
    const ctr = typeof r.ctr === 'number' && Number.isFinite(r.ctr)
      ? Math.max(0, Math.min(1, r.ctr))
      : (impressions > 0 ? clicks / impressions : 0);
    const position = typeof r.position === 'number' && Number.isFinite(r.position) && r.position > 0
      ? Math.round(r.position * 100) / 100
      : 0;
    out.push({
      date,
      query: query.trim().slice(0, 200),
      page: normalizeGscPagePath(page).slice(0, 512),
      country: country.toUpperCase().slice(0, 8),
      device: device.toLowerCase().slice(0, 16),
      clicks,
      impressions,
      ctr,
      position,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// CSV / JSON Import Parser (English + Chinese GSC Export compatible)
// ---------------------------------------------------------------------------

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseNumber(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  const s = String(raw ?? '').replace(/[,%\s]/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function parseCtr(raw: unknown, clicks: number, impressions: number): number {
  if (typeof raw === 'string' && raw.includes('%')) {
    return Math.max(0, Math.min(1, parseNumber(raw) / 100));
  }
  const n = parseNumber(raw);
  if (n > 1) return Math.max(0, Math.min(1, n / 100));
  if (n > 0) return n;
  return impressions > 0 ? clicks / impressions : 0;
}

const HEADER_ALIASES: Record<string, keyof GscMetricInput> = {
  date: 'date', day: 'date', '日期': 'date',
  query: 'query', queries: 'query', 'top queries': 'query', keyword: 'query', '查询': 'query', '热门查询': 'query', '关键词': 'query',
  page: 'page', pages: 'page', 'top pages': 'page', url: 'page', landing_page: 'page', '网页': 'page', '热门网页': 'page', '页面': 'page',
  country: 'country', '国家': 'country', '国家/地区': 'country',
  device: 'device', '设备': 'device',
  clicks: 'clicks', '点击次数': 'clicks', '点击': 'clicks',
  impressions: 'impressions', '展示次数': 'impressions', '曝光': 'impressions',
  ctr: 'ctr', '点击率': 'ctr',
  position: 'position', 'average position': 'position', 'avg_position': 'position', '排名': 'position', '平均排名': 'position',
};

/** Parse either a JSON array of GSC rows OR a GSC CSV string into normalized GscMetricInput[]. */
export function parseGscImport(
  input: { rows?: unknown[]; csv?: string; default_date?: string },
  fallbackDate: string = new Date().toISOString().slice(0, 10),
): GscMetricInput[] {
  const defDate = /^\d{4}-\d{2}-\d{2}$/.test(input.default_date || '') ? input.default_date! : fallbackDate;
  const out: GscMetricInput[] = [];

  if (Array.isArray(input.rows)) {
    for (const raw of input.rows) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const query = String(r.query ?? r.keyword ?? '').trim().slice(0, 200);
      const rawPage = String(r.page ?? r.url ?? r.landing_page ?? '/').trim();
      if (!query && !rawPage) continue;
      const dateStr = String(r.date ?? defDate).trim().slice(0, 10);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : defDate;
      const clicks = Math.max(0, Math.round(parseNumber(r.clicks)));
      const impressions = Math.max(0, Math.round(parseNumber(r.impressions)));
      const ctr = parseCtr(r.ctr, clicks, impressions);
      const position = Math.max(0, Math.round(parseNumber(r.position ?? r.avg_position) * 100) / 100);
      out.push({
        date,
        query: query || '(page total)',
        page: normalizeGscPagePath(rawPage).slice(0, 512),
        country: String(r.country ?? '').trim().toUpperCase().slice(0, 8),
        device: String(r.device ?? '').trim().toLowerCase().slice(0, 16),
        clicks,
        impressions,
        ctr,
        position,
      });
    }
    return out;
  }

  if (typeof input.csv === 'string' && input.csv.trim()) {
    const clean = input.csv.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) return [];
    const headerCells = parseCsvLine(lines[0]).map((h) => HEADER_ALIASES[h.toLowerCase().trim()] ?? null);
    for (let i = 1; i < lines.length && out.length < 10_000; i++) {
      const cells = parseCsvLine(lines[i]);
      const obj: Partial<Record<keyof GscMetricInput, string>> = {};
      for (let c = 0; c < headerCells.length; c++) {
        const key = headerCells[c];
        if (key && cells[c] !== undefined) obj[key] = cells[c];
      }
      const query = (obj.query || '').trim().slice(0, 200);
      const rawPage = (obj.page || '/').trim();
      if (!query && !obj.page) continue;
      const dateStr = (obj.date || defDate).trim().slice(0, 10);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : defDate;
      const clicks = Math.max(0, Math.round(parseNumber(obj.clicks)));
      const impressions = Math.max(0, Math.round(parseNumber(obj.impressions)));
      const ctr = parseCtr(obj.ctr, clicks, impressions);
      const position = Math.max(0, Math.round(parseNumber(obj.position) * 100) / 100);
      out.push({
        date,
        query: query || '(page total)',
        page: normalizeGscPagePath(rawPage).slice(0, 512),
        country: (obj.country || '').trim().toUpperCase().slice(0, 8),
        device: (obj.device || '').trim().toLowerCase().slice(0, 16),
        clicks,
        impressions,
        ctr,
        position,
      });
    }
  }
  return out;
}
