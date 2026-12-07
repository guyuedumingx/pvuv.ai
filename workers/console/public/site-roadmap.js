/**
 * pvuv.ai Single-Site Roadmap & Unified Iteration Plan Module (`site-roadmap.js`).
 * Plain vanilla JS, zero dependencies, full Light/Dark & EN/ZH i18n support.
 *
 * Features:
 *   1. Top North Star Strategic Hero Card (positioning guardrail, north star goal,
 *      owner agent, Plan vN, SVG completion ring, quick actions)
 *   2. Connected Linear Milestone Pipeline (vertical state-coded nodes & solid/dashed
 *      connectors, rich Markdown deliverables, dedicated Target & Verification bar)
 *   3. Interactive Reordering (up/down buttons + drag-and-drop with atomic API persist)
 *   4. One-Click Check-in Modal (status picker, actual result, achieved date, linked
 *      release memo dropdown fetched from Site Memos, audit reason)
 *   5. One-Click "Copy Agent Prompt" (structured Single-Source-of-Truth handoff)
 *   6. Expandable Plan Revisions Audit Timeline (who changed what, when, and why)
 */
(function () {
  var C = null;
  var AUTHOR_STORAGE_KEY = 'pvuv.memoAuthorName';

  var CATEGORIES = [
    { id: 'product',      icon: '🧩', label: 'Product',      zh: '产品', cls: 'rm-cat-product' },
    { id: 'seo',          icon: '🔍', label: 'SEO',          zh: 'SEO',  cls: 'rm-cat-seo' },
    { id: 'content',      icon: '✍️', label: 'Content',      zh: '内容', cls: 'rm-cat-content' },
    { id: 'monetization', icon: '💰', label: 'Monetization', zh: '变现', cls: 'rm-cat-monetization' },
    { id: 'growth',       icon: '📈', label: 'Growth',       zh: '增长', cls: 'rm-cat-growth' },
    { id: 'ops',          icon: '⚙️', label: 'Ops',          zh: '运维', cls: 'rm-cat-ops' },
    { id: 'tech',         icon: '🛠️', label: 'Tech',         zh: '技术', cls: 'rm-cat-tech' },
  ];
  var CAT_MAP = {};
  CATEGORIES.forEach(function (c) { CAT_MAP[c.id] = c; });

  var STATUSES = [
    { id: 'planned',     icon: '○',  label: 'Planned',     zh: '待执行',   cls: 'st-planned' },
    { id: 'in_progress', icon: '◉',  label: 'In Progress', zh: '进行中',   cls: 'st-in_progress' },
    { id: 'achieved',    icon: '✓',  label: 'Achieved',    zh: '已达成',   cls: 'st-achieved' },
    { id: 'partial',     icon: '◐',  label: 'Partial',     zh: '部分达成', cls: 'st-partial' },
    { id: 'missed',      icon: '!',  label: 'Missed',      zh: '未达成',   cls: 'st-missed' },
    { id: 'blocked',     icon: '⊘',  label: 'Blocked',     zh: '受阻',     cls: 'st-blocked' },
    { id: 'skipped',     icon: '–',  label: 'Skipped',     zh: '已跳过',   cls: 'st-skipped' },
  ];
  var STATUS_MAP = {};
  STATUSES.forEach(function (s) { STATUS_MAP[s.id] = s; });

  var PHASE_SUGGESTIONS_ZH = ['冷启动', '流量验证', '转化优化', '长尾扩张', '矩阵复利'];
  var PHASE_SUGGESTIONS_EN = ['Cold Start', 'Traffic Validation', 'Conversion Optimization', 'Long-Tail Expansion', 'Compounding Growth'];

  var REVISION_ACTION_META = {
    profile_updated:     { icon: '🧭', label: 'Strategy Updated', zh: '主线战略更新', cls: 'rev-profile' },
    step_created:        { icon: '➕', label: 'Step Added',       zh: '新增计划节点', cls: 'rev-create' },
    step_updated:        { icon: '✏️', label: 'Step Edited',      zh: '节点内容调整', cls: 'rev-edit' },
    step_status_changed: { icon: '✅', label: 'Status Checked',   zh: '状态与验收更新', cls: 'rev-status' },
    steps_reordered:     { icon: '↕️', label: 'Steps Reordered',  zh: '节点顺序调整', cls: 'rev-reorder' },
    step_deleted:        { icon: '🗑️', label: 'Step Deleted',     zh: '删除计划节点', cls: 'rev-delete' },
  };

  var state = {
    loading: false,
    loadedOnce: false,
    error: '',
    data: null, // { site, profile, stats, steps, current_step, next_due_step, revisions }
    filter: 'all', // all | in_progress | planned | achieved | attention
    revisionsOpen: false,
    expandedDescIds: {},
    dragStepId: null,
    reordering: false,
  };

  function isZh() {
    return (window.PVI18N && window.PVI18N.lang === 'zh')
      || (typeof document !== 'undefined' && document.documentElement.getAttribute('lang') === 'zh');
  }
  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function esc(s) { return C ? C.esc(s) : escHtml(s); }
  function t(s) { return C ? C.t(s) : s; }
  function te(s) { return C ? C.te(s) : escHtml(s); }

  function catLabel(id) {
    var c = CAT_MAP[id] || CAT_MAP.product;
    return isZh() ? c.zh : c.label;
  }
  function statusLabel(id) {
    var s = STATUS_MAP[id] || STATUS_MAP.planned;
    return isZh() ? s.zh : s.label;
  }
  function revActionMeta(action) {
    var m = REVISION_ACTION_META[action] || REVISION_ACTION_META.step_updated;
    return { icon: m.icon, label: isZh() ? m.zh : m.label, cls: m.cls };
  }

  function defaultActorName() {
    try {
      var saved = localStorage.getItem(AUTHOR_STORAGE_KEY);
      if (saved && saved.trim()) return saved.trim();
    } catch (e) { /* ignore */ }
    return isZh() ? '主人' : 'Owner';
  }
  function saveActorName(name) {
    try {
      if (name && name.trim()) localStorage.setItem(AUTHOR_STORAGE_KEY, name.trim().slice(0, 80));
    } catch (e) { /* ignore */ }
  }

  function fmtDate(ms) {
    if (!ms || !Number.isFinite(Number(ms))) return '';
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return '';
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function fmtDateTime(ms) {
    if (!ms || !Number.isFinite(Number(ms))) return '–';
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return '–';
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
      + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function toast(msg) {
    if (typeof window.showSiteToast === 'function') {
      window.showSiteToast(msg);
      return;
    }
    var el = document.getElementById('pvToast');
    if (!el) return;
    el.innerHTML = '<span class="pv-toast-msg">' + esc(msg) + '</span>';
    el.hidden = false;
    requestAnimationFrame(function () { el.classList.add('show'); });
    setTimeout(function () {
      el.classList.remove('show');
      setTimeout(function () { el.hidden = true; }, 180);
    }, 3200);
  }

  function renderMarkdownSafe(text) {
    if (!text || !String(text).trim()) return '';
    if (window.PVMemos && typeof window.PVMemos.renderMarkdown === 'function') {
      return window.PVMemos.renderMarkdown(text);
    }
    return '<p class="memo-md-p">' + escHtml(text).replace(/\n/g, '<br>') + '</p>';
  }

  async function apiRoadmap(method, suffix, body) {
    var url = '/api/sites/' + encodeURIComponent(C.site) + '/roadmap' + (suffix || '');
    var opts = { method: method, headers: {} };
    if (body !== undefined) {
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    var resp = await C.guard(await fetch(url, opts));
    var data = await resp.json().catch(function () { return {}; });
    if (!resp.ok) {
      throw new Error(data.error || ('HTTP ' + resp.status));
    }
    return data;
  }

  function updateNavBadges(stats) {
    var text = '';
    var hasOverdue = false;
    if (stats && stats.total_steps > 0) {
      text = stats.achieved_steps + '/' + stats.total_steps;
      hasOverdue = stats.overdue_steps > 0;
    }
    var hdrBadge = document.getElementById('roadmapNavBadge');
    if (hdrBadge) {
      hdrBadge.textContent = text;
      hdrBadge.hidden = !text;
      hdrBadge.classList.toggle('is-overdue', hasOverdue);
    }
    document.querySelectorAll('#secnav a[data-target="roadmap"] .rm-nav-cnt').forEach(function (el) {
      el.textContent = text;
      el.hidden = !text;
      el.classList.toggle('is-overdue', hasOverdue);
    });
  }

  async function refreshBadge() {
    if (!C) return;
    if (state.data && state.data.stats) {
      updateNavBadges(state.data.stats);
      return;
    }
    try {
      var d = await apiRoadmap('GET', '?include_revisions=0');
      if (d && d.stats) updateNavBadges(d.stats);
    } catch (e) { /* non-fatal */ }
  }

  async function fetchRoadmap(silent) {
    if (!C) return;
    if (!silent) {
      state.loading = true;
      state.error = '';
      render();
    }
    try {
      var d = await apiRoadmap('GET', '');
      state.data = d;
      state.loadedOnce = true;
      state.error = '';
      updateNavBadges(d.stats);
    } catch (e) {
      state.error = (e && e.message) || t('Failed to load roadmap');
    } finally {
      state.loading = false;
      render();
    }
  }

  // ── Smart Date Badge Builder ────────────────────────────────────────────
  function buildDueBadgeHtml(step) {
    if (step.status === 'achieved' || step.status === 'partial') {
      var doneDay = step.achieved_at ? fmtDate(step.achieved_at) : '';
      var doneText = doneDay
        ? (isZh() ? ('已于 ' + doneDay + ' 达成') : ('Achieved ' + doneDay))
        : (step.status === 'achieved' ? (isZh() ? '已达成' : 'Achieved') : (isZh() ? '部分达成' : 'Partially achieved'));
      var cls = step.status === 'achieved' ? 'rm-due-good' : 'rm-due-warn';
      return '<span class="rm-due-pill ' + cls + '">' + esc(doneText) + '</span>';
    }
    if (step.status === 'skipped') {
      return '<span class="rm-due-pill rm-due-muted">' + esc(isZh() ? '已跳过' : 'Skipped') + '</span>';
    }
    if (!step.target_date) {
      return '<span class="rm-due-pill rm-due-muted">' + esc(isZh() ? '未设日期' : 'No date') + '</span>';
    }
    if (step.is_overdue) {
      var odText = isZh()
        ? ('已超期 ' + step.overdue_days + ' 天')
        : ('Overdue ' + step.overdue_days + 'd');
      return '<span class="rm-due-pill rm-due-bad">⚠ ' + esc(odText) + '</span>';
    }
    if (step.is_due_today) {
      return '<span class="rm-due-pill rm-due-warn">⏰ ' + esc(isZh() ? '今日到期' : 'Due today') + '</span>';
    }
    if (step.days_remaining != null && step.days_remaining > 0) {
      var remCls = step.days_remaining <= 3 ? 'rm-due-warn' : 'rm-due-info';
      var remText = isZh()
        ? ('剩余 ' + step.days_remaining + ' 天')
        : (step.days_remaining + 'd left');
      return '<span class="rm-due-pill ' + remCls + '">' + esc(remText) + '</span>';
    }
    return '';
  }

  function stepNodeIconHtml(step) {
    if (step.status === 'achieved') {
      return '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M3.2 8.4l3.1 3.2L12.8 4.8" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    if (step.status === 'in_progress') {
      return '<span class="rm-node-num">' + String(step.step_order).padStart(2, '0') + '</span>';
    }
    if (step.status === 'partial') {
      return '<span aria-hidden="true">◐</span>';
    }
    if (step.status === 'missed') {
      return '<span aria-hidden="true">!</span>';
    }
    if (step.status === 'blocked') {
      return '<span aria-hidden="true">⊘</span>';
    }
    if (step.status === 'skipped') {
      return '<span aria-hidden="true">–</span>';
    }
    return '<span class="rm-node-num">' + String(step.step_order).padStart(2, '0') + '</span>';
  }

  function buildProgressRingSvg(pct, hasOverdue) {
    var p = Math.max(0, Math.min(100, Number(pct) || 0));
    var r = 28;
    var circ = 2 * Math.PI * r;
    var offset = circ * (1 - p / 100);
    var stroke = p >= 100 ? 'var(--good)' : (hasOverdue ? 'var(--warn)' : 'var(--accent-2)');
    return '<svg class="rm-ring" viewBox="0 0 72 72" width="72" height="72" aria-label="' + p + '%">'
      + '<circle class="rm-ring-track" cx="36" cy="36" r="' + r + '" fill="none" stroke-width="6"/>'
      + '<circle class="rm-ring-fill" cx="36" cy="36" r="' + r + '" fill="none" stroke="' + stroke + '" stroke-width="6" stroke-linecap="round"'
      + ' stroke-dasharray="' + circ.toFixed(2) + '" stroke-dashoffset="' + offset.toFixed(2) + '" transform="rotate(-90 36 36)"/>'
      + '<text x="36" y="40" text-anchor="middle" class="rm-ring-txt">' + p + '%</text>'
      + '</svg>';
  }

  function matchesFilter(step) {
    var f = state.filter;
    if (f === 'all') return true;
    if (f === 'in_progress') return step.status === 'in_progress';
    if (f === 'planned') return step.status === 'planned';
    if (f === 'achieved') return step.status === 'achieved';
    if (f === 'attention') {
      return step.is_overdue || step.status === 'missed' || step.status === 'blocked' || step.status === 'partial';
    }
    return true;
  }

  function buildAgentPrompt(step) {
    var d = state.data;
    if (!d) return '';
    var site = d.site || {};
    var profile = d.profile || {};
    var steps = d.steps || [];
    var domain = (site.domains && site.domains[0]) || C.getPrimaryDomain();
    var lines = [];
    if (isZh()) {
      lines.push('# 网站统一路线图执行任务（Single Source of Truth）');
      lines.push('');
      lines.push('## 站点信息与战略护栏');
      lines.push('- **站点名称**: ' + (site.name || C.site));
      lines.push('- **PVUV site_id**: `' + C.site + '`');
      lines.push('- **主域名**: ' + domain);
      lines.push('- **Plan 版本**: v' + (profile.plan_version || 1) + ' · **统筹 Agent**: ' + (profile.owner_agent || '云端管家'));
      if (profile.core_positioning) lines.push('- **核心定位（严禁跑偏）**: ' + profile.core_positioning);
      if (profile.north_star_goal) lines.push('- **北极星目标**: ' + profile.north_star_goal);
      lines.push('');
      lines.push('## 当前指派步骤：Step ' + String(step.step_order).padStart(2, '0') + ' — ' + step.title);
      lines.push('- **step_id**: `' + step.id + '`');
      if (step.phase) lines.push('- **阶段**: ' + step.phase);
      lines.push('- **分类**: ' + catLabel(step.category) + ' (`' + step.category + '`)');
      lines.push('- **当前状态**: ' + statusLabel(step.status) + ' (`' + step.status + '`)');
      if (step.target_metric) lines.push('- **🎯 核心量化目标**: ' + step.target_metric);
      if (step.target_date) lines.push('- **📅 目标时间节点**: ' + step.target_date);
      if (step.source) lines.push('- **计划来源**: ' + step.source);
      if (step.assigned_agent) lines.push('- **指定执行 Agent**: ' + step.assigned_agent);
      if (step.description) {
        lines.push('');
        lines.push('### 详细交付内容与验收标准');
        lines.push(step.description);
      }
      lines.push('');
      lines.push('## 完整主线上下文（按顺序，勿越界临时加戏）');
      steps.forEach(function (st) {
        var mark = st.id === step.id ? ' 👈 [本次执行]' : '';
        lines.push(st.step_order + '. [' + st.status + '] ' + st.title + (st.target_date ? ' (截止 ' + st.target_date + ')' : '') + mark);
      });
      lines.push('');
      lines.push('## 执行与回写纪律（必须完成）');
      lines.push('1. 动站前先通过 `pvuv-analytics` MCP 调用 `list_site_memos(site_id="' + C.site + '", entry_type="all")` 查看历史改动与单站知识。');
      lines.push('2. 开始执行时调用 `update_roadmap_step(site_id="' + C.site + '", step_id="' + step.id + '", status="in_progress", reason="开始执行该步骤")`；严禁偏离主线临时加需求，如确需调整计划请先写明 `reason` 调整路线图。');
      lines.push('3. 上线验收后，先调用 `create_site_memo(site_id="' + C.site + '", entry_type="log", category="release", ...)` 记录发版备忘录，拿到 `memo_id`。');
      lines.push('4. 再调用 `update_roadmap_step(site_id="' + C.site + '", step_id="' + step.id + '", status="achieved", actual_result="填写实测验收结果", linked_memo_id="<memo_id>", reason="完成上线验收")` 完成闭环打卡。');
    } else {
      lines.push('# Site Roadmap Execution Directive (Single Source of Truth)');
      lines.push('');
      lines.push('## Site & Strategic Guardrails');
      lines.push('- **Site**: ' + (site.name || C.site) + ' (`' + C.site + '`, ' + domain + ')');
      lines.push('- **Plan Version**: v' + (profile.plan_version || 1) + ' · **Owner Agent**: ' + (profile.owner_agent || '云端管家'));
      if (profile.core_positioning) lines.push('- **Core Positioning (Do Not Drift)**: ' + profile.core_positioning);
      if (profile.north_star_goal) lines.push('- **North Star Goal**: ' + profile.north_star_goal);
      lines.push('');
      lines.push('## Assigned Milestone: Step ' + String(step.step_order).padStart(2, '0') + ' — ' + step.title);
      lines.push('- **step_id**: `' + step.id + '`');
      if (step.phase) lines.push('- **Phase**: ' + step.phase);
      lines.push('- **Category**: ' + step.category + ' · **Status**: ' + step.status);
      if (step.target_metric) lines.push('- **Target Metric**: ' + step.target_metric);
      if (step.target_date) lines.push('- **Target Date**: ' + step.target_date);
      if (step.description) {
        lines.push('');
        lines.push('### Deliverables & Acceptance Criteria');
        lines.push(step.description);
      }
      lines.push('');
      lines.push('## Full Roadmap Context');
      steps.forEach(function (st) {
        var mark = st.id === step.id ? ' <-- CURRENT TASK' : '';
        lines.push(st.step_order + '. [' + st.status + '] ' + st.title + (st.target_date ? ' (due ' + st.target_date + ')' : '') + mark);
      });
      lines.push('');
      lines.push('## Required MCP Closure');
      lines.push('1. Review `list_site_memos(site_id="' + C.site + '", entry_type="all")` before editing.');
      lines.push('2. Mark in progress via `update_roadmap_step(site_id="' + C.site + '", step_id="' + step.id + '", status="in_progress", reason="Started execution")`.');
      lines.push('3. After deploy & verification, log a release memo via `create_site_memo` and close this step via `update_roadmap_step(..., status="achieved", actual_result="...", linked_memo_id="<memo_id>")`.');
    }
    return lines.join('\n');
  }

  // ── Main Render ─────────────────────────────────────────────────────────
  function render() {
    var root = document.getElementById('roadmapRoot');
    if (!root) return;

    if (state.loading && !state.loadedOnce) {
      root.innerHTML = '<div class="panel"><p class="loading">' + te('loading…') + '</p></div>';
      return;
    }

    if (state.error && !state.data) {
      root.innerHTML = '<div class="notice bad"><span>' + esc(state.error) + '</span>'
        + '<button type="button" class="btn sm" id="rmRetryBtn" style="margin-left:auto">' + te('Retry') + '</button></div>';
      var rb = document.getElementById('rmRetryBtn');
      if (rb) rb.addEventListener('click', function () { fetchRoadmap(false); });
      return;
    }

    var d = state.data;
    if (!d) return;
    var site = d.site || {};
    var profile = d.profile || {};
    var stats = d.stats || {};
    var steps = d.steps || [];
    var revisions = d.revisions || [];

    var lc = site.lifecycle_status || 'active';
    var lcBadge = lc === 'sandbox'
      ? '<span class="tag sandbox-tag">🧪 ' + te('Sandbox') + '</span>'
      : (lc === 'parked'
        ? '<span class="tag parked-tag">💤 ' + te('Parked') + '</span>'
        : '<span class="tag good">● ' + te('Active') + '</span>');

    var attentionCount = steps.filter(function (s) {
      return s.is_overdue || s.status === 'missed' || s.status === 'blocked' || s.status === 'partial';
    }).length;
    var visibleSteps = steps.filter(matchesFilter);

    // 1. North Star Strategic Hero Card
    var heroHtml = '<section class="rm-hero">'
      + '<div class="rm-hero-main">'
      + '  <div class="rm-hero-head">'
      + '    <div class="rm-hero-title-row">'
      + '      <h2 class="rm-hero-name">🗺️ ' + esc(site.name || C.site) + '</h2>'
      + '      ' + lcBadge
      + '      <span class="rm-ver-pill">Plan v' + esc(profile.plan_version || 1) + '</span>'
      + '      <span class="rm-owner-pill" title="' + te('Owner Agent') + '">🧭 ' + te('Owner Agent') + ': <b>' + esc(profile.owner_agent || '云端管家') + '</b></span>'
      + '    </div>'
      + '    <p class="rm-hero-sub">' + te('Single Source of Truth for this site — keep every iteration on one clear line and audit every plan change.') + '</p>'
      + '  </div>'
      + '  <div class="rm-strategy-grid">'
      + '    <div class="rm-strategy-box is-northstar">'
      + '      <div class="rm-strategy-k">⭐ ' + te('North Star Goal') + '</div>'
      + '      <div class="rm-strategy-v">'
      + (profile.north_star_goal
          ? esc(profile.north_star_goal)
          : '<span class="muted">' + te('Not set yet — click "Edit Strategy" to anchor this site’s primary goal.') + '</span>')
      + '      </div>'
      + '    </div>'
      + '    <div class="rm-strategy-box">'
      + '      <div class="rm-strategy-k">🧭 ' + te('Core Positioning & Guardrail') + '</div>'
      + '      <div class="rm-strategy-v">'
      + (profile.core_positioning
          ? esc(profile.core_positioning)
          : '<span class="muted">' + te('Define site positioning & playbook so ad-hoc ideas don’t derail the roadmap.') + '</span>')
      + '      </div>'
      + '    </div>'
      + '  </div>'
      + '</div>'
      + '<aside class="rm-hero-side">'
      + '  <div class="rm-progress-card">'
      + '    ' + buildProgressRingSvg(stats.completion_pct || 0, (stats.overdue_steps || 0) > 0)
      + '    <div class="rm-progress-meta">'
      + '      <div class="rm-progress-main">' + te('Achieved') + ' <b>' + (stats.achieved_steps || 0) + '</b> / ' + (stats.total_steps || 0) + ' ' + te('steps') + '</div>'
      + '      <div class="rm-progress-pills">'
      + '        <span class="rm-stat-chip info">' + te('In Progress') + ' <b>' + (stats.in_progress_steps || 0) + '</b></span>'
      + ((stats.overdue_steps || 0) > 0
          ? '<span class="rm-stat-chip bad">⚠ ' + te('Overdue') + ' <b>' + stats.overdue_steps + '</b></span>'
          : '<span class="rm-stat-chip">' + te('Planned') + ' <b>' + (stats.planned_steps || 0) + '</b></span>')
      + '      </div>'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-hero-acts">'
      + '    <button type="button" class="btn primary" id="rmAddStepBtn">＋ ' + te('Add Plan Step') + '</button>'
      + '    <div class="rm-hero-acts-row">'
      + '      <button type="button" class="btn sm" id="rmEditProfileBtn">✏️ ' + te('Edit Strategy') + '</button>'
      + '      <button type="button" class="btn sm' + (state.revisionsOpen ? ' active-rev' : '') + '" id="rmToggleRevBtn">🕒 ' + te('Revisions') + ' (' + revisions.length + ')</button>'
      + '    </div>'
      + '  </div>'
      + '</aside>'
      + '</section>';

    // 2. Filter Bar
    var filterTabs = [
      { id: 'all',         label: te('All'),                 cnt: steps.length },
      { id: 'in_progress', label: te('In Progress'),         cnt: stats.in_progress_steps || 0 },
      { id: 'planned',     label: te('Planned'),             cnt: stats.planned_steps || 0 },
      { id: 'achieved',    label: te('Achieved'),            cnt: stats.achieved_steps || 0 },
      { id: 'attention',   label: te('Overdue / Attention'), cnt: attentionCount, warn: attentionCount > 0 },
    ];
    var filterBarHtml = '<div class="rm-filter-bar">'
      + '  <div class="memo-seg rm-filter-seg" role="tablist">'
      + filterTabs.map(function (ft) {
          return '<button type="button" role="tab" data-rm-filter="' + ft.id + '" class="'
            + (state.filter === ft.id ? 'active' : '') + (ft.warn ? ' has-warn' : '') + '" aria-selected="' + (state.filter === ft.id ? 'true' : 'false') + '">'
            + ft.label + ' <span class="cnt">' + ft.cnt + '</span></button>';
        }).join('')
      + '  </div>'
      + '  <div class="rm-filter-hint muted">'
      + (state.filter === 'all' && steps.length > 1
          ? te('Drag handle or use ↑↓ to reorder milestones · all edits are logged.')
          : te('Every change automatically increments Plan version & logs an audit revision.'))
      + '  </div>'
      + '</div>';

    // 3. Connected Linear Milestone Pipeline
    var pipelineHtml = '';
    if (!steps.length) {
      pipelineHtml = '<div class="panel rm-empty">'
        + '<div class="rm-empty-ico">🗺️</div>'
        + '<b>' + te('No roadmap milestones yet') + '</b>'
        + '<p class="muted">' + te('Break this site’s iteration plan into clear sequential milestones with quantitative target metrics and dates — one clean line from cold start to compounding growth.') + '</p>'
        + '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">'
        + '  <button type="button" class="btn primary" id="rmEmptyAddBtn">＋ ' + te('Add First Step') + '</button>'
        + '  <button type="button" class="btn" id="rmEmptyStrategyBtn">🧭 ' + te('Set North Star & Positioning') + '</button>'
        + '</div>'
        + '</div>';
    } else if (!visibleSteps.length) {
      pipelineHtml = '<div class="panel rm-empty">'
        + '<b>' + te('No milestones match this filter') + '</b>'
        + '<p class="muted">' + te('Switch back to All to inspect the complete linear roadmap.') + '</p>'
        + '<button type="button" class="btn sm" id="rmClearFilterBtn">' + te('Show all steps') + '</button>'
        + '</div>';
    } else {
      var canReorder = state.filter === 'all' && steps.length > 1;
      pipelineHtml = '<div class="rm-pipeline" id="rmPipeline">'
        + visibleSteps.map(function (step, idx) {
            var isFirst = idx === 0;
            var isLast = idx === visibleSteps.length - 1;
            var prevStep = idx > 0 ? visibleSteps[idx - 1] : null;
            var topLineCls = prevStep
              ? (prevStep.status === 'achieved' ? 'line-achieved' : (prevStep.status === 'in_progress' ? 'line-active' : (prevStep.status === 'partial' ? 'line-partial' : 'line-planned')))
              : 'line-hidden';
            var downLineCls = isLast
              ? 'line-hidden'
              : (step.status === 'achieved' ? 'line-achieved' : (step.status === 'in_progress' ? 'line-active' : (step.status === 'partial' ? 'line-partial' : 'line-planned')));
            var cat = CAT_MAP[step.category] || CAT_MAP.product;
            var st = STATUS_MAP[step.status] || STATUS_MAP.planned;
            var isLongDesc = step.description && (step.description.length > 360 || step.description.split('\n').length > 7);
            var isExpanded = !!state.expandedDescIds[step.id];

            var descHtml = '';
            if (step.description && step.description.trim()) {
              descHtml = '<div class="rm-desc memo-body memo-md' + (isLongDesc && !isExpanded ? ' is-clamped' : '') + '">'
                + renderMarkdownSafe(step.description)
                + '</div>'
                + (isLongDesc
                    ? '<button type="button" class="btn sm link rm-desc-toggle" data-rm-expand="' + esc(step.id) + '">'
                      + (isExpanded ? te('Collapse') + ' ▴' : te('Expand full deliverables') + ' ▾') + '</button>'
                    : '');
            }

            var memoLinkHtml = step.linked_memo_id
              ? '<button type="button" class="rm-memo-link" data-rm-open-memo="' + esc(step.linked_memo_id) + '" title="' + te('Jump to linked release memo') + '">📝 '
                + esc(step.linked_memo_title || step.linked_memo_id) + ' →</button>'
              : '';

            var cardCls = 'rm-card ' + st.cls + (step.is_overdue ? ' is-overdue' : '');
            var orderIndex = steps.findIndex(function (x) { return x.id === step.id; });

            return '<article class="rm-item" data-step-id="' + esc(step.id) + '" draggable="' + (canReorder ? 'true' : 'false') + '">'
              + '  <div class="rm-rail" aria-hidden="true">'
              + '    <div class="rm-line rm-line-up ' + topLineCls + '"></div>'
              + '    <div class="rm-node ' + st.cls + (step.is_overdue ? ' is-overdue' : '') + '">' + stepNodeIconHtml(step) + '</div>'
              + '    <div class="rm-line rm-line-down ' + downLineCls + '"></div>'
              + '  </div>'
              + '  <div class="' + cardCls + '">'
              + '    <div class="rm-card-top">'
              + '      <div class="rm-badges">'
              + '        <span class="rm-step-num">STEP ' + String(step.step_order).padStart(2, '0') + '</span>'
              + (step.phase ? '<span class="rm-phase-pill">' + esc(step.phase) + '</span>' : '')
              + '        <span class="rm-cat-badge ' + cat.cls + '">' + cat.icon + ' ' + esc(catLabel(step.category)) + '</span>'
              + '        <span class="rm-status-badge ' + st.cls + '">' + st.icon + ' ' + esc(statusLabel(step.status)) + '</span>'
              + (step.source ? '<span class="rm-source-tag" title="' + te('Plan source') + '">📌 ' + esc(step.source) + '</span>' : '')
              + (step.assigned_agent ? '<span class="rm-agent-tag" title="' + te('Assigned Agent') + '">🤖 ' + esc(step.assigned_agent) + '</span>' : '')
              + '      </div>'
              + '    </div>'
              + '    <h3 class="rm-card-title">' + esc(step.title) + '</h3>'
              + '    ' + descHtml
              + '    <div class="rm-tv-bar ' + st.cls + (step.is_overdue ? ' is-overdue' : '') + '">'
              + '      <div class="rm-tv-cell">'
              + '        <div class="rm-tv-k">🎯 ' + te('Target Metric') + '</div>'
              + '        <div class="rm-tv-v">' + (step.target_metric ? esc(step.target_metric) : '<span class="muted">' + te('Not specified') + '</span>') + '</div>'
              + '      </div>'
              + '      <div class="rm-tv-cell">'
              + '        <div class="rm-tv-k">📅 ' + te('Target Date') + '</div>'
              + '        <div class="rm-tv-v rm-tv-date-row">'
              + (step.target_date ? '<span class="rm-date-mono">' + esc(step.target_date) + '</span>' : '')
              + '          ' + buildDueBadgeHtml(step)
              + '        </div>'
              + '      </div>'
              + '      <div class="rm-tv-cell">'
              + '        <div class="rm-tv-k">✅ ' + te('Actual Verification') + '</div>'
              + '        <div class="rm-tv-v">'
              + (step.actual_result
                  ? '<div class="rm-actual-txt">' + esc(step.actual_result) + '</div>'
                  : '<span class="muted">' + te('Pending verification check-in') + '</span>')
              + memoLinkHtml
              + '        </div>'
              + '      </div>'
              + '    </div>'
              + '    <div class="rm-card-foot">'
              + '      <div class="rm-card-order">'
              + (canReorder
                  ? '<span class="rm-drag-handle" title="' + te('Drag to reorder') + '" aria-hidden="true">⋮⋮</span>'
                    + '<button type="button" class="rm-ico-btn" data-rm-move="up" data-step-id="' + esc(step.id) + '" title="' + te('Move up') + '"' + (orderIndex <= 0 ? ' disabled' : '') + '>↑</button>'
                    + '<button type="button" class="rm-ico-btn" data-rm-move="down" data-step-id="' + esc(step.id) + '" title="' + te('Move down') + '"' + (orderIndex >= steps.length - 1 ? ' disabled' : '') + '>↓</button>'
                  : '')
              + '      </div>'
              + '      <div class="rm-card-acts">'
              + '        <button type="button" class="btn sm rm-checkin-btn" data-rm-checkin="' + esc(step.id) + '">✅ ' + te('Check-in') + '</button>'
              + '        <button type="button" class="btn sm" data-rm-edit="' + esc(step.id) + '">✏️ ' + te('Edit') + '</button>'
              + '        <button type="button" class="btn sm rm-prompt-btn" data-rm-prompt="' + esc(step.id) + '">🤖 ' + te('Copy Agent Prompt') + '</button>'
              + '        <button type="button" class="rm-ico-btn danger" data-rm-delete="' + esc(step.id) + '" title="' + te('Delete') + '" aria-label="' + te('Delete') + '">🗑</button>'
              + '      </div>'
              + '    </div>'
              + '  </div>'
              + '</article>';
          }).join('')
        + '</div>';
    }

    // 4. Expandable Plan Revisions Audit Section
    var revBodyHtml = '';
    if (state.revisionsOpen) {
      if (!revisions.length) {
        revBodyHtml = '<p class="muted" style="margin:6px 0 0">' + te('No plan change revisions recorded yet.') + '</p>';
      } else {
        revBodyHtml = '<ol class="rm-rev-list">'
          + revisions.map(function (rev) {
              var am = revActionMeta(rev.action);
              var actorBadge = rev.actor_type === 'ai'
                ? '<span class="memo-badge memo-src-ai">🤖 ' + esc(rev.actor_name || 'AI Agent') + '</span>'
                : '<span class="memo-badge memo-src-human">👤 ' + esc(rev.actor_name || (isZh() ? '人工' : 'Human')) + '</span>';
              return '<li class="rm-rev-item">'
                + '  <div class="rm-rev-top">'
                + '    <span class="rm-rev-action ' + am.cls + '">' + am.icon + ' ' + esc(am.label) + '</span>'
                + '    ' + actorBadge
                + '    <span class="rm-rev-time">' + esc(fmtDateTime(rev.created_at)) + '</span>'
                + '  </div>'
                + (rev.reason ? '<div class="rm-rev-reason"><b>' + te('Reason') + ':</b> ' + esc(rev.reason) + '</div>' : '')
                + (rev.summary ? '<div class="rm-rev-summary">' + esc(rev.summary) + '</div>' : '')
                + '</li>';
            }).join('')
          + '</ol>';
      }
    }

    var revisionsHtml = '<section class="panel rm-rev-panel" id="rmRevisionsPanel">'
      + '  <button type="button" class="rm-rev-toggle-bar" id="rmRevBarToggle" aria-expanded="' + (state.revisionsOpen ? 'true' : 'false') + '">'
      + '    <span class="rm-rev-bar-title">🕒 ' + te('Plan Revisions') + ' <span class="rm-rev-cnt">' + revisions.length + '</span></span>'
      + '    <span class="rm-rev-bar-sub muted">' + te('Audit trail of every roadmap addition, edit, reorder, and check-in') + '</span>'
      + '    <span class="rm-rev-caret">' + (state.revisionsOpen ? (te('Collapse') + ' ▴') : (te('Expand') + ' ▾')) + '</span>'
      + '  </button>'
      + (state.revisionsOpen ? '<div class="rm-rev-body">' + revBodyHtml + '</div>' : '')
      + '</section>';

    root.innerHTML = heroHtml + filterBarHtml + pipelineHtml + revisionsHtml;
    bindEvents(root);
  }

  function bindEvents(root) {
    var addBtn = root.querySelector('#rmAddStepBtn');
    if (addBtn) addBtn.addEventListener('click', function () { openStepModal(null); });
    var emptyAddBtn = root.querySelector('#rmEmptyAddBtn');
    if (emptyAddBtn) emptyAddBtn.addEventListener('click', function () { openStepModal(null); });
    var editProfBtn = root.querySelector('#rmEditProfileBtn');
    if (editProfBtn) editProfBtn.addEventListener('click', openProfileModal);
    var emptyProfBtn = root.querySelector('#rmEmptyStrategyBtn');
    if (emptyProfBtn) emptyProfBtn.addEventListener('click', openProfileModal);

    var toggleRev = function (scrollInto) {
      state.revisionsOpen = !state.revisionsOpen;
      render();
      if (state.revisionsOpen && scrollInto) {
        var p = document.getElementById('rmRevisionsPanel');
        if (p) p.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    };
    var revTopBtn = root.querySelector('#rmToggleRevBtn');
    if (revTopBtn) revTopBtn.addEventListener('click', function () { toggleRev(true); });
    var revBarBtn = root.querySelector('#rmRevBarToggle');
    if (revBarBtn) revBarBtn.addEventListener('click', function () { toggleRev(false); });

    root.querySelectorAll('[data-rm-filter]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.filter = btn.dataset.rmFilter;
        render();
      });
    });
    var clearF = root.querySelector('#rmClearFilterBtn');
    if (clearF) clearF.addEventListener('click', function () { state.filter = 'all'; render(); });

    root.querySelectorAll('[data-rm-expand]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.rmExpand;
        state.expandedDescIds[id] = !state.expandedDescIds[id];
        render();
      });
    });

    root.querySelectorAll('[data-rm-open-memo]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var memoId = btn.dataset.rmOpenMemo;
        if (C && typeof C.showSection === 'function') {
          C.showSection('memos').then(function () {
            setTimeout(function () {
              var card = document.querySelector('[data-memo-id="' + memoId.replace(/"/g, '') + '"]');
              if (card) {
                card.scrollIntoView({ behavior: 'smooth', block: 'center' });
                card.classList.add('rm-memo-flash');
                setTimeout(function () { card.classList.remove('rm-memo-flash'); }, 2200);
              }
            }, 220);
          });
        }
      });
    });

    root.querySelectorAll('[data-rm-checkin]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var step = findStep(btn.dataset.rmCheckin);
        if (step) openCheckinModal(step);
      });
    });

    root.querySelectorAll('[data-rm-edit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var step = findStep(btn.dataset.rmEdit);
        if (step) openStepModal(step);
      });
    });

    root.querySelectorAll('[data-rm-delete]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var step = findStep(btn.dataset.rmDelete);
        if (step) openDeleteModal(step);
      });
    });

    root.querySelectorAll('[data-rm-prompt]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var step = findStep(btn.dataset.rmPrompt);
        if (!step) return;
        var text = buildAgentPrompt(step);
        try {
          await navigator.clipboard.writeText(text);
          var old = btn.innerHTML;
          btn.innerHTML = '✓ ' + te('Copied!');
          toast(isZh() ? '已复制 Step ' + String(step.step_order).padStart(2, '0') + ' 结构化 Agent 执行指令' : 'Copied structured Agent prompt');
          setTimeout(function () { btn.innerHTML = old; }, 1800);
        } catch (e) {
          C.openModal(t('Agent Execution Prompt'), '<pre class="code-block" style="max-height:60vh;overflow:auto">' + esc(text) + '</pre>');
        }
      });
    });

    root.querySelectorAll('[data-rm-move]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var dir = btn.dataset.rmMove === 'up' ? -1 : 1;
        moveStepByOffset(btn.dataset.stepId, dir);
      });
    });

    // HTML5 drag-and-drop reordering on full pipeline view
    if (state.filter === 'all' && state.data && state.data.steps && state.data.steps.length > 1) {
      root.querySelectorAll('.rm-item').forEach(function (item) {
        item.addEventListener('dragstart', function (e) {
          state.dragStepId = item.dataset.stepId;
          item.classList.add('is-dragging');
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', state.dragStepId);
          }
        });
        item.addEventListener('dragend', function () {
          state.dragStepId = null;
          root.querySelectorAll('.rm-item').forEach(function (el) {
            el.classList.remove('is-dragging', 'is-drop-before', 'is-drop-after');
          });
        });
        item.addEventListener('dragover', function (e) {
          if (!state.dragStepId || state.dragStepId === item.dataset.stepId) return;
          e.preventDefault();
          var rect = item.getBoundingClientRect();
          var before = (e.clientY - rect.top) < rect.height / 2;
          item.classList.toggle('is-drop-before', before);
          item.classList.toggle('is-drop-after', !before);
        });
        item.addEventListener('dragleave', function () {
          item.classList.remove('is-drop-before', 'is-drop-after');
        });
        item.addEventListener('drop', function (e) {
          e.preventDefault();
          var draggedId = state.dragStepId;
          var targetId = item.dataset.stepId;
          var before = item.classList.contains('is-drop-before');
          item.classList.remove('is-drop-before', 'is-drop-after');
          if (!draggedId || !targetId || draggedId === targetId) return;
          reorderDrag(draggedId, targetId, before);
        });
      });
    }
  }

  function findStep(stepId) {
    if (!state.data || !Array.isArray(state.data.steps)) return null;
    return state.data.steps.find(function (s) { return s.id === stepId; }) || null;
  }

  async function persistNewOrder(orderedIds, reason) {
    if (state.reordering) return;
    state.reordering = true;
    try {
      await apiRoadmap('POST', '/reorder', {
        step_ids: orderedIds,
        reason: reason || (isZh() ? '调整步骤执行顺序' : 'Reordered roadmap milestones'),
        actor_type: 'human',
        actor_name: defaultActorName(),
      });
      await fetchRoadmap(true);
      toast(isZh() ? '路线图顺序已更新并留痕' : 'Milestone order updated');
    } catch (e) {
      toast((e && e.message) || t('Failed to reorder steps'));
    } finally {
      state.reordering = false;
    }
  }

  function moveStepByOffset(stepId, delta) {
    if (!state.data || !state.data.steps) return;
    var ids = state.data.steps.map(function (s) { return s.id; });
    var idx = ids.indexOf(stepId);
    var nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return;
    var tmp = ids[idx];
    ids[idx] = ids[nextIdx];
    ids[nextIdx] = tmp;
    persistNewOrder(ids, isZh() ? (delta < 0 ? '上移节点优先级' : '下移节点优先级') : 'Adjusted step priority');
  }

  function reorderDrag(draggedId, targetId, insertBefore) {
    if (!state.data || !state.data.steps) return;
    var ids = state.data.steps.map(function (s) { return s.id; }).filter(function (id) { return id !== draggedId; });
    var targetIdx = ids.indexOf(targetId);
    if (targetIdx < 0) return;
    ids.splice(insertBefore ? targetIdx : targetIdx + 1, 0, draggedId);
    persistNewOrder(ids, isZh() ? '拖拽调整路线图节点顺序' : 'Reordered steps via drag-and-drop');
  }

  // ── Modals ──────────────────────────────────────────────────────────────
  function openProfileModal() {
    var profile = (state.data && state.data.profile) || {};
    var html = '<form class="rm-form" id="rmProfileForm">'
      + '  <div class="memo-field">'
      + '    <label for="rmProfNorthStar">⭐ ' + te('North Star Goal') + '</label>'
      + '    <textarea id="rmProfNorthStar" rows="3" maxlength="600" placeholder="' + te('e.g. Reach 500 daily clean organic visitors & $300/mo revenue within 90 days') + '">' + esc(profile.north_star_goal || '') + '</textarea>'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label for="rmProfPos">🧭 ' + te('Core Positioning & Guardrail') + '</label>'
      + '    <textarea id="rmProfPos" rows="3" maxlength="1200" placeholder="' + te('e.g. Free browser-first privacy PDF tools targeting long-tail US search queries; do not add login walls before 100 daily clicks.') + '">' + esc(profile.core_positioning || '') + '</textarea>'
      + '  </div>'
      + '  <div class="rm-form-grid2">'
      + '    <div class="memo-field">'
      + '      <label for="rmProfOwner">' + te('Owner Agent') + '</label>'
      + '      <input id="rmProfOwner" type="text" maxlength="80" value="' + esc(profile.owner_agent || '云端管家') + '" placeholder="云端管家">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmProfActor">' + te('Changed By') + '</label>'
      + '      <input id="rmProfActor" type="text" maxlength="80" value="' + esc(defaultActorName()) + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label for="rmProfReason">' + te('Change Reason (Audit Trail)') + '</label>'
      + '    <input id="rmProfReason" type="text" maxlength="600" placeholder="' + te('Why are we updating the site strategy?') + '">'
      + '  </div>'
      + '  <div class="rm-form-foot">'
      + '    <span class="memo-err" id="rmProfErr"></span>'
      + '    <button type="button" class="btn" id="rmProfCancel">' + te('Cancel') + '</button>'
      + '    <button type="submit" class="btn primary" id="rmProfSave">' + te('Save Strategy') + '</button>'
      + '  </div>'
      + '</form>';

    C.openModal(t('Edit Site Roadmap Strategy'), html);
    var cancelBtn = document.getElementById('rmProfCancel');
    if (cancelBtn) cancelBtn.addEventListener('click', C.closeModal);
    var form = document.getElementById('rmProfileForm');
    if (!form) return;
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var saveBtn = document.getElementById('rmProfSave');
      var errEl = document.getElementById('rmProfErr');
      if (errEl) errEl.textContent = '';
      if (saveBtn) saveBtn.disabled = true;
      var actorName = (document.getElementById('rmProfActor').value || '').trim() || defaultActorName();
      saveActorName(actorName);
      try {
        await apiRoadmap('PUT', '/profile', {
          north_star_goal: document.getElementById('rmProfNorthStar').value,
          core_positioning: document.getElementById('rmProfPos').value,
          owner_agent: document.getElementById('rmProfOwner').value,
          reason: document.getElementById('rmProfReason').value,
          actor_type: 'human',
          actor_name: actorName,
        });
        C.closeModal();
        await fetchRoadmap(true);
        toast(isZh() ? '主线战略已更新（已写入变更轨迹）' : 'Roadmap strategy updated');
      } catch (err) {
        if (errEl) errEl.textContent = (err && err.message) || t('save failed');
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  }

  function openStepModal(existingStep) {
    var isEdit = !!existingStep;
    var s = existingStep || {};
    var total = (state.data && state.data.steps ? state.data.steps.length : 0);
    var phaseHints = isZh() ? PHASE_SUGGESTIONS_ZH : PHASE_SUGGESTIONS_EN;
    var defaultSource = isEdit ? (s.source || '') : (isZh() ? '既定主线' : 'Core Roadmap');

    var html = '<form class="rm-form" id="rmStepForm">'
      + '  <div class="memo-field">'
      + '    <label for="rmStTitle">' + te('Milestone Title') + ' *</label>'
      + '    <input id="rmStTitle" type="text" required maxlength="200" value="' + esc(s.title || '') + '" placeholder="' + te('e.g. Launch 12 long-tail comparison pages with internal links') + '">'
      + '  </div>'
      + '  <div class="rm-form-grid3">'
      + '    <div class="memo-field">'
      + '      <label for="rmStPhase">' + te('Phase') + '</label>'
      + '      <input id="rmStPhase" type="text" list="rmPhaseList" maxlength="60" value="' + esc(s.phase || '') + '" placeholder="' + esc(phaseHints[0]) + '">'
      + '      <datalist id="rmPhaseList">' + phaseHints.map(function (p) { return '<option value="' + esc(p) + '">'; }).join('') + '</datalist>'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStCat">' + te('Category') + '</label>'
      + '      <select id="rmStCat">' + CATEGORIES.map(function (c) {
          return '<option value="' + c.id + '"' + ((s.category || 'product') === c.id ? ' selected' : '') + '>' + c.icon + ' ' + esc(isZh() ? c.zh : c.label) + '</option>';
        }).join('') + '</select>'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStStatus">' + te('Status') + '</label>'
      + '      <select id="rmStStatus">' + STATUSES.map(function (st) {
          return '<option value="' + st.id + '"' + ((s.status || 'planned') === st.id ? ' selected' : '') + '>' + st.icon + ' ' + esc(isZh() ? st.zh : st.label) + '</option>';
        }).join('') + '</select>'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-form-grid2">'
      + '    <div class="memo-field">'
      + '      <label for="rmStMetric">🎯 ' + te('Target Metric') + '</label>'
      + '      <input id="rmStMetric" type="text" maxlength="300" value="' + esc(s.target_metric || '') + '" placeholder="' + te('e.g. GSC daily clicks >= 50 or 0 console errors') + '">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStDate">📅 ' + te('Target Date') + '</label>'
      + '      <input id="rmStDate" type="date" value="' + esc(s.target_date || '') + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label for="rmStDesc">' + te('Deliverables & Acceptance Criteria (Markdown)') + '</label>'
      + '    <textarea id="rmStDesc" rows="5" placeholder="' + te('- Scope & key pages\n- Acceptance checklist\n- Non-goals / guardrails') + '">' + esc(s.description || '') + '</textarea>'
      + '  </div>'
      + '  <div class="rm-form-grid3">'
      + '    <div class="memo-field">'
      + '      <label for="rmStSource">' + te('Plan Source') + '</label>'
      + '      <input id="rmStSource" type="text" maxlength="160" value="' + esc(defaultSource) + '" placeholder="' + te('e.g. Core Roadmap / Competitor analysis') + '">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStAgent">' + te('Assigned Agent') + '</label>'
      + '      <input id="rmStAgent" type="text" maxlength="80" value="' + esc(s.assigned_agent || '') + '" placeholder="' + te('e.g. 云端管家 / Codex') + '">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStOrder">' + te('Step Position') + '</label>'
      + '      <input id="rmStOrder" type="number" min="1" max="' + (isEdit ? Math.max(1, total) : total + 1) + '" value="' + esc(isEdit ? s.step_order : (total + 1)) + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-form-grid2">'
      + '    <div class="memo-field">'
      + '      <label for="rmStReason">' + te('Change Reason (Audit Trail)') + '</label>'
      + '      <input id="rmStReason" type="text" maxlength="600" placeholder="' + te('Why add or modify this milestone?') + '">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStActor">' + te('Changed By') + '</label>'
      + '      <input id="rmStActor" type="text" maxlength="80" value="' + esc(defaultActorName()) + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-form-foot">'
      + '    <span class="memo-err" id="rmStErr"></span>'
      + '    <button type="button" class="btn" id="rmStCancel">' + te('Cancel') + '</button>'
      + '    <button type="submit" class="btn primary" id="rmStSave">' + (isEdit ? te('Save Changes') : te('Create Step')) + '</button>'
      + '  </div>'
      + '</form>';

    C.openModal(isEdit ? (t('Edit Milestone') + ' · Step ' + String(s.step_order).padStart(2, '0')) : t('Add Plan Step'), html);
    var box = document.querySelector('#modal .modal-box');
    if (box) box.classList.add('wide');

    var cancelBtn = document.getElementById('rmStCancel');
    if (cancelBtn) cancelBtn.addEventListener('click', C.closeModal);
    var titleEl = document.getElementById('rmStTitle');
    if (titleEl) titleEl.focus();

    var form = document.getElementById('rmStepForm');
    if (!form) return;
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var saveBtn = document.getElementById('rmStSave');
      var errEl = document.getElementById('rmStErr');
      if (errEl) errEl.textContent = '';
      var title = (document.getElementById('rmStTitle').value || '').trim();
      if (!title) {
        if (errEl) errEl.textContent = t('Title is required');
        return;
      }
      var actorName = (document.getElementById('rmStActor').value || '').trim() || defaultActorName();
      saveActorName(actorName);
      var orderVal = parseInt(document.getElementById('rmStOrder').value, 10);
      var payload = {
        title: title,
        phase: document.getElementById('rmStPhase').value,
        category: document.getElementById('rmStCat').value,
        status: document.getElementById('rmStStatus').value,
        target_metric: document.getElementById('rmStMetric').value,
        target_date: document.getElementById('rmStDate').value || '',
        description: document.getElementById('rmStDesc').value,
        source: document.getElementById('rmStSource').value,
        assigned_agent: document.getElementById('rmStAgent').value,
        reason: document.getElementById('rmStReason').value,
        actor_type: 'human',
        actor_name: actorName,
      };
      if (Number.isInteger(orderVal) && orderVal >= 1) payload.step_order = orderVal;

      if (saveBtn) saveBtn.disabled = true;
      try {
        if (isEdit) {
          await apiRoadmap('PATCH', '/steps/' + encodeURIComponent(s.id), payload);
        } else {
          await apiRoadmap('POST', '/steps', payload);
        }
        C.closeModal();
        await fetchRoadmap(true);
        toast(isEdit ? (isZh() ? '节点已更新并写入变更轨迹' : 'Milestone updated') : (isZh() ? '已新增计划节点' : 'Milestone added'));
      } catch (err) {
        if (errEl) errEl.textContent = (err && err.message) || t('save failed');
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  }

  async function openCheckinModal(step) {
    var quickStatuses = ['achieved', 'partial', 'missed', 'blocked', 'in_progress', 'skipped'];
    var defaultStatus = (step.status === 'planned' || step.status === 'in_progress') ? 'achieved' : step.status;
    var defaultDate = step.achieved_at ? fmtDate(step.achieved_at) : fmtDate(Date.now());

    var html = '<form class="rm-form" id="rmCheckinForm">'
      + '  <div class="rm-ci-summary">'
      + '    <div class="rm-ci-step">STEP ' + String(step.step_order).padStart(2, '0') + ' · ' + esc(step.title) + '</div>'
      + (step.target_metric ? '<div class="rm-ci-target">🎯 ' + esc(step.target_metric) + (step.target_date ? ' · 📅 ' + esc(step.target_date) : '') + '</div>' : '')
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label>' + te('Verification Status') + '</label>'
      + '    <div class="rm-ci-status-grid" id="rmCiStatusGrid">'
      + quickStatuses.map(function (id) {
          var st = STATUS_MAP[id];
          return '<button type="button" class="rm-ci-pill ' + st.cls + (id === defaultStatus ? ' active' : '') + '" data-ci-status="' + id + '">'
            + '<span class="rm-ci-ico">' + st.icon + '</span> ' + esc(isZh() ? st.zh : st.label) + '</button>';
        }).join('')
      + '    </div>'
      + '    <input type="hidden" id="rmCiStatusVal" value="' + esc(defaultStatus) + '">'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label for="rmCiActual">✅ ' + te('Actual Verification Result & Metrics') + '</label>'
      + '    <textarea id="rmCiActual" rows="3" maxlength="4000" placeholder="' + te('e.g. GSC 7d clicks reached 68/day (+120%), 0 JS errors verified on prod.') + '">' + esc(step.actual_result || '') + '</textarea>'
      + '  </div>'
      + '  <div class="rm-form-grid2">'
      + '    <div class="memo-field">'
      + '      <label for="rmCiMemo">📝 ' + te('Link Release Memo (Optional)') + '</label>'
      + '      <select id="rmCiMemo">'
      + '        <option value="">' + te('— None —') + '</option>'
      + (step.linked_memo_id ? '<option value="' + esc(step.linked_memo_id) + '" selected>' + esc(step.linked_memo_title || step.linked_memo_id) + '</option>' : '')
      + '      </select>'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmCiDate">' + te('Achieved Date') + '</label>'
      + '      <input id="rmCiDate" type="date" value="' + esc(defaultDate) + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-form-grid2">'
      + '    <div class="memo-field">'
      + '      <label for="rmCiReason">' + te('Check-in Note / Reason') + '</label>'
      + '      <input id="rmCiReason" type="text" maxlength="600" placeholder="' + te('e.g. Verified live metrics after 7 days') + '">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmCiActor">' + te('Verified By') + '</label>'
      + '      <input id="rmCiActor" type="text" maxlength="80" value="' + esc(defaultActorName()) + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-form-foot">'
      + '    <span class="memo-err" id="rmCiErr"></span>'
      + '    <button type="button" class="btn" id="rmCiCancel">' + te('Cancel') + '</button>'
      + '    <button type="submit" class="btn primary" id="rmCiSave">' + te('Save Verification') + '</button>'
      + '  </div>'
      + '</form>';

    C.openModal(t('Milestone Verification Check-in'), html);

    var grid = document.getElementById('rmCiStatusGrid');
    var hiddenVal = document.getElementById('rmCiStatusVal');
    if (grid && hiddenVal) {
      grid.querySelectorAll('[data-ci-status]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          hiddenVal.value = btn.dataset.ciStatus;
          grid.querySelectorAll('[data-ci-status]').forEach(function (b) {
            b.classList.toggle('active', b === btn);
          });
        });
      });
    }

    var cancelBtn = document.getElementById('rmCiCancel');
    if (cancelBtn) cancelBtn.addEventListener('click', C.closeModal);

    // Populate site's recent release memos asynchronously
    try {
      var r = await fetch('/api/sites/' + encodeURIComponent(C.site) + '/memos?entry_type=log&limit=25');
      if (r.ok) {
        var md = await r.json();
        var sel = document.getElementById('rmCiMemo');
        if (sel && md && Array.isArray(md.memos)) {
          var currentVal = step.linked_memo_id || '';
          var optsHtml = '<option value="">' + te('— None —') + '</option>';
          var seenCurrent = false;
          md.memos.forEach(function (m) {
            if (m.id === currentVal) seenCurrent = true;
            var day = String(m.occurred_at || '').slice(0, 10);
            optsHtml += '<option value="' + esc(m.id) + '"' + (m.id === currentVal ? ' selected' : '') + '>'
              + esc((day ? '[' + day + '] ' : '') + m.title) + '</option>';
          });
          if (currentVal && !seenCurrent) {
            optsHtml += '<option value="' + esc(currentVal) + '" selected>' + esc(step.linked_memo_title || currentVal) + '</option>';
          }
          sel.innerHTML = optsHtml;
        }
      }
    } catch (e) { /* non-fatal */ }

    var form = document.getElementById('rmCheckinForm');
    if (!form) return;
    form.addEventListener('submit', async function (e) {
      e.preventDefault();
      var saveBtn = document.getElementById('rmCiSave');
      var errEl = document.getElementById('rmCiErr');
      if (errEl) errEl.textContent = '';
      if (saveBtn) saveBtn.disabled = true;
      var actorName = (document.getElementById('rmCiActor').value || '').trim() || defaultActorName();
      saveActorName(actorName);
      var nextStatus = document.getElementById('rmCiStatusVal').value;
      var dateVal = (document.getElementById('rmCiDate').value || '').trim();
      var payload = {
        status: nextStatus,
        actual_result: document.getElementById('rmCiActual').value,
        linked_memo_id: document.getElementById('rmCiMemo').value || '',
        reason: document.getElementById('rmCiReason').value,
        actor_type: 'human',
        actor_name: actorName,
      };
      if ((nextStatus === 'achieved' || nextStatus === 'partial') && dateVal) {
        payload.achieved_at = dateVal;
      }
      try {
        await apiRoadmap('PATCH', '/steps/' + encodeURIComponent(step.id), payload);
        C.closeModal();
        await fetchRoadmap(true);
        toast(isZh() ? '验收打卡已保存并留痕' : 'Verification check-in saved');
      } catch (err) {
        if (errEl) errEl.textContent = (err && err.message) || t('save failed');
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  }

  function openDeleteModal(step) {
    var html = '<p style="margin:0 0 12px">' + te('Remove this milestone from the roadmap? Remaining steps will be re-numbered 1..N and this change will be logged.') + '</p>'
      + '<div class="hub-card" style="margin-bottom:12px">'
      + '  <div style="font-weight:700;color:var(--text)">STEP ' + String(step.step_order).padStart(2, '0') + ' · ' + esc(step.title) + '</div>'
      + (step.target_metric ? '<div class="muted" style="font-size:12px;margin-top:4px">🎯 ' + esc(step.target_metric) + '</div>' : '')
      + '</div>'
      + '<div class="memo-field" style="margin-bottom:12px">'
      + '  <label for="rmDelReason">' + te('Removal Reason (Audit Trail)') + '</label>'
      + '  <input id="rmDelReason" type="text" maxlength="600" placeholder="' + te('Why remove this step from the roadmap?') + '">'
      + '</div>'
      + '<div class="rm-form-foot">'
      + '  <span class="memo-err" id="rmDelErr"></span>'
      + '  <button type="button" class="btn" id="rmDelCancel">' + te('Cancel') + '</button>'
      + '  <button type="button" class="btn danger" id="rmDelConfirm">' + te('Delete') + '</button>'
      + '</div>';

    C.openModal(t('Delete Milestone'), html);
    var cancelBtn = document.getElementById('rmDelCancel');
    if (cancelBtn) cancelBtn.addEventListener('click', C.closeModal);
    var confirmBtn = document.getElementById('rmDelConfirm');
    if (confirmBtn) {
      confirmBtn.addEventListener('click', async function () {
        confirmBtn.disabled = true;
        var errEl = document.getElementById('rmDelErr');
        if (errEl) errEl.textContent = '';
        try {
          await apiRoadmap('DELETE', '/steps/' + encodeURIComponent(step.id), {
            reason: (document.getElementById('rmDelReason').value || '').trim(),
            actor_type: 'human',
            actor_name: defaultActorName(),
          });
          C.closeModal();
          await fetchRoadmap(true);
          toast(isZh() ? '已删除节点并重新编排顺序' : 'Milestone deleted');
        } catch (err) {
          if (errEl) errEl.textContent = (err && err.message) || t('failed');
          confirmBtn.disabled = false;
        }
      });
    }
  }

  function init(ctx) {
    C = ctx;
    refreshBadge();
  }

  async function load() {
    if (!C) return;
    await fetchRoadmap(false);
  }

  function rerender() {
    if (!C || !state.loadedOnce) return;
    render();
  }

  window.PVRoadmap = {
    init: init,
    load: load,
    refreshBadge: refreshBadge,
    rerender: rerender,
    buildAgentPrompt: buildAgentPrompt,
  };
})();
