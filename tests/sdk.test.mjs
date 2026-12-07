import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';

const SDK_PATH = path.resolve('sdk/dist/f.js');
const sdkCode = fs.readFileSync(SDK_PATH, 'utf8');

function createHarness(attrs = {}, opts = {}) {
  let nowMs = opts.startMs ?? 1_783_000_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const listeners = { win: [], doc: [] };
  const activeObservers = new Set();
  const createdObservers = [];
  const beacons = [];
  const fetches = [];
  const domMutations = [];
  const storage = new Map();

  let cookieSetCalls = 0;
  let rectCalls = 0;

  function makeTarget(bucket) {
    return {
      addEventListener(type, fn, options) {
        bucket.push({ type, fn, options, removed: false });
      },
      removeEventListener(type, fn) {
        for (const item of bucket) {
          if (item.type === type && item.fn === fn) item.removed = true;
        }
      },
      dispatch(type, eventObj = {}) {
        const list = bucket.filter((l) => !l.removed && l.type === type);
        for (const l of list) {
          l.fn({ type, timeStamp: nowMs, ...eventObj });
          if (l.options && typeof l.options === 'object' && l.options.once) l.removed = true;
        }
      },
    };
  }

  const winTarget = makeTarget(listeners.win);
  const docTarget = makeTarget(listeners.doc);

  const scriptEl = {
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
  };

  function makeEl({
    tagName = 'DIV',
    id = '',
    classes = [],
    text = '',
    elAttrs = {},
    isContentEditable = false,
    parent = null,
    form = null,
  } = {}) {
    const el = {
      tagName: tagName.toUpperCase(),
      id,
      classList: classes,
      innerText: text,
      textContent: text,
      isContentEditable,
      form,
      parentElement: parent,
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(elAttrs, k) ? elAttrs[k] : null;
      },
      hasAttribute(k) {
        return Object.prototype.hasOwnProperty.call(elAttrs, k);
      },
      getBoundingClientRect() {
        rectCalls++;
        return { top: 0, left: 0, width: 100, height: 40 };
      },
      matches(sel) {
        return sel.split(',').some((part) => {
          const p = part.trim();
          if (p === 'button') return el.tagName === 'BUTTON';
          if (p === 'a[href]') return el.tagName === 'A' && el.hasAttribute('href');
          if (p === '[role="button"]') return el.getAttribute('role') === 'button';
          if (p === 'input[type="submit"]') return el.tagName === 'INPUT' && el.getAttribute('type') === 'submit';
          if (p === 'input[type="button"]') return el.tagName === 'INPUT' && el.getAttribute('type') === 'button';
          if (p === '[data-pvuv-zone]') return el.hasAttribute('data-pvuv-zone');
          if (p === '[data-pvuv-event]') return el.hasAttribute('data-pvuv-event');
          if (p === '[onclick]') return el.hasAttribute('onclick');
          if (p === '[contenteditable]') return el.isContentEditable || el.hasAttribute('contenteditable');
          if (p === '[data-pvuv-ignore]') return el.hasAttribute('data-pvuv-ignore');
          return false;
        });
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (cur.matches(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
    };
    if (elAttrs.href) el.href = elAttrs.href;
    if (elAttrs.src) el.src = elAttrs.src;
    return el;
  }

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.connected = false;
      createdObservers.push(this);
    }
    observe() {
      if (opts.throwObserver) throw new Error('observer boom');
      this.connected = true;
      activeObservers.add(this);
    }
    disconnect() {
      this.connected = false;
      activeObservers.delete(this);
    }
    trigger() {
      if (this.connected) this.cb([{ type: 'childList' }]);
    }
  }

  const docEl = { scrollHeight: 2000, scrollTop: 0 };
  const bodyEl = {
    appendChild(n) { domMutations.push({ op: 'body.appendChild', n }); },
  };
  const headEl = {
    appendChild(n) { domMutations.push({ op: 'head.appendChild', n }); },
  };

  const doc = {
    currentScript: scriptEl,
    readyState: 'complete',
    visibilityState: 'visible',
    referrer: opts.referrer ?? 'https://google.com/',
    documentElement: docEl,
    body: bodyEl,
    head: headEl,
    activeElement: bodyEl,
    get cookie() { return ''; },
    set cookie(_v) { cookieSetCalls++; },
    createElement(tag) {
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext() {
            return {
              textBaseline: '',
              font: '',
              fillText() {},
              getImageData() {
                const data = new Uint8ClampedArray(24 * 24 * 4);
                // colorful pixels so not flagged monochrome
                for (let i = 0; i < 40; i += 4) {
                  data[i] = (i * 7) % 255;
                  data[i + 1] = (i * 13) % 255;
                  data[i + 2] = (i * 19) % 255;
                  data[i + 3] = 255;
                }
                return { data };
              },
              measureText(s) {
                return { width: this.font.includes('Arial') ? 110 : 100 + s.length * 0.1 };
              },
            };
          },
        };
      }
      return makeEl({ tagName: tag });
    },
    querySelector(sel) {
      if (sel === 'script[src*="pvuv.ai"]') {
        return (opts.scripts || []).find((s) => (s.src || '').includes('pvuv.ai')) || null;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'script[data-site]') {
        return (opts.scripts || []).filter((s) => s['data-site']);
      }
      return [];
    },
    addEventListener: docTarget.addEventListener,
    removeEventListener: docTarget.removeEventListener,
  };

  const loc = {
    href: opts.href ?? 'https://example.com/pricing',
    pathname: opts.pathname ?? '/pricing',
    hostname: 'example.com',
    search: opts.search ?? '',
  };

  const nav = {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36',
    language: 'en-US',
    languages: ['en-US', 'en'],
    platform: 'MacIntel',
    webdriver: false,
    maxTouchPoints: 0,
    hardwareConcurrency: 8,
    plugins: [{ name: 'PDF' }],
    sendBeacon(url, body) {
      if (opts.throwBeacon) throw new Error('beacon boom');
      beacons.push({ url, body: JSON.parse(body) });
      return true;
    },
  };

  const localStorage = {
    getItem(k) {
      if (opts.throwStorage) throw new Error('storage denied');
      return storage.has(k) ? storage.get(k) : null;
    },
    setItem(k, v) {
      if (opts.throwStorage) throw new Error('storage denied');
      storage.set(k, String(v));
    },
  };

  const mockDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [nowMs]));
    }
    static now() { return nowMs; }
  };

  const sandbox = {
    Date: mockDate,
    Math,
    JSON,
    Object,
    Array,
    RegExp,
    Error,
    Number,
    String,
    URL,
    URLSearchParams,
    Intl,
    encodeURIComponent,
    decodeURIComponent,
    atob,
    crypto: { randomUUID: () => `uuid-${Math.random().toString(36).slice(2, 10)}` },
    document: doc,
    navigator: nav,
    location: loc,
    screen: { width: 1440, height: 900, colorDepth: 24 },
    history: {
      pushState(_s, _t, u) {
        const parsed = new URL(u, loc.href);
        loc.href = parsed.href;
        loc.pathname = parsed.pathname;
        loc.search = parsed.search;
      },
      replaceState(_s, _t, u) {
        const parsed = new URL(u, loc.href);
        loc.href = parsed.href;
        loc.pathname = parsed.pathname;
        loc.search = parsed.search;
      },
    },
    performance: { getEntriesByType: () => [] },
    localStorage,
    MutationObserver: MockMutationObserver,
    innerWidth: 1280,
    innerHeight: 600,
    outerWidth: 1400,
    outerHeight: 880,
    scrollY: 0,
    chrome: {},
    setTimeout(fn, ms = 0) {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: nowMs + ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(fn) {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: nowMs + 16 });
      return id;
    },
    requestIdleCallback(fn) {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: nowMs + 20 });
      return id;
    },
    fetch(url, init) {
      if (opts.throwFetch) throw new Error('fetch boom');
      fetches.push({ url, body: JSON.parse(init.body), keepalive: init.keepalive });
      return Promise.resolve({ ok: true, json: async () => ({ v: 'clean' }) });
    },
    addEventListener: winTarget.addEventListener,
    removeEventListener: winTarget.removeEventListener,
  };
  sandbox.window = sandbox;

  const ctx = vm.createContext(sandbox);
  if (opts.beforeLoad) opts.beforeLoad(sandbox, ctx, storage);
  vm.runInContext(sdkCode, ctx);

  function advance(ms) {
    const target = nowMs + ms;
    while (true) {
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, t] of timers.entries()) {
        if (t.runAt <= target && t.runAt < nextAt) {
          nextAt = t.runAt;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const t = timers.get(nextId);
      timers.delete(nextId);
      nowMs = Math.max(nowMs, t.runAt);
      t.fn();
    }
    nowMs = target;
  }

  function allSentEvents() {
    const out = [];
    for (const item of [...fetches, ...beacons]) {
      if (Array.isArray(item.body)) out.push(...item.body);
      else out.push(item.body);
    }
    return out;
  }

  return {
    sandbox,
    ctx,
    storage,
    doc,
    loc,
    listeners,
    activeObservers,
    createdObservers,
    beacons,
    fetches,
    domMutations,
    makeEl,
    advance,
    allSentEvents,
    dispatchWin: winTarget.dispatch,
    dispatchDoc: docTarget.dispatch,
    getCookieSetCalls: () => cookieSetCalls,
    getRectCalls: () => rectCalls,
  };
}

