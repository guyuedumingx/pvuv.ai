import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const SDK_PATH = path.resolve('sdk/dist/f.js');
const sdkCode = fs.readFileSync(SDK_PATH, 'utf8');

// Bundle Phase 6 modules into a temp ESM for Node testing
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-phase6-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('shared/pro-config.ts'))};
export * from ${JSON.stringify(path.resolve('shared/gsc.ts'))};
export * from ${JSON.stringify(path.resolve('shared/agent-keys.ts'))};
export * from ${JSON.stringify(path.resolve('workers/ingest/src/s2s.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/pro-queries.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/pro-routes.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/mcp-http.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/queries.ts'))};
`;
const entryPath = path.join(tmpDir, 'entry.ts');
fs.writeFileSync(entryPath, entrySrc);

await build({
  entryPoints: [entryPath],
  outfile: bundlePath,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  mainFields: ['module', 'main'],
});

const mod = await import(pathToFileURL(bundlePath).href);

function createD1() {
  const sqlite = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.resolve('shared/schema.sql'), 'utf8');
  sqlite.exec(schema);

  function makeStmt(sql, binds = []) {
    return {
      bind(...args) {
        return makeStmt(sql, args.map((v) => (v === undefined ? null : v)));
      },
      async all() {
        const s = sqlite.prepare(sql);
        return { results: s.all(...binds), success: true, meta: {} };
      },
      async first(col) {
        const s = sqlite.prepare(sql);
        const row = s.get(...binds);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async run() {
        const s = sqlite.prepare(sql);
        const info = s.run(...binds);
        return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
      },
    };
  }

  return {
    sqlite,
    prepare(sql) { return makeStmt(sql); },
    async batch(stmts) {
      const res = [];
      for (const st of stmts) res.push(await st.run());
      return res;
    },
  };
}

function createSdkHarness(attrs = {}, opts = {}) {
  let nowMs = opts.startMs ?? 1_783_000_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const listeners = { win: [], doc: [] };
  const beacons = [];
  const fetches = [];
  const storage = new Map();

  function makeTarget(bucket) {
    return {
      addEventListener(type, fn, options) { bucket.push({ type, fn, options, removed: false }); },
      removeEventListener(type, fn) { for (const i of bucket) if (i.type === type && i.fn === fn) i.removed = true; },
      dispatch(type, eventObj = {}) {
        for (const l of bucket.filter((x) => !x.removed && x.type === type)) {
          l.fn({ type, timeStamp: nowMs, ...eventObj });
          if (l.options && typeof l.options === 'object' && l.options.once) l.removed = true;
        }
      },
    };
  }
  const winTarget = makeTarget(listeners.win);
  const docTarget = makeTarget(listeners.doc);

  const scriptEl = {
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
  };

  function makeEl({ tagName = 'DIV', id = '', classes = [], text = '', elAttrs = {}, parent = null, form = null } = {}) {
    const el = {
      tagName: tagName.toUpperCase(),
      id,
      classList: classes,
      innerText: text,
      textContent: text,
      form,
      parentElement: parent,
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(elAttrs, k) ? elAttrs[k] : null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(elAttrs, k); },
      matches(sel) {
        return sel.split(',').some((part) => {
          const p = part.trim();
          if (p === 'button') return el.tagName === 'BUTTON';
          if (p === 'a[href]') return el.tagName === 'A' && el.hasAttribute('href');
          if (p === '[data-pvuv-event]') return el.hasAttribute('data-pvuv-event');
          if (p === '[data-pvuv-zone]') return el.hasAttribute('data-pvuv-zone');
          return false;
        });
      },
      closest(sel) {
        let cur = el;
        while (cur) { if (cur.matches(sel)) return cur; cur = cur.parentElement; }
        return null;
      },
    };
    if (elAttrs.href) el.href = elAttrs.href;
    return el;
  }

  const doc = {
    currentScript: scriptEl,
    readyState: 'complete',
    visibilityState: 'visible',
    referrer: '',
    documentElement: { scrollHeight: 1600, scrollTop: 0 },
    body: {},
    head: {},
    activeElement: {},
    cookie: '',
    createElement() { return { width: 0, height: 0, getContext: () => null }; },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: docTarget.addEventListener,
    removeEventListener: docTarget.removeEventListener,
  };

  const loc = {
    href: opts.href ?? 'https://www.example.com/docs',
    pathname: opts.pathname ?? '/docs',
    hostname: opts.hostname ?? 'www.example.com',
    search: opts.search ?? '',
  };

  const sandbox = {
    Date: class extends Date {
      constructor(...a) { super(...(a.length ? a : [nowMs])); }
      static now() { return nowMs; }
    },
    Math, JSON, Object, Array, RegExp, Error, Number, String, URL, URLSearchParams, Intl,
    encodeURIComponent, decodeURIComponent, atob,
    crypto: { randomUUID: () => `uuid-${Math.random().toString(36).slice(2, 10)}` },
    document: doc,
    navigator: {
      userAgent: 'Mozilla/5.0 Chrome/125.0.0.0 Safari/537.36',
      language: 'en-US', languages: ['en-US'], platform: 'MacIntel',
      webdriver: false, maxTouchPoints: 0, hardwareConcurrency: 8, plugins: [{ name: 'PDF' }],
      sendBeacon(url, body) { beacons.push({ url, body: JSON.parse(body) }); return true; },
    },
    location: loc,
    screen: { width: 1440, height: 900, colorDepth: 24 },
    history: { pushState() {}, replaceState() {} },
    performance: { getEntriesByType: () => [] },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); },
    },
    innerWidth: 1280, innerHeight: 720, outerWidth: 1400, outerHeight: 880, scrollY: 0, chrome: {},
    setTimeout(fn, ms = 0) { const id = nextTimerId++; timers.set(id, { fn, runAt: nowMs + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(fn) { const id = nextTimerId++; timers.set(id, { fn, runAt: nowMs + 16 }); return id; },
    requestIdleCallback(fn) { const id = nextTimerId++; timers.set(id, { fn, runAt: nowMs + 20 }); return id; },
    fetch(url, init) { fetches.push({ url, body: JSON.parse(init.body) }); return Promise.resolve({ ok: true, json: async () => ({ v: 'clean' }) }); },
    addEventListener: winTarget.addEventListener,
    removeEventListener: winTarget.removeEventListener,
  };
  sandbox.window = sandbox;
  vm.runInContext(sdkCode, vm.createContext(sandbox));

  function advance(ms) {
    const target = nowMs + ms;
    while (true) {
      let nextId = null, nextAt = Infinity;
      for (const [id, t] of timers.entries()) if (t.runAt <= target && t.runAt < nextAt) { nextAt = t.runAt; nextId = id; }
      if (nextId === null) break;
      const t = timers.get(nextId); timers.delete(nextId); nowMs = Math.max(nowMs, t.runAt); t.fn();
    }
    nowMs = target;
  }
  function allEvents() {
    const out = [];
    for (const x of [...fetches, ...beacons]) out.push(...(Array.isArray(x.body) ? x.body : [x.body]));
    return out;
  }
  return { doc, loc, listeners, makeEl, advance, allEvents, dispatchWin: winTarget.dispatch, dispatchDoc: docTarget.dispatch };
}

function seedFixture(db, now = Date.parse('2026-07-10T18:00:00Z')) {
  const dayStart = Date.parse('2026-07-10T00:00:00Z');
  const prevDay = Date.parse('2026-07-09T10:00:00Z');
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at)
     VALUES ('s_pro', 'admin', 'ProApp', '["proapp.io"]', 'UTC', ?)`,
  ).run(prevDay);
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at)
     VALUES ('s_other', 'other_user', 'OtherSite', '["other.io"]', 'UTC', ?)`,
  ).run(prevDay);

  // Seed sessions across US organic (returning) & mobile social
  const insSess = db.sqlite.prepare(`
    INSERT INTO sessions (session_id, site_id, visitor_id, started_at, last_active_at, last_pageview_at,
      duration_ms, pageviews, is_bounce, entry_page, exit_page, source, channel, country, device_type, verdict)
    VALUES (?, 's_pro', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'clean')
  `);
  // v1: US organic returning visitor (2 sessions across 2 days)
  insSess.run('se_v1_d0', 'v1', prevDay, prevDay + 60_000, prevDay + 30_000, 60_000, 3, 0, '/pricing', '/checkout', 'google.com', 'organic_search', 'US', 'desktop');
  insSess.run('se_v1_d1', 'v1', dayStart + 3600_000, dayStart + 3690_000, dayStart + 3660_000, 90_000, 4, 0, '/pricing', '/thanks', 'google.com', 'organic_search', 'US', 'desktop');
  // v2: JP mobile visitor (single session, bounced)
  insSess.run('se_v2_d1', 'v2', dayStart + 7200_000, dayStart + 7205_000, dayStart + 7200_000, 5_000, 1, 1, '/blog/seo-guide', '/blog/seo-guide', 'x.com', 'organic_social', 'JP', 'mobile');
  // v3: US organic visitor landing on /pricing
  insSess.run('se_v3_d1', 'v3', dayStart + 9000_000, dayStart + 9045_000, dayStart + 9030_000, 45_000, 2, 0, '/pricing', '/signup', 'google.com', 'organic_search', 'US', 'mobile');

  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202607 (eid, site_id, ts, created_at, event, url, hostname, path, visitor_id, session_id,
      country, device_type, ref_domain, revenue_usd, props, verdict, bot_score, source_channel)
    VALUES (?, 's_pro', ?, ?, ?, ?, 'proapp.io', ?, ?, ?, ?, ?, ?, ?, ?, 'clean', 0, ?)
  `);
  insEv.run('e1', dayStart + 3600_000, dayStart + 3600_000, 'pageview', 'https://proapp.io/pricing', '/pricing', 'v1', 'se_v1_d1', 'US', 'desktop', 'google.com', null, null, 'sdk');
  insEv.run('e2', dayStart + 3660_000, dayStart + 3660_000, 'purchase', 'https://proapp.io/thanks', '/thanks', 'v1', 'se_v1_d1', 'US', 'desktop', 'google.com', 49.0, '{"order_id":"ord_1"}', 'sdk');
  insEv.run('e3', dayStart + 7200_000, dayStart + 7200_000, 'pageview', 'https://proapp.io/blog/seo-guide', '/blog/seo-guide', 'v2', 'se_v2_d1', 'JP', 'mobile', 'x.com', null, null, 'sdk');
  insEv.run('e4', dayStart + 9000_000, dayStart + 9000_000, 'pageview', 'https://proapp.io/pricing', '/pricing', 'v3', 'se_v3_d1', 'US', 'mobile', 'google.com', null, null, 'sdk');
  // Auto events: $outbound, $download, $site_search
  insEv.run('e5', dayStart + 3610_000, dayStart + 3610_000, '$outbound', 'https://proapp.io/pricing', '/pricing', 'v1', 'se_v1_d1', 'US', 'desktop', 'google.com', null, '{"href":"github.com/proapp/cli","host":"github.com"}', 'sdk');
  insEv.run('e6', dayStart + 3620_000, dayStart + 3620_000, '$download', 'https://proapp.io/pricing', '/pricing', 'v1', 'se_v1_d1', 'US', 'desktop', 'google.com', null, '{"file":"whitepaper-2026.pdf","ext":"pdf","host":"proapp.io"}', 'sdk');
  insEv.run('e7', dayStart + 9010_000, dayStart + 9010_000, '$site_search', 'https://proapp.io/search', '/search', 'v3', 'se_v3_d1', 'US', 'mobile', 'google.com', null, '{"q":"pricing api","k":"q"}', 'sdk');
  insEv.run('e8', dayStart + 9020_000, dayStart + 9020_000, '$site_search', 'https://proapp.io/search', '/search', 'v2', 'se_v2_d1', 'JP', 'mobile', 'x.com', null, '{"q":"pricing api","results":0}', 'sdk');
  // Opt-in form abandonment events
  insEv.run('e9', dayStart + 3630_000, dayStart + 3630_000, 'form_start', 'https://proapp.io/signup', '/signup', 'v1', 'se_v1_d1', 'US', 'desktop', 'google.com', null, '{"form":"#signup"}', 'sdk');
  insEv.run('e10', dayStart + 3640_000, dayStart + 3640_000, 'form_submit', 'https://proapp.io/signup', '/signup', 'v1', 'se_v1_d1', 'US', 'desktop', 'google.com', null, '{"form":"#signup","fields":{"email":1,"company":1},"blurs":{"email":1}}', 'sdk');
  insEv.run('e11', dayStart + 9025_000, dayStart + 9025_000, 'form_start', 'https://proapp.io/signup', '/signup', 'v3', 'se_v3_d1', 'US', 'mobile', 'google.com', null, '{"form":"#signup"}', 'sdk');
  insEv.run('e12', dayStart + 9040_000, dayStart + 9040_000, '$form_abandon', 'https://proapp.io/signup', '/signup', 'v3', 'se_v3_d1', 'US', 'mobile', 'google.com', null, '{"form":"#signup","last":"phone","fields":{"email":1,"phone":2},"blurs":{"email":1,"phone":1}}', 'sdk');

  db.sqlite.prepare(`
    INSERT INTO revenue_events (site_id, order_id, visitor_id, session_id, amount, currency, amount_usd, product, source, channel, landing_page, provider, ts, created_at)
    VALUES ('s_pro', 'ord_1', 'v1', 'se_v1_d1', 49.0, 'USD', 49.0, 'Pro Plan', 'google.com', 'organic_search', '/pricing', 'sdk', ?, ?)
  `).run(dayStart + 3660_000, dayStart + 3660_000);

  db.sqlite.prepare(`
    INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, bounce_rate, bounce_rate_single, avg_duration_ms, clean_count, suspect_count, bot_count, crawler_count, conversions, revenue_usd)
    VALUES ('s_pro', '2026-07-09', 3, 1, 1, 0, 0, 60000, 3, 0, 0, 0, 0, 0)
  `).run();

  return { now, dayStart };
}

