/**
 * Concept C: Restrained Business Grade pill & Daily Business Briefing drawer for `/site`.
 * Keeps `/site`'s 9-tab deep-analytics workspace crisp & high-density while providing
 * a 1-click executive briefing with 3D building thumbnail, grade, 4 sub-scores,
 * 3 real-data operational bullets, milestone progress, and a jump back to `/sites#street`.
 */
(function () {
  var THEME_STORAGE_KEY = 'pvuv.buildingThemes';
  var ASSET_BASE = '/assets/tycoon/';
  var ARCH_IMG = {
    flagship: 'building-flagship.webp',
    arcade:   'building-game.webp',
    game:     'building-game.webp',
    racing:   'building-racing.webp',
    puzzle:   'building-puzzle.webp',
    chalet:   'building-chalet.webp',
    cinema:   'building-cinema.webp',
    music:    'building-music.webp',
    gallery:  'building-gallery.webp',
    bank:     'building-bank.webp',
    content:  'building-content.webp',
    tool:     'building-tool.webp',
    starter:  'building-starter.webp',
  };
  var GUARD_IMG = ASSET_BASE + 'prop-bot-shield.webp';

  var C = null;
  var cachedBriefing = null;
  var cachedPeriod = null;
  var lastFailed = false;
  var reqSeq = 0;

  function isZh() {
    return (window.PVI18N && window.PVI18N.lang === 'zh') || document.documentElement.lang === 'zh';
  }

  function resolveBuildingUrl(siteId, fallback) {
    var pick = null;
    try {
      var raw = localStorage.getItem(THEME_STORAGE_KEY);
      var parsed = raw ? JSON.parse(raw) : {};
      if (parsed && ARCH_IMG[parsed[siteId]]) pick = parsed[siteId];
    } catch (e) { /* ignore */ }
    var key = pick || (ARCH_IMG[fallback] ? fallback : 'starter');
    return ASSET_BASE + ARCH_IMG[key];
  }

  function gradeTone(g) {
    if (!g || g === '–') return 'idle';
    if (g === 'S' || g === 'A+' || g === 'A') return 'good';
    if (g === 'B') return 'info';
    if (g === 'C') return 'warn';
    return 'bad';
  }

  function updatePill(data) {
    var pill = document.getElementById('gradePill');
    var valEl = document.getElementById('gradePillVal');
    if (!pill || !valEl) return;
    var g = data && data.business_grade ? data.business_grade : '–';
    valEl.textContent = g;
    pill.dataset.tone = gradeTone(g);
    pill.title = isZh()
      ? ('经营评级 ' + g + (data && data.has_data ? '（' + data.grade_score + '/100）· 点击展开每日经营简报' : ' · 点击查看每日经营简报'))
      : ('Business Grade ' + g + (data && data.has_data ? ' (' + data.grade_score + '/100) · Open daily briefing' : ' · Open daily briefing'));
  }

  function renderDrawerBody(d) {
    var pop = document.getElementById('briefPop');
    if (!pop || !C) return;

    if (!d) {
      if (lastFailed) {
        pop.innerHTML = '<div class="brief-head"><b>' + C.te('Daily business briefing') + '</b>'
          + '<button type="button" class="brief-x" id="briefClose" aria-label="Close">×</button></div>'
          + '<p class="muted" style="margin:12px 0;display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
          + '<span>⚠️ ' + C.te('Temporarily busy — click Retry') + '</span>'
          + '<button type="button" class="btn sm" id="briefRetry">' + C.te('Retry') + '</button></p>';
        bindClose();
        var rb = document.getElementById('briefRetry');
        if (rb) rb.addEventListener('click', function () { refresh(); });
        return;
      }
      pop.innerHTML = '<div class="brief-head"><b>' + C.te('Daily business briefing') + '</b>'
        + '<button type="button" class="brief-x" id="briefClose" aria-label="Close">×</button></div>'
        + '<p class="loading" style="margin:12px 0">' + C.te('loading…') + '</p>';
      bindClose();
      return;
    }

    var zh = isZh();
    var lv = d.level_info || { level: 1, title_en: 'Starter Kiosk', title_zh: '初创小铺', min: 0, next: 30, progress_pct: 0, remaining: 30 };
    var sub = d.sub_scores || {};
    var tone = gradeTone(d.business_grade);
    var bldgUrl = resolveBuildingUrl(d.site_id, d.archetype_default);
    var hsText = d.human_share == null ? '–' : Math.round(d.human_share) + '%';

    var vitalsTip = '';
    if (d.vitals_snapshot && d.vitals_snapshot.samples > 0) {
      var parts = [];
      if (d.vitals_snapshot.lcp_p75 != null) parts.push('LCP ' + (d.vitals_snapshot.lcp_p75 / 1000).toFixed(2) + 's');
      if (d.vitals_snapshot.cls_p75 != null) parts.push('CLS ' + Number(d.vitals_snapshot.cls_p75).toFixed(3));
      if (d.vitals_snapshot.inp_p75 != null) parts.push('INP ' + Math.round(d.vitals_snapshot.inp_p75) + 'ms');
      vitalsTip = parts.join(' · ');
    }

    var subItems = [
      { k: 'Human quality', v: sub.human_quality, col: '#10b981', tip: C.t('Human share') + ': ' + hsText },
      { k: 'Friction-free UX', v: sub.ux_health, col: '#3b82f6', tip: (d.friction_summary ? d.friction_summary.total : 0) + ' ' + C.t('UX friction signals') },
      { k: 'Speed / Vitals', v: sub.speed_vitals, col: '#06b6d4', tip: vitalsTip || C.t('No Web Vitals samples yet') },
      { k: 'Engagement', v: sub.engagement, col: '#6366f1', tip: C.fmt(d.goals_count || 0) + ' ' + C.t('goals') },
    ];

    var b = d.bullets || {};
    var hlTxt = b.highlight ? (zh ? b.highlight.detail_zh : b.highlight.detail_en) : '';
    var fixTxt = b.priority_fix ? (zh ? b.priority_fix.detail_zh : b.priority_fix.detail_en) : '';
    var fixSev = b.priority_fix ? b.priority_fix.severity : 'ok';
    var fixHash = b.priority_fix && b.priority_fix.target_hash ? b.priority_fix.target_hash : '#friction';
    var deltaTxt = b.period_delta ? (zh ? b.period_delta.detail_zh : b.period_delta.detail_en) : '';
    var uvDelta = b.period_delta ? b.period_delta.uv_delta_pct : null;
    var deltaBadge = '';
    if (uvDelta != null) {
      var dCls = uvDelta > 0 ? 'up' : uvDelta < 0 ? 'down' : 'flat';
      deltaBadge = '<span class="delta-badge ' + dCls + '">' + (uvDelta > 0 ? '+' : '') + uvDelta + '%</span>';
    }

    var milestoneMeta = lv.next != null
      ? (zh
        ? ('Lv.' + lv.level + ' → Lv.' + (lv.level + 1) + ' · ' + C.fmt(d.visitors) + ' / ' + C.fmt(lv.next) + ' 访客（还差 ' + C.fmt(lv.remaining) + '）')
        : ('Lv.' + lv.level + ' → Lv.' + (lv.level + 1) + ' · ' + C.fmt(d.visitors) + ' / ' + C.fmt(lv.next) + ' visitors (' + C.fmt(lv.remaining) + ' to go)'))
      : (zh ? 'Lv.5 地标旗舰里程碑已达成' : 'Lv.5 Flagship Landmark unlocked');

    pop.innerHTML = '<div class="brief-head">'
      + '<b>' + C.te('Daily business briefing') + '</b>'
      + '<button type="button" class="brief-x" id="briefClose" aria-label="Close">×</button>'
      + '</div>'
      + '<div class="brief-hero">'
      + '<div class="brief-thumb">'
      + '<img class="brief-bldg" src="' + bldgUrl + '" alt="">'
      + (d.blocked_bots > 0 ? '<img class="brief-guard" src="' + GUARD_IMG + '" alt="" title="' + C.esc(zh ? ('拦截 ' + C.fmt(d.blocked_bots) + ' 次机器人') : ('Blocked ' + C.fmt(d.blocked_bots) + ' bots')) + '">' : '')
      + '</div>'
      + '<div class="brief-meta">'
      + '<div class="brief-name">' + C.esc(d.site_name || '') + '</div>'
      + '<div class="brief-lv-row"><span class="tag info">Lv.' + lv.level + ' · ' + C.esc(zh ? lv.title_zh : lv.title_en) + '</span></div>'
      + '<div class="brief-kpi-line">'
      + '<span><b>' + C.fmt(d.visitors) + '</b> ' + C.te('Visitors') + '</span>'
      + '<span>·</span>'
      + '<span>' + C.te('Human') + ' <b>' + hsText + '</b></span>'
      + (d.revenue_total > 0 ? '<span>·</span><span style="color:var(--good-text);font-weight:700">' + C.esc(C.money(d.revenue_total)) + '</span>' : '')
      + '</div>'
      + '</div>'
      + '<div class="brief-grade-box tone-' + tone + '">'
      + '<div class="brief-grade-ltr">' + C.esc(d.business_grade || '–') + '</div>'
      + '<div class="brief-grade-sc">' + (d.has_data ? (d.grade_score + ' / 100') : C.te('No data')) + '</div>'
      + '</div>'
      + '</div>'
      + '<div class="brief-subgrid">'
      + subItems.map(function (it) {
        var val = it.v == null ? '–' : it.v;
        var w = it.v == null ? 0 : Math.max(5, Math.min(100, it.v));
        return '<div class="brief-sub" title="' + C.esc(it.tip) + '">'
          + '<div class="brief-sub-top"><span>' + C.te(it.k) + '</span><b>' + val + '</b></div>'
          + '<div class="brief-sub-bar"><i style="width:' + w + '%;background:' + it.col + '"></i></div>'
          + '</div>';
      }).join('')
      + '</div>'
      + '<div class="brief-bullets">'
      + '<div class="brief-bullet"><span class="bb-dot good"></span><div><div class="bb-lbl">' + C.te("Today's highlight") + '</div><div class="bb-txt">' + C.esc(hlTxt) + '</div></div></div>'
      + '<div class="brief-bullet"><span class="bb-dot ' + fixSev + '"></span><div><div class="bb-lbl">' + C.te('Top priority fix') + '</div><div class="bb-txt">' + C.esc(fixTxt)
      + (fixSev !== 'ok' ? ' <a href="' + C.esc(fixHash) + '" class="brief-jump" data-brief-jump="' + C.esc(fixHash.slice(1)) + '">' + C.te('Inspect →') + '</a>' : '')
      + '</div></div></div>'
      + '<div class="brief-bullet"><span class="bb-dot info"></span><div><div class="bb-lbl">' + C.te('Period comparison') + deltaBadge + '</div><div class="bb-txt">' + C.esc(deltaTxt) + '</div></div></div>'
      + '</div>'
      + '<div class="brief-milestone">'
      + '<div class="brief-ms-top"><span>' + C.te('Level milestone') + '</span><span>' + lv.progress_pct + '%</span></div>'
      + '<div class="brief-ms-bar"><i style="width:' + Math.max(4, lv.progress_pct) + '%"></i></div>'
      + '<div class="brief-ms-sub">' + C.esc(milestoneMeta) + '</div>'
      + '</div>'
      + '<div class="brief-foot">'
      + '<span class="muted" style="font-size:11.5px">' + C.esc(d.period ? (d.period.start === d.period.end ? d.period.start : (d.period.start + ' → ' + d.period.end)) : '') + '</span>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap">'
      + '<a class="btn sm" href="#optimizations" data-brief-jump="optimizations">🔁 ' + C.te('Optimization ledger') + '</a>'
      + '<a class="btn sm" href="/sites.html#street">← ' + C.te('Back to Site Street') + '</a>'
      + '</div>'
      + '</div>';

    bindClose();
    pop.querySelectorAll('[data-brief-jump]').forEach(function (a) {
      a.addEventListener('click', function (e) {
        e.preventDefault();
        closeDrawer();
        if (C.showSection) C.showSection(a.dataset.briefJump);
      });
    });
  }

  function bindClose() {
    var x = document.getElementById('briefClose');
    if (x) x.addEventListener('click', closeDrawer);
  }

  function openDrawer() {
    var pop = document.getElementById('briefPop');
    var pill = document.getElementById('gradePill');
    if (!pop || !pill) return;
    if (C && C.closePopovers) C.closePopovers();
    pop.hidden = false;
    pill.setAttribute('aria-expanded', 'true');
    renderDrawerBody(cachedBriefing);
  }

  function closeDrawer() {
    var pop = document.getElementById('briefPop');
    var pill = document.getElementById('gradePill');
    if (pop) pop.hidden = true;
    if (pill) pill.setAttribute('aria-expanded', 'false');
  }

  async function refresh() {
    if (!C) return;
    var seq = ++reqSeq;
    var period = C.getPeriod();
    var pop = document.getElementById('briefPop');
    lastFailed = false;
    var prevBriefing = cachedBriefing;
    if (period !== cachedPeriod) {
      cachedPeriod = period;
      cachedBriefing = null;
    }
    if (pop && !pop.hidden && !cachedBriefing && !prevBriefing) renderDrawerBody(null);

    var runQ = (C && C.runQueuedApi) || window.__pvRunQueuedApi || function (fn) { return fn(); };
    var url = '/api/sites/' + encodeURIComponent(C.site) + '/briefing?period=' + encodeURIComponent(period);
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        var out = await runQ(async function () {
          var res = await C.guard(await fetch(url));
          if (res.status === 503 || res.status === 429) return { retry: true, status: res.status };
          if (!res.ok) return { retry: false, ok: false };
          return { retry: false, ok: true, data: await res.json() };
        });
        if (out.retry && attempt < 2) {
          await new Promise(function (r) { setTimeout(r, (attempt + 1) * 850 + Math.floor(Math.random() * 200)); });
          continue;
        }
        if (!out.ok) break;
        var data = out.data;
        if (seq !== reqSeq) return;
        cachedBriefing = data;
        cachedPeriod = period;
        lastFailed = false;
        updatePill(data);
        if (pop && !pop.hidden) renderDrawerBody(data);
        return;
      } catch (e) {
        if (e && e.message === 'auth') return;
        if (attempt < 2) {
          await new Promise(function (r) { setTimeout(r, (attempt + 1) * 850); });
          continue;
        }
        break;
      }
    }
    if (seq !== reqSeq) return;
    lastFailed = true;
    // Keep previous briefing visible if available instead of wiping pill to '–'
    if (prevBriefing && !cachedBriefing) cachedBriefing = prevBriefing;
    if (!cachedBriefing) updatePill(null);
    if (pop && !pop.hidden && !cachedBriefing) renderDrawerBody(null);
  }

  function init(ctx) {
    C = ctx;
    var pill = document.getElementById('gradePill');
    var pop = document.getElementById('briefPop');
    if (pill) {
      pill.addEventListener('click', function (e) {
        e.stopPropagation();
        if (pop && !pop.hidden) closeDrawer();
        else openDrawer();
      });
    }
    if (pop) {
      pop.addEventListener('click', function (e) { e.stopPropagation(); });
    }
  }

  window.PVBriefing = {
    init: init,
    refresh: refresh,
    close: closeDrawer,
    rerender: function () {
      if (cachedBriefing) {
        updatePill(cachedBriefing);
        var pop = document.getElementById('briefPop');
        if (pop && !pop.hidden) renderDrawerBody(cachedBriefing);
      }
    },
  };
})();