test('SDK bundle hygiene: zero external deps, zero cookies, zero DOM mutations, zero sync XHR, zero getBoundingClientRect', () => {
  const raw = Buffer.byteLength(sdkCode);
  const gz = zlib.gzipSync(sdkCode, { level: 9 }).length;
  const br = zlib.brotliCompressSync(sdkCode).length;
  console.log(`SDK f.js measured AFTER: raw=${raw} B, gzip=${gz} B (${(gz / 1024).toFixed(2)} KB), brotli=${br} B (${(br / 1024).toFixed(2)} KB)`);

  // Cumulative budget: Phase 6 baseline (7759 B) + Dual-Coexistence (+250 B) + Error Noise Filter (+750 B)
  // and raw < 18500 B
  const PHASE6_GZIP = 7759;
  assert.ok(gz - PHASE6_GZIP <= 1000, `expected gzip delta (${gz - PHASE6_GZIP} B) <= +1000 B over Phase 6 baseline (${PHASE6_GZIP} B)`);
  assert.ok(raw < 18500, `expected raw (${raw}) < 18500`);
  assert.ok(!sdkCode.includes('rrweb'), 'must not include rrweb');
  assert.ok(!sdkCode.includes('XMLHttpRequest'), 'must not use XMLHttpRequest');
  assert.ok(!sdkCode.includes('getBoundingClientRect'), 'must not call getBoundingClientRect');
  assert.ok(!/\.cookie\s*=/.test(sdkCode), 'must never write document.cookie');

  const h = createHarness({ 'data-site': 'site_test', 'data-api': 'https://in.example.com' });
  assert.equal(h.getCookieSetCalls(), 0, 'zero cookie writes at runtime');
  assert.equal(h.domMutations.length, 0, 'zero DOM mutations on init (SSR-safe)');
  assert.equal(h.getRectCalls(), 0, 'zero layout thrash calls');

  // Verify passive: true on all scroll / touchstart / pointermove / click listeners
  for (const l of [...h.listeners.win, ...h.listeners.doc]) {
    if (['scroll', 'touchstart', 'pointermove', 'click'].includes(l.type)) {
      assert.equal(l.options?.passive, true, `listener ${l.type} must set passive: true`);
    }
  }
});

test('Scroll depth throttles via rAF (>=250ms), reports depth, and removes scroll listener at 90%', () => {
  const h = createHarness({ 'data-site': 'site_scroll', 'data-api': 'https://in.example.com' });
  // Initial height 2000, viewport 600 -> initial scroll 30%
  const activeScrollListeners = () => h.listeners.win.filter((l) => l.type === 'scroll' && !l.removed && !l.options?.once);
  assert.equal(activeScrollListeners().length, 1, 'scroll listener attached');

  // Rapidly fire scroll events -> throttled
  h.sandbox.scrollY = 400; // (400+600)/2000 = 50%
  h.dispatchWin('scroll');
  h.sandbox.scrollY = 900; // (900+600)/2000 = 75%
  h.dispatchWin('scroll');
  h.advance(300);

  // Scroll to >=90%
  h.sandbox.scrollY = 1300; // (1300+600)/2000 = 95%
  h.dispatchWin('scroll');
  h.advance(300);

  assert.equal(activeScrollListeners().length, 0, 'scroll listener removed after reaching >=90%');

  h.doc.visibilityState = 'hidden';
  h.dispatchDoc('visibilitychange');
  const leaves = h.allSentEvents().filter((e) => e.e === 'page_leave');
  assert.equal(leaves.length, 1);
  assert.ok(leaves[0].sd >= 90, `expected scroll depth >= 90, got ${leaves[0].sd}`);
});