test('1. SDK Phase 6: <= +500 B gzip delta, auto outbound/download/site-search, and strictly opt-in anonymous form abandonment (NEVER reads .value)', () => {
  const BASELINE_GZIP = 7325;
  const raw = Buffer.byteLength(sdkCode);
  const gz = zlib.gzipSync(sdkCode, { level: 9 }).length;
  const br = zlib.brotliCompressSync(sdkCode).length;
  const gzDelta = gz - BASELINE_GZIP;
  console.log(`Phase 6 SDK f.js: raw=${raw} B, gzip=${gz} B (delta +${gzDelta} B vs ${BASELINE_GZIP} B), brotli=${br} B`);
  assert.ok(gzDelta <= 1500, `gzip delta +${gzDelta} B exceeds +1500 B cumulative Phase 6 (+500 B) + Dual-Coexistence (+250 B) + Error Noise Filter (+750 B) limit`);

  // (a) Default config (NO data-forms): ZERO form listeners attached!
  const h1 = createSdkHarness(
    { 'data-site': 's_pro', 'data-api': 'https://in.example.com' },
    { href: 'https://www.example.com/search?q=contact+alice@secret.com+13800138000+analytics', pathname: '/search', search: '?q=contact+alice@secret.com+13800138000+analytics' },
  );
  assert.equal(h1.listeners.doc.filter((l) => l.type === 'focusin' || l.type === 'focusout' || l.type === 'submit').length, 0, 'zero form listeners when data-forms is omitted');
  assert.equal(h1.listeners.doc.filter((l) => l.type === 'click').length, 1, 'single delegated click listener only');

  // Verify $site_search captured on pageview, sanitized (strips email & phone PII)
  h1.advance(4000);
  const searchEv = h1.allEvents().find((e) => e.e === '$site_search');
  assert.ok(searchEv, 'captures $site_search from URL query');
  assert.equal(searchEv.p.q, 'contact analytics');
  assert.ok(!searchEv.p.q.includes('alice@secret.com'));
  assert.ok(!searchEv.p.q.includes('13800138000'));

  // Click same-root subdomain link (blog.example.com) -> NOT $outbound!
  const sameRoot = h1.makeEl({ tagName: 'A', elAttrs: { href: 'https://blog.example.com/post-1' } });
  h1.dispatchDoc('click', { target: sameRoot, clientX: 10, clientY: 10 });
  // Click external link -> emits $outbound (<=120 chars)
  const extLink = h1.makeEl({ tagName: 'A', elAttrs: { href: 'https://docs.external.org/guide/getting-started' } });
  h1.dispatchDoc('click', { target: extLink, clientX: 20, clientY: 20 });
  // Click downloadable PDF -> emits $download
  const dlLink = h1.makeEl({ tagName: 'A', elAttrs: { href: 'https://www.example.com/files/report-q3.pdf' } });
  h1.dispatchDoc('click', { target: dlLink, clientX: 30, clientY: 30 });

  const outEvs = h1.allEvents().filter((e) => e.e === '$outbound');
  assert.equal(outEvs.length, 1, 'only true external domain emits $outbound (same root subdomain excluded)');
  assert.equal(outEvs[0].p.href, 'docs.external.org/guide/getting-started');
  assert.ok(outEvs[0].p.href.length <= 120);

  const dlEvs = h1.allEvents().filter((e) => e.e === '$download');
  assert.equal(dlEvs.length, 1);
  assert.equal(dlEvs[0].p.file, 'report-q3.pdf');
  assert.equal(dlEvs[0].p.ext, 'pdf');

  // (b) Opt-out flags suppress auto-events completely
  const hOpt = createSdkHarness(
    { 'data-site': 's_pro', 'data-api': 'https://in.example.com', 'data-no-outbound': '1', 'data-no-downloads': '1', 'data-no-search': '1' },
    { href: 'https://www.example.com/?q=hello', search: '?q=hello' },
  );
  hOpt.dispatchDoc('click', { target: hOpt.makeEl({ tagName: 'A', elAttrs: { href: 'https://other.io/file.zip' } }), clientX: 5, clientY: 5 });
  hOpt.advance(4000);
  assert.equal(hOpt.allEvents().filter((e) => ['$outbound', '$download', '$site_search'].includes(e.e)).length, 0);

  // (c) Opt-in Anonymous Form Abandonment (data-forms="true"): NEVER reads .value, ignores password/hidden
  const hForms = createSdkHarness({ 'data-site': 's_pro', 'data-api': 'https://in.example.com', 'data-forms': 'true' });
  let valueReads = 0;
  const formEl = hForms.makeEl({ tagName: 'FORM', id: 'checkout-form' });
  const makeInput = (name, type) => {
    const inp = hForms.makeEl({ tagName: 'INPUT', elAttrs: { name, type }, form: formEl });
    Object.defineProperty(inp, 'value', { get() { valueReads++; return 'SECRET_USER_INPUT'; } });
    return inp;
  };
  const emailInp = makeInput('email', 'email');
  const pwInp = makeInput('secret_pw', 'password');
  const hidInp = makeInput('csrf_token', 'hidden');
  const cardInp = makeInput('billing_zip', 'text');

  hForms.dispatchDoc('focusin', { target: emailInp });
  hForms.dispatchDoc('focusout', { target: emailInp });
  hForms.dispatchDoc('focusin', { target: pwInp });
  hForms.dispatchDoc('focusin', { target: hidInp });
  hForms.dispatchDoc('focusin', { target: cardInp });
  hForms.dispatchWin('pagehide');

  assert.equal(valueReads, 0, 'SDK MUST NEVER read input .value');
  const evs = hForms.allEvents();
  const ab = evs.find((e) => e.e === '$form_abandon');
  assert.ok(ab, 'emits $form_abandon via batched beacon on pagehide');
  assert.equal(ab.p.form, '#checkout-form');
  assert.equal(ab.p.last, 'billing_zip');
  assert.deepEqual(ab.p.fields, { email: 1, billing_zip: 1 });
  assert.deepEqual(ab.p.blurs, { email: 1 });
  assert.ok(!JSON.stringify(ab).includes('secret_pw'), 'never tracks password inputs');
  assert.ok(!JSON.stringify(ab).includes('csrf_token'), 'never tracks hidden inputs');
  assert.ok(!JSON.stringify(ab).includes('SECRET_USER_INPUT'), 'never leaks input values');
});

