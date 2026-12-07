/**
 * pvuv.ai Single-Site Roadmap v2 (`site-roadmap.js`).
 * Plain vanilla JS, zero dependencies, full Light/Dark & EN/ZH i18n support.
 *
 * Three synchronized surfaces fed by one shared state:
 *   1. Desktop (>=1200px) Sticky Borderless Right Rail (`#roadmapRail`) —
 *      always visible beside Overview/Behavior/Growth/etc., auto-hidden on `#roadmap`,
 *      collapsible with localStorage persistence + floating edge reopen tab.
 *   2. Mobile (<1200px) Compact Top Capsule Bar (`#rmMobileBar`) —
 *      single-row SEO cadence light + active "Do Now" step + one-tap jump to `#roadmap`.
 *   3. Full-Screen Single-Site `#roadmap` Workspace (`#roadmapRoot`) —
 *      North Star Hero + SEO Release Cadence & Repo Guardrail Telemetry +
 *      Horizon Filters + Minimalist Click-to-Expand Scientific Loop Pipeline +
 *      Interactive Reordering + Modals + Audit Revisions.
 */
(function () {
  var C = null;
  var AUTHOR_STORAGE_KEY = 'pvuv.memoAuthorName';
  var RAIL_COLLAPSED_KEY = 'pvuv.roadmapRailCollapsed';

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

  var HORIZONS = [
    { id: 'now',   icon: '🔥', shortZh: '立即',   shortEn: 'Now',   zh: '立即要做', en: 'Do Now',      cls: 'hz-now' },
    { id: 'next',  icon: '⏭️', shortZh: '下阶段', shortEn: 'Next',  zh: '下一阶段', en: 'Next Phase',  cls: 'hz-next' },
    { id: 'later', icon: '🧭', shortZh: '远期',   shortEn: 'Later', zh: '远期规划', en: 'Later',       cls: 'hz-later' },
    { id: 'hold',  icon: '🧊', shortZh: '闸门',   shortEn: 'Hold',  zh: '观察闸门', en: 'Hold / Gate', cls: 'hz-hold' },
  ];
  var HORIZON_MAP = {};
  HORIZONS.forEach(function (h) { HORIZON_MAP[h.id] = h; });

  var SEO_IMPACTS = [
    { id: 'positive',  icon: '↗',  shortZh: 'SEO正向', shortEn: 'SEO+',      zh: 'SEO 正向', en: 'SEO Positive',  cls: 'seo-positive' },
    { id: 'neutral',   icon: '○',  shortZh: '零伤',    shortEn: 'Zero-Harm', zh: 'SEO 零伤', en: 'SEO Neutral',   cls: 'seo-neutral' },
    { id: 'guardrail', icon: '🛡️', shortZh: '护栏',    shortEn: 'Guardrail', zh: 'SEO 护栏', en: 'SEO Guardrail', cls: 'seo-guardrail' },
    { id: 'caution',   icon: '⚠️', shortZh: '慎改',    shortEn: 'Caution',   zh: 'SEO 慎改', en: 'SEO Caution',   cls: 'seo-caution' },
  ];
  var SEO_IMPACT_MAP = {};
  SEO_IMPACTS.forEach(function (s) { SEO_IMPACT_MAP[s.id] = s; });

  var SEO_POLICIES = [
    { id: 'growth',          icon: '🌱', zh: '成长期（正常节律）', en: 'Growth (Standard)' },
    { id: 'cashcow_p0_only', icon: '🛡️', zh: '现金牛（仅 P0 修复）', en: 'Cashcow (P0 Only)' },
    { id: 'sandbox_freeze',  icon: '🔒', zh: '沙盒封板（禁止发版）', en: 'Sandbox Freeze' },
    { id: 'parked',          icon: '💤', zh: '挂机静默（暂停迭代）', en: 'Parked (Paused)' },
  ];
  var SEO_POLICY_MAP = {};
  SEO_POLICIES.forEach(function (p) { SEO_POLICY_MAP[p.id] = p; });

  var DEPLOY_PIPELINES = [
    { id: '',                   zh: '— 未指定 —',              en: '— Unspecified —' },
    { id: 'github_main_ci',     zh: 'GitHub main 自动 CI',     en: 'GitHub main CI' },
    { id: 'wrangler_from_main', zh: 'main 分支 Wrangler 部署', en: 'Wrangler from main' },
    { id: 'gefeisites_only',    zh: '仅 GeFeiSites 托管',      en: 'GeFeiSites Only' },
    { id: 'dual_sync_needed',   zh: '需双端同步（防覆盖）',    en: 'Dual Sync Needed' },
    { id: 'unverified',         zh: '待核实上线通道',          en: 'Unverified Pipeline' },
  ];
  var DEPLOY_PIPELINE_MAP = {};
  DEPLOY_PIPELINES.forEach(function (p) { DEPLOY_PIPELINE_MAP[p.id] = p; });

  var EVIDENCE_TYPES = [
    { id: 'pvuv',       icon: '📊', zh: 'PVUV 数据', en: 'PVUV' },
    { id: 'gsc',        icon: '🔍', zh: 'GSC 搜索',  en: 'GSC' },
    { id: 'semrush',    icon: '📈', zh: 'Semrush',   en: 'Semrush' },
    { id: 'competitor', icon: '⚔️', zh: '竞品拆解',  en: 'Competitor' },
    { id: 'memo',       icon: '📝', zh: '站点备忘',  en: 'Memo' },
    { id: 'url',        icon: '🔗', zh: '参考链接',  en: 'URL' },
    { id: 'metric',     icon: '🎯', zh: '指标监控',  en: 'Metric' },
    { id: 'ref',        icon: '📌', zh: '依据来源',  en: 'Reference' },
  ];
  var EVIDENCE_TYPE_MAP = {};
  EVIDENCE_TYPES.forEach(function (e) { EVIDENCE_TYPE_MAP[e.id] = e; });

  var PHASE_SUGGESTIONS_ZH = ['冷启动', '流量验证', '转化优化', '长尾扩张', '矩阵复利'];
  var PHASE_SUGGESTIONS_EN = ['Cold Start', 'Traffic Validation', 'Conversion Optimization', 'Long-Tail Expansion', 'Compounding Growth'];

  var REVISION_ACTION_META = {
    profile_updated:     { icon: '🧭', label: 'Strategy Updated', zh: '主线与护栏更新', cls: 'rev-profile' },
    step_created:        { icon: '➕', label: 'Step Added',       zh: '新增计划节点',   cls: 'rev-create' },
    step_updated:        { icon: '✏️', label: 'Step Edited',      zh: '节点内容调整',   cls: 'rev-edit' },
    step_status_changed: { icon: '✅', label: 'Status Checked',   zh: '状态与验收更新', cls: 'rev-status' },
    steps_reordered:     { icon: '↕️', label: 'Steps Reordered',  zh: '节点顺序调整',   cls: 'rev-reorder' },
    step_deleted:        { icon: '🗑️', label: 'Step Deleted',     zh: '删除计划节点',   cls: 'rev-delete' },
  };

  var state = {
    loading: false,
    loadedOnce: false,
    error: '',
    data: null,
    filter: 'all',            // used only when engineering details are shown
    railFilter: 'all',
    showEngineering: false,   // ALWAYS OFF by default in human mode
    engineeringDrawerOpen: false, // bottom Agent/engineering drawer — collapsed by default
    stepAgentDetailsOpen: {}, // per-step collapsed Agent execution details
    revisionsOpen: false,
    expandedCardIds: {},      // step accordion state (default collapsed!)
    expandedRailIds: {},
    railCollapsed: true,      // heavy right rail hidden by default in human mode
    activeSection: 'overview',
    dragStepId: null,
    reordering: false,
  };

  function isOpenStep(st) {
    return Boolean(st) && st.status !== 'achieved' && st.status !== 'skipped';
  }
  function isBackgroundAutoStep(st) {
    if (!isOpenStep(st)) return false;
    var ag = String(st.assigned_agent || '').trim();
    return /linkfield/i.test(ag)
      && !st.is_overdue
      && !st.is_due_today
      && st.status !== 'blocked'
      && st.status !== 'missed';
  }
  function isActionRequiredStep(st) {
    if (!isOpenStep(st)) return false;
    if (st.status === 'blocked' || st.status === 'missed') return true;
    return st.horizon === 'now' && !isBackgroundAutoStep(st);
  }
  var CHEV_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M4.2 6.2L8 10l3.8-3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var CHECK_SVG = '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" aria-hidden="true"><path d="M3.5 8.3l3 3 6-6.2" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function stepDotInner(kind) {
    if (kind === 'done') return CHECK_SVG;
    if (kind === 'alert') return '!';
    if (kind === 'warn') return '◐';
    if (kind === 'muted') return '–';
    return '';
  }

  function humanStepMeta(st, site) {
    var lifecycle = (site && site.lifecycle_status) || 'active';
    if (st.status === 'achieved') {
      return { kind: 'done', label: isZh() ? '已完成' : 'Completed' };
    }
    if (st.status === 'skipped') {
      return { kind: 'muted', label: isZh() ? '已跳过' : 'Skipped' };
    }
    if (st.status === 'blocked') {
      return { kind: 'alert', label: isZh() ? '需处理' : 'Blocked' };
    }
    if (st.status === 'missed') {
      return { kind: 'alert', label: isZh() ? '未达成' : 'Missed' };
    }
    if (st.is_overdue) {
      return {
        kind: 'alert',
        label: isZh() ? ('已到期 ' + st.overdue_days + ' 天') : ('Overdue ' + st.overdue_days + 'd'),
      };
    }
    if (st.is_due_today) {
      return { kind: 'warn', label: isZh() ? '今日到期' : 'Due Today' };
    }
    if (isBackgroundAutoStep(st)) {
      return { kind: 'auto', label: isZh() ? '后台自动跑' : 'Running in Background' };
    }
    if (st.horizon === 'hold' || lifecycle === 'sandbox' || lifecycle === 'parked') {
      return { kind: 'wait', label: isZh() ? '等复盘' : 'Observing' };
    }
    if (st.horizon === 'now') {
      return { kind: 'focus', label: isZh() ? '需动手改' : 'Action Needed' };
    }
    if (st.status === 'partial') {
      return { kind: 'warn', label: isZh() ? '部分完成' : 'Partially Done' };
    }
    if (st.status === 'in_progress') {
      return { kind: 'active', label: isZh() ? '进行中' : 'In Progress' };
    }
    return { kind: 'next', label: isZh() ? '下一步' : 'Next Up' };
  }

  function describeStepDecision(st, site, profile, cadence) {
    var prof = profile || {};
    var cad = cadence || {};
    var lifecycle = (site && site.lifecycle_status) || 'active';
    var zh = isZh();
    var isBg = isBackgroundAutoStep(st);
    var isHoldLike = st.horizon === 'hold' || lifecycle === 'sandbox' || lifecycle === 'parked';
    var isCooldown = cad.cadence_status === 'cooldown';
    var nextSafe = cad.next_safe_release_date || '';

    // 1. Act or Wait?
    var action;
    if (st.status === 'achieved') {
      action = {
        tone: 'done',
        title: zh ? '已完成 · 无需操作' : 'Completed · No action needed',
        hint: zh ? '已完成验收闭环' : 'Verified and closed',
      };
    } else if (st.status === 'skipped') {
      action = {
        tone: 'muted',
        title: zh ? '已跳过 · 无需操作' : 'Skipped · No action needed',
        hint: '',
      };
    } else if (st.status === 'blocked' || st.status === 'missed') {
      action = {
        tone: 'alert',
        title: zh ? '需要你介入处理' : 'Needs your intervention',
        hint: st.status === 'blocked'
          ? (zh ? '当前步骤受阻，需要决策或解除卡点' : 'Step is blocked and needs attention')
          : (zh ? '原定目标未达标，需复盘调整方向' : 'Target missed — review and adjust'),
      };
    } else if (st.is_overdue || st.is_due_today) {
      action = {
        tone: 'warn',
        title: zh ? '已到时间 · 该验收/复盘' : 'Due now · Ready for review',
        hint: st.is_overdue
          ? (zh ? '已超过原定节点，建议核查效果并更新进度' : 'Past target date — check results and update')
          : (zh ? '今日到期，建议查看数据并完成验收' : 'Due today — inspect data and verify'),
      };
    } else if (isBg) {
      action = {
        tone: 'wait',
        title: zh ? '等着就行 · 后台自动跑' : 'Just wait · Running automatically',
        hint: zh ? 'Linkfield 每日按计划自动执行，无需手动操作' : 'Linkfield executes daily on schedule — no manual work needed',
      };
    } else if (isHoldLike) {
      action = {
        tone: 'wait',
        title: zh ? '等着就行 · 静默观察中' : 'Just wait · Observing quietly',
        hint: zh ? '当前处于观察/等待窗口，到期再看效果' : 'In observation window — review once window ends',
      };
    } else if (st.horizon === 'now') {
      if (isCooldown && st.category === 'tech') {
        action = {
          tone: 'act',
          title: zh ? '需要动手改（静默热修，不伤 SEO）' : 'Action needed (silent bugfix, SEO-safe)',
          hint: zh ? '仅修复线上报错/性能，不触碰 SEO 结构' : 'Fixes live errors/speed without touching SEO structure',
        };
      } else if (isCooldown) {
        action = {
          tone: 'warn',
          title: zh ? '等待冷却结束再改' : 'Wait for SEO cooldown to finish',
          hint: nextSafe
            ? (zh ? ('SEO 冷却中，预计 ' + nextSafe + ' 后可发') : ('In SEO cooldown — safe to release after ' + nextSafe))
            : (zh ? '当前处于 SEO 发版冷却期' : 'Currently in SEO release cooldown'),
        };
      } else {
        action = {
          tone: 'act',
          title: zh ? '需要动手改（当前重点）' : 'Action needed (current priority)',
          hint: zh ? '建议安排 Agent 执行或由你确认启动' : 'Ready for an Agent to execute or for your go-ahead',
        };
      }
    } else {
      action = {
        tone: 'wait',
        title: zh ? '暂不用动 · 排在下一步' : 'Hold off · Queued for next',
        hint: zh ? '等前置重点或冷却完成后再启动' : 'Starts after current priority or cooldown completes',
      };
    }

    // 2. Who owns it?
    var rawAgent = String(st.assigned_agent || '').trim() || String(prof.owner_agent || '').trim();
    var owner;
    if (/linkfield/i.test(rawAgent)) {
      owner = {
        title: zh ? 'Linkfield 自动代理（后台定时跑）' : 'Linkfield Resident Agent (Auto)',
        hint: zh ? '每日后台定时执行，到期自动提醒复盘' : 'Runs daily in background; alerts when review is due',
      };
    } else if (rawAgent === '云端管家') {
      if (st.status === 'achieved' || st.status === 'skipped') {
        owner = {
          title: zh ? '云端管家' : 'Cloud Butler',
          hint: zh ? '已完成交付并归档' : 'Delivered and archived',
        };
      } else if (isHoldLike) {
        owner = {
          title: zh ? '云端管家（到期自动复盘）' : 'Cloud Butler (Auto-review when due)',
          hint: zh ? '观察期内静默守望，到期核验数据' : 'Monitors quietly until review date arrives',
        };
      } else {
        owner = {
          title: zh ? '云端管家（需触发/排期执行）' : 'Cloud Butler (Trigger / schedule to run)',
          hint: zh ? '尚未自动跑，需你确认或由管家排期启动' : 'Needs trigger or scheduling to start execution',
        };
      }
    } else if (/mac/i.test(rawAgent)) {
      owner = {
        title: zh ? 'Mac 管家' : 'Mac Butler',
        hint: zh ? '由本地 Mac 环境执行代码改动与部署' : 'Handled via local Mac workspace',
      };
    } else if (rawAgent) {
      owner = {
        title: rawAgent,
        hint: zh ? '已指派该负责人跟进此步骤' : 'Assigned owner for this step',
      };
    } else {
      owner = {
        title: zh ? '未指派负责人' : 'Unassigned',
        hint: zh ? '可点击编辑为此步骤指定执行 Agent' : 'Click Edit to assign an Agent',
      };
    }

    // 3. When / review?
    var timingTitle = '';
    var timingHint = '';
    if (st.status === 'achieved') {
      var doneDay = st.achieved_at ? fmtDate(st.achieved_at) : '';
      timingTitle = doneDay
        ? (zh ? ('已于 ' + doneDay + ' 完成') : ('Completed on ' + doneDay))
        : (zh ? '已完成' : 'Completed');
    } else if (st.status === 'skipped') {
      timingTitle = zh ? '已跳过' : 'Skipped';
    } else if (st.target_date) {
      if (st.is_overdue) {
        timingTitle = zh
          ? ('已超期 ' + st.overdue_days + ' 天（原定 ' + st.target_date + '）')
          : ('Overdue ' + st.overdue_days + 'd (target ' + st.target_date + ')');
      } else if (st.is_due_today) {
        timingTitle = zh
          ? ('就是今天（' + st.target_date + '）到期')
          : ('Due today (' + st.target_date + ')');
      } else if (st.days_remaining != null && st.days_remaining > 0) {
        if (isHoldLike || isBg) {
          timingTitle = zh
            ? ('目标复盘日 ' + st.target_date + '（还有 ' + st.days_remaining + ' 天）')
            : ('Review date ' + st.target_date + ' (in ' + st.days_remaining + 'd)');
        } else {
          timingTitle = zh
            ? ('计划 ' + st.target_date + ' 前完成（还有 ' + st.days_remaining + ' 天）')
            : ('Target by ' + st.target_date + ' (in ' + st.days_remaining + 'd)');
        }
      } else {
        timingTitle = zh ? ('目标日期 ' + st.target_date) : ('Target ' + st.target_date);
      }
      if (isCooldown && nextSafe) {
        timingHint = zh
          ? ('SEO 冷却至 ' + nextSafe + '（修 Bug 静默热修不受限）')
          : ('SEO cooldown until ' + nextSafe + ' (silent bugfixes exempt)');
      }
    } else {
      timingTitle = zh ? '暂未设定日期' : 'No target date set';
      if (isCooldown && nextSafe) {
        timingHint = zh
          ? ('SEO 冷却至 ' + nextSafe + '（修 Bug 静默热修不受限）')
          : ('SEO cooldown until ' + nextSafe + ' (silent bugfixes exempt)');
      }
    }

    // 4. Honest progress fallback when actual_result / effect_summary is empty
    var honestFallback;
    if (st.status === 'achieved') {
      honestFallback = zh ? '已完成验收。' : 'Completed and verified.';
    } else if (st.status === 'skipped') {
      honestFallback = zh ? '已跳过此步骤。' : 'Skipped.';
    } else if (st.status === 'blocked') {
      honestFallback = zh ? '当前受阻，尚未推进完成，需要你或 Agent 介入解除卡点。' : 'Currently blocked — requires intervention to unblock.';
    } else if (st.status === 'missed') {
      honestFallback = zh ? '未达到预期指标，待复盘后调整下一步方案。' : 'Missed target — awaiting review to adjust plan.';
    } else if (isBg) {
      honestFallback = zh
        ? '后台按日常节奏自动执行中，暂无人工干预需求，到期后看数据复盘。'
        : 'Running automatically on daily schedule — no manual action needed until review date.';
    } else if (isHoldLike) {
      honestFallback = zh
        ? '等待观察窗口到期，期间保持静默不改页面。'
        : 'Waiting for observation window to finish — keeping site quiet with no page edits.';
    } else if (st.horizon === 'now') {
      honestFallback = zh
        ? '已列入当前重点，尚未开始执行本次修复（需要安排 Agent 动手或由你确认启动）。'
        : 'Marked as current priority — execution has not started yet (assign an Agent or confirm to begin).';
    } else {
      honestFallback = zh
        ? '暂未启动，等当前优先项完成后按顺序推进。'
        : 'Not started yet — queued to begin once current priorities finish.';
    }

    return {
      action: action,
      owner: owner,
      timing: { title: timingTitle, hint: timingHint },
      honestFallback: honestFallback,
    };
  }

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
  function horizonMeta(id) {
    return HORIZON_MAP[id] || HORIZON_MAP.next;
  }
  function seoImpactMeta(id) {
    return SEO_IMPACT_MAP[id] || SEO_IMPACT_MAP.positive;
  }
  function seoPolicyMeta(id) {
    return SEO_POLICY_MAP[id] || SEO_POLICY_MAP.growth;
  }
  function deployPipelineLabel(id) {
    var p = DEPLOY_PIPELINE_MAP[id || ''];
    if (!p) return id || '';
    return isZh() ? p.zh : p.en;
  }
  function revActionMeta(action) {
    var m = REVISION_ACTION_META[action] || REVISION_ACTION_META.step_updated;
    return { icon: m.icon, label: isZh() ? m.zh : m.label, cls: m.cls };
  }

  function isSafeHref(url) {
    if (!url || typeof url !== 'string') return false;
    var s = url.trim();
    return /^https?:\/\/\S+$/i.test(s) || /^\/[^\s]*$/.test(s);
  }

  function shortRepoLabel(url) {
    if (!url) return '';
    try {
      var u = new URL(url);
      var parts = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
      if (u.hostname.toLowerCase().indexOf('github.com') >= 0 && parts.length >= 2) {
        return parts[0] + '/' + parts[1];
      }
      return (u.hostname + (parts.length ? '/' + parts.slice(0, 2).join('/') : '')).replace(/^www\./, '');
    } catch (e) {
      return url.replace(/^https?:\/\//i, '').slice(0, 42);
    }
  }

  function shortRepoName(url) {
    var lbl = shortRepoLabel(url);
    var parts = lbl.split('/');
    return parts.length >= 2 ? parts[parts.length - 1] : lbl;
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

  function loadRailCollapsedPref() {
    try {
      // Heavy sticky right rail stays collapsed by default in human mode unless explicitly opened.
      return localStorage.getItem(RAIL_COLLAPSED_KEY) !== '0';
    } catch (e) {
      return true;
    }
  }
  function saveRailCollapsedPref(val) {
    try {
      localStorage.setItem(RAIL_COLLAPSED_KEY, val ? '1' : '0');
    } catch (e) { /* ignore */ }
  }

  function syncRailBodyState() {
    if (typeof document === 'undefined') return;
    document.body.classList.toggle('rm-rail-collapsed', state.railCollapsed);
    var reopen = document.getElementById('roadmapRailReopen');
    if (reopen) {
      reopen.hidden = !state.railCollapsed || state.activeSection === 'roadmap';
    }
  }

  function fmtDate(ms) {
    if (!ms || !Number.isFinite(Number(ms))) return '';
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return '';
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function fmtShortMd(ymd) {
    if (!ymd || typeof ymd !== 'string') return '';
    return ymd.length >= 10 ? ymd.slice(5, 10).replace('-', '/') : ymd;
  }

  function fmtDateTime(ms) {
    if (!ms || !Number.isFinite(Number(ms))) return '–';
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return '–';
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
      + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function fmtNum(n) {
    return n == null ? '–' : Number(n).toLocaleString('en-US');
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
    if (!state.loading) {
      await fetchRoadmap(true);
    }
  }

  async function fetchRoadmap(silent) {
    if (!C) return;
    if (!silent) {
      state.loading = true;
      state.error = '';
      renderAll();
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
      renderAll();
    }
  }

  // ── Shared Pill & Telemetry Builders ────────────────────────────────────
  function cadenceBadgeInfo(cadence) {
    var c = cadence || {};
    var st = c.cadence_status || 'ready';
    var r7 = Number(c.releases_7d || 0);
    var rem = Number(c.cooldown_remaining_days || 0);
    if (st === 'frozen') {
      var isParked = c.seo_policy === 'parked';
      return {
        cls: 'cad-frozen',
        icon: isParked ? '💤' : '🔒',
        short: isParked ? (isZh() ? '挂机静默' : 'Parked') : (isZh() ? '沙盒封板' : 'Frozen'),
        full: isParked ? (isZh() ? '挂机静默 · 暂停发版' : 'Parked · Releases paused') : (isZh() ? '沙盒封板 · 禁止发版' : 'Sandbox Freeze'),
      };
    }
    if (st === 'p0_only') {
      return {
        cls: 'cad-p0',
        icon: '🛡️',
        short: isZh() ? '现金牛仅P0' : 'P0 Only',
        full: isZh() ? '现金牛保护 · 仅 P0 修复' : 'Cashcow Guard · P0 Only',
      };
    }
    if (st === 'burst_warning') {
      return {
        cls: 'cad-burst',
        icon: '⚠️',
        short: isZh() ? ('7日高频 ' + r7 + '次') : ('Burst ' + r7 + '/7d'),
        full: isZh() ? ('7日高频预警 · 已发 ' + r7 + ' 次') : ('7d Burst Warning (' + r7 + ' releases)'),
      };
    }
    if (st === 'cooldown') {
      return {
        cls: 'cad-cooldown',
        icon: '⏳',
        short: isZh() ? ('冷却剩' + rem + '天') : ('Cooldown ' + rem + 'd'),
        full: isZh() ? ('冷却期 · 剩 ' + rem + ' 天') : ('Cooldown · ' + rem + 'd left'),
      };
    }
    return {
      cls: 'cad-ready',
      icon: '🟢',
      short: isZh() ? ('可发版 · 7日' + r7 + '次') : ('Ready · ' + r7 + '/7d'),
      full: isZh() ? ('可安全发版 · 7日' + r7 + '次') : ('Safe to release · ' + r7 + ' in 7d'),
    };
  }

  function buildCadencePillHtml(cadence, compact) {
    var info = cadenceBadgeInfo(cadence);
    return '<span class="rm-cad-pill ' + info.cls + '">'
      + '<span class="rm-cad-ico" aria-hidden="true">' + info.icon + '</span>'
      + '<span>' + esc(compact ? info.short : info.full) + '</span>'
      + '</span>';
  }

  function buildUvDeltaPillHtml(effect) {
    var ef = effect || {};
    var uv7 = Number(ef.uv_clean_7d || 0);
    var delta = ef.uv_delta_pct;
    if (delta === null || delta === undefined) {
      return '<span class="rm-delta-pill flat" title="' + te('Clean UV in last 7 days') + '">7d UV ' + fmtNum(uv7) + '</span>';
    }
    var sign = delta > 0 ? '+' : '';
    var cls = delta > 0 ? 'up' : (delta < 0 ? 'down' : 'flat');
    return '<span class="rm-delta-pill ' + cls + '" title="' + esc((isZh() ? '近7日净UV ' : '7d clean UV ') + fmtNum(uv7) + ' vs ' + fmtNum(ef.uv_clean_prev_7d || 0)) + '">'
      + 'UV ' + sign + delta + '%</span>';
  }

  function buildHorizonPillHtml(horizon, compact) {
    var h = horizonMeta(horizon);
    var txt = compact ? (isZh() ? h.shortZh : h.shortEn) : (isZh() ? h.zh : h.en);
    return '<span class="rm-hz-pill ' + h.cls + '">' + h.icon + ' ' + esc(txt) + '</span>';
  }

  function buildSeoImpactPillHtml(seoImpact, compact) {
    var s = seoImpactMeta(seoImpact);
    var txt = compact ? (isZh() ? s.shortZh : s.shortEn) : (isZh() ? s.zh : s.en);
    return '<span class="rm-seo-pill ' + s.cls + '">' + s.icon + ' ' + esc(txt) + '</span>';
  }

  function buildDueBadgeHtml(step, compact) {
    if (step.status === 'achieved' || step.status === 'partial') {
      var doneDay = step.achieved_at ? fmtDate(step.achieved_at) : '';
      var doneText = compact
        ? (step.status === 'achieved' ? (isZh() ? '已达成' : 'Done') : (isZh() ? '部分达成' : 'Partial'))
        : (doneDay
            ? (isZh() ? ('已于 ' + doneDay + ' 达成') : ('Achieved ' + doneDay))
            : (step.status === 'achieved' ? (isZh() ? '已达成' : 'Achieved') : (isZh() ? '部分达成' : 'Partially achieved')));
      var cls = step.status === 'achieved' ? 'rm-due-good' : 'rm-due-warn';
      return '<span class="rm-due-pill ' + cls + '">' + esc(doneText) + '</span>';
    }
    if (step.status === 'skipped') {
      return '<span class="rm-due-pill rm-due-muted">' + esc(isZh() ? '已跳过' : 'Skipped') + '</span>';
    }
    if (!step.target_date) {
      return compact ? '' : '<span class="rm-due-pill rm-due-muted">' + esc(isZh() ? '未设日期' : 'No date') + '</span>';
    }
    if (step.is_overdue) {
      var odText = isZh()
        ? ((compact ? '超期' : '已超期 ') + step.overdue_days + (compact ? 'd' : ' 天'))
        : ('Overdue ' + step.overdue_days + 'd');
      return '<span class="rm-due-pill rm-due-bad">⚠ ' + esc(odText) + '</span>';
    }
    if (step.is_due_today) {
      return '<span class="rm-due-pill rm-due-warn">⏰ ' + esc(isZh() ? '今日到期' : 'Due today') + '</span>';
    }
    if (step.days_remaining != null && step.days_remaining > 0) {
      var remCls = step.days_remaining <= 3 ? 'rm-due-warn' : 'rm-due-info';
      var remText = isZh()
        ? ((compact ? '剩' : '剩余 ') + step.days_remaining + (compact ? 'd' : ' 天'))
        : (step.days_remaining + 'd left');
      return '<span class="rm-due-pill ' + remCls + '">' + esc(remText) + '</span>';
    }
    return '';
  }

  function buildEvidenceChipsHtml(refs) {
    if (!Array.isArray(refs) || !refs.length) return '';
    return '<div class="rm-ev-list">'
      + refs.map(function (ref) {
          var meta = EVIDENCE_TYPE_MAP[ref.type] || EVIDENCE_TYPE_MAP.ref;
          var typeTag = '<span class="rm-ev-type">' + meta.icon + ' ' + esc(isZh() ? meta.zh : meta.en) + '</span>';
          var detail = ref.detail ? '<span class="rm-ev-detail">' + esc(ref.detail) + '</span>' : '';
          if (ref.url && isSafeHref(ref.url)) {
            var isExt = /^https?:\/\//i.test(ref.url);
            return '<a class="rm-ev-chip is-link" href="' + esc(ref.url) + '"'
              + (isExt ? ' target="_blank" rel="noopener noreferrer"' : '') + '>'
              + typeTag + '<span class="rm-ev-lbl">' + esc(ref.label) + '</span>' + detail + '<span class="rm-ev-ext" aria-hidden="true">↗</span></a>';
          }
          return '<span class="rm-ev-chip">' + typeTag + '<span class="rm-ev-lbl">' + esc(ref.label) + '</span>' + detail + '</span>';
        }).join('')
      + '</div>';
  }

  function stepNodeIconHtml(step, compact) {
    if (step.status === 'achieved') {
      var sz = compact ? 11 : 14;
      return '<svg viewBox="0 0 16 16" width="' + sz + '" height="' + sz + '" fill="none" aria-hidden="true"><path d="M3.2 8.4l3.1 3.2L12.8 4.8" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    if (step.status === 'partial') return '<span aria-hidden="true">◐</span>';
    if (step.status === 'missed') return '<span aria-hidden="true">!</span>';
    if (step.status === 'blocked') return '<span aria-hidden="true">⊘</span>';
    if (step.status === 'skipped') return '<span aria-hidden="true">–</span>';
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

  function buildScientificDrawerHtml(step, compact) {
    var refs = Array.isArray(step.evidence_refs) ? step.evidence_refs : [];
    var hasRationale = Boolean(step.rationale && step.rationale.trim());
    var hasVerify = Boolean(step.verification_plan && step.verification_plan.trim());
    var hasFallback = Boolean(step.fallback_plan && step.fallback_plan.trim());
    var hasBaseline = Boolean(step.baseline_snapshot && step.baseline_snapshot.trim());
    var hasEffect = Boolean(step.effect_summary && step.effect_summary.trim());
    var hasActual = Boolean(step.actual_result && step.actual_result.trim());
    var hasDesc = Boolean(step.description && step.description.trim());
    var memoLinkHtml = step.linked_memo_id
      ? '<button type="button" class="rm-memo-link" data-rm-open-memo="' + esc(step.linked_memo_id) + '" title="' + te('Jump to linked release memo') + '">📝 '
        + esc(step.linked_memo_title || step.linked_memo_id) + ' →</button>'
      : '';

    var rationaleBody = '';
    if (hasRationale) {
      rationaleBody += '<div class="rm-loop-md memo-md">' + renderMarkdownSafe(step.rationale) + '</div>';
    } else if (hasDesc && !refs.length) {
      rationaleBody += '<div class="rm-loop-md memo-md">' + renderMarkdownSafe(step.description) + '</div>';
    } else {
      rationaleBody += '<div class="rm-loop-empty">' + te('No rationale recorded yet — click Edit to document why this step matters.') + '</div>';
    }
    if (refs.length) rationaleBody += buildEvidenceChipsHtml(refs);
    if (step.source || step.assigned_agent) {
      rationaleBody += '<div class="rm-loop-meta">'
        + (step.source ? '<span class="rm-source-tag">📌 ' + esc(step.source) + '</span>' : '')
        + (step.assigned_agent ? '<span class="rm-agent-tag">🤖 ' + esc(step.assigned_agent) + '</span>' : '')
        + '</div>';
    }

    var verifyBody = hasVerify
      ? '<div class="rm-loop-md memo-md">' + renderMarkdownSafe(step.verification_plan) + '</div>'
      : '<div class="rm-loop-empty">' + te('Not specified yet — define pre-deploy checks & post-release observation window.') + '</div>';

    var targetBody = step.target_metric
      ? '<div class="rm-loop-txt">' + esc(step.target_metric) + '</div>'
      : '<div class="rm-loop-empty">' + te('Not specified') + '</div>';

    var fallbackBody = hasFallback
      ? '<div class="rm-loop-md memo-md">' + renderMarkdownSafe(step.fallback_plan) + '</div>'
      : '<div class="rm-loop-empty">' + te('No fallback plan defined yet.') + '</div>';

    var effectBlock = '';
    if (hasBaseline || hasEffect || hasActual || memoLinkHtml) {
      effectBlock = '<div class="rm-loop-block is-effect">'
        + '  <div class="rm-loop-k">📊 ' + te('Baseline & Post-Release Effect') + '</div>'
        + '  <div class="rm-eff-compare' + (compact ? ' is-stack' : '') + '">'
        + '    <div class="rm-eff-col">'
        + '      <div class="rm-eff-sub">' + te('Baseline Snapshot') + '</div>'
        + '      <div class="rm-eff-val">' + (hasBaseline ? esc(step.baseline_snapshot) : '<span class="muted">–</span>') + '</div>'
        + '    </div>'
        + '    <div class="rm-eff-arrow" aria-hidden="true">' + (compact ? '↓' : '→') + '</div>'
        + '    <div class="rm-eff-col">'
        + '      <div class="rm-eff-sub">' + te('Effect / Actual Result') + '</div>'
        + '      <div class="rm-eff-val">'
        + (hasEffect ? '<div>' + esc(step.effect_summary) + '</div>' : '')
        + (hasActual ? '<div class="rm-eff-actual">' + esc(step.actual_result) + '</div>' : '')
        + (!hasEffect && !hasActual ? '<span class="muted">' + te('Pending verification check-in') + '</span>' : '')
        + memoLinkHtml
        + '      </div>'
        + '    </div>'
        + '  </div>'
        + '</div>';
    }

    // Show deliverables separately if description exists AND was not already used as rationale fallback
    var delivBlock = '';
    if (hasDesc && (hasRationale || refs.length > 0)) {
      delivBlock = '<div class="rm-loop-block is-deliv">'
        + '  <div class="rm-loop-k">📋 ' + te('Deliverables & Scope') + '</div>'
        + '  <div class="rm-loop-md memo-md">' + renderMarkdownSafe(step.description) + '</div>'
        + '</div>';
    }

    return '<div class="rm-loop-drawer' + (compact ? ' is-rail' : '') + '">'
      + '  <div class="rm-loop-grid">'
      + '    <div class="rm-loop-block">'
      + '      <div class="rm-loop-k">📌 ' + te('Why (Rationale & Evidence)') + '</div>'
      + '      ' + rationaleBody
      + '    </div>'
      + '    <div class="rm-loop-block">'
      + '      <div class="rm-loop-k">🧪 ' + te('Verification Plan') + '</div>'
      + '      ' + verifyBody
      + '    </div>'
      + '    <div class="rm-loop-block">'
      + '      <div class="rm-loop-k">🎯 ' + te('Success Signal') + '</div>'
      + '      ' + targetBody
      + '    </div>'
      + '    <div class="rm-loop-block">'
      + '      <div class="rm-loop-k">🔁 ' + te('Fallback Follow-up') + '</div>'
      + '      ' + fallbackBody
      + '    </div>'
      + '  </div>'
      + '  ' + effectBlock
      + '  ' + delivBlock
      + '</div>';
  }

  function stepDrawerHintTags(step) {
    var tags = [];
    if (step.rationale && step.rationale.trim()) tags.push(isZh() ? '依据' : 'Why');
    if (Array.isArray(step.evidence_refs) && step.evidence_refs.length) {
      tags.push(isZh() ? (step.evidence_refs.length + '条证据') : (step.evidence_refs.length + ' refs'));
    }
    if (step.verification_plan && step.verification_plan.trim()) tags.push(isZh() ? '验证' : 'Verify');
    if (step.fallback_plan && step.fallback_plan.trim()) tags.push(isZh() ? '预案' : 'Fallback');
    if ((step.baseline_snapshot && step.baseline_snapshot.trim()) || (step.effect_summary && step.effect_summary.trim())) {
      tags.push(isZh() ? '效果' : 'Effect');
    }
    return tags;
  }

  function matchesFilter(step) {
    var f = state.filter;
    if (f === 'all') return true;
    if (f === 'now' || f === 'next' || f === 'later' || f === 'hold') {
      return (step.horizon || 'next') === f;
    }
    if (f === 'achieved') return step.status === 'achieved';
    if (f === 'attention') {
      return step.is_overdue || step.status === 'missed' || step.status === 'blocked' || step.status === 'partial';
    }
    return true;
  }

  function matchesRailFilter(step) {
    var f = state.railFilter;
    if (f === 'all') return true;
    if (f === 'now') return (step.horizon || 'next') === 'now';
    if (f === 'active') return step.status === 'in_progress' || step.status === 'blocked' || step.status === 'partial';
    if (f === 'achieved') return step.status === 'achieved';
    return true;
  }

  // ── v2 Agent Prompt Generator ───────────────────────────────────────────
  function buildAgentPrompt(step) {
    var d = state.data;
    if (!d) return '';
    var site = d.site || {};
    var profile = d.profile || {};
    var cadence = d.cadence || {};
    var eff = cadence.effect_7d || {};
    var steps = d.steps || [];
    var domain = (site.domains && site.domains[0]) || C.getPrimaryDomain();
    var hz = horizonMeta(step.horizon);
    var si = seoImpactMeta(step.seo_impact);
    var cadInfo = cadenceBadgeInfo(cadence);
    var refs = Array.isArray(step.evidence_refs) ? step.evidence_refs : [];
    var lines = [];

    if (isZh()) {
      lines.push('# 网站统一路线图 v2 执行任务（Single Source of Truth）');
      lines.push('');
      lines.push('## 一、站点、独立仓库与唯一上线护栏');
      lines.push('- **站点名称**: ' + (site.name || C.site) + '（`site_id: ' + C.site + '` · 主域名: ' + domain + '）');
      lines.push('- **Plan 版本**: v' + (profile.plan_version || 1) + ' · **统筹 Agent**: ' + (profile.owner_agent || '云端管家'));
      lines.push('- **独立 GitHub 仓库**: ' + (profile.repo_url || '⚠️ 未绑定（动手前先核实独立仓库并回填 Profile）'));
      lines.push('- **唯一上线主分支**: `' + (profile.default_branch || 'main') + '` · **唯一上线通道**: ' + (deployPipelineLabel(profile.deploy_pipeline) || '未指定'));
      if (profile.deploy_verify_cmd) lines.push('- **发布前强制校验命令**: `' + profile.deploy_verify_cmd + '`');
      lines.push('- **防覆盖铁律**: 严禁跳过独立仓库主分支直推线上，杜绝 Mac 与云端双端覆盖。');
      if (profile.core_positioning) lines.push('- **核心定位（严禁跑偏）**: ' + profile.core_positioning);
      if (profile.north_star_goal) lines.push('- **北极星目标**: ' + profile.north_star_goal);
      lines.push('');
      lines.push('## 二、SEO 发版节奏与安全护栏');
      lines.push('- **当前节奏状态**: ' + cadInfo.icon + ' ' + cadInfo.full);
      lines.push('- **SEO 护栏档位**: ' + seoPolicyMeta(profile.seo_policy).zh + ' · **最小发版间隔**: ' + (profile.min_release_interval_days ?? 7) + ' 天');
      lines.push('- **近 7 / 30 天发版**: ' + (cadence.releases_7d || 0) + ' 次 / ' + (cadence.releases_30d || 0) + ' 次'
        + (cadence.next_safe_release_date ? ' · **下次安全发版日**: ' + cadence.next_safe_release_date : ''));
      lines.push('- **近 7 天真实流量对比**: 净 UV ' + fmtNum(eff.uv_clean_7d || 0) + '（前 7 天 ' + fmtNum(eff.uv_clean_prev_7d || 0)
        + (eff.uv_delta_pct != null ? '，' + (eff.uv_delta_pct > 0 ? '+' : '') + eff.uv_delta_pct + '%' : '') + '）· JS 报错 ' + (eff.errors_7d || 0) + '（前 7 天 ' + (eff.errors_prev_7d || 0) + '）');
      if (profile.release_policy_note) lines.push('- **节奏补充说明**: ' + profile.release_policy_note);
      lines.push('');
      lines.push('## 三、当前指派步骤：Step ' + String(step.step_order).padStart(2, '0') + ' — ' + step.title);
      lines.push('- **step_id**: `' + step.id + '` · **时机**: ' + hz.icon + ' ' + hz.zh + ' (`' + hz.id + '`) · **SEO 评估**: ' + si.icon + ' ' + si.zh + ' (`' + si.id + '`)');
      if (step.phase) lines.push('- **阶段**: ' + step.phase + ' · **分类**: ' + catLabel(step.category) + ' · **状态**: ' + statusLabel(step.status));
      if (step.target_date) lines.push('- **📅 目标时间节点**: ' + step.target_date);
      if (step.target_metric) lines.push('- **🎯 达标信号**: ' + step.target_metric);
      if (step.baseline_snapshot) lines.push('- **📊 基线快照**: ' + step.baseline_snapshot);
      if (step.rationale) {
        lines.push('');
        lines.push('### 📌 为什么要做（依据与逻辑）');
        lines.push(step.rationale);
      }
      if (refs.length) {
        lines.push('');
        lines.push('### 📎 支撑证据');
        refs.forEach(function (r) {
          lines.push('- [' + r.type + '] ' + r.label + (r.detail ? ' — ' + r.detail : '') + (r.url ? ' (' + r.url + ')' : ''));
        });
      }
      if (step.verification_plan) {
        lines.push('');
        lines.push('### 🧪 验证方式');
        lines.push(step.verification_plan);
      }
      if (step.fallback_plan) {
        lines.push('');
        lines.push('### 🔁 不达标跟进预案');
        lines.push(step.fallback_plan);
      }
      if (step.description) {
        lines.push('');
        lines.push('### 📋 详细交付范围');
        lines.push(step.description);
      }
      lines.push('');
      lines.push('## 四、完整主线上下文（按顺序，勿越界临时加戏）');
      steps.forEach(function (st) {
        var mark = st.id === step.id ? ' 👈 [本次执行]' : '';
        var shz = horizonMeta(st.horizon);
        lines.push(st.step_order + '. [' + shz.shortZh + '/' + st.status + '] ' + st.title + (st.target_date ? ' (截止 ' + st.target_date + ')' : '') + mark);
      });
      lines.push('');
      lines.push('## 五、执行与闭环回写纪律（必须完成）');
      lines.push('1. 动站前先查 `list_site_memos(site_id="' + C.site + '", entry_type="all")` 与 `get_site_roadmap(site_id="' + C.site + '")`，确认未触发冷却期/封板护栏。');
      lines.push('2. 开始执行时调用 `update_roadmap_step(site_id="' + C.site + '", step_id="' + step.id + '", status="in_progress", reason="开始执行该步骤")`；变更必须零伤或正向优化 Google SEO。');
      lines.push('3. 上线并完成实体验收后，先调用 `create_site_memo(site_id="' + C.site + '", entry_type="log", category="release", ...)` 记录发版备忘录，拿到 `memo_id`。');
      lines.push('4. 再调用 `update_roadmap_step(site_id="' + C.site + '", step_id="' + step.id + '", status="achieved", actual_result="实测结果", effect_summary="相对基线的发布效果", linked_memo_id="<memo_id>", reason="完成上线验收")` 完成闭环。');
    } else {
      lines.push('# Site Roadmap v2 Execution Directive (Single Source of Truth)');
      lines.push('');
      lines.push('## 1. Site, Repository & Single-Source Deploy Guardrails');
      lines.push('- **Site**: ' + (site.name || C.site) + ' (`' + C.site + '`, ' + domain + ')');
      lines.push('- **Plan Version**: v' + (profile.plan_version || 1) + ' · **Owner Agent**: ' + (profile.owner_agent || '云端管家'));
      lines.push('- **GitHub Repo**: ' + (profile.repo_url || 'Unbound (verify & bind in roadmap profile before deploy)'));
      lines.push('- **Default Branch**: `' + (profile.default_branch || 'main') + '` · **Deploy Pipeline**: ' + (deployPipelineLabel(profile.deploy_pipeline) || 'Unspecified'));
      if (profile.deploy_verify_cmd) lines.push('- **Pre-Deploy Verify Command**: `' + profile.deploy_verify_cmd + '`');
      if (profile.core_positioning) lines.push('- **Core Positioning (Do Not Drift)**: ' + profile.core_positioning);
      if (profile.north_star_goal) lines.push('- **North Star Goal**: ' + profile.north_star_goal);
      lines.push('');
      lines.push('## 2. SEO Cadence & Safety Guardrail');
      lines.push('- **Cadence Status**: ' + cadInfo.icon + ' ' + cadInfo.full);
      lines.push('- **SEO Policy**: ' + seoPolicyMeta(profile.seo_policy).en + ' · **Min Interval**: ' + (profile.min_release_interval_days ?? 7) + 'd');
      lines.push('- **Releases (7d / 30d)**: ' + (cadence.releases_7d || 0) + ' / ' + (cadence.releases_30d || 0)
        + (cadence.next_safe_release_date ? ' · **Next Safe Date**: ' + cadence.next_safe_release_date : ''));
      lines.push('- **7d Effect**: Clean UV ' + fmtNum(eff.uv_clean_7d || 0) + ' vs ' + fmtNum(eff.uv_clean_prev_7d || 0)
        + (eff.uv_delta_pct != null ? ' (' + (eff.uv_delta_pct > 0 ? '+' : '') + eff.uv_delta_pct + '%)' : '') + ' · JS Errors ' + (eff.errors_7d || 0) + ' vs ' + (eff.errors_prev_7d || 0));
      if (profile.release_policy_note) lines.push('- **Policy Note**: ' + profile.release_policy_note);
      lines.push('');
      lines.push('## 3. Assigned Milestone: Step ' + String(step.step_order).padStart(2, '0') + ' — ' + step.title);
      lines.push('- **step_id**: `' + step.id + '` · **Horizon**: ' + hz.en + ' (`' + hz.id + '`) · **SEO Impact**: ' + si.en + ' (`' + si.id + '`)');
      if (step.target_date) lines.push('- **Target Date**: ' + step.target_date);
      if (step.target_metric) lines.push('- **Success Signal**: ' + step.target_metric);
      if (step.baseline_snapshot) lines.push('- **Baseline Snapshot**: ' + step.baseline_snapshot);
      if (step.rationale) { lines.push('', '### Why (Rationale)', step.rationale); }
      if (refs.length) {
        lines.push('', '### Evidence References');
        refs.forEach(function (r) {
          lines.push('- [' + r.type + '] ' + r.label + (r.detail ? ' — ' + r.detail : '') + (r.url ? ' (' + r.url + ')' : ''));
        });
      }
      if (step.verification_plan) { lines.push('', '### Verification Plan', step.verification_plan); }
      if (step.fallback_plan) { lines.push('', '### Fallback Follow-up Plan', step.fallback_plan); }
      if (step.description) { lines.push('', '### Deliverables', step.description); }
      lines.push('');
      lines.push('## 4. Required MCP Closure');
      lines.push('1. Check `list_site_memos` and `get_site_roadmap` first; respect SEO cooldown/freeze policies.');
      lines.push('2. Mark in progress via `update_roadmap_step(site_id="' + C.site + '", step_id="' + step.id + '", status="in_progress", reason="Started execution")`.');
      lines.push('3. After deploy & live verification, log a release memo via `create_site_memo` and close via `update_roadmap_step(..., status="achieved", actual_result="...", effect_summary="...", linked_memo_id="<memo_id>")`.');
    }
    return lines.join('\n');
  }

  // ── Render Orchestrator ─────────────────────────────────────────────────
  function renderAll() {
    syncRailBodyState();
    renderDesktopRail();
    renderMobileBar();
    renderFullView();
  }

  // ── Surface 1: Optional Calm Desktop Right Rail (collapsed by default) ──
  function renderDesktopRail() {
    var inner = document.getElementById('roadmapRailInner');
    if (!inner) return;

    if (state.loading && !state.loadedOnce) {
      inner.innerHTML = '<div class="rm-rail-head"><span class="rm-rail-title">' + te('Roadmap') + '</span></div>'
        + '<p class="loading" style="margin:12px 0">' + te('loading…') + '</p>';
      return;
    }

    if (state.error && !state.data) {
      inner.innerHTML = '<div class="rm-rail-head"><span class="rm-rail-title">' + te('Roadmap') + '</span></div>'
        + '<div class="rm-rail-empty"><span class="muted">' + esc(state.error) + '</span>'
        + '<button type="button" class="btn sm" id="rmRailRetry">' + te('Retry') + '</button></div>';
      var rRetry = inner.querySelector('#rmRailRetry');
      if (rRetry) rRetry.addEventListener('click', function () { fetchRoadmap(false); });
      return;
    }

    var d = state.data;
    if (!d) return;
    var profile = d.profile || {};
    var stats = d.stats || {};
    var steps = d.steps || [];
    var pct = Math.max(0, Math.min(100, Number(stats.completion_pct || 0)));

    var listHtml = '';
    if (!steps.length) {
      listHtml = '<div class="rm-rail-empty">'
        + '<div class="rm-rail-empty-t">' + te('No roadmap milestones yet') + '</div>'
        + '<button type="button" class="btn sm primary" id="rmRailEmptyAdd">＋ ' + te('Add Step') + '</button>'
        + '</div>';
    } else {
      listHtml = '<ol class="rm-rail-list">'
        + steps.map(function (step, idx) {
            var isLast = idx === steps.length - 1;
            var meta = humanStepMeta(step, d.site);
            var isOpen = !!state.expandedRailIds[step.id];
            var dateStr = step.target_date ? fmtShortMd(step.target_date) : '';
            var decision = describeStepDecision(step, d.site, profile, d.cadence);
            var whyText = (step.rationale && step.rationale.trim()) || (step.description && step.description.trim()) || '';
            var descText = (step.description && step.description.trim()) || '';
            var showPlan = Boolean(descText && step.rationale && step.rationale.trim() && descText !== step.rationale.trim());
            var progressText = (step.effect_summary && step.effect_summary.trim())
              || (step.actual_result && step.actual_result.trim())
              || decision.honestFallback;
            var expandedBody = '';
            if (isOpen) {
              expandedBody = '<div class="rm-rs-drawer">'
                + '<div class="rm-dec-bar is-rail">'
                + '  <div class="rm-dec-cell is-' + decision.action.tone + '"><div class="rm-dec-k">' + te('Act or wait') + '</div><div class="rm-dec-v">' + esc(decision.action.title) + '</div></div>'
                + '  <div class="rm-dec-cell"><div class="rm-dec-k">' + te('Who owns it') + '</div><div class="rm-dec-v">' + esc(decision.owner.title) + '</div></div>'
                + '  <div class="rm-dec-cell"><div class="rm-dec-k">' + te('When / review') + '</div><div class="rm-dec-v">' + esc(decision.timing.title) + '</div></div>'
                + '</div>'
                + '<div class="rm-hum-kv"><div class="rm-hum-kv-k">' + te('Why this step') + '</div>'
                + (whyText ? '<div class="rm-hum-kv-v">' + esc(whyText) + '</div>' : '<div class="rm-hum-kv-v is-muted">' + te('No rationale written yet.') + '</div>')
                + '</div>'
                + (showPlan ? '<div class="rm-hum-kv"><div class="rm-hum-kv-k">' + te('What is planned') + '</div><div class="rm-hum-kv-v">' + esc(descText) + '</div></div>' : '')
                + '<div class="rm-hum-kv"><div class="rm-hum-kv-k">' + te('Success criteria') + '</div>'
                + (step.target_metric ? '<div class="rm-hum-kv-v">' + esc(step.target_metric) + '</div>' : '<div class="rm-hum-kv-v is-muted">' + te('No success criteria set yet.') + '</div>')
                + '</div>'
                + '<div class="rm-hum-kv"><div class="rm-hum-kv-k">' + te('Where we are now') + '</div>'
                + '<div class="rm-hum-kv-v">' + esc(progressText) + '</div>'
                + '</div>'
                + '<div class="rm-rs-acts">'
                + '  <button type="button" class="btn sm" data-rm-checkin="' + esc(step.id) + '">' + te('Update Progress') + '</button>'
                + '  <button type="button" class="btn sm" data-rm-edit="' + esc(step.id) + '">' + te('Edit') + '</button>'
                + '</div>'
                + '</div>';
            }

            return '<li class="rm-rs-item is-' + meta.kind + (isOpen ? ' is-open' : '') + '" data-rail-step="' + esc(step.id) + '">'
              + '  <div class="rm-rs-track" aria-hidden="true">'
              + '    <div class="rm-hum-step-dot is-' + meta.kind + '">' + stepDotInner(meta.kind) + '</div>'
              + '    <div class="rm-rs-line ' + (isLast ? 'is-hidden' : (step.status === 'achieved' ? 'is-achieved' : 'is-planned')) + '"></div>'
              + '  </div>'
              + '  <div class="rm-rs-body">'
              + '    <button type="button" class="rm-rs-head" data-rail-toggle="' + esc(step.id) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '">'
              + '      <div class="rm-rs-badges">'
              + '        <span class="rm-rs-num">' + String(step.step_order).padStart(2, '0') + '</span>'
              + '        <span class="rm-hum-step-status is-' + meta.kind + '">' + esc(meta.label) + '</span>'
              + (dateStr ? '<span class="rm-rs-date">' + esc(dateStr) + '</span>' : '')
              + '      </div>'
              + '      <div class="rm-rs-title">' + esc(step.title) + '</div>'
              + '    </button>'
              + '    ' + expandedBody
              + '  </div>'
              + '</li>';
          }).join('')
        + '</ol>';
    }

    inner.innerHTML = ''
      + '<div class="rm-rail-head">'
      + '  <div class="rm-rail-title-wrap">'
      + '    <span class="rm-rail-title">' + te('Roadmap') + '</span>'
      + '  </div>'
      + '  <div class="rm-rail-head-acts">'
      + '    <button type="button" class="rm-ghost-btn" id="rmRailFullBtn">' + te('View full site plan') + ' →</button>'
      + '    <button type="button" class="rm-ghost-ico" id="rmRailCollapseBtn" title="' + te('Collapse sidebar') + '" aria-label="' + te('Collapse sidebar') + '">›|</button>'
      + '  </div>'
      + '</div>'
      + '<div class="rm-rail-telemetry">'
      + (profile.north_star_goal ? '<div class="rm-rail-goal">' + esc(profile.north_star_goal) + '</div>' : '')
      + '  <div class="rm-rail-prog">'
      + '    <div class="rm-rail-prog-track"><i style="width:' + pct + '%"></i></div>'
      + '    <div class="rm-rail-prog-txt">'
      + '      <span>' + te('Completed') + ' <b>' + (stats.achieved_steps || 0) + ' / ' + (stats.total_steps || 0) + '</b></span>'
      + '    </div>'
      + '  </div>'
      + '</div>'
      + listHtml;

    bindRailEvents(inner);
  }

  function bindRailEvents(inner) {
    var emptyAdd = inner.querySelector('#rmRailEmptyAdd');
    if (emptyAdd) emptyAdd.addEventListener('click', function () { openStepModal(null); });
    var fullBtn = inner.querySelector('#rmRailFullBtn');
    if (fullBtn) {
      fullBtn.addEventListener('click', function () {
        if (C && typeof C.showSection === 'function') {
          C.showSection('roadmap');
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      });
    }
    var collapseBtn = inner.querySelector('#rmRailCollapseBtn');
    if (collapseBtn) {
      collapseBtn.addEventListener('click', function () {
        state.railCollapsed = true;
        saveRailCollapsedPref(true);
        syncRailBodyState();
      });
    }
    inner.querySelectorAll('[data-rail-toggle]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.railToggle;
        state.expandedRailIds[id] = !state.expandedRailIds[id];
        renderDesktopRail();
      });
    });

    bindSharedStepActions(inner);
  }

  // ── Surface 2: Mobile (<1200px) Calm Quick Roadmap Bar ──────────────────
  function renderMobileBar() {
    var bar = document.getElementById('rmMobileBar');
    if (!bar) return;
    var d = state.data;
    if (!d) {
      bar.hidden = true;
      return;
    }
    var steps = d.steps || [];
    var focusStep = steps.find(isActionRequiredStep)
      || steps.find(function (s) { return isOpenStep(s) && (s.is_overdue || s.is_due_today); })
      || steps.find(isOpenStep)
      || steps[0]
      || null;
    if (!focusStep) {
      bar.hidden = true;
      return;
    }
    var meta = humanStepMeta(focusStep, d.site);
    var stepText = String(focusStep.step_order).padStart(2, '0') + ' · ' + focusStep.title;

    bar.hidden = false;
    bar.innerHTML = '<button type="button" class="rm-mob-pill" id="rmMobJumpBtn">'
      + '<span class="rm-hum-step-dot is-' + meta.kind + '" aria-hidden="true">' + stepDotInner(meta.kind) + '</span>'
      + '<span class="rm-mob-step" title="' + esc(stepText) + '">' + esc(stepText) + '</span>'
      + '<span class="rm-mob-cta">' + te('View Roadmap') + ' →</span>'
      + '</button>';

    var btn = bar.querySelector('#rmMobJumpBtn');
    if (btn) {
      btn.addEventListener('click', function () {
        if (C && typeof C.showSection === 'function') {
          C.showSection('roadmap');
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      });
    }
  }

  // ── Human-First Expanded Step Detail + Collapsed Agent Execution Details ─
  function buildStepAgentDetailsHtml(step) {
    var hm = horizonMeta(step.horizon);
    var si = seoImpactMeta(step.seo_impact);
    var cat = CAT_MAP[step.category] || CAT_MAP.product;
    var refs = Array.isArray(step.evidence_refs) ? step.evidence_refs : [];
    var isOpen = Boolean(state.showEngineering || state.stepAgentDetailsOpen[step.id]);

    var hasVerify = Boolean(step.verification_plan && step.verification_plan.trim());
    var hasFallback = Boolean(step.fallback_plan && step.fallback_plan.trim());
    var hasBaseline = Boolean(step.baseline_snapshot && step.baseline_snapshot.trim());

    return '<details class="rm-step-agent-details" data-rm-step-agent="' + esc(step.id) + '"' + (isOpen ? ' open' : '') + '>'
      + '  <summary class="rm-step-agent-sum">'
      + '    <span>' + te('View execution details for Agent') + '</span>'
      + '    <span class="rm-quiet-chev" aria-hidden="true">' + CHEV_SVG + '</span>'
      + '  </summary>'
      + '  <div class="rm-step-agent-body">'
      + '    <div class="rm-hum-eng-tags">'
      + '      <span class="rm-hz-pill ' + hm.cls + '">' + esc(isZh() ? hm.zh : hm.en) + '</span>'
      + '      <span class="rm-seo-pill ' + si.cls + '">' + esc(isZh() ? si.zh : si.en) + '</span>'
      + '      <span class="rm-cat-badge ' + cat.cls + '">' + esc(catLabel(step.category)) + '</span>'
      + (step.phase ? '<span class="rm-phase-pill">' + esc(step.phase) + '</span>' : '')
      + (step.assigned_agent ? '<span class="rm-agent-tag">' + te('Assigned Agent') + ': ' + esc(step.assigned_agent) + '</span>' : '')
      + (step.source ? '<span class="rm-source-tag">' + esc(step.source) + '</span>' : '')
      + '    </div>'
      + (hasBaseline
          ? '<div class="rm-agent-subblock"><div class="rm-agent-subk">' + te('Baseline Snapshot') + '</div><div class="rm-loop-txt">' + esc(step.baseline_snapshot) + '</div></div>'
          : '')
      + (hasVerify
          ? '<div class="rm-agent-subblock"><div class="rm-agent-subk">' + te('Verification Plan') + '</div><div class="rm-loop-md memo-md">' + renderMarkdownSafe(step.verification_plan) + '</div></div>'
          : '')
      + (hasFallback
          ? '<div class="rm-agent-subblock"><div class="rm-agent-subk">' + te('Fallback Follow-up') + '</div><div class="rm-loop-md memo-md">' + renderMarkdownSafe(step.fallback_plan) + '</div></div>'
          : '')
      + (refs.length
          ? '<div class="rm-agent-subblock"><div class="rm-agent-subk">' + te('Evidence References') + '</div>' + buildEvidenceChipsHtml(refs) + '</div>'
          : '')
      + '    <div class="rm-agent-prompt-row">'
      + '      <button type="button" class="btn sm rm-prompt-btn" data-rm-prompt="' + esc(step.id) + '">' + te('Copy Agent Prompt') + '</button>'
      + '    </div>'
      + '  </div>'
      + '</details>';
  }

  function buildHumanStepDetailHtml(step, orderIndex, totalSteps, site, profile, cadence) {
    var decision = describeStepDecision(step, site, profile, cadence);
    var decisionBarHtml = '<div class="rm-dec-bar">'
      + '  <div class="rm-dec-cell is-' + decision.action.tone + '">'
      + '    <div class="rm-dec-k">' + te('Act or wait') + '</div>'
      + '    <div class="rm-dec-v">' + esc(decision.action.title) + '</div>'
      + (decision.action.hint ? '<div class="rm-dec-hint">' + esc(decision.action.hint) + '</div>' : '')
      + '  </div>'
      + '  <div class="rm-dec-cell">'
      + '    <div class="rm-dec-k">' + te('Who owns it') + '</div>'
      + '    <div class="rm-dec-v">' + esc(decision.owner.title) + '</div>'
      + (decision.owner.hint ? '<div class="rm-dec-hint">' + esc(decision.owner.hint) + '</div>' : '')
      + '  </div>'
      + '  <div class="rm-dec-cell">'
      + '    <div class="rm-dec-k">' + te('When / review') + '</div>'
      + '    <div class="rm-dec-v">' + esc(decision.timing.title) + '</div>'
      + (decision.timing.hint ? '<div class="rm-dec-hint">' + esc(decision.timing.hint) + '</div>' : '')
      + '  </div>'
      + '</div>';

    var rawRationale = step.rationale ? step.rationale.trim() : '';
    var rawDesc = step.description ? step.description.trim() : '';
    var usedDescAsWhy = false;
    var whyBody = '';
    if (rawRationale) {
      whyBody = '<div class="rm-hum-md memo-md">' + renderMarkdownSafe(rawRationale) + '</div>';
    } else if (rawDesc) {
      usedDescAsWhy = true;
      whyBody = '<div class="rm-hum-md memo-md">' + renderMarkdownSafe(rawDesc) + '</div>';
    } else {
      whyBody = '<p class="rm-hum-kv-v is-muted">' + te('No rationale written yet.') + '</p>';
    }

    // Show concrete action plan (`description`) by default whenever distinct from `rationale`!
    var planBlockHtml = '';
    if (rawDesc && !usedDescAsWhy && rawDesc !== rawRationale) {
      planBlockHtml = '<div class="rm-hum-kv">'
        + '  <div class="rm-hum-kv-k">' + te('What is planned') + '</div>'
        + '  <div class="rm-hum-md memo-md">' + renderMarkdownSafe(rawDesc) + '</div>'
        + '</div>';
    }

    var targetBody = (step.target_metric && step.target_metric.trim())
      ? '<p class="rm-hum-kv-v">' + esc(step.target_metric) + '</p>'
      : '<p class="rm-hum-kv-v is-muted">' + te('No success criteria set yet.') + '</p>';

    var effectText = (step.effect_summary && step.effect_summary.trim()) ? step.effect_summary.trim() : '';
    var actualText = (step.actual_result && step.actual_result.trim()) ? step.actual_result.trim() : '';
    var progressBlocks = [];
    if (effectText) progressBlocks.push('<p class="rm-hum-kv-v">' + esc(effectText) + '</p>');
    if (actualText && actualText !== effectText && (!effectText || actualText.indexOf(effectText) < 0)) {
      progressBlocks.push('<p class="rm-hum-kv-v">' + esc(actualText) + '</p>');
    } else if (actualText && effectText && actualText.length > effectText.length && actualText.indexOf(effectText) >= 0) {
      progressBlocks = ['<p class="rm-hum-kv-v">' + esc(actualText) + '</p>'];
    }
    var progressBody = progressBlocks.length
      ? progressBlocks.join('')
      : '<p class="rm-hum-kv-v is-muted">' + esc(decision.honestFallback) + '</p>';

    var memoLinkHtml = step.linked_memo_id
      ? '<div class="rm-plan-memo-wrap"><button type="button" class="rm-memo-link" data-rm-open-memo="' + esc(step.linked_memo_id) + '" title="' + te('Jump to linked release memo') + '">📝 '
        + esc(step.linked_memo_title || step.linked_memo_id) + ' →</button></div>'
      : '';

    var canReorder = totalSteps > 1;
    var reorderHtml = canReorder
      ? '<span class="rm-plan-order-grp">'
        + '<button type="button" class="rm-ico-btn" data-rm-move="up" data-step-id="' + esc(step.id) + '" title="' + te('Move up') + '"' + (orderIndex <= 0 ? ' disabled' : '') + '>↑</button>'
        + '<button type="button" class="rm-ico-btn" data-rm-move="down" data-step-id="' + esc(step.id) + '" title="' + te('Move down') + '"' + (orderIndex >= totalSteps - 1 ? ' disabled' : '') + '>↓</button>'
        + '</span>'
      : '';

    return '<div class="rm-plan-detail">'
      + '  ' + decisionBarHtml
      + '  <div class="rm-hum-kv">'
      + '    <div class="rm-hum-kv-k">' + te('Why this step') + '</div>'
      + '    ' + whyBody
      + '  </div>'
      + '  ' + planBlockHtml
      + '  <div class="rm-hum-kv">'
      + '    <div class="rm-hum-kv-k">' + te('Success criteria') + '</div>'
      + '    ' + targetBody
      + '  </div>'
      + '  <div class="rm-hum-kv">'
      + '    <div class="rm-hum-kv-k">' + te('Where we are now') + '</div>'
      + '    ' + progressBody
      + '    ' + memoLinkHtml
      + '  </div>'
      + '  <div class="rm-plan-acts">'
      + '    <div class="rm-plan-acts-l">'
      + '      <button type="button" class="btn sm" data-rm-checkin="' + esc(step.id) + '">' + te('Update Progress') + '</button>'
      + '      <button type="button" class="btn sm" data-rm-edit="' + esc(step.id) + '">' + te('Edit') + '</button>'
      + '    </div>'
      + '    <div class="rm-plan-acts-r">'
      + '      ' + reorderHtml
      + '      <button type="button" class="rm-ico-btn danger" data-rm-delete="' + esc(step.id) + '" title="' + te('Delete') + '" aria-label="' + te('Delete') + '">🗑</button>'
      + '    </div>'
      + '  </div>'
      + '  ' + buildStepAgentDetailsHtml(step)
      + '</div>';
  }

  // ── Bottom Default-Collapsed Engineering & Agent Drawer ──────────────────
  function buildAgentDrawerHtml(profile, cadence, revisions) {
    var eff = (cadence && cadence.effect_7d) || {};
    var polMeta = seoPolicyMeta(profile.seo_policy);
    var daysSinceTxt = cadence.days_since_last_release != null
      ? (isZh() ? (cadence.days_since_last_release + ' 天前') : (cadence.days_since_last_release + 'd ago'))
      : (isZh() ? '暂无发版记录' : 'No releases yet');
    var nextSafeTxt = cadence.next_safe_release_date
      ? (isZh() ? ('下次安全发版：' + cadence.next_safe_release_date) : ('Next safe: ' + cadence.next_safe_release_date))
      : (isZh() ? '当前策略已封板/静默' : 'Releases paused by policy');
    var errDeltaCls = (eff.errors_7d || 0) > (eff.errors_prev_7d || 0)
      ? 'is-bad'
      : ((eff.errors_7d || 0) === 0 ? 'is-good' : '');

    var repoCellHtml = '';
    if (profile.repo_url && isSafeHref(profile.repo_url)) {
      repoCellHtml = '<div class="rm-grd-repo-row">'
        + '<a class="rm-repo-link" href="' + esc(profile.repo_url) + '" target="_blank" rel="noopener noreferrer">'
        + esc(shortRepoLabel(profile.repo_url)) + ' ↗</a>'
        + '<span class="rm-branch-chip">' + esc(profile.default_branch || 'main') + '</span>'
        + '</div>'
        + '<div class="rm-grd-sub">'
        + (profile.deploy_pipeline ? '<span class="rm-pipe-tag">' + esc(deployPipelineLabel(profile.deploy_pipeline)) + '</span>' : '<span class="muted">' + te('Deploy pipeline unspecified') + '</span>')
        + (profile.deploy_verify_cmd ? ' <code class="rm-verify-cmd" title="' + esc(profile.deploy_verify_cmd) + '">' + esc(profile.deploy_verify_cmd) + '</code>' : '')
        + '</div>';
    } else {
      repoCellHtml = '<div class="rm-grd-unbind">'
        + '<span class="muted">' + te('Independent GitHub repo not bound yet') + '</span>'
        + '<button type="button" class="btn sm" id="rmGuardBindBtn">' + te('Bind Repo & Pipeline') + '</button>'
        + '</div>';
    }

    var revListHtml = !revisions.length
      ? '<p class="muted" style="margin:6px 0 0;font-size:12.5px">' + te('No plan change revisions recorded yet.') + '</p>'
      : '<ol class="rm-rev-list">'
        + revisions.map(function (rev) {
            var am = revActionMeta(rev.action);
            var actorBadge = rev.actor_type === 'ai'
              ? '<span class="memo-badge memo-src-ai">' + esc(rev.actor_name || 'AI Agent') + '</span>'
              : '<span class="memo-badge memo-src-human">' + esc(rev.actor_name || (isZh() ? '人工' : 'Human')) + '</span>';
            return '<li class="rm-rev-item">'
              + '  <div class="rm-rev-top">'
              + '    <span class="rm-rev-action ' + am.cls + '">' + esc(am.label) + '</span>'
              + '    ' + actorBadge
              + '    <span class="rm-rev-time">' + esc(fmtDateTime(rev.created_at)) + '</span>'
              + '  </div>'
              + (rev.reason ? '<div class="rm-rev-reason"><b>' + te('Reason') + ':</b> ' + esc(rev.reason) + '</div>' : '')
              + (rev.summary ? '<div class="rm-rev-summary">' + esc(rev.summary) + '</div>' : '')
              + '</li>';
          }).join('')
        + '</ol>';

    var metaTxt = 'v' + (profile.plan_version || 1) + ' · ' + revisions.length + (isZh() ? ' 条记录' : ' logs');

    return '<details class="rm-agent-drawer" id="rmAgentDrawer"' + (state.engineeringDrawerOpen ? ' open' : '') + '>'
      + '  <summary class="rm-agent-drawer-sum">'
      + '    <span class="rm-agent-drawer-title">' + te('Engineering Config, SEO Guardrails & Audit Log (For Agents, Collapsed by Default)') + '</span>'
      + '    <span class="rm-agent-drawer-meta">' + esc(metaTxt) + '</span>'
      + '    <span class="rm-quiet-chev" aria-hidden="true">' + CHEV_SVG + '</span>'
      + '  </summary>'
      + '  <div class="rm-agent-drawer-body">'
      + '    <div class="rm-agent-meta-row">'
      + '      <div class="rm-agent-meta-pills">'
      + '        <span class="rm-ver-pill sm">Plan v' + esc(profile.plan_version || 1) + '</span>'
      + '        <span class="rm-owner-pill">' + te('Owner Agent') + ': <b>' + esc(profile.owner_agent || '云端管家') + '</b></span>'
      + '      </div>'
      + '      <button type="button" class="btn sm" id="rmDrawerEditProfileBtn">' + te('Edit Engineering & Strategy Config') + '</button>'
      + '    </div>'
      + (profile.core_positioning
          ? '<div class="rm-agent-pos-box">'
            + '  <div class="rm-agent-subk">' + te('Core Positioning & Guardrail') + '</div>'
            + '  <div class="rm-strategy-v">' + esc(profile.core_positioning) + '</div>'
            + '</div>'
          : '')
      + '    <section class="rm-guardrail-card rm-guardrail-in-drawer">'
      + '      <div class="rm-guardrail-grid">'
      + '        <div class="rm-grd-cell">'
      + '          <div class="rm-grd-k">' + te('SEO Release Guardrail') + '</div>'
      + '          <div class="rm-grd-main">' + buildCadencePillHtml(cadence, false) + '</div>'
      + '          <div class="rm-grd-sub">' + esc(isZh() ? polMeta.zh : polMeta.en) + ' · ' + esc(nextSafeTxt) + '</div>'
      + '        </div>'
      + '        <div class="rm-grd-cell">'
      + '          <div class="rm-grd-k">' + te('Release Frequency') + '</div>'
      + '          <div class="rm-grd-main rm-grd-nums">'
      + '            <span>' + (isZh() ? '近7天' : '7d') + ' <b>' + (cadence.releases_7d || 0) + '</b></span>'
      + '            <span class="muted">·</span>'
      + '            <span>' + (isZh() ? '近30天' : '30d') + ' <b>' + (cadence.releases_30d || 0) + '</b></span>'
      + '            <span class="muted">·</span>'
      + '            <span>' + (isZh() ? '最小间隔' : 'Min') + ' <b>' + (cadence.min_release_interval_days ?? 7) + 'd</b></span>'
      + '          </div>'
      + '          <div class="rm-grd-sub" title="' + esc(cadence.last_release_title || '') + '">'
      + (isZh() ? '上次发版：' : 'Last: ') + '<b>' + esc(daysSinceTxt) + '</b>'
      + (cadence.last_release_version ? ' · <code>' + esc(cadence.last_release_version) + '</code>' : '')
      + (cadence.last_release_title ? ' · ' + esc(cadence.last_release_title.slice(0, 38)) : '')
      + '          </div>'
      + '        </div>'
      + '        <div class="rm-grd-cell">'
      + '          <div class="rm-grd-k">' + te('7d Effect vs Prev 7d') + '</div>'
      + '          <div class="rm-grd-main rm-grd-nums">'
      + '            <span>UV <b>' + fmtNum(eff.uv_clean_7d || 0) + '</b></span>'
      + '            ' + buildUvDeltaPillHtml(eff)
      + '            <span class="rm-err-pill ' + errDeltaCls + '">' + (isZh() ? '报错' : 'Err') + ' ' + fmtNum(eff.errors_7d || 0) + '</span>'
      + '          </div>'
      + '          <div class="rm-grd-sub">'
      + '            PV ' + fmtNum(eff.pv_7d || 0) + ' (' + (isZh() ? '前7天 ' : 'prev ') + fmtNum(eff.pv_prev_7d || 0) + ') · '
      + (isZh() ? '前7天净UV ' : 'Prev UV ') + fmtNum(eff.uv_clean_prev_7d || 0)
      + '          </div>'
      + '        </div>'
      + '        <div class="rm-grd-cell">'
      + '          <div class="rm-grd-k">' + te('Independent Repo & Single Deploy') + '</div>'
      + '          ' + repoCellHtml
      + '        </div>'
      + '      </div>'
      + (profile.release_policy_note
          ? '<div class="rm-guardrail-note">' + esc(profile.release_policy_note) + '</div>'
          : '')
      + '    </section>'
      + '    <div class="rm-agent-rev-sec">'
      + '      <div class="rm-agent-subk">' + te('Plan Revisions') + ' (' + revisions.length + ')</div>'
      + '      ' + revListHtml
      + '    </div>'
      + '  </div>'
      + '</details>';
  }

  // ── Surface 3: Serene Single-Column Single-Site Roadmap View ────────────
  function renderFullView() {
    var root = document.getElementById('roadmapRoot');
    if (!root) return;

    if (state.loading && !state.loadedOnce) {
      root.innerHTML = '<div class="rm-single-wrap"><div class="panel"><p class="loading">' + te('loading…') + '</p></div></div>';
      return;
    }

    if (state.error && !state.data) {
      root.innerHTML = '<div class="rm-single-wrap"><div class="notice bad"><span>' + esc(state.error) + '</span>'
        + '<button type="button" class="btn sm" id="rmRetryBtn" style="margin-left:auto">' + te('Retry') + '</button></div></div>';
      var rb = document.getElementById('rmRetryBtn');
      if (rb) rb.addEventListener('click', function () { fetchRoadmap(false); });
      return;
    }

    var d = state.data;
    if (!d) return;
    var site = d.site || {};
    var profile = d.profile || {};
    var cadence = d.cadence || {};
    var stats = d.stats || {};
    var steps = d.steps || [];
    var revisions = d.revisions || [];

    var lc = site.lifecycle_status || 'active';
    var lcBadge = lc === 'sandbox'
      ? '<span class="rm-hum-lc-tag">' + te('Sandbox') + '</span>'
      : (lc === 'parked' ? '<span class="rm-hum-lc-tag">' + te('Parked') + '</span>' : '');

    var totalSteps = Number(stats.total_steps || steps.length || 0);
    var achievedSteps = Number(stats.achieved_steps || 0);
    var pct = totalSteps > 0 ? Math.max(0, Math.min(100, Math.round((achievedSteps / totalSteps) * 100))) : 0;
    var progressLabel = isZh()
      ? ('已完成 ' + achievedSteps + ' / ' + totalSteps + ' 步')
      : ('Completed ' + achievedSteps + ' / ' + totalSteps);

    // Single quiet callout ONLY if there is an overdue/due-today step OR urgent non-background action step
    var urgentStep = steps.find(function (s) { return isOpenStep(s) && (s.is_overdue || s.is_due_today); })
      || steps.find(isActionRequiredStep)
      || null;
    var calloutHtml = '';
    if (urgentStep) {
      var isOverdueCallout = Boolean(urgentStep.is_overdue || urgentStep.is_due_today || urgentStep.status === 'blocked' || urgentStep.status === 'missed');
      var calloutTag = urgentStep.is_overdue
        ? (isZh() ? ('已超期 ' + urgentStep.overdue_days + ' 天') : ('Overdue ' + urgentStep.overdue_days + 'd'))
        : (urgentStep.is_due_today
          ? (isZh() ? '今日到期' : 'Due Today')
          : (urgentStep.status === 'blocked'
            ? (isZh() ? '已受阻' : 'Blocked')
            : (isZh() ? '当前重点' : 'Current Focus')));
      var stepIndexTxt = isZh()
        ? ('第 ' + urgentStep.step_order + ' 步')
        : ('Step ' + String(urgentStep.step_order).padStart(2, '0'));
      calloutHtml = '<button type="button" class="rm-hum-callout' + (isOverdueCallout ? ' is-alert' : '') + '" data-rm-jump-step="' + esc(urgentStep.id) + '">'
        + '  <span class="rm-hum-callout-tag">' + esc(calloutTag) + '</span>'
        + '  <span class="rm-hum-callout-txt">' + esc(stepIndexTxt) + '：' + esc(urgentStep.title) + '</span>'
        + (urgentStep.target_date ? '<span class="rm-hum-callout-date">' + esc(fmtShortMd(urgentStep.target_date)) + '</span>' : '')
        + '</button>';
    }

    // 1. Clean Top Summary Card
    var summaryHtml = '<section class="rm-hum-summary">'
      + '  <div class="rm-hum-summary-top">'
      + '    <div class="rm-hum-summary-title">'
      + '      <h2 class="rm-hum-site-title">' + esc(site.name || C.site) + '</h2>'
      + '      ' + lcBadge
      + '    </div>'
      + '    <div class="rm-hum-summary-acts">'
      + '      <button type="button" class="btn sm primary" id="rmAddStepBtn">＋ ' + te('Add Step') + '</button>'
      + '      <button type="button" class="btn sm" id="rmEditProfileBtn">' + te('Edit Goal') + '</button>'
      + '      <label class="rm-eng-switch">'
      + '        <input type="checkbox" id="rmSiteEngToggle"' + (state.showEngineering ? ' checked' : '') + '>'
      + '        <span class="rm-eng-track" aria-hidden="true"></span>'
      + '        <span class="rm-eng-lbl">' + te('Show Engineering & Agent Details') + '</span>'
      + '      </label>'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-hum-goal-block">'
      + '    <div class="rm-hum-eyebrow">' + te('Overall Goal') + '</div>'
      + '    <p class="rm-hum-goal-lead">'
      + (profile.north_star_goal
          ? esc(profile.north_star_goal)
          : '<span class="muted">' + te('Not set yet — click "Edit Strategy" to anchor this site’s primary goal.') + '</span>')
      + '    </p>'
      + '  </div>'
      + '  <div class="rm-hum-prog-row">'
      + '    <div class="rm-hum-prog-track" role="progressbar" aria-valuenow="' + pct + '" aria-valuemin="0" aria-valuemax="100">'
      + '      <span class="rm-hum-prog-fill" style="width:' + pct + '%"></span>'
      + '    </div>'
      + '    <span class="rm-hum-prog-txt">' + esc(progressLabel) + '</span>'
      + '  </div>'
      + '  ' + calloutHtml
      + '</section>';

    // 2. Step-by-Step Vertical Plan (All steps collapsed by default!)
    var planHtml = '';
    if (!steps.length) {
      planHtml = '<div class="rm-hum-calm-empty">'
        + '<b>' + te('No roadmap milestones yet') + '</b>'
        + '<p class="muted">' + te('Break this site’s iteration plan into clear sequential milestones with quantitative target metrics and dates — one clean line from cold start to compounding growth.') + '</p>'
        + '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">'
        + '  <button type="button" class="btn primary" id="rmEmptyAddBtn">＋ ' + te('Add First Step') + '</button>'
        + '  <button type="button" class="btn" id="rmEmptyStrategyBtn">' + te('Edit Goal') + '</button>'
        + '</div>'
        + '</div>';
    } else {
      planHtml = '<ol class="rm-plan-list" id="rmPipeline">'
        + steps.map(function (step, idx) {
            var meta = humanStepMeta(step, site);
            var isOpen = !!state.expandedCardIds[step.id];
            var dateStr = step.target_date ? fmtShortMd(step.target_date) : '';
            var itemCls = 'rm-plan-item is-' + meta.kind + (isOpen ? ' is-open' : '');
            return '<li class="' + itemCls + '" data-step-id="' + esc(step.id) + '">'
              + '  <button type="button" class="rm-plan-row" data-rm-toggle-card="' + esc(step.id) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '">'
              + '    <span class="rm-plan-row-l">'
              + '      <span class="rm-plan-idx">' + String(step.step_order).padStart(2, '0') + '</span>'
              + '      <span class="rm-hum-step-dot is-' + meta.kind + '" aria-hidden="true">' + stepDotInner(meta.kind) + '</span>'
              + '      <span class="rm-hum-step-status is-' + meta.kind + '">' + esc(meta.label) + '</span>'
              + '    </span>'
              + '    <span class="rm-plan-title">' + esc(step.title) + '</span>'
              + '    <span class="rm-plan-row-r">'
              + (dateStr ? '<span class="rm-hum-step-date">' + esc(dateStr) + '</span>' : '')
              + '      <span class="rm-hum-step-chev' + (isOpen ? ' is-open' : '') + '" aria-hidden="true">' + CHEV_SVG + '</span>'
              + '    </span>'
              + '  </button>'
              + (isOpen ? buildHumanStepDetailHtml(step, idx, steps.length, site, profile, cadence) : '')
              + '</li>';
          }).join('')
        + '</ol>';
    }

    // 3. Default-Collapsed Engineering Drawer at Bottom
    var drawerHtml = buildAgentDrawerHtml(profile, cadence, revisions);

    root.innerHTML = '<div class="rm-single-wrap">'
      + summaryHtml
      + planHtml
      + drawerHtml
      + '</div>';
    bindFullViewEvents(root);
  }

  function bindSharedStepActions(container) {
    container.querySelectorAll('[data-rm-open-memo]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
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

    container.querySelectorAll('[data-rm-checkin]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var step = findStep(btn.dataset.rmCheckin);
        if (step) openCheckinModal(step);
      });
    });

    container.querySelectorAll('[data-rm-edit]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var step = findStep(btn.dataset.rmEdit);
        if (step) openStepModal(step);
      });
    });

    container.querySelectorAll('[data-rm-delete]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var step = findStep(btn.dataset.rmDelete);
        if (step) openDeleteModal(step);
      });
    });

    container.querySelectorAll('[data-rm-prompt]').forEach(function (btn) {
      btn.addEventListener('click', async function (e) {
        e.stopPropagation();
        var step = findStep(btn.dataset.rmPrompt);
        if (!step) return;
        var text = buildAgentPrompt(step);
        try {
          await navigator.clipboard.writeText(text);
          var old = btn.innerHTML;
          btn.innerHTML = '✓ ' + te('Copied!');
          toast(isZh() ? '已复制 Step ' + String(step.step_order).padStart(2, '0') + ' 完整 v2 Agent 执行指令' : 'Copied v2 Agent execution prompt');
          setTimeout(function () { btn.innerHTML = old; }, 1800);
        } catch (err) {
          C.openModal(t('Agent Execution Prompt'), '<pre class="code-block" style="max-height:60vh;overflow:auto">' + esc(text) + '</pre>');
        }
      });
    });
  }

  function bindFullViewEvents(root) {
    var addBtn = root.querySelector('#rmAddStepBtn');
    if (addBtn) addBtn.addEventListener('click', function () { openStepModal(null); });
    var emptyAddBtn = root.querySelector('#rmEmptyAddBtn');
    if (emptyAddBtn) emptyAddBtn.addEventListener('click', function () { openStepModal(null); });
    var editProfBtn = root.querySelector('#rmEditProfileBtn');
    if (editProfBtn) editProfBtn.addEventListener('click', openProfileModal);
    var emptyProfBtn = root.querySelector('#rmEmptyStrategyBtn');
    if (emptyProfBtn) emptyProfBtn.addEventListener('click', openProfileModal);
    var drawerProfBtn = root.querySelector('#rmDrawerEditProfileBtn');
    if (drawerProfBtn) drawerProfBtn.addEventListener('click', openProfileModal);
    var guardBindBtn = root.querySelector('#rmGuardBindBtn');
    if (guardBindBtn) guardBindBtn.addEventListener('click', openProfileModal);

    var engToggle = root.querySelector('#rmSiteEngToggle');
    if (engToggle) {
      engToggle.addEventListener('change', function () {
        state.showEngineering = Boolean(engToggle.checked);
        state.engineeringDrawerOpen = state.showEngineering;
        renderFullView();
      });
    }

    var agentDrawer = root.querySelector('#rmAgentDrawer');
    if (agentDrawer) {
      agentDrawer.addEventListener('toggle', function () {
        state.engineeringDrawerOpen = Boolean(agentDrawer.open);
      });
    }

    root.querySelectorAll('[data-rm-step-agent]').forEach(function (det) {
      det.addEventListener('toggle', function () {
        state.stepAgentDetailsOpen[det.dataset.rmStepAgent] = Boolean(det.open);
      });
    });

    var jumpBtn = root.querySelector('[data-rm-jump-step]');
    if (jumpBtn) {
      jumpBtn.addEventListener('click', function () {
        var id = jumpBtn.dataset.rmJumpStep;
        if (!id) return;
        state.expandedCardIds[id] = true;
        renderFullView();
        var target = root.querySelector('[data-step-id="' + id.replace(/"/g, '') + '"]');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    }

    root.querySelectorAll('[data-rm-toggle-card]').forEach(function (el) {
      el.addEventListener('click', function () {
        var id = el.dataset.rmToggleCard;
        state.expandedCardIds[id] = !state.expandedCardIds[id];
        renderFullView();
      });
    });

    bindSharedStepActions(root);

    root.querySelectorAll('[data-rm-move]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var dir = btn.dataset.rmMove === 'up' ? -1 : 1;
        moveStepByOffset(btn.dataset.stepId, dir);
      });
    });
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

  // ── Modals (Upgraded for v2) ────────────────────────────────────────────
  function openProfileModal() {
    var profile = (state.data && state.data.profile) || {};
    var html = '<form class="rm-form" id="rmProfileForm">'
      + '  <div class="rm-form-sec-hd">⭐ ' + te('North Star & Strategic Positioning') + '</div>'
      + '  <div class="memo-field">'
      + '    <label for="rmProfNorthStar">' + te('North Star Goal') + '</label>'
      + '    <textarea id="rmProfNorthStar" rows="2" maxlength="600" placeholder="' + te('e.g. Reach 500 daily clean organic visitors & $300/mo revenue within 90 days') + '">' + esc(profile.north_star_goal || '') + '</textarea>'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label for="rmProfPos">' + te('Core Positioning & Guardrail') + '</label>'
      + '    <textarea id="rmProfPos" rows="2" maxlength="1200" placeholder="' + te('e.g. Free browser-first privacy PDF tools targeting long-tail US search queries; do not add login walls before 100 daily clicks.') + '">' + esc(profile.core_positioning || '') + '</textarea>'
      + '  </div>'
      + '  <div class="rm-form-sec-hd">📦 ' + te('Independent Repo & Single Deploy Source') + '</div>'
      + '  <div class="rm-form-grid2">'
      + '    <div class="memo-field">'
      + '      <label for="rmProfRepo">' + te('GitHub Repo URL') + '</label>'
      + '      <input id="rmProfRepo" type="url" maxlength="300" value="' + esc(profile.repo_url || '') + '" placeholder="https://github.com/org/site-repo">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmProfBranch">' + te('Default Branch') + '</label>'
      + '      <input id="rmProfBranch" type="text" maxlength="80" value="' + esc(profile.default_branch || 'main') + '" placeholder="main">'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-form-grid2">'
      + '    <div class="memo-field">'
      + '      <label for="rmProfPipe">' + te('Deploy Pipeline') + '</label>'
      + '      <select id="rmProfPipe">' + DEPLOY_PIPELINES.map(function (p) {
          return '<option value="' + p.id + '"' + ((profile.deploy_pipeline || '') === p.id ? ' selected' : '') + '>' + esc(isZh() ? p.zh : p.en) + '</option>';
        }).join('') + '</select>'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmProfVerifyCmd">' + te('Pre-Deploy Verify Command') + '</label>'
      + '      <input id="rmProfVerifyCmd" type="text" maxlength="400" value="' + esc(profile.deploy_verify_cmd || '') + '" placeholder="npm run typecheck && npm test">'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-form-sec-hd">🛡️ ' + te('SEO Release Cadence Guardrail') + '</div>'
      + '  <div class="rm-form-grid3">'
      + '    <div class="memo-field">'
      + '      <label for="rmProfSeoPol">' + te('SEO Policy Tier') + '</label>'
      + '      <select id="rmProfSeoPol">' + SEO_POLICIES.map(function (p) {
          return '<option value="' + p.id + '"' + ((profile.seo_policy || 'growth') === p.id ? ' selected' : '') + '>' + p.icon + ' ' + esc(isZh() ? p.zh : p.en) + '</option>';
        }).join('') + '</select>'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmProfInterval">' + te('Min Release Interval (Days)') + '</label>'
      + '      <input id="rmProfInterval" type="number" min="0" max="365" value="' + esc(profile.min_release_interval_days ?? 7) + '">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmProfOwner">' + te('Owner Agent') + '</label>'
      + '      <input id="rmProfOwner" type="text" maxlength="80" value="' + esc(profile.owner_agent || '云端管家') + '" placeholder="云端管家">'
      + '    </div>'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label for="rmProfPolNote">' + te('Release Policy Note') + '</label>'
      + '    <input id="rmProfPolNote" type="text" maxlength="600" value="' + esc(profile.release_policy_note || '') + '" placeholder="' + te('e.g. Max 1 SEO template change per week; observe GSC 14d before touching H1/URLs') + '">'
      + '  </div>'
      + '  <div class="rm-form-grid2">'
      + '    <div class="memo-field">'
      + '      <label for="rmProfReason">' + te('Change Reason (Audit Trail)') + '</label>'
      + '      <input id="rmProfReason" type="text" maxlength="600" placeholder="' + te('Why are we updating the site strategy?') + '">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmProfActor">' + te('Changed By') + '</label>'
      + '      <input id="rmProfActor" type="text" maxlength="80" value="' + esc(defaultActorName()) + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-form-foot">'
      + '    <span class="memo-err" id="rmProfErr"></span>'
      + '    <button type="button" class="btn" id="rmProfCancel">' + te('Cancel') + '</button>'
      + '    <button type="submit" class="btn primary" id="rmProfSave">' + te('Save Strategy') + '</button>'
      + '  </div>'
      + '</form>';

    C.openModal(t('Edit Site Roadmap Strategy'), html);
    var box = document.querySelector('#modal .modal-box');
    if (box) box.classList.add('wide');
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
      var intervalVal = parseInt(document.getElementById('rmProfInterval').value, 10);
      try {
        await apiRoadmap('PUT', '/profile', {
          north_star_goal: document.getElementById('rmProfNorthStar').value,
          core_positioning: document.getElementById('rmProfPos').value,
          owner_agent: document.getElementById('rmProfOwner').value,
          repo_url: document.getElementById('rmProfRepo').value.trim(),
          default_branch: document.getElementById('rmProfBranch').value.trim() || 'main',
          deploy_pipeline: document.getElementById('rmProfPipe').value,
          deploy_verify_cmd: document.getElementById('rmProfVerifyCmd').value.trim(),
          seo_policy: document.getElementById('rmProfSeoPol').value,
          min_release_interval_days: Number.isInteger(intervalVal) ? intervalVal : 7,
          release_policy_note: document.getElementById('rmProfPolNote').value.trim(),
          reason: document.getElementById('rmProfReason').value,
          actor_type: 'human',
          actor_name: actorName,
        });
        C.closeModal();
        await fetchRoadmap(true);
        toast(isZh() ? '主线战略与护栏已更新（已写入变更轨迹）' : 'Roadmap strategy & guardrails updated');
      } catch (err) {
        if (errEl) errEl.textContent = (err && err.message) || t('save failed');
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  }

  function evidenceRowHtml(item) {
    var it = item || {};
    var typeOpts = EVIDENCE_TYPES.map(function (et) {
      return '<option value="' + et.id + '"' + ((it.type || 'ref') === et.id ? ' selected' : '') + '>' + et.icon + ' ' + esc(isZh() ? et.zh : et.en) + '</option>';
    }).join('');
    return '<div class="rm-ev-edit-row">'
      + '<select class="rm-ev-in-type">' + typeOpts + '</select>'
      + '<input type="text" class="rm-ev-in-label" maxlength="160" value="' + esc(it.label || '') + '" placeholder="' + te('Citation label') + '">'
      + '<input type="text" class="rm-ev-in-url" maxlength="500" value="' + esc(it.url || '') + '" placeholder="https://... (' + te('optional') + ')">'
      + '<input type="text" class="rm-ev-in-detail" maxlength="400" value="' + esc(it.detail || '') + '" placeholder="' + te('Key metric / note') + '">'
      + '<button type="button" class="rm-ico-btn danger rm-ev-rm" title="' + te('Remove') + '">×</button>'
      + '</div>';
  }

  function openStepModal(existingStep) {
    var isEdit = !!existingStep;
    var s = existingStep || {};
    var total = (state.data && state.data.steps ? state.data.steps.length : 0);
    var phaseHints = isZh() ? PHASE_SUGGESTIONS_ZH : PHASE_SUGGESTIONS_EN;
    var defaultSource = isEdit ? (s.source || '') : (isZh() ? '既定主线' : 'Core Roadmap');
    var existingRefs = Array.isArray(s.evidence_refs) ? s.evidence_refs : [];

    var html = '<form class="rm-form" id="rmStepForm">'
      + '  <div class="memo-field">'
      + '    <label for="rmStTitle">' + te('Milestone Title') + ' *</label>'
      + '    <input id="rmStTitle" type="text" required maxlength="200" value="' + esc(s.title || '') + '" placeholder="' + te('e.g. Launch 12 long-tail comparison pages with internal links') + '">'
      + '  </div>'
      + '  <div class="rm-form-grid3">'
      + '    <div class="memo-field">'
      + '      <label for="rmStHorizon">' + te('Execution Horizon') + '</label>'
      + '      <select id="rmStHorizon">' + HORIZONS.map(function (h) {
          return '<option value="' + h.id + '"' + ((s.horizon || 'next') === h.id ? ' selected' : '') + '>' + h.icon + ' ' + esc(isZh() ? h.zh : h.en) + '</option>';
        }).join('') + '</select>'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStSeo">' + te('SEO Impact Rating') + '</label>'
      + '      <select id="rmStSeo">' + SEO_IMPACTS.map(function (si) {
          return '<option value="' + si.id + '"' + ((s.seo_impact || 'positive') === si.id ? ' selected' : '') + '>' + si.icon + ' ' + esc(isZh() ? si.zh : si.en) + '</option>';
        }).join('') + '</select>'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStStatus">' + te('Status') + '</label>'
      + '      <select id="rmStStatus">' + STATUSES.map(function (st) {
          return '<option value="' + st.id + '"' + ((s.status || 'planned') === st.id ? ' selected' : '') + '>' + st.icon + ' ' + esc(isZh() ? st.zh : st.label) + '</option>';
        }).join('') + '</select>'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-form-grid3">'
      + '    <div class="memo-field">'
      + '      <label for="rmStCat">' + te('Category') + '</label>'
      + '      <select id="rmStCat">' + CATEGORIES.map(function (c) {
          return '<option value="' + c.id + '"' + ((s.category || 'product') === c.id ? ' selected' : '') + '>' + c.icon + ' ' + esc(isZh() ? c.zh : c.label) + '</option>';
        }).join('') + '</select>'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStPhase">' + te('Phase') + '</label>'
      + '      <input id="rmStPhase" type="text" list="rmPhaseList" maxlength="60" value="' + esc(s.phase || '') + '" placeholder="' + esc(phaseHints[0]) + '">'
      + '      <datalist id="rmPhaseList">' + phaseHints.map(function (p) { return '<option value="' + esc(p) + '">'; }).join('') + '</datalist>'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStDate">📅 ' + te('Target Date') + '</label>'
      + '      <input id="rmStDate" type="date" value="' + esc(s.target_date || '') + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label for="rmStMetric">🎯 ' + te('Success Signal (Target Metric)') + '</label>'
      + '    <input id="rmStMetric" type="text" maxlength="300" value="' + esc(s.target_metric || '') + '" placeholder="' + te('e.g. GSC daily clicks >= 50 or 0 console errors') + '">'
      + '  </div>'
      + '  <div class="rm-form-sec-hd">🔬 ' + te('Scientific Loop (Hidden by Default, Expandable on Click)') + '</div>'
      + '  <div class="memo-field">'
      + '    <label for="rmStRationale">📌 ' + te('Why (Rationale & Strategic Basis)') + '</label>'
      + '    <textarea id="rmStRationale" rows="2" placeholder="' + te('Why do this step now? What data, competitor gap, or user friction triggered it?') + '">' + esc(s.rationale || '') + '</textarea>'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <div class="rm-ev-edit-hd"><label>📎 ' + te('Evidence References') + '</label><button type="button" class="btn sm" id="rmEvAddBtn">＋ ' + te('Add Evidence') + '</button></div>'
      + '    <div class="rm-ev-edit-list" id="rmEvEditList">' + existingRefs.map(evidenceRowHtml).join('') + '</div>'
      + '  </div>'
      + '  <div class="rm-form-grid2">'
      + '    <div class="memo-field">'
      + '      <label for="rmStVerify">🧪 ' + te('Verification Plan') + '</label>'
      + '      <textarea id="rmStVerify" rows="2" placeholder="' + te('Pre-deploy checks (build/Playwright) + post-deploy observation window & metrics') + '">' + esc(s.verification_plan || '') + '</textarea>'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStFallback">🔁 ' + te('Fallback Follow-up Plan') + '</label>'
      + '      <textarea id="rmStFallback" rows="2" placeholder="' + te('If target signal is NOT achieved, how to rollback, adjust, or pivot?') + '">' + esc(s.fallback_plan || '') + '</textarea>'
      + '    </div>'
      + '  </div>'
      + '  <div class="rm-form-grid2">'
      + '    <div class="memo-field">'
      + '      <label for="rmStBaseline">📊 ' + te('Baseline Snapshot') + '</label>'
      + '      <input id="rmStBaseline" type="text" maxlength="2000" value="' + esc(s.baseline_snapshot || '') + '" placeholder="' + te('e.g. 7d clean UV 42, GSC clicks 12/d, 0 JS errors') + '">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="rmStEffect">📈 ' + te('Post-Release Effect Summary') + '</label>'
      + '      <input id="rmStEffect" type="text" maxlength="4000" value="' + esc(s.effect_summary || '') + '" placeholder="' + te('Filled after release verification') + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label for="rmStDesc">📋 ' + te('Deliverables & Acceptance Criteria (Markdown)') + '</label>'
      + '    <textarea id="rmStDesc" rows="3" placeholder="' + te('- Scope & key pages\n- Acceptance checklist\n- Non-goals / guardrails') + '">' + esc(s.description || '') + '</textarea>'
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

    var evList = document.getElementById('rmEvEditList');
    var bindEvRemoves = function () {
      if (!evList) return;
      evList.querySelectorAll('.rm-ev-rm').forEach(function (b) {
        b.onclick = function () {
          var row = b.closest('.rm-ev-edit-row');
          if (row) row.remove();
        };
      });
    };
    bindEvRemoves();
    var evAddBtn = document.getElementById('rmEvAddBtn');
    if (evAddBtn && evList) {
      evAddBtn.addEventListener('click', function () {
        var tmp = document.createElement('div');
        tmp.innerHTML = evidenceRowHtml({ type: 'pvuv' });
        if (tmp.firstElementChild) evList.appendChild(tmp.firstElementChild);
        bindEvRemoves();
      });
    }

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
      var evidenceRefs = [];
      if (evList) {
        evList.querySelectorAll('.rm-ev-edit-row').forEach(function (row) {
          var lbl = (row.querySelector('.rm-ev-in-label').value || '').trim();
          if (!lbl) return;
          var item = {
            type: row.querySelector('.rm-ev-in-type').value || 'ref',
            label: lbl,
          };
          var u = (row.querySelector('.rm-ev-in-url').value || '').trim();
          var dt = (row.querySelector('.rm-ev-in-detail').value || '').trim();
          if (u) item.url = u;
          if (dt) item.detail = dt;
          evidenceRefs.push(item);
        });
      }

      var actorName = (document.getElementById('rmStActor').value || '').trim() || defaultActorName();
      saveActorName(actorName);
      var orderVal = parseInt(document.getElementById('rmStOrder').value, 10);
      var payload = {
        title: title,
        horizon: document.getElementById('rmStHorizon').value,
        seo_impact: document.getElementById('rmStSeo').value,
        phase: document.getElementById('rmStPhase').value,
        category: document.getElementById('rmStCat').value,
        status: document.getElementById('rmStStatus').value,
        target_metric: document.getElementById('rmStMetric').value,
        target_date: document.getElementById('rmStDate').value || '',
        rationale: document.getElementById('rmStRationale').value,
        evidence_refs: evidenceRefs,
        verification_plan: document.getElementById('rmStVerify').value,
        fallback_plan: document.getElementById('rmStFallback').value,
        baseline_snapshot: document.getElementById('rmStBaseline').value,
        effect_summary: document.getElementById('rmStEffect').value,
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
      + (step.baseline_snapshot ? '<div class="rm-ci-target">📊 ' + te('Baseline Snapshot') + ': ' + esc(step.baseline_snapshot) + '</div>' : '')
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
      + '    <textarea id="rmCiActual" rows="2" maxlength="4000" placeholder="' + te('e.g. GSC 7d clicks reached 68/day (+120%), 0 JS errors verified on prod.') + '">' + esc(step.actual_result || '') + '</textarea>'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label for="rmCiEffect">📈 ' + te('Post-Release Effect Summary') + '</label>'
      + '    <textarea id="rmCiEffect" rows="2" maxlength="4000" placeholder="' + te('e.g. 7d clean UV 42 -> 71 (+69%), bounce rate -6%, 0 JS errors') + '">' + esc(step.effect_summary || '') + '</textarea>'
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
        effect_summary: document.getElementById('rmCiEffect').value,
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
    state.railCollapsed = loadRailCollapsedPref();
    syncRailBodyState();
    var reopen = document.getElementById('roadmapRailReopen');
    if (reopen) {
      reopen.addEventListener('click', function () {
        state.railCollapsed = false;
        saveRailCollapsedPref(false);
        syncRailBodyState();
      });
    }
    fetchRoadmap(false);
  }

  async function load() {
    if (!C) return;
    await fetchRoadmap(state.loadedOnce);
  }

  function onSectionChange(sec) {
    state.activeSection = sec || 'overview';
    syncRailBodyState();
  }

  function rerender() {
    if (!C || !state.loadedOnce) return;
    renderAll();
  }

  window.PVRoadmap = {
    init: init,
    load: load,
    refreshBadge: refreshBadge,
    onSectionChange: onSectionChange,
    rerender: rerender,
    buildAgentPrompt: buildAgentPrompt,
  };
})();