test('Rage clicks use 3-click ring buffer (<=750ms, <=24px) and dead clicks use scoped auto-disconnecting MutationObserver (cap 5/pv)', () => {
  const h = createHarness({ 'data-site': 'site_fric', 'data-api': 'https://in.example.com' });
  const btn = h.makeEl({ tagName: 'BUTTON', id: 'buy-btn', text: 'Buy Pro Now' });

  // 3 rapid clicks at same spot -> 1 rage click
  h.dispatchDoc('click', { target: btn, clientX: 100, clientY: 200 });
  h.advance(100);
  h.dispatchDoc('click', { target: btn, clientX: 105, clientY: 204 });
  h.advance(100);
  h.dispatchDoc('click', { target: btn, clientX: 102, clientY: 202 });

  assert.equal(h.activeObservers.size, 3, '3 short-lived observers running during 300ms window');
  // Let 300ms pass with NO DOM mutation -> observers auto-disconnect and mark dead clicks
  h.advance(350);
  assert.equal(h.activeObservers.size, 0, 'all MutationObservers disconnected after 300ms');

  // Click 4: DOM mutates during 300ms window -> NOT dead!
  const workingBtn = h.makeEl({ tagName: 'BUTTON', classes: ['cta'], text: 'Open Modal' });
  h.dispatchDoc('click', { target: workingBtn, clientX: 300, clientY: 400 });
  const lastObs = h.createdObservers[h.createdObservers.length - 1];
  lastObs.trigger();
  assert.equal(lastObs.connected, false, 'observer disconnects immediately on first DOM mutation');
  h.advance(350);

  // Click 5, 6, 7: cap dead-click observer creation at 5 per pageview
  for (let i = 0; i < 4; i++) {
    h.dispatchDoc('click', { target: btn, clientX: 500 + i * 40, clientY: 100 });
    h.advance(350);
  }
  assert.equal(h.createdObservers.length, 5, 'capped at max 5 dead-click observations per pageview');

  // Target _blank link must NOT spawn dead-click observer
  const extLink = h.makeEl({ tagName: 'A', text: 'Docs', elAttrs: { href: 'https://docs.example.org', target: '_blank' } });
  h.dispatchDoc('click', { target: extLink, clientX: 10, clientY: 10 });
  assert.equal(h.createdObservers.length, 5);

  h.doc.visibilityState = 'hidden';
  h.dispatchDoc('visibilitychange');
  const leaves = h.allSentEvents().filter((e) => e.e === 'page_leave');
  assert.equal(leaves[0].rg, 1, '1 throttled rage click recorded');
  assert.equal(leaves[0].dc, 4, '3 + 1 dead clicks recorded (workingBtn was NOT dead, cap prevented 6th+)');
  assert.equal(h.getRectCalls(), 0, 'zero getBoundingClientRect calls during clicks');
});

test('Privacy-safe click descriptors: data-pvuv-zone, <=48 chars, strips PII, ignores inputs/passwords/contenteditable', () => {
  const h = createHarness({ 'data-site': 'site_priv', 'data-api': 'https://in.example.com' });

  const zoned = h.makeEl({ tagName: 'BUTTON', text: 'Click', elAttrs: { 'data-pvuv-zone': 'hero-cta' } });
  const piiBtn = h.makeEl({ tagName: 'BUTTON', id: 'acct', text: 'Contact alice@secret.com or 13800138000 right now for a very long label' });
  const pwInput = h.makeEl({ tagName: 'INPUT', id: 'pw', text: 'supersecret', elAttrs: { type: 'password' } });
  const textArea = h.makeEl({ tagName: 'TEXTAREA', text: 'private note' });
  const editable = h.makeEl({ tagName: 'DIV', text: 'draft email', isContentEditable: true });
  const ignored = h.makeEl({ tagName: 'BUTTON', text: 'Hidden', elAttrs: { 'data-pvuv-ignore': '' } });

  for (const el of [zoned, piiBtn, pwInput, textArea, editable, ignored]) {
    h.dispatchDoc('click', { target: el, clientX: 50, clientY: 50 });
    h.advance(1000);
  }
  h.advance(3500); // avoid quick-back
  h.doc.visibilityState = 'hidden';
  h.dispatchDoc('visibilitychange');

  const leaves = h.allSentEvents().filter((e) => e.e === 'page_leave');
  const ck = leaves[0]?.p?.ck || [];
  const selectors = ck.map((x) => x.s);
  assert.ok(selectors.includes('@hero-cta'), 'captures data-pvuv-zone');
  const acctSel = selectors.find((s) => s.startsWith('button#acct'));
  assert.ok(acctSel, 'captures button#acct');
  assert.ok(acctSel.length <= 48, `descriptor <= 48 chars (${acctSel.length})`);
  assert.ok(!acctSel.includes('alice@secret.com'), 'strips email PII');
  assert.ok(!acctSel.includes('13800138000'), 'strips phone/account number PII');
  assert.ok(!JSON.stringify(ck).includes('supersecret'), 'never captures password input');
  assert.ok(!JSON.stringify(ck).includes('private note'), 'never captures textarea');
  assert.ok(!JSON.stringify(ck).includes('draft email'), 'never captures contenteditable');
  assert.ok(!JSON.stringify(ck).includes('Hidden'), 'respects data-pvuv-ignore');
});

test('JS errors deduplicate per pageview, cap at 5, truncate <=240 chars, and never swallow host errors', () => {
  const h = createHarness({ 'data-site': 'site_err', 'data-api': 'https://in.example.com' });
  let prevented = false;
  const mkErr = (message, filename, lineno) => ({
    message, filename, lineno,
    preventDefault() { prevented = true; },
  });

  // Duplicate same error 3 times -> counts once
  h.dispatchWin('error', mkErr('TypeError: cannot read foo', 'https://example.com/assets/app.js?v=1', 42));
  h.dispatchWin('error', mkErr('TypeError: cannot read foo', 'https://example.com/assets/app.js?v=1', 42));
  h.dispatchWin('error', mkErr('TypeError: cannot read foo', 'https://example.com/assets/app.js?v=1', 42));

  // Long message + 6 distinct errors -> truncated & capped at 5
  for (let i = 0; i < 6; i++) {
    h.dispatchWin('unhandledrejection', { reason: new Error(`Err ${i}: ` + 'x'.repeat(300)) });
  }
  assert.equal(prevented, false, 'SDK never swallows host errors');

  h.advance(4000);
  h.doc.visibilityState = 'hidden';
  h.dispatchDoc('visibilitychange');
  const leave = h.allSentEvents().find((e) => e.e === 'page_leave');
  assert.equal(leave.er, 5, 'capped at max 5 distinct errors per pageview');
  assert.equal(leave.p.err.length, 5);
  for (const item of leave.p.err) {
    assert.ok(item.m.length <= 240, `error message truncated <=240 chars (got ${item.m.length})`);
  }
});

