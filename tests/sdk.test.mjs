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
    querySelector() { return null; },
    querySelectorAll() { return []; },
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

  // Must not bloat beyond baseline raw size (16,072 B before Phase 4)
  assert.ok(raw < 16072, `expected raw (${raw}) < baseline (16072)`);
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
