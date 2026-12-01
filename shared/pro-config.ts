/**
 * Phase 6: Shared Pro Analytics contracts — S2S API keys, Starter Segments,
 * Public Share privacy config & masking, and safe proxy URL validation.
 * Runs identically in Cloudflare Workers and Node 22+. Zero external deps.
 */

import { sha256Hex } from './agent-keys';

// ---------------------------------------------------------------------------
// 1. Per-Site S2S API Keys (`pvuv_s2s_...`)
// ---------------------------------------------------------------------------

export const S2S_KEY_PREFIX = 'pvuv_s2s_';
const S2S_KEY_BYTES = 30;

export interface SiteS2sKeyRow {
  id: string;
  site_id: string;
  name: string;
  key_prefix: string;
  key_hash: string;
  last_used_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

export interface SiteS2sKeyPublic {
  id: string;
  site_id: string;
  name: string;
  key_prefix: string;
  last_used_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function looksLikeS2sKey(token: string): boolean {
  return token.startsWith(S2S_KEY_PREFIX);
}

export async function mintS2sKey(opts: {
  siteId: string;
  name?: string;
  now?: number;
}): Promise<{ plaintext: string; row: SiteS2sKeyRow; publicView: SiteS2sKeyPublic }> {
  const now = opts.now ?? Date.now();
  const secret = b64url(crypto.getRandomValues(new Uint8Array(S2S_KEY_BYTES)));
  const plaintext = S2S_KEY_PREFIX + secret;
  const key_hash = await sha256Hex(plaintext);
  const id = 's2s_' + b64url(crypto.getRandomValues(new Uint8Array(8)));
  const name = String(opts.name ?? '').trim().slice(0, 80) || 'Server S2S Key';
  const key_prefix = S2S_KEY_PREFIX + secret.slice(0, 6);

  const row: SiteS2sKeyRow = {
    id,
    site_id: opts.siteId,
    name,
    key_prefix,
    key_hash,
    last_used_at: null,
    revoked_at: null,
    created_at: now,
  };
  return {
    plaintext,
    row,
    publicView: {
      id,
      site_id: opts.siteId,
      name,
      key_prefix,
      last_used_at: null,
      revoked_at: null,
      created_at: now,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Starter Segment Presets (1-click built-in audiences)
// ---------------------------------------------------------------------------

export interface SegmentFilter {
  dim: string;
  value: string;
  values?: string[];
  op?: 'include' | 'exclude';
}

export interface SavedSegmentView {
  id: string;
  site_id?: string;
  name: string;
  name_zh?: string;
  description: string;
  filters: SegmentFilter[];
  color: string;
  is_preset: boolean;
  created_at?: number;
  updated_at?: number;
}

export const STARTER_SEGMENT_PRESETS: readonly SavedSegmentView[] = [
  {
    id: 'preset_us_organic',
    name: '🇺🇸 US Organic Search',
    name_zh: '🇺🇸 美国自然搜索',
    description: 'Visitors from United States arriving via organic search engines',
    filters: [
      { dim: 'country', value: 'US', op: 'include' },
      { dim: 'channel', value: 'organic_search', op: 'include' },
    ],
    color: '#2563eb',
    is_preset: true,
  },
  {
    id: 'preset_ai_assistants',
    name: '🤖 AI Assistant Referrals',
    name_zh: '🤖 AI 助手引流',
    description: 'Visitors referred by ChatGPT, Perplexity, Claude, Gemini & AI search',
    filters: [{ dim: 'channel', value: 'ai', op: 'include' }],
    color: '#7c3aed',
    is_preset: true,
  },
  {
    id: 'preset_mobile',
    name: '📱 Mobile Visitors',
    name_zh: '📱 移动端访客',
    description: 'Visitors browsing on mobile phones',
    filters: [{ dim: 'device', value: 'mobile', op: 'include' }],
    color: '#059669',
    is_preset: true,
  },
  {
    id: 'preset_returning',
    name: '👑 Returning Visitors',
    name_zh: '👑 回访老客',
    description: 'Repeat visitors with 2+ recorded sessions on this site',
    filters: [{ dim: 'visitor_type', value: 'returning', op: 'include' }],
    color: '#d97706',
    is_preset: true,
  },
];

// ---------------------------------------------------------------------------
// 3. Public Share Dashboard Privacy Config & Server-Side Masking
// ---------------------------------------------------------------------------

export interface PublicShareConfig {
  /** Hide revenue & RPV metrics on public share dashboard (default true — opt-in) */
  hide_revenue: boolean;
  /** Hide bot/crawler/suspicious counts on public share dashboard */
  hide_bots: boolean;
  /** Show Business Grade (S/A+/A/B/C/D) badge & score */
  show_grade: boolean;
  /** Show channel growth section */
  show_growth: boolean;
  /** Show Core Web Vitals section */
  show_vitals: boolean;
}

export const DEFAULT_PUBLIC_CONFIG: PublicShareConfig = {
  hide_revenue: true,
  hide_bots: false,
  show_grade: true,
  show_growth: true,
  show_vitals: true,
};

export function normalizePublicConfig(input: unknown): PublicShareConfig {
  let obj: Record<string, unknown> = {};
  if (typeof input === 'string' && input.trim()) {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>;
    } catch { /* fall back to defaults */ }
  } else if (input && typeof input === 'object') {
    obj = input as Record<string, unknown>;
  }
  const bool = (k: keyof PublicShareConfig) =>
    typeof obj[k] === 'boolean' ? (obj[k] as boolean) : DEFAULT_PUBLIC_CONFIG[k];
  return {
    hide_revenue: bool('hide_revenue'),
    hide_bots: bool('hide_bots'),
    show_grade: bool('show_grade'),
    show_growth: bool('show_growth'),
    show_vitals: bool('show_vitals'),
  };
}

/** Server-side privacy masking for `/api/public/:site/:tok/overview`. */
export function maskPublicOverview<T extends Record<string, unknown>>(
  raw: T,
  cfg: PublicShareConfig,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  if (cfg.hide_revenue) {
    out.revenue = null;
    out.rpv = null;
    if (out.previous && typeof out.previous === 'object') {
      out.previous = { ...(out.previous as Record<string, unknown>), revenue: null, rpv: null };
    }
    if (out.deltas && typeof out.deltas === 'object') {
      const d = { ...(out.deltas as Record<string, unknown>) };
      delete d.revenue;
      delete d.rpv;
      out.deltas = d;
    }
  }
  if (cfg.hide_bots) {
    const cleanPv = Number(out.clean_count ?? 0);
    const cleanUv = Number(out.uv_clean ?? out.uv ?? 0);
    out.pv = cleanPv;
    out.uv = cleanUv;
    out.uv_suspect = null;
    out.uv_bot = null;
    out.uv_crawler = null;
    out.suspect_count = null;
    out.bot_count = null;
    out.crawler_count = null;
    out.forged_search = null;
    out.bots_hidden = true;
  }
  return out;
}

/** Server-side privacy masking for `/api/public/:site/:tok/breakdown`. */
export function maskPublicBreakdown<T extends { rows?: Array<Record<string, unknown>> }>(
  raw: T,
  cfg: PublicShareConfig,
): T {
  if (!Array.isArray(raw.rows)) return raw;
  const rows = raw.rows.map((r) => {
    const copy = { ...r };
    if (cfg.hide_revenue) {
      delete copy.revenue;
      delete copy.rpv;
      delete copy.paying_visitors;
    }
    if (cfg.hide_bots) {
      if (copy.pv_clean != null) copy.pv = copy.pv_clean;
      delete copy.bot_count;
      delete copy.crawler_count;
    }
    return copy;
  });
  return { ...raw, rows };
}

/** Server-side privacy masking for `/api/public/:site/:tok/timeseries`. */
export function maskPublicTimeseries<T extends { points?: Array<Record<string, unknown>> }>(
  raw: T,
  cfg: PublicShareConfig,
): T {
  if (!cfg.hide_bots || !Array.isArray(raw.points)) return raw;
  const points = raw.points.map((p) => {
    const copy = { ...p };
    copy.invalid = 0;
    return copy;
  });
  return { ...raw, points };
}

// ---------------------------------------------------------------------------
// 4. SSRF-Safe Public HTTPS URL Validation (for proxy connectivity verifier)
// ---------------------------------------------------------------------------

export function validateProxyBaseUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const h = u.hostname.toLowerCase();
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return null;
  if (/^(\d+\.){3}\d+$/.test(h)) {
    const parts = h.split('.').map(Number);
    if (
      parts[0] === 10 || parts[0] === 127 || parts[0] === 0
      || (parts[0] === 169 && parts[1] === 254)
      || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
      || (parts[0] === 192 && parts[1] === 168)
    ) return null;
  }
  if (h.includes(':') || h.startsWith('[')) return null; // block literal IPv6 loopback/ULA
  return u;
}