test('Quick-back flag (<3s exit), revenue deduplication, opt-outs, hard caps & fault isolation', () => {
  // 1. Quick-back (<3s visible dwell)
  const h1 = createHarness({ 'data-site': 'site_qb', 'data-api': 'https://in.example.com' });
  h1.advance(1200);
  h1.doc.visibilityState = 'hidden';
  h1.dispatchDoc('visibilitychange');
  const qbLeave = h1.allSentEvents().find((e) => e.e === 'page_leave');
  assert.equal(qbLeave.qb, 1, 'leaving under 3s flags quick back');

  // 2. Revenue idempotency by orderId + hard cap (40 events/pv)
  const h2 = createHarness({ 'data-site': 'site_rev', 'data-api': 'https://in.example.com' });
  h2.sandbox.pvuv('revenue', { amount: 29.5, currency: 'EUR', orderId: 'ord_dup_1', product: 'Pro' });
  h2.sandbox.pvuv('revenue', { amount: 29.5, currency: 'EUR', orderId: 'ord_dup_1', product: 'Pro' });
  const revs = h2.allSentEvents().filter((e) => e.e === 'revenue');
  assert.equal(revs.length, 1, 'duplicate orderId deduplicated client-side');
  assert.equal(revs[0].p.currency, 'EUR');
  assert.equal(revs[0].p.amount, 29.5);

  for (let i = 0; i < 60; i++) h2.sandbox.pvuv('event', 'spam_ev', { i });
  h2.advance(6000);
  const spams = h2.allSentEvents().filter((e) => e.e === 'spam_ev');
  assert.ok(spams.length <= 40, `hard per-pv cap enforced (got ${spams.length})`);

  // 3. Opt-out flags
  const h3 = createHarness({
    'data-site': 'site_opt',
    'data-api': 'https://in.example.com',
    'data-no-friction': '1',
    'data-no-errors': '1',
    'data-no-clicks': '1',
    'data-no-scroll': '1',
  });
  const btn = h3.makeEl({ tagName: 'BUTTON', text: 'Tap' });
  h3.dispatchDoc('click', { target: btn, clientX: 10, clientY: 10 });
  h3.dispatchDoc('click', { target: btn, clientX: 10, clientY: 10 });
  h3.dispatchDoc('click', { target: btn, clientX: 10, clientY: 10 });
  h3.dispatchWin('error', { message: 'boom', filename: 'a.js', lineno: 1 });
  h3.advance(1000);
  h3.doc.visibilityState = 'hidden';
  h3.dispatchDoc('visibilitychange');
  const optLeave = h3.allSentEvents().find((e) => e.e === 'page_leave');
  assert.equal(optLeave?.rg, undefined);
  assert.equal(optLeave?.dc, undefined);
  assert.equal(optLeave?.qb, undefined);
  assert.equal(optLeave?.er, undefined);
  assert.equal(optLeave?.sd, undefined);
  assert.equal(optLeave?.p?.ck, undefined);

  // 4. Fault isolation: throwing browser APIs never crash host page
  assert.doesNotThrow(() => {
    const h4 = createHarness(
      { 'data-site': 'site_err_iso', 'data-api': 'https://in.example.com' },
      { throwStorage: true, throwBeacon: true, throwObserver: true, throwFetch: true },
    );
    h4.sandbox.pvuv('event', 'test');
    h4.sandbox.pvuv('revenue', { amount: 10 });
    h4.doc.visibilityState = 'hidden';
    h4.dispatchDoc('visibilitychange');
  });
});

test('Dual-tag coexistence Scenario 1: official pvuv.ai loads FIRST, self-hosted loads SECOND -> both receive events & isolated storage (_pvs_* vs _pv_*)', () => {
  const officialCalls = [];
  const h = createHarness(
    { 'data-site': 'self_site_1', 'data-api': 'https://in.yohoyes.site', 'data-spa': 'true' },
    {
      scripts: [
        { src: 'https://www.pvuv.ai/f.js', 'data-site': 'official_site_1' },
        { src: 'https://analytics.yohoyes.site/f.js', 'data-site': 'self_site_1' },
      ],
      beforeLoad(sandbox, _ctx, storage) {
        // Official pvuv.ai already initialized its storage keys & live window.pvuv function
        storage.set('_pv_id', 'official-vid-123');
        storage.set('_pv_sid', 'official-sid-456.1783000000000.2026-7-10.||');
        storage.set('_pv_ft', JSON.stringify({ s: 'google', r: 'https://google.com/' }));
        storage.set('_pv_uid', 'official-user-1');

        // Official pvuv.ai also wrapped history.pushState
        const origPush = sandbox.history.pushState.bind(sandbox.history);
        sandbox._officialSpaRoutes = [];
        sandbox.history.pushState = function (...a) {
          origPush.apply(this, a);
          sandbox._officialSpaRoutes.push(sandbox.location.pathname);
        };

        // Live official window.pvuv (no .q array)
        sandbox.pvuv = function officialAt(cmd, a, b) {
          officialCalls.push([cmd, a, b]);
        };
      },
    },
  );

  // Storage isolation: official _pv_* untouched, self-hosted uses _pvs_*
  assert.equal(h.storage.get('_pv_id'), 'official-vid-123', 'official _pv_id untouched');
  assert.equal(h.storage.get('_pv_sid'), 'official-sid-456.1783000000000.2026-7-10.||', 'official _pv_sid untouched');
  assert.equal(h.storage.get('_pv_uid'), 'official-user-1', 'official _pv_uid untouched');
  assert.ok(h.storage.get('_pvs_id'), 'self-hosted wrote isolated _pvs_id');
  assert.notEqual(h.storage.get('_pvs_id'), 'official-vid-123', 'self-hosted vid isolated from official');
  assert.ok(h.storage.get('_pvs_sid'), 'self-hosted wrote isolated _pvs_sid');
  assert.ok(h.storage.get('_pvs_ft'), 'self-hosted wrote isolated _pvs_ft');
  assert.equal(h.domMutations.length, 0, 'zero DOM mutations / no duplicate honeypot link');

  // Fire custom events + identify -> BOTH trackers receive 100% of events
  h.sandbox.pvuv('event', 'checkout_click', { plan: 'pro' });
  h.sandbox.pvuv('identify', 'user_42', { tier: 'paid' });
  h.advance(4000);

  assert.equal(officialCalls.length, 2, 'official received both custom calls');
  assert.deepEqual(officialCalls[0], ['event', 'checkout_click', { plan: 'pro' }]);
  assert.deepEqual(officialCalls[1], ['identify', 'user_42', { tier: 'paid' }]);

  const selfEvents = h.allSentEvents();
  const evCheckout = selfEvents.find((e) => e.e === 'checkout_click');
  const evIdentify = selfEvents.find((e) => e.e === 'identify');
  assert.ok(evCheckout, 'self-hosted received checkout_click');
  assert.deepEqual(evCheckout.p, { plan: 'pro' });
  assert.ok(evIdentify, 'self-hosted received identify');
  assert.equal(evIdentify.uid, 'user_42');
  assert.equal(h.storage.get('_pvs_uid'), 'user_42', 'self-hosted stored uid under _pvs_uid');
  assert.equal(h.storage.get('_pv_uid'), 'official-user-1', 'official _pv_uid still untouched');

  // SPA history.pushState chains cleanly for BOTH trackers
  h.sandbox.history.pushState({}, '', '/dashboard');
  assert.deepEqual(h.sandbox._officialSpaRoutes, ['/dashboard'], 'official SPA wrapper still fired');
  const pvs = h.allSentEvents().filter((e) => e.e === 'pageview');
  assert.equal(pvs.length, 2, 'self-hosted recorded initial + SPA pageview');
  assert.ok(pvs[1].u.endsWith('/dashboard'));

  // Fault isolation: if official handler throws, self-hosted still receives event
  const hErr = createHarness(
    { 'data-site': 'self_err', 'data-api': 'https://in.yohoyes.site', 'data-coexist': 'true' },
    {
      beforeLoad(sandbox) {
        sandbox.pvuv = function throwingOfficial() { throw new Error('official boom'); };
      },
    },
  );
  assert.doesNotThrow(() => hErr.sandbox.pvuv('event', 'survives_throw', { ok: 1 }));
  hErr.advance(4000);
  assert.ok(hErr.allSentEvents().some((e) => e.e === 'survives_throw'), 'self-hosted survives throwing official handler');
});

