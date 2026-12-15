/**
 * pvuv.ai Phase 6: Pro Analytics Suite Frontend Module (`site-pro.js`).
 * Plain vanilla JS, zero dependencies, full Light/Dark & i18n support.
 *
 * Powers:
 *   1. GSC Native Keyword <-> Conversion Fusion panel (inside Growth -> SEO sub-tab)
 *   2. Saved Segments dropdown, Save-as-Segment modal & Dual-Segment Side-by-Side Comparison
 *   3. Auto Outbound Links, File Downloads & Site Search panel (Overview + Behavior)
 *   4. Opt-in Anonymous Form Abandonment funnel view (Behavior -> Forms sub-tab)
 *   5. First-Party Anti-AdBlocker Proxy Wizard + S2S Events snippets (Embed modal)
 *   6. Streaming Data Export & R2 Auto-Backup modal
 */
(function () {
  var C = null;
  var segmentsCache = { segments: [], presets: [] };
  var autoTab = 'outbound';
  var gscView = 'queries';
  var gscSearch = '';
  var lastS2sKey = '';

  function isZh() {
    return (window.PVI18N && window.PVI18N.lang === 'zh') || document.documentElement.getAttribute('lang') === 'zh';
  }
  function segLabel(seg) {
    if (!seg) return '';
    return (isZh() && seg.name_zh) ? seg.name_zh : seg.name;
  }
  async function copyText(str, btn) {
    try {
      await navigator.clipboard.writeText(str);
    } catch (e) {
      var ta = document.createElement('textarea');
      ta.value = str;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    if (btn) {
      var prev = btn.textContent;
      btn.textContent = C.t('Copied!');
      setTimeout(function () { btn.textContent = prev; }, 1600);
    }
  }
  function fmtTs(ts) {
    if (!ts) return '–';
    try { return new Date(ts).toISOString().slice(0, 16).replace('T', ' '); } catch (e) { return '–'; }
  }
  function fmtBytes(b) {
    if (!b) return '0 B';
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1048576).toFixed(2) + ' MB';
  }
  function showWideModal(title, html) {
    C.openModal(title, html);
    var box = document.querySelector('#modal .modal-box');
    if (box) box.classList.add('wide');
  }
  function deltaTag(v, invert) {
    if (v == null || !isFinite(v)) return '<span class="delta-badge flat">–</span>';
    if (Math.abs(v) < 0.05) return '<span class="delta-badge flat">0%</span>';
    var good = invert ? v < 0 : v > 0;
    return '<span class="delta-badge ' + (good ? 'up' : 'down') + '">' + (v > 0 ? '+' : '') + v.toFixed(1) + '%</span>';
  }

  function runQueued(fn) {
    var q = (C && C.runQueuedApi) || window.__pvRunQueuedApi;
    return typeof q === 'function' ? q(fn) : fn();
  }

  // =========================================================================
  // 1. SAVED SEGMENTS DROPDOWN, SAVE DIALOG & DUAL-SEGMENT COMPARISON
  // =========================================================================
  async function fetchSegments() {
    try {
      var data = await runQueued(async function () {
        var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/segments'));
        return r.ok ? r.json() : null;
      });
      if (data) segmentsCache = data;
    } catch (e) { /* keep cache */ }
    return segmentsCache;
  }

  function renderSegmentsPopover() {
    var pop = document.getElementById('segPop');
    if (!pop) return;
    var presets = segmentsCache.presets || [];
    var saved = segmentsCache.segments || [];

    var presetRows = presets.map(function (p) {
      return '<button type="button" class="menu-item seg-pick" data-seg-id="' + C.esc(p.id) + '" data-preset="1">'
        + '<span class="dot" style="background:' + C.esc(p.color) + '"></span>'
        + '<span style="flex:1;text-align:left">' + C.esc(segLabel(p)) + '</span>'
        + '<span class="muted" style="font-size:11px">' + (p.filters || []).length + ' ' + C.te('rules') + '</span>'
        + '</button>';
    }).join('');

    var savedRows = saved.length
      ? saved.map(function (s) {
        return '<div class="seg-row">'
          + '<button type="button" class="menu-item seg-pick" data-seg-id="' + C.esc(s.id) + '" style="flex:1">'
          + '<span class="dot" style="background:' + C.esc(s.color || '#2563eb') + '"></span>'
          + '<span style="flex:1;text-align:left">' + C.esc(s.name) + '</span>'
          + '<span class="muted" style="font-size:11px">' + (s.filters || []).length + '</span>'
          + '</button>'
          + '<button type="button" class="ux-btn" data-seg-del="' + C.esc(s.id) + '" title="' + C.te('Delete') + '">×</button>'
          + '</div>';
      }).join('')
      : '<div class="muted" style="font-size:12px;padding:4px 10px 8px">' + C.te('No custom segments yet. Apply filters and click "Save as segment".') + '</div>';

    pop.innerHTML = '<div class="seg-sec-hd">' + C.te('Starter presets') + '</div>' + presetRows
      + '<div class="menu-sep"></div>'
      + '<div class="seg-sec-hd">' + C.te('Saved segments') + '</div>' + savedRows
      + '<div class="menu-sep"></div>'
      + '<button type="button" class="menu-item" id="segPopCompare">⚖ ' + C.te('Compare two segments (A vs B)') + '</button>';

    pop.querySelectorAll('.seg-pick').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.segId;
        var all = presets.concat(saved);
        var found = all.find(function (x) { return x.id === id; });
        pop.hidden = true;
        if (found && C.applySegmentFilters) C.applySegmentFilters(found.filters || []);
      });
    });
    pop.querySelectorAll('[data-seg-del]').forEach(function (btn) {
      btn.addEventListener('click', async function (ev) {
        ev.stopPropagation();
        await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/segments/' + encodeURIComponent(btn.dataset.segDel), { method: 'DELETE' }));
        await fetchSegments();
        renderSegmentsPopover();
      });
    });
    var cmp = document.getElementById('segPopCompare');
    if (cmp) cmp.addEventListener('click', function () { pop.hidden = true; openSegmentCompareModal(); });
  }

  function openSaveSegmentModal() {
    var cur = C.getFilters ? C.getFilters() : [];
    if (!cur.length) return;
    var filterSummary = cur.map(function (f) {
      return '<span class="chip' + (f.op === 'exclude' ? ' exclude' : '') + '">' + (f.op === 'exclude' ? '≠ ' : '') + C.esc(f.dim) + ': <b>' + C.esc(f.value) + '</b></span>';
    }).join(' ');
    var colors = ['#2563eb', '#10b981', '#7c3aed', '#d97706', '#dc2626', '#0891b2'];
    C.openModal('💾 ' + C.t('Save as segment'),
      '<form id="saveSegForm" style="display:grid;gap:12px">'
      + '<div style="display:flex;flex-wrap:wrap;gap:6px">' + filterSummary + '</div>'
      + '<label style="display:block;font-size:12.5px;color:var(--muted)">' + C.te('Segment name')
      + '<input id="segNameInp" required maxlength="80" placeholder="' + C.esc(C.t('e.g. US Organic High-Intent')) + '" style="width:100%;margin-top:4px"></label>'
      + '<label style="display:block;font-size:12.5px;color:var(--muted)">' + C.te('Description (optional)')
      + '<input id="segDescInp" maxlength="200" placeholder="' + C.esc(C.t('Used for weekly comparison & SEO checks')) + '" style="width:100%;margin-top:4px"></label>'
      + '<div style="display:flex;align-items:center;gap:8px"><span class="muted" style="font-size:12.5px">' + C.te('Color') + ':</span>'
      + colors.map(function (col, idx) {
        return '<label style="cursor:pointer;display:inline-flex;align-items:center;gap:3px"><input type="radio" name="segCol" value="' + col + '"' + (idx === 0 ? ' checked' : '') + '><span class="dot" style="background:' + col + ';width:12px;height:12px;margin:0"></span></label>';
      }).join('')
      + '</div>'
      + '<div style="display:flex;justify-content:flex-end;gap:8px">'
      + '<button type="button" class="btn" id="segCancelBtn">' + C.te('Cancel') + '</button>'
      + '<button type="submit" class="btn primary">' + C.te('Save segment') + '</button>'
      + '</div></form>');
    document.getElementById('segCancelBtn').onclick = C.closeModal;
    document.getElementById('segNameInp').focus();
    document.getElementById('saveSegForm').addEventListener('submit', async function (e) {
      e.preventDefault();
      var name = document.getElementById('segNameInp').value.trim();
      if (!name) return;
      var desc = document.getElementById('segDescInp').value.trim();
      var colEl = document.querySelector('input[name="segCol"]:checked');
      var color = colEl ? colEl.value : '#2563eb';
      var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/segments', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: name, description: desc, color: color, filters: cur }),
      }));
      if (r.ok) {
        await fetchSegments();
        C.closeModal();
      }
    });
  }

  function dualLineChartSvg(series, segA, segB) {
    var pts = (series || []).filter(function (p) { return p.status !== 'future'; });
    if (!pts.length) return '<p class="muted">' + C.te('no data yet') + '</p>';
    var W = 940, H = 210, PL = 46, PR = 18, PT = 16, PB = 28;
    var maxV = Math.max(1, ...pts.map(function (p) { return Math.max(Number(p.a || 0), Number(p.b || 0)); }));
    var xs = function (i) { return PL + (i * (W - PL - PR)) / Math.max(pts.length - 1, 1); };
    var ys = function (v) { return H - PB - ((Number(v || 0)) * (H - PT - PB)) / maxV; };
    var polyA = pts.map(function (p, i) { return xs(i).toFixed(1) + ',' + ys(p.a).toFixed(1); }).join(' ');
    var polyB = pts.map(function (p, i) { return xs(i).toFixed(1) + ',' + ys(p.b).toFixed(1); }).join(' ');
    var colA = segA.color || '#2563eb';
    var colB = segB.color || '#10b981';
    if (colA === colB) colB = '#10b981';
    var step = Math.max(1, Math.ceil(pts.length / 8));
    var gridLines = [0, 0.5, 1].map(function (f) {
      var y = ys(maxV * f);
      return '<line x1="' + PL + '" y1="' + y.toFixed(1) + '" x2="' + (W - PR) + '" y2="' + y.toFixed(1) + '" stroke="var(--chart-grid)" stroke-width="1"/>'
        + '<text x="' + (PL - 6) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" style="fill:var(--muted);font-size:10.5px">' + C.fmt(Math.round(maxV * f)) + '</text>';
    }).join('');
    var xLabels = pts.map(function (p, i) {
      if (i % step !== 0 && i !== pts.length - 1) return '';
      return '<text x="' + xs(i).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" style="fill:var(--muted);font-size:10.5px">' + C.esc(p.label) + '</text>';
    }).join('');
    var dots = pts.map(function (p, i) {
      return '<circle cx="' + xs(i).toFixed(1) + '" cy="' + ys(p.a).toFixed(1) + '" r="3" fill="' + colA + '"><title>' + C.esc(p.label + ' · ' + segA.name + ': ' + C.fmt(p.a)) + '</title></circle>'
        + '<circle cx="' + xs(i).toFixed(1) + '" cy="' + ys(p.b).toFixed(1) + '" r="3" fill="' + colB + '"><title>' + C.esc(p.label + ' · ' + segB.name + ': ' + C.fmt(p.b)) + '</title></circle>';
    }).join('');
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;display:block">'
      + gridLines
      + '<polyline points="' + polyA + '" fill="none" stroke="' + colA + '" stroke-width="2.4" stroke-linejoin="round"/>'
      + '<polyline points="' + polyB + '" fill="none" stroke="' + colB + '" stroke-width="2.4" stroke-dasharray="6 3" stroke-linejoin="round"/>'
      + dots + xLabels + '</svg>'
      + '<div class="legend" style="margin-top:6px">'
      + '<span><i class="dot" style="background:' + colA + '"></i><b>A:</b> ' + C.esc(segA.name) + '</span>'
      + '<span><i class="dot" style="background:' + colB + '"></i><b>B:</b> ' + C.esc(segB.name) + '</span>'
      + '</div>';
  }

  async function openSegmentCompareModal(defaultA, defaultB) {
    showWideModal('⚖ ' + C.t('Compare segments (A vs B)'), '<p class="loading">' + C.te('loading…') + '</p>');
    await fetchSegments();
    var allSegs = [{ id: 'all', name: C.t('All visitors'), name_zh: '全部访客', color: '#64748b' }]
      .concat(segmentsCache.presets || [])
      .concat(segmentsCache.segments || []);
    var pickA = defaultA || (segmentsCache.segments && segmentsCache.segments[0] ? segmentsCache.segments[0].id : 'preset_us_organic');
    var pickB = defaultB || 'preset_mobile';
    if (pickA === pickB) pickB = 'all';

    var optsHtml = function (selected) {
      return allSegs.map(function (s) {
        return '<option value="' + C.esc(s.id) + '"' + (s.id === selected ? ' selected' : '') + '>' + C.esc(segLabel(s)) + '</option>';
      }).join('');
    };

    var body = document.getElementById('modalBody');
    body.innerHTML = '<div class="deep-ctrls" style="margin-bottom:14px">'
      + '<label style="font-size:12.5px"><b>A:</b> <select id="cmpSegA">' + optsHtml(pickA) + '</select></label>'
      + '<span class="muted">vs</span>'
      + '<label style="font-size:12.5px"><b>B:</b> <select id="cmpSegB">' + optsHtml(pickB) + '</select></label>'
      + '<select id="cmpMetric" aria-label="Metric">'
      + '<option value="uv">' + C.te('Visitors') + '</option>'
      + '<option value="pv">' + C.te('Pageviews') + '</option>'
      + '<option value="sessions">' + C.te('Sessions') + '</option>'
      + '</select>'
      + '<button type="button" class="btn sm primary" id="cmpRunBtn">' + C.te('Run compare') + '</button>'
      + '</div>'
      + '<div id="cmpResult"><p class="loading">' + C.te('loading…') + '</p></div>';

    async function runCompare() {
      var resEl = document.getElementById('cmpResult');
      if (!resEl) return;
      resEl.innerHTML = '<p class="loading">' + C.te('loading…') + '</p>';
      var a = document.getElementById('cmpSegA').value;
      var b = document.getElementById('cmpSegB').value;
      var metric = document.getElementById('cmpMetric').value;
      try {
        var cmpOut = await runQueued(async function () {
          var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site)
            + '/segments/compare?period=' + encodeURIComponent(C.getPeriod())
            + '&a=' + encodeURIComponent(a)
            + '&b=' + encodeURIComponent(b)
            + '&metric=' + encodeURIComponent(metric)));
          return { ok: r.ok, d: await r.json() };
        });
        var d = cmpOut.d;
        if (!cmpOut.ok) { resEl.innerHTML = '<p class="muted">' + C.esc(d.error || 'failed') + '</p>'; return; }
        var kA = d.segment_a.kpis, kB = d.segment_b.kpis, dl = d.deltas || {};
        var nameA = segLabel(allSegs.find(function (x) { return x.id === a; })) || d.segment_a.name;
        var nameB = segLabel(allSegs.find(function (x) { return x.id === b; })) || d.segment_b.name;
        var colA = d.segment_a.color || '#2563eb';
        var colB = d.segment_b.color === colA ? '#10b981' : (d.segment_b.color || '#10b981');
        var rows = [
          [C.t('Visitors'), C.fmt(kA.uv), C.fmt(kB.uv), deltaTag(dl.uv, false)],
          [C.t('Pageviews'), C.fmt(kA.pv), C.fmt(kB.pv), deltaTag(dl.pv, false)],
          [C.t('Bounce rate'), kA.bounce_rate == null ? '–' : C.pctf(kA.bounce_rate), kB.bounce_rate == null ? '–' : C.pctf(kB.bounce_rate), deltaTag(dl.bounce_rate, true)],
          [C.t('Engaged time'), C.dur(kA.avg_duration_ms), C.dur(kB.avg_duration_ms), deltaTag(dl.avg_duration_ms, false)],
          [C.t('Conversion rate'), C.pctf(kA.conversion_rate), C.pctf(kB.conversion_rate), deltaTag(dl.conversion_rate, false)],
          ['RPV', C.money(kA.rpv), C.money(kB.rpv), deltaTag(dl.rpv, false)],
          [C.t('Returning share'), C.pctf(kA.returning_share), C.pctf(kB.returning_share), deltaTag(dl.returning_share, false)],
          [C.t('D7 retention'), kA.d7_retention == null ? '–' : C.pctf(kA.d7_retention), kB.d7_retention == null ? '–' : C.pctf(kB.d7_retention), deltaTag(dl.d7_retention, false)],
        ];
        resEl.innerHTML = '<div class="panel" style="margin-bottom:14px">'
          + dualLineChartSvg(d.series, { name: nameA, color: colA }, { name: nameB, color: colB })
          + '</div>'
          + '<table><tr><th>' + C.te('Metric') + '</th>'
          + '<th class="num"><span class="dot" style="background:' + colA + '"></span>' + C.esc(nameA) + '</th>'
          + '<th class="num"><span class="dot" style="background:' + colB + '"></span>' + C.esc(nameB) + '</th>'
          + '<th class="num">' + C.te('A vs B') + '</th></tr>'
          + rows.map(function (row) {
            return '<tr><td><b>' + C.esc(row[0]) + '</b></td><td class="num"><b>' + row[1] + '</b></td><td class="num">' + row[2] + '</td><td class="num">' + row[3] + '</td></tr>';
          }).join('') + '</table>';
      } catch (e) {
        resEl.innerHTML = '<p class="muted">' + C.te('no data yet') + '</p>';
      }
    }

    document.getElementById('cmpRunBtn').addEventListener('click', runCompare);
    document.getElementById('cmpSegA').addEventListener('change', runCompare);
    document.getElementById('cmpSegB').addEventListener('change', runCompare);
    document.getElementById('cmpMetric').addEventListener('change', runCompare);
    runCompare();
  }

  // =========================================================================
  // 2. GSC NATIVE KEYWORD <-> CONVERSION FUSION PANEL (GROWTH -> SEO)
  // =========================================================================
  async function loadGscPanel() {
    var host = document.getElementById('seoPanel');
    if (!host) return;
    host.innerHTML = '<div class="panel"><p class="loading">' + C.te('loading…') + '</p></div>';
    try {
      var qs = '&limit=80' + (gscSearch ? '&q=' + encodeURIComponent(gscSearch) : '');
      var d = await C.get('gsc', qs);
      renderGscPanel(host, d);
    } catch (e) {
      host.innerHTML = '<div class="panel"><p class="muted">' + C.te('no data yet') + '</p></div>';
    }
  }

  function renderGscPanel(host, d) {
    var conn = d.connection || {};
    var sum = d.summary || {};
    var opps = d.opportunities || [];
    var queries = d.queries || [];
    var pages = d.pages || [];

    var badgeCls = conn.status === 'connected' ? 'good' : conn.status === 'error' ? 'bad' : conn.status === 'csv_only' ? 'info' : '';
    var statusTxt = conn.status === 'connected'
      ? C.t('Connected') + ' (' + C.esc(conn.auth_type) + ')'
      : conn.status === 'csv_only'
        ? C.t('CSV / JSON import mode')
        : conn.status === 'error'
          ? C.t('Sync error')
          : C.t('Not connected');

    var headerBar = '<div class="panel" style="margin-bottom:14px">'
      + '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">'
      + '<span class="tag ' + badgeCls + '">' + statusTxt + '</span>'
      + (conn.property_url ? '<code>' + C.esc(conn.property_url) + '</code>' : '')
      + (conn.client_email ? '<span class="muted" style="font-size:12px">' + C.esc(conn.client_email) + '</span>' : '')
      + (conn.last_synced_at ? '<span class="muted" style="font-size:12px">' + C.te('Last sync') + ': ' + C.esc(fmtTs(conn.last_synced_at)) + ' (' + C.fmt(conn.total_rows || 0) + ' ' + C.te('rows') + ')</span>' : '')
      + '<div style="margin-left:auto;display:flex;gap:8px;flex-wrap:wrap">'
      + ((conn.auth_type === 'service_account' || conn.auth_type === 'oauth')
        ? '<button type="button" class="btn sm primary" id="gscSyncNow">🔄 ' + C.te('Sync now') + '</button>' : '')
      + '<button type="button" class="btn sm" id="gscSetupBtn">⚙ ' + C.te('Connect / Import GSC') + '</button>'
      + '</div></div>'
      + (conn.last_error ? '<div style="margin-top:8px;font-size:12px;color:var(--bad-text)">⚠ ' + C.esc(conn.last_error) + '</div>' : '')
      + '</div>';

    var kpis = '<div class="cards cards-5" style="margin-bottom:14px">'
      + '<div class="card"><div class="v">' + C.fmt(sum.total_impressions || 0) + '</div><div class="k">' + C.te('Impressions') + '</div><div class="h">' + C.fmt(sum.unique_queries || 0) + ' ' + C.te('queries') + '</div></div>'
      + '<div class="card"><div class="v">' + C.fmt(sum.total_clicks || 0) + '</div><div class="k">' + C.te('Search clicks') + '</div></div>'
      + '<div class="card"><div class="v">' + C.pctf(sum.avg_ctr || 0) + '</div><div class="k">' + C.te('Average CTR') + '</div></div>'
      + '<div class="card"><div class="v">' + (sum.avg_position ? Number(sum.avg_position).toFixed(1) : '–') + '</div><div class="k">' + C.te('Avg position') + '</div></div>'
      + '<div class="card" style="border-left:3px solid var(--accent)"><div class="v" style="color:var(--info)">' + C.fmt(sum.opportunities_count || 0) + '</div><div class="k">💎 ' + C.te('Page-1 opportunities') + '</div><div class="h">' + C.te('Position 4–15') + '</div></div>'
      + '</div>';

    var oppHtml = '<div class="panel" style="margin-bottom:14px">'
      + '<div class="sec-head" style="margin-top:0"><h2>💎 ' + C.te('Striking-distance SEO opportunities (Pos 4–15)') + '</h2></div>'
      + '<p class="muted" style="margin:0 0 10px;font-size:12.5px">' + C.te('High-impression queries ranking #4–#15 fused with real landing-page visitors, bounce rate, conversions, and RPV.') + '</p>'
      + (opps.length
        ? '<table><tr><th>' + C.te('Query') + '</th><th>' + C.te('Landing page') + '</th><th class="num">' + C.te('Pos') + '</th><th class="num">' + C.te('Impressions') + '</th><th class="num">' + C.te('Clicks') + '</th><th class="num">CTR</th><th class="num">' + C.te('Real UV') + '</th><th class="num">' + C.te('Bounce') + '</th><th class="num">' + C.te('Conv.') + '</th><th class="num">RPV</th><th class="num">' + C.te('Score') + '</th><th></th></tr>'
          + opps.map(function (o, idx) {
            return '<tr><td><b>' + C.esc(o.query) + '</b><div class="muted" style="font-size:11px">+' + C.fmt(o.estimated_extra_clicks) + ' ' + C.te('est. clicks at top 3') + '</div></td>'
              + '<td><code>' + C.esc(o.landing_page) + '</code></td>'
              + '<td class="num"><span class="tag info">#' + Number(o.position).toFixed(1) + '</span></td>'
              + '<td class="num">' + C.fmt(o.impressions) + '</td>'
              + '<td class="num">' + C.fmt(o.clicks) + '</td>'
              + '<td class="num muted">' + C.pctf(o.ctr) + '</td>'
              + '<td class="num">' + C.fmt(o.real_visitors) + '</td>'
              + '<td class="num">' + (o.bounce_rate == null ? '–' : C.pctf(o.bounce_rate)) + '</td>'
              + '<td class="num">' + (o.conversions ? '<span class="tag good">' + C.fmt(o.conversions) + '</span>' : '<span class="muted">0</span>') + '</td>'
              + '<td class="num">' + (o.rpv ? C.money(o.rpv) : '<span class="muted">–</span>') + '</td>'
              + '<td class="num"><b>' + o.opportunity_score + '</b></td>'
              + '<td class="num nowrap"><button type="button" class="agent-btn" data-gsc-agent="' + idx + '">🤖 ' + C.te('Agent') + '</button></td></tr>';
          }).join('') + '</table>'
        : '<p class="muted">' + C.te('No Position 4–15 opportunities yet. Connect Google Search Console or import a GSC CSV export above.') + '</p>')
      + '</div>';

    var fusionRows = gscView === 'pages' ? pages : queries;
    var fusionTbl = '<div class="panel">'
      + '<div class="deep-ctrls" style="margin-bottom:10px">'
      + '<span class="tabs" id="gscViewTabs">'
      + '<button type="button" data-gv="queries"' + (gscView === 'queries' ? ' class="active"' : '') + '>' + C.te('By keyword') + ' (' + queries.length + ')</button>'
      + '<button type="button" data-gv="pages"' + (gscView === 'pages' ? ' class="active"' : '') + '>' + C.te('By landing page') + ' (' + pages.length + ')</button>'
      + '</span>'
      + '<input id="gscSearchInp" type="search" value="' + C.esc(gscSearch) + '" placeholder="' + C.esc(C.t('Filter keywords or pages…')) + '" style="margin-left:auto;min-width:210px">'
      + '</div>'
      + (fusionRows.length
        ? (gscView === 'pages'
          ? '<table><tr><th>' + C.te('Landing page') + '</th><th>' + C.te('Top query') + '</th><th class="num">' + C.te('Impressions') + '</th><th class="num">' + C.te('Clicks') + '</th><th class="num">CTR</th><th class="num">' + C.te('Pos') + '</th><th class="num">' + C.te('Real UV') + '</th><th class="num">' + C.te('Bounce') + '</th><th class="num">' + C.te('Conv.') + '</th><th class="num">RPV</th></tr>'
            + pages.map(function (p) {
              return '<tr><td><code>' + C.esc(p.page) + '</code></td><td>' + C.esc(p.top_query) + ' <span class="muted">(' + p.query_count + ')</span></td>'
                + '<td class="num">' + C.fmt(p.impressions) + '</td><td class="num"><b>' + C.fmt(p.clicks) + '</b></td>'
                + '<td class="num muted">' + C.pctf(p.ctr) + '</td><td class="num">' + Number(p.position).toFixed(1) + '</td>'
                + '<td class="num">' + C.fmt(p.real_visitors) + '</td><td class="num">' + (p.bounce_rate == null ? '–' : C.pctf(p.bounce_rate)) + '</td>'
                + '<td class="num">' + C.fmt(p.conversions) + '</td><td class="num">' + (p.rpv ? C.money(p.rpv) : '–') + '</td></tr>';
            }).join('') + '</table>'
          : '<table><tr><th>' + C.te('Query') + '</th><th>' + C.te('Landing page') + '</th><th class="num">' + C.te('Impressions') + '</th><th class="num">' + C.te('Clicks') + '</th><th class="num">CTR</th><th class="num">' + C.te('Pos') + '</th><th class="num">' + C.te('Real UV') + '</th><th class="num">' + C.te('Bounce') + '</th><th class="num">' + C.te('Conv.') + '</th><th class="num">RPV</th></tr>'
            + queries.map(function (q) {
              return '<tr><td><b>' + C.esc(q.query) + '</b>' + (q.is_opportunity ? ' <span class="tag info">💎</span>' : '') + '</td>'
                + '<td><code>' + C.esc(q.landing_page) + '</code></td>'
                + '<td class="num">' + C.fmt(q.impressions) + '</td><td class="num"><b>' + C.fmt(q.clicks) + '</b></td>'
                + '<td class="num muted">' + C.pctf(q.ctr) + '</td><td class="num">' + Number(q.position).toFixed(1) + '</td>'
                + '<td class="num">' + C.fmt(q.real_visitors) + '</td><td class="num">' + (q.bounce_rate == null ? '–' : C.pctf(q.bounce_rate)) + '</td>'
                + '<td class="num">' + C.fmt(q.conversions) + '</td><td class="num">' + (q.rpv ? C.money(q.rpv) : '–') + '</td></tr>';
            }).join('') + '</table>')
        : '<p class="muted">' + C.te('No GSC keyword data for this date range yet. Click "Connect / Import GSC" to sync or upload a GSC CSV.') + '</p>')
      + '</div>';

    host.innerHTML = headerBar + kpis + oppHtml + fusionTbl;

    var syncBtn = document.getElementById('gscSyncNow');
    if (syncBtn) syncBtn.addEventListener('click', async function () {
      syncBtn.disabled = true;
      syncBtn.textContent = C.t('Syncing…');
      try {
        await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/gsc/sync', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
      } catch (e) { /* handled on reload */ }
      loadGscPanel();
    });
    document.getElementById('gscSetupBtn').addEventListener('click', function () { openGscSetupModal(conn); });
    host.querySelectorAll('#gscViewTabs button').forEach(function (b) {
      b.addEventListener('click', function () { gscView = b.dataset.gv; renderGscPanel(host, d); });
    });
    var sInp = document.getElementById('gscSearchInp');
    if (sInp) sInp.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { gscSearch = sInp.value.trim(); loadGscPanel(); }
    });
    host.querySelectorAll('[data-gsc-agent]').forEach(function (b) {
      b.addEventListener('click', function () {
        var o = opps[Number(b.dataset.gscAgent)];
        if (o && window.PVAgent) {
          window.PVAgent.openHandoffModal(C.site, {
            title: 'Push SEO query "' + o.query + '" (Pos #' + o.position + ') on ' + o.landing_page + ' to Top 3',
            source_type: 'manual',
            target_path: o.landing_page,
            metric_key: 'bounce_rate',
            baseline_value: Number(o.position || 0),
            target_direction: 'down',
            agent_context: o,
          });
        }
      });
    });
  }

  function openGscSetupModal(conn) {
    var domain = C.getPrimaryDomain ? C.getPrimaryDomain() : 'example.com';
    var defProp = (conn && conn.property_url && conn.property_url !== 'csv-import') ? conn.property_url : ('sc-domain:' + domain);
    var sampleCsv = 'Date,Query,Page,Clicks,Impressions,CTR,Position\n'
      + new Date().toISOString().slice(0, 10) + ',free online tool,https://' + domain + '/,42,890,4.7%,6.4';

    showWideModal('🔍 ' + C.t('Google Search Console Setup & CSV Import'),
      '<div class="hub-tabs" id="gscSetupTabs">'
      + '<button type="button" data-gt="import" class="active">📄 ' + C.te('CSV / JSON Import (Instant)') + '</button>'
      + '<button type="button" data-gt="sa">🔑 ' + C.te('Service Account JSON') + '</button>'
      + '<button type="button" data-gt="oauth">🔐 ' + C.te('Google OAuth Token') + '</button>'
      + '</div>'
      + '<div id="gscTabImport">'
      + '<p class="muted" style="font-size:12.5px;margin:0 0 8px">' + C.te('Upload or paste a Google Search Console CSV export (English or Chinese headers) or JSON rows array. Immediately unlocks Keyword <-> Conversion Fusion.') + '</p>'
      + '<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap">'
      + '<input type="file" id="gscCsvFile" accept=".csv,.json,.txt">'
      + '<button type="button" class="btn sm" id="gscLoadSample">' + C.te('Insert sample CSV') + '</button>'
      + '</div>'
      + '<textarea id="gscImportText" rows="7" style="width:100%;font:12px var(--mono)" placeholder="Date,Query,Page,Clicks,Impressions,CTR,Position"></textarea>'
      + '<div style="display:flex;align-items:center;gap:10px;margin-top:10px">'
      + '<button type="button" class="btn primary" id="gscImportSubmit">' + C.te('Import GSC data') + '</button>'
      + '<span class="muted" id="gscImportMsg" style="font-size:12.5px"></span>'
      + '</div></div>'
      + '<div id="gscTabSa" hidden>'
      + '<p class="muted" style="font-size:12.5px;margin:0 0 8px">' + C.te('Add your Google Cloud Service Account email as a Restricted user in Search Console, then paste its JSON key below (encrypted at rest with AES-256-GCM).') + '</p>'
      + '<label style="display:block;font-size:12.5px;margin-bottom:8px">' + C.te('GSC Property URL')
      + '<input id="gscSaProp" value="' + C.esc(defProp) + '" style="width:100%;margin-top:4px" placeholder="sc-domain:example.com or https://example.com/"></label>'
      + '<label style="display:block;font-size:12.5px">' + C.te('Service Account JSON')
      + '<textarea id="gscSaJson" rows="6" style="width:100%;margin-top:4px;font:12px var(--mono)" placeholder=\'{"type":"service_account","client_email":"...","private_key":"-----BEGIN PRIVATE KEY-----..."}\'></textarea></label>'
      + '<div style="display:flex;align-items:center;gap:10px;margin-top:10px">'
      + '<button type="button" class="btn primary" id="gscSaSave">' + C.te('Save & connect') + '</button>'
      + (conn && conn.connected ? '<button type="button" class="btn danger" id="gscDisconnect">' + C.te('Disconnect') + '</button>' : '')
      + '<span class="muted" id="gscSaMsg" style="font-size:12.5px"></span>'
      + '</div></div>'
      + '<div id="gscTabOauth" hidden>'
      + '<p class="muted" style="font-size:12.5px;margin:0 0 8px">' + C.te('Connect using an OAuth 2.0 refresh token authorized for webmasters.readonly. Leave client ID/secret blank to reuse the deployment Google OAuth credentials.') + '</p>'
      + '<label style="display:block;font-size:12.5px;margin-bottom:8px">' + C.te('GSC Property URL')
      + '<input id="gscOaProp" value="' + C.esc(defProp) + '" style="width:100%;margin-top:4px"></label>'
      + '<label style="display:block;font-size:12.5px;margin-bottom:8px">' + C.te('OAuth Refresh Token')
      + '<input id="gscOaRefresh" type="password" style="width:100%;margin-top:4px" placeholder="1//0g..."></label>'
      + '<div class="grid2">'
      + '<label style="display:block;font-size:12.5px">' + C.te('Client ID (optional)') + '<input id="gscOaCid" style="width:100%;margin-top:4px"></label>'
      + '<label style="display:block;font-size:12.5px">' + C.te('Client Secret (optional)') + '<input id="gscOaSec" type="password" style="width:100%;margin-top:4px"></label>'
      + '</div>'
      + '<div style="display:flex;align-items:center;gap:10px;margin-top:10px">'
      + '<button type="button" class="btn primary" id="gscOaSave">' + C.te('Save & connect') + '</button>'
      + '<span class="muted" id="gscOaMsg" style="font-size:12.5px"></span>'
      + '</div></div>');

    document.querySelectorAll('#gscSetupTabs button').forEach(function (b) {
      b.addEventListener('click', function () {
        document.querySelectorAll('#gscSetupTabs button').forEach(function (x) { x.classList.toggle('active', x === b); });
        document.getElementById('gscTabImport').hidden = b.dataset.gt !== 'import';
        document.getElementById('gscTabSa').hidden = b.dataset.gt !== 'sa';
        document.getElementById('gscTabOauth').hidden = b.dataset.gt !== 'oauth';
      });
    });
    document.getElementById('gscLoadSample').onclick = function () { document.getElementById('gscImportText').value = sampleCsv; };
    document.getElementById('gscCsvFile').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) return;
      var fr = new FileReader();
      fr.onload = function () { document.getElementById('gscImportText').value = String(fr.result || ''); };
      fr.readAsText(f);
    });
    document.getElementById('gscImportSubmit').onclick = async function () {
      var raw = document.getElementById('gscImportText').value.trim();
      var msg = document.getElementById('gscImportMsg');
      if (!raw) { msg.textContent = C.t('Paste CSV or JSON first'); return; }
      msg.textContent = C.t('saving…');
      var payload = raw.startsWith('[') || raw.startsWith('{') ? (function () {
        try { var j = JSON.parse(raw); return Array.isArray(j) ? { rows: j } : j; } catch (e) { return { csv: raw }; }
      })() : { csv: raw };
      var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/gsc/import', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      }));
      var res = await r.json();
      if (r.ok) {
        msg.style.color = 'var(--good-text)';
        msg.textContent = C.t('Imported') + ' ' + C.fmt(res.imported) + ' ' + C.t('rows');
        loadGscPanel();
      } else {
        msg.style.color = 'var(--bad-text)';
        msg.textContent = res.error || C.t('failed');
      }
    };
    document.getElementById('gscSaSave').onclick = async function () {
      var msg = document.getElementById('gscSaMsg');
      msg.textContent = C.t('saving…');
      var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/gsc/connect', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          auth_type: 'service_account',
          property_url: document.getElementById('gscSaProp').value.trim(),
          service_account_json: document.getElementById('gscSaJson').value.trim(),
        }),
      }));
      var res = await r.json();
      if (r.ok) { C.closeModal(); loadGscPanel(); }
      else { msg.style.color = 'var(--bad-text)'; msg.textContent = res.error || C.t('failed'); }
    };
    document.getElementById('gscOaSave').onclick = async function () {
      var msg = document.getElementById('gscOaMsg');
      msg.textContent = C.t('saving…');
      var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/gsc/connect', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          auth_type: 'oauth',
          property_url: document.getElementById('gscOaProp').value.trim(),
          oauth: {
            refresh_token: document.getElementById('gscOaRefresh').value.trim(),
            client_id: document.getElementById('gscOaCid').value.trim() || undefined,
            client_secret: document.getElementById('gscOaSec').value.trim() || undefined,
          },
        }),
      }));
      var res = await r.json();
      if (r.ok) { C.closeModal(); loadGscPanel(); }
      else { msg.style.color = 'var(--bad-text)'; msg.textContent = res.error || C.t('failed'); }
    };
    var disc = document.getElementById('gscDisconnect');
    if (disc) disc.onclick = async function () {
      await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/gsc/connect', { method: 'DELETE' }));
      C.closeModal();
      loadGscPanel();
    };
  }

  // =========================================================================
  // 3. AUTO OUTBOUND LINKS, FILE DOWNLOADS & SITE SEARCH (OVERVIEW PANEL)
  // =========================================================================
  async function loadAutoEventsPanel() {
    var body = document.getElementById('autoEventsBody');
    if (!body) return;
    body.innerHTML = '<p class="loading">' + C.te('loading…') + '</p>';
    try {
      var d = await C.get('auto_events', '&limit=20');
      renderAutoEventsBody(body, d);
      document.querySelectorAll('#autoEventsTabs button').forEach(function (b) {
        b.onclick = function () {
          autoTab = b.dataset.atab;
          document.querySelectorAll('#autoEventsTabs button').forEach(function (x) { x.classList.toggle('active', x === b); });
          renderAutoEventsBody(body, d);
        };
      });
    } catch (e) {
      body.innerHTML = '<p class="muted">' + C.te('no data yet') + '</p>';
    }
  }

  function renderAutoEventsBody(el, d) {
    if (autoTab === 'outbound') {
      var rows = d.outbound || [];
      el.innerHTML = rows.length
        ? '<table><tr><th>' + C.te('Outbound target') + '</th><th>' + C.te('Host') + '</th><th class="num">' + C.te('Clicks') + '</th><th class="num">' + C.te('Visitors') + '</th></tr>'
          + rows.map(function (r) {
            return '<tr><td><a href="https://' + C.esc(r.target) + '" target="_blank" rel="noopener">' + C.esc(r.target) + ' ↗</a></td><td class="muted">' + C.esc(r.host) + '</td><td class="num"><b>' + C.fmt(r.clicks) + '</b></td><td class="num">' + C.fmt(r.visitors) + '</td></tr>';
          }).join('') + '</table>'
        : '<p class="muted">' + C.te('No outbound link clicks recorded in this period yet.') + '</p>';
    } else if (autoTab === 'downloads') {
      var drows = d.downloads || [];
      el.innerHTML = drows.length
        ? '<table><tr><th>' + C.te('File') + '</th><th>' + C.te('Type') + '</th><th class="num">' + C.te('Downloads') + '</th><th class="num">' + C.te('Visitors') + '</th></tr>'
          + drows.map(function (r) {
            return '<tr><td><b>' + C.esc(r.file) + '</b></td><td><span class="tag info">.' + C.esc(r.ext) + '</span></td><td class="num"><b>' + C.fmt(r.downloads) + '</b></td><td class="num">' + C.fmt(r.visitors) + '</td></tr>';
          }).join('') + '</table>'
        : '<p class="muted">' + C.te('No file downloads recorded in this period yet (.pdf, .zip, .png, .csv, …).') + '</p>';
    } else {
      var srows = d.site_search || [];
      el.innerHTML = srows.length
        ? '<table><tr><th>' + C.te('Search query') + '</th><th class="num">' + C.te('Searches') + '</th><th class="num">' + C.te('Visitors') + '</th><th class="num">' + C.te('Zero results') + '</th></tr>'
          + srows.map(function (r) {
            return '<tr><td><b>' + C.esc(r.query) + '</b></td><td class="num"><b>' + C.fmt(r.searches) + '</b></td><td class="num">' + C.fmt(r.visitors) + '</td>'
              + '<td class="num">' + (r.zero_results > 0 ? '<span class="tag warn">' + C.fmt(r.zero_results) + ' (' + C.pctf(r.zero_result_rate) + ')</span>' : '<span class="muted">0</span>') + '</td></tr>';
          }).join('') + '</table>'
        : '<p class="muted">' + C.te('No site searches captured yet (auto-reads ?q=, ?s=, ?search=, ?query=, ?keyword=).') + '</p>';
    }
  }

  // =========================================================================
  // 4. OPT-IN ANONYMOUS FORM ABANDONMENT VIEW (BEHAVIOR -> FORMS)
  // =========================================================================
  async function loadFormsBehavior() {
    var host = document.getElementById('behBody');
    if (!host) return;
    host.innerHTML = '<div class="panel"><p class="loading">' + C.te('loading…') + '</p></div>';
    try {
      var res = await Promise.all([C.get('forms'), C.get('auto_events', '&limit=15')]);
      var d = res[0], ae = res[1];
      var s = d.summary || {};
      var forms = d.forms || [];
      var cards = '<div class="cards cards-5" style="margin-bottom:14px">'
        + '<div class="card"><div class="v">' + C.fmt(s.total_forms || 0) + '</div><div class="k">' + C.te('Tracked forms') + '</div></div>'
        + '<div class="card"><div class="v">' + C.fmt(s.total_starts || 0) + '</div><div class="k">' + C.te('Form starts') + '</div></div>'
        + '<div class="card"><div class="v" style="color:var(--good-text)">' + C.fmt(s.total_submits || 0) + '</div><div class="k">' + C.te('Submits') + '</div></div>'
        + '<div class="card"><div class="v" style="color:var(--warn-text)">' + C.fmt(s.total_abandons || 0) + '</div><div class="k">' + C.te('Abandons') + '</div></div>'
        + '<div class="card"><div class="v">' + C.pctf(s.completion_rate || 0) + '</div><div class="k">' + C.te('Completion rate') + '</div></div>'
        + '</div>';

      var formsHtml = forms.length
        ? forms.map(function (f) {
          var compPct = Math.round((f.completion_rate || 0) * 100);
          var flds = f.fields || [];
          return '<div class="panel" style="margin-bottom:14px">'
            + '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px">'
            + '<b><code>' + C.esc(f.form) + '</code></b>'
            + '<span class="muted" style="font-size:12px">' + C.esc(f.path) + '</span>'
            + '<span class="tag ' + (compPct >= 50 ? 'good' : compPct >= 25 ? 'warn' : 'bad') + '">' + C.te('Completion') + ' ' + compPct + '%</span>'
            + (f.top_dropoff_field ? '<span class="tag warn">' + C.te('Top drop-off field') + ': <b>' + C.esc(f.top_dropoff_field) + '</b></span>' : '')
            + '</div>'
            + '<div class="frow"><div class="fbar-wrap"><div class="fbar" style="width:100%"></div><span class="flabel">1. ' + C.te('Form start') + '</span></div><div class="fstat"><b>' + C.fmt(f.starts) + '</b> (100%)</div></div>'
            + '<div class="frow"><div class="fbar-wrap"><div class="fbar" style="width:' + Math.max(2, compPct) + '%;background:rgba(22,163,74,.25)"></div><span class="flabel">2. ' + C.te('Form submit') + '</span></div><div class="fstat"><b>' + C.fmt(f.submits) + '</b> (' + compPct + '%)</div></div>'
            + (flds.length
              ? '<h3 style="margin:14px 0 8px">' + C.te('Anonymous field drop-off breakdown') + '</h3>'
                + '<table><tr><th>' + C.te('Field name / ID') + '</th><th class="num">' + C.te('Focuses') + '</th><th class="num">' + C.te('Blurs') + '</th><th class="num">' + C.te('Abandoned here') + '</th><th class="num">' + C.te('Drop-off share') + '</th></tr>'
                + flds.map(function (fl) {
                  return '<tr><td><code>' + C.esc(fl.field) + '</code></td><td class="num">' + C.fmt(fl.focuses) + '</td><td class="num">' + C.fmt(fl.blurs) + '</td>'
                    + '<td class="num">' + (fl.abandons_last_touched ? '<span class="tag warn">' + C.fmt(fl.abandons_last_touched) + '</span>' : '<span class="muted">0</span>') + '</td>'
                    + '<td class="num">' + (fl.dropoff_share ? C.pctf(fl.dropoff_share) : '<span class="muted">–</span>') + '</td></tr>';
                }).join('') + '</table>'
              : '')
            + '</div>';
        }).join('')
        : '<div class="panel" style="margin-bottom:14px">'
          + '<h3 style="margin:0 0 6px">' + C.te('Opt-in anonymous form abandonment tracking') + '</h3>'
          + '<p class="muted" style="margin:0 0 10px;font-size:13px">' + C.te('Zero overhead by default. Add data-forms="true" to your embed script to track anonymous field focus/blur/submit funnels — field values, passwords, and hidden inputs are NEVER read.') + '</p>'
          + '<pre class="code-block">&lt;script defer src="' + C.esc(location.origin) + '/f.js" data-site="' + C.esc(C.site) + '" data-forms="true"&gt;&lt;/script&gt;</pre>'
          + '</div>';

      var aeSum = (ae && ae.summary) || {};
      var aeCard = '<div class="panel"><div class="sec-head" style="margin-top:0"><h2>' + C.te('Auto-captured Outbound, Downloads & Site Search') + '</h2></div>'
        + '<div class="cards cards-3" style="margin-bottom:12px">'
        + '<div class="card"><div class="v">' + C.fmt(aeSum.outbound_clicks || 0) + '</div><div class="k">' + C.te('Outbound clicks') + '</div></div>'
        + '<div class="card"><div class="v">' + C.fmt(aeSum.downloads || 0) + '</div><div class="k">' + C.te('File downloads') + '</div></div>'
        + '<div class="card"><div class="v">' + C.fmt(aeSum.searches || 0) + '</div><div class="k">' + C.te('Site searches') + '</div></div>'
        + '</div></div>';

      host.innerHTML = cards + formsHtml + aeCard;
    } catch (e) {
      host.innerHTML = '<div class="panel"><p class="muted">' + C.te('no data yet') + '</p></div>';
    }
  }

  // =========================================================================
  // 5. EMBED MODAL WITH FIRST-PARTY PROXY WIZARD & S2S SERVER-SIDE EVENTS
  // =========================================================================
  function buildProxyConfigs(domain, prefix, ingestHost, consoleOrigin) {
    var cleanPrefix = '/' + String(prefix || '_pvuv').replace(/^\/+|\/+$/g, '');
    var workerCode = '// Cloudflare Worker — route: ' + domain + cleanPrefix + '/* (or stats.' + domain + cleanPrefix + '/*)\n'
      + 'export default {\n'
      + '  async fetch(req, env) {\n'
      + '    const url = new URL(req.url);\n'
      + '    const rest = url.pathname.slice(' + JSON.stringify(cleanPrefix) + '.length) || "/";\n'
      + '    if (req.method === "GET" && rest === "/f.js") {\n'
      + '      const r = await fetch("' + consoleOrigin + '/f.js", { cf: { cacheEverything: true, cacheTtl: 3600 } });\n'
      + '      const h = new Headers(r.headers); h.delete("set-cookie");\n'
      + '      return new Response(r.body, { status: r.status, headers: h });\n'
      + '    }\n'
      + '    const mapped = rest === "/e" || rest === "/e/in" ? "/in" : rest === "/e/v" ? "/v" : rest;\n'
      + '    if (req.method === "POST" && (mapped === "/in" || mapped === "/v")) {\n'
      + '      const cf = req.cf || {}, h = new Headers(req.headers);\n'
      + '      h.delete("cookie"); h.delete("authorization");\n'
      + '      h.set("x-pv-proxy", env.PROXY_TOKEN || ""); h.set("x-pv-proxied", "1");\n'
      + '      if (req.headers.get("cf-connecting-ip")) h.set("x-pv-ip", req.headers.get("cf-connecting-ip"));\n'
      + '      if (cf.asn != null) h.set("x-pv-asn", String(cf.asn));\n'
      + '      if (cf.asOrganization) h.set("x-pv-asorg", String(cf.asOrganization));\n'
      + '      if (cf.country) h.set("x-pv-country", cf.country);\n'
      + '      if (cf.region) h.set("x-pv-region", String(cf.region));\n'
      + '      if (cf.city) h.set("x-pv-city", String(cf.city));\n'
      + '      if (cf.timezone) h.set("x-pv-tz", cf.timezone);\n'
      + '      if (cf.httpProtocol) h.set("x-pv-http", cf.httpProtocol);\n'
      + '      if (cf.tlsVersion) h.set("x-pv-tlsv", cf.tlsVersion);\n'
      + '      return fetch("https://' + ingestHost + '" + mapped, { method: "POST", headers: h, body: req.body });\n'
      + '    }\n'
      + '    return new Response("not found", { status: 404 });\n'
      + '  }\n'
      + '};';

    var nextCode = '// next.config.ts\nexport default {\n  async rewrites() {\n    return [\n'
      + '      { source: "' + cleanPrefix + '/f.js", destination: "' + consoleOrigin + '/f.js" },\n'
      + '      { source: "' + cleanPrefix + '/e/:path*", destination: "https://' + ingestHost + '/:path*" },\n'
      + '      { source: "' + cleanPrefix + '/:path*", destination: "https://' + ingestHost + '/:path*" },\n'
      + '    ];\n  },\n};';

    var vercelCode = JSON.stringify({
      rewrites: [
        { source: cleanPrefix + '/f.js', destination: consoleOrigin + '/f.js' },
        { source: cleanPrefix + '/e/:path*', destination: 'https://' + ingestHost + '/:path*' },
        { source: cleanPrefix + '/:path*', destination: 'https://' + ingestHost + '/:path*' },
      ],
    }, null, 2);

    var nginxCode = 'location = ' + cleanPrefix + '/f.js {\n'
      + '  proxy_pass ' + consoleOrigin + '/f.js;\n'
      + '  proxy_ssl_server_name on;\n'
      + '  proxy_hide_header Set-Cookie;\n'
      + '}\nlocation ^~ ' + cleanPrefix + '/ {\n'
      + '  rewrite ^' + cleanPrefix + '/e/(.*)$ /$1 break;\n'
      + '  rewrite ^' + cleanPrefix + '/(.*)$ /$1 break;\n'
      + '  proxy_pass https://' + ingestHost + ';\n'
      + '  proxy_ssl_server_name on;\n'
      + '  proxy_set_header X-Forwarded-For $remote_addr;\n'
      + '}';

    return { cleanPrefix: cleanPrefix, workerCode: workerCode, nextCode: nextCode, vercelCode: vercelCode, nginxCode: nginxCode };
  }

  function buildS2sSnippets(siteId, ingestHost, token) {
    var tok = token || 'pvuv_s2s_YOUR_SITE_KEY';
    var url = 'https://' + ingestHost + '/v1/s2s/event';
    var curl = 'curl -X POST "' + url + '" \\\n'
      + '  -H "Authorization: Bearer ' + tok + '" \\\n'
      + '  -H "Content-Type: application/json" \\\n'
      + '  -d \'{\n'
      + '    "site_id": "' + siteId + '",\n'
      + '    "event_name": "ai_generation_success",\n'
      + '    "path": "/app/generate",\n'
      + '    "external_user_id": "usr_1042",\n'
      + '    "revenue": 9.99,\n'
      + '    "currency": "USD",\n'
      + '    "properties": { "model": "pro-v2", "latency_ms": 1420 }\n'
      + '  }\'';
    var node = 'await fetch("' + url + '", {\n'
      + '  method: "POST",\n'
      + '  headers: {\n'
      + '    "Authorization": `Bearer ${process.env.PVUV_S2S_KEY}`,\n'
      + '    "Content-Type": "application/json",\n'
      + '  },\n'
      + '  body: JSON.stringify({\n'
      + '    site_id: "' + siteId + '",\n'
      + '    event_name: "subscription_renewed",\n'
      + '    path: "/billing",\n'
      + '    external_user_id: user.id,\n'
      + '    revenue: 29.0,\n'
      + '    currency: "USD",\n'
      + '    order_id: invoice.id,\n'
      + '    properties: { plan: "pro_monthly" },\n'
      + '  }),\n'
      + '});';
    var cfWorker = '// Cloudflare Worker (non-blocking via ctx.waitUntil)\nctx.waitUntil(fetch("' + url + '", {\n'
      + '  method: "POST",\n'
      + '  headers: {\n'
      + '    "Authorization": `Bearer ${env.PVUV_S2S_KEY}`,\n'
      + '    "Content-Type": "application/json",\n'
      + '  },\n'
      + '  body: JSON.stringify({\n'
      + '    site_id: "' + siteId + '",\n'
      + '    event_name: "api_signup",\n'
      + '    path: "/signup",\n'
      + '    external_user_id: userId,\n'
      + '    ip: request.headers.get("cf-connecting-ip"),\n'
      + '    country: request.cf?.country,\n'
      + '  }),\n'
      + '}));';
    return { curl: curl, node: node, cfWorker: cfWorker, url: url };
  }

  async function openEmbedModal(siteObj) {
    var s = siteObj || { site_id: C.site };
    var hostIngest = C.getIngestHost ? await C.getIngestHost() : ('in.' + location.hostname.replace(/^(www|console|analytics)\./, ''));
    var domain = C.getPrimaryDomain ? C.getPrimaryDomain() : 'example.com';
    var activeTab = 'std';
    var proxyKind = 'worker';
    var s2sKind = 'curl';
    var enableForms = false;
    var proxyPrefix = '/_pvuv';

    function stdSnippet() {
      var attrs = ['data-site="' + s.site_id + '"', 'data-api="https://' + hostIngest + '"'];
      if (s.adguard_mode && s.adguard_mode !== 'off') attrs.push('data-adguard="' + s.adguard_mode + '"');
      if (s.adclient) attrs.push('data-adclient="' + s.adclient + '"');
      if (enableForms) attrs.push('data-forms="true"');
      return '<script defer src="' + location.origin + '/f.js"\n        ' + attrs.join('\n        ') + '><\/script>';
    }
    function proxySnippet() {
      var p = '/' + String(proxyPrefix || '_pvuv').replace(/^\/+|\/+$/g, '');
      var attrs = ['data-site="' + s.site_id + '"', 'data-api="' + p + '/e"'];
      if (enableForms) attrs.push('data-forms="true"');
      return '<script defer src="' + p + '/f.js"\n        ' + attrs.join('\n        ') + '><\/script>';
    }

    showWideModal(C.t('Embed code') + ' · ' + (s.name || s.site_id),
      '<div class="hub-tabs" id="embTabs">'
      + '<button type="button" data-et="std" class="active">📄 ' + C.te('Standard embed') + '</button>'
      + '<button type="button" data-et="proxy">🛡️ ' + C.te('Anti-AdBlocker (First-Party Proxy)') + '</button>'
      + '<button type="button" data-et="s2s">⚡ ' + C.te('Server-Side Events (S2S)') + '</button>'
      + '</div><div id="embBody"></div>');

    function renderTab() {
      var body = document.getElementById('embBody');
      if (!body) return;

      if (activeTab === 'std') {
        var code = stdSnippet();
        body.innerHTML = '<p class="muted" style="margin:0 0 10px;font-size:13px">' + C.te('Add this to every page, before </head> or at the end of <body>.') + '</p>'
          + '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;margin-bottom:8px;cursor:pointer">'
          + '<input type="checkbox" id="embFormsChk"' + (enableForms ? ' checked' : '') + '> '
          + C.te('Enable opt-in anonymous form abandonment (data-forms="true", never reads field values)') + '</label>'
          + '<pre class="code-block" id="embedCode">' + C.esc(code) + '</pre>'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px">'
          + '<button class="btn primary" id="embedCopy">' + C.te('Copy snippet') + '</button>'
          + '<button class="btn" id="embedAgentPrompt">🤖 ' + C.te('Copy Agent onboarding prompt') + '</button>'
          + '<button class="btn" id="embedVerify">🔍 ' + C.te('Verify ingestion') + '</button>'
          + '<a class="btn" href="/health.html" target="_blank" rel="noopener">' + C.te('Run self-check') + ' ↗</a>'
          + '</div><div id="embedVerifyOut"></div>';

        document.getElementById('embFormsChk').onchange = function (e) { enableForms = e.target.checked; renderTab(); };
        document.getElementById('embedCopy').onclick = function (e) { copyText(code, e.target); };
        document.getElementById('embedAgentPrompt').onclick = function (e) {
          if (window.PVAgent) window.PVAgent.copyAgentOnboardingSpec(C.site, e.currentTarget);
        };
        document.getElementById('embedVerify').onclick = function () {
          if (window.PVAgent) window.PVAgent.runVerifyIngestion(C.site, document.getElementById('embedVerifyOut'));
        };
        return;
      }

      if (activeTab === 'proxy') {
        var cfgs = buildProxyConfigs(domain, proxyPrefix, hostIngest, location.origin);
        var pCode = proxyKind === 'worker' ? cfgs.workerCode : proxyKind === 'next' ? cfgs.nextCode : proxyKind === 'vercel' ? cfgs.vercelCode : cfgs.nginxCode;
        var pSnip = proxySnippet();
        body.innerHTML = '<p class="muted" style="margin:0 0 10px;font-size:12.5px">'
          + C.te('Route script & beacon traffic through your own domain so browser AdBlockers never drop analytics. Preserves Cloudflare request.cf IP/geo/ASN fidelity.') + '</p>'
          + '<div class="deep-ctrls" style="margin-bottom:10px">'
          + '<label style="font-size:12.5px">' + C.te('Proxy prefix') + ': <input id="pxPref" value="' + C.esc(cfgs.cleanPrefix) + '" style="width:120px;font-family:var(--mono)"></label>'
          + '<span class="muted" style="font-size:12px">' + C.te('Domain') + ': <code>stats.' + C.esc(domain) + '</code> / <code>' + C.esc(domain) + C.esc(cfgs.cleanPrefix) + '</code></span>'
          + '</div>'
          + '<h3 style="margin:10px 0 6px">1. ' + C.te('First-party embed snippet') + '</h3>'
          + '<pre class="code-block" id="pxEmbedCode">' + C.esc(pSnip) + '</pre>'
          + '<button type="button" class="btn sm" id="pxCopyEmbed" style="margin-top:6px">' + C.te('Copy first-party snippet') + '</button>'
          + '<h3 style="margin:14px 0 6px">2. ' + C.te('Deploy proxy rule (choose your stack)') + '</h3>'
          + '<span class="tabs" id="pxStackTabs">'
          + '<button type="button" data-pk="worker"' + (proxyKind === 'worker' ? ' class="active"' : '') + '>Cloudflare Worker</button>'
          + '<button type="button" data-pk="next"' + (proxyKind === 'next' ? ' class="active"' : '') + '>Next.js</button>'
          + '<button type="button" data-pk="vercel"' + (proxyKind === 'vercel' ? ' class="active"' : '') + '>Vercel</button>'
          + '<button type="button" data-pk="nginx"' + (proxyKind === 'nginx' ? ' class="active"' : '') + '>Nginx</button>'
          + '</span>'
          + '<pre class="code-block" style="max-height:220px;overflow:auto">' + C.esc(pCode) + '</pre>'
          + '<button type="button" class="btn sm" id="pxCopyCfg" style="margin-top:6px">' + C.te('Copy proxy config') + '</button>'
          + '<h3 style="margin:16px 0 6px">3. ' + C.te('Verify proxy connectivity') + '</h3>'
          + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
          + '<input id="pxTestUrl" value="https://' + C.esc(domain) + C.esc(cfgs.cleanPrefix) + '" style="flex:1;min-width:220px;font-family:var(--mono)">'
          + '<button type="button" class="btn sm primary" id="pxTestBtn">🔍 ' + C.te('Check proxy connectivity') + '</button>'
          + '</div><div id="pxTestOut" style="margin-top:8px"></div>';

        document.getElementById('pxPref').onchange = function (e) { proxyPrefix = e.target.value.trim() || '/_pvuv'; renderTab(); };
        document.getElementById('pxCopyEmbed').onclick = function (e) { copyText(pSnip, e.target); };
        document.getElementById('pxCopyCfg').onclick = function (e) { copyText(pCode, e.target); };
        body.querySelectorAll('#pxStackTabs button').forEach(function (b) {
          b.onclick = function () { proxyKind = b.dataset.pk; renderTab(); };
        });
        document.getElementById('pxTestBtn').onclick = async function () {
          var out = document.getElementById('pxTestOut');
          var base = document.getElementById('pxTestUrl').value.trim();
          out.innerHTML = '<span class="loading">' + C.te('checking…') + '</span>';
          try {
            var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/proxy-check', {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proxy_base: base }),
            }));
            var res = await r.json();
            if (!r.ok) { out.innerHTML = '<span style="color:var(--bad-text)">' + C.esc(res.error || 'failed') + '</span>'; return; }
            out.innerHTML = '<div class="hub-card" style="font-size:12.5px">'
              + '<div>' + (res.script_check.ok ? '✅' : '❌') + ' <b>f.js</b>: HTTP ' + res.script_check.status + ' (' + res.script_check.latency_ms + 'ms)' + (res.script_check.error ? ' · ' + C.esc(res.script_check.error) : '') + '</div>'
              + '<div style="margin-top:4px">' + (res.ingest_check.ok ? '✅' : '❌') + ' <b>/in</b>: HTTP ' + res.ingest_check.status + ' (' + res.ingest_check.latency_ms + 'ms)' + (res.ingest_check.error ? ' · ' + C.esc(res.ingest_check.error) : '') + '</div>'
              + '</div>';
          } catch (e) {
            out.innerHTML = '<span style="color:var(--bad-text)">' + C.te('check failed') + '</span>';
          }
        };
        return;
      }

      // S2S tab
      renderS2sTab(body, s.site_id, hostIngest);
    }

    async function renderS2sTab(body, siteId, ingestHost) {
      var keysData = { keys: [] };
      try { keysData = await runQueued(async function () { return (await C.guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/s2s-keys'))).json(); }); } catch (e) { /* ignore */ }
      var snips = buildS2sSnippets(siteId, ingestHost, lastS2sKey);
      var curCode = s2sKind === 'curl' ? snips.curl : s2sKind === 'node' ? snips.node : snips.cfWorker;
      var keys = keysData.keys || [];

      body.innerHTML = '<p class="muted" style="margin:0 0 10px;font-size:12.5px">'
        + C.te('Send backend events directly to POST /v1/s2s/event (or batch /v1/s2s/events) — 100% immune to AdBlockers and zero bot false positives. Accepts per-site S2S keys or scoped Agent keys.') + '</p>'
        + '<div class="hub-card" style="margin-bottom:12px">'
        + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
        + '<input id="s2sKeyName" placeholder="' + C.esc(C.t('Key label (e.g. Production Backend)')) + '" style="flex:1;min-width:180px">'
        + '<button type="button" class="btn sm primary" id="s2sCreateKey">🔑 ' + C.te('Generate S2S key') + '</button>'
        + '</div>'
        + (lastS2sKey ? '<div class="tok-box" style="margin-top:8px"><div style="font-size:12px;color:var(--good-text);font-weight:600">' + C.te('Copy this key now — shown once:') + '</div><div style="display:flex;gap:8px;align-items:center;margin-top:4px"><code style="flex:1;word-break:break-all">' + C.esc(lastS2sKey) + '</code><button type="button" class="btn sm" id="s2sCopyNew">' + C.te('Copy') + '</button></div></div>' : '')
        + (keys.length
          ? '<table style="margin-top:10px"><tr><th>' + C.te('Name') + '</th><th>' + C.te('Prefix') + '</th><th>' + C.te('Last used') + '</th><th></th></tr>'
            + keys.map(function (k) {
              return '<tr><td><b>' + C.esc(k.name) + '</b></td><td><code>' + C.esc(k.key_prefix) + '…</code></td><td class="muted">' + (k.last_used_at ? C.esc(fmtTs(k.last_used_at)) : C.te('never used')) + '</td>'
                + '<td class="num"><button type="button" class="btn sm danger" data-s2s-del="' + C.esc(k.id) + '">' + C.te('Revoke') + '</button></td></tr>';
            }).join('') + '</table>'
          : '<div class="muted" style="font-size:12px;margin-top:8px">' + C.te('No dedicated S2S keys yet. Generate one above or reuse any scoped Agent API key.') + '</div>')
        + '</div>'
        + '<span class="tabs" id="s2sLangTabs">'
        + '<button type="button" data-sk="curl"' + (s2sKind === 'curl' ? ' class="active"' : '') + '>curl</button>'
        + '<button type="button" data-sk="node"' + (s2sKind === 'node' ? ' class="active"' : '') + '>Node.js</button>'
        + '<button type="button" data-sk="worker"' + (s2sKind === 'worker' ? ' class="active"' : '') + '>Cloudflare Worker</button>'
        + '</span>'
        + '<pre class="code-block">' + C.esc(curCode) + '</pre>'
        + '<button type="button" class="btn sm primary" id="s2sCopyCode" style="margin-top:8px">' + C.te('Copy snippet') + '</button>';

      document.getElementById('s2sCreateKey').onclick = async function () {
        var nm = document.getElementById('s2sKeyName').value.trim() || 'Backend S2S Key';
        var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/s2s-keys', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: nm }),
        }));
        var res = await r.json();
        if (r.ok && res.key) { lastS2sKey = res.key; renderS2sTab(body, siteId, ingestHost); }
      };
      var cpNew = document.getElementById('s2sCopyNew');
      if (cpNew) cpNew.onclick = function (e) { copyText(lastS2sKey, e.target); };
      document.getElementById('s2sCopyCode').onclick = function (e) { copyText(curCode, e.target); };
      body.querySelectorAll('#s2sLangTabs button').forEach(function (b) {
        b.onclick = function () { s2sKind = b.dataset.sk; renderS2sTab(body, siteId, ingestHost); };
      });
      body.querySelectorAll('[data-s2s-del]').forEach(function (b) {
        b.onclick = async function () {
          await C.guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/s2s-keys/' + encodeURIComponent(b.dataset.s2sDel), { method: 'DELETE' }));
          renderS2sTab(body, siteId, ingestHost);
        };
      });
    }

    document.querySelectorAll('#embTabs button').forEach(function (b) {
      b.addEventListener('click', function () {
        activeTab = b.dataset.et;
        document.querySelectorAll('#embTabs button').forEach(function (x) { x.classList.toggle('active', x === b); });
        renderTab();
      });
    });
    renderTab();
  }

  // =========================================================================
  // 6. DATA OWNERSHIP: STREAMING EXPORT & R2 AUTO-BACKUP MODAL
  // =========================================================================
  async function openExportBackupModal() {
    showWideModal('💾 ' + C.t('Data Export & Auto-Backup'), '<p class="loading">' + C.te('loading…') + '</p>');
    var bk = { r2_configured: false, message: '未绑定 R2 桶，支持随时手动/API 导出', snapshots: [] };
    try { bk = await runQueued(async function () { return (await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/backups'))).json(); }); } catch (e) { /* ignore */ }

    var curPeriod = C.getPeriod();
    var exportUrl = function (ds, fmt) {
      return '/api/sites/' + encodeURIComponent(C.site) + '/export?dataset=' + encodeURIComponent(ds) + '&format=' + encodeURIComponent(fmt) + '&period=' + encodeURIComponent(curPeriod);
    };
    var apiBase = location.origin.replace(/^(https?:\/\/)(?:www|console|analytics)\./, '$1api.');
    var curlFor = function (ds, fmt) {
      return 'curl -H "Authorization: Bearer YOUR_AGENT_KEY" \\\n  "' + apiBase + '/v1/sites/' + C.site + '/export?dataset=' + ds + '&format=' + fmt + '&period=' + curPeriod + '" \\\n  -o pvuv-' + C.site + '-' + ds + '.' + fmt;
    };

    var snaps = bk.snapshots || [];
    var bkHtml = '<div class="hub-card" style="margin-top:14px">'
      + '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">'
      + '<span class="tag ' + (bk.r2_configured ? 'good' : 'info') + '">' + (bk.r2_configured ? '✅ R2 ' + C.te('Auto-backup active') : 'ℹ️ ' + C.te('Manual / API export ready')) + '</span>'
      + '<span class="muted" style="font-size:12.5px">' + C.esc(bk.message) + '</span>'
      + (bk.r2_configured ? '<button type="button" class="btn sm primary" id="bkRunNow" style="margin-left:auto">' + C.te('Run snapshot now') + '</button>' : '')
      + '</div>'
      + (snaps.length
        ? '<table style="margin-top:10px"><tr><th>' + C.te('Day') + '</th><th>' + C.te('Object key') + '</th><th class="num">' + C.te('Size') + '</th><th>' + C.te('Status') + '</th></tr>'
          + snaps.map(function (s) {
            return '<tr><td>' + C.esc(s.snapshot_day) + '</td><td><code>' + C.esc(s.object_key) + '</code></td><td class="num">' + C.esc(fmtBytes(s.bytes)) + '</td><td><span class="tag ' + (s.status === 'ok' ? 'good' : 'bad') + '">' + C.esc(s.status) + '</span></td></tr>';
          }).join('') + '</table>'
        : '')
      + (!bk.r2_configured
        ? '<details style="margin-top:10px"><summary class="muted" style="cursor:pointer;font-size:12px">' + C.te('How to enable automatic daily R2 snapshots') + '</summary>'
          + '<pre class="code-block" style="margin-top:6px"># workers/cron/wrangler.toml\n[[r2_buckets]]\nbinding = "BACKUP_BUCKET"\nbucket_name = "pvuv-backups"</pre></details>'
        : '')
      + '</div>';

    var body = document.getElementById('modalBody');
    body.innerHTML = '<div class="hub-card">'
      + '<h3 style="margin:0 0 8px">' + C.te('Streaming dataset export') + ' (' + C.esc(curPeriod) + ')</h3>'
      + '<div class="deep-ctrls">'
      + '<select id="expDs"><option value="events">' + C.te('Raw events') + '</option><option value="sessions">' + C.te('Sessions') + '</option><option value="rollups">' + C.te('Daily rollups') + '</option><option value="revenue">' + C.te('Revenue ledger') + '</option></select>'
      + '<select id="expFmt"><option value="csv">CSV (.csv)</option><option value="ndjson">NDJSON (.ndjson)</option></select>'
      + '<a class="btn sm primary" id="expDlLink" href="' + exportUrl('events', 'csv') + '" download>⬇ ' + C.te('Download export') + '</a>'
      + '</div>'
      + '<pre class="code-block" id="expCurl" style="margin-top:8px">' + C.esc(curlFor('events', 'csv')) + '</pre>'
      + '<button type="button" class="btn sm" id="expCopyCurl" style="margin-top:6px">' + C.te('Copy API curl') + '</button>'
      + '</div>'
      + bkHtml;

    var syncExp = function () {
      var ds = document.getElementById('expDs').value;
      var fm = document.getElementById('expFmt').value;
      document.getElementById('expDlLink').href = exportUrl(ds, fm);
      document.getElementById('expCurl').textContent = curlFor(ds, fm);
    };
    document.getElementById('expDs').onchange = syncExp;
    document.getElementById('expFmt').onchange = syncExp;
    document.getElementById('expCopyCurl').onclick = function (e) { copyText(document.getElementById('expCurl').textContent, e.target); };
    var runNow = document.getElementById('bkRunNow');
    if (runNow) runNow.onclick = async function () {
      runNow.disabled = true;
      await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/backups/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
      openExportBackupModal();
    };
  }

  // =========================================================================
  // INIT
  // =========================================================================
  function init(ctx) {
    C = ctx;
    var segBtn = document.getElementById('segBtn');
    var segPop = document.getElementById('segPop');
    if (segBtn && segPop) {
      segBtn.addEventListener('click', async function (e) {
        e.stopPropagation();
        var open = segPop.hidden;
        C.closePopovers();
        segPop.hidden = !open;
        if (open) {
          segPop.innerHTML = '<div class="loading" style="padding:10px">' + C.te('loading…') + '</div>';
          await fetchSegments();
          renderSegmentsPopover();
        }
      });
      segPop.addEventListener('click', function (e) { e.stopPropagation(); });
    }
    var segCmpBtn = document.getElementById('segCompareBtn');
    if (segCmpBtn) segCmpBtn.addEventListener('click', function () { C.closePopovers(); openSegmentCompareModal(); });

    // Growth <-> SEO sub-tabs
    var gSub = document.getElementById('growthSubTabs');
    if (gSub) {
      gSub.querySelectorAll('button').forEach(function (b) {
        b.addEventListener('click', function () {
          setGrowthSub(b.dataset.gsub);
        });
      });
    }
  }

  function setGrowthSub(which) {
    var isSeo = which === 'seo';
    var gMain = document.getElementById('growthMainBody');
    var sPanel = document.getElementById('seoPanel');
    if (gMain) gMain.hidden = isSeo;
    if (sPanel) sPanel.hidden = !isSeo;
    document.querySelectorAll('#growthSubTabs button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.gsub === (isSeo ? 'seo' : 'channels'));
    });
    if (isSeo) loadGscPanel();
  }

  window.PVPro = {
    init: init,
    loadGscPanel: loadGscPanel,
    setGrowthSub: setGrowthSub,
    loadAutoEventsPanel: loadAutoEventsPanel,
    loadFormsBehavior: loadFormsBehavior,
    openSaveSegmentModal: openSaveSegmentModal,
    openSegmentCompareModal: openSegmentCompareModal,
    openEmbedModal: openEmbedModal,
    openExportBackupModal: openExportBackupModal,
    buildS2sSnippets: buildS2sSnippets,
  };
})();
