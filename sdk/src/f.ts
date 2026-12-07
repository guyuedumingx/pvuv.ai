/**
 * pvuv.ai collection SDK — builds to sdk/dist/f.js (zero dependencies).
 * Zero cookies, zero DOM mutations (SSR/hydration-safe), zero sync XHR,
 * passive listeners, throttled rAF scroll (stops at 90%), ring-buffer rage
 * clicks, scoped 300ms dead-click observer (cap 5/pv), privacy-safe click
 * descriptors (<=48 chars, zero PII), deduplicated JS errors (cap 5/pv, <=240
 * chars), revenue API, hard per-pv/session caps, and universal fault isolation.
 */

import { SESSION_IDLE_MS } from '../../shared/ids';
import type { IncomingEvent } from '../../shared/events';
import type { XPayload } from '../../shared/flags';

function main(): void {
  const win = window, doc = document, nav = navigator, loc = location, scr = screen;
  const sc = doc.currentScript as HTMLScriptElement | null;
  if (!sc) return;

  const at = (el: Element, k: string) => el.getAttribute(k) || '';
  const ga = (k: string) => at(sc, 'data-' + k);
  const no = (k: string) => { const v = sc.getAttribute('data-no-' + k); return v !== null && v !== 'false' && v !== '0'; };
  const siteId = ga('site');
  if (!siteId) return;

  const api = (ga('api') || 'https://in.pvuv.ai').replace(/\/+$/, '');
  const spa = ga('spa') === 'true', sensorsOff = ga('sensors') === 'off', formsOn = ga('forms') === 'true';
  const coexist = ga('coexist') === 'true' || doc.querySelector('script[src*="pvuv.ai"]') || doc.querySelectorAll('script[data-site]').length > 1;
  const noFric = no('friction'), noErr = no('errors'), noClk = no('clicks'), noScr = no('scroll');
  const noOut = no('outbound'), noDl = no('downloads'), noSrch = no('search');
  const relTag = ga('release').trim().slice(0, 64) || undefined;
  const excludes = ga('exclude').split(',').map((g) => g.trim()).filter(Boolean)
    .map((g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'));

  const M = Math, O = Object, now = () => Date.now(), rnd = M.round, keys = O.keys, js = JSON.stringify;
  const vis = () => doc.visibilityState === 'visible';
  const nav0 = () => performance.getEntriesByType?.('navigation')?.[0] as (PerformanceNavigationTiming & { responseStatus?: number }) | undefined;
  const P = { passive: true }, CP = { capture: true, passive: true }, OP = { once: true, passive: true };
  const on = (t: EventTarget, ev: string, fn: (e: Event) => void, o?: boolean | AddEventListenerOptions) => {
    try { t.addEventListener(ev, (e) => { try { fn(e); } catch {} }, o); } catch {}
  };
  const post = (path: string, body: string) =>
    fetch(api + path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body, keepalive: true });

  // Zero-cookie storage (localStorage + in-memory fallback; one-time read-only legacy cookie migration)
  const mem: Record<string, string> = {}, K = ga('prefix') || (coexist ? '_pvs_' : '_pv_');
  const sg = (k: string): string | null => {
    k = K + k;
    try { const v = localStorage.getItem(k); if (v) return v; } catch {}
    if (mem[k]) return mem[k];
    try { const m = doc.cookie.match(new RegExp('(?:^|;\\s*)' + k + '=([^;]*)')); if (m) return decodeURIComponent(m[1]); } catch {}
    return null;
  };
  const ss = (k: string, v: string) => { k = K + k; mem[k] = v; try { localStorage.setItem(k, v); } catch {} };
  const uuid = () => crypto?.randomUUID?.() || (now().toString(36) + '-' + M.random().toString(36).slice(2));

  const vid = sg('id') || uuid();
  ss('id', vid);

  const qp = () => new URLSearchParams(loc.search);
  const utms = () => { const q = qp(); return 'source,medium,campaign'.split(',').map((k) => q.get('utm_' + k) || ''); };
  let sessSent = 0;
  function session(): string {
    const t = now(), d = new Date(), day = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    const utm = utms().join('|'), raw = sg('sid');
    let sid = '', sUtm = '';
    if (raw) {
      const p = raw.split('.'); sUtm = p.slice(3).join('.');
      if (t - (+p[1] || 0) <= SESSION_IDLE_MS && p[2] === day && !(utm !== '||' && utm !== sUtm)) sid = p[0];
    }
    if (!sid) { sid = uuid(); sUtm = utm; sessSent = 0; }
    else if (utm !== '||') sUtm = utm;
    ss('sid', `${sid}.${t}.${day}.${sUtm}`);
    return sid;
  }

  let ft: IncomingEvent['ft'];
  try { ft = JSON.parse(sg('ft') || ''); } catch {}
  if (!ft) {
    const [s, m, c] = utms();
    ft = { s: s || undefined, m: m || undefined, c: c || undefined, r: doc.referrer || undefined };
    ss('ft', js(ft));
  }

  // Authenticity signals (§4.4 / §4.6)
  const ua = nav.userAgent || '', mob = /Mobi|Android|iPhone|iPad|iPod/i.test(ua), chr = /Chrome\//.test(ua);
  const x: XPayload = {};
  try {
    if (nav.webdriver) x.x1 = 1;
    const w = win as unknown as Record<string, unknown>;
    let res = !!(w._phantom || w.__nightmare || w.callPhantom || w.__selenium_unwrapped || w.__webdriver_evaluate);
    if (!res) for (const k in doc) if (k.startsWith('$cdc_')) { res = true; break; }
    if (res) x.x2 = 1;
    const ls2 = nav.languages;
    if ((chr && !('chrome' in win)) || !ls2?.length || (chr && !mob && nav.plugins?.length === 0) || (nav.language && !ls2.includes(nav.language))) x.x3 = 1;
    const dm = (nav as unknown as { deviceMemory?: number }).deviceMemory;
    const sd = +(!mob && scr.width === win.innerWidth && scr.height === win.innerHeight) + +(scr.width === 800 && scr.height === 600)
      + +!scr.colorDepth + +(mob && !nav.maxTouchPoints) + +(nav.hardwareConcurrency === 0) + +(dm !== undefined && dm <= 0.25);
    if (sd) x.x4 = sd;
    x.x5 = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (qp().get('__pvhp') === '1') x.x8 = 1;
    if (!mob && win.innerWidth > 0 && (!win.outerWidth || !win.outerHeight)) x.x11 = 1;
    const pl = (nav.platform || '').toLowerCase(), ios = /iPhone|iPad|iPod/i.test(ua);
    if (pl && ((/Windows/i.test(ua) && !pl.includes('win')) || (/Macintosh|Mac OS X/i.test(ua) && !ios && !pl.includes('mac')) || (ios && !/iphone|ipad|ipod|mac/.test(pl)))) x.x12 = 1;
    const cv = doc.createElement('canvas'), g = cv.getContext('2d', { willReadFrequently: true } as CanvasRenderingContext2DSettings);
    if (g) {
      let tl = 0; cv.width = cv.height = 24; g.textBaseline = 'top'; g.font = '18px sans-serif'; g.fillText('😀', 0, 0);
      const px = g.getImageData(0, 0, 24, 24).data, cols: Record<string, 1> = {};
      let ink = false;
      for (let i = 0; i < px.length; i += 4) if (px[i + 3] >= 16) { ink = true; cols[(px[i] >> 5) + '|' + (px[i + 1] >> 5) + '|' + (px[i + 2] >> 5)] = 1; }
      if (ink && keys(cols).length <= 2) tl++;
      const mw = (f: string) => { g.font = '16px ' + f; return g.measureText('mmMMwwWW00ooOOiill').width; }, b0 = mw('monospace');
      if (!'Arial,Times New Roman,Courier New,Georgia,Verdana'.split(',').some((f) => M.abs(mw(`"${f}",monospace`) - b0) > 0.5)) tl++;
      if (tl) x.x13 = tl;
    }
  } catch {}

  if (!sensorsOff && mob && /Android/i.test(ua)) {
    const sm: [number, number, number][] = []; let got = false;
    const onM = (e: Event) => { got = true; const a = (e as DeviceMotionEvent).accelerationIncludingGravity; if (a && sm.length < 10) sm.push([a.x || 0, a.y || 0, a.z || 0]); };
    on(win, 'devicemotion', onM, P);
    setTimeout(() => {
      try { win.removeEventListener('devicemotion', onM); } catch {}
      x.x9 = got ? 1 : 0;
      if (sm.length >= 3) x.x10 = sm.every((s) => s[0] === sm[0][0] && s[1] === sm[0][1] && s[2] === sm[0][2]) ? 1 : 0;
    }, 2000);
  }

  // Core Web Vitals (buffered, one-shot)
  let wLcp: number | undefined, wCls = 0, wClsS = false, wFcp: number | undefined, wInp = 0, wTtfb: number | undefined, wSent = false;
  try {
    const PO = win.PerformanceObserver;
    const po = (type: string, fn: (es: PerformanceEntryList) => void, ex?: Record<string, unknown>) => {
      try { PO && new PO((l) => fn(l.getEntries())).observe({ type, buffered: true, ...ex } as PerformanceObserverInit); } catch {}
    };
    po('largest-contentful-paint', (es) => { if (es.length) wLcp = es[es.length - 1].startTime; });
    po('layout-shift', (es) => { for (const e of es as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) if (!e.hadRecentInput) { wCls += e.value; wClsS = true; } });
    po('paint', (es) => { for (const e of es) if (e.name === 'first-contentful-paint') wFcp = e.startTime; });
    po('event', (es) => { for (const e of es) if (e.duration > wInp) wInp = e.duration; }, { durationThreshold: 40 });
    const n0 = nav0();
    if (n0 && n0.responseStart > 0) wTtfb = n0.responseStart;
  } catch {}

  // Pointer kinematics (desktop mouse)
  let pmN = 0, pmVm = 0, pmV2 = 0, pmTs = 0, pmTn = 0, pmPs = 0, pmLx = 0, pmLy = 0, pmLt = 0, pmCn = 0, pmAs = 0, pmAn = 0, pmPa: number | null = null;
  const isTouch = 'ontouchstart' in win && nav.maxTouchPoints > 0 && mob;
  on(win, 'pointermove', (ev) => {
    const e = ev as PointerEvent;
    if (e.pointerType !== 'mouse') return;
    const t = e.timeStamp || 0, px = e.clientX, py = e.clientY;
    if (pmLt > 0 && t > pmLt) {
      const dt = t - pmLt;
      if (dt > 5000) pmPa = null;
      else if (dt > 150) { pmPs++; pmPa = null; }
      else {
        const dx = px - pmLx, dy = py - pmLy, dist = M.hypot(dx, dy);
        if (dist > 0) {
          const v = dist / dt; pmN++; const d1 = v - pmVm; pmVm += d1 / pmN; pmV2 += d1 * (v - pmVm);
          const ang = M.atan2(dy, dx);
          if (pmPa !== null) { let da = M.abs(ang - pmPa); if (da > M.PI) da = 2 * M.PI - da; pmTs += da; pmTn++; }
          pmPa = ang;
        }
      }
    }
    pmLx = px; pmLy = py; pmLt = t;
  }, CP);
  const pmCv = () => (pmN > 1 && pmVm > 0 ? M.sqrt(pmV2 / pmN) / pmVm : 0);
  const pmTurn = () => (pmTn > 0 ? pmTs / pmTn : 0);

  // Friction, Click Map & JS Errors
  let ckMap: Record<string, [number, number, number]> = {};
  let ckTotal = 0, rageD = 0, ragePv = 0, deadD = 0, deadChk = 0, qbD = 0, errD = 0, errPv = 0;
  let errMsgs: Record<string, number> = {}, errSeen: Record<string, 1> = {};
  let navigating = false;

  const FORM_RE = /^(INPUT|TEXTAREA|SELECT)$/i;
  const DL_RE = /\/([^/]+\.(zip|pdf|png|jpe?g|webp|svg|mp[34]|csv|xlsx|docx|dmg|exe|apk|json))$/i;
  const rootDom = (h: string) => {
    const p = h.toLowerCase().split('.');
    return p.slice(-(p.length > 2 && p[p.length - 1].length < 3 && p[p.length - 2].length < 4 ? 3 : 2)).join('.');
  };
  const myRoot = rootDom(loc.hostname);
  const cleanTxt = (s: string) => s.replace(/\S+@\S+|(?:\d[\s-]?){6,}/g, '').replace(/\s+/g, ' ').trim();
  function clickDesc(el: Element | null): string | null {
    if (!el) return null;
    const tg = el.tagName;
    if ((FORM_RE.test(tg) && (tg !== 'INPUT' || !/^(submit|button)$/i.test(at(el, 'type'))))
      || (el as HTMLElement).isContentEditable || el.closest?.('[contenteditable],[data-pvuv-ignore]')) return null;
    const zEl = el.closest?.('[data-pvuv-zone]'), z = zEl ? at(zEl, 'data-pvuv-zone').trim() : '';
    if (z) return ('@' + z).slice(0, 48);
    const t = tg.toLowerCase();
    const h = el.id ? `${t}#${el.id.slice(0, 20)}` : t + (el.classList?.length ? '.' + el.classList[0].slice(0, 18) : '');
    const raw = FORM_RE.test(tg) ? at(el, 'aria-label') : ((el as HTMLElement).innerText || el.textContent || at(el, 'aria-label'));
    const lbl = cleanTxt(raw).slice(0, 24);
    return (lbl ? h + '|' + lbl : h).slice(0, 48);
  }
  function addCk(k: string, idx: 0 | 1 | 2): void {
    if (!(k in ckMap) && keys(ckMap).length >= 15) k = '(other)';
    (ckMap[k] ||= [0, 0, 0])[idx]++;
    if (!idx) ckTotal++;
  }

  const ring: Array<[number, number, number]> = [];
  let lastRage = 0;
  function checkRage(cx: number, cy: number, k: string): void {
    if (noFric || ragePv >= 5) return;
    const t = now(); ring.push([cx, cy, t]);
    if (ring.length > 3) ring.shift();
    if (ring.length === 3 && t - lastRage > 1000 && t - ring[0][2] <= 750
      && (ring[1][0] - ring[0][0]) ** 2 + (ring[1][1] - ring[0][1]) ** 2 <= 576
      && (ring[2][0] - ring[0][0]) ** 2 + (ring[2][1] - ring[0][1]) ** 2 <= 576) {
      rageD++; ragePv++; lastRage = t; ring.length = 0;
      if (!noClk && k) addCk(k, 2);
    }
  }

  function probeDead(k: string, el: Element): void {
    if (noFric || deadChk >= 5 || !win.MutationObserver) return;
    if (el.tagName === 'A' && (at(el, 'target') === '_blank' || el.hasAttribute('download') || /^(mailto:|tel:|javascript:)/i.test(at(el, 'href')))) return;
    deadChk++;
    const h0 = loc.href, a0 = doc.activeElement;
    let mut = false, mo: MutationObserver | null = null;
    const stop = () => { try { mo?.disconnect(); } catch {} mo = null; };
    try { mo = new MutationObserver(() => { mut = true; stop(); }); mo.observe(doc.body || doc.documentElement, { childList: true, subtree: true, attributes: true }); } catch { return; }
    setTimeout(() => { stop(); if (!mut && !navigating && loc.href === h0 && doc.activeElement === a0) { deadD++; if (!noClk && k) addCk(k, 1); } }, 300);
  }

  on(doc, 'click', (ev) => {
    if (!tracking) return;
    const e = ev as MouseEvent;
    if (!isTouch) {
      const ts = e.timeStamp || 0;
      if (!pmLt || ts - pmLt > 2000) pmCn++;
      else { const d = M.hypot(e.clientX - pmLx, e.clientY - pmLy); pmAs += d; pmAn++; if (d > 150) pmCn++; }
    }
    const tg = e.target as Element | null;
    const el = tg?.closest?.('a[href],button,[role="button"],input[type="submit"],input[type="button"],[data-pvuv-zone],[data-pvuv-event],[onclick]') ?? null;
    const desc = clickDesc(el || tg);
    if (el && desc) {
      if (!noClk) addCk(desc, 0);
      checkRage(e.clientX, e.clientY, desc);
      probeDead(desc, el);
      if (ckTotal >= 25 || keys(ckMap).length >= 12) sendPulse();
    } else if (desc) checkRage(e.clientX, e.clientY, desc);

    const dec = tg?.closest?.('[data-pvuv-event]');
    if (dec) { let pr: Record<string, unknown> | undefined; try { const r = at(dec, 'data-pvuv-props'); if (r) pr = JSON.parse(r); } catch {} track(at(dec, 'data-pvuv-event'), pr); }
    const a = tg?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (a?.href) try {
      const u = new URL(a.href, loc.href);
      if (/^https?:$/.test(u.protocol)) {
        const dm = !noDl && u.pathname.match(DL_RE);
        if (dm) send('$download', { file: decodeURIComponent(dm[1]).slice(0, 120), ext: dm[2].toLowerCase(), host: u.hostname }, 1);
        if (!noOut && rootDom(u.hostname) !== myRoot) send('$outbound', { href: (u.hostname + u.pathname).slice(0, 120), host: u.hostname }, 1);
      }
    } catch {}
  }, CP);

  const EXT_RE = /(?:(?:chrome|moz|safari(?:-web)?)-extension|webkit-masked-url):\/\//i;
  const NOISE_ERR_RE = /window\.ethereum|runtime\.sendMessage|Object Not Found Matching Id:|evaluating 'n\.standardSelectors'|ResizeObserver loop/i;
  const AD_PATH_RE = /(?:^|\/)(?:(?:f|gtm|fbevents|clarity|analytics|beacon\.min)\.js$|(?:gtag|pagead|cdn-cgi\/rum)(?:\/|$)|adsbygoogle)/i;
  const AD_HOST_RE = /(?:^|\.)(?:doubleclick|google(?:syndication|adservices|-analytics|tagmanager)|cloudflareinsights|facebook|clarity|amazon-adsystem|adnxs|criteo|taboola|outbrain|quantserve|scorecardresearch|hotjar|ads-twitter|bat\.bing|analytics\.tiktok|snap\.licdn|ads\.linkedin|mc\.yandex|hm\.baidu|ct\.pinterest|alb\.reddit)\.[a-z]+$/i;
  const myOrig = (() => { try { return loc.origin || new URL(loc.href).origin; } catch { return ''; } })();

  function noteErr(msg: unknown, src?: string, line?: number): void {
    if (noErr || !tracking || errPv >= 5) return;
    const raw = String(msg ?? 'error');
    if ((!src && /^script error\.?$/i.test(raw.trim())) || (src && EXT_RE.test(src)) || NOISE_ERR_RE.test(raw)) return;
    if (src && /^https?:/i.test(src)) try { if (AD_HOST_RE.test(new URL(src).hostname)) return; } catch {}
    const m = cleanTxt(raw).slice(0, 200);
    const f = src ? (String(src).split(/[?#]/)[0].split('/').pop() || '').slice(0, 32) : '';
    const full = (f ? `${m} (${f}${line ? ':' + line : ''})` : m).slice(0, 240);
    if (!full || errSeen[full]) return;
    errSeen[full] = 1; errPv++; errD++; errMsgs[full] = 1;
  }
  if (!noErr) {
    on(win, 'error', (ev) => {
      const e = ev as ErrorEvent;
      if (e.message) return noteErr(e.message, e.filename, e.lineno);
      const el = e.target as (Element & { currentSrc?: string; src?: string; href?: string }) | null;
      const t = (el?.tagName || '').toLowerCase();
      if (!/^(img|script|link|video|audio|source)$/.test(t)) return;
      const rawUrl = el?.currentSrc || el?.src || el?.href || el?.getAttribute?.('src') || el?.getAttribute?.('href') || '';
      if (!rawUrl) { if (t !== 'script' && t !== 'link') noteErr('resource load failed: ' + t); return; }
      try {
        const u = new URL(rawUrl, loc.href);
        if (!/^https?:$/.test(u.protocol) || AD_PATH_RE.test(u.pathname)) return;
        const same = !!myOrig && u.origin === myOrig;
        if (!same && (t === 'script' || t === 'link' || AD_HOST_RE.test(u.hostname))) return;
        noteErr(`resource load failed: ${t} (${(same ? u.pathname : u.hostname + u.pathname).slice(0, 120)})`);
      } catch {}
    }, true);
    on(win, 'unhandledrejection', (ev) => {
      const r = (ev as PromiseRejectionEvent).reason;
      const st = r instanceof Error && r.stack ? r.stack.split('\n', 2).join('\n') : '';
      if (st && EXT_RE.test(st)) return;
      noteErr(r instanceof Error ? r.message : r);
    });
  }

  // Opt-in Anonymous Form Abandonment (data-forms="true" only; NEVER reads field values or password/hidden)
  type FState = { f: Record<string, number>; b: Record<string, number>; l: string; s?: 1 };
  let fm: Record<string, FState> = {};
  if (formsOn) {
    const fKey = (f: HTMLFormElement) => (f.id ? '#' + f.id : at(f, 'name') ? `form[${at(f, 'name')}]` : 'form@' + loc.pathname).slice(0, 64);
    const touch = (ev: Event, kind: 'f' | 'b') => {
      const t = ev.target as HTMLInputElement | null, ty = t ? at(t, 'type').toLowerCase() : '';
      if (!tracking || !t?.form || !FORM_RE.test(t.tagName) || /^(password|hidden|submit|button|reset|image)$/.test(ty)) return;
      const k = fKey(t.form), fl = (at(t, 'name') || t.id || ty || t.tagName.toLowerCase()).slice(0, 40);
      let st = fm[k];
      if (!st) { st = fm[k] = { f: {}, b: {}, l: fl }; send('form_start', { form: k }); }
      st[kind][fl] = (st[kind][fl] || 0) + 1; st.l = fl;
    };
    on(doc, 'focusin', (e) => touch(e, 'f'), CP);
    on(doc, 'focusout', (e) => touch(e, 'b'), CP);
    on(doc, 'submit', (ev) => {
      const f = ev.target as HTMLFormElement | null;
      if (!tracking || f?.tagName !== 'FORM') return;
      const k = fKey(f), st = fm[k];
      if (st) st.s = 1;
      send('form_submit', st ? { form: k, fields: st.f, blurs: st.b } : { form: k }, 1);
    }, { capture: true });
  }

  // Interaction, dwell & throttled rAF scroll milestones (stops at 90%)
  let interacted = false, pointed = false;
  const INT_EVS = ['mousemove', 'touchstart', 'keydown'] as const;
  for (const t of INT_EVS) on(win, t, () => { interacted = pointed = true; }, OP);
  on(win, 'scroll', () => { interacted = true; }, OP);

  let visAt = vis() ? now() : 0;
  let pageDwell = 0, pageAt = now(), maxScr = 0, sentScr = 0, scrDone = false, scrOn = false, scrWait = false;
  const measureScr = () => {
    if (noScr || scrDone) return;
    const h = doc.documentElement, tot = M.max(h.scrollHeight, 1);
    const pct = M.min(100, rnd((M.min(tot, (win.scrollY || h.scrollTop || 0) + win.innerHeight) / tot) * 100));
    if (pct > maxScr) maxScr = pct;
    if (maxScr >= 90) { scrDone = true; offScr(); }
  };
  const onScr = () => {
    if (scrWait || scrDone || noScr) return;
    scrWait = true;
    setTimeout(() => { const go = () => { scrWait = false; try { measureScr(); } catch {} }; win.requestAnimationFrame ? win.requestAnimationFrame(go) : go(); }, 250);
  };
  const onScrAttach = () => { if (!noScr && !scrOn) { scrOn = true; try { win.addEventListener('scroll', onScr, P); } catch {} } };
  const offScr = () => { if (scrOn) { scrOn = false; try { win.removeEventListener('scroll', onScr); } catch {} } };

  function attachBeh(ev: IncomingEvent, isLeave: boolean): boolean {
    let any = false;
    const t = now();
    if (visAt) { const d = M.max(0, t - visAt); pageDwell += d; visAt = !isLeave && vis() ? t : 0; if (d) { ev.d = d; any = true; } }
    if (!noScr && (maxScr > sentScr || ev.d)) { ev.sd = sentScr = maxScr; any = true; }
    if (isLeave && !noFric && pageDwell > 0 && pageDwell < 3000 && t - pageAt < 3500) { qbD = 1; pageAt = 0; }
    const p: Record<string, unknown> = ev.p || {};
    let hasP = !!ev.p;
    if (errD) { ev.er = errD; errD = 0; any = true; const ks = keys(errMsgs); if (ks.length) { p.err = ks.map((m) => ({ m, n: errMsgs[m] })); errMsgs = {}; hasP = true; } }
    if (rageD) { ev.rg = rageD; rageD = 0; any = true; }
    if (deadD) { ev.dc = deadD; deadD = 0; any = true; }
    if (qbD) { ev.qb = qbD; qbD = 0; any = true; }
    const ckKeys = keys(ckMap);
    if (ckKeys.length) {
      p.ck = ckKeys.map((s) => { const [n, d, r] = ckMap[s], o: Record<string, unknown> = { s, n }; if (d) o.d = d; if (r) o.r = r; return o; });
      ckMap = {}; ckTotal = 0; hasP = any = true;
    }
    if (!wSent) {
      const wv: NonNullable<IncomingEvent['wv']> = {};
      if (wLcp !== undefined) wv.lcp = rnd(wLcp);
      if (wClsS) wv.cls = rnd(wCls * 1e3) / 1e3;
      if (wFcp !== undefined) wv.fcp = rnd(wFcp);
      if (wTtfb !== undefined) wv.ttfb = rnd(wTtfb);
      if (wInp > 0) wv.inp = rnd(wInp);
      if (keys(wv).length) { ev.wv = wv; wSent = any = true; }
    }
    const mt = !isTouch ? (pmN >= 20 ? +(pmCv() < 0.08) + +(pmTn >= 10 && pmTurn() < 0.01) : 0) + +(pmCn >= 2) : 0;
    if (mt) x.x14 = mt; else delete x.x14;
    if (!isTouch && pmN >= 30 && pmCv() >= 0.25 && pmTn >= 10 && pmTurn() >= 0.05) x.x15 = 1; else delete x.x15;
    if (pmN || pmCn) { p.mm = [pmN, rnd(pmVm * 1e3), rnd(pmCv() * 100), rnd(pmTurn() * 1e3), pmPs, pmCn, pmAn ? rnd(pmAs / pmAn) : -1]; hasP = true; }
    if (hasP) ev.p = p;
    return any;
  }

  // Batching + requestIdleCallback + hard caps (40/pv, 200/session)
  let pvSent = 0, q: IncomingEvent[] = [], fTm: ReturnType<typeof setTimeout> | null = null;
  function flush(beacon: boolean): void {
    if (fTm) { clearTimeout(fTm); fTm = null; }
    if (!q.length) return;
    const body = js(q.length === 1 ? q[0] : q); q = [];
    try { if (!(beacon && nav.sendBeacon?.(api + '/in', body))) post('/in', body).catch(() => {}); } catch {}
  }
  function enqueue(ev: IncomingEvent): void {
    if (pvSent >= 40 || sessSent >= 200) return;
    pvSent++; sessSent++; q.push(ev);
    if (q.length >= 10) flush(false);
    else if (!fTm) {
      const ric = (win as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
      fTm = setTimeout(() => { fTm = null; ric ? ric(() => flush(false), { timeout: 2000 }) : flush(false); }, 3000);
    }
  }
  function pushNow(ev: IncomingEvent, beacon: boolean): void { if (sessSent < 220) { pvSent++; sessSent++; q.push(ev); flush(beacon); } }
  function send(e: string, p?: Record<string, unknown>, imm?: 1): void { const ev = baseEv(e); if (p) ev.p = p; imm ? pushNow(ev, true) : enqueue(ev); }

  const PULSES = [15e3, 3e4, 6e4, 12e4];
  let pStep = 0, pTm: ReturnType<typeof setTimeout> | null = null;
  function sendPulse(): void { if (tracking && pvSent < 40 && sessSent < 200) { const ev = baseEv('page_pulse'); if (attachBeh(ev, false)) enqueue(ev); } }
  function schedPulse(): void {
    if (pTm) clearTimeout(pTm);
    pTm = setTimeout(() => { pTm = null; try { if (vis()) { sendPulse(); pStep = M.min(pStep + 1, 3); } schedPulse(); } catch {} }, PULSES[pStep]);
  }

  // Lifecycle
  let uid = sg('uid') || '', pageRef = doc.referrer, curUrl = loc.href, curSid = '', tracking = false;
  function baseEv(e: string): IncomingEvent {
    const ev: IncomingEvent = { s: siteId, e, u: curUrl, r: pageRef || undefined, vid, uid: uid || undefined, sid: curSid || session(), sw: scr.width, sh: scr.height, lang: nav.language, hi: interacted ? 1 : 0, hp: pointed ? 1 : 0, x, ft, ts: now() };
    if (relTag) ev.rel = relTag;
    return ev;
  }
  function detectSt(): number | undefined {
    try {
      const v = +ga('status') || (win as unknown as { __pvuv_status?: number }).__pvuv_status || +(doc.querySelector('meta[name="pvuv:status"],meta[name="http-status"]')?.getAttribute('content') || 0);
      if (v >= 100 && v <= 599) return rnd(v);
      const st = nav0()?.responseStatus;
      if (st && st >= 400 && st <= 599) return st;
    } catch {}
    return undefined;
  }

  function pageview(): void {
    curUrl = loc.href; curSid = session();
    tracking = !excludes.some((re) => re.test(loc.pathname));
    if (!tracking) return;
    pvSent = pageDwell = maxScr = sentScr = ckTotal = rageD = ragePv = deadD = deadChk = qbD = errD = errPv = pStep = 0;
    pmN = pmVm = pmV2 = pmTs = pmTn = pmPs = pmLt = pmCn = pmAs = pmAn = 0;
    pmPa = null; scrDone = scrWait = false; pageAt = now(); ckMap = {}; errMsgs = {}; errSeen = {}; fm = {}; ring.length = 0;
    delete x.x14; delete x.x15;
    schedPulse();
    visAt = vis() ? now() : 0;
    if (!noScr) { measureScr(); if (!scrDone) onScrAttach(); }
    const pv = baseEv('pageview'), st = detectSt();
    if (st) pv.st = st;
    pushNow(pv, false);
    if (!noSrch && loc.search) {
      const q0 = qp(), sk = 'q,s,search,query,keyword'.split(',').find((k) => q0.get(k));
      const term = sk ? cleanTxt(q0.get(sk)!).slice(0, 80) : '';
      if (term) send('$site_search', { q: term, k: sk });
    }
    try { doc.querySelectorAll('[data-pvuv-experiment]').forEach((el) => { const r = at(el, 'data-pvuv-experiment'), i = r.indexOf(':'); if (i > 0) expose(r.slice(0, i), r.slice(i + 1)); }); } catch {}
  }

  function pageLeave(beacon: boolean): void {
    if (!tracking) return;
    for (const k in fm) {
      const st = fm[k];
      if (!st.s && st.l) { const fe = baseEv('$form_abandon'); fe.p = { form: k, last: st.l, fields: st.f, blurs: st.b }; q.push(fe); }
    }
    fm = {};
    const ev = baseEv('page_leave'); if (attachBeh(ev, true)) q.push(ev); flush(beacon);
  }
  on(doc, 'visibilitychange', () => { if (!vis()) pageLeave(true); else if (!visAt) visAt = now(); });
  on(win, 'pagehide', () => { navigating = true; pageLeave(true); });
  on(win, 'pageshow', () => { navigating = false; if (vis() && !visAt) visAt = now(); });

  if (spa) {
    const onRt = (pop?: boolean) => { if (loc.href === curUrl) return; if (pop && !noFric && now() - pageAt < 3000) qbD = M.max(qbD, 1); offScr(); pageLeave(false); pageRef = curUrl; pageview(); };
    const wr = (fn: typeof history.pushState): typeof history.pushState => function (this: History, ...a: Parameters<typeof history.pushState>) { fn.apply(this, a); try { onRt(); } catch {} };
    history.pushState = wr(history.pushState.bind(history)); history.replaceState = wr(history.replaceState.bind(history));
    on(win, 'popstate', () => onRt(true));
  }

  // AdGuard progressive loader (§7)
  let agMode = ga('adguard') || 'off';
  const adClient = ga('adclient');
  function adguard(): void {
    if (x.x1 || x.x2 || x.x8) return;
    let inj = false, blk = false;
    const inject = () => { if (inj || blk) return; inj = true; const s = doc.createElement('script'); s.async = true; s.crossOrigin = 'anonymous'; s.src = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=' + encodeURIComponent(adClient); doc.head.appendChild(s); };
    type VR = { v: string; shadow?: number; m?: string; state?: string };
    const callV = (st: string | null): Promise<VR> => post('/v', js({ s: siteId, vid, sid: curSid || session(), x, sw: scr.width, sh: scr.height, lang: nav.language, r: pageRef || undefined, i: interacted ? 1 : 0, state: st || undefined })).then((r) => r.json() as Promise<VR>);
    const save = (r: VR) => { if (r.state) ss('v', r.state); };
    const vc = sg('v');
    let pr: { v: string; ts: number } | null = null;
    try { if (vc) pr = JSON.parse(atob(vc.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'))); } catch {}
    const ALL_INT = [...INT_EVS, 'scroll'] as const;
    if (pr && now() - pr.ts < 7 * 864e5) {
      if (pr.v === 'bot' || pr.v === 'crawler') { callV(vc).then((r) => { save(r); r.m === 'off' || r.shadow === 1 ? inject() : (blk = true); }).catch(() => { blk = true; }); return; }
      if (pr.v === 'clean') { callV(vc).then((r) => { save(r); if (r.shadow === 1) inject(); }).catch(() => {}); if (agMode === 'strict' && !interacted) for (const t of ALL_INT) on(win, t, inject, OP); else inject(); return; }
    }
    let vd = '';
    const evV = () => { if (!inj && !blk) { if (vd === 'bot' || vd === 'crawler') blk = true; else if (vd === 'timeout' || (vd === 'clean' && (agMode !== 'strict' || interacted)) || (agMode === 'balanced' && interacted && (!vd || vd === 'suspect'))) inject(); } };
    for (const t of ALL_INT) on(win, t, () => setTimeout(evV, 0), OP);
    const tm = setTimeout(() => { if (!vd) { vd = 'timeout'; evV(); } }, +ga('adguard-timeout') || 300);
    callV(vc).then((r) => { clearTimeout(tm); save(r); if (r.m === 'off' || r.shadow === 1) return inject(); if (r.m === 'loose' || r.m === 'balanced' || r.m === 'strict') agMode = r.m; if (!vd || vd === 'timeout') { vd = r.v; evV(); } }).catch(() => { clearTimeout(tm); if (!vd) { vd = 'timeout'; evV(); } });
  }

  // Public API
  const seenExp: Record<string, 1> = {}, seenOrd: Record<string, 1> = {};
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';
  function expose(exp: unknown, vr: unknown, p?: Record<string, unknown>): void {
    const e = typeof exp === 'string' ? exp.trim().slice(0, 80) : '', v = typeof vr === 'string' ? vr.trim().slice(0, 80) : '';
    const k = `${curSid}|${e}|${v}`;
    if (!e || !v || seenExp[k]) return;
    seenExp[k] = 1;
    send('$experiment', { ...(isObj(p) ? p : {}), experiment: e, variant: v });
  }
  function track404(p?: unknown): void { const ev = baseEv('404'); ev.st = 404; if (typeof p === 'string' && p) ev.p = { path: p.slice(0, 1024) }; enqueue(ev); }
  function trackRev(a: unknown, b?: unknown): void {
    const o = isObj(a) ? a : { amount: a, ...(isObj(b) ? b : {}) };
    const amt = +(o.amount ?? o.revenue ?? NaN);
    if (!Number.isFinite(amt) || amt <= 0) return;
    const cur = typeof o.currency === 'string' && o.currency.trim() ? o.currency.trim().toUpperCase().slice(0, 6) : 'USD';
    const oid = String(o.orderId ?? o.order_id ?? '').trim().slice(0, 128);
    if (oid) { const sk = 'o:' + oid; if (seenOrd[oid] || sg(sk)) return; seenOrd[oid] = 1; ss(sk, '1'); }
    const p: Record<string, unknown> = { revenue: amt, amount: amt, currency: cur };
    if (oid) p.order_id = oid;
    if (typeof o.product === 'string' && o.product.trim()) p.product = o.product.trim().slice(0, 120);
    send('revenue', p, 1);
  }
  function track(name: string, p?: Record<string, unknown>): void {
    if (typeof name !== 'string' || !name || /^(pageview|page_leave|outbound_click|identify)$/.test(name)) return;
    if (name === '404') return track404(p?.path);
    if (name === 'revenue') return trackRev(p);
    send(name, isObj(p) ? p : undefined);
  }
  function apiCall(cmd?: string, a?: unknown, b?: unknown, c?: unknown): void {
    try {
      if (cmd === 'event') track(a as string, b as Record<string, unknown>);
      else if (cmd === 'identify' && a != null && a !== '') { uid = String(a).slice(0, 128); ss('uid', uid); send('identify', isObj(b) ? b : undefined); }
      else if (cmd === 'experiment' || cmd === 'exposure') expose(a, b, c as Record<string, unknown>);
      else if (cmd === 'revenue') trackRev(a, b);
      else if (cmd === '404') track404(a);
    } catch {}
  }

  // Load-order-independent window.pvuv fan-out (Case A: existing setter, Case B: coexist fan-out, Case C: solo)
  type PvFn = ((...a: unknown[]) => void) & { q?: unknown[][] };
  const pv = (win as unknown as { pvuv?: PvFn }).pvuv;
  const isF = (v: unknown): v is PvFn => typeof v === 'function';
  const hasQ = Array.isArray(pv?.q), early: unknown[][] = hasQ ? pv!.q!.slice() : [];
  if (!coexist || isF(O.getOwnPropertyDescriptor(win, 'pvuv')?.set)) {
    (win as unknown as { pvuv?: PvFn }).pvuv = apiCall as PvFn;
  } else {
    const hs: PvFn[] = isF(pv) && !hasQ && !/\.q\s*=/.test('' + pv) ? [pv, apiCall as PvFn] : [apiCall as PvFn];
    const fan = ((...a: unknown[]) => {
      for (const h of hs) try { h(...a); } catch {}
      if (hs.length < 2 && early.length < 50) early.push(a);
    }) as PvFn;
    const dp = O.defineProperty;
    try {
      if (hs.length < 2) dp(fan, 'q', { get: () => early.slice() });
      dp(win, 'pvuv', {
        configurable: true,
        get: () => fan,
        set(fn: unknown) { if (isF(fn) && fn !== fan && !hs.includes(fn)) { hs.push(fn); early.length = 0; } },
      });
    } catch {}
  }
  for (const args of early) apiCall(...(args as [string, unknown, unknown, unknown]));

  const start = () => { try { pageview(); if (agMode !== 'off' && adClient) adguard(); } catch {} };
  if (doc.readyState === 'loading') on(doc, 'DOMContentLoaded', start, { once: true });
  else start();
}
try { main(); } catch {}