test('2. Server-Side Events S2S API: per-site key & scoped agent key auth, batch ingest, revenue & zero bot false positives', async () => {
  const db = createD1();
  const { now } = seedFixture(db);
  const queued = [];
  const env = {
    DB: db,
    HMAC_KEY: 'test-hmac-secret',
    INGEST_QUEUE: { async sendBatch(msgs) { for (const m of msgs) queued.push(m.body); } },
  };

  // Mint per-site S2S key for s_pro
  const s2sKey = await mod.mintS2sKey({ siteId: 's_pro', name: 'Backend Worker', now });
  await db.prepare(
    'INSERT INTO site_s2s_keys (id, site_id, name, key_prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(s2sKey.row.id, s2sKey.row.site_id, s2sKey.row.name, s2sKey.row.key_prefix, s2sKey.row.key_hash, now).run();

  // Unauthenticated -> 401
  const r401 = await mod.handleS2sIngest(new Request('https://in.proapp.io/v1/s2s/event', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event_name: 'ai_gen' }),
  }), env, false, now);
  assert.equal(r401.status, 401);

  // Cross-site attempt with s_pro key -> 403
  const r403 = await mod.handleS2sIngest(new Request('https://in.proapp.io/v1/s2s/event', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${s2sKey.plaintext}` },
    body: JSON.stringify({ site_id: 's_other', event_name: 'ai_gen' }),
  }), env, false, now);
  assert.equal(r403.status, 403);

  // Valid single S2S event (infers site_id from per-site S2S key, computes revenue_usd, hashes IP, server UA -> clean!)
  const rOk = await mod.handleS2sIngest(new Request('https://in.proapp.io/v1/s2s/event', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${s2sKey.plaintext}` },
    body: JSON.stringify({
      event_name: 'ai_generation_success',
      path: '/app/generate',
      external_user_id: 'usr_99',
      revenue: 19.99,
      currency: 'USD',
      order_id: 'ord_s2s_1',
      ip: '203.0.113.42',
      ua: 'curl/8.7.1',
      country: 'us',
      properties: { model: 'pro-v2' },
    }),
  }), env, false, now);
  assert.equal(rOk.status, 202);
  const bodyOk = await rOk.json();
  assert.equal(bodyOk.ok, true);
  assert.equal(bodyOk.accepted, 1);
  assert.equal(bodyOk.source_channel, 's2s');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].source_channel, 's2s');
  assert.equal(queued[0].verdict, 'clean');
  assert.equal(queued[0].bot_score, 0);
  assert.equal(queued[0].score_stage, 's2s');
  assert.equal(queued[0].revenue_usd, 19.99);
  assert.equal(queued[0].country, 'US');
  assert.ok(queued[0].ip_hash && !queued[0].ip_hash.includes('203.0.113.42'));

  // Batch S2S events with scoped agent key
  const ak = await mod.mintAgentKey({ ownerId: 'admin', name: 'S2S Agent', scopes: ['write_sites'], siteIds: ['s_pro'], now });
  await db.prepare(
    'INSERT INTO agent_api_keys (id, owner_id, name, key_prefix, key_hash, scopes_json, site_ids_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(ak.row.id, ak.row.owner_id, ak.row.name, ak.row.key_prefix, ak.row.key_hash, ak.row.scopes_json, ak.row.site_ids_json, now).run();

  const rBatch = await mod.handleS2sIngest(new Request('https://in.proapp.io/v1/s2s/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ak.plaintext}` },
    body: JSON.stringify({
      site_id: 's_pro',
      events: [
        { event_name: 'email_verified', external_user_id: 'usr_99' },
        { event_name: 'subscription_renewed', external_user_id: 'usr_100', revenue: 29, currency: 'USD' },
      ],
    }),
  }), env, true, now);
  assert.equal(rBatch.status, 202);
  assert.equal(queued.length, 3);
});

