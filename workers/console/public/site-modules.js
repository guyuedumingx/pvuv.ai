/**
 * pvuv.ai console modules for Growth (Phase 2), Funnel + Tracking health
 * (Phase 2), and Experiments (Phase 3). Plain vanilla JS, zero dependencies.
 */
(function () {
  var C = null; // shared helpers injected by site.html via PVModules.init()
  var PALETTE = ['#2563eb', '#ea580c', '#16a34a', '#7c3aed', '#db2777', '#0891b2', '#ca8a04', '#4f46e5', '#0d9488', '#e11d48'];

  // =========================================================================
  // 1. GROWTH TAB (Channel growth + Compare + Order of arrival + Milestones)
  // =========================================================================
  var growthData = null;
  var growthHidden = new Set();
  var growthShowMinor = false;
  var compareA = '';
  var compareB = '';

  function transformSeries(raw, mode, scale) {
    var vals = raw.slice();
    if (mode === 'avg7') {
      vals = raw.map(function (_, i) {
        var sum = 0, cnt = 0;
        for (var j = Math.max(0, i - 6); j <= i; j++) { sum += raw[j]; cnt++; }
        return Math.round((sum / cnt) * 10) / 10;
      });
    } else if (mode === 'cumulative') {
      var acc = 0;
      vals = raw.map(function (v) { acc += v; return acc; });
    }
    if (scale === 'peak') {
      var peak = Math.max.apply(null, vals.concat([0]));
      vals = peak > 0 ? vals.map(function (v) { return Math.round((v / peak) * 1000) / 10; }) : vals.map(function () { return 0; });
    }
    return vals;
  }

  function niceTop(max, isPct) {
    if (isPct) return { top: 100, step: 25 };
    if (!(max > 0)) return { top: 4, step: 1 };
    var raw = max / 4;
    var pow = Math.pow(10, Math.floor(Math.log10(raw)));
    var frac = raw / pow;
    var nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
    var step = nice * pow;
    return { top: Math.ceil(max / step) * step, step: step };
  }

  function renderGrowthChart() {
    var host = document.getElementById('growthChartPanel');
    if (!host || !growthData) return;
    var d = growthData;
    var days = d.days || [];
    var allCh = d.channels || [];
    if (!days.length || !allCh.length) {
      host.innerHTML = '<p class="muted">' + C.te('no data yet') + '</p>';
      return;
    }

    var metric = document.getElementById('grMetric').value;
    var mode = document.getElementById('grMode').value;
    var scale = document.getElementById('grScale').value;
    var isPct = scale === 'peak';

    var major = allCh.filter(function (c) { return c.major; });
    var minor = allCh.filter(function (c) { return !c.major; });
    var listed = growthShowMinor ? allCh : (major.length ? major : allCh.slice(0, 5));

    // channel toggle pills
    var pillsHtml = '<div class="pill-bar">' + listed.map(function (ch, idx) {
      var col = PALETTE[idx % PALETTE.length];
      var off = growthHidden.has(ch.key);
      return '<button type="button" class="ch-pill' + (off ? ' off' : '') + '" data-ch="' + C.esc(ch.key) + '">'
        + '<i style="background:' + col + '"></i><span>' + C.esc(C.sourceLabel(ch.key)) + '</span></button>';
    }).join('') + (minor.length
      ? '<button type="button" class="btn link sm" id="grMinorToggle">'
        + C.esc(growthShowMinor ? C.t('Hide minor sources') : C.t('Show {n} minor sources').replace('{n}', minor.length))
        + '</button>'
      : '') + '</div>';

    var activeSeries = listed.map(function (ch, idx) {
      var raw = metric === 'pv' ? ch.pv : ch.uv;
      return {
        ch: ch,
        col: PALETTE[idx % PALETTE.length],
        hidden: growthHidden.has(ch.key),
        vals: transformSeries(raw, mode, scale),
      };
    });

    var visible = activeSeries.filter(function (s) { return !s.hidden; });
    var maxVal = 0;
    visible.forEach(function (s) {
      for (var i = 0; i < s.vals.length; i++) if (s.vals[i] > maxVal) maxVal = s.vals[i];
    });
    var sc = niceTop(maxVal, isPct);

    var cs = getComputedStyle(document.documentElement);
    var gridCol = cs.getPropertyValue('--chart-grid').trim() || '#eceff3';
    var surfCol = cs.getPropertyValue('--surface').trim() || '#ffffff';

    var W = 980, H = 240, P = 50, PR = 18, PT = 14, PB = 44;
    var plotW = W - P - PR;
    var plotH = H - PT - PB;
    var xs = function (i) { return days.length <= 1 ? P + plotW / 2 : P + (i * plotW) / (days.length - 1); };
    var ys = function (v) { return PT + plotH - ((v || 0) * plotH) / sc.top; };

    var grid = [];
    for (var g = 0; g <= sc.top + 1e-9; g += sc.step) {
      var gy = ys(g).toFixed(1);
      grid.push('<line x1="' + P + '" y1="' + gy + '" x2="' + (W - PR) + '" y2="' + gy + '" stroke="' + gridCol + '" stroke-width="1"/>'
        + '<text x="' + (P - 8) + '" y="' + (Number(gy) + 3.5).toFixed(1) + '" text-anchor="end">' + C.esc(isPct ? g + '%' : C.fmt(g)) + '</text>');
    }

    // vertical dashed guides on endpoints
    grid.push('<line x1="' + P + '" y1="' + PT + '" x2="' + P + '" y2="' + (PT + plotH) + '" stroke="' + gridCol + '" stroke-dasharray="2 3"/>');
    grid.push('<line x1="' + (W - PR) + '" y1="' + PT + '" x2="' + (W - PR) + '" y2="' + (PT + plotH) + '" stroke="' + gridCol + '" stroke-dasharray="2 3"/>');

    var linesSvg = visible.map(function (s) {
      var pts = s.vals.map(function (v, i) { return xs(i).toFixed(1) + ',' + ys(v).toFixed(1); }).join(' ');
      var firstIdx = s.ch.first_day ? days.indexOf(s.ch.first_day) : -1;
      var marker = firstIdx >= 0
        ? '<circle cx="' + xs(firstIdx).toFixed(1) + '" cy="' + ys(s.vals[firstIdx]).toFixed(1) + '" r="4.5" fill="' + surfCol + '" stroke="' + s.col + '" stroke-width="2"><title>'
          + C.esc(C.sourceLabel(s.ch.key) + ' · ' + C.t('first visitor') + ' ' + s.ch.first_day) + '</title></circle>'
        : '';
      return '<polyline points="' + pts + '" fill="none" stroke="' + s.col + '" stroke-width="2" stroke-dasharray="4 2.5"/>' + marker;
    }).join('');

    // X-axis labels
    var lstep = Math.max(1, Math.ceil(days.length / 8));
    var xLabels = days.map(function (day, i) {
      if (i % lstep !== 0 && i !== days.length - 1) return '';
      return '<text x="' + xs(i).toFixed(1) + '" y="' + (PT + plotH + 16) + '" text-anchor="middle">' + C.esc(day.slice(5)) + '</text>';
    }).join('');

    // Crawlers first-sighting diamond track
    var crawlersByDay = new Map();
    (d.crawlers || []).forEach(function (cr) {
      var arr = crawlersByDay.get(cr.first_day) || [];
      arr.push(cr);
      crawlersByDay.set(cr.first_day, arr);
    });
    var CY = PT + plotH + 34;
    var crawlerTrack = '<text x="' + (P - 6) + '" y="' + (CY + 3.5) + '" text-anchor="end">' + C.esc(C.t('crawlers')) + ' ◆</text>';
    crawlersByDay.forEach(function (list, day) {
      var idx = days.indexOf(day);
      if (idx < 0) return;
      var cx = xs(idx);
      var tipTxt = day + ': ' + list.map(function (c) { return C.t(C.CRAWLER_CAT[c.name] || c.name); }).join(', ');
      crawlerTrack += '<polygon points="' + cx.toFixed(1) + ',' + (CY - 4.5) + ' ' + (cx + 4.5).toFixed(1) + ',' + CY + ' ' + cx.toFixed(1) + ',' + (CY + 4.5) + ' ' + (cx - 4.5).toFixed(1) + ',' + CY + '" fill="#6b7280"><title>' + C.esc(tipTxt) + '</title></polygon>';
    });

    var ann = (window.PVDeep && window.PVDeep.buildAnnotationLayers)
      ? window.PVDeep.buildAnnotationLayers(days, xs, PT, PT + plotH)
      : { linesSvg: '', badgesSvg: '', groups: {} };

    var VH = H + 12;
    host.innerHTML = pillsHtml
      + '<div class="svg-host" id="grSvgHost">'
      + '<svg viewBox="0 0 ' + W + ' ' + VH + '" style="width:100%;display:block">'
      + grid.join('') + ann.linesSvg + linesSvg + xLabels + crawlerTrack
      + '<line id="grHair" y1="' + PT + '" y2="' + (PT + plotH) + '" stroke="#9ca3af" stroke-width="1" stroke-dasharray="3 3" opacity="0" pointer-events="none"/>'
      + '<rect id="grHit" x="' + P + '" y="' + PT + '" width="' + plotW + '" height="' + plotH + '" fill="transparent" style="cursor:crosshair"/>'
      + ann.badgesSvg
      + '</svg>'
      + '<div class="tt" id="grTip" hidden></div>'
      + '<div class="ann-pop" id="grAnnPop" hidden></div>'
      + '</div>'
      + '<p class="muted" style="font-size:12px;margin:10px 0 0">'
      + C.te('Click a channel above to show or hide its line. ○ a channel\'s first visitor · ◆ a crawler\'s first sighting. Visitors are counted per day: someone who returns on another day counts again.')
      + '</p>';

    host.querySelectorAll('.ch-pill').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var k = btn.dataset.ch;
        if (growthHidden.has(k)) growthHidden.delete(k); else growthHidden.add(k);
        renderGrowthChart();
      });
    });
    var minorBtn = document.getElementById('grMinorToggle');
    if (minorBtn) minorBtn.addEventListener('click', function () { growthShowMinor = !growthShowMinor; renderGrowthChart(); });

    // hover crosshair tooltip & annotation marker popovers
    var svgHost = host.querySelector('#grSvgHost');
    var svg = svgHost && svgHost.querySelector('svg');
    var hit = svgHost && svgHost.querySelector('#grHit');
    var hair = svgHost && svgHost.querySelector('#grHair');
    var tip = svgHost && svgHost.querySelector('#grTip');
    var annPop = svgHost && svgHost.querySelector('#grAnnPop');
    if (svgHost && svg && hit && tip && days.length > 0) {
      var hideTip = function () { hair.setAttribute('opacity', '0'); tip.hidden = true; };
      var annCtrl = (window.PVChartTip && annPop && ann.groups && Object.keys(ann.groups).length)
        ? window.PVChartTip.bindAnnotationMarkers(svgHost, svg, annPop, ann.groups, {
            t: C.t,
            esc: C.esc,
            meta: (window.PVDeep && window.PVDeep.ANN_META) || {},
            maxItems: 5,
            maxWidth: 360,
            onBeforeShow: hideTip,
            onManage: function () { if (window.PVDeep) window.PVDeep.openAnnotationsModal(); },
          })
        : { hide: function () {}, hideIfUnpinned: function () {}, isPinned: function () { return false; } };

      var pt = svg.createSVGPoint();
      var showTip = function (evt) {
        if (evt.type === 'pointerdown') annCtrl.hide();
        else annCtrl.hideIfUnpinned();
        var m = svg.getScreenCTM(); if (!m) return;
        pt.x = evt.clientX; pt.y = evt.clientY;
        var vx = pt.matrixTransform(m.inverse()).x;
        var idx = 0, best = Infinity;
        for (var i = 0; i < days.length; i++) {
          var dist = Math.abs(xs(i) - vx);
          if (dist < best) { best = dist; idx = i; }
        }
        var x = xs(idx);
        hair.setAttribute('x1', x.toFixed(1)); hair.setAttribute('x2', x.toFixed(1)); hair.setAttribute('opacity', '1');
        var day = days[idx];
        var rows = ['<div class="tl">' + C.esc(day) + '</div>'];
        visible.forEach(function (s) {
          var val = s.vals[idx];
          rows.push('<div class="tt-row"><span style="flex:0 0 auto;display:inline-block;width:8px;height:8px;border-radius:2px;background:' + s.col + '"></span>'
            + '<span class="tt-row-lbl">' + C.esc(C.sourceLabel(s.ch.key)) + '</span>: <b>' + C.esc(isPct ? val + '%' : C.fmt(val)) + '</b></div>');
        });
        var crs = crawlersByDay.get(day);
        if (crs && crs.length) {
          rows.push('<div class="tl" style="margin-top:3px">◆ ' + C.esc(crs.map(function (c) { return C.t(C.CRAWLER_CAT[c.name] || c.name); }).join(', ')) + '</div>');
        }
        if (window.PVDeep && window.PVChartTip) {
          var anns = window.PVDeep.annotationsForBucket(day);
          var sumRow = window.PVChartTip.buildAnnotationSummaryRow(anns, C.t, C.esc);
          if (sumRow) rows.push(sumRow);
        }
        tip.innerHTML = rows.join('');
        var hostRect = svgHost.getBoundingClientRect();
        var svgRect = svg.getBoundingClientRect();
        var sx = svgRect.width / W;
        var sy = svgRect.height / VH;
        var ox = svgRect.left - hostRect.left;
        var oy = svgRect.top - hostRect.top;
        var anchorY = evt.clientY - hostRect.top;
        if (window.PVChartTip) {
          window.PVChartTip.positionTooltip(svgHost, tip, {
            anchorX: ox + x * sx,
            anchorY: anchorY,
            plotTop: oy + PT * sy,
            plotBottom: oy + (PT + plotH) * sy,
            safeBottom: oy + (PT + plotH) * sy,
            maxWidth: 300,
            gap: 16,
            pad: 8,
            mode: 'data',
          });
        } else {
          tip.hidden = false;
          tip.style.left = Math.max(8, Math.min(hostRect.width - tip.offsetWidth - 8, ox + x * sx + 16)) + 'px';
          tip.style.top = '8px';
        }
      };
      hit.addEventListener('pointermove', showTip);
      hit.addEventListener('pointerdown', showTip);
      hit.addEventListener('pointerleave', hideTip);
      svgHost.addEventListener('pointerleave', hideTip);
    }
  }

  function renderGrowthCompare() {
    var box = document.getElementById('growthCompare');
    if (!box || !growthData) return;
    var chs = growthData.channels || [];
    var days = growthData.days || [];
    if (chs.length < 2) {
      box.innerHTML = '<p class="muted">' + C.te('Need at least two channels with clean traffic to compare.') + '</p>';
      return;
    }
    if (!chs.some(function (c) { return c.key === compareA; })) compareA = chs[0].key;
    if (!chs.some(function (c) { return c.key === compareB; }) || compareB === compareA) compareB = chs[1].key;

    var a = chs.find(function (c) { return c.key === compareA; });
    var b = chs.find(function (c) { return c.key === compareB; });
    var metric = document.getElementById('grMetric').value;
    var valsA = metric === 'pv' ? a.pv : a.uv;
    var valsB = metric === 'pv' ? b.pv : b.uv;
    var totA = metric === 'pv' ? a.total_pv : a.total_uv;
    var totB = metric === 'pv' ? b.total_pv : b.total_uv;
    var peakA = metric === 'pv' ? a.peak_pv : a.peak_uv;
    var peakB = metric === 'pv' ? b.peak_pv : b.peak_uv;
    var ratio = totB > 0 ? (totA / totB).toFixed(2) + '×' : '–';

    var optHtml = function (selKey) {
      return chs.map(function (c) {
        return '<option value="' + C.esc(c.key) + '"' + (c.key === selKey ? ' selected' : '') + '>' + C.esc(C.sourceLabel(c.key)) + '</option>';
      }).join('');
    };

    var W = 940, H = 130, P = 44, PR = 14, PT = 12, PB = 24;
    var maxV = Math.max.apply(null, valsA.concat(valsB, [1]));
    var xs = function (i) { return days.length <= 1 ? P + (W - P - PR) / 2 : P + (i * (W - P - PR)) / (days.length - 1); };
    var ys = function (v) { return PT + (H - PT - PB) - (v * (H - PT - PB)) / maxV; };
    var pA = valsA.map(function (v, i) { return xs(i).toFixed(1) + ',' + ys(v).toFixed(1); }).join(' ');
    var pB = valsB.map(function (v, i) { return xs(i).toFixed(1) + ',' + ys(v).toFixed(1); }).join(' ');

    box.innerHTML =
      '<div class="compare-bar">'
      + '<select id="cmpA" aria-label="Channel A">' + optHtml(compareA) + '</select>'
      + '<span class="muted">' + C.te('vs') + '</span>'
      + '<select id="cmpB" aria-label="Channel B">' + optHtml(compareB) + '</select>'
      + '<span class="muted" style="font-size:12.5px">' + C.te('Ratio') + ': <b>' + C.esc(ratio) + '</b></span>'
      + '</div>'
      + '<table style="margin-bottom:12px"><tr><th>' + C.te('Channel') + '</th><th class="num">' + C.te('Total') + '</th><th class="num">' + C.te('Peak / day') + '</th><th class="num">' + C.te('Active days') + '</th><th>' + C.te('First visitor') + '</th><th>' + C.te('Became regular') + '</th></tr>'
      + '<tr><td><i style="display:inline-block;width:9px;height:9px;border-radius:3px;background:#2563eb;margin-right:6px"></i><b>' + C.esc(C.sourceLabel(a.key)) + '</b></td><td class="num"><b>' + C.fmt(totA) + '</b></td><td class="num">' + C.fmt(peakA) + '</td><td class="num">' + C.fmt(a.days_active) + '</td><td>' + C.esc(a.first_day || '–') + '</td><td>' + C.esc(a.regular_day || '–') + '</td></tr>'
      + '<tr><td><i style="display:inline-block;width:9px;height:9px;border-radius:3px;background:#ea580c;margin-right:6px"></i><b>' + C.esc(C.sourceLabel(b.key)) + '</b></td><td class="num"><b>' + C.fmt(totB) + '</b></td><td class="num">' + C.fmt(peakB) + '</td><td class="num">' + C.fmt(b.days_active) + '</td><td>' + C.esc(b.first_day || '–') + '</td><td>' + C.esc(b.regular_day || '–') + '</td></tr>'
      + '</table>'
      + '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;display:block">'
      + '<line x1="' + P + '" y1="' + (H - PB) + '" x2="' + (W - PR) + '" y2="' + (H - PB) + '" stroke="var(--chart-grid)"/>'
      + '<polyline points="' + pA + '" fill="none" stroke="#2563eb" stroke-width="2"/>'
      + '<polyline points="' + pB + '" fill="none" stroke="#ea580c" stroke-width="2"/>'
      + '<text x="' + (P - 6) + '" y="' + (PT + 4) + '" text-anchor="end">' + C.fmt(maxV) + '</text>'
      + '<text x="' + P + '" y="' + (H - 6) + '">' + C.esc(days[0] ? days[0].slice(5) : '') + '</text>'
      + '<text x="' + (W - PR) + '" y="' + (H - 6) + '" text-anchor="end">' + C.esc(days[days.length - 1] ? days[days.length - 1].slice(5) : '') + '</text>'
      + '</svg>';

    document.getElementById('cmpA').addEventListener('change', function (e) { compareA = e.target.value; renderGrowthCompare(); });
    document.getElementById('cmpB').addEventListener('change', function (e) { compareB = e.target.value; renderGrowthCompare(); });
  }

  function renderGrowthArrivalAndMilestones() {
    var arrBox = document.getElementById('growthArrival');
    var msBox = document.getElementById('growthMilestones');
    if (!growthData) return;

    var arr = growthData.order_of_arrival || [];
    arrBox.innerHTML = arr.length
      ? '<table><tr><th>' + C.te('First seen') + '</th><th>' + C.te('Source / Crawler') + '</th><th>' + C.te('Type') + '</th><th class="num">' + C.te('Day') + '</th><th class="num">' + C.te('Total') + '</th></tr>'
        + arr.slice(0, 20).map(function (r) {
          var isCrawler = r.kind === 'crawler';
          var label = isCrawler ? C.t(C.CRAWLER_CAT[r.name] || r.name) : C.sourceLabel(r.name);
          var badge = isCrawler
            ? '<span class="tag info">◆ ' + C.te('Crawler') + '</span>'
            : '<span class="tag">○ ' + C.te('Source') + '</span>';
          return '<tr><td class="nowrap muted">' + C.esc(r.first_day) + '</td><td><b>' + C.esc(label) + '</b></td><td>' + badge + '</td><td class="num muted">+' + C.fmt(r.days_since_launch) + 'd</td><td class="num">' + C.fmt(r.total_uv) + '</td></tr>';
        }).join('') + '</table>'
      : '<p class="muted">' + C.te('no data yet') + '</p>';

    function trMilestoneText(str) {
      if (!str) return '';
      var m;
      if ((m = str.match(/^([\d,]+)\s+cumulative visitors$/i))) {
        return C.t('{n} cumulative visitors').replace('{n}', m[1]);
      }
      if ((m = str.match(/^(\d+)d\s+after launch$/i))) {
        return C.t('{n}d after launch').replace('{n}', m[1]);
      }
      if ((m = str.match(/^([\d,]+)\s+clean visitors$/i))) {
        return C.t('{n} clean visitors').replace('{n}', m[1]);
      }
      if (C.CRAWLER_CAT && C.CRAWLER_CAT[str]) return C.t(C.CRAWLER_CAT[str]);
      var direct = C.t(str);
      if (direct !== str) return direct;
      return C.sourceLabel(str);
    }

    var ms = growthData.milestones || [];
    msBox.innerHTML = ms.length
      ? '<div class="milestone-grid">' + ms.map(function (m) {
        return '<div class="mstone"><div class="mt">' + C.esc(trMilestoneText(m.title)) + '</div>'
          + '<div class="md">' + C.esc(m.day) + '</div>'
          + '<div class="ms">' + C.esc(trMilestoneText(m.detail)) + '</div></div>';
      }).join('') + '</div>'
      : '<p class="muted">' + C.te('no milestones yet') + '</p>';
  }

  async function loadGrowth() {
    var host = document.getElementById('growthChartPanel');
    host.innerHTML = '<p class="loading">' + C.te('loading…') + '</p>';
    var range = document.getElementById('grRange').value;
    var metric = document.getElementById('grMetric').value;
    var mode = document.getElementById('grMode').value;
    var scale = document.getElementById('grScale').value;
    try {
      growthData = await C.get('growth', '&range=' + encodeURIComponent(range) + '&metric=' + metric + '&mode=' + mode + '&scale=' + scale);
      renderGrowthChart();
      renderGrowthCompare();
      renderGrowthArrivalAndMilestones();
    } catch (err) {
      host.innerHTML = '<p class="muted">' + C.te('no data yet') + '</p>';
    }
  }

  // =========================================================================
  // 2. FUNNEL + TRACKING HEALTH TAB
  // =========================================================================
  var FUNNEL_KEY = '';
  var DEFAULT_STEPS = [{ type: 'page', value: '/' }, { type: 'event', value: '' }];
  var funnels = [];
  var currentFunnelId = null;
  var funnelSteps = [];
  var funnelsLoaded = false;

  function saveFunnelLocal() {
    try { localStorage.setItem(FUNNEL_KEY, JSON.stringify(funnelSteps)); } catch (e) { /* ignore */ }
  }

  async function loadFunnels() {
    var runQ = (C && C.runQueuedApi) || window.__pvRunQueuedApi || function (fn) { return fn(); };
    try {
      var d = await runQ(async function () {
        var res = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/funnels'));
        return res.json();
      });
      funnels = (d && d.funnels) || [];
    } catch (e) { funnels = []; }
    if (funnels.length && currentFunnelId === null && !localStorage.getItem(FUNNEL_KEY)) {
      applyFunnel(funnels[0].funnel_id, true);
    }
    funnelsLoaded = true;
    renderFunnelPicker();
  }

  function renderFunnelPicker() {
    var sel = document.getElementById('funnelPick');
    sel.innerHTML = funnels.map(function (f) {
      return '<option value="' + C.esc(f.funnel_id) + '"' + (f.funnel_id === currentFunnelId ? ' selected' : '') + '>' + C.esc(f.name) + '</option>';
    }).join('') + '<option value=""' + (currentFunnelId === null ? ' selected' : '') + '>' + C.te('Unsaved funnel') + '</option>';
    document.getElementById('funnelDel').hidden = currentFunnelId === null;
    var cur = funnels.find(function (f) { return f.funnel_id === currentFunnelId; });
    document.getElementById('funnelName').value = cur ? cur.name : '';
  }

  function applyFunnel(id, quiet) {
    var f = funnels.find(function (x) { return x.funnel_id === id; });
    currentFunnelId = f ? f.funnel_id : null;
    if (f) funnelSteps = f.steps.map(function (x) { return { type: x.type, value: x.value }; });
    else {
      try { funnelSteps = JSON.parse(localStorage.getItem(FUNNEL_KEY)) || DEFAULT_STEPS.map(function (x) { return { type: x.type, value: x.value }; }); }
      catch (e) { funnelSteps = DEFAULT_STEPS.map(function (x) { return { type: x.type, value: x.value }; }); }
    }
    renderFunnelSteps();
    renderFunnelPicker();
    if (!quiet) runFunnel();
  }

  function renderFunnelSteps() {
    var el = document.getElementById('funnelSteps');
    el.innerHTML = funnelSteps.map(function (s, i) {
      return '<div class="fstep" data-i="' + i + '">'
        + '<span class="fnum">' + (i + 1) + '</span>'
        + '<select class="ftype"><option value="page"' + (s.type === 'page' ? ' selected' : '') + '>' + C.te('Page path') + '</option>'
        + '<option value="event"' + (s.type === 'event' ? ' selected' : '') + '>' + C.te('Event') + '</option></select>'
        + '<input class="fval" value="' + C.esc(s.value) + '" placeholder="' + (s.type === 'page' ? '/pricing' : 'signup') + '" aria-label="Step ' + (i + 1) + ' value">'
        + '<div class="menu-wrap">'
        + '<button type="button" class="btn icon sm fstep-more" aria-label="Step options">⋯</button>'
        + '<div class="menu-pop fstep-pop" hidden>'
        + (i > 0 ? '<button type="button" class="menu-item" data-sm="up">↑ ' + C.te('Move up') + '</button>' : '')
        + (i < funnelSteps.length - 1 ? '<button type="button" class="menu-item" data-sm="down">↓ ' + C.te('Move down') + '</button>' : '')
        + (funnelSteps.length > 2 ? '<button type="button" class="menu-item danger" data-sm="del">× ' + C.te('Remove step') + '</button>' : '')
        + '</div></div>'
        + '</div>';
    }).join('');

    el.querySelectorAll('.fstep').forEach(function (row) {
      var i = Number(row.dataset.i);
      row.querySelector('.ftype').addEventListener('change', function (e) { funnelSteps[i].type = e.target.value; saveFunnelLocal(); renderFunnelSteps(); });
      row.querySelector('.fval').addEventListener('input', function (e) { funnelSteps[i].value = e.target.value; saveFunnelLocal(); });
      var moreBtn = row.querySelector('.fstep-more');
      var pop = row.querySelector('.fstep-pop');
      moreBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var wasOpen = !pop.hidden;
        document.querySelectorAll('.fstep-pop').forEach(function (p) { p.hidden = true; });
        pop.hidden = wasOpen;
      });
      pop.querySelectorAll('[data-sm]').forEach(function (act) {
        act.addEventListener('click', function (e) {
          e.stopPropagation();
          pop.hidden = true;
          var op = act.dataset.sm;
          if (op === 'up' && i > 0) { var tmp = funnelSteps[i - 1]; funnelSteps[i - 1] = funnelSteps[i]; funnelSteps[i] = tmp; }
          else if (op === 'down' && i < funnelSteps.length - 1) { var t2 = funnelSteps[i + 1]; funnelSteps[i + 1] = funnelSteps[i]; funnelSteps[i] = t2; }
          else if (op === 'del' && funnelSteps.length > 2) { funnelSteps.splice(i, 1); }
          saveFunnelLocal(); renderFunnelSteps();
        });
      });
    });
  }

  function funnelQueryQS(valid) {
    var seg = document.getElementById('funnelSeg').value;
    var order = document.getElementById('funnelOrder').value;
    var win = document.getElementById('funnelWindow').value;
    var traffic = document.getElementById('funnelTraffic').value;
    var visitors = document.getElementById('funnelVisitors').value;
    return '&steps=' + encodeURIComponent(JSON.stringify(valid))
      + (seg ? '&breakdown=' + encodeURIComponent(seg) : '')
      + '&order=' + encodeURIComponent(order)
      + '&window=' + encodeURIComponent(win)
      + '&traffic=' + encodeURIComponent(traffic)
      + '&visitors=' + encodeURIComponent(visitors);
  }

  function fmsg(text, bad) {
    var el = document.getElementById('funnelMsg');
    el.textContent = text;
    el.style.color = bad ? 'var(--bad-text)' : 'var(--good-text)';
    if (text) setTimeout(function () { if (el.textContent === text) el.textContent = ''; }, 4000);
  }

  async function saveFunnelServer() {
    var valid = funnelSteps.filter(function (s) { return s.value && s.value.trim(); });
    if (valid.length < 2) { fmsg(C.t('Add at least 2 steps with a value, then Run.'), true); return; }
    var name = document.getElementById('funnelName').value.trim() || C.t('Funnel');
    try {
      var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/funnels', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ funnel_id: currentFunnelId || undefined, name: name, steps: valid }),
      }));
      var d = await r.json();
      if (!r.ok) { fmsg(d.error || C.t('save failed'), true); return; }
      currentFunnelId = d.funnel_id;
      var ex = funnels.find(function (f) { return f.funnel_id === d.funnel_id; });
      if (ex) { ex.name = d.name; ex.steps = d.steps; }
      else funnels.push({ funnel_id: d.funnel_id, name: d.name, steps: d.steps });
      try { localStorage.removeItem(FUNNEL_KEY); } catch (e) { /* ignore */ }
      renderFunnelPicker();
      fmsg(C.t('saved'));
    } catch (e) { fmsg(C.t('save failed'), true); }
  }

  async function deleteFunnelServer() {
    if (!currentFunnelId) return;
    if (!confirm(C.t('Delete this funnel?'))) return;
    try {
      await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/funnels/' + encodeURIComponent(currentFunnelId), { method: 'DELETE' }));
      funnels = funnels.filter(function (f) { return f.funnel_id !== currentFunnelId; });
      currentFunnelId = null;
      applyFunnel(null);
    } catch (e) { fmsg(C.t('failed'), true); }
  }

  function funnelStepLabel(s) { return (s.type === 'page' ? C.t('Page') : C.t('Event')) + ' ' + s.value; }

  function funnelDropRow(step, i, reached) {
    var f = step.friction;
    var pct = reached ? Math.round((step.dropped / reached) * 100) : 0;
    var bits = ['<span class="fnum-drop">−' + C.fmt(step.dropped) + '</span> <span>' + pct + '% ' + C.te('dropped here') + '</span>'];
    if (f && f.droppers) {
      var share = function (n) { return Math.round((n / f.droppers) * 100); };
      if (f.avg_dwell_ms) bits.push('<span class="fchip">' + C.te('stayed') + ' ' + C.dur(f.avg_dwell_ms) + '</span>');
      if (f.avg_scroll != null) bits.push('<span class="fchip">' + C.te('scrolled') + ' ' + f.avg_scroll + '%</span>');
      if (f.rage_visitors) bits.push('<span class="fchip bad">💢 ' + C.fmt(f.rage || f.rage_visitors) + ' · ' + share(f.rage_visitors) + '% ' + C.te('rage-clicked') + '</span>');
      if (f.dead_visitors) {
        var deadTitle = f.top_dead_el ? ' title="' + C.esc(C.t('Top dead element') + ': ' + f.top_dead_el) + '"' : '';
        bits.push('<span class="fchip warn"' + deadTitle + '>🖱 ' + C.fmt(f.dead || f.dead_visitors) + ' · ' + share(f.dead_visitors) + '% ' + C.te('clicked something dead') + (f.top_dead_el ? ' (<code>' + C.esc(f.top_dead_el.slice(0, 24)) + '</code>)' : '') + '</span>');
      }
      if (f.quick_back_visitors) bits.push('<span class="fchip warn">↩ ' + C.fmt(f.quick_backs || f.quick_back_visitors) + ' · ' + share(f.quick_back_visitors) + '% ' + C.te('quick-backed') + '</span>');
      if (f.err_visitors) {
        var errTitle = f.top_error ? ' title="' + C.esc(f.top_error) + '"' : '';
        bits.push('<span class="fchip bad"' + errTitle + '>⚠ ' + C.fmt(f.errors || f.err_visitors) + ' · ' + share(f.err_visitors) + '% ' + C.te('hit a JS error') + (f.top_error ? ' (' + C.esc(f.top_error.slice(0, 32)) + ')' : '') + '</span>');
      }
    }
    bits.push('<button type="button" class="all-btn" data-drop="' + i + '">' + C.te('see who →') + '</button>');
    bits.push('<button type="button" class="agent-btn" data-agent-fdrop="' + i + '">🤖 ' + C.te('Agent') + '</button>');
    return '<div class="fdrop">' + bits.join(' ') + '</div>';
  }

  var SEG_LABELS = {
    source: 'Source', medium: 'Medium', campaign: 'Campaign', keyword: 'Keyword',
    landing: 'Landing page', country: 'Country', device: 'Device', browser: 'Browser', os: 'OS', release: 'Release',
  };

  function funnelSegTable(bd, steps) {
    var rows = (bd.rows || []).filter(function (r) { return r.counts && r.counts[0] > 0; });
    if (!rows.length) return '';
    var N = steps.length;
    if (bd.dim === 'source') {
      var merged = new Map();
      rows.forEach(function (r) {
        var key = C.canonicalSource(r.key) || r.key;
        var m = merged.get(key);
        if (!m) { merged.set(key, { key: key, counts: r.counts.slice(), conv: 0 }); return; }
        r.counts.forEach(function (c, idx) { m.counts[idx] += c; });
      });
      rows = Array.from(merged.values()).map(function (r) {
        r.conv = r.counts[0] ? r.counts[N - 1] / r.counts[0] : 0; return r;
      }).sort(function (a, b) { return b.counts[0] - a.counts[0]; });
    }
    var enough = rows.filter(function (r) { return r.counts[0] >= 20; });
    var worst = enough.length ? enough.reduce(function (a, b) { return b.conv < a.conv ? b : a; }) : null;
    var label = SEG_LABELS[bd.dim] || bd.dim;
    var body = rows.map(function (r) {
      var bi = 0, bl = -1;
      for (var i = 0; i < N - 1; i++) { var lost = r.counts[i] - r.counts[i + 1]; if (lost > bl) { bl = lost; bi = i; } }
      var isWorst = worst && r.key === worst.key;
      var name = bd.dim === 'source' ? C.sourceLabel(r.key) : r.key;
      return '<tr' + (isWorst ? ' class="worst"' : '') + '>'
        + '<td class="lead"><span class="lead-in"><span class="txt" title="' + C.esc(r.key) + '">' + C.esc(name) + '</span></span></td>'
        + '<td class="num">' + C.fmt(r.counts[0]) + '</td>'
        + '<td class="num">' + C.fmt(r.counts[N - 1]) + '</td>'
        + '<td class="num conv">' + (r.conv * 100).toFixed(1) + '%</td>'
        + '<td class="muted nowrap">' + (bl > 0 ? (bi + 1) + '→' + (bi + 2) + ' <span class="fnum-drop">−' + C.fmt(bl) + '</span>' : '–') + '</td>'
        + '</tr>';
    }).join('');
    return '<div class="fseg"><h3>' + C.te('Conversion by') + ' ' + C.te(label) + '</h3>'
      + '<table><tr><th>' + C.te(label) + '</th><th class="num">' + C.te('Entered') + '</th><th class="num">' + C.te('Converted') + '</th><th class="num">' + C.te('Rate') + '</th><th>' + C.te('Biggest loss') + '</th></tr>'
      + body + '</table>'
      + (worst ? '<p class="fhint">' + C.te('Worst converting segment with enough volume is highlighted.') + '</p>' : '')
      + '</div>';
  }

  async function openDropoff(i, valid, steps) {
    C.openModal(C.t('Dropped at step') + ' ' + (i + 1) + ' · ' + funnelStepLabel(steps[i]), '<p class="loading">' + C.te('loading…') + '</p>');
    try {
      var d = await C.get('funnel_dropoff', funnelQueryQS(valid) + '&step=' + i + '&limit=100');
      var rows = d.rows || [];
      document.getElementById('modalBody').innerHTML = rows.length
        ? '<table><tr><th>' + C.te('Visitor') + '</th><th>' + C.te('Reached this step') + '</th><th>' + C.te('Where') + '</th><th>' + C.te('Device') + '</th></tr>'
          + rows.map(function (r) {
            return '<tr><td><a href="/visitor.html?site=' + encodeURIComponent(C.site) + '&vid=' + encodeURIComponent(r.visitor_id) + '">' + C.esc(String(r.visitor_id).slice(0, 8)) + '…</a></td>'
              + '<td class="muted nowrap">' + new Date(r.reached_at).toISOString().slice(0, 16).replace('T', ' ') + '</td>'
              + '<td class="nowrap">' + C.flagEmoji(r.country) + ' ' + C.esc(r.country || '–') + '</td>'
              + '<td class="nowrap">' + C.esc(r.device_type || '–') + '</td></tr>';
          }).join('') + '</table>'
        : '<p class="muted">' + C.te('no visitors matched in this period') + '</p>';
    } catch (e) {
      document.getElementById('modalBody').innerHTML = '<p class="muted">' + C.te('funnel failed') + '</p>';
    }
  }

  async function runFunnel() {
    var valid = funnelSteps.filter(function (s) { return s.value && s.value.trim(); });
    var out = document.getElementById('funnelResult');
    if (valid.length < 2) { out.innerHTML = '<p class="fhint">' + C.te('Add at least 2 steps with a value, then Run.') + '</p>'; return; }
    out.innerHTML = '<p class="loading" style="margin-top:12px">' + C.te('loading…') + '</p>';
    try {
      var d = await C.get('funnel', funnelQueryQS(valid));
      var steps = d.steps || [];
      var top = steps[0] ? steps[0].visitors : 0;
      var html = '<div style="margin-top:12px">';
      steps.forEach(function (s, i) {
        var v = s.visitors || 0;
        var pctTop = top ? (v / top) * 100 : 0;
        var gap = s.median_gap_ms != null ? ' <span class="muted">· ' + C.te('after') + ' ' + C.dur(s.median_gap_ms) + '</span>' : '';
        html += '<div class="frow"><div class="fbar-wrap"><div class="fbar" style="width:' + Math.max(pctTop, 1).toFixed(1) + '%"></div>'
          + '<span class="flabel">' + (i + 1) + '. ' + C.esc(funnelStepLabel(s)) + gap + '</span></div>'
          + '<div class="fstat"><b>' + C.fmt(v) + '</b> <span class="muted">' + pctTop.toFixed(0) + '%</span></div></div>';
        if (i < steps.length - 1 && s.dropped > 0) html += funnelDropRow(s, i, v);
      });
      html += '</div>';
      if (d.revenue_summary && d.revenue_summary.revenue > 0) {
        var rs = d.revenue_summary;
        html += '<div class="rev-strip" style="margin-top:12px">'
          + '<div class="rev-item"><span class="rl">💰 ' + C.te('Funnel revenue') + '</span><span class="rv">' + C.money(rs.revenue) + '</span></div>'
          + '<div class="rev-item"><span class="rl">' + C.te('Paying converters') + '</span><span class="rv">' + C.fmt(rs.paying_visitors) + '</span></div>'
          + '<div class="rev-item"><span class="rl">' + C.te('RPV (entered)') + '</span><span class="rv">' + C.money(rs.rpv) + '</span></div>'
          + '</div>';
      }
      if (d.breakdown) html += funnelSegTable(d.breakdown, steps);
      out.innerHTML = html;
      out.querySelectorAll('[data-drop]').forEach(function (b) {
        b.addEventListener('click', function () { openDropoff(Number(b.dataset.drop), valid, steps); });
      });
      out.querySelectorAll('[data-agent-fdrop]').forEach(function (b) {
        b.addEventListener('click', function () {
          var idx = Number(b.dataset.agentFdrop);
          var cur = steps[idx];
          var nxt = steps[idx + 1];
          if (cur && nxt && window.PVAgent) {
            var conv = cur.visitors > 0 ? Math.round((nxt.visitors / cur.visitors) * 1000) / 10 : 0;
            window.PVAgent.openHandoffModal(C.site, {
              title: 'Improve funnel drop-off: ' + cur.value + ' → ' + nxt.value + ' (' + conv + '% conv)',
              source_type: 'funnel',
              target_path: cur.type === 'page' ? cur.value : '/',
              metric_key: 'funnel_step_conversion',
              baseline_value: conv,
              target_direction: 'up',
              agent_context: { funnel_id: currentFunnelId, step_index: idx, steps: valid, entered: cur.visitors, converted: nxt.visitors, dropped: cur.dropped, friction: cur.friction || null },
            });
          }
        });
      });
    } catch (e) {
      out.innerHTML = '<p class="muted">' + C.te('funnel failed') + '</p>';
    }
  }

  async function loadTrackingHealth() {
    var el = document.getElementById('trackingHealth');
    el.innerHTML = '<p class="loading">' + C.te('loading…') + '</p>';
    try {
      var d = await C.get('tracking_health');
      var coreHtml = '<div class="th-core">' + (d.core || []).map(function (c) {
        return '<span class="th-pill" title="' + C.esc(c.last_seen ? C.t('Last seen') + ': ' + new Date(c.last_seen).toISOString().slice(0, 16).replace('T', ' ') : C.t('Not seen yet')) + '">'
          + '<span class="th-dot ' + C.esc(c.status) + '"></span>'
          + '<span>' + C.te(c.label) + '</span>'
          + '<b style="font-variant-numeric:tabular-nums">' + C.fmt(c.count) + '</b></span>';
      }).join('') + '</div>';

      var statusBadge = function (st) {
        if (st === 'healthy') return '<span class="tag good">' + C.te('Healthy') + '</span>';
        if (st === 'stale') return '<span class="tag warn">' + C.te('Stale') + '</span>';
        return '<span class="tag bad">' + C.te('Missing') + '</span>';
      };
      var srcLabel = { plan: 'Tracking plan', funnel: 'Funnel step', detected: 'Live event' };

      var trDesc = function (desc) {
        if (!desc) return '';
        if (desc === 'Auto-detected custom event') return C.t('Auto-detected custom event');
        var m = desc.match(/^Used in funnel:\s*(.+)$/);
        if (m) return C.t('Used in funnel: {name}').replace('{name}', m[1]);
        return C.t(desc);
      };
      var trIssue = function (iss) {
        if (!iss) return '';
        var m = iss.match(/^Missing properties:\s*(.+)$/);
        if (m) return C.t('Missing properties: {props}').replace('{props}', m[1]);
        return C.t(iss);
      };

      var evs = d.events || [];
      var tableHtml = evs.length
        ? '<table><tr><th>' + C.te('Event') + '</th><th>' + C.te('Source') + '</th><th>' + C.te('Status') + '</th><th class="num">' + C.te('Period') + '</th><th class="num">' + C.te('Visitors') + '</th><th>' + C.te('Last seen') + '</th><th>' + C.te('Properties') + '</th><th></th></tr>'
          + evs.map(function (ev) {
            var last = ev.last_seen ? new Date(ev.last_seen).toISOString().slice(5, 16).replace('T', ' ') : '–';
            var propsTxt = ev.props_seen && ev.props_seen.length ? ev.props_seen.slice(0, 4).map(function (k) { return '<code>' + C.esc(k) + '</code>'; }).join(' ') : '<span class="muted">–</span>';
            var issueNote = ev.issues && ev.issues.length ? '<div style="font-size:11.5px;color:var(--warn-text)">' + C.esc(ev.issues.map(trIssue).join(' · ')) + '</div>' : '';
            var delBtn = ev.source === 'plan'
              ? '<button type="button" class="btn sm danger" data-tp-del="' + C.esc(ev.event_name) + '">×</button>' : '';
            var agentThBtn = (ev.status === 'missing' || ev.status === 'stale' || (ev.issues && ev.issues.length))
              ? '<button type="button" class="agent-btn" data-agent-th="' + C.esc(ev.event_name) + '" data-agent-th-st="' + C.esc(ev.status) + '">🤖 ' + C.te('Agent') + '</button> ' : '';
            return '<tr><td><b>' + C.esc(ev.event_name) + '</b>' + (ev.description ? '<div class="muted" style="font-size:11.5px">' + C.esc(trDesc(ev.description)) + '</div>' : '') + issueNote + '</td>'
              + '<td class="muted nowrap">' + C.te(srcLabel[ev.source] || ev.source) + '</td>'
              + '<td>' + statusBadge(ev.status) + '</td>'
              + '<td class="num">' + C.fmt(ev.count_period) + '</td>'
              + '<td class="num">' + C.fmt(ev.visitors_period) + '</td>'
              + '<td class="muted nowrap">' + C.esc(last) + '</td>'
              + '<td>' + propsTxt + '</td>'
              + '<td class="num nowrap">' + agentThBtn + delBtn + '</td></tr>';
          }).join('') + '</table>'
        : '<p class="muted">' + C.te('No custom events tracked or planned yet. Add expected events below or send events via pvuv("event", "signup").') + '</p>';

      var sug = d.suggested_funnels || [];
      var sugHtml = sug.length
        ? '<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border)"><div style="font-size:12.5px;font-weight:600;margin-bottom:8px">' + C.te('Suggested funnels from live telemetry') + '</div>'
          + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
          + sug.map(function (sf, idx) {
            return '<button type="button" class="btn sm" data-sug-funnel="' + idx + '">' + C.esc(sf.name) + ' →</button>';
          }).join('') + '</div></div>'
        : '';

      var addForm = '<form class="tp-add" id="tpAddForm">'
        + '<input id="tpName" placeholder="' + C.esc(C.t('Expected event name (e.g. signup, purchase)')) + '" required maxlength="64">'
        + '<input id="tpProps" placeholder="' + C.esc(C.t('Required props (optional, comma-sep)')) + '" maxlength="120">'
        + '<input id="tpDesc" placeholder="' + C.esc(C.t('Description (optional)')) + '" maxlength="160">'
        + '<button type="submit" class="btn sm primary">＋ ' + C.te('Add to tracking plan') + '</button>'
        + '</form>';

      el.innerHTML = coreHtml + tableHtml + sugHtml + addForm;

      el.querySelectorAll('[data-tp-del]').forEach(function (b) {
        b.addEventListener('click', async function () {
          await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/tracking_plan/' + encodeURIComponent(b.dataset.tpDel), { method: 'DELETE' }));
          loadTrackingHealth();
        });
      });
      el.querySelectorAll('[data-agent-th]').forEach(function (b) {
        b.addEventListener('click', function () {
          var evName = b.dataset.agentTh;
          var evObj = evs.find(function (x) { return x.event_name === evName; }) || {};
          if (window.PVAgent) {
            window.PVAgent.openHandoffModal(C.site, {
              title: 'Repair ' + (evObj.status || 'missing') + ' tracking event: ' + evName,
              source_type: 'tracking',
              target_path: '/',
              metric_key: 'friction_score',
              baseline_value: 0,
              target_direction: 'down',
              agent_context: { event_name: evName, status: evObj.status, issues: evObj.issues || [], description: evObj.description || '' },
            });
          }
        });
      });
      el.querySelectorAll('[data-sug-funnel]').forEach(function (b) {
        b.addEventListener('click', function () {
          var sf = sug[Number(b.dataset.sugFunnel)];
          if (!sf) return;
          currentFunnelId = null;
          funnelSteps = sf.steps.map(function (x) { return { type: x.type, value: x.value }; });
          saveFunnelLocal();
          renderFunnelSteps();
          renderFunnelPicker();
          runFunnel();
          window.scrollTo({ top: 0, behavior: 'smooth' });
        });
      });
      document.getElementById('tpAddForm').addEventListener('submit', async function (e) {
        e.preventDefault();
        var name = document.getElementById('tpName').value.trim();
        if (!name) return;
        var propsRaw = document.getElementById('tpProps').value.trim();
        var reqProps = propsRaw ? propsRaw.split(',').map(function (s) { return s.trim(); }).filter(Boolean) : [];
        var desc = document.getElementById('tpDesc').value.trim();
        var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/tracking_plan', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event_name: name, description: desc, required_props: reqProps }),
        }));
        if (r.ok) loadTrackingHealth();
      });
    } catch (e) {
      el.innerHTML = '<p class="muted">' + C.te('no data yet') + '</p>';
    }
  }

  async function loadFunnelTab() {
    if (!funnelsLoaded) await loadFunnels();
    await Promise.all([runFunnel(), loadTrackingHealth()]);
  }

  // =========================================================================
  // 3. EXPERIMENTS TAB (Phase 3: A/B Testing + Significance + Bandit)
  // =========================================================================
  var lastExpData = null;

  function renderExpDailyChart(d) {
    var daily = d.daily || [];
    var vars = (d.variants || []).map(function (v) { return v.variant; });
    if (daily.length < 2 || !vars.length) return '';
    var W = 940, H = 170, P = 48, PR = 16, PT = 14, PB = 26;
    var maxRate = 0;
    daily.forEach(function (row) {
      vars.forEach(function (vn) {
        var r = row.variants[vn] ? row.variants[vn].rate : 0;
        if (r > maxRate) maxRate = r;
      });
    });
    var top = Math.max(0.05, Math.ceil(maxRate * 10) / 10);
    var xs = function (i) { return P + (i * (W - P - PR)) / (daily.length - 1); };
    var ys = function (v) { return PT + (H - PT - PB) - (v / top) * (H - PT - PB); };

    var lines = vars.map(function (vn, idx) {
      var col = PALETTE[idx % PALETTE.length];
      var pts = daily.map(function (row, i) {
        var rate = row.variants[vn] ? row.variants[vn].rate : 0;
        return xs(i).toFixed(1) + ',' + ys(rate).toFixed(1);
      }).join(' ');
      return '<polyline points="' + pts + '" fill="none" stroke="' + col + '" stroke-width="2"/>';
    }).join('');
    var leg = vars.map(function (vn, idx) {
      return '<span><i class="dot" style="background:' + PALETTE[idx % PALETTE.length] + '"></i>' + C.esc(vn) + '</span>';
    }).join('');
    var lstep = Math.max(1, Math.ceil(daily.length / 7));
    var labels = daily.map(function (row, i) {
      if (i % lstep !== 0 && i !== daily.length - 1) return '';
      return '<text x="' + xs(i).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle">' + C.esc(row.day.slice(5)) + '</text>';
    }).join('');

    return '<div class="panel" style="margin-top:14px">'
      + '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-bottom:8px"><h3>' + C.te('Daily conversion rate by variant') + '</h3><div class="legend" style="margin:0">' + leg + '</div></div>'
      + '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;display:block">'
      + '<line x1="' + P + '" y1="' + (H - PB) + '" x2="' + (W - PR) + '" y2="' + (H - PB) + '" stroke="var(--chart-grid)"/>'
      + '<line x1="' + P + '" y1="' + PT + '" x2="' + (W - PR) + '" y2="' + PT + '" stroke="var(--chart-grid)"/>'
      + '<text x="' + (P - 6) + '" y="' + (PT + 4) + '" text-anchor="end">' + (top * 100).toFixed(0) + '%</text>'
      + '<text x="' + (P - 6) + '" y="' + (H - PB + 4) + '" text-anchor="end">0%</text>'
      + lines + labels + '</svg></div>';
  }

  function renderExperiments(d) {
    lastExpData = d;
    var expPick = document.getElementById('expPick');
    var goalSel = document.getElementById('expGoal');
    var body = document.getElementById('expBody');

    var exps = d.experiments || [];
    if (exps.length) {
      expPick.hidden = false;
      expPick.innerHTML = exps.map(function (e) {
        return '<option value="' + C.esc(e.name) + '"' + (e.name === d.selected_experiment ? ' selected' : '') + '>' + C.esc(e.name) + ' (' + C.fmt(e.exposures) + ')</option>';
      }).join('');
    } else {
      expPick.hidden = true;
    }

    var goals = (d.available_goals || []).slice();
    if (d.selected_goal && goals.indexOf(d.selected_goal) < 0) goals.unshift(d.selected_goal);
    if (!goals.length) goals = ['purchase', 'signup'];
    goalSel.innerHTML = goals.map(function (g) {
      return '<option value="' + C.esc(g) + '"' + (g === d.selected_goal ? ' selected' : '') + '>' + C.te('Goal') + ': ' + C.esc(g) + '</option>';
    }).join('');

    if (!d.selected_experiment || !(d.variants || []).length) {
      var snippet = "<!-- 1. Send an exposure when a visitor sees a variant -->\n"
        + "<script>\n"
        + "  window.pvuv = window.pvuv || function(){ (pvuv.q = pvuv.q || []).push(arguments); };\n"
        + "  pvuv('experiment', 'pricing_test', 'variant_b');\n"
        + "</script>\n\n"
        + "<!-- Or declaratively on any DOM element -->\n"
        + '<div data-pvuv-experiment="pricing_test:variant_b">...</div>\n\n'
        + "<!-- 2. Send your goal event (optional properties filterable via where key=value) -->\n"
        + "<script>\n"
        + "  pvuv('event', 'purchase', { product: 'unlock_699', revenue: 6.99 });\n"
        + "</script>";
      body.innerHTML = '<div class="panel">'
        + '<h3 style="margin:0 0 6px">' + C.te('No experiment exposures received yet') + '</h3>'
        + '<p class="muted" style="margin:0 0 12px;font-size:13px">' + C.te('Send an exposure event whenever a visitor is assigned to an experiment variant. Each visitor is locked to their first-seen variant, and goal conversions within the chosen window are attributed automatically.') + '</p>'
        + '<pre class="code-block" id="expSnipCode">' + C.esc(snippet) + '</pre>'
        + '<div style="margin-top:10px"><button type="button" class="btn sm primary" id="expCopySnip">' + C.te('Copy example snippet') + '</button></div>'
        + '</div>';
      document.getElementById('expCopySnip').addEventListener('click', async function (e) {
        try { await navigator.clipboard.writeText(snippet); e.target.textContent = C.t('Copied!'); } catch (err) { /* ignore */ }
      });
      return;
    }

    var vars = d.variants;
    var best = vars.slice().sort(function (a, b) { return b.rate - a.rate; })[0];
    var anySig = vars.some(function (v) { return v.significant; });
    var isBandit = d.options && d.options.split === 'bandit';

    var srmHtml = d.srm_warning
      ? '<div class="notice warn" style="margin-bottom:12px"><span>⚠</span><div><b>' + C.te('Sample ratio mismatch detected') + '</b> — '
        + C.te('Observed visitor counts deviate strongly from an even split. Check your randomization logic before trusting the result.') + '</div></div>'
      : '';

    var summaryHtml = '<div class="cards cards-4" style="margin-bottom:14px">'
      + '<div class="card"><div class="v">' + C.fmt(d.total_exposed) + '</div><div class="k">' + C.te('Exposed visitors') + '</div></div>'
      + '<div class="card"><div class="v">' + vars.length + '</div><div class="k">' + C.te('Variants') + '</div></div>'
      + '<div class="card"><div class="v">' + C.esc(best ? best.variant : '–') + '</div><div class="k">' + C.te('Leading variant') + (best ? ' · ' + (best.rate * 100).toFixed(1) + '%' : '') + '</div></div>'
      + '<div class="card"><div class="v" style="color:' + (anySig ? 'var(--good-text)' : 'var(--muted)') + '">' + (anySig ? C.te('Significant') : C.te('Collecting')) + '</div><div class="k">' + C.te('Statistical status') + '</div></div>'
      + '</div>';

    var tableRows = vars.map(function (v) {
      var liftCell = v.is_control
        ? '<span class="tag">' + C.te('Control') + '</span>'
        : v.lift_pct == null ? '<span class="muted">–</span>'
        : '<span style="font-weight:600;color:' + (v.lift_pct > 0 ? 'var(--good-text)' : v.lift_pct < 0 ? 'var(--bad-text)' : 'var(--muted)') + '">'
          + (v.lift_pct > 0 ? '+' : '') + v.lift_pct.toFixed(1) + '%</span>';
      var sigCell = v.is_control
        ? '<span class="muted">–</span>'
        : v.significant
          ? '<span class="tag good">' + v.confidence.toFixed(1) + '% (p=' + v.p_value.toFixed(3) + ')</span>'
          : '<span class="muted">' + v.confidence.toFixed(1) + '% (p=' + v.p_value.toFixed(3) + ')</span>';
      return '<tr>'
        + '<td><b>' + C.esc(v.variant) + '</b></td>'
        + '<td class="num">' + C.fmt(v.visitors) + '</td>'
        + '<td class="num">' + C.fmt(v.conversions) + '</td>'
        + '<td class="num"><b>' + (v.rate * 100).toFixed(2) + '%</b> <span class="muted" style="font-size:11px">[' + (v.ci_low * 100).toFixed(1) + '–' + (v.ci_high * 100).toFixed(1) + '%]</span></td>'
        + '<td class="num">' + liftCell + '</td>'
        + '<td class="num">' + sigCell + '</td>'
        + '<td class="num">' + v.prob_best.toFixed(1) + '%</td>'
        + '<td class="num"><b>' + v.recommended_split.toFixed(1) + '%</b></td>'
        + '</tr>';
    }).join('');

    var maxCi = Math.max.apply(null, vars.map(function (v) { return v.ci_high; }).concat([0.05]));
    var barsHtml = '<div class="panel" style="margin-top:14px"><h3>' + C.te('Conversion rate comparison (with 95% CI)') + '</h3>'
      + vars.map(function (v, idx) {
        var w = Math.min(100, (v.rate / maxCi) * 100);
        var ciL = Math.min(100, (v.ci_low / maxCi) * 100);
        var ciW = Math.max(1, Math.min(100 - ciL, ((v.ci_high - v.ci_low) / maxCi) * 100));
        return '<div class="exp-bar-row">'
          + '<span style="width:120px;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + C.esc(v.variant) + '</span>'
          + '<div class="exp-bar-track"><div class="exp-bar-fill" style="width:' + w.toFixed(1) + '%;background:' + PALETTE[idx % PALETTE.length] + '"></div>'
          + '<div class="exp-ci" style="left:' + ciL.toFixed(1) + '%;width:' + ciW.toFixed(1) + '%"></div></div>'
          + '<span class="num" style="width:70px;font-size:13px;font-weight:600">' + (v.rate * 100).toFixed(2) + '%</span>'
          + '</div>';
      }).join('') + '</div>';

    body.innerHTML = srmHtml + summaryHtml
      + '<div class="panel"><table><tr><th>' + C.te('Variant') + '</th><th class="num">' + C.te('Exposed') + '</th><th class="num">' + C.te('Conversions') + '</th><th class="num">' + C.te('Conv. rate (95% CI)') + '</th><th class="num">' + C.te('Lift') + '</th><th class="num">' + C.te('Significance') + '</th><th class="num">' + C.te('Prob. best') + '</th><th class="num">' + (isBandit ? C.te('Bandit split') : C.te('Target split')) + '</th></tr>'
      + tableRows + '</table></div>'
      + barsHtml
      + renderExpDailyChart(d);
  }

  async function loadExperiments() {
    var body = document.getElementById('expBody');
    body.innerHTML = '<p class="loading">' + C.te('loading…') + '</p>';
    var exp = document.getElementById('expPick').value;
    var goal = document.getElementById('expGoal').value;
    var winDays = document.getElementById('expWindow').value;
    var split = document.getElementById('expSplit').value;
    var traffic = document.getElementById('expTraffic').value;
    var where = document.getElementById('expWhere').value.trim();
    var qs = '&window_days=' + encodeURIComponent(winDays)
      + '&split=' + encodeURIComponent(split)
      + '&traffic=' + encodeURIComponent(traffic)
      + (exp ? '&experiment=' + encodeURIComponent(exp) : '')
      + (goal ? '&goal=' + encodeURIComponent(goal) : '')
      + (where ? '&where=' + encodeURIComponent(where) : '');
    try {
      var d = await C.get('experiments', qs);
      renderExperiments(d);
    } catch (e) {
      body.innerHTML = '<p class="muted">' + C.te('no data yet') + '</p>';
    }
  }

  // =========================================================================
  // INIT & WIRE CONTROLS
  // =========================================================================
  function init(ctx) {
    C = ctx;
    FUNNEL_KEY = 'pvuv.funnel.' + C.site;
    try { funnelSteps = JSON.parse(localStorage.getItem(FUNNEL_KEY)) || []; } catch (e) { funnelSteps = []; }
    if (!Array.isArray(funnelSteps) || funnelSteps.length < 2) {
      funnelSteps = DEFAULT_STEPS.map(function (x) { return { type: x.type, value: x.value }; });
    }
    renderFunnelSteps();

    // Growth controls
    document.getElementById('grRange').addEventListener('change', loadGrowth);
    document.getElementById('grMetric').addEventListener('change', function () { renderGrowthChart(); renderGrowthCompare(); });
    document.getElementById('grMode').addEventListener('change', renderGrowthChart);
    document.getElementById('grScale').addEventListener('change', renderGrowthChart);

    // Funnel controls
    document.getElementById('funnelAdd').addEventListener('click', function () {
      if (funnelSteps.length < 8) { funnelSteps.push({ type: 'event', value: '' }); saveFunnelLocal(); renderFunnelSteps(); }
    });
    document.getElementById('funnelRun').addEventListener('click', runFunnel);
    document.getElementById('funnelSave').addEventListener('click', saveFunnelServer);
    document.getElementById('funnelDel').addEventListener('click', deleteFunnelServer);
    document.getElementById('funnelPick').addEventListener('change', function (e) { applyFunnel(e.target.value || null); });
    ['funnelSeg', 'funnelOrder', 'funnelWindow', 'funnelTraffic', 'funnelVisitors'].forEach(function (id) {
      document.getElementById(id).addEventListener('change', runFunnel);
    });
    document.addEventListener('click', function () {
      document.querySelectorAll('.fstep-pop').forEach(function (p) { p.hidden = true; });
    });

    // Experiments controls
    ['expPick', 'expGoal', 'expWindow', 'expSplit', 'expTraffic'].forEach(function (id) {
      document.getElementById(id).addEventListener('change', loadExperiments);
    });
    var expWhere = document.getElementById('expWhere');
    expWhere.addEventListener('keydown', function (e) { if (e.key === 'Enter') loadExperiments(); });
    expWhere.addEventListener('blur', loadExperiments);
  }

  window.PVModules = {
    init: init,
    loadGrowth: loadGrowth,
    loadFunnelTab: loadFunnelTab,
    loadExperiments: loadExperiments,
    rerenderTheme: function () {
      if (growthData) { renderGrowthChart(); renderGrowthCompare(); }
      if (lastExpData) renderExperiments(lastExpData);
    },
  };
})();
