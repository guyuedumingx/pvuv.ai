/**
 * pvuv.ai Phase 4: Deep User Behavior & Post-Mortem Engine UI modules.
 * Plain vanilla JS, zero dependencies. Powers:
 *   1. Behavior tab sub-views:
 *      - User Paths / Interactive SVG Sankey Flow + Node Drop-off Inspector
 *      - Friction & UX Diagnostics (Rage, Dead, Quick Backs, JS Errors, Page Friction Score)
 *      - Retention Cohorts (D1/D3/D7/D14/D30 & W1–W4) + New vs Returning vs Power Visitors
 *      - Scroll Depth Funnel (25/50/75/90% + median) & Element Click Map
 *      - Real Visitor Sessions Feed with Intent Score & Chronological Behavior Diary
 *   2. Overview Page UX Drilldown Modal
 *   3. Revenue Attribution & RPV Modal (SDK + Stripe/Generic Webhook Secret setup)
 *   4. Timeline Annotations Manager Modal (CRUD + CI/CD release flag snippet)
 */
(function () {
  var C = null;
  var activeSub = 'paths';
  var cachedAnnotations = [];
  var pathsState = { direction: 'forward', mode: 'pages_events', anchor: '', depth: 4 };
  var retentionState = { granularity: 'day', channel: '', entry_page: '' };
  var engagementPath = '';
  var sessionsPreset = 'all';

  var ANN_META = {
    release:   { icon: '🚀', color: '#2563eb', label: 'Release' },
    marketing: { icon: '📣', color: '#7c3aed', label: 'Marketing' },
    incident:  { icon: '🚨', color: '#dc2626', label: 'Incident' },
    note:      { icon: '📝', color: '#0891b2', label: 'Note' },
  };

  var INTENT_META = {
    converted: { icon: '✅', cls: 'good', label: 'Converted' },
    hot:       { icon: '🔥', cls: 'bad',  label: 'Hot' },
    warm:      { icon: '✨', cls: 'warn', label: 'Warm' },
    cold:      { icon: '❄️', cls: '',     label: 'Cold' },
  };

  var ISSUE_LABEL = {
    js_error: 'JS error',
    rage_click: 'Rage click',
    dead_click: 'Dead click',
    quick_back: 'Quick back',
    none: 'Clean',
  };

  var SEG_META = {
    new:       { label: 'New visitors',       color: '#3b82f6' },
    returning: { label: 'Returning visitors', color: '#10b981' },
    power:     { label: 'Power visitors',     color: '#8b5cf6' },
  };

  function fmtTs(ts) {
    if (!ts) return '–';
    try { return new Date(ts).toISOString().slice(5, 16).replace('T', ' '); } catch (e) { return '–'; }
  }
  function fmtHM(ts) {
    if (!ts) return '';
    try { return new Date(ts).toISOString().slice(11, 16); } catch (e) { return ''; }
  }

  // =========================================================================
  // 1. USER PATHS / INTERACTIVE SVG SANKEY FLOW
  // =========================================================================
  function renderSankey(d) {
    var host = document.getElementById('behBody');
    var anchors = d.anchors || { pages: [], events: [] };
    var anchorOpts = '<option value="">' + C.te(d.direction === 'backward' ? 'Auto (top target)' : 'All entry paths') + '</option>';
    (anchors.pages || []).forEach(function (p) {
      anchorOpts += '<option value="' + C.esc(p) + '"' + (d.anchor === p ? ' selected' : '') + '>' + C.te('Page') + ': ' + C.esc(p) + '</option>';
    });
    if (pathsState.mode === 'pages_events') {
      (anchors.events || []).forEach(function (ev) {
        var val = 'ev:' + ev;
        anchorOpts += '<option value="' + C.esc(val) + '"' + (d.anchor === val ? ' selected' : '') + '>' + C.te('Event') + ': ' + C.esc(ev) + '</option>';
      });
    }

    var ctrls = '<div class="deep-ctrls">'
      + '<select id="pathDir" aria-label="Direction">'
      + '<option value="forward"' + (pathsState.direction === 'forward' ? ' selected' : '') + '>' + C.te('Forward from start') + '</option>'
      + '<option value="backward"' + (pathsState.direction === 'backward' ? ' selected' : '') + '>' + C.te('Backward to target') + '</option>'
      + '</select>'
      + '<select id="pathMode" aria-label="Mode">'
      + '<option value="pages"' + (pathsState.mode === 'pages' ? ' selected' : '') + '>' + C.te('Pages only') + '</option>'
      + '<option value="pages_events"' + (pathsState.mode === 'pages_events' ? ' selected' : '') + '>' + C.te('Pages + Key Events') + '</option>'
      + '</select>'
      + '<select id="pathAnchor" aria-label="Anchor">' + anchorOpts + '</select>'
      + '<select id="pathDepth" aria-label="Steps">'
      + [3, 4, 5].map(function (n) {
        return '<option value="' + n + '"' + (pathsState.depth === n ? ' selected' : '') + '>' + n + ' ' + C.te('steps') + '</option>';
      }).join('')
      + '</select>'
      + '<span class="muted" style="font-size:12px;margin-left:auto">' + C.fmt(d.matched_sessions || 0) + ' / ' + C.fmt(d.sessions_total || 0) + ' ' + C.te('clean sessions') + '</span>'
      + '</div>';

    var nodes = d.nodes || [];
    var links = d.links || [];
    if (!nodes.length) {
      host.innerHTML = '<div class="panel">' + ctrls + '<p class="muted" style="margin-top:12px">' + C.te('No clean session paths recorded in this period yet.') + '</p></div>';
      bindPathCtrls();
      return;
    }

    // Sankey layout (reserve PR=180 so every column's label extends rightward with zero collisions)
    var cols = d.depth || 4;
    var W = 1040, H = 370, PL = 18, PR = 188, PT = 32, PB = 16;
    var nodeW = 16;
    var colGap = cols > 1 ? (W - PL - PR - nodeW) / (cols - 1) : 0;
    var plotH = H - PT - PB;
    var nodeGap = 10;

    var byCol = [];
    for (var c = 0; c < cols; c++) byCol.push([]);
    nodes.forEach(function (n) { if (byCol[n.col]) byCol[n.col].push(n); });

    var maxColSum = 1;
    byCol.forEach(function (arr) {
      var s = arr.reduce(function (a, x) { return a + x.count; }, 0);
      if (s > maxColSum) maxColSum = s;
    });

    var pos = {};
    byCol.forEach(function (arr, ci) {
      var sum = arr.reduce(function (a, x) { return a + x.count; }, 0) || 1;
      var avail = Math.max(80, plotH - Math.max(0, arr.length - 1) * nodeGap);
      var scale = avail / Math.max(sum, maxColSum * 0.55);
      var y = PT;
      var x = PL + ci * colGap;
      arr.forEach(function (n) {
        var h = Math.max(12, Math.min(avail, n.count * scale));
        pos[n.id] = { x: x, y: y, w: nodeW, h: h, node: n, outY: y, inY: y };
        y += h + nodeGap;
      });
    });

    var nodeColor = function (kind) {
      if (kind === 'event') return '#16a34a';
      if (kind === 'exit') return '#d97706';
      if (kind === 'other') return '#94a3b8';
      return '#2563eb';
    };

    // Column headers
    var headersSvg = byCol.map(function (_, ci) {
      var x = PL + ci * colGap;
      var label = d.direction === 'backward'
        ? (ci === cols - 1 ? C.t('Target') : C.t('Step') + ' -' + (cols - 1 - ci))
        : (ci === 0 ? C.t('Entry / Step 1') : C.t('Step') + ' ' + (ci + 1));
      return '<text x="' + x.toFixed(1) + '" y="18" text-anchor="start" style="font-weight:600;fill:var(--text-2);font-size:11.5px">' + C.esc(label) + '</text>';
    }).join('');

    // Ribbons
    var linksSvg = links.map(function (l, idx) {
      var s = pos[l.source], t = pos[l.target];
      if (!s || !t) return '';
      var sh = Math.max(2, (l.value / Math.max(s.node.count, 1)) * s.h);
      var th = Math.max(2, (l.value / Math.max(t.node.count, 1)) * t.h);
      var sy0 = s.outY, sy1 = Math.min(s.y + s.h, sy0 + sh);
      var ty0 = t.inY, ty1 = Math.min(t.y + t.h, ty0 + th);
      s.outY = sy1;
      t.inY = ty1;
      var x0 = s.x + s.w, x1 = t.x, cx = (x0 + x1) / 2;
      var pathD = 'M' + x0.toFixed(1) + ',' + sy0.toFixed(1)
        + ' C' + cx.toFixed(1) + ',' + sy0.toFixed(1) + ' ' + cx.toFixed(1) + ',' + ty0.toFixed(1) + ' ' + x1.toFixed(1) + ',' + ty0.toFixed(1)
        + ' L' + x1.toFixed(1) + ',' + ty1.toFixed(1)
        + ' C' + cx.toFixed(1) + ',' + ty1.toFixed(1) + ' ' + cx.toFixed(1) + ',' + sy1.toFixed(1) + ' ' + x0.toFixed(1) + ',' + sy1.toFixed(1) + ' Z';
      var col = nodeColor(t.node.kind === 'exit' ? 'exit' : s.node.kind);
      return '<path class="sk-link" data-idx="' + idx + '" data-src="' + C.esc(l.source) + '" data-tgt="' + C.esc(l.target) + '" d="' + pathD + '" fill="' + col + '" opacity="0.22"/>';
    }).join('');

    // Nodes + readable labels (all right-extending into own column gap or PR margin, never colliding)
    var maxLblLen = Math.max(12, Math.min(20, Math.floor((Math.min(colGap || 200, PR) - 68) / 7)));
    var nodesSvg = nodes.map(function (n) {
      var p = pos[n.id];
      if (!p) return '';
      var col = nodeColor(n.kind);
      var lx = p.x + p.w + 8;
      var shortLbl = (n.label === '(Exit)' ? C.t('Exit / Drop-off') : n.label === '(Direct Entry)' ? C.t('Direct entry') : n.label === '(Other)' ? C.t('Other') : n.label);
      if (shortLbl.length > maxLblLen) shortLbl = shortLbl.slice(0, maxLblLen - 1) + '…';
      var prefix = n.kind === 'event' ? '⚡ ' : '';
      return '<g class="sk-node" data-id="' + C.esc(n.id) + '" data-tok="' + C.esc(n.token) + '" data-col="' + n.col + '" style="cursor:pointer">'
        + '<rect x="' + p.x.toFixed(1) + '" y="' + p.y.toFixed(1) + '" width="' + p.w + '" height="' + p.h.toFixed(1) + '" rx="3.5" fill="' + col + '"/>'
        + '<text x="' + lx.toFixed(1) + '" y="' + (p.y + Math.min(p.h / 2, 16) + 3.5).toFixed(1) + '" text-anchor="start" style="fill:var(--text);font-size:11.5px;font-weight:500">'
        + C.esc(prefix + shortLbl) + ' <tspan style="fill:var(--muted);font-weight:400">(' + C.fmt(n.count) + ' · ' + Math.round(n.share * 100) + '%)</tspan></text>'
        + '</g>';
    }).join('');

    host.innerHTML = '<div class="panel">' + ctrls
      + '<div class="svg-host" id="skHost">'
      + '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;display:block">'
      + headersSvg + linksSvg + nodesSvg
      + '</svg>'
      + '<div class="tt" id="skTip" hidden></div>'
      + '</div>'
      + '<div class="legend" style="margin-top:8px">'
      + '<span><i class="dot" style="background:#2563eb"></i>' + C.te('Page') + '</span>'
      + '<span><i class="dot" style="background:#16a34a"></i>' + C.te('Key event') + '</span>'
      + '<span><i class="dot" style="background:#d97706"></i>' + C.te('Exit / Drop-off') + '</span>'
      + '<span><i class="dot" style="background:#94a3b8"></i>' + C.te('Other') + '</span>'
      + '<span class="muted" style="margin-left:auto;font-size:12px">' + C.te('Hover to trace flows · Click any node to inspect transitions & drop-off visitors') + '</span>'
      + '</div></div>';

    bindPathCtrls();

    // Hover highlight + tooltip + click to inspect drop-offs
    var skHost = document.getElementById('skHost');
    var tip = document.getElementById('skTip');
    var allLinks = skHost.querySelectorAll('.sk-link');
    var showTip = function (evt, html) {
      var rect = skHost.getBoundingClientRect();
      tip.innerHTML = html;
      if (window.PVChartTip) {
        window.PVChartTip.positionTooltip(skHost, tip, {
          anchorX: evt.clientX - rect.left,
          anchorY: evt.clientY - rect.top,
          maxWidth: 300,
          gap: 14,
          pad: 8,
          mode: 'data',
        });
      } else {
        tip.hidden = false;
        tip.style.left = Math.max(8, Math.min(rect.width - tip.offsetWidth - 8, evt.clientX - rect.left + 14)) + 'px';
        tip.style.top = Math.max(8, evt.clientY - rect.top - tip.offsetHeight - 10) + 'px';
      }
    };
    var resetHi = function () {
      allLinks.forEach(function (el) { el.setAttribute('opacity', '0.22'); });
      tip.hidden = true;
    };

    allLinks.forEach(function (el) {
      el.addEventListener('pointermove', function (evt) {
        var l = links[Number(el.dataset.idx)];
        var s = pos[l.source] && pos[l.source].node;
        var t = pos[l.target] && pos[l.target].node;
        allLinks.forEach(function (x) { x.setAttribute('opacity', x === el ? '0.62' : '0.07'); });
        showTip(evt, '<div class="tl">' + C.esc((s ? s.label : l.source) + ' → ' + (t ? t.label : l.target)) + '</div>'
          + '<div class="tv">' + C.fmt(l.value) + ' ' + C.te('sessions') + ' · ' + (l.share * 100).toFixed(1) + '%</div>');
      });
      el.addEventListener('pointerleave', resetHi);
    });

    skHost.querySelectorAll('.sk-node').forEach(function (g) {
      g.addEventListener('pointermove', function (evt) {
        var id = g.dataset.id;
        var n = pos[id] && pos[id].node;
        allLinks.forEach(function (x) {
          var hit = x.dataset.src === id || x.dataset.tgt === id;
          x.setAttribute('opacity', hit ? '0.58' : '0.06');
        });
        if (n) {
          showTip(evt, '<div class="tv">' + C.esc(n.label) + '</div>'
            + '<div class="tl">' + C.fmt(n.count) + ' ' + C.te('sessions') + ' (' + (n.share * 100).toFixed(1) + '%)'
            + (n.exit_count ? ' · ' + C.te('Exit') + ' ' + (n.exit_rate * 100).toFixed(1) + '%' : '') + '</div>');
        }
      });
      g.addEventListener('pointerleave', resetHi);
      g.addEventListener('click', function () {
        var tok = g.dataset.tok, col = Number(g.dataset.col);
        if (tok === '(Other)') return;
        openPathNodeModal(tok, col);
      });
    });
  }

  function bindPathCtrls() {
    var dSel = document.getElementById('pathDir');
    var mSel = document.getElementById('pathMode');
    var aSel = document.getElementById('pathAnchor');
    var dpSel = document.getElementById('pathDepth');
    if (dSel) dSel.addEventListener('change', function () { pathsState.direction = dSel.value; pathsState.anchor = ''; loadPaths(); });
    if (mSel) mSel.addEventListener('change', function () { pathsState.mode = mSel.value; pathsState.anchor = ''; loadPaths(); });
    if (aSel) aSel.addEventListener('change', function () { pathsState.anchor = aSel.value; loadPaths(); });
    if (dpSel) dpSel.addEventListener('change', function () { pathsState.depth = Number(dpSel.value) || 4; loadPaths(); });
  }

  async function openPathNodeModal(tok, col) {
    C.openModal(C.t('Path node') + ' · ' + tok.replace(/^ev:/, '⚡ '), '<p class="loading">' + C.te('loading…') + '</p>');
    try {
      var qs = '&direction=' + encodeURIComponent(pathsState.direction)
        + '&mode=' + encodeURIComponent(pathsState.mode)
        + '&depth=' + pathsState.depth
        + '&node=' + encodeURIComponent(tok)
        + '&col=' + col
        + (pathsState.anchor ? '&anchor=' + encodeURIComponent(pathsState.anchor) : '');
      var d = await C.get('paths_dropoff', qs);
      var trPathTok = function (lbl) {
        if (lbl === '(Direct Entry)') return C.t('Direct entry');
        if (lbl === '(Exit)') return C.t('Exit / Drop-off');
        if (lbl === '(Other)') return C.t('Other');
        return lbl;
      };
      var miniTbl = function (title, rows) {
        return '<div><h3>' + C.te(title) + '</h3>' + (rows.length
          ? '<table><tr><th>' + C.te('Step') + '</th><th class="num">' + C.te('Sessions') + '</th><th class="num">' + C.te('Share') + '</th></tr>'
            + rows.map(function (r) {
              return '<tr><td>' + C.esc(trPathTok(r.label)) + '</td><td class="num">' + C.fmt(r.count) + '</td><td class="num muted">' + (r.share * 100).toFixed(1) + '%</td></tr>';
            }).join('') + '</table>'
          : '<p class="muted">' + C.te('none') + '</p>') + '</div>';
      };
      var vRows = d.visitors || [];
      var vHtml = '<h3 style="margin-top:16px">' + C.te('Visitors at this step') + ' (' + C.fmt(d.total) + ' · ' + C.te('Drop-off') + ' ' + (d.dropoff_rate * 100).toFixed(1) + '%)</h3>'
        + (vRows.length
          ? '<table><tr><th>' + C.te('Visitor') + '</th><th>' + C.te('Source') + '</th><th>' + C.te('Next step') + '</th><th>' + C.te('Where') + '</th><th></th></tr>'
            + vRows.slice(0, 30).map(function (v) {
              return '<tr><td><a href="/visitor.html?site=' + encodeURIComponent(C.site) + '&vid=' + encodeURIComponent(v.visitor_id) + '">' + C.esc(String(v.visitor_id).slice(0, 8)) + '…</a></td>'
                + '<td>' + C.esc(C.sourceLabel(v.source)) + '</td>'
                + '<td>' + (v.dropped ? '<span class="tag warn">' + C.te('Dropped') + '</span>' : C.esc(v.next_step)) + '</td>'
                + '<td class="nowrap">' + C.flagEmoji(v.country) + ' ' + C.esc(v.country || '–') + '</td>'
                + '<td class="num"><button type="button" class="all-btn" data-diary-sid="' + C.esc(v.session_id) + '">' + C.te('Diary →') + '</button></td></tr>';
            }).join('') + '</table>'
          : '<p class="muted">' + C.te('no visitors matched in this period') + '</p>');
      document.getElementById('modalBody').innerHTML = '<div class="grid2">' + miniTbl('Incoming from', d.incoming || []) + miniTbl('Outgoing to', d.outgoing || []) + '</div>' + vHtml;
      document.getElementById('modalBody').querySelectorAll('[data-diary-sid]').forEach(function (b) {
        b.addEventListener('click', function () { openSessionDiary(b.dataset.diarySid); });
      });
    } catch (e) {
      document.getElementById('modalBody').innerHTML = '<p class="muted">' + C.te('no data yet') + '</p>';
    }
  }

  async function loadPaths() {
    var host = document.getElementById('behBody');
    host.innerHTML = '<div class="panel"><p class="loading">' + C.te('loading…') + '</p></div>';
    try {
      var qs = '&direction=' + encodeURIComponent(pathsState.direction)
        + '&mode=' + encodeURIComponent(pathsState.mode)
        + '&depth=' + pathsState.depth
        + (pathsState.anchor ? '&anchor=' + encodeURIComponent(pathsState.anchor) : '');
      var d = await C.get('paths', qs);
      renderSankey(d);
    } catch (e) {
      host.innerHTML = '<div class="panel"><p class="muted">' + C.te('no data yet') + '</p></div>';
    }
  }

  // =========================================================================
  // 2. FRICTION & UX DIAGNOSTICS
  // =========================================================================
  async function loadFriction() {
    var host = document.getElementById('behBody');
    host.innerHTML = '<div class="panel"><p class="loading">' + C.te('loading…') + '</p></div>';
    try {
      var d = await C.get('friction');
      var s = d.summary || {};
      var scoreCls = s.friction_score >= 50 ? 'bad' : s.friction_score >= 20 ? 'warn' : 'good';

      var cards = '<div class="cards cards-5" style="margin-bottom:14px">'
        + '<div class="card"><div class="v"><span class="tag ' + scoreCls + '" style="font-size:16px;padding:3px 10px">' + C.fmt(s.friction_score || 0) + ' / 100</span></div><div class="k">' + C.te('UX friction score') + '</div><div class="h">' + C.fmt(s.affected_visitors || 0) + ' / ' + C.fmt(s.clean_visitors || 0) + ' ' + C.te('visitors affected') + ' (' + ((s.affected_share || 0) * 100).toFixed(1) + '%)</div></div>'
        + '<div class="card"><div class="v">' + C.fmt(s.total_rage || 0) + '</div><div class="k">' + C.te('Rage clicks') + '</div><div class="h">' + C.te('3+ fast clicks in 24px') + '</div></div>'
        + '<div class="card"><div class="v">' + C.fmt(s.total_dead || 0) + '</div><div class="k">' + C.te('Dead clicks') + '</div><div class="h">' + C.te('No DOM or route response') + '</div></div>'
        + '<div class="card"><div class="v">' + C.fmt(s.total_quick_backs || 0) + '</div><div class="k">' + C.te('Quick backs') + '</div><div class="h">' + C.te('Returned or exited <3s') + '</div></div>'
        + '<div class="card"><div class="v" style="color:' + (s.total_errors ? 'var(--bad-text)' : 'var(--text)') + '">' + C.fmt(s.total_errors || 0) + '</div><div class="k">' + C.te('JS errors') + '</div><div class="h">' + C.te('Runtime & unhandled rejections') + '</div></div>'
        + '</div>';

      var pages = d.pages || [];
      var pagesHtml = '<div class="panel" style="margin-bottom:14px"><div class="sec-head" style="margin-top:0"><h2>' + C.te('Page friction leaderboard') + '</h2></div>'
        + (pages.length
          ? '<table><tr><th>' + C.te('Path') + '</th><th class="num">PV</th><th>' + C.te('Friction score') + '</th><th class="num">' + C.te('Rage') + '</th><th class="num">' + C.te('Dead') + '</th><th class="num">' + C.te('Quick back') + '</th><th class="num">' + C.te('JS errors') + '</th><th>' + C.te('Top issue') + '</th><th></th></tr>'
            + pages.map(function (p) {
              var barCol = p.friction_score >= 50 ? 'var(--bad)' : p.friction_score >= 20 ? 'var(--warn)' : 'var(--good)';
              var issueTag = p.top_issue === 'none'
                ? '<span class="tag good">' + C.te('Clean') + '</span>'
                : '<span class="tag ' + (p.top_issue === 'js_error' || p.top_issue === 'rage_click' ? 'bad' : 'warn') + '">' + C.te(ISSUE_LABEL[p.top_issue] || p.top_issue) + '</span>';
              return '<tr><td><b>' + C.esc(p.path) + '</b></td>'
                + '<td class="num">' + C.fmt(p.pv) + '</td>'
                + '<td style="min-width:120px"><div style="display:flex;align-items:center;gap:8px"><div style="flex:1;height:6px;background:var(--surface-2);border-radius:4px;overflow:hidden"><div style="width:' + Math.max(3, p.friction_score) + '%;height:100%;background:' + barCol + '"></div></div><b class="num" style="min-width:24px">' + p.friction_score + '</b></div></td>'
                + '<td class="num">' + (p.rage ? '<span style="color:var(--bad-text);font-weight:600">' + C.fmt(p.rage) + '</span>' : '<span class="muted">0</span>') + '</td>'
                + '<td class="num">' + (p.dead ? '<span style="color:var(--warn-text);font-weight:600">' + C.fmt(p.dead) + '</span>' : '<span class="muted">0</span>') + '</td>'
                + '<td class="num">' + (p.quick_backs ? C.fmt(p.quick_backs) : '<span class="muted">0</span>') + '</td>'
                + '<td class="num">' + (p.errors ? '<span style="color:var(--bad-text);font-weight:600">' + C.fmt(p.errors) + '</span>' : '<span class="muted">0</span>') + '</td>'
                + '<td>' + issueTag + '</td>'
                + '<td class="num nowrap">'
                + ((p.friction_score > 0 || p.errors > 0) ? '<button type="button" class="agent-btn" data-agent-fr-idx="' + pages.indexOf(p) + '">🤖 ' + C.te('Agent') + '</button> ' : '')
                + '<button type="button" class="all-btn" data-page-ux="' + C.esc(p.path) + '">' + C.te('Inspect →') + '</button></td></tr>';
            }).join('') + '</table>'
          : '<p class="muted">' + C.te('No UX friction recorded in this period — looking smooth!') + '</p>')
        + '</div>';

      var sampleNote = d.sampled_details
        ? '<span class="muted" style="font-size:11.5px;font-weight:400">' + C.te('Sampled from latest 4,000 friction events (KPI totals above are exact)') + '</span>'
        : '';

      var errs = d.errors || [];
      var errHtml = '<div class="panel" style="margin-bottom:14px"><div class="sec-head" style="margin-top:0"><h2>' + C.te('Frontend JS errors') + '</h2>' + sampleNote + '</div>'
        + (errs.length
          ? '<table><tr><th>' + C.te('Error message') + '</th><th class="num">' + C.te('Count') + '</th><th class="num">' + C.te('Visitors') + '</th><th>' + C.te('Pages') + '</th><th>' + C.te('Environment') + '</th><th>' + C.te('Last seen') + '</th><th></th></tr>'
            + errs.map(function (e, eIdx) {
              return '<tr><td style="max-width:340px;word-break:break-word"><code style="color:var(--bad-text)">' + C.esc(e.message) + '</code>' + (e.filename ? '<div class="muted" style="font-size:11.5px;margin-top:2px">' + C.esc(e.filename) + '</div>' : '') + '</td>'
                + '<td class="num"><b>' + C.fmt(e.count) + '</b></td>'
                + '<td class="num">' + C.fmt(e.visitors) + '</td>'
                + '<td class="muted">' + e.pages.map(C.esc).join(', ') + '</td>'
                + '<td class="muted nowrap">' + C.esc((e.browsers || []).slice(0, 2).join('/') + (e.oses && e.oses.length ? ' · ' + e.oses.slice(0, 2).join('/') : '')) + '</td>'
                + '<td class="muted nowrap">' + C.esc(fmtTs(e.last_seen)) + '</td>'
                + '<td class="num nowrap"><button type="button" class="agent-btn" data-agent-err-idx="' + eIdx + '">🤖 ' + C.te('Agent') + '</button></td></tr>';
            }).join('') + '</table>'
          : '<p class="muted">' + C.te('No frontend JS errors recorded in this period.') + '</p>')
        + '</div>';

      var els = d.elements || [];
      var elHtml = els.length
        ? '<div class="panel"><div class="sec-head" style="margin-top:0"><h2>' + C.te('Top friction elements') + '</h2>' + sampleNote + '</div>'
          + '<table><tr><th>' + C.te('Element / Zone') + '</th><th>' + C.te('Page') + '</th><th class="num">' + C.te('Clicks') + '</th><th class="num">' + C.te('Dead clicks') + '</th><th class="num">' + C.te('Rage clicks') + '</th><th class="num">' + C.te('Dead ratio') + '</th></tr>'
          + els.map(function (el) {
            return '<tr><td><code>' + C.esc(el.target) + '</code></td><td>' + C.esc(el.path) + '</td><td class="num">' + C.fmt(el.clicks) + '</td>'
              + '<td class="num">' + (el.dead ? '<span class="tag warn">' + C.fmt(el.dead) + '</span>' : '0') + '</td>'
              + '<td class="num">' + (el.rage ? '<span class="tag bad">' + C.fmt(el.rage) + '</span>' : '0') + '</td>'
              + '<td class="num">' + (el.dead_ratio * 100).toFixed(1) + '%</td></tr>';
          }).join('') + '</table></div>'
        : '';

      host.innerHTML = cards + pagesHtml + errHtml + elHtml;
      host.querySelectorAll('[data-page-ux]').forEach(function (b) {
        b.addEventListener('click', function () { openPageDrilldown(b.dataset.pageUx); });
      });
      host.querySelectorAll('[data-agent-fr-idx]').forEach(function (b) {
        b.addEventListener('click', function () {
          var p = pages[Number(b.dataset.agentFrIdx)];
          if (p && window.PVAgent) {
            window.PVAgent.openHandoffModal(C.site, {
              title: 'Reduce UX friction on ' + p.path + ' (score ' + p.friction_score + ', ' + p.top_issue + ')',
              source_type: 'friction',
              target_path: p.path,
              metric_key: 'friction_score',
              baseline_value: Number(p.friction_score || 0),
              target_direction: 'down',
              agent_context: { pv: p.pv, rage: p.rage, dead: p.dead, quick_backs: p.quick_backs, errors: p.errors, top_issue: p.top_issue },
            });
          }
        });
      });
      host.querySelectorAll('[data-agent-err-idx]').forEach(function (b) {
        b.addEventListener('click', function () {
          var er = errs[Number(b.dataset.agentErrIdx)];
          if (er && window.PVAgent) {
            window.PVAgent.openHandoffModal(C.site, {
              title: 'Fix JS error: ' + String(er.message || '').slice(0, 100),
              source_type: 'error',
              target_path: (er.pages && er.pages[0]) || '/',
              metric_key: 'error_count',
              baseline_value: Number(er.count || 0),
              target_direction: 'down',
              agent_context: { message: er.message, filename: er.filename, pages: er.pages, browsers: er.browsers, oses: er.oses, visitors: er.visitors },
            });
          }
        });
      });
    } catch (e) {
      host.innerHTML = '<div class="panel"><p class="muted">' + C.te('no data yet') + '</p></div>';
    }
  }

  // =========================================================================
  // 3. RETENTION COHORTS + NEW VS RETURNING VS POWER VISITORS
  // =========================================================================
  async function loadRetention() {
    var host = document.getElementById('behBody');
    host.innerHTML = '<div class="panel"><p class="loading">' + C.te('loading…') + '</p></div>';
    try {
      var qs = '&granularity=' + encodeURIComponent(retentionState.granularity)
        + (retentionState.channel ? '&channel=' + encodeURIComponent(retentionState.channel) : '')
        + (retentionState.entry_page ? '&entry_page=' + encodeURIComponent(retentionState.entry_page) : '');
      var d = await C.get('retention', qs);

      var chOpts = '<option value="">' + C.te('All channels') + '</option>'
        + (d.available_channels || []).map(function (c) {
          return '<option value="' + C.esc(c) + '"' + (retentionState.channel === c ? ' selected' : '') + '>' + C.esc(C.t(C.CHANNEL_LABEL && C.CHANNEL_LABEL[c] || c)) + '</option>';
        }).join('');
      var epOpts = '<option value="">' + C.te('All entry pages') + '</option>'
        + (d.available_entry_pages || []).map(function (p) {
          return '<option value="' + C.esc(p) + '"' + (retentionState.entry_page === p ? ' selected' : '') + '>' + C.esc(p) + '</option>';
        }).join('');

      var ctrls = '<div class="deep-ctrls">'
        + '<span class="tabs" id="retGran">'
        + '<button type="button" data-g="day"' + (retentionState.granularity === 'day' ? ' class="active"' : '') + '>' + C.te('Daily (D1–D30)') + '</button>'
        + '<button type="button" data-g="week"' + (retentionState.granularity === 'week' ? ' class="active"' : '') + '>' + C.te('Weekly (W1–W4)') + '</button>'
        + '</span>'
        + '<select id="retCh" aria-label="Channel">' + chOpts + '</select>'
        + '<select id="retEp" aria-label="Entry page">' + epOpts + '</select>'
        + '</div>';

      // New vs Returning vs Power section
      var segs = d.segments || [];
      var segBar = segs.some(function (s) { return s.visitors > 0; })
        ? '<div class="seg-bar">' + segs.map(function (s) {
          var meta = SEG_META[s.segment] || { label: s.segment, color: '#64748b' };
          return s.share > 0 ? '<div style="width:' + (s.share * 100).toFixed(1) + '%;background:' + meta.color + '" title="' + C.esc(C.t(meta.label) + ': ' + C.fmt(s.visitors) + ' (' + (s.share * 100).toFixed(1) + '%)') + '"></div>' : '';
        }).join('') + '</div>' : '';

      var segTable = '<div class="panel" style="margin-bottom:14px"><div class="sec-head" style="margin-top:0"><h2>' + C.te('New vs Returning vs Power visitors') + '</h2></div>'
        + segBar
        + '<table><tr><th>' + C.te('Segment') + '</th><th class="num">' + C.te('Visitors') + '</th><th class="num">' + C.te('Share') + '</th><th class="num">' + C.te('Sessions') + '</th><th class="num">' + C.te('Pages / session') + '</th><th class="num">' + C.te('Avg dwell') + '</th><th class="num">' + C.te('Conv. rate') + '</th><th class="num">' + C.te('Revenue') + '</th></tr>'
        + segs.map(function (s) {
          var meta = SEG_META[s.segment] || { label: s.segment, color: '#64748b' };
          return '<tr><td><i class="dot" style="background:' + meta.color + '"></i><b>' + C.te(meta.label) + '</b></td>'
            + '<td class="num"><b>' + C.fmt(s.visitors) + '</b></td>'
            + '<td class="num muted">' + (s.share * 100).toFixed(1) + '%</td>'
            + '<td class="num">' + C.fmt(s.sessions) + '</td>'
            + '<td class="num">' + Number(s.pv_per_session || 0).toFixed(2) + '</td>'
            + '<td class="num">' + C.dur(s.avg_duration_ms) + '</td>'
            + '<td class="num">' + (s.conversion_rate * 100).toFixed(1) + '%</td>'
            + '<td class="num">' + (s.revenue_usd ? C.money(s.revenue_usd) : '<span class="muted">–</span>') + '</td></tr>';
        }).join('') + '</table></div>';

      // Cohort Matrix Heatmap
      var offsets = d.offsets || [];
      var cohorts = d.cohorts || [];
      var avgs = d.averages || [];
      var cellBg = function (rate) {
        if (rate == null) return '';
        var a = Math.min(0.68, 0.06 + rate * 0.62);
        return 'background:rgba(37,99,235,' + a.toFixed(2) + ');' + (rate >= 0.45 ? 'color:#fff;font-weight:600;' : '');
      };

      var matHtml = '<div class="panel">' + ctrls
        + '<div class="sec-head" style="margin-top:6px"><h2>' + C.te('Retention cohort matrix') + '</h2></div>'
        + (cohorts.length
          ? '<table class="cohort-tbl"><tr><th>' + C.te('Cohort') + '</th><th class="num">' + C.te('Visitors') + '</th>'
            + offsets.map(function (o) { return '<th class="num">' + C.esc(o) + '</th>'; }).join('') + '</tr>'
            + '<tr class="cohort-avg"><td><b>' + C.te('Weighted average') + '</b></td><td class="num muted">' + C.fmt(cohorts.reduce(function (a, c) { return a + c.size; }, 0)) + '</td>'
            + avgs.map(function (a) {
              return '<td class="num" style="' + cellBg(a.rate) + '">' + (a.rate == null ? '<span class="muted">–</span>' : (a.rate * 100).toFixed(1) + '%') + '</td>';
            }).join('') + '</tr>'
            + cohorts.map(function (c) {
              return '<tr><td class="nowrap"><b>' + C.esc(c.cohort) + '</b></td><td class="num">' + C.fmt(c.size) + '</td>'
                + c.buckets.map(function (b) {
                  if (!b.mature || b.rate == null) return '<td class="num muted">–</td>';
                  return '<td class="num" style="' + cellBg(b.rate) + '" title="' + C.esc(b.retained + ' / ' + c.size) + '">' + (b.rate * 100).toFixed(1) + '%</td>';
                }).join('') + '</tr>';
            }).join('') + '</table>'
          : '<p class="muted">' + C.te('No cohorts yet for this filter.') + '</p>')
        + '</div>';

      host.innerHTML = segTable + matHtml;
      host.querySelectorAll('#retGran button').forEach(function (b) {
        b.addEventListener('click', function () { retentionState.granularity = b.dataset.g; loadRetention(); });
      });
      document.getElementById('retCh').addEventListener('change', function (e) { retentionState.channel = e.target.value; loadRetention(); });
      document.getElementById('retEp').addEventListener('change', function (e) { retentionState.entry_page = e.target.value; loadRetention(); });
    } catch (e) {
      host.innerHTML = '<div class="panel"><p class="muted">' + C.te('no data yet') + '</p></div>';
    }
  }

  // =========================================================================
  // 4. SCROLL DEPTH FUNNEL & ELEMENT CLICK MAP (+ Overview Page Drilldown)
  // =========================================================================
  function scrollFunnelBars(s) {
    var tiers = [
      { label: '25%', rate: s.reach_25 || 0 },
      { label: '50%', rate: s.reach_50 || 0 },
      { label: '75%', rate: s.reach_75 || 0 },
      { label: '90%', rate: s.reach_90 || 0 },
    ];
    return '<div class="cards cards-3" style="margin-bottom:14px">'
      + '<div class="card"><div class="v">' + (s.median_scroll || 0) + '%</div><div class="k">' + C.te('Median scroll depth') + '</div></div>'
      + '<div class="card"><div class="v">' + C.dur(s.avg_dwell_ms || 0) + '</div><div class="k">' + C.te('Avg dwell') + '</div></div>'
      + '<div class="card"><div class="v">' + C.fmt(s.total_clicks || 0) + '</div><div class="k">' + C.te('Tracked clicks') + '</div></div>'
      + '</div>'
      + '<div style="margin-bottom:14px">'
      + tiers.map(function (t) {
        var pct = Math.round(t.rate * 1000) / 10;
        return '<div class="frow"><div class="fbar-wrap"><div class="fbar" style="width:' + Math.max(pct, 1).toFixed(1) + '%"></div>'
          + '<span class="flabel">' + C.te('Reached') + ' ' + t.label + '</span></div>'
          + '<div class="fstat"><b>' + pct.toFixed(1) + '%</b></div></div>';
      }).join('')
      + '</div>';
  }

  function clickMapTable(els, showPath) {
    if (!els || !els.length) return '<p class="muted">' + C.te('No element click data recorded yet.') + '</p>';
    return '<table><tr><th>' + C.te('Element / Zone') + '</th>' + (showPath ? '<th>' + C.te('Page') + '</th>' : '')
      + '<th class="num">' + C.te('Clicks') + '</th><th class="num">' + C.te('Unique clickers') + '</th><th class="num">' + C.te('Dead-click ratio') + '</th></tr>'
      + els.map(function (e) {
        var deadBadge = e.dead_clicks > 0
          ? '<span class="tag warn">' + (e.dead_ratio * 100).toFixed(0) + '% (' + C.fmt(e.dead_clicks) + ')</span>'
          : '<span class="muted">0%</span>';
        return '<tr><td><code>' + C.esc(e.target) + '</code>' + (e.rage_clicks ? ' <span class="tag bad">' + C.te('Rage') + ' ×' + e.rage_clicks + '</span>' : '') + '</td>'
          + (showPath ? '<td class="muted">' + C.esc(e.path) + '</td>' : '')
          + '<td class="num"><b>' + C.fmt(e.clicks) + '</b></td>'
          + '<td class="num">' + C.fmt(e.unique_visitors) + '</td>'
          + '<td class="num">' + deadBadge + '</td></tr>';
      }).join('') + '</table>';
  }

  async function loadEngagement() {
    var host = document.getElementById('behBody');
    host.innerHTML = '<div class="panel"><p class="loading">' + C.te('loading…') + '</p></div>';
    try {
      var d = await C.get('engagement', engagementPath ? '&path=' + encodeURIComponent(engagementPath) : '');
      var pages = d.pages || [];
      var pathOpts = '<option value="">' + C.te('All pages') + '</option>'
        + pages.map(function (p) {
          return '<option value="' + C.esc(p.path) + '"' + (engagementPath === p.path ? ' selected' : '') + '>' + C.esc(p.path) + ' (' + C.fmt(p.samples) + ')</option>';
        }).join('');
      if (engagementPath && !pages.some(function (p) { return p.path === engagementPath; })) {
        pathOpts += '<option value="' + C.esc(engagementPath) + '" selected>' + C.esc(engagementPath) + '</option>';
      }

      var ctrls = '<div class="deep-ctrls">'
        + '<select id="engPath" aria-label="Page">' + pathOpts + '</select>'
        + (engagementPath ? '<button type="button" class="btn sm" id="engReset">' + C.te('Show all pages') + '</button>' : '')
        + '<span class="muted" style="font-size:12px;margin-left:auto">' + C.te('Tip: tag key CTAs with') + ' <code>data-pvuv-zone="hero-cta"</code></span>'
        + '</div>';

      var pagesTbl = !engagementPath && pages.length
        ? '<div class="panel" style="margin-top:14px"><div class="sec-head" style="margin-top:0"><h2>' + C.te('Scroll depth by page') + '</h2></div>'
          + '<table><tr><th>' + C.te('Path') + '</th><th class="num">' + C.te('Visits') + '</th><th class="num">' + C.te('Median scroll') + '</th><th class="num">25%</th><th class="num">50%</th><th class="num">75%</th><th class="num">90%</th><th class="num">' + C.te('Clicks') + '</th></tr>'
          + pages.map(function (p) {
            return '<tr class="clickable" data-eng-pick="' + C.esc(p.path) + '"><td><b>' + C.esc(p.path) + '</b></td>'
              + '<td class="num">' + C.fmt(p.samples) + '</td>'
              + '<td class="num"><b>' + p.median_scroll + '%</b></td>'
              + '<td class="num">' + Math.round(p.reach_25 * 100) + '%</td>'
              + '<td class="num">' + Math.round(p.reach_50 * 100) + '%</td>'
              + '<td class="num">' + Math.round(p.reach_75 * 100) + '%</td>'
              + '<td class="num">' + Math.round(p.reach_90 * 100) + '%</td>'
              + '<td class="num">' + C.fmt(p.clicks) + '</td></tr>';
          }).join('') + '</table></div>'
        : '';

      host.innerHTML = '<div class="panel">' + ctrls + scrollFunnelBars(d.summary || {}) + '</div>'
        + '<div class="panel" style="margin-top:14px"><div class="sec-head" style="margin-top:0"><h2>' + C.te('Top clicked elements & zones') + '</h2></div>'
        + clickMapTable(d.elements || [], !engagementPath) + '</div>'
        + pagesTbl;

      document.getElementById('engPath').addEventListener('change', function (e) { engagementPath = e.target.value; loadEngagement(); });
      var rst = document.getElementById('engReset');
      if (rst) rst.addEventListener('click', function () { engagementPath = ''; loadEngagement(); });
      host.querySelectorAll('[data-eng-pick]').forEach(function (tr) {
        tr.addEventListener('click', function () { engagementPath = tr.dataset.engPick; loadEngagement(); });
      });
    } catch (e) {
      host.innerHTML = '<div class="panel"><p class="muted">' + C.te('no data yet') + '</p></div>';
    }
  }

  async function openPageDrilldown(path) {
    C.openModal(C.t('Page UX drilldown') + ' · ' + path, '<p class="loading">' + C.te('loading…') + '</p>');
    try {
      var d = await C.get('engagement', '&path=' + encodeURIComponent(path));
      var s = d.summary || {};
      var frChips = [];
      if (s.rage) frChips.push('<span class="tag bad">' + C.fmt(s.rage) + ' ' + C.te('rage clicks') + '</span>');
      if (s.dead) frChips.push('<span class="tag warn">' + C.fmt(s.dead) + ' ' + C.te('dead clicks') + '</span>');
      if (s.quick_backs) frChips.push('<span class="tag warn">' + C.fmt(s.quick_backs) + ' ' + C.te('quick backs') + '</span>');
      if (s.errors) frChips.push('<span class="tag bad">' + C.fmt(s.errors) + ' ' + C.te('JS errors') + '</span>');
      var frRow = frChips.length
        ? '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">' + frChips.join('') + '</div>'
        : '<p class="muted" style="font-size:12.5px;margin:0 0 12px">' + C.te('Zero friction or JS errors recorded on this page.') + '</p>';

      document.getElementById('modalBody').innerHTML = frRow + scrollFunnelBars(s)
        + '<h3 style="margin:12px 0 8px">' + C.te('Top clicked elements & zones') + '</h3>'
        + clickMapTable(d.elements || [], false)
        + '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">'
        + '<a class="btn sm" href="/visitor.html?site=' + encodeURIComponent(C.site) + '&path=' + encodeURIComponent(path) + '">' + C.te('Inspect visitors →') + '</a>'
        + '</div>';
    } catch (e) {
      document.getElementById('modalBody').innerHTML = '<p class="muted">' + C.te('no data yet') + '</p>';
    }
  }

  // =========================================================================
  // 5. REAL VISITOR SESSIONS FEED + INTENT SCORE + BEHAVIOR DIARY
  // =========================================================================
  async function loadSessions() {
    var host = document.getElementById('behBody');
    host.innerHTML = '<div class="panel"><p class="loading">' + C.te('loading…') + '</p></div>';
    try {
      var d = await C.get('sessions', '&preset=' + encodeURIComponent(sessionsPreset) + '&limit=50');
      var sum = d.summary || {};
      var presets = [
        { k: 'all', label: C.t('All sessions'), n: sum.total || 0 },
        { k: 'hot_unconverted', label: '🔥 ' + C.t('High-intent unconverted'), n: sum.hot_unconverted || 0 },
        { k: 'friction', label: '💢 ' + C.t('Hit friction / errors'), n: sum.friction_sessions || 0 },
        { k: 'converted', label: '✅ ' + C.t('Converted'), n: sum.converted || 0 },
      ];
      var presetBar = '<div class="pill-bar">' + presets.map(function (p) {
        return '<button type="button" class="ch-pill' + (sessionsPreset === p.k ? ' active-pill' : '') + '" data-sp="' + p.k + '">'
          + '<span>' + C.esc(p.label) + '</span><b>' + C.fmt(p.n) + '</b></button>';
      }).join('') + '</div>';

      var rows = d.sessions || [];
      var tbl = rows.length
        ? '<table><tr><th>' + C.te('Intent') + '</th><th>' + C.te('Visitor & Source') + '</th><th>' + C.te('Journey') + '</th><th class="num">' + C.te('Dwell') + '</th><th class="num">' + C.te('Scroll') + '</th><th>' + C.te('Events & Friction') + '</th><th>' + C.te('Time') + '</th></tr>'
          + rows.map(function (s) {
            var im = INTENT_META[s.intent_tier] || INTENT_META.cold;
            var badges = [];
            (s.custom_events || []).slice(0, 2).forEach(function (ev) { badges.push('<span class="tag good">⚡ ' + C.esc(ev) + '</span>'); });
            if (s.revenue_usd > 0) badges.push('<span class="tag good">' + C.money(s.revenue_usd) + '</span>');
            if (s.errors) badges.push('<span class="tag bad">⚠ ' + s.errors + ' ' + C.te('JS err') + '</span>');
            if (s.rage) badges.push('<span class="tag bad">' + s.rage + ' ' + C.te('rage') + '</span>');
            if (s.dead) badges.push('<span class="tag warn">' + s.dead + ' ' + C.te('dead') + '</span>');
            if (s.quick_backs) badges.push('<span class="tag warn">' + C.te('Quick back') + '</span>');
            var pathTxt = s.entry_page === s.exit_page ? s.entry_page : (s.entry_page + ' → ' + s.exit_page);
            return '<tr class="clickable" data-sid="' + C.esc(s.session_id) + '">'
              + '<td class="nowrap"><span class="tag ' + im.cls + '">' + im.icon + ' ' + C.te(im.label) + ' · ' + s.intent_score + '</span></td>'
              + '<td><div>' + C.flagEmoji(s.country) + ' <b>' + C.esc(C.sourceLabel(s.source)) + '</b>'
              + (s.is_returning ? ' <span class="tag info">' + C.te('Returning') + '</span>' : '') + '</div>'
              + '<div class="muted" style="font-size:11.5px">' + C.esc(s.device_type || '–') + (s.browser ? ' · ' + C.esc(s.browser) : '') + ' · ' + C.esc(String(s.visitor_id).slice(0, 8)) + '…</div></td>'
              + '<td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + C.esc(pathTxt) + '">' + C.esc(pathTxt) + ' <span class="muted">(' + s.pageviews + 'p)</span></td>'
              + '<td class="num nowrap">' + C.dur(s.duration_ms) + '</td>'
              + '<td class="num nowrap">' + (s.max_scroll ? s.max_scroll + '%' : '<span class="muted">–</span>') + '</td>'
              + '<td><div style="display:flex;gap:4px;flex-wrap:wrap">' + (badges.length ? badges.join('') : '<span class="muted">–</span>') + '</div></td>'
              + '<td class="muted nowrap">' + C.esc(fmtTs(s.started_at)) + '</td></tr>';
          }).join('') + '</table>'
        : '<p class="muted">' + C.te('No sessions matched this filter in the selected period.') + '</p>';

      host.innerHTML = '<div class="panel">' + presetBar + tbl + '</div>';
      host.querySelectorAll('[data-sp]').forEach(function (b) {
        b.addEventListener('click', function () { sessionsPreset = b.dataset.sp; loadSessions(); });
      });
      host.querySelectorAll('tr[data-sid]').forEach(function (tr) {
        tr.addEventListener('click', function () { openSessionDiary(tr.dataset.sid); });
      });
    } catch (e) {
      host.innerHTML = '<div class="panel"><p class="muted">' + C.te('no data yet') + '</p></div>';
    }
  }

  async function openSessionDiary(sid) {
    C.openModal(C.t('Behavior diary'), '<p class="loading">' + C.te('loading…') + '</p>');
    try {
      var d = await C.get('sessions/' + encodeURIComponent(sid) + '/timeline');
      var s = d.session || {};
      var im = INTENT_META[s.intent_tier] || INTENT_META.cold;
      var head = '<div class="diary-head">'
        + '<span class="tag ' + im.cls + '">' + im.icon + ' ' + C.te(im.label) + ' (' + (s.intent_score || 0) + ')</span>'
        + '<span>' + C.flagEmoji(s.country) + ' <b>' + C.esc(C.sourceLabel(s.source)) + '</b></span>'
        + (s.is_returning ? '<span class="tag info">' + C.te('Returning') + '</span>' : '<span class="tag">' + C.te('New') + '</span>')
        + '<span class="muted">' + C.esc(s.device_type || '') + (s.browser ? ' · ' + C.esc(s.browser) + '/' + C.esc(s.os || '') : '') + '</span>'
        + '<span class="muted">' + C.dur(s.duration_ms) + (s.max_scroll ? ' · ' + s.max_scroll + '% ' + C.te('scroll') : '') + '</span>'
        + (s.revenue_usd > 0 ? '<span class="tag good">' + C.money(s.revenue_usd) + '</span>' : '')
        + '</div>';

      // One-line visual breadcrumb summary
      var steps = d.diary || [];
      var crumbs = [C.sourceLabel(s.source)].concat(steps.map(function (st) {
        if (st.kind === 'page') {
          var extra = [];
          if (st.dwell_ms) extra.push(C.dur(st.dwell_ms));
          if (st.max_scroll != null) extra.push(st.max_scroll + '%');
          return st.path + (extra.length ? ' [' + extra.join(' · ') + ']' : '');
        }
        return '⚡ ' + st.label;
      }));
      var summaryLine = '<div class="diary-summary">' + C.esc(fmtHM(s.started_at)) + ' ' + crumbs.map(C.esc).join(' → ') + '</div>';

      var timeline = '<ul class="diary-tl">' + steps.map(function (st) {
        var meta = [];
        if (st.dwell_ms) meta.push(C.te('stayed') + ' ' + C.dur(st.dwell_ms));
        if (st.max_scroll != null) meta.push(C.te('scrolled') + ' ' + st.max_scroll + '%');
        if (st.clicks && st.clicks.length) {
          meta.push(C.te('Clicked') + ' ' + st.clicks.slice(0, 3).map(function (c) {
            return '<code>' + C.esc(c.target) + '</code>' + (c.count > 1 ? '×' + c.count : '')
              + (c.dead ? ' <span class="tag warn">' + C.te('dead') + '</span>' : '')
              + (c.rage ? ' <span class="tag bad">' + C.te('rage') + '</span>' : '');
          }).join(' '));
        }
        if (st.quick_back) meta.push('<span class="tag warn">' + C.te('Quick back') + '</span>');
        if (st.errors && st.errors.length) {
          meta.push('<span class="tag bad">⚠ ' + C.esc(st.errors[0].slice(0, 90)) + '</span>');
        }
        if (st.detail) meta.push('<code>' + C.esc(st.detail) + '</code>');
        if (st.revenue_usd) meta.push('<span class="tag good">' + C.money(st.revenue_usd) + '</span>');
        var dotCls = st.kind === 'revenue' || st.kind === 'event' ? 'ev-good' : st.errors && st.errors.length ? 'ev-bad' : 'ev-page';
        return '<li class="' + dotCls + '"><span class="dt">' + C.esc(fmtHM(st.ts)) + '</span>'
          + '<div class="db"><b>' + C.esc(st.kind === 'page' ? st.path : st.label) + '</b>'
          + (meta.length ? '<div class="dm">' + meta.join(' · ') + '</div>' : '') + '</div></li>';
      }).join('') + '</ul>';

      document.getElementById('modalBody').innerHTML = head + summaryLine + timeline
        + '<div style="display:flex;justify-content:flex-end;margin-top:12px">'
        + '<a class="btn sm" href="/visitor.html?site=' + encodeURIComponent(C.site) + '&vid=' + encodeURIComponent(s.visitor_id) + '">' + C.te('Open full visitor profile ↗') + '</a>'
        + '</div>';
    } catch (e) {
      document.getElementById('modalBody').innerHTML = '<p class="muted">' + C.te('no data yet') + '</p>';
    }
  }

  // =========================================================================
  // 6. REVENUE ATTRIBUTION & RPV MODAL (SDK + Stripe / Generic Webhook)
  // =========================================================================
  async function openRevenueModal() {
    C.openModal(C.t('Revenue attribution & RPV'), '<p class="loading">' + C.te('loading…') + '</p>');
    try {
      var d = await C.get('revenue');
      var s = d.summary || {};
      var apiBase = location.origin.replace(/^(https?:\/\/)(?:www|console|analytics)\./, '$1in.');
      var whUrl = d.webhook_url || (apiBase + '/v1/webhooks/revenue/' + C.site);
      var fmtRpv = C.moneyCompact || C.money;
      var fmtConv = C.pctCompact || function (x) { return ((x || 0) * 100).toFixed(2) + '%'; };
      var kpis = '<div class="cards cards-4" style="margin-bottom:14px">'
        + '<div class="card"><div class="v">' + C.money(s.revenue || 0) + '</div><div class="k">' + C.te('Revenue') + '</div></div>'
        + '<div class="card"><div class="v">' + fmtRpv(s.rpv || 0) + '</div><div class="k">' + C.te('RPV') + '</div><div class="h">' + C.te('Revenue per visitor') + '</div></div>'
        + '<div class="card"><div class="v">' + C.fmt(s.paying_visitors || 0) + '</div><div class="k">' + C.te('Paying visitors') + '</div><div class="h">' + fmtConv(s.conversion_rate || 0) + ' ' + C.te('conv.') + '</div></div>'
        + '<div class="card"><div class="v">' + C.fmt(s.orders || 0) + '</div><div class="k">' + C.te('Orders') + '</div><div class="h">AOV ' + C.money(s.aov || 0) + '</div></div>'
        + '</div>';

      var miniAttr = function (title, rows, isSource) {
        if (!rows || !rows.length) return '';
        return '<div style="margin-bottom:12px"><h3>' + C.te(title) + '</h3><table><tr><th>' + C.te('Dimension') + '</th><th class="num">' + C.te('Orders') + '</th><th class="num">' + C.te('Revenue') + '</th></tr>'
          + rows.slice(0, 6).map(function (r) {
            return '<tr><td>' + C.esc(isSource ? C.sourceLabel(r.key) : r.key) + '</td><td class="num">' + C.fmt(r.orders) + '</td><td class="num"><b>' + C.money(r.revenue) + '</b></td></tr>';
          }).join('') + '</table></div>';
      };

      var attrGrid = (s.orders > 0)
        ? '<div class="grid2" style="margin-bottom:14px">' + miniAttr('By source', d.by_source, true) + miniAttr('By landing page', d.by_page, false) + '</div>'
        : '';

      var sdkSnippet = "pvuv('revenue', {\n  amount: 19.99,\n  currency: 'USD',\n  orderId: 'ord_2026_001', // idempotent\n  product: 'Pro Plan'\n});";
      var setupHtml = '<div style="border-top:1px solid var(--border);padding-top:12px">'
        + '<h3>' + C.te('Option 1 · Frontend SDK (idempotent by orderId)') + '</h3>'
        + '<pre class="code-block" style="margin-bottom:12px">' + C.esc(sdkSnippet) + '</pre>'
        + '<h3>' + C.te('Option 2 · Server-side Payment Webhook (Stripe & Generic JSON)') + '</h3>'
        + '<p class="muted" style="font-size:12px;margin:4px 0 8px">' + C.te('Send Stripe checkout.session.completed / invoice.paid (pass visitor_id in client_reference_id or metadata.pvuv_vid) or signed JSON POSTs to:') + '</p>'
        + '<pre class="code-block" style="margin-bottom:10px">' + C.esc(whUrl) + '</pre>'
        + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
        + '<input id="whCustomSecret" type="text" placeholder="' + C.esc(C.t('Optional: paste Stripe whsec_... or leave blank to generate')) + '" style="flex:1;min-width:220px">'
        + '<button type="button" class="btn sm primary" id="whGenBtn">' + C.te(d.has_webhook_secret ? 'Rotate signing secret' : 'Generate signing secret') + '</button>'
        + '</div>'
        + '<div id="whSecretOut" style="margin-top:8px;font-size:12.5px">'
        + (d.has_webhook_secret ? '<span class="tag good">' + C.te('Signing secret configured') + '</span>' : '<span class="muted">' + C.te('No webhook signing secret configured yet.') + '</span>')
        + '</div></div>';

      document.getElementById('modalBody').innerHTML = kpis + attrGrid + setupHtml;
      document.getElementById('whGenBtn').addEventListener('click', async function () {
        var custom = document.getElementById('whCustomSecret').value.trim();
        var out = document.getElementById('whSecretOut');
        out.innerHTML = '<span class="loading">' + C.te('saving…') + '</span>';
        try {
          var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/revenue_webhook', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(custom ? { secret: custom } : {}),
          }));
          var res = await r.json();
          if (r.ok) {
            out.innerHTML = '<div class="notice good" style="margin-top:6px"><div><b>' + C.te('Webhook secret saved — copy it now:') + '</b><br><code>' + C.esc(res.secret) + '</code></div></div>';
          } else {
            out.innerHTML = '<span style="color:var(--bad-text)">' + C.esc(res.error || C.t('save failed')) + '</span>';
          }
        } catch (e) {
          out.innerHTML = '<span style="color:var(--bad-text)">' + C.te('save failed') + '</span>';
        }
      });
    } catch (e) {
      document.getElementById('modalBody').innerHTML = '<p class="muted">' + C.te('no data yet') + '</p>';
    }
  }

  // =========================================================================
  // 7. TIMELINE ANNOTATIONS (CRUD + Chart Flag Markers)
  // =========================================================================
  async function loadAnnotations() {
    var runQ = (C && C.runQueuedApi) || window.__pvRunQueuedApi || function (fn) { return fn(); };
    try {
      var d = await runQ(async function () {
        var res = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/annotations'));
        return res.json();
      });
      cachedAnnotations = (d && d.annotations) || [];
    } catch (e) { cachedAnnotations = []; }
    return cachedAnnotations;
  }

  function renderAnnotationsModalBody() {
    var today = new Date().toISOString().slice(0, 10);
    var listHtml = cachedAnnotations.length
      ? '<table style="margin-bottom:14px"><tr><th>' + C.te('Date') + '</th><th>' + C.te('Category') + '</th><th>' + C.te('Title') + '</th><th></th></tr>'
        + cachedAnnotations.map(function (a) {
          var m = ANN_META[a.category] || ANN_META.note;
          return '<tr><td class="nowrap muted">' + C.esc(a.event_date) + '</td>'
            + '<td class="nowrap"><span class="tag" style="border-color:' + m.color + '44;color:' + m.color + '">' + m.icon + ' ' + C.te(m.label) + '</span></td>'
            + '<td>' + (a.url ? '<a href="' + C.esc(a.url) + '" target="_blank" rel="noopener">' + C.esc(a.title) + ' ↗</a>' : C.esc(a.title)) + '</td>'
            + '<td class="num nowrap"><button type="button" class="btn sm danger" data-ann-del="' + a.id + '">×</button></td></tr>';
        }).join('') + '</table>'
      : '<p class="muted" style="margin-bottom:14px">' + C.te('No annotations yet. Add release flags, marketing campaigns, or incident markers to explain traffic changes.') + '</p>';

    var formHtml = '<form id="annForm" style="display:grid;gap:8px;padding-top:10px;border-top:1px solid var(--border)">'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap">'
      + '<input type="date" id="annDate" value="' + today + '" required>'
      + '<select id="annCat">'
      + '<option value="release">🚀 ' + C.te('Release') + '</option>'
      + '<option value="marketing">📣 ' + C.te('Marketing') + '</option>'
      + '<option value="incident">🚨 ' + C.te('Incident') + '</option>'
      + '<option value="note">📝 ' + C.te('Note') + '</option>'
      + '</select>'
      + '<input type="text" id="annTitle" placeholder="' + C.esc(C.t('e.g. Shipped v2.4 pricing page')) + '" required maxlength="140" style="flex:1;min-width:180px">'
      + '</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">'
      + '<input type="url" id="annUrl" placeholder="' + C.esc(C.t('Optional link (PR / release URL)')) + '" maxlength="500" style="flex:1;min-width:200px">'
      + '<button type="submit" class="btn sm primary">＋ ' + C.te('Add annotation') + '</button>'
      + '</div>'
      + '</form>';

    var ciCurl = 'curl -X POST "' + location.origin + '/api/sites/' + C.site + '/annotations" \\\n'
      + '  -H "Authorization: Bearer YOUR_API_TOKEN" \\\n'
      + '  -H "Content-Type: application/json" \\\n'
      + '  -d \'{"event_date":"' + today + '","title":"Deploy v1.2","category":"release"}\'';
    var ciHtml = '<details style="margin-top:12px"><summary class="muted" style="cursor:pointer;font-size:12px">' + C.te('Automate from CI/CD or deploy scripts') + '</summary>'
      + '<pre class="code-block" style="margin-top:6px">' + C.esc(ciCurl) + '</pre></details>';

    var body = document.getElementById('modalBody');
    body.innerHTML = listHtml + formHtml + ciHtml;
    body.querySelectorAll('[data-ann-del]').forEach(function (b) {
      b.addEventListener('click', async function () {
        await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/annotations/' + encodeURIComponent(b.dataset.annDel), { method: 'DELETE' }));
        await loadAnnotations();
        renderAnnotationsModalBody();
        if (C.onAnnotationsChanged) C.onAnnotationsChanged(cachedAnnotations);
      });
    });
    document.getElementById('annForm').addEventListener('submit', async function (e) {
      e.preventDefault();
      var payload = {
        event_date: document.getElementById('annDate').value,
        category: document.getElementById('annCat').value,
        title: document.getElementById('annTitle').value.trim(),
        url: document.getElementById('annUrl').value.trim() || null,
      };
      if (!payload.title) return;
      var r = await C.guard(await fetch('/api/sites/' + encodeURIComponent(C.site) + '/annotations', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }));
      if (r.ok) {
        await loadAnnotations();
        renderAnnotationsModalBody();
        if (C.onAnnotationsChanged) C.onAnnotationsChanged(cachedAnnotations);
      }
    });
  }

  async function openAnnotationsModal() {
    C.openModal(C.t('Timeline annotations'), '<p class="loading">' + C.te('loading…') + '</p>');
    await loadAnnotations();
    renderAnnotationsModalBody();
  }

  function annotationsForBucket(day, dayEnd) {
    if (!cachedAnnotations.length || !day) return [];
    var end = dayEnd || day;
    return cachedAnnotations.filter(function (a) { return a.event_date >= day && a.event_date <= end; });
  }

  // Render layered SVG annotation guide lines (under hit rect) + interactive flag badges (above hit rect)
  function buildAnnotationLayers(buckets, xs, topY, bottomY) {
    if (!cachedAnnotations.length || !buckets || !buckets.length) {
      return { linesSvg: '', badgesSvg: '', groups: {} };
    }
    var byIdx = new Map();
    cachedAnnotations.forEach(function (a) {
      var idx = -1;
      for (var i = 0; i < buckets.length; i++) {
        var b = buckets[i];
        var d0 = typeof b === 'string' ? b : b.day;
        var d1 = typeof b === 'string' ? b : (b.day_end || b.day);
        if (d0 && a.event_date >= d0 && a.event_date <= d1) { idx = i; break; }
      }
      if (idx < 0) return;
      var list = byIdx.get(idx) || [];
      list.push(a);
      byIdx.set(idx, list);
    });
    var linesSvg = '';
    var badgesSvg = '';
    var groups = {};
    byIdx.forEach(function (list, idx) {
      var x = xs(idx);
      var first = list[0];
      var m = ANN_META[first.category] || ANN_META.note;
      var b = buckets[idx];
      var d0 = typeof b === 'string' ? b : (b.day || first.event_date);
      var d1 = typeof b === 'string' ? b : (b.day_end || b.day || first.event_date);
      var dateLabel = d0 && d1 && d1 !== d0 ? (d0 + ' → ' + d1) : (d0 || first.event_date || '');
      var key = String(idx) + ':' + dateLabel;
      var bw = list.length >= 10 ? 22 : 18;
      var hitW = Math.max(26, bw + 8);
      var countStr = (list.length === 1 ? C.t('{n} annotation') : C.t('{n} annotations')).replace('{n}', String(list.length));
      var ariaLabel = dateLabel + ' · ' + countStr;

      groups[key] = { key: key, idx: idx, x: x, y: topY - 2, dateLabel: dateLabel, list: list };

      linesSvg += '<line class="ann-line" x1="' + x.toFixed(1) + '" y1="' + topY + '" x2="' + x.toFixed(1) + '" y2="' + bottomY + '" stroke="' + m.color + '" stroke-width="1.2" stroke-dasharray="3 2" opacity="0.72" pointer-events="none"/>';
      badgesSvg += '<g class="ann-badge" data-ann-key="' + C.esc(key) + '" data-date="' + C.esc(first.event_date) + '" role="button" tabindex="0" aria-label="' + C.esc(ariaLabel) + '">'
        + '<rect x="' + (x - hitW / 2).toFixed(1) + '" y="' + (topY - 5).toFixed(1) + '" width="' + hitW + '" height="22" fill="transparent"/>'
        + '<rect class="ann-badge-bg" x="' + (x - bw / 2).toFixed(1) + '" y="' + (topY - 2).toFixed(1) + '" width="' + bw + '" height="15" rx="4" fill="' + m.color + '" stroke="var(--surface)" stroke-width="1"/>'
        + '<text x="' + x.toFixed(1) + '" y="' + (topY + 9).toFixed(1) + '" text-anchor="middle" style="fill:#fff;font-size:9.5px;font-weight:600;pointer-events:none">' + (list.length > 1 ? list.length : m.icon) + '</text>'
        + '</g>';
    });
    return { linesSvg: linesSvg, badgesSvg: badgesSvg, groups: groups };
  }

  function buildAnnotationSvg(buckets, xs, topY, bottomY) {
    var layers = buildAnnotationLayers(buckets, xs, topY, bottomY);
    return layers.linesSvg + layers.badgesSvg;
  }

  // =========================================================================
  // BEHAVIOR TAB DISPATCHER
  // =========================================================================
  function renderSubTabs() {
    var nav = document.getElementById('behTabs');
    if (!nav) return;
    var items = [
      ['paths', 'User paths'],
      ['friction', 'Friction & errors'],
      ['retention', 'Retention & cohorts'],
      ['engagement', 'Scroll & clicks'],
      ['forms', 'Form abandonment'],
      ['sessions', 'Visitor sessions'],
      ['optimizations', 'Optimization ledger'],
    ];
    nav.innerHTML = items.map(function (it) {
      return '<button type="button" data-bsub="' + it[0] + '"' + (activeSub === it[0] ? ' class="active"' : '') + '>' + C.te(it[1]) + '</button>';
    }).join('');
    nav.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        activeSub = b.dataset.bsub;
        renderSubTabs();
        loadBehaviorSub();
      });
    });
  }

  function loadBehaviorSub() {
    if (activeSub === 'paths') return loadPaths();
    if (activeSub === 'friction') return loadFriction();
    if (activeSub === 'retention') return loadRetention();
    if (activeSub === 'engagement') return loadEngagement();
    if (activeSub === 'forms' && window.PVPro) return window.PVPro.loadFormsBehavior();
    if (activeSub === 'sessions') return loadSessions();
    if (activeSub === 'optimizations' && window.PVAgent) {
      return window.PVAgent.renderOptimizationLedger(document.getElementById('behBody'), C.site, false);
    }
  }

  function loadBehavior(sub) {
    if (sub && ['paths', 'friction', 'retention', 'engagement', 'forms', 'sessions', 'optimizations'].indexOf(sub) >= 0) {
      activeSub = sub;
    }
    renderSubTabs();
    return loadBehaviorSub();
  }

  window.PVDeep = {
    init: function (ctx) { C = ctx; },
    loadBehavior: loadBehavior,
    openPageDrilldown: openPageDrilldown,
    openSessionDiary: openSessionDiary,
    openRevenueModal: openRevenueModal,
    openAnnotationsModal: openAnnotationsModal,
    loadAnnotations: loadAnnotations,
    getAnnotations: function () { return cachedAnnotations; },
    annotationsForBucket: annotationsForBucket,
    buildAnnotationLayers: buildAnnotationLayers,
    buildAnnotationSvg: buildAnnotationSvg,
    ANN_META: ANN_META,
  };
})();
