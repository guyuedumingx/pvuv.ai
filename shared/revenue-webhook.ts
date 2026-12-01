/**
 * Server-side payment webhook handler shared by workers/ingest and workers/api.
 *   POST /v1/webhooks/revenue/:siteId
 * Supports Stripe (`checkout.session.completed`, `invoice.paid` with
 * Stripe-Signature verification) and generic JSON webhooks (`X-PVUV-Signature`
 * HMAC-SHA256 or `X-PVUV-Secret` / `Authorization: Bearer <secret>`).
 * Idempotent by (site_id, order_id) so retries never double-count revenue.
 */

import {
  verifyStripeSignature,
  verifyGenericWebhook,
  parseRevenuePayload,
} from './revenue';

const MAX_WEBHOOK_BYTES = 128 * 1024;

/** Minimal structural D1 shape so shared/ stays independent of Workers global types. */
interface WebhookDB {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T = Record<string, unknown>>(): Promise<T | null>;
      run(): Promise<{ meta?: { changes?: number } }>;
    };
  };
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type, stripe-signature, x-pvuv-signature, x-pvuv-secret, authorization',
    },
  });
}

export async function handleRevenueWebhook(
  request: Request,
  db: WebhookDB,
  siteId: string,
  nowMs: number = Date.now(),
): Promise<Response> {
  if (!/^[A-Za-z0-9_-]{4,32}$/.test(siteId)) return jsonResp({ error: 'invalid site_id' }, 400);

  const cl = parseInt(request.headers.get('content-length') ?? '0', 10);
  if (cl > MAX_WEBHOOK_BYTES) return jsonResp({ error: 'payload too large' }, 413);
  const rawBody = await request.text();
  if (rawBody.length > MAX_WEBHOOK_BYTES) return jsonResp({ error: 'payload too large' }, 413);

  const site = await db
    .prepare('SELECT site_id, status, webhook_secret FROM sites WHERE site_id = ? AND deleted_at IS NULL')
    .bind(siteId)
    .first<{ site_id: string; status: string; webhook_secret: string | null }>();
  if (!site || site.status !== 'active') return jsonResp({ error: 'site not found' }, 404);
  if (!site.webhook_secret) return jsonResp({ error: 'webhook secret not configured' }, 403);

  const stripeSig = request.headers.get('stripe-signature');
  const verified = stripeSig
    ? await verifyStripeSignature(site.webhook_secret, stripeSig, rawBody, nowMs)
    : await verifyGenericWebhook(site.webhook_secret, request, rawBody);
  if (!verified) return jsonResp({ error: 'invalid webhook signature' }, 401);

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(rawBody);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return jsonResp({ error: 'bad json' }, 400);
    parsed = raw as Record<string, unknown>;
  } catch {
    return jsonResp({ error: 'bad json' }, 400);
  }

  const out = parseRevenuePayload(parsed, nowMs);
  if (out.ignored) return jsonResp({ ok: true, ignored: true });
  if (out.error || !out.event) return jsonResp({ error: out.error || 'invalid payload' }, 400);

  const ev = out.event;
  let vid = ev.visitor_id;
  let sid = ev.session_id;
  let source = ev.source;
  let channel = ev.channel;
  let campaign = ev.campaign;
  let landing = ev.landing_page;

  // Attribute to visitor/session in D1 when ids are available
  try {
    if (!vid && ev.user_id) {
      const idRow = await db
        .prepare('SELECT visitor_id FROM identities WHERE site_id = ? AND user_id = ? ORDER BY last_seen DESC LIMIT 1')
        .bind(siteId, ev.user_id)
        .first<{ visitor_id: string }>();
      if (idRow?.visitor_id) vid = idRow.visitor_id;
    }
    type SessRow = {
      session_id: string; visitor_id: string;
      source: string | null; channel: string | null; campaign: string | null; entry_page: string | null;
    };
    let sess: SessRow | null = null;
    if (sid) {
      sess = await db
        .prepare('SELECT session_id, visitor_id, source, channel, campaign, entry_page FROM sessions WHERE site_id = ? AND session_id = ? LIMIT 1')
        .bind(siteId, sid)
        .first<SessRow>();
    }
    if (!sess && vid) {
      sess = await db
        .prepare('SELECT session_id, visitor_id, source, channel, campaign, entry_page FROM sessions WHERE site_id = ? AND visitor_id = ? ORDER BY started_at DESC LIMIT 1')
        .bind(siteId, vid)
        .first<SessRow>();
    }
    if (sess) {
      vid = vid ?? sess.visitor_id;
      sid = sid ?? sess.session_id;
      source = source ?? sess.source;
      channel = channel ?? sess.channel;
      campaign = campaign ?? sess.campaign;
      landing = landing ?? sess.entry_page;
    }
  } catch {
    /* session attribution lookup is best-effort; never drop a valid revenue event */
  }

  const res = await db
    .prepare(`
      INSERT OR IGNORE INTO revenue_events (
        site_id, order_id, visitor_id, session_id, user_id,
        amount, currency, amount_usd, product,
        source, channel, campaign, landing_page,
        provider, metadata, ts, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .bind(
      siteId, ev.order_id, vid, sid, ev.user_id,
      ev.amount, ev.currency, ev.amount_usd, ev.product,
      source, channel, campaign, landing,
      ev.provider, ev.metadata, ev.ts, nowMs,
    )
    .run();

  const deduplicated = (res.meta?.changes ?? 0) === 0;
  return jsonResp({
    ok: true,
    deduplicated,
    order_id: ev.order_id,
    amount: ev.amount,
    currency: ev.currency,
    amount_usd: ev.amount_usd,
    attributed: { visitor_id: vid, session_id: sid, source, channel, campaign, landing_page: landing },
  });
}