test('Dual-tag coexistence Scenario 2: self-hosted loads FIRST, official pvuv.ai loads SECOND (pre-load queue + gap events + live events, zero loss & zero dupes)', () => {
  const h = createHarness(
    { 'data-site': 'self_first', 'data-api': 'https://in.yohoyes.site' },
    {
      scripts: [
        { src: 'https://analytics.yohoyes.site/f.js', 'data-site': 'self_first' },
        { src: 'https://www.pvuv.ai/f.js', 'data-site': 'official_second' },
      ],
      beforeLoad(sandbox, ctx) {
        // Standard pre-init stub queue with pre-load queued events (using real `arguments` objects!)
        vm.runInContext(`
          window.pvuv = window.pvuv || function () { (window.pvuv.q = window.pvuv.q || []).push(arguments); };
          window.pvuv('event', 'pre_1', { stage: 'pre' });
          window.pvuv('event', 'pre_2', { stage: 'pre' });
        `, ctx);
      },
    },
  );

  // Storage isolated under _pvs_*
  assert.ok(h.storage.get('_pvs_id'), 'self-hosted uses _pvs_id');
  assert.equal(h.storage.get('_pv_id'), undefined, 'does not touch _pv_id');

  // Gap events fired during the 50ms window AFTER self-hosted loaded but BEFORE official pvuv.ai loads
  h.sandbox.pvuv('event', 'gap_1', { stage: 'gap' });
  h.sandbox.pvuv('event', 'gap_2', { stage: 'gap' });

  // Simulate late inline stub re-init `window.pvuv = window.pvuv || function(){...}` — must NOT corrupt fanout or clear early queue
  vm.runInContext(`window.pvuv = window.pvuv || function () { (window.pvuv.q = window.pvuv.q || []).push(arguments); };`, h.ctx);

  // Now official pvuv.ai/f.js loads SECOND and executes its exact real init sequence:
  // `let ct = window.pvuv && window.pvuv.q; window.pvuv = at; if (Array.isArray(ct)) for (let e of ct) at(...e);`
  const officialReceived = [];
  h.sandbox._officialReceived = officialReceived;
  vm.runInContext(`
    (function () {
      function at(cmd, a, b) {
        window._officialReceived.push([cmd, a, b]);
      }
      let ct = window.pvuv && window.pvuv.q;
      window.pvuv = at;
      if (Array.isArray(ct)) for (let e of ct) at(...e);
    })();
  `, h.ctx);

  // Live events fired AFTER both scripts are loaded
  h.sandbox.pvuv('event', 'live_1', { stage: 'live' });
  h.sandbox.pvuv('event', 'live_2', { stage: 'live' });
  h.advance(4000);

  // Verify official received ALL 6 events in exact order, each exactly ONCE
  assert.deepEqual(
    officialReceived.map((c) => c[1]),
    ['pre_1', 'pre_2', 'gap_1', 'gap_2', 'live_1', 'live_2'],
    'official received pre + gap + live events with zero loss and zero duplicates',
  );

  // Verify self-hosted received ALL 6 events, each exactly ONCE
  const selfCustom = h.allSentEvents()
    .filter((e) => ['pre_1', 'pre_2', 'gap_1', 'gap_2', 'live_1', 'live_2'].includes(e.e))
    .map((e) => e.e);
  assert.deepEqual(
    selfCustom,
    ['pre_1', 'pre_2', 'gap_1', 'gap_2', 'live_1', 'live_2'],
    'self-hosted received pre + gap + live events with zero loss and zero duplicates',
  );

  // After both scripts loaded, early queue was cleared so fanout.q is empty
  assert.equal(h.sandbox.pvuv.q.length, 0, 'early buffer cleared after second handler attached');

  // Sub-scenario 2b: uncalled stub (prev.q is undefined) + self-hosted loads FIRST + gap event + official loads SECOND
  const hUncalled = createHarness(
    { 'data-site': 'self_uncalled', 'data-api': 'https://in.yohoyes.site', 'data-coexist': 'true' },
    {
      beforeLoad(_sandbox, ctx) {
        vm.runInContext(`window.pvuv = window.pvuv || function () { (window.pvuv.q = window.pvuv.q || []).push(arguments); };`, ctx);
      },
    },
  );
  hUncalled.sandbox.pvuv('event', 'gap_after_uncalled_stub', { n: 1 });
  const off2 = [];
  hUncalled.sandbox._off2 = off2;
  vm.runInContext(`
    (function () {
      function at(cmd, a, b) { window._off2.push([cmd, a, b]); }
      let ct = window.pvuv && window.pvuv.q;
      window.pvuv = at;
      if (Array.isArray(ct)) for (let e of ct) at(...e);
    })();
  `, hUncalled.ctx);
  hUncalled.sandbox.pvuv('event', 'live_after_uncalled_stub', { n: 2 });
  hUncalled.advance(4000);
  assert.deepEqual(off2.map((c) => c[1]), ['gap_after_uncalled_stub', 'live_after_uncalled_stub']);
  assert.deepEqual(
    hUncalled.allSentEvents().filter((e) => e.e.includes('uncalled_stub')).map((e) => e.e),
    ['gap_after_uncalled_stub', 'live_after_uncalled_stub'],
  );

  // Sub-scenario 2c: no stub at all (window.pvuv === undefined) + self-hosted loads FIRST
  const hNoStub = createHarness(
    { 'data-site': 'self_nostub', 'data-api': 'https://in.yohoyes.site', 'data-coexist': 'true' },
  );
  hNoStub.sandbox.pvuv('event', 'gap_nostub', { n: 1 });
  const off3 = [];
  hNoStub.sandbox._off3 = off3;
  vm.runInContext(`
    (function () {
      function at(cmd, a, b) { window._off3.push([cmd, a, b]); }
      let ct = window.pvuv && window.pvuv.q;
      window.pvuv = at;
      if (Array.isArray(ct)) for (let e of ct) at(...e);
    })();
  `, hNoStub.ctx);
  hNoStub.sandbox.pvuv('event', 'live_nostub', { n: 2 });
  hNoStub.advance(4000);
  assert.deepEqual(off3.map((c) => c[1]), ['gap_nostub', 'live_nostub']);
  assert.deepEqual(
    hNoStub.allSentEvents().filter((e) => e.e.includes('nostub')).map((e) => e.e),
    ['gap_nostub', 'live_nostub'],
  );
});

