/**
 * Site Town 2.0 ("站群微缩小镇 2.0") — Scalable 60fps 3D Isometric Miniature Town Engine.
 *
 * Hybrid Architecture:
 *   1. Offscreen Static Ground Canvas (island cliffs, emerald turf, cobblestone avenues,
 *      crosswalks, turquoise canal moat & 4 arched bridges for Ring 2+, flower tufts)
 *   2. 60fps HiDPI Main Canvas (sky + 24h day/night cycle, twinkling stars, canal shimmer,
 *      golden road trails, Y-sorted 3D WebP buildings & landmarks, swaying clay trees,
 *      vintage streetlamps, animated fountain shimmer, tram headlight & clay pedestrians
 *      color-coded by real source ratios, animated bot shields, conversion coin glints)
 *   3. Crisp HTML HUD Layer (minimal floating pills with Smart Zoom/Density LOD & collision
 *      nudging, District Nameplates, District Quick-Jump bar, Spotlight filters, Compact
 *      Mini-Map Radar, 24h Day/Night playback dock, and 340px Right-Edge Detail Drawer).
 */
(function () {
  var THEME_STORAGE_KEY = 'pvuv.buildingThemes';
  var ASSET_BASE = '/assets/tycoon/';
  var GUARD_IMG = ASSET_BASE + 'prop-bot-shield.webp';
  var DAY_CYCLE_MS = 24000; // 24s smooth 24-hour day/night loop
  var MAX_WALKERS = 65;

  // Read shared layout & 12-style catalog from window.PVTownCore
  function core() {
    return window.PVTownCore || {};
  }

  function getStylesList() {
    var c = core();
    return c.BUILDING_STYLES || [
      'flagship', 'arcade', 'racing', 'puzzle', 'chalet', 'cinema',
      'music', 'gallery', 'bank', 'content', 'tool', 'starter',
    ];
  }

  function getStyleMeta(key) {
    var c = core();
    var norm = c.normalizeArchetype ? (c.normalizeArchetype(key) || 'starter') : (key === 'game' ? 'arcade' : (key || 'starter'));
    if (c.BUILDING_STYLE_META && c.BUILDING_STYLE_META[norm]) return c.BUILDING_STYLE_META[norm];
    return { id: 'starter', asset: 'building-starter.webp', label_zh: '轻巧小铺', label_en: 'Starter Kiosk', icon: '🏪', aspect: 535 / 512 };
  }

  function buildingUrl(arch) {
    return ASSET_BASE + getStyleMeta(arch).asset;
  }

  // ── Persistent Style Overrides (localStorage) ───────────────────────────
  function readThemes() {
    try {
      var raw = localStorage.getItem(THEME_STORAGE_KEY);
      var parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function saveSiteTheme(siteId, theme) {
    var map = readThemes();
    var c = core();
    if (!theme || theme === 'auto') {
      delete map[siteId];
    } else {
      var norm = c.normalizeArchetype ? c.normalizeArchetype(theme) : theme;
      if (norm) map[siteId] = norm;
    }
    try { localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(map)); } catch (e) { /* ignore */ }
  }

  function resolveArchetype(siteId, fallback) {
    var map = readThemes();
    var pick = map[siteId];
    if (pick) return getStyleMeta(pick).id;
    return getStyleMeta(fallback).id;
  }

  // ── Formatting & i18n Helpers ───────────────────────────────────────────
  function isZh() {
    return (window.PVI18N && window.PVI18N.lang === 'zh') || document.documentElement.lang === 'zh';
  }

  function isDarkTheme() {
    return document.documentElement.getAttribute('data-resolved-theme') === 'dark';
  }

  function prefersReducedMotion() {
    try { return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function t(s) { return window.PVI18N ? window.PVI18N.t(s) : s; }
  function te(s) { return esc(t(s)); }
  function fmt(n) { return n == null ? '–' : Number(n).toLocaleString('en-US'); }

  function fmtCompact(n) {
    if (n == null || !Number.isFinite(Number(n))) return '…';
    var v = Number(n);
    if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(Math.round(v));
  }

  function money(v) {
    if (v == null || !Number.isFinite(Number(v))) return '$0';
    var n = Number(v);
    return '$' + (n >= 100 ? Math.round(n).toLocaleString('en-US') : n.toFixed(2).replace(/\.00$/, ''));
  }

  function gradeCssClass(g) {
    if (!g || g === '–') return '';
    return 'grade-' + String(g).replace('+', 'plus');
  }

  function periodShortLabel(token) {
    var zh = isZh();
    if (!token || token === '7d') return zh ? '7d' : '7d';
    if (token === '24h') return '24h';
    if (token === 'today') return zh ? '今日' : 'Today';
    if (token === '30d') return '30d';
    if (token === '90d') return '90d';
    if (token === 'yesterday') return zh ? '昨日' : 'Yday';
    if (token.indexOf('custom:') === 0) return zh ? '周期' : 'Range';
    return token;
  }

  function periodTitleLabel(periodToken) {
    var map = {
      today: 'Today', '24h': 'Last 24 hours', '7d': 'Last 7 days', '30d': 'Last 30 days',
      '90d': 'Last 90 days', yesterday: 'Yesterday', this_week: 'This week',
      last_week: 'Last week', this_month: 'This month', last_month: 'Last month', this_year: 'This year',
    };
    if (periodToken && periodToken.indexOf('custom:') === 0) {
      var parts = periodToken.split(':');
      return parts[1] + ' → ' + parts[2];
    }
    return t(map[periodToken] || 'Last 7 days');
  }

  function phaseForHour(h) {
    var hr = ((h % 24) + 24) % 24;
    if (hr >= 5 && hr < 8) return { key: 'Dawn', icon: '🌅', night: Math.max(0, 1 - (hr - 5) / 3) * 0.45, dusk: 0.45 };
    if (hr >= 8 && hr < 12) return { key: 'Morning', icon: '☀️', night: 0, dusk: 0 };
    if (hr >= 12 && hr < 17) return { key: 'Afternoon', icon: '🌤️', night: 0, dusk: 0 };
    if (hr >= 17 && hr < 20) {
      var p = (hr - 17) / 3;
      return { key: 'Sunset', icon: '🌇', night: p * 0.65, dusk: Math.sin(p * Math.PI) * 0.85 };
    }
    return { key: 'Starry Night', icon: '🌙', night: 1, dusk: 0.1 };
  }

  function formatClock(hFloat) {
    var hr = Math.floor(((hFloat % 24) + 24) % 24);
    var p = phaseForHour(hFloat);
    return {
      hhmm: String(hr).padStart(2, '0') + ':00',
      label: String(hr).padStart(2, '0') + ':00 ' + t(p.key),
      icon: p.icon,
      hourInt: hr,
      night: p.night,
      dusk: p.dusk,
    };
  }

  function lerp(a, b, f) { return a + (b - a) * f; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function lerpRgb(c1, c2, f) {
    var k = clamp(f, 0, 1);
    return 'rgb(' + Math.round(lerp(c1[0], c2[0], k)) + ','
      + Math.round(lerp(c1[1], c2[1], k)) + ','
      + Math.round(lerp(c1[2], c2[2], k)) + ')';
  }

  // ── Sprite Image Preloader (All 15 Transparent WebP Assets) ─────────────
  var spriteCache = new Map();
  var spriteLoadedCallbacks = [];

  function preloadAllSprites() {
    var assets = [
      'landmark-fountain.webp', 'landmark-station.webp', 'prop-bot-shield.webp',
    ];
    getStylesList().forEach(function (k) {
      assets.push(getStyleMeta(k).asset);
    });
    assets.forEach(function (fn) {
      if (spriteCache.has(fn)) return;
      var img = new Image();
      img.decoding = 'async';
      img.onload = function () {
        img._ready = true;
        spriteLoadedCallbacks.forEach(function (cb) { cb(); });
      };
      img.onerror = function () { img._failed = true; };
      img.src = ASSET_BASE + fn;
      spriteCache.set(fn, img);
    });
  }

  function getSprite(assetFilename) {
    var img = spriteCache.get(assetFilename);
    if (!img) {
      preloadAllSprites();
      img = spriteCache.get(assetFilename);
    }
    return img && img._ready ? img : null;
  }

  // ── Runtime State ───────────────────────────────────────────────────────
  var state = {
    host: null,
    opts: null,
    sites: [],
    siteById: new Map(),
    streetMap: new Map(),
    streetData: null,
    layout: null,
    demoCount: 0,

    // Canvas & Offscreen static ground
    stageEl: null,
    canvas: null,
    ctx: null,
    width: 1100,
    height: 640,
    dpr: 1,
    groundCanvas: null,
    groundKey: '',
    groundOriginX: 0,
    groundOriginY: 0,
    groundScale: 1,

    // Mini-map
    minimapCard: null,
    minimapCanvas: null,
    minimapCtx: null,
    minimapVisible: false,
    minimapManualToggle: null,
    minimapDragging: false,

    // Camera (world center + zoom with smooth target interpolation)
    cam: { x: 0, y: 0, zoom: 0.9, tx: 0, ty: 0, tz: 0.9 },
    activeDistrict: 'all',

    // Interaction
    hoveredSiteId: null,
    selectedSiteId: null,
    spotlight: 'all', // 'all' | 'active' | 'alert'
    searchQuery: '',
    searchMatches: new Set(),

    // Pointer pan/zoom state
    pointers: new Map(),
    dragActive: false,
    dragMoved: false,
    dragStartX: 0,
    dragStartY: 0,
    dragCamX: 0,
    dragCamY: 0,
    pinchStartDist: 0,
    pinchStartZoom: 1,

    // 24h Day/Night Playback
    playing24h: false,
    scrubOpen: false,
    manualHour: null, // null = live ambient clock (Light=13.5, Dark=22.5), else 0..23.99
    playbackHour: 13.5,
    lastFramePerf: 0,
    rafId: 0,
    needsStaticRedraw: true,

    // Living World Motion Pools
    walkers: [],
    trails: [],
    coins: [],
    botDots: [],
    stars: [],
    tramGlow: 0,
    spawnCarry: 0,
    trailCarry: 0,
    coinCarry: 0,

    // Ticker rotation
    tickerItems: [],
    tickerIndex: 0,
    tickerTimer: 0,

    // Recycled DOM pill & district nameplate pools
    pillEls: new Map(),
    plateEls: new Map(),
    resizeObs: null,
    themeListenerBound: false,
    visListenerBound: false,
  };

  // Pre-generate deterministic starfield for starry night sky
  (function initStars() {
    var seed = 4219;
    function rnd() {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    }
    for (var i = 0; i < 68; i++) {
      state.stars.push({
        nx: rnd(),
        ny: rnd() * 0.72,
        r: 0.7 + rnd() * 1.4,
        phase: rnd() * Math.PI * 2,
        speed: 1.2 + rnd() * 2.2,
      });
    }
  })();

  // ── Camera Math ─────────────────────────────────────────────────────────
  function worldToScreen(wx, wy) {
    return {
      x: (wx - state.cam.x) * state.cam.zoom + state.width * 0.5,
      y: (wy - state.cam.y) * state.cam.zoom + state.height * 0.5,
    };
  }

  function screenToWorld(sx, sy) {
    return {
      x: (sx - state.width * 0.5) / state.cam.zoom + state.cam.x,
      y: (sy - state.height * 0.5) / state.cam.zoom + state.cam.y,
    };
  }

  function minZoomAllowed() {
    return state.sites.length > 22 ? 0.30 : 0.42;
  }

  function fitBounds(bounds, immediate, padFactor) {
    if (!bounds) return;
    var pad = padFactor || 0.90;
    var bw = Math.max(240, bounds.maxX - bounds.minX);
    var bh = Math.max(180, bounds.maxY - bounds.minY);
    // Reserve breathing room for top HUD (108px) and bottom dock (68px)
    var availW = Math.max(320, state.width - (state.selectedSiteId ? 364 : 36));
    var availH = Math.max(260, state.height - 178);
    var z = clamp(Math.min((availW * pad) / bw, (availH * pad) / bh), minZoomAllowed(), 1.55);
    var cx = (bounds.minX + bounds.maxX) * 0.5 + (state.selectedSiteId ? (160 / z) : 0);
    // Shift camera slightly upward so island rests centered in open space below top HUD
    var cy = (bounds.minY + bounds.maxY) * 0.5 - (18 / z);
    state.cam.tx = cx;
    state.cam.ty = cy;
    state.cam.tz = z;
    if (immediate) {
      state.cam.x = cx;
      state.cam.y = cy;
      state.cam.zoom = z;
    }
  }

  function flyToWorld(wx, wy, targetZoom) {
    var z = clamp(targetZoom || Math.max(state.cam.tz, 1.08), minZoomAllowed(), 1.85);
    var drawerOffset = state.selectedSiteId ? (165 / z) : 0;
    state.cam.tx = wx + drawerOffset;
    // Place selected building comfortably below top HUD bar (around 54% screen height)
    state.cam.ty = wy - (52 / z);
    state.cam.tz = z;
  }

  // ── Filter / Spotlight / Search Helpers ─────────────────────────────────
  function siteIsAlerting(siteId) {
    var st = state.streetMap.get(siteId);
    if (!st) return false;
    return (st.friction_count || 0) > 0 || ((st.pageviews || 0) >= 10 && st.human_share != null && st.human_share < 65);
  }

  function siteIsActive(siteId) {
    var st = state.streetMap.get(siteId);
    return !!(st && ((st.visitors || 0) > 0 || (st.pageviews || 0) > 0));
  }

  function isLotHighlighted(siteId) {
    var hasSearch = state.searchQuery.length > 0;
    if (hasSearch && !state.searchMatches.has(siteId)) return false;
    if (state.spotlight === 'active') return siteIsActive(siteId);
    if (state.spotlight === 'alert') return siteIsAlerting(siteId);
    return true;
  }

  function isSpotlightOrSearchOn() {
    return state.spotlight !== 'all' || state.searchQuery.length > 0;
  }

  function recomputeSearchMatches() {
    var q = state.searchQuery.trim().toLowerCase();
    state.searchMatches = new Set();
    if (!q) return;
    state.sites.forEach(function (s) {
      var doms = '';
      try {
        var arr = Array.isArray(s.allowed_domains) ? s.allowed_domains : JSON.parse(s.allowed_domains || '[]');
        doms = arr.join(' ').toLowerCase();
      } catch (e) { /* ignore */ }
      if ((s.name || '').toLowerCase().indexOf(q) >= 0 || (s.site_id || '').toLowerCase().indexOf(q) >= 0 || doms.indexOf(q) >= 0) {
        state.searchMatches.add(s.site_id);
      }
    });
  }

  // ── Isometric Polygon Helpers for Static Ground Canvas ──────────────────
  function drawIsoRectPath(ctx, uMin, uMax, vMin, vMax, ox, oy, sc) {
    var iso = core().isoToWorld;
    var p0 = iso(uMin, vMin);
    var p1 = iso(uMax, vMin);
    var p2 = iso(uMax, vMax);
    var p3 = iso(uMin, vMax);
    ctx.beginPath();
    ctx.moveTo((p0.x - ox) * sc, (p0.y - oy) * sc);
    ctx.lineTo((p1.x - ox) * sc, (p1.y - oy) * sc);
    ctx.lineTo((p2.x - ox) * sc, (p2.y - oy) * sc);
    ctx.lineTo((p3.x - ox) * sc, (p3.y - oy) * sc);
    ctx.closePath();
  }

  function drawFloatingIslandBlock(ctx, rect, dark, ox, oy, sc, skirtPx) {
    var iso = core().isoToWorld;
    var pN = iso(rect.uMin, rect.vMin);
    var pE = iso(rect.uMax, rect.vMin);
    var pS = iso(rect.uMax, rect.vMax);
    var pW = iso(rect.uMin, rect.vMax);

    var tx = function (p) { return (p.x - ox) * sc; };
    var ty = function (p) { return (p.y - oy) * sc; };
    var sk = skirtPx * sc;

    // 1. Soft feathered floating drop shadow below island
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(tx(pN), ty(pN) + sk + 12 * sc);
    ctx.lineTo(tx(pE), ty(pE) + sk + 12 * sc);
    ctx.lineTo(tx(pS), ty(pS) + sk + 18 * sc);
    ctx.lineTo(tx(pW), ty(pW) + sk + 12 * sc);
    ctx.closePath();
    ctx.fillStyle = dark ? 'rgba(0, 0, 0, 0.42)' : 'rgba(35, 62, 48, 0.14)';
    ctx.filter = 'blur(' + Math.max(4, Math.round(10 * sc)) + 'px)';
    ctx.fill();
    ctx.restore();

    // 2. Left beveled earthen cliff wall (W -> S)
    ctx.beginPath();
    ctx.moveTo(tx(pW), ty(pW));
    ctx.lineTo(tx(pS), ty(pS));
    ctx.lineTo(tx(pS), ty(pS) + sk);
    ctx.lineTo(tx(pW), ty(pW) + sk);
    ctx.closePath();
    ctx.fillStyle = dark ? '#243144' : '#c9a67d';
    ctx.fill();

    // Grass bevel lip on left wall
    ctx.beginPath();
    ctx.moveTo(tx(pW), ty(pW));
    ctx.lineTo(tx(pS), ty(pS));
    ctx.lineTo(tx(pS), ty(pS) + 4.5 * sc);
    ctx.lineTo(tx(pW), ty(pW) + 4.5 * sc);
    ctx.closePath();
    ctx.fillStyle = dark ? '#1d443c' : '#7cb46c';
    ctx.fill();

    // 3. Right shaded earthen cliff wall (E -> S)
    ctx.beginPath();
    ctx.moveTo(tx(pE), ty(pE));
    ctx.lineTo(tx(pS), ty(pS));
    ctx.lineTo(tx(pS), ty(pS) + sk);
    ctx.lineTo(tx(pE), ty(pE) + sk);
    ctx.closePath();
    ctx.fillStyle = dark ? '#192333' : '#a8845c';
    ctx.fill();

    // Grass bevel lip on right wall
    ctx.beginPath();
    ctx.moveTo(tx(pE), ty(pE));
    ctx.lineTo(tx(pS), ty(pS));
    ctx.lineTo(tx(pS), ty(pS) + 4.5 * sc);
    ctx.lineTo(tx(pE), ty(pE) + 4.5 * sc);
    ctx.closePath();
    ctx.fillStyle = dark ? '#163530' : '#659c57';
    ctx.fill();

    // 4. Top lush emerald meadow surface
    drawIsoRectPath(ctx, rect.uMin, rect.uMax, rect.vMin, rect.vMax, ox, oy, sc);
    var grad = ctx.createLinearGradient(tx(pN), ty(pN), tx(pS), ty(pS));
    if (dark) {
      grad.addColorStop(0, '#264a46');
      grad.addColorStop(0.55, '#203f3e');
      grad.addColorStop(1, '#1a3536');
    } else {
      grad.addColorStop(0, '#b3df9c');
      grad.addColorStop(0.55, '#a2d28d');
      grad.addColorStop(1, '#93c57e');
    }
    ctx.fillStyle = grad;
    ctx.fill();

    // Subtle manicured diagonal lawn mowing bands clipped to turf
    ctx.save();
    ctx.clip();
    ctx.fillStyle = dark ? 'rgba(255,255,255,0.025)' : 'rgba(255,255,255,0.11)';
    var step = 2.6;
    for (var u = Math.floor(rect.uMin); u <= rect.uMax; u += step * 2) {
      drawIsoRectPath(ctx, u, u + step, rect.vMin, rect.vMax, ox, oy, sc);
      ctx.fill();
    }
    ctx.restore();

    // Crisp rim highlight
    drawIsoRectPath(ctx, rect.uMin, rect.uMax, rect.vMin, rect.vMax, ox, oy, sc);
    ctx.strokeStyle = dark ? 'rgba(148, 197, 184, 0.22)' : 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = Math.max(1, 1.4 * sc);
    ctx.stroke();
  }

  function drawRoadStrip(ctx, u1, v1, u2, v2, widthTiles, dark, ox, oy, sc, isBridge) {
    var du = u2 - u1;
    var dv = v2 - v1;
    var len = Math.hypot(du, dv);
    if (len < 0.01) return;
    var hw = widthTiles * 0.5;
    // Perpendicular unit vector in (u, v) space
    var pu = -dv / len;
    var pv = du / len;
    var iso = core().isoToWorld;
    var pts = [
      iso(u1 + pu * hw, v1 + pv * hw),
      iso(u2 + pu * hw, v2 + pv * hw),
      iso(u2 - pu * hw, v2 - pv * hw),
      iso(u1 - pu * hw, v1 - pv * hw),
    ];

    // Curb / sidewalk outer border
    var cw = hw + (isBridge ? 0.26 : 0.18);
    var curb = [
      iso(u1 + pu * cw, v1 + pv * cw),
      iso(u2 + pu * cw, v2 + pv * cw),
      iso(u2 - pu * cw, v2 - pv * cw),
      iso(u1 - pu * cw, v1 - pv * cw),
    ];

    if (isBridge) {
      // Subtle arch shadow on turquoise canal water underneath
      ctx.beginPath();
      curb.forEach(function (p, i) {
        var x = (p.x - ox) * sc;
        var y = (p.y - oy + 10) * sc;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.fillStyle = dark ? 'rgba(4, 16, 28, 0.55)' : 'rgba(18, 86, 102, 0.3)';
      ctx.fill();
    }

    // Sidewalk / parapet base
    ctx.beginPath();
    curb.forEach(function (p, i) {
      var x = (p.x - ox) * sc;
      var y = (p.y - oy) * sc;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fillStyle = isBridge
      ? (dark ? '#495a74' : '#f3eadb')
      : (dark ? '#38465d' : '#f0e7d5');
    ctx.fill();

    // Cobblestone road deck
    ctx.beginPath();
    pts.forEach(function (p, i) {
      var x = (p.x - ox) * sc;
      var y = (p.y - oy) * sc;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fillStyle = dark ? '#2a354a' : '#e4d5ba';
    ctx.fill();

    // Subtle cobblestone tile joint ticks along the avenue
    var steps = Math.max(2, Math.floor(len / 0.85));
    ctx.strokeStyle = dark ? 'rgba(15, 23, 42, 0.35)' : 'rgba(180, 156, 122, 0.4)';
    ctx.lineWidth = Math.max(0.7, 0.9 * sc);
    for (var s = 1; s < steps; s++) {
      var frac = s / steps;
      var mu = u1 + du * frac;
      var mv = v1 + dv * frac;
      var q1 = iso(mu + pu * (hw * 0.82), mv + pv * (hw * 0.82));
      var q2 = iso(mu - pu * (hw * 0.82), mv - pv * (hw * 0.82));
      ctx.beginPath();
      ctx.moveTo((q1.x - ox) * sc, (q1.y - oy) * sc);
      ctx.lineTo((q2.x - ox) * sc, (q2.y - oy) * sc);
      ctx.stroke();
    }

    if (isBridge) {
      // Bridge stone parapet rails on both edges
      ctx.strokeStyle = dark ? '#7c8ea8' : '#d6c4a6';
      ctx.lineWidth = Math.max(1.5, 2.4 * sc);
      ctx.beginPath();
      ctx.moveTo((curb[0].x - ox) * sc, (curb[0].y - oy - 2) * sc);
      ctx.lineTo((curb[1].x - ox) * sc, (curb[1].y - oy - 2) * sc);
      ctx.moveTo((curb[3].x - ox) * sc, (curb[3].y - oy - 2) * sc);
      ctx.lineTo((curb[2].x - ox) * sc, (curb[2].y - oy - 2) * sc);
      ctx.stroke();
    }
  }

  function rebuildStaticGround() {
    var layout = state.layout;
    if (!layout) return;
    var dark = isDarkTheme();
    var wb = layout.worldBounds;
    var key = [
      dark ? 'D' : 'L',
      layout.siteCount,
      layout.hasCanal ? 1 : 0,
      layout.outerBlocks.length,
      Math.round(wb.width),
      Math.round(wb.height),
    ].join('|');

    if (state.groundCanvas && state.groundKey === key && !state.needsStaticRedraw) return;

    var maxDim = 3400;
    var sc = Math.min(2, Math.max(0.85, maxDim / Math.max(wb.width, wb.height)));
    var cw = Math.max(256, Math.ceil(wb.width * sc));
    var ch = Math.max(256, Math.ceil(wb.height * sc));

    var c = state.groundCanvas || document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    var g = c.getContext('2d');
    g.clearRect(0, 0, cw, ch);

    var ox = wb.minX;
    var oy = wb.minY;
    var iso = core().isoToWorld;

    // 1. If Ring >= 2, render Outer Back Blocks -> Turquoise Canal Moat -> Inner Island -> Outer Front Blocks
    var backOuter = [];
    var frontOuter = [];
    if (layout.hasCanal && layout.canalOuter) {
      layout.outerBlocks.slice().sort(function (a, b) {
        return (a.bu + a.bv) - (b.bu + b.bv);
      }).forEach(function (ob) {
        if (ob.bu + ob.bv < 0) backOuter.push(ob);
        else frontOuter.push(ob);
      });

      backOuter.forEach(function (ob) {
        drawFloatingIslandBlock(g, ob.rect, dark, ox, oy, sc, 15);
      });

      // Turquoise Canal Moat Basin (surrounding Inner Island!)
      var co = layout.canalOuter;
      // Stone outer canal quay / embankment
      drawIsoRectPath(g, co.uMin - 1.65, co.uMax + 1.65, co.vMin - 1.65, co.vMax + 1.65, ox, oy, sc);
      g.fillStyle = dark ? '#2a374b' : '#e6dcc9';
      g.fill();
      g.strokeStyle = dark ? 'rgba(148, 163, 184, 0.24)' : 'rgba(196, 178, 148, 0.72)';
      g.lineWidth = Math.max(1.2, 1.8 * sc);
      g.stroke();

      // Inner stone canal rim
      drawIsoRectPath(g, co.uMin - 0.32, co.uMax + 0.32, co.vMin - 0.32, co.vMax + 0.32, ox, oy, sc);
      g.fillStyle = dark ? '#364761' : '#dfd2ba';
      g.fill();

      // Turquoise Water surface
      drawIsoRectPath(g, co.uMin, co.uMax, co.vMin, co.vMax, ox, oy, sc);
      var wN = iso(co.uMin, co.vMin);
      var wS = iso(co.uMax, co.vMax);
      var wg = g.createLinearGradient((wN.x - ox) * sc, (wN.y - oy) * sc, (wS.x - ox) * sc, (wS.y - oy) * sc);
      if (dark) {
        wg.addColorStop(0, '#175469');
        wg.addColorStop(0.5, '#134559');
        wg.addColorStop(1, '#0e3748');
      } else {
        wg.addColorStop(0, '#6cd2da');
        wg.addColorStop(0.5, '#4dbcc9');
        wg.addColorStop(1, '#3ca5b8');
      }
      g.fillStyle = wg;
      g.fill();
      g.strokeStyle = dark ? 'rgba(103, 232, 249, 0.28)' : 'rgba(255, 255, 255, 0.65)';
      g.lineWidth = Math.max(1, 1.5 * sc);
      g.stroke();
    }

    // 2. Main Floating Inner Island
    drawFloatingIslandBlock(g, layout.innerIsland, dark, ox, oy, sc, 20);

    // 2b. Front Outer Expansion Blocks (painter's order in front of canal)
    frontOuter.forEach(function (ob) {
      drawFloatingIslandBlock(g, ob.rect, dark, ox, oy, sc, 15);
    });

    // 3. Cobblestone Avenues, Ring Boulevards & Driveways
    layout.roadSegments.forEach(function (seg) {
      if (seg.kind === 'bridge') return; // draw bridges on top of canal cleanly
      drawRoadStrip(g, seg.u1, seg.v1, seg.u2, seg.v2, seg.width, dark, ox, oy, sc, false);
    });

    // 4. Bridges spanning the turquoise canal moat
    layout.bridges.forEach(function (br) {
      drawRoadStrip(g, br.u1, br.v1, br.u2, br.v2, 1.55, dark, ox, oy, sc, true);
    });

    // 5. Central Octagonal Stone Roundabout Plaza at (0, 0)
    var cW = iso(0, 0);
    var cx = (cW.x - ox) * sc;
    var cy = (cW.y - oy) * sc;
    g.save();
    g.translate(cx, cy);
    g.scale(1, 0.5);
    g.beginPath();
    g.arc(0, 0, 108 * sc, 0, Math.PI * 2);
    g.fillStyle = dark ? '#38465e' : '#f1e6d2';
    g.fill();
    g.lineWidth = Math.max(1.2, 2 * sc);
    g.strokeStyle = dark ? 'rgba(148,163,184,0.28)' : 'rgba(198,175,140,0.6)';
    g.stroke();

    g.beginPath();
    g.arc(0, 0, 84 * sc, 0, Math.PI * 2);
    g.fillStyle = dark ? '#2d394f' : '#e5d5b7';
    g.fill();
    g.restore();

    // 6. Painted White Zebra Crosswalks at central intersections
    layout.crosswalks.forEach(function (cwMark) {
      var stripes = 4;
      for (var i = 0; i < stripes; i++) {
        var off = -0.48 + (i / (stripes - 1)) * 0.96;
        var uA = cwMark.axis === 'u' ? cwMark.u - 0.24 : cwMark.u + off;
        var uB = cwMark.axis === 'u' ? cwMark.u + 0.24 : cwMark.u + off;
        var vA = cwMark.axis === 'u' ? cwMark.v + off : cwMark.v - 0.24;
        var vB = cwMark.axis === 'u' ? cwMark.v + off : cwMark.v + 0.24;
        var p1 = iso(uA, vA);
        var p2 = iso(uB, vB);
        g.beginPath();
        g.moveTo((p1.x - ox) * sc, (p1.y - oy) * sc);
        g.lineTo((p2.x - ox) * sc, (p2.y - oy) * sc);
        g.strokeStyle = dark ? 'rgba(226, 232, 240, 0.45)' : 'rgba(255, 255, 255, 0.85)';
        g.lineWidth = Math.max(1.4, 2.5 * sc);
        g.lineCap = 'round';
        g.stroke();
      }
    });

    // 7. Lot Grounding Courtyard Pads (subtle stone plinth + Golden Plaza Trim for #1 Flagship!)
    layout.lots.forEach(function (lot) {
      var r = lot.isFlagshipCore ? 1.48 : 1.05;
      drawIsoRectPath(g, lot.u - r, lot.u + r, lot.v - r, lot.v + r, ox, oy, sc);
      if (lot.isFlagshipCore) {
        g.fillStyle = dark ? 'rgba(217, 179, 86, 0.18)' : 'rgba(245, 224, 168, 0.65)';
        g.fill();
        g.strokeStyle = dark ? 'rgba(251, 191, 36, 0.55)' : 'rgba(217, 159, 44, 0.72)';
        g.lineWidth = Math.max(1.5, 2.2 * sc);
        g.stroke();
      } else {
        g.fillStyle = dark ? 'rgba(15, 23, 42, 0.24)' : 'rgba(247, 242, 230, 0.48)';
        g.fill();
      }
    });

    // 8. Pastel Clay Flower Tufts in Parks & Corners
    var flowerCols = ['#f472b6', '#fbbf24', '#a78bfa', '#ffffff', '#fb7185'];
    layout.props.forEach(function (pr) {
      if (pr.kind !== 'flower') return;
      var fx = (pr.x - ox) * sc;
      var fy = (pr.y - oy) * sc;
      for (var k = 0; k < 5; k++) {
        var ang = (k / 5) * Math.PI * 2 + pr.seed;
        var dx = Math.cos(ang) * 7 * sc;
        var dy = Math.sin(ang) * 3.5 * sc;
        g.beginPath();
        g.arc(fx + dx, fy + dy, 2.2 * sc, 0, Math.PI * 2);
        g.fillStyle = flowerCols[(pr.seed + k) % flowerCols.length];
        g.fill();
      }
    });

    state.groundCanvas = c;
    state.groundKey = key;
    state.groundOriginX = ox;
    state.groundOriginY = oy;
    state.groundScale = sc;
    state.needsStaticRedraw = false;
  }

  // ── Dynamic Motion Spawners (Clay Pedestrians, Golden Trails, Coins, Bots) ─
  function pickPedestrianColor(siteId) {
    var st = state.streetMap.get(siteId);
    var mix = st && st.source_mix;
    if (mix) {
      var total = (mix.search || 0) + (mix.ai || 0) + (mix.direct || 0) + (mix.other || 0);
      if (total > 0) {
        var r = Math.random() * total;
        if (r < (mix.search || 0)) return '#3b82f6'; // Search blue
        r -= (mix.search || 0);
        if (r < (mix.ai || 0)) return '#8b5cf6'; // AI violet
        r -= (mix.ai || 0);
        if (r < (mix.direct || 0)) return '#10b981'; // Direct emerald
        return '#f59e0b'; // Returning / referral gold
      }
    }
    var src = st && st.top_source ? String(st.top_source).toLowerCase() : '';
    if (/google|bing|duck|baidu/.test(src)) return '#3b82f6';
    if (/chatgpt|openai|perplexity|claude|gemini/.test(src)) return '#8b5cf6';
    if (src === '(direct)' || !src) return '#10b981';
    return '#f59e0b';
  }

  function pickWeightedLot(hourInt) {
    var lots = state.layout && state.layout.lots;
    if (!lots || !lots.length) return null;
    var weights = [];
    var sum = 0;
    for (var i = 0; i < lots.length; i++) {
      var st = state.streetMap.get(lots[i].siteId);
      var uv = 0;
      if (hourInt >= 0 && st && st.hourly_visitors && st.hourly_visitors[hourInt]) {
        uv = st.hourly_visitors[hourInt].visitors || 0;
      } else if (st) {
        uv = st.visitors || 0;
      }
      var w = 0.35 + Math.log1p(uv) * 2.2;
      weights.push(w);
      sum += w;
    }
    var r = Math.random() * sum;
    for (var j = 0; j < lots.length; j++) {
      r -= weights[j];
      if (r <= 0) return lots[j];
    }
    return lots[0];
  }

  function spawnWalker(hourInt) {
    var layout = state.layout;
    if (!layout || state.walkers.length >= MAX_WALKERS) return;
    var target = pickWeightedLot(hourInt);
    if (!target) return;
    var findPath = core().findRoadPath;
    if (!findPath) return;

    // 78% disembark from Tram Station; 22% walk from center or outer bridges
    var startId = layout.tramNodeId;
    if (layout.hasCanal && Math.random() < 0.25) {
      var bridgeStarts = ['bridge-nw_out', 'bridge-ne_out', 'bridge-se_out', 'bridge-sw_out'];
      startId = bridgeStarts[Math.floor(Math.random() * bridgeStarts.length)];
    }
    var path = findPath(layout, startId, target.roadNodeId);
    if (path.length < 2) return;
    // Append final few steps up the front garden walkway to the shop door
    var fullPath = path.concat([{ u: (target.u + target.doorAnchor.u) * 0.5, v: (target.v + target.doorAnchor.v) * 0.5, x: (target.x + target.doorAnchor.x) * 0.5, y: (target.y + target.doorAnchor.y) * 0.5 }]);
    if (startId === layout.tramNodeId) state.tramGlow = 1;

    state.walkers.push({
      path: fullPath,
      segIdx: 0,
      segT: 0,
      speed: 44 + Math.random() * 24, // world px / sec
      color: pickPedestrianColor(target.siteId),
      phase: Math.random() * Math.PI * 2,
      siteId: target.siteId,
      x: fullPath[0].x,
      y: fullPath[0].y,
      u: fullPath[0].u,
      v: fullPath[0].v,
    });
  }

  function spawnGoldenTrail(hourInt) {
    var layout = state.layout;
    if (!layout || state.trails.length >= 16) return;
    var target = pickWeightedLot(hourInt);
    if (!target) return;
    var findPath = core().findRoadPath;
    if (!findPath) return;
    var path = findPath(layout, layout.tramNodeId, target.roadNodeId);
    if (path.length < 2) return;
    state.trails.push({
      path: path,
      segIdx: 0,
      segT: 0,
      speed: 145 + Math.random() * 65,
      history: [],
    });
  }

  function spawnCoinParticle(lot) {
    if (state.coins.length >= 24) return;
    state.coins.push({
      x: lot.x + (Math.random() - 0.5) * 34,
      y: lot.y - 68 * lot.scale,
      vy: -24 - Math.random() * 14,
      age: 0,
      life: 1.35 + Math.random() * 0.45,
      size: 4 + Math.random() * 2,
    });
  }

  function spawnBotBounce(lot) {
    if (state.botDots.length >= 12) return;
    var sx = lot.x + 42 * lot.scale;
    var sy = lot.y + 18 * lot.scale;
    var ang = -0.3 + Math.random() * 1.4;
    state.botDots.push({
      x: sx + Math.cos(ang) * 28,
      y: sy + Math.sin(ang) * 16,
      sx: sx,
      sy: sy,
      vx: Math.cos(ang) * 36,
      vy: Math.sin(ang) * 18 - 10,
      age: 0,
      life: 1.1,
      bounced: false,
    });
  }

  function stepMotion(dt, nowSec) {
    var layout = state.layout;
    if (!layout || !layout.lots.length) return;

    var hourInt = (state.playing24h || state.manualHour != null)
      ? Math.floor(((getActiveHour() % 24) + 24) % 24)
      : -1;

    // Traffic intensity factor from real hourly24h or totals
    var trafficFactor = 1;
    if (hourInt >= 0 && state.streetData && state.streetData.hourly24h) {
      var hRow = state.streetData.hourly24h[hourInt];
      var maxH = 1;
      state.streetData.hourly24h.forEach(function (b) { if (b.visitors > maxH) maxH = b.visitors; });
      trafficFactor = hRow ? (0.3 + (hRow.visitors / maxH) * 2.1) : 0.4;
    } else if (state.streetData && state.streetData.totals) {
      trafficFactor = clamp(0.65 + Math.log1p(state.streetData.totals.visitors || 0) * 0.16, 0.65, 2.0);
    }

    // Spawn pedestrians smoothly
    state.spawnCarry += dt * (2.6 * trafficFactor);
    while (state.spawnCarry >= 1) {
      state.spawnCarry -= 1;
      spawnWalker(hourInt);
    }

    // Spawn golden road light trails
    state.trailCarry += dt * (1.25 * trafficFactor);
    while (state.trailCarry >= 1) {
      state.trailCarry -= 1;
      spawnGoldenTrail(hourInt);
    }

    // Spawn conversion coin glints above converting shops & occasional bot bounces
    state.coinCarry += dt * 1.8;
    if (state.coinCarry >= 1) {
      state.coinCarry -= 1;
      for (var i = 0; i < layout.lots.length; i++) {
        var lot = layout.lots[i];
        var st = state.streetMap.get(lot.siteId);
        if (st && ((st.goals_count || 0) > 0 || (st.revenue_total || 0) > 0) && Math.random() < 0.32) {
          spawnCoinParticle(lot);
        }
        if (st && (st.blocked_bots || 0) > 0 && Math.random() < 0.08) {
          spawnBotBounce(lot);
        }
      }
    }

    if (state.tramGlow > 0) state.tramGlow = Math.max(0, state.tramGlow - dt * 1.4);

    // Advance clay pedestrians
    for (var w = state.walkers.length - 1; w >= 0; w--) {
      var wk = state.walkers[w];
      var p0 = wk.path[wk.segIdx];
      var p1 = wk.path[wk.segIdx + 1];
      if (!p0 || !p1) { state.walkers.splice(w, 1); continue; }
      var segLen = Math.max(1, Math.hypot(p1.x - p0.x, p1.y - p0.y));
      wk.segT += (wk.speed * dt) / segLen;
      while (wk.segT >= 1 && wk.segIdx < wk.path.length - 2) {
        wk.segT -= 1;
        wk.segIdx++;
        p0 = wk.path[wk.segIdx];
        p1 = wk.path[wk.segIdx + 1];
      }
      if (wk.segT >= 1) {
        state.walkers.splice(w, 1);
        continue;
      }
      wk.x = lerp(p0.x, p1.x, wk.segT);
      wk.y = lerp(p0.y, p1.y, wk.segT);
      wk.u = lerp(p0.u, p1.u, wk.segT);
      wk.v = lerp(p0.v, p1.v, wk.segT);
    }

    // Advance golden road trails
    for (var tr = state.trails.length - 1; tr >= 0; tr--) {
      var tl = state.trails[tr];
      var a = tl.path[tl.segIdx];
      var b = tl.path[tl.segIdx + 1];
      if (!a || !b) { state.trails.splice(tr, 1); continue; }
      var sl = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      tl.segT += (tl.speed * dt) / sl;
      while (tl.segT >= 1 && tl.segIdx < tl.path.length - 2) {
        tl.segT -= 1;
        tl.segIdx++;
        a = tl.path[tl.segIdx];
        b = tl.path[tl.segIdx + 1];
      }
      if (tl.segT >= 1) {
        state.trails.splice(tr, 1);
        continue;
      }
      var tx = lerp(a.x, b.x, tl.segT);
      var ty = lerp(a.y, b.y, tl.segT);
      tl.history.push({ x: tx, y: ty });
      if (tl.history.length > 10) tl.history.shift();
    }

    // Advance conversion coin particles
    for (var ci = state.coins.length - 1; ci >= 0; ci--) {
      var cp = state.coins[ci];
      cp.age += dt;
      cp.y += cp.vy * dt;
      cp.vy *= 0.985;
      if (cp.age >= cp.life) state.coins.splice(ci, 1);
    }

    // Advance bouncing red-eyed bot dots
    for (var bi = state.botDots.length - 1; bi >= 0; bi--) {
      var bd = state.botDots[bi];
      bd.age += dt;
      if (!bd.bounced) {
        // Move toward shield, bounce off at age 0.35s
        bd.x = lerp(bd.x, bd.sx + 10, dt * 4.5);
        bd.y = lerp(bd.y, bd.sy + 4, dt * 4.5);
        if (bd.age >= 0.35) bd.bounced = true;
      } else {
        bd.x += bd.vx * dt;
        bd.y += bd.vy * dt;
        bd.vy += 40 * dt;
      }
      if (bd.age >= bd.life) state.botDots.splice(bi, 1);
    }

    void nowSec;
  }

  // ── Active Hour & Lighting Helper ───────────────────────────────────────
  function getActiveHour() {
    if (state.playing24h) return state.playbackHour;
    if (state.manualHour != null) return state.manualHour;
    return isDarkTheme() ? 22.5 : 13.5;
  }

  // ── Draw Sky & Atmosphere ───────────────────────────────────────────────
  function drawSky(ctx, w, h, hour, nowSec) {
    var ph = phaseForHour(hour);
    var dark = isDarkTheme();
    var night = Math.max(ph.night, state.playing24h || state.manualHour != null ? 0 : (dark ? 1 : 0));
    var dusk = ph.dusk;

    // 3-stop sky interpolation: Day -> Sunset -> Starry Night
    var dayTop = [248, 246, 238], dayMid = [237, 243, 238], dayBot = [226, 235, 229];
    var duskTop = [245, 212, 185], duskMid = [238, 194, 174], duskBot = [184, 174, 206];
    var nightTop = [14, 21, 38], nightMid = [20, 31, 53], nightBot = [12, 19, 34];

    var mixColor = function (d, s, n) {
      var base = [
        lerp(d[0], s[0], dusk),
        lerp(d[1], s[1], dusk),
        lerp(d[2], s[2], dusk),
      ];
      return lerpRgb(base, n, night);
    };

    var grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, mixColor(dayTop, duskTop, nightTop));
    grad.addColorStop(0.55, mixColor(dayMid, duskMid, nightMid));
    grad.addColorStop(1, mixColor(dayBot, duskBot, nightBot));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Subtle sunlit clouds in daytime/dawn
    if (night < 0.72) {
      var cloudAlpha = (1 - night) * 0.38;
      ctx.fillStyle = 'rgba(255, 255, 255, ' + cloudAlpha.toFixed(3) + ')';
      for (var c = 0; c < 4; c++) {
        var cx = ((c * 340 + nowSec * (4 + c * 1.4)) % (w + 260)) - 130;
        var cy = 58 + c * 42;
        ctx.beginPath();
        ctx.ellipse(cx, cy, 78 + c * 12, 19, 0, 0, Math.PI * 2);
        ctx.ellipse(cx - 34, cy + 5, 44, 14, 0, 0, Math.PI * 2);
        ctx.ellipse(cx + 38, cy + 4, 48, 13, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Twinkling stars around the floating island at night/dusk
    if (night > 0.22) {
      var starOpacity = clamp((night - 0.22) / 0.78, 0, 1);
      for (var s = 0; s < state.stars.length; s++) {
        var st = state.stars[s];
        var tw = 0.45 + 0.55 * Math.sin(nowSec * st.speed + st.phase);
        ctx.fillStyle = 'rgba(235, 242, 255, ' + (starOpacity * tw * 0.78).toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(st.nx * w, st.ny * h, st.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    return { night: night, dusk: dusk };
  }

  // ── Draw Clay Trees & Vintage Streetlamps (World Space) ─────────────────
  function drawDecorativeProp(ctx, pr, nowSec, dark, nightFactor) {
    if (pr.kind === 'lamp') {
      var x = pr.x, y = pr.y;
      var glowAlpha = clamp(0.16 + nightFactor * 0.62 + (dark ? 0.22 : 0), 0.16, 0.85);
      // Warm amber pool on cobblestone sidewalk
      var pool = ctx.createRadialGradient(x, y, 2, x, y, 26);
      pool.addColorStop(0, 'rgba(253, 224, 71, ' + (glowAlpha * 0.42).toFixed(3) + ')');
      pool.addColorStop(1, 'rgba(253, 224, 71, 0)');
      ctx.fillStyle = pool;
      ctx.beginPath();
      ctx.ellipse(x, y, 24, 12, 0, 0, Math.PI * 2);
      ctx.fill();

      // Iron post
      ctx.fillStyle = dark ? '#64748b' : '#57606f';
      ctx.fillRect(x - 1.4, y - 22, 2.8, 22);
      // Lantern head + warm halo
      var halo = ctx.createRadialGradient(x, y - 24, 1, x, y - 24, 16);
      halo.addColorStop(0, 'rgba(254, 240, 138, ' + glowAlpha.toFixed(3) + ')');
      halo.addColorStop(1, 'rgba(251, 191, 36, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(x, y - 24, 16, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#fef08a';
      ctx.beginPath();
      ctx.arc(x, y - 24, 3.2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }

    if (pr.kind === 'tree-round' || pr.kind === 'tree-pine') {
      var sway = prefersReducedMotion() ? 0 : Math.sin(nowSec * 1.6 + pr.seed * 1.7) * 1.8;
      var sc = pr.scale;
      var tx = pr.x, ty = pr.y;

      // Ground contact shadow
      ctx.fillStyle = dark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(42, 68, 44, 0.22)';
      ctx.beginPath();
      ctx.ellipse(tx + 2, ty + 2, 14 * sc, 7 * sc, 0, 0, Math.PI * 2);
      ctx.fill();

      // Matte clay trunk
      ctx.fillStyle = dark ? '#5c4b3d' : '#967255';
      ctx.beginPath();
      ctx.roundRect(tx - 2.6 * sc, ty - 14 * sc, 5.2 * sc, 15 * sc, 2 * sc);
      ctx.fill();

      if (pr.kind === 'tree-round') {
        var r = 13.5 * sc;
        var cy = ty - 18 * sc;
        ctx.fillStyle = dark ? '#2d6356' : '#73ae67';
        ctx.beginPath();
        ctx.arc(tx + sway, cy, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = dark ? '#3c7c6c' : '#94cc82';
        ctx.beginPath();
        ctx.arc(tx + sway - r * 0.25, cy - r * 0.24, r * 0.62, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Layered rounded clay pine
        var col1 = dark ? '#235147' : '#589456';
        var col2 = dark ? '#2f6a5c' : '#72b06b';
        var col3 = dark ? '#3c8070' : '#8ec781';
        var tiers = [
          { yOff: -12, rad: 13, h: 15, col: col1 },
          { yOff: -21, rad: 10, h: 13, col: col2 },
          { yOff: -29, rad: 7,  h: 11, col: col3 },
        ];
        tiers.forEach(function (tr, i) {
          var sOff = sway * (0.45 + i * 0.3);
          ctx.fillStyle = tr.col;
          ctx.beginPath();
          ctx.moveTo(tx + sOff, ty + (tr.yOff - tr.h) * sc);
          ctx.lineTo(tx + sOff + tr.rad * sc, ty + tr.yOff * sc);
          ctx.quadraticCurveTo(tx + sOff, ty + (tr.yOff + 3) * sc, tx + sOff - tr.rad * sc, ty + tr.yOff * sc);
          ctx.closePath();
          ctx.fill();
        });
      }
    }
  }

  // ── Draw Animated Fountain Shimmer ──────────────────────────────────────
  function drawFountainEffects(ctx, lm, nowSec) {
    var fx = lm.x;
    var fy = lm.y - 10;
    // Expanding turquoise pool ripples
    for (var i = 0; i < 2; i++) {
      var p = ((nowSec * 0.65 + i * 0.5) % 1);
      ctx.strokeStyle = 'rgba(186, 246, 255, ' + ((1 - p) * 0.55).toFixed(3) + ')';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.ellipse(fx, fy + 4, 14 + p * 20, 7 + p * 10, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    // Sparkling water droplets arcing from top tier
    for (var d = 0; d < 6; d++) {
      var dp = ((nowSec * 1.4 + d * 0.17) % 1);
      var side = (d % 2 === 0 ? 1 : -1) * (0.6 + (d % 3) * 0.25);
      var dx = fx + side * dp * 16;
      var dy = fy - 24 - Math.sin(dp * Math.PI) * 14 + dp * 22;
      ctx.fillStyle = 'rgba(224, 250, 255, ' + (Math.sin(dp * Math.PI) * 0.9).toFixed(3) + ')';
      ctx.beginPath();
      ctx.arc(dx, dy, 1.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // ── Draw Rounded 3D Clay Pedestrian ─────────────────────────────────────
  function drawWalker(ctx, wk, nowSec) {
    var bounce = Math.abs(Math.sin(nowSec * 9.5 + wk.phase)) * 2.2;
    var x = wk.x;
    var y = wk.y;
    // Tiny shadow
    ctx.fillStyle = 'rgba(15, 23, 42, 0.24)';
    ctx.beginPath();
    ctx.ellipse(x, y + 1, 3.6, 1.8, 0, 0, Math.PI * 2);
    ctx.fill();
    // Colored clay coat body
    ctx.fillStyle = wk.color;
    ctx.beginPath();
    ctx.roundRect(x - 2.8, y - 8.2 - bounce, 5.6, 7.2, 2.6);
    ctx.fill();
    // Warm clay head
    ctx.fillStyle = '#fde6cd';
    ctx.beginPath();
    ctx.arc(x, y - 10.6 - bounce, 2.7, 0, Math.PI * 2);
    ctx.fill();
  }

  // ── Main 60fps Canvas Render Pass ───────────────────────────────────────
  function renderCanvas(nowPerf) {
    var ctx = state.ctx;
    var layout = state.layout;
    if (!ctx || !layout) return;

    var dt = state.lastFramePerf ? Math.min(0.05, (nowPerf - state.lastFramePerf) / 1000) : 0.016;
    state.lastFramePerf = nowPerf;
    var nowSec = nowPerf / 1000;

    // Advance 24h Day/Night playback clock if playing
    if (state.playing24h) {
      var prevHourInt = Math.floor(state.playbackHour);
      state.playbackHour = (state.playbackHour + (dt * 24000) / DAY_CYCLE_MS) % 24;
      var curHourInt = Math.floor(state.playbackHour);
      if (curHourInt !== prevHourInt) {
        syncClockAndTickerUI();
      }
    }

    // Smooth camera exponential damping
    var damp = 1 - Math.exp(-dt * 11);
    state.cam.x = lerp(state.cam.x, state.cam.tx, damp);
    state.cam.y = lerp(state.cam.y, state.cam.ty, damp);
    state.cam.zoom = lerp(state.cam.zoom, state.cam.tz, damp);

    if (!prefersReducedMotion()) {
      stepMotion(dt, nowSec);
    }

    rebuildStaticGround();

    var dpr = state.dpr;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    var hour = getActiveHour();
    var dark = isDarkTheme();
    var atmo = drawSky(ctx, state.width, state.height, hour, nowSec);

    // Apply Camera Transform (World -> Screen)
    ctx.save();
    ctx.translate(state.width * 0.5, state.height * 0.5);
    ctx.scale(state.cam.zoom, state.cam.zoom);
    ctx.translate(-state.cam.x, -state.cam.y);

    // 1. Blit Static Offscreen Ground Layer (1 fast GPU drawImage)
    if (state.groundCanvas) {
      ctx.drawImage(
        state.groundCanvas,
        state.groundOriginX,
        state.groundOriginY,
        state.groundCanvas.width / state.groundScale,
        state.groundCanvas.height / state.groundScale,
      );
    }

    // 2. Animated Canal Water Shimmer (when Ring >= 2)
    if (layout.hasCanal && layout.canalOuter) {
      var iso = core().isoToWorld;
      ctx.strokeStyle = dark ? 'rgba(125, 211, 252, 0.22)' : 'rgba(255, 255, 255, 0.42)';
      ctx.lineWidth = 1.6;
      ctx.lineCap = 'round';
      for (var wv = 0; wv < 16; wv++) {
        var side = wv % 4;
        var drift = ((nowSec * 0.45 + wv * 0.27) % 1) * 20 - 10;
        var wu = side === 0 ? -12.0 : side === 1 ? 12.0 : drift;
        var wvCoord = side === 2 ? -12.0 : side === 3 ? 12.0 : drift;
        if (Math.abs(wu) < 1.8 || Math.abs(wvCoord) < 1.8) continue; // skip under bridges
        var p1 = iso(wu - 0.5, wvCoord);
        var p2 = iso(wu + 0.5, wvCoord);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
      }
    }

    // 3. Golden Road Light Trails along avenues
    for (var ti = 0; ti < state.trails.length; ti++) {
      var tl = state.trails[ti];
      if (tl.history.length < 2) continue;
      for (var hi = 1; hi < tl.history.length; hi++) {
        var frac = hi / tl.history.length;
        ctx.strokeStyle = 'rgba(251, 191, 36, ' + (frac * (0.48 + atmo.night * 0.35)).toFixed(3) + ')';
        ctx.lineWidth = 1.6 + frac * 2.8;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(tl.history[hi - 1].x, tl.history[hi - 1].y);
        ctx.lineTo(tl.history[hi].x, tl.history[hi].y);
        ctx.stroke();
      }
      var head = tl.history[tl.history.length - 1];
      ctx.fillStyle = '#fef3c7';
      ctx.beginPath();
      ctx.arc(head.x, head.y, 2.6, 0, Math.PI * 2);
      ctx.fill();
    }

    // 4. Collect & Y-Sort All 3D Entities Back-to-Front by Isometric Depth (u + v)
    var renderList = [];
    layout.landmarks.forEach(function (lm) {
      renderList.push({ kind: 'landmark', depth: lm.depth, u: lm.u, data: lm });
    });
    layout.lots.forEach(function (lot) {
      renderList.push({ kind: 'lot', depth: lot.depth, u: lot.u, data: lot });
    });
    layout.props.forEach(function (pr) {
      if (pr.kind === 'flower') return;
      renderList.push({ kind: 'prop', depth: pr.depth, u: pr.u, data: pr });
    });
    state.walkers.forEach(function (wk) {
      renderList.push({ kind: 'walker', depth: wk.u + wk.v + 0.1, u: wk.u, data: wk });
    });

    renderList.sort(function (a, b) {
      return (a.depth - b.depth) || (a.u - b.u);
    });

    var spotActive = isSpotlightOrSearchOn();
    var activeHourInt = (state.playing24h || state.manualHour != null) ? Math.floor(((hour % 24) + 24) % 24) : -1;

    for (var ri = 0; ri < renderList.length; ri++) {
      var item = renderList[ri];

      if (item.kind === 'prop') {
        drawDecorativeProp(ctx, item.data, nowSec, dark, atmo.night);
        continue;
      }

      if (item.kind === 'walker') {
        drawWalker(ctx, item.data, nowSec);
        continue;
      }

      if (item.kind === 'landmark') {
        var lm = item.data;
        var lImg = getSprite(lm.asset);
        var lW = lm.width;
        // Ground contact shadow
        ctx.fillStyle = dark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(42, 54, 46, 0.16)';
        ctx.beginPath();
        ctx.ellipse(lm.x, lm.y + 8, lW * 0.44, lW * 0.21, 0, 0, Math.PI * 2);
        ctx.fill();

        if (lImg) {
          var lH = lW * (lImg.naturalHeight / Math.max(1, lImg.naturalWidth));
          var anchorY = lm.id === 'fountain' ? (lm.y + lW * 0.30 - lH) : (lm.y + lW * 0.24 - lH);
          ctx.drawImage(lImg, lm.x - lW * 0.5, anchorY, lW, lH);
        }
        if (lm.id === 'fountain') {
          drawFountainEffects(ctx, lm, nowSec);
        }
        if (lm.id === 'station' && (state.tramGlow > 0.05 || atmo.night > 0.3)) {
          var gStr = Math.max(state.tramGlow * 0.75, atmo.night * 0.45);
          var tg = ctx.createRadialGradient(lm.x + 8, lm.y + 18, 2, lm.x + 8, lm.y + 18, 30);
          tg.addColorStop(0, 'rgba(254, 240, 138, ' + gStr.toFixed(3) + ')');
          tg.addColorStop(1, 'rgba(254, 240, 138, 0)');
          ctx.fillStyle = tg;
          ctx.beginPath();
          ctx.arc(lm.x + 8, lm.y + 18, 30, 0, Math.PI * 2);
          ctx.fill();
        }
        continue;
      }

      // ── 3D Building Lot ──
      var lot = item.data;
      var st = state.streetMap.get(lot.siteId);
      var meta = getStyleMeta(lot.style);
      var bImg = getSprite(meta.asset);
      var isSelected = state.selectedSiteId === lot.siteId;
      var isHovered = state.hoveredSiteId === lot.siteId;
      var isMatch = isLotHighlighted(lot.siteId);
      var dimmed = spotActive && !isMatch && !isSelected;

      var drawW = 126 * lot.scale * (isHovered ? 1.03 : 1);
      var drawH = drawW * (bImg ? (bImg.naturalHeight / Math.max(1, bImg.naturalWidth)) : meta.aspect);
      var hoverLift = isHovered ? -5 : (isSelected ? -2.5 : 0);

      // Hourly surge boost during 24h playback
      var hourUv = 0;
      if (activeHourInt >= 0 && st && st.hourly_visitors && st.hourly_visitors[activeHourInt]) {
        hourUv = st.hourly_visitors[activeHourInt].visitors || 0;
      }

      ctx.save();
      if (dimmed) ctx.globalAlpha = 0.28;

      // Ground selection ring or Spotlight beacon ring
      if (isSelected || (spotActive && isMatch)) {
        var pulse = 0.7 + 0.3 * Math.sin(nowSec * 4.2);
        var ringCol = isSelected
          ? 'rgba(37, 99, 235, 0.85)'
          : (state.spotlight === 'alert' ? 'rgba(220, 38, 38, ' + (0.65 * pulse).toFixed(3) + ')' : 'rgba(16, 185, 129, ' + (0.72 * pulse).toFixed(3) + ')');
        ctx.save();
        ctx.translate(lot.x, lot.y + 2);
        ctx.scale(1, 0.5);
        ctx.beginPath();
        ctx.arc(0, 0, drawW * 0.52 + (isSelected ? 4 : pulse * 5), 0, Math.PI * 2);
        ctx.strokeStyle = ringCol;
        ctx.lineWidth = isSelected ? 3.5 : 2.6;
        ctx.stroke();
        ctx.fillStyle = isSelected ? 'rgba(59, 130, 246, 0.14)' : 'rgba(59, 130, 246, 0.06)';
        ctx.fill();
        ctx.restore();
      }

      // Warm ambient window / facade glow under active shops (brighter in Sunset/Night/Dark or peak hour!)
      var warmGlow = clamp(
        (atmo.night * 0.55) + (atmo.dusk * 0.3) + (dark ? 0.22 : 0)
        + (st && st.visitors > 0 ? Math.min(0.28, Math.log1p(st.visitors) * 0.04) : 0)
        + (hourUv > 0 ? 0.35 : 0),
        0, 0.85,
      );
      if (warmGlow > 0.15) {
        var wg2 = ctx.createRadialGradient(lot.x, lot.y - 6, 4, lot.x, lot.y - 6, drawW * 0.56);
        wg2.addColorStop(0, 'rgba(251, 191, 36, ' + (warmGlow * 0.42).toFixed(3) + ')');
        wg2.addColorStop(1, 'rgba(251, 191, 36, 0)');
        ctx.fillStyle = wg2;
        ctx.beginPath();
        ctx.ellipse(lot.x, lot.y, drawW * 0.56, drawW * 0.28, 0, 0, Math.PI * 2);
        ctx.fill();
      }

      // Theme-adaptive contact shadow
      ctx.fillStyle = dark ? 'rgba(0, 0, 0, 0.46)' : 'rgba(40, 52, 42, 0.19)';
      ctx.beginPath();
      ctx.ellipse(lot.x, lot.y + 4, drawW * (isHovered ? 0.40 : 0.44), drawW * (isHovered ? 0.19 : 0.21), 0, 0, Math.PI * 2);
      ctx.fill();

      // 3D Transparent WebP Building Sprite (anchored squarely to lot diamond center!)
      var bx = lot.x - drawW * 0.5;
      var by = lot.y + drawW * 0.24 - drawH + hoverLift;
      if (bImg) {
        ctx.drawImage(bImg, bx, by, drawW, drawH);
      } else {
        // Subtle placeholder while image streams in (<50ms)
        ctx.fillStyle = dark ? '#334155' : '#e2e8f0';
        ctx.beginPath();
        ctx.roundRect(lot.x - 36, lot.y - 60, 72, 60, 12);
        ctx.fill();
      }

      // Animated Bot Shield prop beside shops with blocked_bots > 0
      if (st && (st.blocked_bots || 0) > 0) {
        var shImg = getSprite('prop-bot-shield.webp');
        var shX = lot.x + drawW * 0.34;
        var shY = lot.y + drawW * 0.12;
        var shSize = 36 * clamp(lot.scale, 0.92, 1.12);
        var shPulse = 0.55 + 0.45 * Math.sin(nowSec * 3.2 + lot.rank);
        // Pulsing cyan energy arc
        ctx.save();
        ctx.strokeStyle = 'rgba(34, 211, 238, ' + (0.45 + shPulse * 0.42).toFixed(3) + ')';
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        ctx.arc(shX, shY - shSize * 0.42, shSize * (0.48 + shPulse * 0.08), -Math.PI * 0.85, Math.PI * 0.15);
        ctx.stroke();
        ctx.restore();
        if (shImg) {
          ctx.drawImage(shImg, shX - shSize * 0.5, shY - shSize * 0.85, shSize, shSize);
        }
      }

      ctx.restore();
    }

    // 5. Conversion Rising Coin / Star Glints
    for (var ci = 0; ci < state.coins.length; ci++) {
      var cp = state.coins[ci];
      var cAlpha = Math.sin((cp.age / cp.life) * Math.PI);
      ctx.save();
      ctx.globalAlpha = clamp(cAlpha, 0, 1);
      ctx.fillStyle = '#fbbf24';
      ctx.strokeStyle = '#fef3c7';
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.arc(cp.x, cp.y, cp.size, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 6. Bouncing Red-Eyed Bot Dots deflected by Shields
    for (var bi = 0; bi < state.botDots.length; bi++) {
      var bd = state.botDots[bi];
      var bAlpha = 1 - bd.age / bd.life;
      ctx.save();
      ctx.globalAlpha = clamp(bAlpha, 0, 1);
      ctx.fillStyle = '#ef4444';
      ctx.beginPath();
      ctx.arc(bd.x, bd.y, 3.2, 0, Math.PI * 2);
      ctx.fill();
      if (bd.bounced && bd.age < 0.55) {
        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(bd.sx + 8, bd.sy, 10 + (bd.age - 0.35) * 35, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    ctx.restore(); // End world space

    // Subtle atmospheric dusk/night vignette glaze when playing 24h cycle in Light Mode
    if (atmo.dusk > 0.08 || (atmo.night > 0.15 && !dark)) {
      var glaze = ctx.createRadialGradient(
        state.width * 0.5, state.height * 0.5, Math.min(state.width, state.height) * 0.25,
        state.width * 0.5, state.height * 0.5, Math.max(state.width, state.height) * 0.72,
      );
      if (atmo.night > 0.5) {
        glaze.addColorStop(0, 'rgba(15, 23, 42, 0.05)');
        glaze.addColorStop(1, 'rgba(15, 23, 42, ' + (atmo.night * 0.32).toFixed(3) + ')');
      } else {
        glaze.addColorStop(0, 'rgba(245, 158, 11, 0.02)');
        glaze.addColorStop(1, 'rgba(217, 119, 6, ' + (atmo.dusk * 0.16).toFixed(3) + ')');
      }
      ctx.fillStyle = glaze;
      ctx.fillRect(0, 0, state.width, state.height);
    }

    ctx.restore(); // End DPR transform

    // Sync crisp HTML Floating Pills & District Nameplates + Mini-Map Radar
    syncOverlayPills();
    renderMiniMap();
  }

  // ── Smart Zoom/Density LOD + Real-Pixel Collision Nudging for HTML Pills ─
  function syncOverlayPills() {
    var layout = state.layout;
    if (!layout || !state.stageEl) return;
    var zoom = state.cam.zoom;
    var n = layout.lots.length;
    var smartLod = (zoom < 0.72) || (n > 24 && zoom < 0.92);
    var spotOn = isSpotlightOrSearchOn();

    // Pre-seed HUD safe-zone exclusion rectangles so pills NEVER bleed under HUD, Mini-Map, or Drawer!
    var placedBoxes = [
      { x: 0, y: 0, w: state.width, h: 108 }, // Top HUD + District Jump Bar
      { x: Math.max(0, (state.width - 880) * 0.5), y: state.height - 68, w: Math.min(state.width, 880), h: 68 }, // Bottom Dock
    ];
    if (state.selectedSiteId) {
      placedBoxes.push({ x: state.width - 362, y: 0, w: 362, h: state.height });
    }
    var cornerRightX = state.selectedSiteId ? (state.width - 566) : (state.width - 208);
    var cornerH = state.minimapVisible ? 202 : 112;
    placedBoxes.push({ x: cornerRightX, y: state.height - cornerH, w: 208, h: cornerH });

    var overlaps = function (bx, by, bw, bh) {
      for (var k = 0; k < placedBoxes.length; k++) {
        var o = placedBoxes[k];
        if (bx < o.x + o.w + 5 && bx + bw + 5 > o.x && by < o.y + o.h + 4 && by + bh + 4 > o.y) return true;
      }
      return false;
    };

    // 1. Place District Nameplates FIRST when in Smart LOD so building pills never cover them!
    var showPlates = smartLod && layout.districts.length > 1;
    layout.districts.forEach(function (d) {
      var pl = state.plateEls.get(d.id);
      if (!pl) return;
      if (!showPlates || d.id === 'core') {
        pl.style.display = 'none';
        return;
      }
      var sp = worldToScreen(d.centerX, d.centerY - 12);
      var pw = pl._realW || 96;
      var ph = pl._realH || 24;
      var px = sp.x - pw * 0.5;
      var py = sp.y - ph * 0.5;
      if (px < 16 || px + pw > state.width - 16 || overlaps(px, py, pw, ph)) {
        pl.style.display = 'none';
        return;
      }
      placedBoxes.push({ x: px, y: py, w: pw, h: ph });
      pl.style.display = 'inline-flex';
      pl.style.transform = 'translate3d(' + Math.round(px) + 'px,' + Math.round(py) + 'px,0)';
    });

    // 2. Gather candidate building pills in strict priority order
    var candidates = [];
    for (var i = 0; i < layout.lots.length; i++) {
      var lot = layout.lots[i];
      var isSel = state.selectedSiteId === lot.siteId;
      var isHov = state.hoveredSiteId === lot.siteId;
      var isAlert = siteIsAlerting(lot.siteId);
      var isSearchHit = state.searchQuery.length > 0 && state.searchMatches.has(lot.siteId);
      var isHighlight = isLotHighlighted(lot.siteId);

      var show = true;
      if (smartLod) {
        show = isSel || isHov || isSearchHit || lot.rank <= 6 || (isAlert && lot.rank <= 14) || (spotOn && isHighlight);
      }
      var meta = getStyleMeta(lot.style);
      var drawW = 126 * lot.scale;
      var drawH = drawW * meta.aspect;
      var roofWorldY = lot.y + drawW * 0.24 - drawH - 4;
      var sp = worldToScreen(lot.x, roofWorldY);

      if (sp.x < -60 || sp.x > state.width + 60 || sp.y < 60 || sp.y > state.height - 62) {
        show = false;
      }

      candidates.push({
        lot: lot,
        sp: sp,
        show: show,
        isSel: isSel,
        isHov: isHov,
        isAlert: isAlert,
        isHighlight: isHighlight,
        priority: (isSel ? 100000 : 0) + (isHov ? 50000 : 0) + (isSearchHit ? 20000 : 0) + (isAlert ? 3000 : 0) + (1000 - lot.rank),
      });
    }

    candidates.sort(function (a, b) { return b.priority - a.priority; });

    var nudges = [
      [0, 0], [0, -18], [0, 18], [-32, -12], [32, -12],
      [-46, 0], [46, 0], [0, -34], [-34, 16], [34, 16],
    ];

    for (var ci = 0; ci < candidates.length; ci++) {
      var c = candidates[ci];
      var el = state.pillEls.get(c.lot.siteId);
      if (!el) continue;

      if (!c.show) {
        el.style.display = 'none';
        continue;
      }

      var realW = el._realW || 110;
      var realH = el._realH || 21;
      var px = c.sp.x - realW * 0.5;
      var py = c.sp.y - realH;

      var found = false;
      for (var ni = 0; ni < nudges.length; ni++) {
        var nx = px + nudges[ni][0];
        var ny = py + nudges[ni][1];
        if (nx < 10 || nx + realW > state.width - 10 || ny < 108 || ny + realH > state.height - 70) continue;
        if (!overlaps(nx, ny, realW, realH)) {
          px = nx;
          py = ny;
          found = true;
          break;
        }
      }

      if (!found && !c.isSel && !c.isHov) {
        el.style.display = 'none';
        continue;
      }

      // Clamp even selected/hovered pill safely below top HUD bar
      px = clamp(px, 12, Math.max(12, state.width - realW - (state.selectedSiteId ? 364 : 12)));
      py = clamp(py, 110, Math.max(110, state.height - realH - 72));

      placedBoxes.push({ x: px, y: py, w: realW, h: realH });
      el.style.display = 'inline-flex';
      el.style.transform = 'translate3d(' + Math.round(px) + 'px,' + Math.round(py) + 'px,0)';
      el.classList.toggle('selected', c.isSel);
      el.classList.toggle('hovered', c.isHov);
      el.classList.toggle('dimmed', spotOn && !c.isHighlight && !c.isSel);
      el.classList.toggle('matched', spotOn && c.isHighlight && !c.isSel);
    }
  }

  // ── Compact Mini-Map Radar Renderer ─────────────────────────────────────
  function renderMiniMap() {
    if (!state.minimapVisible || !state.minimapCtx || !state.layout) return;
    var layout = state.layout;
    var mc = state.minimapCanvas;
    var ctx = state.minimapCtx;
    var dpr = state.dpr;
    var mw = 160, mh = 100;
    if (mc.width !== Math.round(mw * dpr)) {
      mc.width = Math.round(mw * dpr);
      mc.height = Math.round(mh * dpr);
    }

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, mw, mh);

    var wb = layout.worldBounds;
    var scale = Math.min((mw - 12) / Math.max(1, wb.width), (mh - 12) / Math.max(1, wb.height));
    var ox = (mw - wb.width * scale) * 0.5 - wb.minX * scale;
    var oy = (mh - wb.height * scale) * 0.5 - wb.minY * scale;
    var iso = core().isoToWorld;
    var dark = isDarkTheme();

    var drawMiniIso = function (r, fill, stroke) {
      var p0 = iso(r.uMin, r.vMin), p1 = iso(r.uMax, r.vMin), p2 = iso(r.uMax, r.vMax), p3 = iso(r.uMin, r.vMax);
      ctx.beginPath();
      ctx.moveTo(p0.x * scale + ox, p0.y * scale + oy);
      ctx.lineTo(p1.x * scale + ox, p1.y * scale + oy);
      ctx.lineTo(p2.x * scale + ox, p2.y * scale + oy);
      ctx.lineTo(p3.x * scale + ox, p3.y * scale + oy);
      ctx.closePath();
      if (fill) { ctx.fillStyle = fill; ctx.fill(); }
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 0.8; ctx.stroke(); }
    };

    // Canal ring + outer blocks + inner island
    if (layout.hasCanal && layout.canalOuter) {
      drawMiniIso(layout.canalOuter, dark ? 'rgba(34, 211, 238, 0.25)' : 'rgba(56, 189, 248, 0.32)', null);
      layout.outerBlocks.forEach(function (ob) {
        drawMiniIso(ob.rect, dark ? 'rgba(52, 211, 153, 0.22)' : 'rgba(134, 197, 122, 0.55)', null);
      });
    }
    drawMiniIso(layout.innerIsland, dark ? 'rgba(52, 211, 153, 0.34)' : 'rgba(134, 197, 122, 0.72)', dark ? 'rgba(148,163,184,0.3)' : 'rgba(255,255,255,0.8)');

    // Colored dots per building
    var pulse = 0.6 + 0.4 * Math.sin(performance.now() / 320);
    layout.lots.forEach(function (lot) {
      var mx = lot.x * scale + ox;
      var my = lot.y * scale + oy;
      var alert = siteIsAlerting(lot.siteId);
      var sel = state.selectedSiteId === lot.siteId;
      ctx.beginPath();
      ctx.arc(mx, my, sel ? 3.5 : (alert ? 2.4 + pulse * 0.8 : 2.1), 0, Math.PI * 2);
      ctx.fillStyle = sel ? '#2563eb'
        : alert ? '#ef4444'
        : lot.isFlagshipCore ? '#f59e0b'
        : '#10b981';
      ctx.fill();
    });

    // Live Viewport Rectangle
    var tl = screenToWorld(0, 0);
    var br = screenToWorld(state.width, state.height);
    var vx = tl.x * scale + ox;
    var vy = tl.y * scale + oy;
    var vw = (br.x - tl.x) * scale;
    var vh = (br.y - tl.y) * scale;
    ctx.strokeStyle = '#3b82f6';
    ctx.fillStyle = 'rgba(59, 130, 246, 0.14)';
    ctx.lineWidth = 1.4;
    ctx.fillRect(vx, vy, vw, vh);
    ctx.strokeRect(vx, vy, vw, vh);

    ctx.restore();
  }

  function panCameraFromMiniMap(clientX, clientY) {
    if (!state.minimapCanvas || !state.layout) return;
    var rect = state.minimapCanvas.getBoundingClientRect();
    var lx = clientX - rect.left;
    var ly = clientY - rect.top;
    var wb = state.layout.worldBounds;
    var mw = rect.width || 160;
    var mh = rect.height || 100;
    var scale = Math.min((mw - 12) / Math.max(1, wb.width), (mh - 12) / Math.max(1, wb.height));
    var ox = (mw - wb.width * scale) * 0.5 - wb.minX * scale;
    var oy = (mh - wb.height * scale) * 0.5 - wb.minY * scale;
    state.cam.tx = (lx - ox) / scale;
    state.cam.ty = (ly - oy) / scale;
  }

  // ── Accurate Hit-Testing (Front-to-Back Reverse Depth Sort) ─────────────
  function hitTestBuilding(clientX, clientY) {
    if (!state.canvas || !state.layout) return null;
    var rect = state.canvas.getBoundingClientRect();
    var sx = clientX - rect.left;
    var sy = clientY - rect.top;
    var w = screenToWorld(sx, sy);

    var sorted = state.layout.lots.slice().sort(function (a, b) {
      return (b.depth - a.depth) || (b.u - a.u); // frontmost first!
    });

    for (var i = 0; i < sorted.length; i++) {
      var lot = sorted[i];
      var meta = getStyleMeta(lot.style);
      var dw = 126 * lot.scale;
      var dh = dw * meta.aspect;
      var left = lot.x - dw * 0.42;
      var right = lot.x + dw * 0.42;
      var top = lot.y + dw * 0.24 - dh * 0.94;
      var bottom = lot.y + dw * 0.24;
      if (w.x >= left && w.x <= right && w.y >= top && w.y <= bottom) {
        return lot.siteId;
      }
    }
    return null;
  }

  // ── Right-Edge Slide-In Frosted Glass Detail Drawer (340px) ─────────────
  function buildSiteBriefingSentence(site, st) {
    var zh = isZh();
    if (!st || !st.has_data) {
      return zh
        ? '门店已就绪，正在等待本期访客到来 — 可切换 30d 查看更长周期趋势。'
        : 'Storefront is live and awaiting traffic in this period — try 30d for longer history.';
    }
    if (st.friction_count > 0) {
      var fb = st.friction_breakdown || {};
      var detail = fb.errors > 0
        ? (zh ? (fb.errors + ' 次 JS 报错') : (fb.errors + ' JS error(s)'))
        : (zh ? (st.friction_count + ' 处体验摩擦') : (st.friction_count + ' UX friction signal(s)'));
      return zh
        ? ('本期迎来 ' + fmt(st.visitors) + ' 位访客，但检测到 ' + detail + '，建议优先排查。')
        : (fmt(st.visitors) + ' visitors recorded with ' + detail + ' flagged — inspect Friction diagnostics.');
    }
    if (st.revenue_total > 0) {
      return zh
        ? ('经营表现亮眼：实现 ' + money(st.revenue_total) + ' 收入与 ' + fmt(st.goals_count) + ' 次转化，流量纯净度 ' + (st.human_share != null ? Math.round(st.human_share) + '%' : '–') + '。')
        : ('Strong run: ' + money(st.revenue_total) + ' revenue across ' + fmt(st.goals_count) + ' conversions (' + (st.human_share != null ? Math.round(st.human_share) + '% human' : 'active') + ').');
    }
    if (st.top_source && st.top_source !== '(direct)') {
      return zh
        ? ('主力来源 ' + st.top_source + ' 带来 ' + fmt(st.top_source_visitors) + ' 位访客，零体验摩擦，当前运行顺畅。')
        : (st.top_source + ' leads acquisition (' + fmt(st.top_source_visitors) + ' visitors) with zero UX friction.');
    }
    return zh
      ? ('本期共接待 ' + fmt(st.visitors) + ' 位访客，真人流量占比 ' + (st.human_share != null ? Math.round(st.human_share) + '%' : '–') + '，整体运行健康。')
      : (fmt(st.visitors) + ' visitors recorded with ' + (st.human_share != null ? Math.round(st.human_share) + '% human traffic' : 'healthy telemetry') + '.');
  }

  function renderDrawer() {
    var drawer = state.stageEl && state.stageEl.querySelector('#townDrawer');
    if (!drawer) return;
    var siteId = state.selectedSiteId;
    var site = siteId ? state.siteById.get(siteId) : null;

    if (!site) {
      drawer.classList.remove('open');
      if (state.stageEl) state.stageEl.classList.remove('drawer-open');
      return;
    }

    var zh = isZh();
    var st = state.streetMap.get(siteId) || null;
    var lot = state.layout && state.layout.lotBySiteId[siteId];
    var activeStyle = lot ? lot.style : resolveArchetype(siteId, st ? st.archetype_default : 'starter');
    var savedThemes = readThemes();
    var currentOverride = savedThemes[siteId] ? getStyleMeta(savedThemes[siteId]).id : 'auto';
    var doms = [];
    try {
      doms = Array.isArray(site.allowed_domains) ? site.allowed_domains : JSON.parse(site.allowed_domains || '[]');
    } catch (e) { /* ignore */ }
    var primaryDom = doms[0] || site.site_id;
    var lv = st ? st.level : 1;
    var grade = st && st.business_grade ? st.business_grade : '–';
    var uv = st ? st.visitors : 0;
    var conv = st ? (st.goals_count || 0) : 0;
    var hs = st ? st.human_share : null;
    var hsCls = hs == null ? '' : hs >= 85 ? 'good' : hs >= 60 ? 'warn' : 'bad';
    var blocked = st ? (st.blocked_bots || 0) : 0;
    var sub = (st && st.sub_scores) || {};
    var pLbl = periodShortLabel(state.opts && state.opts.period);

    // 4 transparent sub-score bars (Acquisition / Experience / Conversion / Trust)
    var subBars = [
      { label: zh ? '获客质量' : 'Acquisition', val: sub.speed_vitals != null ? sub.speed_vitals : (st && st.has_data ? Math.min(100, Math.round(62 + Math.log1p(uv) * 7)) : null), col: '#3b82f6' },
      { label: zh ? '体验健康' : 'Experience',  val: sub.ux_health, col: '#10b981' },
      { label: zh ? '互动转化' : 'Conversion',  val: sub.engagement, col: '#8b5cf6' },
      { label: zh ? '流量可信' : 'Trust',       val: sub.human_quality, col: '#06b6d4' },
    ];

    var alertsHtml = '';
    if (st && st.friction_count > 0) {
      alertsHtml += '<div class="drawer-alert">'
        + '<span>⚠ ' + esc(zh ? ('发现 ' + fmt(st.friction_count) + ' 处体验摩擦 / 报错') : (fmt(st.friction_count) + ' UX friction / errors')) + '</span>'
        + '<a href="/site.html?id=' + encodeURIComponent(siteId) + '#friction">' + te('Inspect friction') + ' →</a>'
        + '</div>';
    }
    if (blocked > 0) {
      alertsHtml += '<div class="drawer-alert info-bot">'
        + '<span>🛡 ' + esc(zh ? ('已拦截 ' + fmt(blocked) + ' 次爬虫 / 异常访问') : (fmt(blocked) + ' bot / crawler hits blocked')) + '</span>'
        + '<a href="/site.html?id=' + encodeURIComponent(siteId) + '#adguard">' + te('Inspect protection') + ' →</a>'
        + '</div>';
    }

    // 12-style visual thumbnail picker (+ Auto)
    var styleButtons = '<button type="button" class="dr-style-opt' + (currentOverride === 'auto' ? ' active' : '') + '" data-dr-style="auto">'
      + '<span class="dr-style-auto">A</span><span>' + te('Auto') + '</span></button>';
    getStylesList().forEach(function (key) {
      var m = getStyleMeta(key);
      var act = currentOverride === key ? ' active' : '';
      styleButtons += '<button type="button" class="dr-style-opt' + act + '" data-dr-style="' + key + '" title="' + esc(zh ? m.label_zh : m.label_en) + '">'
        + '<img src="' + buildingUrl(key) + '" alt="" decoding="async">'
        + '<span>' + esc(zh ? m.label_zh : m.label_en.split(' ')[0]) + '</span></button>';
    });

    var isSynthetic = !!site._synthetic;
    var lc = site.lifecycle_status || (site.parked ? 'parked' : 'active');
    var isSandbox = lc === 'sandbox';
    var isParked = lc === 'parked';

    drawer.innerHTML = ''
      + '<div class="drawer-head">'
      +   '<div class="drawer-thumb">'
      +     '<img class="dr-bldg" src="' + buildingUrl(activeStyle) + '" alt="">'
      +     (blocked > 0 ? '<img class="dr-guard" src="' + GUARD_IMG + '" alt="">' : '')
      +   '</div>'
      +   '<div class="drawer-title-col">'
      +     '<div class="drawer-name" title="' + esc(site.name) + '">' + esc(site.name) + '</div>'
      +     '<div class="drawer-dom" title="' + esc(doms.join(', ')) + '">' + esc(primaryDom) + '</div>'
      +     '<div class="drawer-badges">'
      +       (isSandbox ? '<span class="dr-sandbox-pill">🧪 ' + te('Sandbox') + '</span>' : '')
      +       (isParked ? '<span class="dr-parked-pill">💤 ' + te('Parked') + '</span>' : '')
      +       '<span class="dr-lv-pill">Lv.' + lv + '</span>'
      +       '<span class="dr-grade-pill ' + gradeCssClass(grade) + '">' + te('Grade') + ' ' + esc(grade) + '</span>'
      +       (lot && lot.isFlagshipCore ? '<span class="dr-lv-pill" style="background:var(--warn-bg);color:var(--warn-text);border-color:var(--warn-border)">★ #1</span>' : '')
      +     '</div>'
      +   '</div>'
      +   '<button type="button" class="drawer-close" id="townDrawerClose" aria-label="Close">×</button>'
      + '</div>'
      + '<div class="drawer-body">'
      +   '<div class="drawer-brief">' + esc(buildSiteBriefingSentence(site, st)) + '</div>'
      +   '<div class="drawer-kpis">'
      +     '<div class="dr-kpi"><div class="dr-kpi-v">' + fmt(uv) + '</div><div class="dr-kpi-k">' + esc(pLbl + ' ' + t('Visitors')) + '</div></div>'
      +     '<div class="dr-kpi"><div class="dr-kpi-v">' + fmt(conv) + '</div><div class="dr-kpi-k">' + te('Conversions') + '</div></div>'
      +     '<div class="dr-kpi"><div class="dr-kpi-v ' + hsCls + '">' + (hs == null ? '–' : Math.round(hs) + '%') + '</div><div class="dr-kpi-k">' + te('Health') + '</div></div>'
      +     '<div class="dr-kpi"><div class="dr-kpi-v">' + fmt(blocked) + '</div><div class="dr-kpi-k">' + te('Blocked') + '</div></div>'
      +   '</div>'
      +   '<div class="drawer-subscores">'
      +     subBars.map(function (b) {
              var val = b.val == null ? '–' : b.val;
              var pct = b.val == null ? 0 : clamp(b.val, 5, 100);
              return '<div class="dr-sub"><div class="dr-sub-top"><span>' + esc(b.label) + '</span><b>' + val + '</b></div>'
                + '<div class="dr-sub-bar"><i style="width:' + pct + '%;background:' + b.col + '"></i></div></div>';
            }).join('')
      +   '</div>'
      +   alertsHtml
      +   '<div>'
      +     '<div class="drawer-sec-lbl"><span>' + te('Building style') + '</span><span>12 ' + (zh ? '种架构' : 'styles') + '</span></div>'
      +     '<div class="drawer-style-grid" style="margin-top:6px">' + styleButtons + '</div>'
      +   '</div>'
      +   (!isSynthetic
            ? '<div class="drawer-quick-acts">'
              + (lc !== 'active' ? '<button type="button" data-dr-act="activate">▶ ' + te('Resume active') + '</button>' : '')
              + (lc !== 'sandbox' ? '<button type="button" data-dr-act="sandbox">🧪 ' + te(lc === 'active' ? 'Move to sandbox' : 'Switch to sandbox') + '</button>' : '')
              + (lc !== 'parked' ? '<button type="button" data-dr-act="park">💤 ' + te(lc === 'active' ? 'Park site' : 'Switch to parked') + '</button>' : '')
              + '<a href="/site.html?id=' + encodeURIComponent(siteId) + '#memos">📝 ' + te('Memos') + '</a>'
              + '<button type="button" data-dr-act="embed">&lt;/&gt; ' + te('Embed code') + '</button>'
              + '<button type="button" data-dr-act="share">' + te('Share link') + '</button>'
              + '<button type="button" data-dr-act="settings">' + te('Settings') + '</button>'
              + '<button type="button" class="danger" data-dr-act="trash">' + te('Move to recycle bin') + '</button>'
              + '</div>'
            : '<div class="muted" style="font-size:11px;text-align:center">' + (zh ? '扩建预览模拟站点 · 用于检验 45–120 站扩展承载力' : 'Simulated preview site for expansion layout validation') + '</div>')
      + '</div>'
      + '<div class="drawer-foot">'
      +   (isSynthetic
            ? '<button type="button" class="drawer-cta" id="townDrawerCloseFoot">' + (zh ? '关闭模拟站点预览' : 'Close preview') + '</button>'
            : '<a class="drawer-cta" href="/site.html?id=' + encodeURIComponent(siteId) + '">' + te('Open full dashboard') + ' →</a>')
      + '</div>';

    drawer.classList.add('open');
    state.stageEl.classList.add('drawer-open');

    // Bind Drawer Controls
    var closeBtn = drawer.querySelector('#townDrawerClose');
    if (closeBtn) closeBtn.addEventListener('click', function () { selectSite(null); });
    var closeFoot = drawer.querySelector('#townDrawerCloseFoot');
    if (closeFoot) closeFoot.addEventListener('click', function () { selectSite(null); });

    drawer.querySelectorAll('[data-dr-style]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        saveSiteTheme(siteId, btn.dataset.drStyle);
        recomputeLayoutKeepCamera();
        renderDrawer();
      });
    });

    drawer.querySelectorAll('[data-dr-act]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (state.opts && state.opts.onAction) state.opts.onAction(btn.dataset.drAct, siteId);
      });
    });
  }

  function selectSite(siteId, doFly) {
    state.selectedSiteId = siteId || null;
    if (siteId && doFly && state.layout && state.layout.lotBySiteId[siteId]) {
      var lot = state.layout.lotBySiteId[siteId];
      flyToWorld(lot.x, lot.y, Math.max(state.cam.tz, 1.12));
    }
    renderDrawer();
    syncOverlayPills();
  }

  // ── Build / Rebuild Layout Keeping Camera Stable ────────────────────────
  function buildLayoutFromState() {
    var overrides = readThemes();
    var inputs = state.sites.map(function (s) {
      var st = state.streetMap.get(s.site_id);
      var doms = [];
      try {
        doms = Array.isArray(s.allowed_domains) ? s.allowed_domains : JSON.parse(s.allowed_domains || '[]');
      } catch (e) { /* ignore */ }
      return {
        site_id: s.site_id,
        name: s.name || s.site_id,
        domains: doms,
        visitors: st ? (st.visitors || 0) : 0,
        pageviews: st ? (st.pageviews || 0) : 0,
        grade_score: st ? (st.grade_score || 0) : 0,
        level: st ? (st.level || 1) : 1,
        archetype_default: st ? st.archetype_default : null,
        manualOverride: overrides[s.site_id] || null,
      };
    });
    return core().computeTownLayout(inputs);
  }

  function recomputeLayoutKeepCamera() {
    state.layout = buildLayoutFromState();
    state.needsStaticRedraw = true;
    rebuildOverlayPools();
    rebuildDistrictBar();
  }

  // ── Build Live Ticker Messages & Sync 24h Clock UI ──────────────────────
  function buildLiveTickerMessages() {
    var msgs = [];
    var zh = isZh();
    var ranked = state.sites.slice().sort(function (a, b) {
      var sa = state.streetMap.get(a.site_id);
      var sb = state.streetMap.get(b.site_id);
      return ((sb && sb.visitors) || 0) - ((sa && sa.visitors) || 0);
    });
    var top = ranked[0];
    var topSt = top && state.streetMap.get(top.site_id);
    if (top && topSt && topSt.visitors > 0) {
      var src = topSt.top_source && topSt.top_source !== '(direct)' ? topSt.top_source : null;
      msgs.push(zh
        ? (top.name + ' 领跑小镇客流（' + fmt(topSt.visitors) + ' 访客' + (src ? '，主力来源 ' + src : '') + '）')
        : (top.name + ' leads town traffic (' + fmt(topSt.visitors) + ' visitors' + (src ? ', top: ' + src : '') + ')'));
    }

    var totBots = 0, alertCount = 0;
    state.sites.forEach(function (s) {
      var st = state.streetMap.get(s.site_id);
      if (!st) return;
      totBots += st.blocked_bots || 0;
      if (siteIsAlerting(s.site_id)) alertCount++;
    });

    if (totBots > 0) {
      msgs.push(zh
        ? ('防爬护盾全镇共拦截 ' + fmt(totBots) + ' 次爬虫与异常访问')
        : ('Town bot shields intercepted ' + fmt(totBots) + ' crawler & bot hits'));
    }
    if (alertCount > 0) {
      msgs.push(zh
        ? ('当前 ' + alertCount + ' 座站点存在体验摩擦告警 · 点击顶部「告警」可一键聚焦')
        : (alertCount + ' site(s) have active UX friction alerts — click Alerts to spotlight'));
    }

    if (!msgs.length) {
      msgs.push(zh
        ? '微缩小镇已连接实时指标 · 拖拽平移、滚轮缩放、点击任意建筑查看详情'
        : 'Site Town live · drag to pan, scroll to zoom, click any building for details');
    }
    if (msgs.length >= 2) {
      return [msgs[0] + ' · ' + msgs[1]].concat(msgs.slice(2));
    }
    return msgs;
  }

  function syncClockAndTickerUI() {
    if (!state.stageEl) return;
    var h = getActiveHour();
    var clk = formatClock(h);
    var clkEl = state.stageEl.querySelector('#townClockLabel');
    if (clkEl) clkEl.textContent = clk.icon + ' ' + clk.label;

    var playBtn = state.stageEl.querySelector('#townPlayBtn');
    if (playBtn) {
      playBtn.classList.toggle('playing', state.playing24h);
      playBtn.innerHTML = state.playing24h
        ? '<span>⏸</span><span>' + te('Pause') + '</span>'
        : '<span>▶</span><span>' + te('24h Day/Night') + '</span>';
    }

    var pill = state.stageEl.querySelector('#dockLivePill');
    var pillTxt = state.stageEl.querySelector('#dockLiveText');
    var tickerEl = state.stageEl.querySelector('#dockTicker');
    var scrubRange = state.stageEl.querySelector('#townScrubRange');

    if (state.playing24h || state.manualHour != null) {
      if (pill) pill.classList.add('playing');
      if (pillTxt) pillTxt.textContent = clk.hhmm;
      if (scrubRange && Number(scrubRange.value) !== clk.hourInt) scrubRange.value = String(clk.hourInt);
      state.stageEl.querySelectorAll('.scrub-bar').forEach(function (bar, i) {
        bar.classList.toggle('active', i === clk.hourInt);
      });

      var hrData = state.streetData && state.streetData.hourly24h && state.streetData.hourly24h[clk.hourInt];
      if (tickerEl) {
        var zh = isZh();
        if (hrData && (hrData.visitors > 0 || hrData.bots > 0 || hrData.conversions > 0)) {
          tickerEl.textContent = zh
            ? (clk.label + '：全镇迎来 ' + fmt(hrData.visitors) + ' 位访客' + (hrData.conversions > 0 ? ' · ' + fmt(hrData.conversions) + ' 次转化' : '') + (hrData.bots > 0 ? ' · 拦截 ' + fmt(hrData.bots) + ' 次爬虫' : ''))
            : (clk.label + ': ' + fmt(hrData.visitors) + ' visitors' + (hrData.conversions > 0 ? ' · ' + fmt(hrData.conversions) + ' conversions' : '') + (hrData.bots > 0 ? ' · ' + fmt(hrData.bots) + ' bots blocked' : ''));
        } else {
          tickerEl.textContent = zh
            ? (clk.label + '：小镇灯火静谧运转，等待下一波客流到来')
            : (clk.label + ': calm hour across the miniature town');
        }
      }
    } else {
      if (pill) pill.classList.remove('playing');
      if (pillTxt) pillTxt.textContent = t('Live');
      state.stageEl.querySelectorAll('.scrub-bar.active').forEach(function (bar) { bar.classList.remove('active'); });
      if (tickerEl && state.tickerItems.length) {
        tickerEl.textContent = state.tickerItems[state.tickerIndex % state.tickerItems.length];
      }
    }
  }

  // ── DOM Pool Builders (Pills, District Nameplates, Quick-Jump Bar) ──────
  function rebuildOverlayPools() {
    var layer = state.stageEl && state.stageEl.querySelector('#townPillsLayer');
    if (!layer || !state.layout) return;
    layer.innerHTML = '';
    state.pillEls.clear();
    state.plateEls.clear();

    var zh = isZh();

    // 1. Minimal Floating Pills above every building
    state.layout.lots.forEach(function (lot) {
      var siteObj = state.siteById.get(lot.siteId);
      var lc = (siteObj && (siteObj.lifecycle_status || (siteObj.parked ? 'parked' : 'active'))) || 'active';
      var isSandbox = lc === 'sandbox';
      var isParked = lc === 'parked';
      var st = state.streetMap.get(lot.siteId);
      var alert = siteIsAlerting(lot.siteId);
      var uvTxt = st ? fmtCompact(st.visitors) : '…';

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bldg-pill' + (lot.isFlagshipCore ? ' flagship' : '') + (isSandbox ? ' is-sandbox' : '') + (isParked ? ' is-parked' : '');
      btn.dataset.siteId = lot.siteId;
      var statusNote = isSandbox ? (' (' + t('Sandbox') + ')') : (isParked ? (' (' + t('Parked') + ')') : '');
      btn.title = lot.siteName + statusNote + (st ? ' · ' + fmt(st.visitors) + ' ' + t('Visitors') : '');
      btn.innerHTML = '<span class="bldg-pill-name">' + (isSandbox ? '🧪 ' : (isParked ? '💤 ' : '')) + esc(lot.siteName) + '</span>'
        + '<span class="bldg-pill-sep">·</span>'
        + '<span class="bldg-pill-uv">' + esc(uvTxt) + '</span>'
        + (alert ? '<span class="bldg-pill-alert">⚠ ' + te('Friction') + '</span>' : '');

      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        selectSite(lot.siteId, true);
      });
      btn.addEventListener('mouseenter', function () { state.hoveredSiteId = lot.siteId; });
      btn.addEventListener('mouseleave', function () {
        if (state.hoveredSiteId === lot.siteId) state.hoveredSiteId = null;
      });

      layer.appendChild(btn);
      // Measure real rendered pixel dimensions once for 100% accurate zero-overlap collision checks
      btn._realW = Math.ceil(btn.offsetWidth) || 110;
      btn._realH = Math.ceil(btn.offsetHeight) || 21;
      state.pillEls.set(lot.siteId, btn);
    });

    // 2. District Nameplates (visible in Smart LOD)
    state.layout.districts.forEach(function (d) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dist-plate';
      btn.dataset.distId = d.id;
      btn.innerHTML = '<span>' + esc(zh ? d.label_zh : d.label_en) + '</span>'
        + '<span class="dist-plate-cnt">' + d.siteCount + ' ' + te('sites') + '</span>';
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        jumpToDistrict(d.id);
      });
      layer.appendChild(btn);
      btn._realW = Math.ceil(btn.offsetWidth) || 96;
      btn._realH = Math.ceil(btn.offsetHeight) || 24;
      state.plateEls.set(d.id, btn);
    });
  }

  function rebuildDistrictBar() {
    var bar = state.stageEl && state.stageEl.querySelector('#townDistrictBar');
    if (!bar || !state.layout) return;
    var zh = isZh();

    var html = '<button type="button" class="dist-chip' + (state.activeDistrict === 'all' ? ' active' : '') + '" data-jump-dist="all">'
      + te('All Town') + '<span class="dist-chip-cnt">' + state.layout.siteCount + '</span></button>';

    state.layout.districts.forEach(function (d) {
      var act = state.activeDistrict === d.id ? ' active' : '';
      html += '<button type="button" class="dist-chip' + act + '" data-jump-dist="' + esc(d.id) + '">'
        + esc(zh ? d.label_zh : d.label_en)
        + '<span class="dist-chip-cnt">' + d.siteCount + '</span></button>';
    });

    bar.innerHTML = html;
    bar.querySelectorAll('[data-jump-dist]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        jumpToDistrict(btn.dataset.jumpDist);
      });
    });
  }

  function jumpToDistrict(distId) {
    if (!state.layout) return;
    state.activeDistrict = distId || 'all';
    if (state.stageEl) {
      state.stageEl.querySelectorAll('[data-jump-dist]').forEach(function (b) {
        b.classList.toggle('active', b.dataset.jumpDist === state.activeDistrict);
      });
    }
    if (state.activeDistrict === 'all') {
      var b = state.layout.hasCanal ? state.layout.worldBounds : (state.layout.contentBounds || state.layout.worldBounds);
      fitBounds(b, false, state.layout.hasCanal ? 0.92 : 0.92);
      return;
    }
    var d = state.layout.districts.find(function (x) { return x.id === state.activeDistrict; });
    if (d) {
      fitBounds(d.bounds, false, 0.78);
      // Ensure zooming into a district reveals individual building pills smoothly
      if (state.cam.tz < 0.96) state.cam.tz = 0.96;
    }
  }

  function setSpotlight(mode) {
    state.spotlight = mode;
    if (state.stageEl) {
      state.stageEl.querySelectorAll('[data-spot]').forEach(function (b) {
        b.classList.toggle('active', b.dataset.spot === mode);
      });
    }
    // Frame matching buildings cleanly when toggling Active or Alerts spotlight
    if (mode !== 'all' && state.layout) {
      var matchedLots = state.layout.lots.filter(function (l) { return isLotHighlighted(l.siteId); });
      if (matchedLots.length > 0) {
        var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        matchedLots.forEach(function (l) {
          minX = Math.min(minX, l.x - 130);
          maxX = Math.max(maxX, l.x + 130);
          minY = Math.min(minY, l.y - 150);
          maxY = Math.max(maxY, l.y + 90);
        });
        fitBounds({ minX: minX, maxX: maxX, minY: minY, maxY: maxY }, false, 0.82);
      }
    } else if (state.layout) {
      var sb = state.layout.hasCanal ? state.layout.worldBounds : (state.layout.contentBounds || state.layout.worldBounds);
      fitBounds(sb, false, 0.92);
    }
    syncOverlayPills();
  }

  // ── Canvas Pointer, Wheel & Keyboard Interaction ────────────────────────
  function bindCanvasInteractions() {
    var canvas = state.canvas;
    if (!canvas) return;

    canvas.addEventListener('pointerdown', function (e) {
      canvas.setPointerCapture(e.pointerId);
      state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (state.pointers.size === 1) {
        state.dragActive = true;
        state.dragMoved = false;
        state.dragStartX = e.clientX;
        state.dragStartY = e.clientY;
        state.dragCamX = state.cam.tx;
        state.dragCamY = state.cam.ty;
      } else if (state.pointers.size === 2) {
        var pts = Array.from(state.pointers.values());
        state.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        state.pinchStartZoom = state.cam.tz;
        state.dragMoved = true;
      }
    });

    canvas.addEventListener('pointermove', function (e) {
      if (state.pointers.has(e.pointerId)) {
        state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (state.pointers.size === 2) {
        var pts = Array.from(state.pointers.values());
        var dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (state.pinchStartDist > 10) {
          state.cam.tz = clamp(state.pinchStartZoom * (dist / state.pinchStartDist), minZoomAllowed(), 1.85);
        }
        return;
      }
      if (state.dragActive) {
        var dx = e.clientX - state.dragStartX;
        var dy = e.clientY - state.dragStartY;
        // 6px click-vs-drag deadzone
        if (!state.dragMoved && Math.hypot(dx, dy) >= 6) {
          state.dragMoved = true;
          canvas.classList.add('dragging');
        }
        if (state.dragMoved) {
          state.cam.tx = state.dragCamX - dx / state.cam.zoom;
          state.cam.ty = state.dragCamY - dy / state.cam.zoom;
          state.cam.x = state.cam.tx;
          state.cam.y = state.cam.ty;
        }
        return;
      }
      // Hover detection
      var hit = hitTestBuilding(e.clientX, e.clientY);
      state.hoveredSiteId = hit;
      canvas.classList.toggle('hovering', !!hit);
    });

    var endPointer = function (e) {
      var wasDragMoved = state.dragMoved;
      state.pointers.delete(e.pointerId);
      if (state.pointers.size === 0) {
        state.dragActive = false;
        state.dragMoved = false;
        canvas.classList.remove('dragging');
      }
      if (!wasDragMoved && e.type === 'pointerup') {
        var hit = hitTestBuilding(e.clientX, e.clientY);
        if (hit) {
          selectSite(hit, false);
        } else if (state.selectedSiteId) {
          selectSite(null, false);
        }
      }
    };

    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', endPointer);
    canvas.addEventListener('mouseleave', function () {
      if (!state.dragActive) {
        state.hoveredSiteId = null;
        canvas.classList.remove('hovering');
      }
    });

    canvas.addEventListener('dblclick', function (e) {
      var hit = hitTestBuilding(e.clientX, e.clientY);
      if (!hit) return;
      var s = state.siteById.get(hit);
      if (s && !s._synthetic) {
        location.href = '/site.html?id=' + encodeURIComponent(hit);
      }
    });

    canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      var rect = canvas.getBoundingClientRect();
      var sx = e.clientX - rect.left;
      var sy = e.clientY - rect.top;
      var before = screenToWorld(sx, sy);
      var factor = Math.exp(-e.deltaY * 0.0014);
      var nextZoom = clamp(state.cam.tz * factor, minZoomAllowed(), 1.85);
      // Keep cursor anchored to exact same world coordinate while zooming
      state.cam.tz = nextZoom;
      state.cam.zoom = nextZoom;
      state.cam.tx = before.x - (sx - state.width * 0.5) / nextZoom;
      state.cam.ty = before.y - (sy - state.height * 0.5) / nextZoom;
      state.cam.x = state.cam.tx;
      state.cam.y = state.cam.ty;
    }, { passive: false });
  }

  function resizeCanvas() {
    if (!state.stageEl || !state.canvas) return;
    var rect = state.stageEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    state.width = Math.round(rect.width);
    state.height = Math.round(rect.height);
    state.dpr = Math.min(window.devicePixelRatio || 1, 2);
    state.canvas.width = Math.round(state.width * state.dpr);
    state.canvas.height = Math.round(state.height * state.dpr);
  }

  // ── RAF Loop Lifecycle (respects document.hidden) ───────────────────────
  function startLoop() {
    if (state.rafId) return;
    state.lastFramePerf = 0;
    function frame(now) {
      state.rafId = 0;
      if (!state.canvas || !document.body.contains(state.canvas)) return;
      if (document.hidden) return;
      renderCanvas(now);
      state.rafId = requestAnimationFrame(frame);
    }
    state.rafId = requestAnimationFrame(frame);
  }

  function stopLoop() {
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    if (state.tickerTimer) {
      clearInterval(state.tickerTimer);
      state.tickerTimer = 0;
    }
    if (state.resizeObs) {
      state.resizeObs.disconnect();
      state.resizeObs = null;
    }
  }

  // ── Main Render Entrypoint (`window.PVStreet.render`) ───────────────────
  function render(host, opts) {
    stopLoop();
    preloadAllSprites();

    var prevSelected = state.selectedSiteId;
    var prevSiteCount = state.sites.length;

    state.host = host;
    state.opts = opts || {};
    state.sites = (opts && opts.sites) || [];
    state.siteById = new Map();
    state.sites.forEach(function (s) { state.siteById.set(s.site_id, s); });
    state.streetData = (opts && opts.streetData) || null;
    state.streetMap = new Map();
    if (state.streetData && Array.isArray(state.streetData.sites)) {
      state.streetData.sites.forEach(function (x) { state.streetMap.set(x.site_id, x); });
    }
    state.demoCount = (opts && opts.demoCount) || 0;

    var sandboxCount = Number((opts && opts.sandboxCount) || 0);
    var parkedCount = Number((opts && opts.parkedCount) || 0);
    var showSandbox = !!(opts && opts.showSandbox);
    var showParked = !!(opts && opts.showParked);

    if (!state.sites.length) {
      if ((sandboxCount > 0 && !showSandbox) || (parkedCount > 0 && !showParked)) {
        host.innerHTML = '<div class="town-all-hidden">'
          + '<p>🧪 ' + te('All sites are currently hidden in Sandbox or Parked.') + '</p>'
          + '<div class="town-all-hidden-acts">'
          + (sandboxCount > 0 && !showSandbox ? '<button type="button" class="btn sm" id="townShowSandboxEmpty">🧪 ' + te('Show sandbox in town') + ' (' + sandboxCount + ')</button>' : '')
          + (parkedCount > 0 && !showParked ? '<button type="button" class="btn sm" id="townShowParkedEmpty">💤 ' + te('Show parked in town') + ' (' + parkedCount + ')</button>' : '')
          + '</div></div>';
        var sBtn = host.querySelector('#townShowSandboxEmpty');
        if (sBtn && opts && opts.onToggleSandbox) {
          sBtn.addEventListener('click', function () { opts.onToggleSandbox(true); });
        }
        var pBtn = host.querySelector('#townShowParkedEmpty');
        if (pBtn && opts && opts.onToggleParked) {
          pBtn.addEventListener('click', function () { opts.onToggleParked(true); });
        }
        return;
      }
      host.innerHTML = (opts && opts.hasAnySites)
        ? '<p class="empty">' + te('No matching sites.') + '</p>'
        : '<p class="empty">' + te('No sites yet — use the “＋ New site” button to add one.') + '<br>'
          + te('Just deployed?') + ' <a href="/health.html">' + te('Run the self-check ↗') + '</a></p>';
      return;
    }

    // Build Procedural Isometric Town Layout
    state.layout = buildLayoutFromState();
    state.needsStaticRedraw = true;
    recomputeSearchMatches();

    // Preserve selection if site still exists
    if (prevSelected && !state.siteById.has(prevSelected)) {
      state.selectedSiteId = null;
    }

    // Reset motion pools when site count shifts drastically
    if (Math.abs(state.sites.length - prevSiteCount) > 2 || !state.walkers.length) {
      state.walkers = [];
      state.trails = [];
      state.coins = [];
      state.botDots = [];
    }

    // Check URL `?hour=` override for deterministic preview
    try {
      var uHour = new URLSearchParams(location.search).get('hour');
      if (uHour !== null && uHour !== '' && Number.isFinite(Number(uHour))) {
        state.manualHour = clamp(Number(uHour), 0, 23.99);
        state.playbackHour = state.manualHour;
      }
    } catch (e) { /* ignore */ }

    // Compute aggregated HUD KPIs
    var totUv = 0, totPv = 0, totHumanPv = 0, totBlocked = 0, totConv = 0, activeCount = 0, alertCount = 0;
    var activeGrades = [];
    state.sites.forEach(function (s) {
      var st = state.streetMap.get(s.site_id);
      if (!st) return;
      totUv += st.visitors || 0;
      totPv += st.pageviews || 0;
      totHumanPv += (st.clean_count || 0) + (st.suspect_count || 0);
      totBlocked += st.blocked_bots || 0;
      totConv += st.goals_count || 0;
      if (st.has_data) activeGrades.push({ v: st.visitors || st.pageviews || 1, score: st.grade_score });
      if (siteIsActive(s.site_id)) activeCount++;
      if (siteIsAlerting(s.site_id)) alertCount++;
    });

    var aggHs = totPv > 0 ? Math.round((totHumanPv / totPv) * 100) + '%' : '–';
    var aggGrade = '–';
    if (activeGrades.length) {
      var wSum = 0, sSum = 0;
      activeGrades.forEach(function (g) {
        var w = 1 + Math.log10(Math.max(1, g.v));
        wSum += w;
        sSum += g.score * w;
      });
      var avg = Math.round(sSum / Math.max(wSum, 1));
      aggGrade = avg >= 95 ? 'S' : avg >= 90 ? 'A+' : avg >= 82 ? 'A' : avg >= 70 ? 'B' : avg >= 55 ? 'C' : 'D';
    }
    var loaded = !!state.streetData;

    // Auto-show Mini-Map Radar when sites > 18 (unless user manually toggled it)
    state.minimapVisible = state.minimapManualToggle != null ? state.minimapManualToggle : (state.sites.length > 18);

    // Build 24h Sparkline Scrubber Bars from real hourly24h
    var hourly24 = (state.streetData && state.streetData.hourly24h) || Array.from({ length: 24 }, function (_, i) {
      return { hour: i, label: String(i).padStart(2, '0') + ':00', visitors: 0, conversions: 0, bots: 0 };
    });
    var maxHrUv = 1;
    hourly24.forEach(function (b) { if ((b.visitors || 0) > maxHrUv) maxHrUv = b.visitors; });
    var scrubBarsHtml = hourly24.map(function (b, idx) {
      var hPct = b.visitors > 0 ? Math.max(18, Math.round((Math.log1p(b.visitors) / Math.log1p(maxHrUv)) * 100)) : 12;
      return '<div class="scrub-bar' + (b.bots > 0 ? ' has-bot' : '') + '" data-scrub-slot="' + idx + '" style="height:' + hPct + '%" title="' + esc(b.label + ': ' + fmt(b.visitors) + ' ' + t('Visitors')) + '"></div>';
    }).join('');

    state.tickerItems = buildLiveTickerMessages();
    state.tickerIndex = 0;

    var townMarkSvg = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
      + '<path d="M12 3L3 8.2v7.6L12 21l9-5.2V8.2L12 3Z" stroke="#059669" stroke-width="1.9" fill="#34d399" fill-opacity=".2"/>'
      + '<path d="M3 8.2L12 13.4l9-5.2M12 13.4V21" stroke="#059669" stroke-width="1.7"/>'
      + '</svg>';

    var clk = formatClock(getActiveHour());
    var zh = isZh();

    host.innerHTML = ''
      + '<div class="town-stage" id="townStage">'
      +   '<canvas class="town-canvas" id="townCanvas"></canvas>'
      +   '<div class="town-pills-layer" id="townPillsLayer"></div>'
      +   '<div class="town-top-overlay">'
      +     '<div class="town-hud-row">'
      +       '<div class="town-brand-pill">'
      +         '<span class="town-brand-ico">' + townMarkSvg + '</span>'
      +         '<div>'
      +           '<div class="town-brand-title">' + te('Site Town 2.0') + ' · ' + esc(periodTitleLabel(opts.period))
      +             (state.demoCount > 0 ? '<span class="town-demo-tag">' + te('Preview mode') + ' · ' + state.sites.length + ' ' + te('sites') + '</span>' : '')
      +           '</div>'
      +           '<div class="town-brand-sub">' + fmt(state.sites.length) + ' ' + te(state.sites.length === 1 ? 'storefront open' : 'storefronts open')
      +             (state.layout.hasCanal ? (' · ' + (zh ? ('已开启外环运河扩建（Ring ' + state.layout.maxRing + '）') : ('Canal Expansion Active (Ring ' + state.layout.maxRing + ')'))) : '')
      +           '</div>'
      +         '</div>'
      +       '</div>'
      +       '<div class="town-metrics-pill">'
      +         '<div class="town-kpi"><i class="town-kpi-dot uv"></i><span class="town-kpi-k">' + te('Visitors') + '</span><span class="town-kpi-v">' + (loaded ? fmt(totUv) : '…') + '</span></div>'
      +         '<div class="town-kpi"><i class="town-kpi-dot conv"></i><span class="town-kpi-k">' + te('Conversions') + '</span><span class="town-kpi-v">' + (loaded ? fmt(totConv) : '…') + '</span></div>'
      +         '<div class="town-kpi"><i class="town-kpi-dot bot"></i><span class="town-kpi-k">' + te('Blocked') + '</span><span class="town-kpi-v">' + (loaded ? fmt(totBlocked) : '…') + '</span></div>'
      +         '<div class="town-kpi"><i class="town-kpi-dot health"></i><span class="town-kpi-k">' + te('Health') + '</span><span class="town-kpi-v">' + (loaded ? aggHs : '…') + '</span></div>'
      +         '<div class="town-kpi"><i class="town-kpi-dot grade"></i><span class="town-kpi-k">' + te('Grade') + '</span><span class="town-kpi-v ' + gradeCssClass(aggGrade) + '">' + (loaded ? esc(aggGrade) : '…') + '</span></div>'
      +       '</div>'
      +     '</div>'
      +     '<div class="town-nav-row">'
      +       '<div class="town-district-bar" id="townDistrictBar" role="navigation" aria-label="Districts"></div>'
      +       '<div class="town-spotlight-bar" role="group" aria-label="Spotlight filter">'
      +         '<button type="button" class="spot-btn' + (state.spotlight === 'all' ? ' active' : '') + '" data-spot="all">' + te('All') + '<span class="spot-badge">' + state.sites.length + '</span></button>'
      +         '<button type="button" class="spot-btn' + (state.spotlight === 'active' ? ' active' : '') + '" data-spot="active">' + te('Active') + '<span class="spot-badge">' + activeCount + '</span></button>'
      +         '<button type="button" class="spot-btn' + (state.spotlight === 'alert' ? ' active' : '') + '" data-spot="alert">' + te('Alerts') + '<span class="spot-badge">' + alertCount + '</span></button>'
      +         (sandboxCount > 0
                  ? '<button type="button" class="spot-btn lifecycle-toggle is-sandbox' + (showSandbox ? ' active' : '') + '" id="townSandboxToggle" aria-pressed="' + (showSandbox ? 'true' : 'false') + '" title="' + te('Show sandbox in town') + '">🧪 ' + te('Sandbox') + '<span class="spot-badge">' + sandboxCount + '</span></button>'
                  : '')
      +         (parkedCount > 0
                  ? '<button type="button" class="spot-btn lifecycle-toggle is-parked' + (showParked ? ' active' : '') + '" id="townParkedToggle" aria-pressed="' + (showParked ? 'true' : 'false') + '" title="' + te('Show parked in town') + '">💤 ' + te('Parked') + '<span class="spot-badge">' + parkedCount + '</span></button>'
                  : '')
      +       '</div>'
      +     '</div>'
      +   '</div>'
      +   '<div class="town-corner-right">'
      +     '<div class="town-minimap-card" id="townMiniMapCard"' + (state.minimapVisible ? '' : ' hidden') + '>'
      +       '<div class="town-minimap-head"><span>' + te('Mini-map') + '</span><span>' + state.sites.length + ' ' + te('sites') + '</span></div>'
      +       '<canvas class="town-minimap-canvas" id="townMiniMapCanvas" width="160" height="100"></canvas>'
      +     '</div>'
      +     '<div class="town-zoom-cluster">'
      +       '<button type="button" class="zoom-btn" id="townZoomIn" title="' + te('Zoom in') + '" aria-label="' + te('Zoom in') + '">＋</button>'
      +       '<button type="button" class="zoom-btn" id="townZoomOut" title="' + te('Zoom out') + '" aria-label="' + te('Zoom out') + '">－</button>'
      +       '<button type="button" class="zoom-btn" id="townZoomReset" title="' + te('Reset view') + '">' + te('Reset view') + '</button>'
      +       '<button type="button" class="zoom-btn' + (state.minimapVisible ? ' active' : '') + '" id="townMiniMapToggle" title="' + te('Mini-map') + '" aria-label="' + te('Mini-map') + '">🗺</button>'
      +     '</div>'
      +   '</div>'
      +   '<div class="town-bottom-dock">'
      +     '<div class="town-dock-inner">'
      +       '<div class="town-scrub-tray" id="townScrubTray"' + (state.scrubOpen ? '' : ' hidden') + '>'
      +         '<span class="scrub-label">' + esc(hourly24[0].label) + '</span>'
      +         '<div class="scrub-track-wrap">'
      +           '<div class="scrub-bars">' + scrubBarsHtml + '</div>'
      +           '<input type="range" class="scrub-range" id="townScrubRange" min="0" max="23" step="1" value="' + clk.hourInt + '" aria-label="' + te('Time-lapse hour scrubber') + '">'
      +         '</div>'
      +         '<span class="scrub-label">' + esc(hourly24[23].label) + '</span>'
      +       '</div>'
      +       '<div class="town-dock-bar">'
      +         '<span class="dock-live-pill" id="dockLivePill"><span class="dock-live-dot"></span><span id="dockLiveText">' + te('Live') + '</span></span>'
      +         '<div class="dock-ticker" id="dockTicker">' + esc(state.tickerItems[0] || '') + '</div>'
      +         '<button type="button" class="dock-clock-chip" id="townClockBtn" title="' + te('Time-lapse hour scrubber') + '"><span id="townClockLabel">' + esc(clk.icon + ' ' + clk.label) + '</span></button>'
      +         '<button type="button" class="dock-play-btn" id="townPlayBtn"><span>▶</span><span>' + te('24h Day/Night') + '</span></button>'
      +       '</div>'
      +     '</div>'
      +   '</div>'
      +   '<aside class="town-drawer" id="townDrawer" aria-label="Site details"></aside>'
      + '</div>';

    state.stageEl = host.querySelector('#townStage');
    state.canvas = host.querySelector('#townCanvas');
    state.ctx = state.canvas.getContext('2d');
    state.minimapCard = host.querySelector('#townMiniMapCard');
    state.minimapCanvas = host.querySelector('#townMiniMapCanvas');
    state.minimapCtx = state.minimapCanvas ? state.minimapCanvas.getContext('2d') : null;

    resizeCanvas();
    var initBounds = state.layout.hasCanal ? state.layout.worldBounds : (state.layout.contentBounds || state.layout.worldBounds);
    fitBounds(initBounds, true, 0.92);
    rebuildOverlayPools();
    rebuildDistrictBar();
    bindCanvasInteractions();
    syncClockAndTickerUI();
    if (state.selectedSiteId) renderDrawer();

    // Seed an initial lively handful of clay pedestrians & light trails immediately
    for (var sw = 0; sw < Math.min(18, Math.max(6, state.sites.length)); sw++) {
      spawnWalker(-1);
      if (state.walkers[sw]) {
        // Scatter initial walkers mid-journey so the town feels alive on frame 1!
        var wk = state.walkers[sw];
        wk.segIdx = Math.min(wk.path.length - 2, Math.floor(Math.random() * Math.max(1, wk.path.length - 1)));
        wk.segT = Math.random();
        var a0 = wk.path[wk.segIdx], a1 = wk.path[wk.segIdx + 1];
        if (a0 && a1) {
          wk.x = lerp(a0.x, a1.x, wk.segT);
          wk.y = lerp(a0.y, a1.y, wk.segT);
          wk.u = lerp(a0.u, a1.u, wk.segT);
          wk.v = lerp(a0.v, a1.v, wk.segT);
        }
      }
    }

    // Bind Spotlight filter buttons
    state.stageEl.querySelectorAll('[data-spot]').forEach(function (btn) {
      btn.addEventListener('click', function () { setSpotlight(btn.dataset.spot); });
    });
    var sandboxToggleBtn = state.stageEl.querySelector('#townSandboxToggle');
    if (sandboxToggleBtn && opts && opts.onToggleSandbox) {
      sandboxToggleBtn.addEventListener('click', function () {
        opts.onToggleSandbox(!showSandbox);
      });
    }
    var parkedToggleBtn = state.stageEl.querySelector('#townParkedToggle');
    if (parkedToggleBtn && opts && opts.onToggleParked) {
      parkedToggleBtn.addEventListener('click', function () {
        opts.onToggleParked(!showParked);
      });
    }

    // Bind Zoom & Reset & Mini-Map controls
    state.stageEl.querySelector('#townZoomIn').addEventListener('click', function () {
      state.cam.tz = clamp(state.cam.tz * 1.25, minZoomAllowed(), 1.85);
    });
    state.stageEl.querySelector('#townZoomOut').addEventListener('click', function () {
      state.cam.tz = clamp(state.cam.tz / 1.25, minZoomAllowed(), 1.85);
    });
    state.stageEl.querySelector('#townZoomReset').addEventListener('click', function () {
      state.activeDistrict = 'all';
      rebuildDistrictBar();
      var rb = state.layout.hasCanal ? state.layout.worldBounds : (state.layout.contentBounds || state.layout.worldBounds);
      fitBounds(rb, false, 0.92);
    });
    var mmToggle = state.stageEl.querySelector('#townMiniMapToggle');
    mmToggle.addEventListener('click', function () {
      state.minimapVisible = !state.minimapVisible;
      state.minimapManualToggle = state.minimapVisible;
      state.minimapCard.hidden = !state.minimapVisible;
      mmToggle.classList.toggle('active', state.minimapVisible);
      renderMiniMap();
    });

    // Bind Mini-Map drag-to-pan
    if (state.minimapCanvas) {
      state.minimapCanvas.addEventListener('pointerdown', function (e) {
        state.minimapDragging = true;
        state.minimapCanvas.setPointerCapture(e.pointerId);
        panCameraFromMiniMap(e.clientX, e.clientY);
      });
      state.minimapCanvas.addEventListener('pointermove', function (e) {
        if (state.minimapDragging) panCameraFromMiniMap(e.clientX, e.clientY);
      });
      var endMm = function () { state.minimapDragging = false; };
      state.minimapCanvas.addEventListener('pointerup', endMm);
      state.minimapCanvas.addEventListener('pointercancel', endMm);
    }

    // Bind 24h Day/Night Play & Scrubber
    var playBtn = state.stageEl.querySelector('#townPlayBtn');
    var scrubTray = state.stageEl.querySelector('#townScrubTray');
    var clockBtn = state.stageEl.querySelector('#townClockBtn');
    var scrubRange = state.stageEl.querySelector('#townScrubRange');

    playBtn.addEventListener('click', function () {
      state.playing24h = !state.playing24h;
      if (state.playing24h) {
        state.scrubOpen = true;
        scrubTray.hidden = false;
        if (state.manualHour == null) state.playbackHour = isDarkTheme() ? 20 : 8;
        else state.playbackHour = state.manualHour;
      }
      syncClockAndTickerUI();
    });

    clockBtn.addEventListener('click', function () {
      state.scrubOpen = !state.scrubOpen;
      scrubTray.hidden = !state.scrubOpen;
    });

    if (scrubRange) {
      scrubRange.addEventListener('input', function () {
        state.playing24h = false;
        state.manualHour = Number(scrubRange.value);
        state.playbackHour = state.manualHour;
        syncClockAndTickerUI();
      });
    }

    state.stageEl.querySelectorAll('[data-scrub-slot]').forEach(function (bar) {
      bar.addEventListener('click', function () {
        state.playing24h = false;
        state.manualHour = Number(bar.dataset.scrubSlot);
        state.playbackHour = state.manualHour;
        syncClockAndTickerUI();
      });
    });

    // ResizeObserver for crisp HiDPI resize
    if (window.ResizeObserver) {
      state.resizeObs = new ResizeObserver(function () {
        resizeCanvas();
      });
      state.resizeObs.observe(state.stageEl);
    }

    // Live ticker rotation
    if (state.tickerItems.length > 1) {
      state.tickerTimer = setInterval(function () {
        if (state.playing24h || state.manualHour != null) return;
        state.tickerIndex = (state.tickerIndex + 1) % state.tickerItems.length;
        syncClockAndTickerUI();
      }, 6500);
    }

    // Listen to theme toggle & tab visibility once
    if (!state.themeListenerBound) {
      state.themeListenerBound = true;
      document.addEventListener('pvuv:theme', function () {
        state.needsStaticRedraw = true;
        if (!state.playing24h && state.manualHour == null) syncClockAndTickerUI();
      });
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && state.selectedSiteId) {
          selectSite(null, false);
        }
      });
      spriteLoadedCallbacks.push(function () {
        if (state.canvas && !state.rafId && !document.hidden) renderCanvas(performance.now());
      });
    }

    if (!state.visListenerBound) {
      state.visListenerBound = true;
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
          if (state.rafId) { cancelAnimationFrame(state.rafId); state.rafId = 0; }
        } else if (state.canvas && document.body.contains(state.canvas)) {
          startLoop();
        }
      });
    }

    // Render initial frame immediately & start 60fps loop
    renderCanvas(performance.now());
    startLoop();
  }

  // ── Public API (`window.PVStreet`) ──────────────────────────────────────
  function setSearchQuery(q) {
    state.searchQuery = String(q || '').trim();
    recomputeSearchMatches();
    syncOverlayPills();
    return Array.from(state.searchMatches);
  }

  function flyToSite(siteId, openDrawer) {
    if (!state.layout || !state.layout.lotBySiteId[siteId]) return false;
    selectSite(openDrawer !== false ? siteId : state.selectedSiteId, true);
    if (openDrawer === false) {
      var lot = state.layout.lotBySiteId[siteId];
      flyToWorld(lot.x, lot.y, 1.18);
    }
    return true;
  }

  function flyToSearchMatch() {
    if (!state.searchMatches.size || !state.layout) return false;
    // Fly to highest-ranked matching site
    for (var i = 0; i < state.layout.lots.length; i++) {
      var lot = state.layout.lots[i];
      if (state.searchMatches.has(lot.siteId)) {
        selectSite(lot.siteId, true);
        return true;
      }
    }
    return false;
  }

  function setHour(hr) {
    state.playing24h = false;
    if (hr == null) {
      state.manualHour = null;
    } else {
      state.manualHour = clamp(Number(hr), 0, 23.99);
      state.playbackHour = state.manualHour;
    }
    syncClockAndTickerUI();
  }

  window.PVStreet = {
    render: render,
    stop: stopLoop,
    closeMenus: function () { /* handled by drawer */ },
    setSearchQuery: setSearchQuery,
    flyToSite: flyToSite,
    flyToSearchMatch: flyToSearchMatch,
    selectSite: selectSite,
    jumpToDistrict: jumpToDistrict,
    setHour: setHour,
    resolveArchetype: resolveArchetype,
    buildingUrl: buildingUrl,
    getLayout: function () { return state.layout; },
  };
})();
