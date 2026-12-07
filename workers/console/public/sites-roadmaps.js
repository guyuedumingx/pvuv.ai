/**
 * pvuv.ai Portfolio-Wide Roadmaps Overview Module (`sites-roadmaps.js`).
 * Rendered inside `sites.html` when "Roadmaps" view mode is active.
 * Plain vanilla JS, zero dependencies, full Light/Dark & EN/ZH i18n support.
 *
 * Features:
 *   1. Portfolio KPI bar (active sites, roadmap coverage, in-progress, achieved, overdue)
 *   2. Quick filter chips (All / Overdue / In Progress / Needs Plan) + live search sync
 *   3. Active sites first, Sandbox & Parked in default-collapsed lifecycle bars
 *   4. Horizontal connected node-link miniature (`●━━━●━━━◉┅┅┅○┅┅┅○`) with smart
 *      viewport-clamped hover/focus tooltips and direct links to each site's roadmap
 */
(function () {
  var state = {
    loading: false,
    loadedOnce: false,
    error: '',
    data: null, // { sites, summary, generated_at }
    filter: 'all', // all | overdue | in_progress | unplanned
    sandboxExpanded: false,
    parkedExpanded: false,
    searchQuery: '',
  };

  var STATUS_META = {
    planned:     { icon: '○', label: 'Planned',     zh: '待执行',   cls: 'st-planned' },
    in_progress: { icon: '◉', label: 'In Progress', zh: '进行中',   cls: 'st-in_progress' },
    achieved:    { icon: '✓', label: 'Achieved',    zh: '已达成',   cls: 'st-achieved' },
    partial:     { icon: '◐', label: 'Partial',     zh: '部分达成', cls: 'st-partial' },
    missed:      { icon: '!', label: 'Missed',      zh: '未达成',   cls: 'st-missed' },
    blocked:     { icon: '⊘', label: 'Blocked',     zh: '受阻',     cls: 'st-blocked' },
    skipped:     { icon: '–', label: 'Skipped',     zh: '已跳过',   cls: 'st-skipped' },
  };

  function isZh() {
    return (window.PVI18N && window.PVI18N.lang === 'zh')
      || (typeof document !== 'undefined' && document.documentElement.getAttribute('lang') === 'zh');
  }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function t(s) { return window.PVI18N ? window.PVI18N.t(s) : s; }
  function te(s) { return esc(t(s)); }
  function statusLabel(id) {
    var m = STATUS_META[id] || STATUS_META.planned;
    return isZh() ? m.zh : m.label;
  }

  function duePillHtml(step) {
    if (!step) return '';
    if (step.status === 'achieved' || step.status === 'partial') {
      return '<span class="rm-due-pill ' + (step.status === 'achieved' ? 'rm-due-good' : 'rm-due-warn') + '">'
        + esc(statusLabel(step.status)) + '</span>';
    }
    if (!step.target_date) return '';
    if (step.is_overdue) {
      return '<span class="rm-due-pill rm-due-bad">⚠ ' + esc(isZh() ? ('超期 ' + step.overdue_days + ' 天') : ('Overdue ' + step.overdue_days + 'd')) + '</span>';
    }
    if (step.is_due_today) {
      return '<span class="rm-due-pill rm-due-warn">⏰ ' + esc(isZh() ? '今日到期' : 'Due today') + '</span>';
    }
    if (step.days_remaining != null && step.days_remaining > 0) {
      return '<span class="rm-due-pill ' + (step.days_remaining <= 3 ? 'rm-due-warn' : 'rm-due-info') + '">'
        + esc(isZh() ? ('剩 ' + step.days_remaining + ' 天') : (step.days_remaining + 'd left')) + '</span>';
    }
    return '';
  }

  function matchesSearch(item) {
    var q = (state.searchQuery || '').trim().toLowerCase();
    if (!q) return true;
    var hay = [
      item.name || '',
      item.site_id || '',
      (item.domains || []).join(' '),
      (item.profile && item.profile.north_star_goal) || '',
      (item.profile && item.profile.owner_agent) || '',
      (item.current_step && item.current_step.title) || '',
    ].join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  }

  function matchesQuickFilter(item) {
    if (state.filter === 'all') return true;
    if (state.filter === 'overdue') return (item.stats && item.stats.overdue_steps > 0);
    if (state.filter === 'in_progress') return (item.stats && item.stats.in_progress_steps > 0);
    if (state.filter === 'unplanned') return !item.has_roadmap;
    return true;
  }

  function miniPipelineHtml(item) {
    var steps = item.steps || [];
    if (!steps.length) {
      return '<div class="rm-mini-empty">'
        + '<span class="rm-mini-empty-line">○ ┅┅┅ ○ ┅┅┅ ○</span>'
        + '<span class="muted">' + te('No milestones planned yet') + '</span>'
        + '</div>';
    }

    var href = '/site.html?id=' + encodeURIComponent(item.site_id) + '#roadmap';
    var nodesHtml = steps.map(function (st, idx) {
      var sm = STATUS_META[st.status] || STATUS_META.planned;
      var isLast = idx === steps.length - 1;
      var segCls = st.status === 'achieved'
        ? 'seg-achieved'
        : (st.status === 'in_progress' ? 'seg-active' : (st.status === 'partial' ? 'seg-partial' : 'seg-planned'));
      var inner = st.status === 'achieved'
        ? '✓'
        : (st.status === 'missed' ? '!' : (st.status === 'blocked' ? '⊘' : (st.status === 'skipped' ? '–' : String(st.step_order))));
      var dotCls = 'rm-mini-node ' + sm.cls + (st.is_overdue ? ' is-overdue' : '');

      return '<a href="' + href + '" class="' + dotCls + '"'
        + ' data-rm-site="' + esc(item.site_id) + '"'
        + ' data-rm-step-idx="' + idx + '"'
        + ' aria-label="' + esc('Step ' + st.step_order + ': ' + st.title) + '">'
        + '<span>' + esc(inner) + '</span>'
        + '</a>'
        + (isLast ? '' : '<span class="rm-mini-seg ' + segCls + '" aria-hidden="true"></span>');
    }).join('');

    return '<div class="rm-mini-scroll"><div class="rm-mini-track">' + nodesHtml + '</div></div>';
  }

  function siteRoadmapCardHtml(item) {
    var href = '/site.html?id=' + encodeURIComponent(item.site_id) + '#roadmap';
    var dom = (item.domains && item.domains[0]) || '';
    var stats = item.stats || {};
    var profile = item.profile || {};
    var cur = item.current_step || item.next_due_step || null;
    var lc = item.lifecycle_status || 'active';
    var lcTag = lc === 'sandbox'
      ? '<span class="tag sandbox-tag">🧪 ' + te('Sandbox') + '</span>'
      : (lc === 'parked' ? '<span class="tag parked-tag">💤 ' + te('Parked') + '</span>' : '');
    var cardCls = 'rm-ov-card'
      + (lc === 'sandbox' ? ' is-sandbox' : (lc === 'parked' ? ' is-parked' : ''))
      + ((stats.overdue_steps || 0) > 0 ? ' has-overdue' : '');

    var pctPill = stats.total_steps > 0
      ? '<span class="rm-ov-pct' + (stats.completion_pct >= 100 ? ' is-done' : '') + '">'
        + stats.achieved_steps + '/' + stats.total_steps + ' · ' + stats.completion_pct + '%</span>'
      : '<span class="rm-ov-pct is-empty">' + te('Unplanned') + '</span>';

    var focusHtml = '';
    if (cur) {
      var focusLabel = cur.status === 'in_progress'
        ? te('Current Step')
        : (cur.status === 'blocked' ? te('Blocked Step') : te('Next Milestone'));
      focusHtml = '<div class="rm-ov-focus">'
        + '  <div class="rm-ov-focus-top">'
        + '    <span class="rm-ov-focus-k">' + focusLabel + '</span>'
        + '    <span class="rm-ov-focus-step">#' + String(cur.step_order).padStart(2, '0') + ' ' + esc(cur.title) + '</span>'
        + '  </div>'
        + '  <div class="rm-ov-focus-meta">'
        + (cur.target_metric ? '<span class="rm-ov-metric" title="' + esc(cur.target_metric) + '">🎯 ' + esc(cur.target_metric) + '</span>' : '')
        + (cur.target_date ? '<span class="rm-date-mono">📅 ' + esc(cur.target_date) + '</span>' : '')
        + '    ' + duePillHtml(cur)
        + '  </div>'
        + '</div>';
    } else if (stats.total_steps > 0 && stats.achieved_steps >= stats.total_steps - (stats.skipped_steps || 0)) {
      focusHtml = '<div class="rm-ov-focus is-all-done">'
        + '  <span>🎉 ' + te('All planned milestones achieved! Ready for the next growth phase.') + '</span>'
        + '</div>';
    } else {
      focusHtml = '<div class="rm-ov-focus is-empty">'
        + '  <span class="muted">' + te('No iteration roadmap configured yet — set a North Star goal & sequential milestones.') + '</span>'
        + '</div>';
    }

    return '<article class="' + cardCls + '" data-ov-site="' + esc(item.site_id) + '">'
      + '  <div class="rm-ov-top">'
      + '    <div class="rm-ov-head-l">'
      + '      <div class="rm-ov-title-row">'
      + '        <a class="rm-ov-name" href="' + href + '">' + esc(item.name) + '</a>'
      + '        ' + lcTag
      + '      </div>'
      + '      <div class="rm-ov-dom">' + esc(dom) + '</div>'
      + '    </div>'
      + '    <div class="rm-ov-head-r">'
      + ((stats.overdue_steps || 0) > 0
          ? '<span class="rm-due-pill rm-due-bad">⚠ ' + stats.overdue_steps + ' ' + te('overdue') + '</span>'
          : '')
      + '      ' + pctPill
      + '      <span class="rm-ver-pill sm">v' + esc(profile.plan_version || 1) + '</span>'
      + '    </div>'
      + '  </div>'
      + (profile.north_star_goal
          ? '<div class="rm-ov-goal" title="' + esc(profile.north_star_goal) + '">⭐ ' + esc(profile.north_star_goal) + '</div>'
          : '')
      + '  <div class="rm-ov-pipe-wrap">' + miniPipelineHtml(item) + '</div>'
      + '  ' + focusHtml
      + '  <div class="rm-ov-foot">'
      + '    <span class="rm-ov-owner muted">🧭 ' + esc(profile.owner_agent || '云端管家') + '</span>'
      + '    <a class="btn sm rm-ov-cta" href="' + href + '">' + te('View Full Roadmap') + ' →</a>'
      + '  </div>'
      + '</article>';
  }

  function collapsedGroupHtml(opts) {
    if (!opts.allItems.length) return '';
    var expanded = opts.expanded;
    var overdueSum = opts.allItems.reduce(function (acc, x) { return acc + ((x.stats && x.stats.overdue_steps) || 0); }, 0);
    var plannedSites = opts.allItems.filter(function (x) { return x.has_roadmap; }).length;
    var countLabel = opts.visibleItems.length !== opts.allItems.length
      ? (opts.visibleItems.length + '/' + opts.allItems.length)
      : String(opts.allItems.length);

    return '<section class="lifecycle-section ' + opts.cls + '">'
      + '  <button type="button" class="lifecycle-bar" data-rm-lc-toggle="' + opts.key + '" aria-expanded="' + (expanded ? 'true' : 'false') + '">'
      + '    <div class="lifecycle-bar-left">'
      + '      <span class="lifecycle-bar-title">' + opts.icon + ' ' + te(opts.titleKey) + ' (' + esc(countLabel) + ')</span>'
      + '      <span class="lifecycle-bar-stats">'
      + '        <span>' + plannedSites + '/' + opts.allItems.length + ' ' + te('with roadmap') + '</span>'
      + (overdueSum > 0 ? '<span>·</span><span style="color:var(--bad-text);font-weight:600">⚠ ' + overdueSum + ' ' + te('overdue') + '</span>' : '')
      + '      </span>'
      + '    </div>'
      + '    <span class="lifecycle-bar-btn">' + (expanded ? (te('Collapse') + ' ▴') : (te('Expand') + ' ▾')) + '</span>'
      + '  </button>'
      + '  <div class="lifecycle-body"' + (expanded ? '' : ' hidden') + '>'
      + (opts.visibleItems.length
          ? '<div class="rm-ov-grid">' + opts.visibleItems.map(siteRoadmapCardHtml).join('') + '</div>'
          : '<p class="empty" style="margin:0">' + te('No matching sites.') + '</p>')
      + '  </div>'
      + '</section>';
  }

  function render() {
    var root = document.getElementById('roadmapsRoot');
    if (!root) return;

    if (state.loading && !state.loadedOnce) {
      root.innerHTML = '<div class="panel" style="margin-top:16px"><p class="loading">' + te('loading…') + '</p></div>';
      return;
    }

    if (state.error && !state.data) {
      root.innerHTML = '<div class="notice bad" style="margin-top:16px"><span>' + esc(state.error) + '</span>'
        + '<button type="button" class="btn sm" id="rmOvRetry" style="margin-left:auto">' + te('Retry') + '</button></div>';
      var rbtn = document.getElementById('rmOvRetry');
      if (rbtn) rbtn.addEventListener('click', function () { load(true); });
      return;
    }

    var d = state.data;
    if (!d) return;
    var allSites = d.sites || [];
    var s = d.summary || {};

    var filtered = allSites.filter(function (item) {
      return matchesSearch(item) && matchesQuickFilter(item);
    });
    var activeVisible = filtered.filter(function (x) { return x.lifecycle_status === 'active'; });
    var sandboxAll = allSites.filter(function (x) { return x.lifecycle_status === 'sandbox'; });
    var sandboxVisible = filtered.filter(function (x) { return x.lifecycle_status === 'sandbox'; });
    var parkedAll = allSites.filter(function (x) { return x.lifecycle_status === 'parked'; });
    var parkedVisible = filtered.filter(function (x) { return x.lifecycle_status === 'parked'; });

    var overdueCount = allSites.filter(function (x) { return x.stats && x.stats.overdue_steps > 0; }).length;
    var inProgSites = allSites.filter(function (x) { return x.stats && x.stats.in_progress_steps > 0; }).length;
    var unplannedSites = allSites.filter(function (x) { return !x.has_roadmap; }).length;

    // 1. Portfolio Summary KPI Strip
    var kpiHtml = '<div class="cards cards-5 rm-ov-kpis">'
      + '  <div class="card"><div class="v">' + (s.active_sites || 0) + '</div><div class="k">' + te('Active sites') + '</div><div class="h">' + (s.total_sites || 0) + ' ' + te('total across portfolio') + '</div></div>'
      + '  <div class="card"><div class="v">' + (s.active_sites_with_roadmap || 0) + '<span class="rm-kpi-den">/' + (s.active_sites || 0) + '</span></div><div class="k">' + te('Sites with Roadmap') + '</div><div class="h">' + (s.active_sites_without_roadmap || 0) + ' ' + te('active awaiting plan') + '</div></div>'
      + '  <div class="card"><div class="v" style="color:var(--info)">' + (s.in_progress_steps || 0) + '</div><div class="k">' + te('In-Progress Steps') + '</div><div class="h">' + (s.total_steps || 0) + ' ' + te('total planned steps') + '</div></div>'
      + '  <div class="card"><div class="v" style="color:var(--good-text)">' + (s.achieved_steps || 0) + '</div><div class="k">' + te('Achieved Milestones') + '</div><div class="h">' + te('Verified outcomes') + '</div></div>'
      + '  <div class="card' + ((s.overdue_steps || 0) > 0 ? ' rm-kpi-alert' : '') + '"><div class="v">' + (s.overdue_steps || 0) + '</div><div class="k">' + te('Overdue Alerts') + '</div><div class="h">' + ((s.overdue_sites || 0) > 0 ? (s.overdue_sites + ' ' + te('sites need review')) : te('All schedules on track')) + '</div></div>'
      + '</div>';

    // 2. Quick Filter Toolbar
    var filterItems = [
      { id: 'all',         label: te('All'),          cnt: allSites.length },
      { id: 'overdue',     label: '⚠ ' + te('Has Overdue'), cnt: overdueCount, warn: overdueCount > 0 },
      { id: 'in_progress', label: '◉ ' + te('In Progress'), cnt: inProgSites },
      { id: 'unplanned',   label: '📝 ' + te('Needs Plan'),  cnt: unplannedSites },
    ];
    var toolbarHtml = '<div class="rm-ov-toolbar">'
      + '  <div class="memo-seg rm-filter-seg" role="tablist">'
      + filterItems.map(function (fi) {
          return '<button type="button" role="tab" data-rm-ov-filter="' + fi.id + '" class="'
            + (state.filter === fi.id ? 'active' : '') + (fi.warn ? ' has-warn' : '') + '" aria-selected="' + (state.filter === fi.id ? 'true' : 'false') + '">'
            + fi.label + ' <span class="cnt">' + fi.cnt + '</span></button>';
        }).join('')
      + '  </div>'
      + '  <button type="button" class="btn sm" id="rmOvRefreshBtn">↻ ' + te('Refresh') + '</button>'
      + '</div>';

    // 3. Active Sites Grid
    var activeHtml = '';
    if (activeVisible.length) {
      activeHtml = '<div class="rm-ov-grid">' + activeVisible.map(siteRoadmapCardHtml).join('') + '</div>';
    } else if (!allSites.length) {
      activeHtml = '<div class="panel rm-empty" style="margin-top:14px"><b>' + te('No sites yet') + '</b></div>';
    } else {
      var collapsedMatches = sandboxVisible.length + parkedVisible.length;
      activeHtml = '<div class="panel rm-empty" style="margin-top:14px">'
        + '<b>' + te('No active sites match this filter') + '</b>'
        + (collapsedMatches > 0
            ? '<p class="muted">' + esc(t('{n} site(s) matched inside collapsed Sandbox / Parked groups below.').replace('{n}', String(collapsedMatches))) + '</p>'
            : '<p class="muted">' + te('Try switching back to All or clearing the search query.') + '</p>')
        + '<button type="button" class="btn sm" id="rmOvResetFilter">' + te('Show all') + '</button>'
        + '</div>';
    }

    // 4. Default-collapsed Sandbox & Parked groups
    var sandboxHtml = collapsedGroupHtml({
      key: 'sandbox',
      cls: 'is-sandbox',
      icon: '🧪',
      titleKey: 'Sandbox sites',
      allItems: sandboxAll,
      visibleItems: sandboxVisible,
      expanded: state.sandboxExpanded,
    });
    var parkedHtml = collapsedGroupHtml({
      key: 'parked',
      cls: 'is-parked',
      icon: '💤',
      titleKey: 'Parked sites',
      allItems: parkedAll,
      visibleItems: parkedVisible,
      expanded: state.parkedExpanded,
    });

    root.innerHTML = '<div class="rm-ov-wrap">'
      + kpiHtml
      + toolbarHtml
      + activeHtml
      + sandboxHtml
      + parkedHtml
      + '<div class="rm-mini-tip" id="rmOverviewTip" hidden></div>'
      + '</div>';

    bindOverviewEvents(root);
  }

  function bindOverviewEvents(root) {
    root.querySelectorAll('[data-rm-ov-filter]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.filter = btn.dataset.rmOvFilter;
        render();
      });
    });

    var resetBtn = root.querySelector('#rmOvResetFilter');
    if (resetBtn) {
      resetBtn.addEventListener('click', function () {
        state.filter = 'all';
        render();
      });
    }

    var refBtn = root.querySelector('#rmOvRefreshBtn');
    if (refBtn) refBtn.addEventListener('click', function () { load(true); });

    root.querySelectorAll('[data-rm-lc-toggle]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (btn.dataset.rmLcToggle === 'sandbox') state.sandboxExpanded = !state.sandboxExpanded;
        else if (btn.dataset.rmLcToggle === 'parked') state.parkedExpanded = !state.parkedExpanded;
        render();
      });
    });

    // Smart viewport-clamped tooltip for horizontal pipeline nodes
    var tip = root.querySelector('#rmOverviewTip');
    var siteMap = new Map();
    ((state.data && state.data.sites) || []).forEach(function (it) { siteMap.set(it.site_id, it); });

    function showNodeTip(nodeEl) {
      if (!tip) return;
      var item = siteMap.get(nodeEl.dataset.rmSite);
      var idx = Number(nodeEl.dataset.rmStepIdx);
      if (!item || !item.steps || !item.steps[idx]) return;
      var st = item.steps[idx];
      var sm = STATUS_META[st.status] || STATUS_META.planned;
      tip.innerHTML = '<div class="rm-tip-head">'
        + '<span class="rm-step-num">STEP ' + String(st.step_order).padStart(2, '0') + '</span>'
        + '<span class="rm-status-badge ' + sm.cls + '">' + sm.icon + ' ' + esc(statusLabel(st.status)) + '</span>'
        + '</div>'
        + '<div class="rm-tip-title">' + esc(st.title) + '</div>'
        + (st.target_metric ? '<div class="rm-tip-line">🎯 ' + esc(st.target_metric) + '</div>' : '')
        + (st.target_date ? '<div class="rm-tip-line">📅 ' + esc(st.target_date) + ' ' + duePillHtml(st) + '</div>' : '')
        + (st.actual_result ? '<div class="rm-tip-line">✅ ' + esc(st.actual_result) + '</div>' : '');

      tip.hidden = false;
      var wrapRect = root.querySelector('.rm-ov-wrap').getBoundingClientRect();
      var nodeRect = nodeEl.getBoundingClientRect();
      var tipW = tip.offsetWidth || 260;
      var tipH = tip.offsetHeight || 86;

      var left = (nodeRect.left - wrapRect.left) + (nodeRect.width / 2) - (tipW / 2);
      var maxLeft = Math.max(8, wrapRect.width - tipW - 8);
      left = Math.max(8, Math.min(left, maxLeft));

      var top = (nodeRect.top - wrapRect.top) - tipH - 10;
      if (nodeRect.top - tipH - 14 < 60) {
        top = (nodeRect.bottom - wrapRect.top) + 10;
      }
      tip.style.left = Math.round(left) + 'px';
      tip.style.top = Math.round(top) + 'px';
    }

    function hideNodeTip() {
      if (tip) tip.hidden = true;
    }

    root.querySelectorAll('.rm-mini-node').forEach(function (nodeEl) {
      nodeEl.addEventListener('mouseenter', function () { showNodeTip(nodeEl); });
      nodeEl.addEventListener('focus', function () { showNodeTip(nodeEl); });
      nodeEl.addEventListener('mouseleave', hideNodeTip);
      nodeEl.addEventListener('blur', hideNodeTip);
    });
  }

  async function load(force) {
    if (state.loadedOnce && !force) {
      render();
      return;
    }
    state.loading = true;
    state.error = '';
    render();
    try {
      var r = await fetch('/api/roadmaps/overview');
      if (r.status === 401) {
        location.href = '/login.html';
        return;
      }
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
      state.data = d;
      state.loadedOnce = true;
      state.error = '';
    } catch (e) {
      state.error = (e && e.message) || t('Failed to load roadmaps overview');
    } finally {
      state.loading = false;
      render();
    }
  }

  function setSearchQuery(q) {
    state.searchQuery = String(q || '');
    if (state.loadedOnce) render();
  }

  function rerender() {
    if (state.loadedOnce) render();
  }

  window.PVSitesRoadmaps = {
    load: load,
    setSearchQuery: setSearchQuery,
    rerender: rerender,
  };
})();
