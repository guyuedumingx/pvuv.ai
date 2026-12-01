/**
 * Shared revenue attribution helpers: currency normalization, USD conversion,
 * and Stripe / generic payment webhook verification & parsing.
 */

import { hmacHexVerify } from './ids';

/** Approximate static FX rates to USD for common currencies so multi-currency
 *  revenue aggregates cleanly into RPV without external network hops. */
const FX_TO_USD: Record<string, number> = {
  USD: 1,
  EUR: 1.08,
  GBP: 1.27,
  CAD: 0.72,
  AUD: 0.65,
  CNY: 0.14,
  RMB: 0.14,
  JPY: 0.0065,
  HKD: 0.128,
  TWD: 0.031,
  SGD: 0.74,
  KRW: 0.00072,
  CHF: 1.13,
  INR: 0.012,
  BRL: 0.18,
  MXN: 0.052,
};

/** Zero-decimal currencies in Stripe (minor unit IS the main unit). */
const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

export function normalizeCurrency(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6) : '';
  return s || 'USD';
}

export function toUsd(amount: number, currency: string): number {
  const cur = normalizeCurrency(currency);
  const rate = FX_TO_USD[cur] ?? 1;
  return Math.round(amount * rate * 100) / 100;
}

export function stripeMinorToAmount(minor: number, currency: string): number {
  const cur = normalizeCurrency(currency);
  if (ZERO_DECIMAL_CURRENCIES.has(cur)) return minor;
  return Math.round(minor) / 100;
}

export interface ParsedRevenueWebhook {
  order_id: string;
  amount: number;
  currency: string;
  amount_usd: number;
  visitor_id: string | null;
  session_id: string | null;
  user_id: string | null;
  product: string | null;
  source: string | null;
  channel: string | null;
  campaign: string | null;
  landing_page: string | null;
  provider: 'stripe' | 'webhook';
  ts: number;
  metadata: string | null;
}

/** Verify Stripe-Signature header (`t=<sec>,v1=<hex>,...`) with a 5-min replay window. */
export async function verifyStripeSignature(
  secret: string,
  header: string,
  rawBody: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  let timestamp = '';
  const sigs: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') timestamp = v;
    else if (k === 'v1' && v) sigs.push(v);
  }
  const tsSec = parseInt(timestamp, 10);
  if (!Number.isFinite(tsSec) || sigs.length === 0) return false;
  if (Math.abs(nowMs / 1000 - tsSec) > 300) return false;
  const signedPayload = `${timestamp}.${rawBody}`;
  for (const sig of sigs) {
    if (await hmacHexVerify(secret, signedPayload, sig)) return true;
  }
  return false;
}

/** Verify generic webhook signature (`X-PVUV-Signature: sha256=<hex>` or direct secret header). */
export async function verifyGenericWebhook(
  secret: string,
  request: Request,
  rawBody: string,
): Promise<boolean> {
  const sigHeader = request.headers.get('x-pvuv-signature');
  if (sigHeader) {
    const clean = sigHeader.trim().replace(/^sha256=/i, '');
    return hmacHexVerify(secret, rawBody, clean);
  }
  const direct = request.headers.get('x-pvuv-secret')
    ?? (() => {
      const auth = request.headers.get('authorization');
      return auth && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : null;
    })();
  if (!direct) return false;
  // Constant-time compare via HMAC-SHA256 self-verify
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const expected = await crypto.subtle.sign('HMAC', key, encoder.encode('webhook-secret-check'));
  const actual = await crypto.subtle.sign('HMAC', key, encoder.encode(direct === secret ? 'webhook-secret-check' : 'mismatch-' + direct));
  const a = new Uint8Array(expected);
  const b = new Uint8Array(actual);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0 && direct.length === secret.length;
}

function optStr(v: unknown, max: number): string | null {
  if (v === undefined || v === null || v === '') return null;
  return String(v).trim().slice(0, max) || null;
}

/** Parse either a Stripe event (`checkout.session.completed` / `invoice.paid`)
 *  or a generic JSON revenue webhook payload. Returns null for ignored Stripe event types. */