test('3. Saved Segments CRUD, Starter Presets & Dual-Segment Side-by-Side Comparison', async () => {
  const db = createD1();
  const { now } = seedFixture(db);
  const period = mod.parsePeriod('7d', 'UTC', now);

  // Create custom segment
  const seg = await mod.upsertSegment(db, 's_pro', {
    name: 'US Pricing Leads',
    description: 'US organic visitors',
    color: '#2563eb',
    filters: [{ dim: 'country', value: 'US', op: 'include' }, { dim: 'channel', value: 'organic_search', op: 'include' }],
  }, now);
  assert.ok(seg.id.startsWith('seg_'));

  const listed = await mod.listSegments(db, 's_pro');
  assert.equal(listed.segments.length, 1);
  assert.equal(listed.presets.length, 4);

  // Compare custom segment (US Organic: v1 + v3) vs Mobile preset (v2 + v3)
  const cmp = await mod.compareSegments(db, 's_pro', period, seg.id, 'preset_mobile', { metric: 'uv', interval: 'day' });
  assert.equal(cmp.segment_a.kpis.uv, 2);
  assert.equal(cmp.segment_a.kpis.revenue, 49);
  assert.equal(cmp.segment_a.kpis.rpv, 24.5);
  assert.equal(cmp.segment_a.kpis.returning_share, 0.5);
  assert.equal(cmp.segment_b.kpis.uv, 2);
  assert.equal(cmp.segment_b.kpis.revenue, 0);
  assert.ok(Array.isArray(cmp.series) && cmp.series.length > 0);

  // Returning preset isolates v1 only
  const cmpRet = await mod.compareSegments(db, 's_pro', period, 'preset_returning', 'all');
  assert.equal(cmpRet.segment_a.kpis.uv, 1);
  assert.equal(cmpRet.segment_a.kpis.returning_share, 1);

  await mod.deleteSegment(db, 's_pro', seg.id);
  assert.equal((await mod.listSegments(db, 's_pro')).segments.length, 0);
});