test('Dual-tag coexistence Scenario 3: pre-existing custom Object.defineProperty setter dispatcher (unlimited-krillion.com pattern) -> zero double-wrapping or double-firing', () => {
  // Pattern A1: custom setter dispatcher exposes `.q` and lets each SDK replay on attach
  let setterCalls = 0;
  const registered = [];
  const officialReceived = [];

  const h1 = createHarness(
    { 'data-site': 'uk_self', 'data-api': 'https://in.yohoyes.site' },
    {
      scripts: [
        { src: 'https://www.pvuv.ai/f.js', 'data-site': 'uk_official' },
        { src: 'https://analytics.yohoyes.site/f.js', 'data-site': 'uk_self' },
      ],
      beforeLoad(sandbox) {
        const earlyQ = [];
        function dispatcher(...args) {
          if (!registered.length) { earlyQ.push(args); return; }
          for (const fn of registered) fn(...args);
        }
        Object.defineProperty(dispatcher, 'q', { get: () => earlyQ.slice() });
        Object.defineProperty(sandbox, 'pvuv', {
          configurable: true,
          get: () => dispatcher,
          set(fn) {
            setterCalls++;
            if (typeof fn === 'function' && !registered.includes(fn)) registered.push(fn);
          },
        });
        // Pre-init event queued into custom dispatcher
        sandbox.pvuv('event', 'uk_pre', { v: 1 });
        // Official script attaches first via custom setter
        const officialAt = (cmd, a, b) => officialReceived.push([cmd, a, b]);
        const ct = sandbox.pvuv && sandbox.pvuv.q;
        sandbox.pvuv = officialAt;
        if (Array.isArray(ct)) for (const item of ct) officialAt(...item);
      },
    },
  );

  // Custom descriptor was NOT overwritten; our apiCall plugged straight into existing setter
  assert.equal(setterCalls, 2, 'custom setter invoked once for official and once for self-hosted');
  assert.equal(registered.length, 2, 'exactly 2 handlers registered without double-wrapping');
  assert.ok(h1.storage.get('_pvs_id'), 'storage still isolated under _pvs_*');

  // Fire live event through custom dispatcher
  h1.sandbox.pvuv('event', 'uk_live', { v: 2 });
  h1.advance(4000);

  assert.deepEqual(officialReceived.map((c) => c[1]), ['uk_pre', 'uk_live'], 'official received pre + live once');
  const selfUk = h1.allSentEvents().filter((e) => e.e.startsWith('uk_')).map((e) => e.e);
  assert.deepEqual(selfUk, ['uk_pre', 'uk_live'], 'self-hosted received pre + live exactly once (zero double-fire)');

  // Pattern A2: custom setter replays internal queue INSIDE set(fn) and does NOT expose `.q`
  const reg2 = [];
  const h2 = createHarness(
    { 'data-site': 'uk_self_2', 'data-api': 'https://in.yohoyes.site', 'data-coexist': 'true' },
    {
      beforeLoad(sandbox) {
        const q = [['event', 'setter_replay_only', { k: 1 }]];
        function disp(...args) { for (const fn of reg2) fn(...args); }
        Object.defineProperty(sandbox, 'pvuv', {
          configurable: false, // even non-configurable custom setter must work cleanly!
          get: () => disp,
          set(fn) {
            if (typeof fn === 'function' && !reg2.includes(fn)) {
              reg2.push(fn);
              for (const item of q) fn(...item);
            }
          },
        });
      },
    },
  );
  h2.sandbox.pvuv('event', 'setter_live', { k: 2 });
  h2.advance(4000);
  const selfUk2 = h2.allSentEvents().filter((e) => e.e.startsWith('setter_')).map((e) => e.e);
  assert.deepEqual(selfUk2, ['setter_replay_only', 'setter_live'], 'replays exactly once with non-configurable setter');
});

test('Dual-tag coexistence Scenario 4: solo mode (no pvuv.ai script) keeps _pv_ prefix and standard window.pvuv behavior', () => {
  const h = createHarness(
    { 'data-site': 'solo_site', 'data-api': 'https://in.yohoyes.site' },
    {
      scripts: [{ src: 'https://analytics.yohoyes.site/f.js', 'data-site': 'solo_site' }],
      beforeLoad(_sandbox, ctx) {
        vm.runInContext(`
          window.pvuv = window.pvuv || function () { (window.pvuv.q = window.pvuv.q || []).push(arguments); };
          window.pvuv('event', 'solo_pre', { ok: 1 });
        `, ctx);
      },
    },
  );

  // Storage uses standard _pv_* prefix (NOT _pvs_*)
  assert.ok(h.storage.get('_pv_id'), 'solo mode keeps _pv_id');
  assert.ok(h.storage.get('_pv_sid'), 'solo mode keeps _pv_sid');
  assert.ok(h.storage.get('_pv_ft'), 'solo mode keeps _pv_ft');
  assert.equal(h.storage.get('_pvs_id'), undefined, 'solo mode does not write _pvs_id');

  // Plain data property on window.pvuv (no custom setter installed)
  const desc = Object.getOwnPropertyDescriptor(h.sandbox, 'pvuv');
  assert.equal(desc?.set, undefined, 'solo mode does not install Object.defineProperty setter');
  assert.equal(typeof h.sandbox.pvuv, 'function');
  assert.equal(h.sandbox.pvuv.q, undefined);

  h.sandbox.pvuv('event', 'solo_live', { ok: 2 });
  h.advance(4000);
  const evs = h.allSentEvents().filter((e) => e.e.startsWith('solo_')).map((e) => e.e);
  assert.deepEqual(evs, ['solo_pre', 'solo_live'], 'solo mode replays pre-init queue and tracks live events');

  // Explicit data-prefix override works even in solo mode
  const hPref = createHarness(
    { 'data-site': 'pref_site', 'data-api': 'https://in.yohoyes.site', 'data-prefix': '_custom_' },
    { scripts: [{ src: 'https://analytics.yohoyes.site/f.js', 'data-site': 'pref_site' }] },
  );
  assert.ok(hPref.storage.get('_custom_id'), 'respects explicit data-prefix');
  assert.equal(hPref.storage.get('_pv_id'), undefined, 'does not write _pv_id when data-prefix is set');
});

test('Dwell timer: continuous multi-pulse foreground accumulation + final page_leave (no 15s cutoff)', () => {
  const h = createHarness({ 'data-site': 'site_pulse', 'data-api': 'https://in.example.com' });

  // Stay continuously visible across all 4 pulse backoff steps (15s, 30s, 60s, 120s) + 25s tail = 250s total
  h.advance(15_000); // pulse 1: 15s
  h.advance(30_000); // pulse 2: 30s (45s total)
  h.advance(60_000); // pulse 3: 60s (105s total)
  h.advance(120_000); // pulse 4: 120s (225s total)
  h.advance(25_000); // 250s total
  h.doc.visibilityState = 'hidden';
  h.dispatchDoc('visibilitychange');

  const pulses = h.allSentEvents().filter((e) => e.e === 'page_pulse');
  const leaves = h.allSentEvents().filter((e) => e.e === 'page_leave');

  assert.equal(pulses.length, 4, 'expected 4 periodic page_pulse events');
  assert.deepEqual(pulses.map((p) => p.d), [15_000, 30_000, 60_000, 120_000], 'each pulse reports exact incremental foreground dwell');
  assert.equal(leaves.length, 1, 'expected 1 final page_leave');
  assert.equal(leaves[0].d, 25_000, 'final page_leave reports remaining 25s dwell');

  const totalDwell = [...pulses, ...leaves].reduce((sum, e) => sum + (e.d || 0), 0);
  assert.equal(totalDwell, 250_000, 'total accumulated dwell matches exact 250s visible duration');
});