export function parseRevenuePayload(
  parsed: Record<string, unknown>,
  nowMs: number = Date.now(),
): { ignored?: boolean; event?: ParsedRevenueWebhook; error?: string } {
  // Stripe event envelope: { id: 'evt_...', type: 'checkout.session.completed' | 'invoice.paid', data: { object: {...} } }
  if (typeof parsed.type === 'string' && parsed.data && typeof parsed.data === 'object') {
    const evType = parsed.type;
    if (evType !== 'checkout.session.completed' && evType !== 'invoice.paid') {
      return { ignored: true };
    }
    const obj = (parsed.data as Record<string, unknown>).object as Record<string, unknown> | undefined;
    if (!obj || typeof obj !== 'object') return { error: 'missing stripe data.object' };

    const meta = (obj.metadata && typeof obj.metadata === 'object' ? obj.metadata : {}) as Record<string, unknown>;
    const subMeta = (
      obj.subscription_details && typeof obj.subscription_details === 'object'
        ? ((obj.subscription_details as Record<string, unknown>).metadata as Record<string, unknown> | undefined)
        : undefined
    ) || {};
    const m = { ...subMeta, ...meta };

    const currency = normalizeCurrency(obj.currency);
    const minorRaw = evType === 'checkout.session.completed' ? obj.amount_total : obj.amount_paid;
    const minor = typeof minorRaw === 'number' && Number.isFinite(minorRaw) ? minorRaw : 0;
    if (minor <= 0) return { ignored: true };

    const amount = stripeMinorToAmount(minor, currency);
    const amount_usd = toUsd(amount, currency);
    const order_id = optStr(parsed.id ?? obj.id, 128);
    if (!order_id) return { error: 'missing stripe event/object id' };

    // Client reference id may be plain vid or "vid:sid"
    const cref = optStr(obj.client_reference_id, 160);
    let crefVid: string | null = null;
    let crefSid: string | null = null;
    if (cref) {
      const sep = cref.indexOf(':');
      if (sep > 0) {
        crefVid = cref.slice(0, sep).slice(0, 64);
        crefSid = cref.slice(sep + 1).slice(0, 64);
      } else {
        crefVid = cref.slice(0, 64);
      }
    }

    const visitor_id = optStr(m.pvuv_vid ?? m.visitor_id ?? crefVid, 64);
    const session_id = optStr(m.pvuv_sid ?? m.session_id ?? crefSid, 64);
    const user_id = optStr(m.pvuv_uid ?? m.user_id ?? obj.customer, 128);
    const product = optStr(m.product ?? m.plan ?? m.price_id ?? obj.mode, 120);
    const createdSec = typeof parsed.created === 'number' ? parsed.created : typeof obj.created === 'number' ? obj.created : null;
    const ts = createdSec && Number.isFinite(createdSec) ? createdSec * 1000 : nowMs;

    return {
      event: {
        order_id,
        amount,
        currency,
        amount_usd,
        visitor_id,
        session_id,
        user_id,
        product,
        source: optStr(m.utm_source ?? m.source, 120),
        channel: optStr(m.channel, 64),
        campaign: optStr(m.utm_campaign ?? m.campaign, 120),
        landing_page: optStr(m.landing_page, 512),
        provider: 'stripe',
        ts,
        metadata: JSON.stringify({ stripe_type: evType, object_id: optStr(obj.id, 128) }),
      },
    };
  }

  // Generic JSON payload
  const order_id = optStr(parsed.order_id ?? parsed.orderId ?? parsed.id ?? parsed.transaction_id, 128);
  const rawAmount = typeof parsed.amount === 'number' ? parsed.amount
    : typeof parsed.revenue === 'number' ? parsed.revenue
      : typeof parsed.amount === 'string' ? parseFloat(parsed.amount)
        : NaN;
  if (!order_id) return { error: 'order_id is required' };
  if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > 10_000_000) {
    return { error: 'positive numeric amount is required' };
  }
  const currency = normalizeCurrency(parsed.currency);
  const amount = Math.round(rawAmount * 100) / 100;
  const amount_usd = toUsd(amount, currency);
  const meta = (parsed.metadata && typeof parsed.metadata === 'object' ? parsed.metadata : {}) as Record<string, unknown>;
  const rawTs = typeof parsed.ts === 'number' && Number.isFinite(parsed.ts) ? parsed.ts : nowMs;
  const ts = rawTs < 1e12 ? rawTs * 1000 : rawTs;

  return {
    event: {
      order_id,
      amount,
      currency,
      amount_usd,
      visitor_id: optStr(parsed.visitor_id ?? parsed.pvuv_vid ?? meta.pvuv_vid, 64),
      session_id: optStr(parsed.session_id ?? parsed.pvuv_sid ?? meta.pvuv_sid, 64),
      user_id: optStr(parsed.user_id ?? parsed.uid ?? meta.pvuv_uid, 128),
      product: optStr(parsed.product ?? parsed.plan ?? meta.product, 120),
      source: optStr(parsed.source ?? parsed.utm_source, 120),
      channel: optStr(parsed.channel, 64),
      campaign: optStr(parsed.campaign ?? parsed.utm_campaign, 120),
      landing_page: optStr(parsed.landing_page, 512),
      provider: 'webhook',
      ts,
      metadata: Object.keys(meta).length ? JSON.stringify(meta).slice(0, 1024) : null,
    },
  };
}