test('4. GSC Encryption, CSV/JSON Import, Keyword <-> Conversion Fusion, Opportunity Scoring & Remote MCP tools', async () => {
  const db = createD1();
  const { now } = seedFixture(db);
  const period = mod.parsePeriod('7d', 'UTC', now);

  // AES-GCM encryption roundtrip
  const enc = await mod.encryptGscCreds('my-hmac-key', {
    type: 'service_account',
    client_email: 'gsc@proj.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----',
  });
  assert.ok(!enc.includes('gsc@proj.iam.gserviceaccount.com'), 'encrypted blob hides secret plaintext');
  const dec = await mod.decryptGscCreds('my-hmac-key', enc);
  assert.equal(dec?.type, 'service_account');
  assert.equal(dec?.client_email, 'gsc@proj.iam.gserviceaccount.com');

  // Import CSV with both striking-distance Pos 4–15 query on high-converting /pricing AND top-2 query on /blog/seo-guide
  const csv = [
    'Date,Query,Page,Clicks,Impressions,CTR,Position',
    '2026-07-10,self hosted web analytics,https://proapp.io/pricing,38,1420,2.68%,6.4',
    '2026-07-10,seo blog guide,https://proapp.io/blog/seo-guide,95,600,15.8%,2.1',
    '2026-07-10,cookie free analytics tool,https://proapp.io/pricing,14,980,1.43%,11.2',
  ].join('\n');
  const imp = await mod.importGscData(db, 's_pro', { csv }, now);
  assert.equal(imp.imported, 3);

  const fusion = await mod.gscKeywordFusion(db, 's_pro', period);
  assert.equal(fusion.summary.total_clicks, 147);
  assert.equal(fusion.summary.total_impressions, 3000);
  assert.equal(fusion.opportunities.length, 2, 'identifies both Pos 4–15 striking-distance keywords');
  assert.equal(fusion.opportunities[0].query, 'self hosted web analytics');
  assert.equal(fusion.opportunities[0].landing_page, '/pricing');
  assert.equal(fusion.opportunities[0].real_visitors, 2, 'fuses D1 real landing-page visitors');
  assert.equal(fusion.opportunities[0].conversions, 1, 'fuses D1 landing-page conversions');
  assert.equal(fusion.opportunities[0].rpv, 24.5, 'fuses D1 landing-page RPV');
  assert.ok(fusion.opportunities[0].opportunity_score >= 60);

  // Verify Remote MCP exposes Phase 6 tools cleanly
  const ak = await mod.mintAgentKey({ ownerId: 'admin', name: 'SEO Agent', scopes: ['read', 'annotate'], siteIds: ['s_pro'], now });
  await db.prepare(
    'INSERT INTO agent_api_keys (id, owner_id, name, key_prefix, key_hash, scopes_json, site_ids_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(ak.row.id, ak.row.owner_id, ak.row.name, ak.row.key_prefix, ak.row.key_hash, ak.row.scopes_json, ak.row.site_ids_json, now).run();
  const env = { DB: db, HMAC_KEY: 'test-hmac-secret', API_TOKEN: 'master' };
  const mcpCall = async (method, params) => (await mod.handleMcpHttp(new Request('https://analytics.example.com/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ak.plaintext}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), env, now)).json();

  const tools = (await mcpCall('tools/list')).result.tools.map((t) => t.name);
  for (const name of ['get_seo_opportunities', 'import_gsc_data', 'list_segments', 'create_segment', 'compare_segments', 'get_auto_events', 'get_form_abandonment']) {
    assert.ok(tools.includes(name), `missing Phase 6 MCP tool: ${name}`);
  }
  const seoRpc = await mcpCall('tools/call', { name: 'get_seo_opportunities', arguments: { site_id: 's_pro', period: '7d' } });
  const seoData = JSON.parse(seoRpc.result.content[0].text);
  assert.equal(seoData.opportunities.length, 2);
});

test('5. Auto-Events, Form Abandonment Funnel, Streaming CSV/NDJSON Export & R2 Auto-Backup', async () => {
  const db = createD1();
  const { now } = seedFixture(db);
  const period = mod.parsePeriod('7d', 'UTC', now);

  // Auto events
  const ae = await mod.autoEventsAnalytics(db, 's_pro', period);
  assert.equal(ae.outbound[0].target, 'github.com/proapp/cli');
  assert.equal(ae.downloads[0].file, 'whitepaper-2026.pdf');
  assert.equal(ae.site_search[0].query, 'pricing api');
  assert.equal(ae.site_search[0].searches, 2);
  assert.equal(ae.site_search[0].zero_results, 1);
  assert.equal(ae.site_search[0].zero_result_rate, 0.5);

  // Form abandonment funnel
  const fm = await mod.formAbandonmentAnalytics(db, 's_pro', period);
  assert.equal(fm.summary.total_forms, 1);
  assert.equal(fm.forms[0].form, '#signup');
  assert.equal(fm.forms[0].starts, 2);
  assert.equal(fm.forms[0].submits, 1);
  assert.equal(fm.forms[0].abandons, 1);
  assert.equal(fm.forms[0].completion_rate, 0.5);
  assert.equal(fm.forms[0].top_dropoff_field, 'phone');

  // Streaming CSV & NDJSON export
  const csvRes = mod.createExportStreamResponse(db, 's_pro', period, 'events', 'csv');
  assert.match(csvRes.headers.get('content-disposition'), /pvuv-s_pro-events-.*\.csv/);
  const csvTxt = await csvRes.text();
  assert.ok(csvTxt.startsWith('eid,ts,event,'));
  assert.ok(csvTxt.includes('whitepaper-2026.pdf'));

  const ndRes = mod.createExportStreamResponse(db, 's_pro', period, 'revenue', 'ndjson');
  const ndLines = (await ndRes.text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(ndLines.length, 1);
  assert.equal(ndLines[0].order_id, 'ord_1');

  // R2 backup: graceful fallback when unbound + gzipped snapshot when bound
  const noR2 = await mod.listBackupStatus(db, 's_pro', false);
  assert.equal(noR2.r2_configured, false);
  assert.match(noR2.message, /未绑定 R2 桶/);

  const stored = new Map();
  const mockR2 = { async put(key, value) { stored.set(key, value); } };
  const snap = await mod.runSiteR2Backup(db, mockR2, 's_pro', '2026-07-10', now);
  assert.equal(snap.ok, true);
  assert.ok(stored.has('backups/s_pro/2026-07-10.ndjson.gz'));
  const gunzipped = zlib.gunzipSync(Buffer.from(stored.get('backups/s_pro/2026-07-10.ndjson.gz'))).toString('utf8');
  assert.ok(gunzipped.includes('"_type":"event"'));
  assert.ok(gunzipped.includes('"_type":"revenue"'));
});

test('6. Public Share Privacy Masking & First-Party Proxy Connectivity Verifier (SSRF-safe)', async () => {
  const cfg = mod.normalizePublicConfig({ hide_revenue: true, hide_bots: true, show_grade: true, show_growth: false, show_vitals: true });
  const rawOv = { pv: 120, uv: 80, uv_clean: 72, clean_count: 100, suspect_count: 5, bot_count: 10, crawler_count: 5, revenue: 490, rpv: 6.8, deltas: { uv: 12, revenue: 25 } };
  const masked = mod.maskPublicOverview(rawOv, cfg);
  assert.equal(masked.revenue, null, 'strips revenue when hide_revenue=true');
  assert.equal(masked.rpv, null, 'strips RPV when hide_revenue=true');
  assert.equal(masked.deltas.revenue, undefined);
  assert.equal(masked.bot_count, null, 'strips bot details when hide_bots=true');
  assert.equal(masked.pv, 100, 'shows clean PV only when hide_bots=true');

  const maskedBd = mod.maskPublicBreakdown({ rows: [{ key: 'google.com', pv: 50, pv_clean: 45, revenue: 99, rpv: 2.2 }] }, cfg);
  assert.equal(maskedBd.rows[0].revenue, undefined);
  assert.equal(maskedBd.rows[0].pv, 45);

  // Proxy verifier blocks SSRF private/loopback/HTTP URLs
  for (const bad of ['http://example.com/_pvuv', 'https://localhost/_pvuv', 'https://127.0.0.1/_pvuv', 'https://169.254.169.254/latest', 'https://10.0.0.1/_pvuv']) {
    assert.equal(mod.validateProxyBaseUrl(bad), null, `should block unsafe proxy URL: ${bad}`);
  }
  assert.ok(mod.validateProxyBaseUrl('https://proapp.io/_pvuv'));

  // Proxy verifier happy path with mock fetch
  const check = await mod.verifyFirstPartyProxy('https://proapp.io/_pvuv', async (url) => {
    if (String(url).endsWith('/f.js')) return new Response('"use strict";var _pv_=1;', { status: 200, headers: { 'content-type': 'application/javascript' } });
    return new Response(null, { status: 204 });
  });
  assert.equal(check.ok, true);
  assert.equal(check.script_check.ok, true);
  assert.equal(check.ingest_check.ok, true);
});
