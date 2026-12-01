/**
 * Concept C: 3D Tactile Clay Isometric "Site Street / 经营街区" renderer.
 * Plain vanilla JS (zero dependencies), full Light & Dark mode support,
 * responsive 1 / 2–6 / 7+ multi-site adaptation, building style picker,
 * data-driven friction pills, bot-shield guard overlays, and 15-second
 * real-data time-lapse playback with golden avenue particles.
 */
(function () {
  var THEME_STORAGE_KEY = 'pvuv.buildingThemes';
  var ASSET_BASE = '/assets/tycoon/';
  var ARCHETYPES = ['starter', 'tool', 'game', 'content', 'flagship'];

  var ARCHETYPE_META = {
    starter:  { img: 'building-starter.webp',  label: 'Starter' },
    tool:     { img: 'building-tool.webp',     label: 'Tool Studio' },
    game:     { img: 'building-game.webp',     label: 'Arcade' },
    content:  { img: 'building-content.webp',  label: 'Atelier' },
    flagship: { img: 'building-flagship.webp', label: 'Flagship' },
  };

  var GUARD_IMG = ASSET_BASE + 'prop-bot-shield.webp';
  var TIMELAPSE_MS = 15000;
  var SLOTS = 24;

  // Runtime state for playback & live DOM updates
  var state = {
    host: null,
    ctx: null,
    sites: [],
    heroSites: [],
    streetMap: new Map(),
    streetData: null,
    playing: false,
    slot: -1, // -1 = live/period summary; 0..23 = scrubbed/playing hour slot
    rafId: 0,
    startPerf: 0,
    lastSlotEmitted: -1,
    tickerTimer: 0,
    tickerIndex: 0,
    tickerItems: [],
  };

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
    if (!theme || theme === 'auto') delete map[siteId];
    else if (ARCHETYPES.indexOf(theme) >= 0) map[siteId] = theme;
    try { localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(map)); } catch (e) { /* ignore */ }
  }

  function resolveArchetype(siteId, fallback) {
    var map = readThemes();
    var pick = map[siteId];
    if (pick && ARCHETYPE_META[pick]) return pick;
    return ARCHETYPE_META[fallback] ? fallback : 'starter';
  }

  function buildingUrl(arch) {
    var m = ARCHETYPE_META[arch] || ARCHETYPE_META.starter;
    return ASSET_BASE + m.img;
  }

  function gradeCssClass(g) {
    if (!g || g === '–') return '';
    return 'grade-' + String(g).replace('+', 'plus');
  }

  function isZh() {
    return (window.PVI18N && window.PVI18N.lang === 'zh') || document.documentElement.lang === 'zh';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function t(s) {
    return window.PVI18N ? window.PVI18N.t(s) : s;
  }

  function te(s) { return esc(t(s)); }
  function fmt(n) { return n == null ? '–' : Number(n).toLocaleString('en-US'); }
  function money(v) {
    if (v == null || !Number.isFinite(Number(v))) return '$0';
    var n = Number(v);
    return '$' + (n >= 100 ? Math.round(n).toLocaleString('en-US') : n.toFixed(2).replace(/\.00$/, ''));
  }

  function periodLabelText(periodToken) {
    var map = {
      today: 'Today',
      '24h': 'Last 24 hours',
      '7d': 'Last 7 days',
      '30d': 'Last 30 days',
      '90d': 'Last 90 days',
      yesterday: 'Yesterday',
      this_week: 'This week',
      last_week: 'Last week',
      this_month: 'This month',
      last_month: 'Last month',
      this_year: 'This year',
    };
    if (periodToken && periodToken.indexOf('custom:') === 0) {
      var parts = periodToken.split(':');
      return parts[1] + ' → ' + parts[2];
    }
    return t(map[periodToken] || 'Today');
  }

  // ── SVG Ceramic Baseplate & Cobblestone Avenue ──────────────────────────
  function buildDioramaBackdropSvg(isSingle) {
    // Crisp matte-clay isometric baseplate, soft curving cobblestone avenue,
    // architectural miniature trees & sleek streetlamps (CSS variables adapt Light/Dark).
    var stones = '';
    var count = isSingle ? 14 : 24;
    for (var i = 0; i < count; i++) {
      var u = (i + 0.5) / count;
      var x = 80 + u * 840;
      var curveY = 304 - Math.sin(u * Math.PI) * (isSingle ? 22 : 42);
      var rot = (Math.cos(u * Math.PI) * (isSingle ? -8 : -14)).toFixed(1);
      stones += '<rect x="' + (x - 14).toFixed(1) + '" y="' + (curveY - 7).toFixed(1)
        + '" width="28" height="14" rx="4" fill="var(--st-road-stone)" stroke="var(--st-road-line)" stroke-width="1" transform="rotate(' + rot + ' ' + x.toFixed(1) + ' ' + curveY.toFixed(1) + ')"/>';
      stones += '<rect x="' + (x - 10).toFixed(1) + '" y="' + (curveY + 9).toFixed(1)
        + '" width="22" height="11" rx="3.5" fill="var(--st-road-stone)" opacity="0.82" stroke="var(--st-road-line)" stroke-width="0.9" transform="rotate(' + rot + ' ' + x.toFixed(1) + ' ' + (curveY + 14).toFixed(1) + ')"/>';
    }

    // Minimal matte-clay trees & streetlamps placed neatly along the rear rim
    var trees = [
      { cx: 58, cy: 238, r: 22, h: 16 },
      { cx: 92, cy: 256, r: 15, h: 11 },
      { cx: 318, cy: 196, r: 19, h: 14 },
      { cx: 668, cy: 194, r: 20, h: 14 },
      { cx: 936, cy: 244, r: 21, h: 15 },
      { cx: 904, cy: 264, r: 14, h: 10 },
    ];
    if (isSingle) {
      trees = [
        { cx: 74, cy: 230, r: 23, h: 16 },
        { cx: 112, cy: 252, r: 15, h: 10 },
        { cx: 432, cy: 228, r: 20, h: 14 },
        { cx: 468, cy: 250, r: 14, h: 10 },
      ];
    }
    var treesSvg = trees.map(function (tr) {
      return '<g opacity="0.94">'
        + '<ellipse cx="' + tr.cx + '" cy="' + (tr.cy + tr.h + 5) + '" rx="' + (tr.r * 0.85).toFixed(1) + '" ry="6" fill="var(--st-ground-shadow)" opacity="0.45"/>'
        + '<rect x="' + (tr.cx - 3.5) + '" y="' + tr.cy + '" width="7" height="' + (tr.h + 5) + '" rx="3" fill="var(--st-trunk)"/>'
        + '<circle cx="' + tr.cx + '" cy="' + (tr.cy - 2) + '" r="' + tr.r + '" fill="var(--st-tree-a)"/>'
        + '<circle cx="' + (tr.cx - tr.r * 0.25).toFixed(1) + '" cy="' + (tr.cy - tr.r * 0.3).toFixed(1) + '" r="' + (tr.r * 0.62).toFixed(1) + '" fill="var(--st-tree-c)" opacity="0.72"/>'
        + '</g>';
    }).join('');

    var lamps = isSingle ? [168, 386] : [142, 496, 854];
    var lampsSvg = lamps.map(function (lx) {
      var u = (lx - 80) / 840;
      var ly = 282 - Math.sin(Math.max(0.05, Math.min(0.95, u)) * Math.PI) * (isSingle ? 18 : 38);
      return '<g>'
        + '<circle cx="' + lx + '" cy="' + (ly - 30) + '" r="18" fill="var(--st-lamp-glow)"/>'
        + '<rect x="' + (lx - 1.8) + '" y="' + (ly - 28) + '" width="3.6" height="30" rx="1.8" fill="var(--st-lamp-post)"/>'
        + '<circle cx="' + lx + '" cy="' + (ly - 30) + '" r="4.5" fill="#fde68a" stroke="var(--st-lamp-post)" stroke-width="1.2"/>'
        + '</g>';
    }).join('');

    var roadPath = isSingle
      ? 'M 42,314 Q 260,280 510,308 L 510,338 Q 260,310 42,342 Z'
      : 'M 40,322 Q 500,248 960,322 L 960,354 Q 500,280 40,354 Z';

    var basePlate = isSingle
      ? '<rect x="18" y="182" width="510" height="196" rx="44" fill="var(--st-base-edge)"/>'
        + '<rect x="18" y="168" width="510" height="194" rx="44" fill="var(--st-base-rim)"/>'
        + '<rect x="28" y="176" width="490" height="178" rx="38" fill="var(--st-base-top)"/>'
      : '<path d="M 36,246 Q 36,184 114,180 L 886,180 Q 964,184 964,246 L 964,336 Q 964,386 894,390 L 106,390 Q 36,386 36,336 Z" fill="var(--st-base-edge)"/>'
        + '<path d="M 36,232 Q 36,170 114,166 L 886,166 Q 964,170 964,232 L 964,320 Q 964,370 894,374 L 106,374 Q 36,370 36,320 Z" fill="var(--st-base-rim)"/>'
        + '<path d="M 48,234 Q 48,180 120,176 L 880,176 Q 952,180 952,234 L 952,314 Q 952,358 886,362 L 114,362 Q 48,358 48,314 Z" fill="var(--st-base-top)"/>';

    return '<svg viewBox="0 0 1000 410" preserveAspectRatio="none" aria-hidden="true">'
      + basePlate
      + '<path d="' + roadPath + '" fill="var(--st-road-base)"/>'
      + stones
      + treesSvg
      + lampsSvg
      + '</svg>';
  }

  function buildStarsSvg() {
    var pts = [
      [8, 12, 1.5], [16, 28, 1], [27, 9, 1.2], [41, 19, 1.6], [56, 8, 1.1],
      [69, 23, 1.5], [82, 11, 1.2], [92, 26, 1.4], [12, 42, 0.9], [77, 36, 1],
    ];
    return '<svg viewBox="0 0 100 60" preserveAspectRatio="none" width="100%" height="100%" aria-hidden="true">'
      + pts.map(function (p) {
        return '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="' + (p[2] * 0.22).toFixed(2) + '" fill="#cbd5e1" opacity="0.42"/>';
      }).join('')
      + '</svg>';
  }

  // ── Friction Pill Text & Link ───────────────────────────────────────────
  function buildFrictionPill(site, st) {
    if (!st || !st.friction_count) return '';
    var fb = st.friction_breakdown || {};
    var uxIssues = (fb.rage || 0) + (fb.dead || 0) + (fb.errors || 0) + (fb.quick_backs || 0);
    var hits404 = fb.hits_404 || 0;
    var label;
    var targetHash = '#friction';
    if (uxIssues > 0) {
      label = isZh()
        ? (uxIssues + ' 处体验摩擦')
        : (uxIssues + (uxIssues === 1 ? ' UX friction' : ' UX frictions'));
    } else {
      label = isZh()
        ? (hits404 + ' 个 404')
        : (hits404 + ' 404 hit' + (hits404 === 1 ? '' : 's'));
      targetHash = '#friction';
    }
    var tipParts = [];
    if (fb.errors) tipParts.push(fb.errors + ' ' + t('JS errors'));
    if (fb.rage) tipParts.push(fb.rage + ' ' + t('rage clicks'));
    if (fb.dead) tipParts.push(fb.dead + ' ' + t('dead clicks'));
    if (fb.quick_backs) tipParts.push(fb.quick_backs + ' ' + t('quick backs'));
    if (hits404) tipParts.push(hits404 + ' 404');
    var tip = tipParts.join(' · ') + ' — ' + t('Click to inspect Friction diagnostics');
    return '<a class="roof-pill" href="/site.html?id=' + encodeURIComponent(site.site_id) + targetHash + '" title="' + esc(tip) + '" data-stop-nav="1">'
      + '<span class="roof-pill-ico">!</span><span>' + esc(label) + '</span></a>';
  }

  // ── Card `⋯` Menu with Building Theme Picker ────────────────────────────
  function buildShopMenuHtml(site, st) {
    var savedThemes = readThemes();
    var currentCustom = savedThemes[site.site_id] || 'auto';
    var opts = ['auto'].concat(ARCHETYPES).map(function (key) {
      var active = currentCustom === key ? ' active' : '';
      if (key === 'auto') {
        return '<button type="button" class="theme-opt' + active + '" data-theme-site="' + esc(site.site_id) + '" data-theme-val="auto">'
          + '<span class="theme-opt-auto">A</span><span>' + te('Auto') + '</span></button>';
      }
      var m = ARCHETYPE_META[key];
      return '<button type="button" class="theme-opt' + active + '" data-theme-site="' + esc(site.site_id) + '" data-theme-val="' + key + '">'
        + '<img src="' + buildingUrl(key) + '" alt="" decoding="async"><span>' + te(m.label) + '</span></button>';
    }).join('');

    return '<div class="menu-wrap" data-stop-nav="1">'
      + '<button type="button" class="shop-more-btn" data-st-menu="' + esc(site.site_id) + '" aria-label="' + te('Site actions') + '" title="' + te('Site actions') + '">⋯</button>'
      + '<div class="menu-pop" id="stmenu-' + esc(site.site_id) + '" hidden>'
      + '<div class="theme-pick-label">' + te('Storefront style') + '</div>'
      + '<div class="theme-pick-grid">' + opts + '</div>'
      + '<div class="menu-sep"></div>'
      + '<button type="button" class="menu-item" data-st-act="embed" data-id="' + esc(site.site_id) + '">&lt;/&gt; <span>' + te('Embed code') + '</span></button>'
      + '<button type="button" class="menu-item" data-st-act="share" data-id="' + esc(site.site_id) + '"><span>' + te('Share link') + '</span></button>'
      + '<button type="button" class="menu-item" data-st-act="settings" data-id="' + esc(site.site_id) + '"><span>' + te('Settings') + '</span></button>'
      + '<div class="menu-sep"></div>'
      + '<button type="button" class="menu-item danger" data-st-act="trash" data-id="' + esc(site.site_id) + '"><span>' + te('Move to recycle bin') + '</span></button>'
      + '</div></div>';
  }

  // ── Storefront Plot HTML (Hero Avenue & Single Showcase) ────────────────
  function buildShopPlotHtml(site, st, opts) {
    var isSingle = opts && opts.single;
    var lv = st ? st.level : 1;
    var arch = resolveArchetype(site.site_id, st ? st.archetype_default : 'starter');
    var uv = st ? st.visitors : null;
    var hs = st ? st.human_share : null;
    var hsCls = hs == null ? '' : hs >= 85 ? 'shop-hs-good' : hs >= 60 ? 'shop-hs-warn' : 'shop-hs-bad';
    var barCls = hs == null ? 'idle' : hs >= 85 ? 'good' : hs >= 60 ? 'warn' : 'bad';
    var barPct = hs == null ? 18 : Math.max(6, Math.min(100, Math.round(hs)));
    var blocked = st ? (st.blocked_bots || 0) : 0;
    var uvText = uv == null ? '…' : ((state.streetData && state.streetData.uv_approx ? '≈' : '') + fmt(uv));
    var hsText = st ? (hs == null ? '–' : Math.round(hs) + '%') : '…';

    var guardHtml = '';
    if (blocked > 0) {
      var guardTip = isZh()
        ? ('已拦截 ' + fmt(blocked) + ' 次机器人/爬虫访问')
        : ('Blocked ' + fmt(blocked) + ' bot & crawler hits');
      guardHtml = '<div class="bot-guard-wrap" data-guard-site="' + esc(site.site_id) + '" data-stop-nav="1" title="' + esc(guardTip) + '">'
        + '<div class="bot-guard-pulse"></div>'
        + '<img class="bot-guard-img" src="' + GUARD_IMG + '" alt="" loading="lazy">'
        + '<div class="bot-guard-tip">' + esc(guardTip) + '</div>'
        + '</div>';
    }

    var badges = [];
    if (st && st.revenue_total > 0) {
      badges.push('<span class="shop-mini-badge rev">' + esc(money(st.revenue_total)) + (st.rpv > 0 ? ' · RPV ' + esc(money(st.rpv)) : '') + '</span>');
    }
    if (st && st.goals_count > 0) {
      badges.push('<span class="shop-mini-badge goal">' + fmt(st.goals_count) + ' ' + te('goals') + '</span>');
    }
    if (st && st.business_grade && st.business_grade !== '–') {
      badges.push('<span class="shop-mini-badge grade ' + gradeCssClass(st.business_grade) + '">' + te('Grade') + ' ' + esc(st.business_grade) + '</span>');
    }

    return '<div class="shop-plot lv-' + lv + (isSingle ? ' hero-single' : '') + '" data-site-id="' + esc(site.site_id) + '" tabindex="0" role="link" aria-label="' + esc(site.name) + '">'
      + '<div class="shop-visual">'
      + buildFrictionPill(site, st)
      + '<div class="tl-pop" data-tl-pop="' + esc(site.site_id) + '"></div>'
      + '<div class="shop-glow"></div>'
      + '<div class="shop-ground-shadow"></div>'
      + '<div class="shop-building-wrap">'
      + '<img class="shop-building" src="' + buildingUrl(arch) + '" alt="' + esc(site.name) + '" decoding="async">'
      + '</div>'
      + guardHtml
      + '</div>'
      + '<div class="shop-card">'
      + '<div class="shop-card-head">'
      + '<div class="shop-card-name-row">'
      + '<span class="shop-name" title="' + esc(site.name) + '">' + esc(site.name) + '</span>'
      + '<span class="shop-lv">· Lv.' + lv + '</span>'
      + '</div>'
      + buildShopMenuHtml(site, st)
      + '</div>'
      + '<div class="shop-metrics-line">'
      + '<span><b>' + uvText + '</b> ' + te('Visitors') + '</span>'
      + '<span class="' + hsCls + '">' + hsText + '</span>'
      + '</div>'
      + '<div class="shop-health-track" title="' + te('Human share') + ': ' + hsText + '">'
      + '<div class="shop-health-fill ' + barCls + '" style="width:' + barPct + '%"></div>'
      + '</div>'
      + (badges.length ? '<div class="shop-badges">' + badges.join('') + '</div>' : '')
      + '</div>'
      + '</div>';
  }

  // ── Single-Site Side "Daily Briefing" Digest Card ───────────────────────
  function buildSingleDigestCard(site, st) {
    var lvInfo = st && st.level_info ? st.level_info : { level: 1, min: 0, next: 30, progress_pct: 0, remaining: 30, title_en: 'Starter Kiosk', title_zh: '初创小铺' };
    var sub = (st && st.sub_scores) || {};
    var subItems = [
      { k: 'Human quality', v: sub.human_quality, col: '#10b981' },
      { k: 'Friction-free UX', v: sub.ux_health, col: '#3b82f6' },
      { k: 'Speed / Vitals', v: sub.speed_vitals, col: '#06b6d4' },
      { k: 'Engagement', v: sub.engagement, col: '#6366f1' },
    ];

    var bullets = [];
    if (st && st.top_source) {
      var srcLbl = st.top_source === '(direct)' ? t('Direct') : st.top_source;
      bullets.push({
        col: '#10b981',
        txt: isZh()
          ? ('主要来源：' + srcLbl + '（贡献 ' + fmt(st.top_source_visitors) + ' 访客）')
          : ('Top acquisition source: ' + srcLbl + ' (' + fmt(st.top_source_visitors) + ' visitors)'),
      });
    } else {
      bullets.push({
        col: '#10b981',
        txt: isZh() ? '门店已就绪，正在等待本期访客到来。' : 'Storefront is live and listening for visitors in this window.',
      });
    }

    if (st && st.friction_count > 0) {
      bullets.push({
        col: '#f59e0b',
        txt: isZh()
          ? ('检测到 ' + st.friction_count + ' 处体验摩擦 / 404，点击屋顶气泡直达诊断。')
          : (st.friction_count + ' UX friction / 404 signal(s) detected — click the roof pill to diagnose.'),
      });
    } else {
      bullets.push({
        col: '#3b82f6',
        txt: isZh() ? '本期零体验摩擦、零 JS 报错，访问体验顺畅。' : 'Zero UX friction and zero JS errors recorded in this period.',
      });
    }

    if (st && st.blocked_bots > 0) {
      bullets.push({
        col: '#06b6d4',
        txt: isZh()
          ? ('防作弊卫士已识别并拦截 ' + fmt(st.blocked_bots) + ' 次机器人/爬虫请求。')
          : ('Security guard intercepted ' + fmt(st.blocked_bots) + ' bot & crawler hits.'),
      });
    } else {
      bullets.push({
        col: '#6366f1',
        txt: lvInfo.next
          ? (isZh()
            ? ('距离 Lv.' + (lvInfo.level + 1) + ' 还差 ' + fmt(lvInfo.remaining) + ' 位访客（进度 ' + lvInfo.progress_pct + '%）。')
            : (fmt(lvInfo.remaining) + ' more visitors to unlock Lv.' + (lvInfo.level + 1) + ' (' + lvInfo.progress_pct + '%).'))
          : (isZh() ? '已解锁 Lv.5 地标旗舰店里程碑！' : 'Lv.5 Flagship Landmark milestone unlocked!'),
      });
    }

    return '<div class="single-digest-card">'
      + '<div class="single-digest-head">'
      + '<h3>' + te('Daily business briefing') + '</h3>'
      + '<span class="tag info">Lv.' + lvInfo.level + ' · ' + esc(isZh() ? lvInfo.title_zh : lvInfo.title_en) + '</span>'
      + '</div>'
      + '<div class="single-subscores">'
      + subItems.map(function (it) {
        var val = it.v == null ? '–' : it.v;
        var w = it.v == null ? 0 : Math.max(4, Math.min(100, it.v));
        return '<div class="single-sub-item">'
          + '<div class="single-sub-top"><span>' + te(it.k) + '</span><b>' + val + '</b></div>'
          + '<div class="single-sub-bar"><i style="width:' + w + '%;background:' + it.col + '"></i></div>'
          + '</div>';
      }).join('')
      + '</div>'
      + '<ul class="single-digest-list">'
      + bullets.map(function (b) {
        return '<li><span class="single-dot" style="background:' + b.col + '"></span><span>' + esc(b.txt) + '</span></li>';
      }).join('')
      + '</ul>'
      + '<div style="margin-top:14px;display:flex;gap:8px;flex-wrap:wrap">'
      + '<a class="btn sm primary" href="/site.html?id=' + encodeURIComponent(site.site_id) + '">' + te('Open full dashboard') + ' →</a>'
      + (st && st.friction_count > 0
        ? '<a class="btn sm" href="/site.html?id=' + encodeURIComponent(site.site_id) + '#friction">' + te('Inspect friction') + '</a>'
        : '')
      + '</div>'
      + '</div>';
  }

  // ── District Grid Card (Sites #7+) ──────────────────────────────────────
  function buildDistrictCardHtml(site, st) {
    var lv = st ? st.level : 1;
    var arch = resolveArchetype(site.site_id, st ? st.archetype_default : 'starter');
    var uv = st ? st.visitors : null;
    var hs = st ? st.human_share : null;
    var hsCls = hs == null ? '' : hs >= 85 ? 'shop-hs-good' : hs >= 60 ? 'shop-hs-warn' : 'shop-hs-bad';
    var barCls = hs == null ? 'idle' : hs >= 85 ? 'good' : hs >= 60 ? 'warn' : 'bad';
    var barPct = hs == null ? 18 : Math.max(6, Math.min(100, Math.round(hs)));
    var blocked = st ? (st.blocked_bots || 0) : 0;
    var uvText = uv == null ? '…' : fmt(uv);
    var hsText = st ? (hs == null ? '–' : Math.round(hs) + '%') : '…';

    var fricBadge = '';
    if (st && st.friction_count > 0) {
      var lbl = isZh() ? (st.friction_count + ' 摩擦') : (st.friction_count + ' friction');
      fricBadge = '<a class="district-fric-pill" href="/site.html?id=' + encodeURIComponent(site.site_id) + '#friction" data-stop-nav="1">! ' + esc(lbl) + '</a>';
    }

    return '<div class="district-card" data-site-id="' + esc(site.site_id) + '" tabindex="0" role="link" aria-label="' + esc(site.name) + '">'
      + '<div class="district-thumb">'
      + '<img class="d-bldg" src="' + buildingUrl(arch) + '" alt="" loading="lazy">'
      + (blocked > 0 ? '<img class="d-guard" src="' + GUARD_IMG + '" alt="" loading="lazy" title="' + esc(isZh() ? ('拦截 ' + fmt(blocked) + ' 次机器人') : ('Blocked ' + fmt(blocked) + ' bots')) + '">' : '')
      + '</div>'
      + '<div class="district-body">'
      + '<div class="shop-card-head">'
      + '<div class="shop-card-name-row"><span class="shop-name">' + esc(site.name) + '</span><span class="shop-lv">· Lv.' + lv + '</span></div>'
      + buildShopMenuHtml(site, st)
      + '</div>'
      + '<div class="shop-metrics-line">'
      + '<span><b>' + uvText + '</b> ' + te('Visitors') + '</span>'
      + '<span class="' + hsCls + '">' + hsText + '</span>'
      + '</div>'
      + '<div class="shop-health-track"><div class="shop-health-fill ' + barCls + '" style="width:' + barPct + '%"></div></div>'
      + '<div class="shop-badges">'
      + fricBadge
      + (st && st.revenue_total > 0 ? '<span class="shop-mini-badge rev">' + esc(money(st.revenue_total)) + '</span>' : '')
      + (st && st.goals_count > 0 ? '<span class="shop-mini-badge goal">' + fmt(st.goals_count) + ' ' + te('goals') + '</span>' : '')
      + (st && st.business_grade && st.business_grade !== '–' ? '<span class="shop-mini-badge grade ' + gradeCssClass(st.business_grade) + '">' + esc(st.business_grade) + '</span>' : '')
      + '</div>'
      + '</div>'
      + '</div>';
  }

  // ── Live Business Highlight Ticker ──────────────────────────────────────
  function buildLiveTickerMessages(sites, streetMap) {
    var msgs = [];
    var zh = isZh();

    // Top visitor site
    var rankedByUv = sites.slice().sort(function (a, b) {
      var sa = streetMap.get(a.site_id);
      var sb = streetMap.get(b.site_id);
      return ((sb && sb.visitors) || 0) - ((sa && sa.visitors) || 0);
    });
    var topSite = rankedByUv[0];
    var topSt = topSite && streetMap.get(topSite.site_id);
    if (topSite && topSt && topSt.visitors > 0) {
      var src = topSt.top_source && topSt.top_source !== '(direct)' ? topSt.top_source : null;
      if (zh) {
        msgs.push(topSite.name + ' 领跑街区客流（' + fmt(topSt.visitors) + ' 访客' + (src ? '，主力来源 ' + src : '') + '）');
      } else {
        msgs.push(topSite.name + ' leads the street with ' + fmt(topSt.visitors) + ' visitors' + (src ? ' (top: ' + src + ')' : ''));
      }
    }

    // Bot interception highlight
    var topBotSite = sites.slice().sort(function (a, b) {
      var sa = streetMap.get(a.site_id);
      var sb = streetMap.get(b.site_id);
      return ((sb && sb.blocked_bots) || 0) - ((sa && sa.blocked_bots) || 0);
    })[0];
    var botSt = topBotSite && streetMap.get(topBotSite.site_id);
    if (topBotSite && botSt && botSt.blocked_bots > 0) {
      msgs.push(zh
        ? (topBotSite.name + ' 防作弊卫士拦截 ' + fmt(botSt.blocked_bots) + ' 次异常爬虫访问')
        : (topBotSite.name + ' blocked ' + fmt(botSt.blocked_bots) + ' bot & crawler hits'));
    }

    // Friction alert highlight
    var fricSite = sites.find(function (s) {
      var st = streetMap.get(s.site_id);
      return st && st.friction_count > 0;
    });
    if (fricSite) {
      var fst = streetMap.get(fricSite.site_id);
      msgs.push(zh
        ? (fricSite.name + ' 发现 ' + fst.friction_count + ' 处体验摩擦待排查')
        : (fricSite.name + ' flagged ' + fst.friction_count + ' UX friction signal(s) to inspect'));
    }

    // Revenue / Goal highlight
    var revSite = sites.find(function (s) {
      var st = streetMap.get(s.site_id);
      return st && (st.revenue_total > 0 || st.goals_count > 0);
    });
    if (revSite) {
      var rst = streetMap.get(revSite.site_id);
      if (rst.revenue_total > 0) {
        msgs.push(zh
          ? (revSite.name + ' 本期已达成 ' + money(rst.revenue_total) + ' 收入')
          : (revSite.name + ' generated ' + money(rst.revenue_total) + ' in attributed revenue'));
      } else {
        msgs.push(zh
          ? (revSite.name + ' 达成 ' + fmt(rst.goals_count) + ' 次目标转化')
          : (revSite.name + ' recorded ' + fmt(rst.goals_count) + ' goal conversions'));
      }
    }

    if (!msgs.length) {
      msgs.push(zh
        ? '街区实况已连接 · 点击「15s 客流快进」可回放各小时客流动线'
        : 'Street live feed active · press 15s Time-Lapse to replay hourly visitor flow');
    }

    // Combine first 2 concise highlights with a clean middle dot just like mockup
    if (msgs.length >= 2) {
      return [msgs[0] + ' · ' + msgs[1]].concat(msgs.slice(2));
    }
    return msgs;
  }

  // ── Time-Lapse Particle Emitter & Frame Application ─────────────────────
  function emitParticlesForShop(siteId, count) {
    var host = state.host;
    if (!host || count <= 0) return;
    var stage = host.querySelector('.street-diorama');
    var layer = host.querySelector('.street-particles');
    var plot = host.querySelector('.shop-plot[data-site-id="' + CSS.escape(siteId) + '"]');
    if (!stage || !layer || !plot) return;

    var sRect = stage.getBoundingClientRect();
    var pRect = plot.getBoundingClientRect();
    if (!sRect.width || !pRect.width) return;

    var targetX = pRect.left - sRect.left + pRect.width * 0.5;
    var targetY = pRect.top - sRect.top + Math.min(pRect.height * 0.48, 155);
    var startYBase = sRect.height * 0.72;

    var n = Math.min(6, Math.max(1, count));
    for (var i = 0; i < n; i++) {
      (function (idx) {
        var fromLeft = (idx % 2 === 0);
        var startX = fromLeft ? Math.max(24, targetX - 150 - Math.random() * 90) : Math.min(sRect.width - 24, targetX + 150 + Math.random() * 90);
        var startY = startYBase + (Math.random() - 0.5) * 18;
        var midX = (startX + targetX) * 0.5 + (Math.random() - 0.5) * 28;
        var midY = Math.min(startY, targetY) + 22;

        var bead = document.createElement('span');
        bead.className = 'light-bead';
        bead.style.left = '0px';
        bead.style.top = '0px';
        layer.appendChild(bead);

        var delay = idx * 85 + Math.random() * 60;
        var dur = 680 + Math.random() * 240;
        if (bead.animate) {
          var anim = bead.animate([
            { transform: 'translate3d(' + startX.toFixed(1) + 'px,' + startY.toFixed(1) + 'px,0) scale(0.5)', opacity: 0 },
            { transform: 'translate3d(' + midX.toFixed(1) + 'px,' + midY.toFixed(1) + 'px,0) scale(1.1)', opacity: 0.96, offset: 0.52 },
            { transform: 'translate3d(' + targetX.toFixed(1) + 'px,' + targetY.toFixed(1) + 'px,0) scale(0.4)', opacity: 0 },
          ], { duration: dur, delay: delay, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
          anim.onfinish = function () { bead.remove(); };
        } else {
          setTimeout(function () { bead.remove(); }, dur + delay);
        }
      })(i);
    }
  }

  function applyHourSlot(slotIdx, emitBeads) {
    state.slot = slotIdx;
    var host = state.host;
    if (!host) return;

    var labels = (state.streetData && state.streetData.hourly_labels) || [];
    var label = labels[slotIdx] || (String(slotIdx).padStart(2, '0') + ':00');

    // Update scrubber UI
    var range = host.querySelector('#streetScrub');
    if (range && Number(range.value) !== slotIdx && slotIdx >= 0) range.value = String(slotIdx);
    host.querySelectorAll('.scrub-bar').forEach(function (bar, i) {
      bar.classList.toggle('active', i === slotIdx);
    });

    var pill = host.querySelector('#dockLivePill');
    var pillTxt = host.querySelector('#dockLiveText');
    var tickerEl = host.querySelector('#dockTicker');

    if (slotIdx < 0) {
      if (pill) pill.classList.remove('playing');
      if (pillTxt) pillTxt.textContent = t('Live');
      if (tickerEl && state.tickerItems.length) {
        tickerEl.textContent = state.tickerItems[state.tickerIndex % state.tickerItems.length];
      }
      host.querySelectorAll('.shop-plot').forEach(function (el) {
        el.classList.remove('tl-active');
        el.style.removeProperty('--tl-glow');
      });
      host.querySelectorAll('.tl-pop').forEach(function (el) {
        el.classList.remove('show');
        el.textContent = '';
      });
      host.querySelectorAll('.bot-guard-wrap').forEach(function (el) {
        el.classList.remove('spike');
      });
      return;
    }

    if (pill) pill.classList.add('playing');
    if (pillTxt) pillTxt.textContent = label;

    // Determine max hourly visitors across hero sites for clean relative glow normalization
    var maxHrUv = 1;
    state.heroSites.forEach(function (s) {
      var st = state.streetMap.get(s.site_id);
      var hb = st && st.hourly_visitors && st.hourly_visitors[slotIdx];
      if (hb && hb.visitors > maxHrUv) maxHrUv = hb.visitors;
    });

    var hourTotalUv = 0;
    var hourTotalBots = 0;
    var busiestName = '';
    var busiestUv = 0;

    state.sites.forEach(function (s) {
      var st = state.streetMap.get(s.site_id);
      var hb = st && st.hourly_visitors && st.hourly_visitors[slotIdx];
      var uv = hb ? (hb.visitors || 0) : 0;
      var bots = hb ? (hb.bots || 0) : 0;
      hourTotalUv += uv;
      hourTotalBots += bots;
      if (uv > busiestUv) { busiestUv = uv; busiestName = s.name; }
    });

    state.heroSites.forEach(function (s) {
      var st = state.streetMap.get(s.site_id);
      var hb = st && st.hourly_visitors && st.hourly_visitors[slotIdx];
      var uv = hb ? (hb.visitors || 0) : 0;
      var bots = hb ? (hb.bots || 0) : 0;

      var plot = host.querySelector('.shop-plot[data-site-id="' + CSS.escape(s.site_id) + '"]');
      var pop = host.querySelector('.tl-pop[data-tl-pop="' + CSS.escape(s.site_id) + '"]');
      var guard = host.querySelector('.bot-guard-wrap[data-guard-site="' + CSS.escape(s.site_id) + '"]');

      if (plot) {
        if (uv > 0) {
          var intensity = 0.48 + (Math.log1p(uv) / Math.log1p(maxHrUv)) * 0.52;
          plot.classList.add('tl-active');
          plot.style.setProperty('--tl-glow', intensity.toFixed(2));
        } else {
          plot.classList.remove('tl-active');
          plot.style.removeProperty('--tl-glow');
        }
      }
      if (pop) {
        if (uv > 0) {
          pop.textContent = '+' + fmt(uv);
          pop.classList.add('show');
        } else {
          pop.classList.remove('show');
        }
      }
      if (guard) {
        guard.classList.toggle('spike', bots > 0);
      }

      if (emitBeads && uv > 0) {
        // Logarithmic particle scaling: 5 visitors -> 2 beads, 50,000 visitors -> 6 beads
        var beadCount = Math.min(6, Math.max(1, Math.round(Math.log1p(uv) * 1.15)));
        emitParticlesForShop(s.site_id, beadCount);
      }
    });

    if (tickerEl) {
      if (isZh()) {
        if (hourTotalUv > 0 || hourTotalBots > 0) {
          tickerEl.textContent = label + ' 时段：街区迎来 ' + fmt(hourTotalUv) + ' 访客'
            + (busiestName ? '（' + busiestName + ' 最旺 ' + fmt(busiestUv) + '）' : '')
            + (hourTotalBots > 0 ? ' · 拦截 ' + fmt(hourTotalBots) + ' 次爬虫' : '');
        } else {
          tickerEl.textContent = label + ' 时段：街区静谧休整中，暂无访客入店';
        }
      } else {
        if (hourTotalUv > 0 || hourTotalBots > 0) {
          tickerEl.textContent = label + ': ' + fmt(hourTotalUv) + ' visitor(s)'
            + (busiestName ? ' · busiest: ' + busiestName + ' (' + fmt(busiestUv) + ')' : '')
            + (hourTotalBots > 0 ? ' · ' + fmt(hourTotalBots) + ' bot(s) blocked' : '');
        } else {
          tickerEl.textContent = label + ': quiet hour across the avenue';
        }
      }
    }
  }

  function syncPlayButton() {
    var btn = state.host && state.host.querySelector('#streetPlayBtn');
    if (!btn) return;
    btn.classList.toggle('playing', state.playing);
    btn.innerHTML = state.playing
      ? '<span>⏸</span><span>' + te('Pause') + '</span>'
      : '<span>▶</span><span>' + te('15s Time-Lapse') + '</span>';
  }

  function stopPlayback(resetLive) {
    state.playing = false;
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    syncPlayButton();
    if (resetLive) applyHourSlot(-1, false);
  }

  function startPlayback() {
    if (state.playing) {
      stopPlayback(false);
      return;
    }
    state.playing = true;
    var resumeSlot = state.slot >= 0 && state.slot < SLOTS - 1 ? state.slot : 0;
    state.startPerf = performance.now() - (resumeSlot / SLOTS) * TIMELAPSE_MS;
    state.lastSlotEmitted = -1;
    syncPlayButton();

    function tick(now) {
      if (!state.playing) return;
      var elapsed = now - state.startPerf;
      if (elapsed >= TIMELAPSE_MS) {
        applyHourSlot(SLOTS - 1, false);
        state.playing = false;
        state.rafId = 0;
        syncPlayButton();
        setTimeout(function () {
          if (!state.playing && state.slot === SLOTS - 1) applyHourSlot(-1, false);
        }, 1200);
        return;
      }
      var frac = elapsed / TIMELAPSE_MS;
      var slot = Math.min(SLOTS - 1, Math.floor(frac * SLOTS));
      if (slot !== state.lastSlotEmitted) {
        state.lastSlotEmitted = slot;
        applyHourSlot(slot, true);
      }
      state.rafId = requestAnimationFrame(tick);
    }

    state.rafId = requestAnimationFrame(tick);
  }

  function stopTickerRotation() {
    if (state.tickerTimer) {
      clearInterval(state.tickerTimer);
      state.tickerTimer = 0;
    }
  }

  function closeMenus() {
    if (!state.host) return;
    state.host.querySelectorAll('.menu-pop').forEach(function (m) { m.hidden = true; });
    state.host.querySelectorAll('.menu-open').forEach(function (el) { el.classList.remove('menu-open'); });
  }

  // ── Main Render Entrypoint ──────────────────────────────────────────────
  function render(host, opts) {
    stopPlayback(false);
    stopTickerRotation();
    state.host = host;
    state.ctx = opts;
    state.sites = opts.sites || [];
    state.streetData = opts.streetData || null;
    state.streetMap = new Map();
    if (state.streetData && Array.isArray(state.streetData.sites)) {
      state.streetData.sites.forEach(function (x) { state.streetMap.set(x.site_id, x); });
    }
    state.slot = -1;

    if (!state.sites.length) {
      host.innerHTML = opts.hasAnySites
        ? '<p class="empty">' + te('No matching sites.') + '</p>'
        : '<p class="empty">' + te('No sites yet — use the “＋ New site” button to add one.') + '<br>'
          + te('Just deployed?') + ' <a href="/health.html">' + te('Run the self-check ↗') + '</a></p>';
      return;
    }

    // Aggregate HUD stats across currently visible (filtered) sites
    var totUv = 0, totPv = 0, totHumanPv = 0, totBlocked = 0, totRev = 0;
    var activeGrades = [];
    state.sites.forEach(function (s) {
      var st = state.streetMap.get(s.site_id);
      if (!st) return;
      totUv += st.visitors || 0;
      totPv += st.pageviews || 0;
      totHumanPv += (st.clean_count || 0) + (st.suspect_count || 0);
      totBlocked += st.blocked_bots || 0;
      totRev += st.revenue_total || 0;
      if (st.has_data) activeGrades.push({ v: st.visitors || st.pageviews || 1, score: st.grade_score });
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

    // Layout scaling: 1 site (hero + side digest), 2–6 sites (full avenue), 7+ sites (6 hero + district grid)
    var isSingle = state.sites.length === 1;
    var heroCount = isSingle ? 1 : Math.min(state.sites.length, 6);
    state.heroSites = state.sites.slice(0, heroCount);
    var restSites = state.sites.slice(heroCount);

    // Compute aggregated hourly series for the 24-slot scrubber mini-bars
    var hourlyAgg = Array.from({ length: SLOTS }, function () { return { uv: 0, bots: 0 }; });
    var maxBarUv = 1;
    state.sites.forEach(function (s) {
      var st = state.streetMap.get(s.site_id);
      if (!st || !st.hourly_visitors) return;
      for (var i = 0; i < SLOTS; i++) {
        var b = st.hourly_visitors[i];
        if (!b) continue;
        hourlyAgg[i].uv += b.visitors || 0;
        hourlyAgg[i].bots += b.bots || 0;
      }
    });
    hourlyAgg.forEach(function (b) { if (b.uv > maxBarUv) maxBarUv = b.uv; });

    var labels = (state.streetData && state.streetData.hourly_labels) || Array.from({ length: SLOTS }, function (_, i) {
      return String(i).padStart(2, '0') + ':00';
    });

    // Build HUD bar HTML
    var shopMarkSvg = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
      + '<path d="M4 10.5L6.2 5h11.6L20 10.5" stroke="#2563eb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
      + '<path d="M5 10.5h14v8.2a1.3 1.3 0 0 1-1.3 1.3H6.3A1.3 1.3 0 0 1 5 18.7v-8.2Z" fill="#60a5fa" fill-opacity=".22" stroke="#2563eb" stroke-width="1.8"/>'
      + '<path d="M10 20v-5h4v5" stroke="#2563eb" stroke-width="1.8" stroke-linecap="round"/>'
      + '</svg>';

    var hudHtml = '<div class="street-hud">'
      + '<div class="hud-brand">'
      + '<span class="hud-shop-mark">' + shopMarkSvg + '</span>'
      + '<div class="hud-title-wrap">'
      + '<div class="hud-title">' + te('Site Street') + ' · ' + esc(periodLabelText(opts.period)) + '</div>'
      + '<div class="hud-sub">' + fmt(state.sites.length) + ' ' + te(state.sites.length === 1 ? 'storefront open' : 'storefronts open')
      + (state.streetData && state.streetData.totals && state.streetData.totals.friction_count > 0
        ? ' · ' + fmt(state.streetData.totals.friction_count) + ' ' + te('UX friction signals')
        : '') + '</div>'
      + '</div></div>'
      + '<div class="hud-metrics">'
      + '<div class="hud-pill"><span class="hud-pill-k"><i class="hud-dot visitors"></i>' + te('Visitors') + '</span><span class="hud-pill-v">' + (loaded ? fmt(totUv) : '…') + '</span></div>'
      + '<div class="hud-pill"><span class="hud-pill-k"><i class="hud-dot blocked"></i>' + te('Blocked') + '</span><span class="hud-pill-v">' + (loaded ? fmt(totBlocked) : '…') + '</span></div>'
      + '<div class="hud-pill"><span class="hud-pill-k"><i class="hud-dot health"></i>' + te('Health') + '</span><span class="hud-pill-v">' + (loaded ? aggHs : '…') + '</span></div>'
      + '<div class="hud-pill"><span class="hud-pill-k"><i class="hud-dot grade"></i>' + te('Grade') + '</span><span class="hud-pill-v ' + gradeCssClass(aggGrade) + '">' + (loaded ? esc(aggGrade) : '…') + '</span></div>'
      + (totRev > 0 ? '<div class="hud-pill"><span class="hud-pill-k"><i class="hud-dot revenue"></i>' + te('Revenue') + '</span><span class="hud-pill-v">' + esc(money(totRev)) + '</span></div>' : '')
      + '</div></div>';

    // Diorama body (1 site vs 2-6 hero avenue)
    var dioramaInner = '';
    if (isSingle) {
      var s0 = state.heroSites[0];
      dioramaInner = '<div class="street-single-layout">'
        + buildShopPlotHtml(s0, state.streetMap.get(s0.site_id), { single: true })
        + buildSingleDigestCard(s0, state.streetMap.get(s0.site_id))
        + '</div>';
    } else {
      dioramaInner = '<div class="avenue-row" data-count="' + state.heroSites.length + '" style="--avenue-cols:' + state.heroSites.length + '">'
        + state.heroSites.map(function (s) {
          return buildShopPlotHtml(s, state.streetMap.get(s.site_id), { single: false });
        }).join('')
        + '</div>';
    }

    // Bottom Dock: 实况 Ticker + 15s Time-Lapse + Interactive Scrubber
    state.tickerItems = buildLiveTickerMessages(state.sites, state.streetMap);
    state.tickerIndex = 0;

    var scrubBarsHtml = hourlyAgg.map(function (b, idx) {
      var hPct = b.uv > 0 ? Math.max(18, Math.round((Math.log1p(b.uv) / Math.log1p(maxBarUv)) * 100)) : 12;
      return '<div class="scrub-bar' + (b.bots > 0 ? ' has-bot' : '') + '" data-scrub-slot="' + idx + '" style="height:' + hPct + '%" title="' + esc(labels[idx] + ': ' + fmt(b.uv) + ' ' + t('Visitors')) + '"></div>';
    }).join('');

    var dockHtml = '<div class="street-dock-wrap">'
      + '<div class="street-dock">'
      + '<span class="dock-live-pill" id="dockLivePill"><span class="dock-live-dot"></span><span id="dockLiveText">' + te('Live') + '</span></span>'
      + '<div class="dock-ticker" id="dockTicker" title="' + esc(state.tickerItems[0] || '') + '">' + esc(state.tickerItems[0] || '') + '</div>'
      + '<button type="button" class="dock-play-btn" id="streetPlayBtn"><span>▶</span><span>' + te('15s Time-Lapse') + '</span></button>'
      + '</div>'
      + '<div class="dock-scrubber">'
      + '<span class="scrub-label">' + esc(labels[0]) + '</span>'
      + '<div class="scrub-track-wrap">'
      + '<div class="scrub-bars">' + scrubBarsHtml + '</div>'
      + '<input type="range" class="scrub-range" id="streetScrub" min="0" max="23" step="1" value="0" aria-label="' + te('Time-lapse hour scrubber') + '">'
      + '</div>'
      + '<span class="scrub-label">' + esc(labels[SLOTS - 1]) + '</span>'
      + '</div>'
      + '</div>';

    // District Grid for 7+ sites
    var districtHtml = '';
    if (restSites.length > 0) {
      districtHtml = '<div class="street-district">'
        + '<div class="district-head">'
        + '<h3>' + te('Extended district') + ' (' + restSites.length + ')</h3>'
        + '<span class="muted" style="font-size:12px">' + te('Sorted by active view · Click any storefront to open dashboard') + '</span>'
        + '</div>'
        + '<div class="district-grid">'
        + restSites.map(function (s) { return buildDistrictCardHtml(s, state.streetMap.get(s.site_id)); }).join('')
        + '</div></div>';
    }

    host.innerHTML = '<div class="street-stage">'
      + '<div class="street-stars">' + buildStarsSvg() + '</div>'
      + hudHtml
      + '<div class="street-diorama">'
      + '<div class="diorama-svg-layer">' + buildDioramaBackdropSvg(isSingle) + '</div>'
      + '<div class="street-particles"></div>'
      + dioramaInner
      + '</div>'
      + dockHtml
      + '</div>'
      + districtHtml;

    // Bind interactions
    host.querySelectorAll('.shop-plot, .district-card').forEach(function (el) {
      var id = el.dataset.siteId;
      el.addEventListener('click', function (e) {
        if (e.target.closest('[data-stop-nav]')) return;
        location.href = '/site.html?id=' + encodeURIComponent(id);
      });
      el.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && e.target === el) {
          location.href = '/site.html?id=' + encodeURIComponent(id);
        }
      });
    });

    host.querySelectorAll('[data-st-menu]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var pop = document.getElementById('stmenu-' + btn.dataset.stMenu);
        if (!pop) return;
        var wasOpen = !pop.hidden;
        closeMenus();
        if (!wasOpen) {
          pop.hidden = false;
          var holder = btn.closest('.shop-plot, .district-card');
          if (holder) holder.classList.add('menu-open');
        }
      });
    });

    host.querySelectorAll('.theme-opt').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        saveSiteTheme(btn.dataset.themeSite, btn.dataset.themeVal);
        closeMenus();
        render(host, opts);
      });
    });

    host.querySelectorAll('[data-st-act]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        closeMenus();
        if (opts.onAction) opts.onAction(btn.dataset.stAct, btn.dataset.id);
      });
    });

    var playBtn = host.querySelector('#streetPlayBtn');
    if (playBtn) playBtn.addEventListener('click', startPlayback);

    var scrub = host.querySelector('#streetScrub');
    if (scrub) {
      scrub.addEventListener('input', function () {
        stopPlayback(false);
        applyHourSlot(Number(scrub.value), true);
      });
    }
    host.querySelectorAll('[data-scrub-slot]').forEach(function (bar) {
      bar.addEventListener('click', function () {
        stopPlayback(false);
        applyHourSlot(Number(bar.dataset.scrubSlot), true);
      });
    });

    // Subtle rotation through live highlights when multiple exist
    if (state.tickerItems.length > 1) {
      state.tickerTimer = setInterval(function () {
        if (state.playing || state.slot >= 0) return;
        state.tickerIndex = (state.tickerIndex + 1) % state.tickerItems.length;
        var tk = host.querySelector('#dockTicker');
        if (tk) {
          tk.textContent = state.tickerItems[state.tickerIndex];
          tk.title = state.tickerItems[state.tickerIndex];
        }
      }, 6500);
    }
  }

  document.addEventListener('click', closeMenus);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeMenus();
  });

  window.PVStreet = {
    render: render,
    stop: function () { stopPlayback(true); stopTickerRotation(); },
    closeMenus: closeMenus,
    resolveArchetype: resolveArchetype,
    buildingUrl: buildingUrl,
    ARCHETYPE_META: ARCHETYPE_META,
  };
})();