test('Dwell timer: click-triggered pulse keeps clock running, background pause excludes hidden time, and visibilitychange+pagehide never duplicates', () => {
  // 1. Click-triggered pulse (25 clicks at t=8s) must keep timer running for scheduled pulse (15s) & leave (22s)
  const h1 = createHarness({ 'data-site': 'site_clk_pulse', 'data-api': 'https://in.example.com' });
  const btn = h1.makeEl({ tagName: 'BUTTON', id: 'play', text: 'Play' });
  h1.advance(8_000);
  for (let i = 0; i < 25; i++) {
    h1.dispatchDoc('click', { target: btn, clientX: 20 + i, clientY: 20 });
  }
  h1.advance(7_000); // t=15s -> scheduled pulse
  h1.advance(7_000); // t=22s -> leave
  h1.doc.visibilityState = 'hidden';
  h1.dispatchDoc('visibilitychange');
  h1.advance(5);
  h1.dispatchWin('pagehide'); // consecutive pagehide right after visibilitychange

  const evs1 = h1.allSentEvents().filter((e) => e.e === 'page_pulse' || e.e === 'page_leave');
  const pulses1 = evs1.filter((e) => e.e === 'page_pulse');
  const leaves1 = evs1.filter((e) => e.e === 'page_leave');
  assert.deepEqual(pulses1.map((e) => e.d), [8_000, 7_000], 'click pulse (8s) + scheduled pulse (7s) both report accurate increments');
  assert.equal(leaves1.length, 1, 'consecutive visibilitychange + pagehide emits only 1 page_leave (no duplicate 0ms leave)');
  assert.equal(leaves1[0].d, 7_000);
  assert.equal(evs1.reduce((s, e) => s + (e.d || 0), 0), 22_000);

  // 2. Background hide (5 min) excluded; returning resumes timer; closing background tab 10h later emits NO zombie page_leave
  const h2 = createHarness({ 'data-site': 'site_bg', 'data-api': 'https://in.example.com' });
  h2.advance(20_000); // 15s pulse + 5s remaining
  h2.doc.visibilityState = 'hidden';
  h2.dispatchDoc('visibilitychange'); // emits page_leave (5s)

  h2.advance(5 * 60_000); // 5 minutes in background — zero dwell, zero pulses!
  h2.doc.visibilityState = 'visible';
  h2.dispatchDoc('visibilitychange'); // resumes clock

  h2.advance(40_000); // 40s visible (may include a pulse + leave)
  h2.doc.visibilityState = 'hidden';
  h2.dispatchDoc('visibilitychange');

  // 10 hours later user closes the background tab -> pagehide fires
  h2.advance(10 * 3600_000);
  h2.dispatchWin('pagehide');

  const evs2 = h2.allSentEvents().filter((e) => e.e === 'page_pulse' || e.e === 'page_leave');
  const total2 = evs2.reduce((s, e) => s + (e.d || 0), 0);
  assert.equal(total2, 60_000, 'total visible dwell is exactly 20s + 40s = 60s (5m + 10h hidden excluded)');
  assert.ok(evs2.every((e) => (e.d || 0) > 0), 'no zero-duration zombie pulse or page_leave events');

  // 3. Quick-back (<3s) with consecutive visibilitychange + pagehide emits qb=1 ONCE (no duplicate)
  const h3 = createHarness({ 'data-site': 'site_qb_dedup', 'data-api': 'https://in.example.com' });
  h3.advance(1200);
  h3.doc.visibilityState = 'hidden';
  h3.dispatchDoc('visibilitychange');
  h3.advance(5);
  h3.dispatchWin('pagehide');
  const leaves3 = h3.allSentEvents().filter((e) => e.e === 'page_leave');
  assert.equal(leaves3.length, 1, 'quick-back does not emit duplicate page_leave on pagehide');
  assert.equal(leaves3[0].d, 1200);
  assert.equal(leaves3[0].qb, 1);

  // 4. bfcache pagehide -> pageshow pauses while hidden and resumes accurately
  const h4 = createHarness({ 'data-site': 'site_bfcache', 'data-api': 'https://in.example.com' });
  h4.advance(4_000);
  h4.dispatchWin('pagehide');
  h4.advance(10_000); // frozen in bfcache (t=4s..14s excluded)
  h4.dispatchWin('pageshow');
  h4.advance(6_000); // t=14s..20s (includes 1s pulse at t=15s + 5s leave at t=20s)
  h4.doc.visibilityState = 'hidden';
  h4.dispatchDoc('visibilitychange');
  const evs4 = h4.allSentEvents().filter((e) => e.e === 'page_pulse' || e.e === 'page_leave');
  assert.equal(evs4.reduce((s, e) => s + (e.d || 0), 0), 10_000, 'bfcache hidden interval excluded; visible 4s + 6s = 10s');
  assert.ok(evs4.every((e) => (e.d || 0) > 0), 'no zero-duration events across bfcache restore');

  // 5. High-event page hitting pvSent >= 40 cap preserves dwell for final page_leave
  const h5 = createHarness({ 'data-site': 'site_cap_dwell', 'data-api': 'https://in.example.com' });
  h5.advance(5_000);
  for (let i = 0; i < 45; i++) h5.sandbox.pvuv('event', 'game_step', { i });
  h5.advance(25_000); // crosses 15s pulse boundary while pvSent >= 40
  h5.doc.visibilityState = 'hidden';
  h5.dispatchDoc('visibilitychange');
  const leaves5 = h5.allSentEvents().filter((e) => e.e === 'page_leave');
  assert.equal(leaves5.length, 1);
  assert.equal(leaves5[0].d, 30_000, 'dwell is NOT silently discarded when pulse hits per-pv event cap');
});

test('Build & deploy guard: workers/console/public/f.js exists, matches sdk/dist/f.js, and deploy:console runs build:sdk', () => {
  const consolePublicPath = path.resolve('workers/console/public/f.js');
  assert.ok(fs.existsSync(consolePublicPath), 'workers/console/public/f.js must exist after build:sdk');
  const copied = fs.readFileSync(consolePublicPath, 'utf8');
  assert.ok(copied.length > 0, 'workers/console/public/f.js must be non-empty');
  assert.equal(copied, sdkCode, 'workers/console/public/f.js must match sdk/dist/f.js byte-for-byte');

  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  assert.match(
    pkg.scripts['deploy:console'] || '',
    /npm run build:sdk\s*&&\s*wrangler deploy -c workers\/console\/wrangler\.toml/,
    'deploy:console must run build:sdk before wrangler deploy so /f.js can never 404',
  );
});

test('Error noise filter: ignores third-party adblocker/CDN script & link load failures, tracking pixels, and /f.js', () => {
  const h = createHarness({ 'data-site': 'site_noise_res', 'data-api': 'https://in.example.com' });

  // Third-party adblocker-blocked scripts & links -> all ignored
  const ignoredEls = [
    h.makeEl({ tagName: 'SCRIPT', elAttrs: { src: 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-123' } }),
    h.makeEl({ tagName: 'SCRIPT', elAttrs: { src: 'https://www.googletagmanager.com/gtag/js?id=G-XXXX' } }),
    h.makeEl({ tagName: 'SCRIPT', elAttrs: { src: 'https://static.cloudflareinsights.com/beacon.min.js' } }),
    h.makeEl({ tagName: 'LINK', elAttrs: { href: 'https://fonts.googleapis.com/css2?family=Inter' } }),
    h.makeEl({ tagName: 'SCRIPT', elAttrs: { src: 'https://analytics.yohoyes.site/f.js' } }),
    // Same-origin /f.js and Cloudflare /cdn-cgi/rum -> ignored
    h.makeEl({ tagName: 'SCRIPT', elAttrs: { src: '/f.js' } }),
    h.makeEl({ tagName: 'SCRIPT', elAttrs: { src: 'https://example.com/cdn-cgi/rum' } }),
    // Cross-origin tracking pixels -> ignored
    h.makeEl({ tagName: 'IMG', elAttrs: { src: 'https://www.facebook.com/tr?id=12345&ev=PageView' } }),
    h.makeEl({ tagName: 'IMG', elAttrs: { src: 'https://bat.bing.com/action/0?ti=123' } }),
    h.makeEl({ tagName: 'IMG', elAttrs: { src: 'https://googleads.g.doubleclick.net/pagead/viewthroughconversion/123/' } }),
    // Browser extension injected element -> ignored
    h.makeEl({ tagName: 'IMG', elAttrs: { src: 'chrome-extension://abcdef1234/icon.png' } }),
  ];

  for (const el of ignoredEls) {
    h.dispatchWin('error', { target: el });
  }

  h.advance(4000);
  h.doc.visibilityState = 'hidden';
  h.dispatchDoc('visibilitychange');

  const leave = h.allSentEvents().find((e) => e.e === 'page_leave');
  assert.equal(leave?.er, undefined, 'zero errors should be recorded for third-party scripts, links, /f.js, or tracking pixels');
  assert.equal(leave?.p?.err, undefined);
});

test('Error noise filter: reports same-origin first-party resource load failures with pathname and real external media', () => {
  const h = createHarness({ 'data-site': 'site_fp_res', 'data-api': 'https://in.example.com' });

  h.dispatchWin('error', { target: h.makeEl({ tagName: 'IMG', elAttrs: { src: '/assets/hero.webp?v=2' } }) });
  h.dispatchWin('error', { target: h.makeEl({ tagName: 'SCRIPT', elAttrs: { src: 'https://example.com/assets/app.js' } }) });
  h.dispatchWin('error', { target: h.makeEl({ tagName: 'LINK', elAttrs: { href: '/styles/main.css' } }) });
  h.dispatchWin('error', { target: h.makeEl({ tagName: 'VIDEO', elAttrs: { src: '/media/demo.mp4' } }) });
  h.dispatchWin('error', { target: h.makeEl({ tagName: 'IMG', elAttrs: { src: 'https://cdn.myshop.com/img/banner.webp' } }) });

  h.advance(4000);
  h.doc.visibilityState = 'hidden';
  h.dispatchDoc('visibilitychange');

  const leave = h.allSentEvents().find((e) => e.e === 'page_leave');
  assert.equal(leave.er, 5);
  const msgs = leave.p.err.map((x) => x.m);
  assert.ok(msgs.includes('resource load failed: img (/assets/hero.webp)'), `expected hero.webp pathname, got ${JSON.stringify(msgs)}`);
  assert.ok(msgs.includes('resource load failed: script (/assets/app.js)'), `expected app.js pathname, got ${JSON.stringify(msgs)}`);
  assert.ok(msgs.includes('resource load failed: link (/styles/main.css)'), `expected main.css pathname, got ${JSON.stringify(msgs)}`);
  assert.ok(msgs.includes('resource load failed: video (/media/demo.mp4)'), `expected demo.mp4 pathname, got ${JSON.stringify(msgs)}`);
  assert.ok(msgs.includes('resource load failed: img (cdn.myshop.com/img/banner.webp)'), `expected external CDN media, got ${JSON.stringify(msgs)}`);
});

test('Error noise filter: ignores Script error., browser-extension URLs/messages, and keeps real first-party JS & rejection errors', () => {
  const h = createHarness({ 'data-site': 'site_noise_js', 'data-api': 'https://in.example.com' });

  // Ignored noise runtime errors
  h.dispatchWin('error', { message: 'Script error.', filename: '', lineno: 0 });
  h.dispatchWin('error', { message: 'Script error', filename: undefined, lineno: 0 });
  h.dispatchWin('error', { message: 'TypeError: boom', filename: 'chrome-extension://nkbihfbeogaeaoehlefnkodbefgpgknn/inpage.js', lineno: 1 });
  h.dispatchWin('error', { message: 'ReferenceError: x', filename: 'moz-extension://1234-5678/content.js', lineno: 10 });
  h.dispatchWin('error', { message: 'Error: ext', filename: 'safari-extension://com.example.ext/inject.js', lineno: 2 });
  h.dispatchWin('error', { message: 'Error: webext', filename: 'safari-web-extension://abcd/script.js', lineno: 3 });
  h.dispatchWin('error', { message: 'Error: masked', filename: 'webkit-masked-url://hidden/', lineno: 1 });
  h.dispatchWin('error', { message: "TypeError: undefined is not an object (evaluating 'window.ethereum.selectedAddress')", filename: 'https://example.com/pricing', lineno: 1 });
  h.dispatchWin('error', { message: 'Error in invocation of runtime.sendMessage: missing Extension ID', filename: 'https://example.com/pricing', lineno: 1 });
  h.dispatchWin('error', { message: 'Object Not Found Matching Id:3, MethodName:update, ParamCount:4', filename: '', lineno: 0 });
  h.dispatchWin('error', { message: "TypeError: undefined is not an object (evaluating 'n.standardSelectors')", filename: 'https://example.com/pricing', lineno: 1 });
  h.dispatchWin('error', { message: 'ResizeObserver loop completed with undelivered notifications.', filename: 'https://example.com/app.js', lineno: 0 });
  h.dispatchWin('error', { message: 'AdSense internal error', filename: 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js', lineno: 12 });

  // Ignored noise unhandled rejections
  h.dispatchWin('unhandledrejection', { reason: 'Object Not Found Matching Id:7, MethodName:update, ParamCount:4' });
  h.dispatchWin('unhandledrejection', { reason: new Error("evaluating 'window.ethereum.enable'") });
  const extRej = new Error('Extension context invalidated');
  extRej.stack = 'Error: Extension context invalidated\n    at chrome-extension://abcdef/content.js:42:9';
  h.dispatchWin('unhandledrejection', { reason: extRej });

  // Real first-party errors -> MUST ALL BE REPORTED
  h.dispatchWin('error', { message: "TypeError: Cannot read properties of undefined (reading 'items')", filename: 'https://example.com/assets/checkout.js?v=9', lineno: 128 });
  h.dispatchWin('error', { message: 'Invariant Violation: Hydration mismatch on hero', filename: 'https://example.com/assets/main.js', lineno: 55 });
  h.dispatchWin('unhandledrejection', { reason: new Error('Checkout API returned 500') });

  h.advance(4000);
  h.doc.visibilityState = 'hidden';
  h.dispatchDoc('visibilitychange');

  const leave = h.allSentEvents().find((e) => e.e === 'page_leave');
  assert.equal(leave.er, 3, `expected exactly 3 real errors, got ${JSON.stringify(leave?.p?.err)}`);
  const msgs = leave.p.err.map((x) => x.m);
  assert.ok(msgs.includes("TypeError: Cannot read properties of undefined (reading 'items') (checkout.js:128)"));
  assert.ok(msgs.includes('Invariant Violation: Hydration mismatch on hero (main.js:55)'));
  assert.ok(msgs.includes('Checkout API returned 500'));
});
