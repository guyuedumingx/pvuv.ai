/**
 * pvuv.ai Portfolio-Wide Roadmaps Overview — Minimalist Human-First Edition (`sites-roadmaps.js`).
 * Rendered inside `sites.html` when "Roadmaps" view mode is active.
 * Plain vanilla JS, zero dependencies, full Light/Dark & EN/ZH i18n support.
 *
 * Design principles:
 *   1. Signal-first top strip: ONLY 3 meaningful buckets (Needs Action / Due & Review / Progress & Wins)
 *      + quiet "All Active Sites" view + default-OFF "Engineering / Agent Details" toggle.
 *   2. Background Linkfield routines stay out of the owner's urgent queue unless overdue/due/blocked,
 *      tucked calmly into a default-collapsed interactive bottom drawer.
 *   3. Ultra-clean collapsed step rows; clicking ANY step (on a site card OR inside the Linkfield
 *      drawer) expands a decision-ready card answering: Act or Wait · Who Owns It · When · Why ·
 *      What's Planned (`description`) · Success Criteria · Honest Progress.
 */
(function () {
  var SEVEN_DAYS_MS = 7 * 86400e3;

  var state = {
    loading: false,
    loadedOnce: false,
    error: '',
    data: null,               // { sites, summary, generated_at }
    tab: null,                // null (auto) | 'action' | 'due' | 'progress' | 'all_active'
    showEngineering: false,   // ALWAYS OFF by default in human mode
    expandedStepBySite: {},   // { [siteId]: stepId }
    expandedBgKey: null,      // `${siteId}:${stepId}` for expandable Linkfield drawer rows
    siteDetailCache: {},      // { [siteId]: SiteRoadmapDetail }
    siteDetailLoading: {},    // { [siteId]: boolean }
    siteDetailError: {},      // { [siteId]: string }
    bgDrawerOpen: false,      // Linkfield background routines drawer (collapsed by default)
    calmDrawerOpen: false,    // On-track / observing / sandbox & parked drawer (collapsed by default)
    searchQuery: '',
  };

  var HORIZON_META = {
    now:   { zh: '立即',     en: 'Now',   cls: 'hz-now' },
    next:  { zh: '下阶段',   en: 'Next',  cls: 'hz-next' },
    later: { zh: '远期',     en: 'Later', cls: 'hz-later' },
    hold:  { zh: '观察闸门', en: 'Hold',  cls: 'hz-hold' },
  };

  var SEO_IMPACT_META = {
    positive:  { zh: 'SEO正向', en: 'SEO+',      cls: 'seo-positive' },
    neutral:   { zh: '零伤',    en: 'Zero-Harm', cls: 'seo-neutral' },
    guardrail: { zh: '护栏',    en: 'Guardrail', cls: 'seo-guardrail' },
    caution:   { zh: '慎改',    en: 'Caution',   cls: 'seo-caution' },
  };

  var DEPLOY_PIPELINE_LABELS = {
    github_main_ci:     { zh: 'GitHub main 自动 CI',     en: 'GitHub main CI' },
    wrangler_from_main: { zh: 'main 分支 Wrangler 部署', en: 'Wrangler from main' },
    gefeisites_only:    { zh: '仅 GeFeiSites 托管',      en: 'GeFeiSites Only' },
    dual_sync_needed:   { zh: '需双端同步（防覆盖）',    en: 'Dual Sync Needed' },
    unverified:         { zh: '待核实上线通道',          en: 'Unverified Pipeline' },
  };

  var CHEV_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M4.2 6.2L8 10l3.8-3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var CHECK_SVG = '<svg viewBox="0 0 16 16" width="11" height="11" fill="none" aria-hidden="true"><path d="M3.5 8.3l3 3 6-6.2" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>';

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
  function fmtNum(n) { return n == null ? '–' : Number(n).toLocaleString('en-US'); }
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
  function isSafeHref(url) {
    return typeof url === 'string' && /^https?:\/\/\S+$/i.test(url.trim());
  }
  function shortRepoName(url) {
    if (!url) return '';
    try {
      var u = new URL(url);
      var parts = u.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
      if (parts.length >= 2) return parts[parts.length - 1];
      return u.hostname.replace(/^www\./, '');
    } catch (e) {
      return url.replace(/^https?:\/\//i, '').slice(0, 28);
    }
  }
  function deployPipelineLabel(id) {
    var p = DEPLOY_PIPELINE_LABELS[id || ''];
    if (!p) return id || '';
    return isZh() ? p.zh : p.en;
  }

  // ── Signal Classification Helpers ────────────────────────────────────────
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

  function isDueStep(st) {
    return isOpenStep(st) && (Boolean(st.is_overdue) || Boolean(st.is_due_today));
  }

  function isActionSite(item) {
    return (item.steps || []).some(isActionRequiredStep);
  }

  function isDueSite(item) {
    return (item.steps || []).some(isDueStep);
  }

  function recentAchievedSteps(item, nowMs) {
    var now = typeof nowMs === 'number' ? nowMs : Date.now();
    return (item.steps || []).filter(function (st) {
      if (st.status !== 'achieved' && st.status !== 'partial') return false;
      var ts = Number(st.achieved_at || 0);
      return ts > 0 && (now - ts) >= 0 && (now - ts) <= SEVEN_DAYS_MS;
    });
  }

  function hasTrafficLift(item) {
    var eff = (item.cadence && item.cadence.effect_7d) || {};
    return eff.uv_delta_pct != null && Number(eff.uv_delta_pct) >= 15 && Number(eff.uv_clean_7d || 0) >= 20;
  }

  function isProgressSite(item, nowMs) {
    if (item.lifecycle_status !== 'active') return false;
    if (recentAchievedSteps(item, nowMs).length > 0) return true;
    if (hasTrafficLift(item)) return true;
    if (item.stats && Number(item.stats.achieved_steps || 0) >= 2) return true;
    return false;
  }

  function progressReasonLabel(item, nowMs) {
    var reasons = [];
    var recent = recentAchievedSteps(item, nowMs);
    var eff = (item.cadence && item.cadence.effect_7d) || {};
    if (hasTrafficLift(item)) {
      reasons.push(isZh()
        ? ('近 7 天 UV +' + eff.uv_delta_pct + '%')
        : ('7d UV +' + eff.uv_delta_pct + '%'));
    }
    if (recent.length > 0) {
      reasons.push(isZh()
        ? ('近 7 天新达成 ' + recent.length + ' 步')
        : (recent.length + ' milestone' + (recent.length > 1 ? 's' : '') + ' in 7d'));
    } else if (item.stats && Number(item.stats.achieved_steps || 0) >= 2) {
      reasons.push(isZh()
        ? ('累计达成 ' + item.stats.achieved_steps + ' 步')
        : (item.stats.achieved_steps + ' milestones achieved'));
    }
    return reasons.join(' · ') || t('Latest win');
  }

  function matchesSearch(item) {
    var q = (state.searchQuery || '').trim().toLowerCase();
    if (!q) return true;
    var stepText = (item.steps || []).map(function (st) {
      return (st.title || '') + ' ' + (st.target_metric || '') + ' ' + (st.actual_result || '');
    }).join(' ');
    var hay = [
      item.name || '',
      item.site_id || '',
      (item.domains || []).join(' '),
      (item.profile && item.profile.north_star_goal) || '',
      (item.profile && item.profile.repo_url) || '',
      stepText,
    ].join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  }

  function sortActionSites(list) {
    return list.slice().sort(function (a, b) {
      var aDue = (a.stats && a.stats.overdue_steps) || 0;
      var bDue = (b.stats && b.stats.overdue_steps) || 0;
      if (bDue !== aDue) return bDue - aDue;
      var aUv = Number((a.cadence && a.cadence.effect_7d && a.cadence.effect_7d.uv_clean_7d) || 0);
      var bUv = Number((b.cadence && b.cadence.effect_7d && b.cadence.effect_7d.uv_clean_7d) || 0);
      if (bUv !== aUv) return bUv - aUv;
      var aErr = Number((a.cadence && a.cadence.effect_7d && a.cadence.effect_7d.errors_7d) || 0);
      var bErr = Number((b.cadence && b.cadence.effect_7d && b.cadence.effect_7d.errors_7d) || 0);
      return bErr - aErr;
    });
  }

  function sortProgressSites(list) {
    var now = Date.now();
    return list.slice().sort(function (a, b) {
      var aLift = hasTrafficLift(a) ? Number(a.cadence.effect_7d.uv_delta_pct || 0) : -1;
      var bLift = hasTrafficLift(b) ? Number(b.cadence.effect_7d.uv_delta_pct || 0) : -1;
      if (bLift !== aLift) return bLift - aLift;
      var aRec = recentAchievedSteps(a, now).length;
      var bRec = recentAchievedSteps(b, now).length;
      if (bRec !== aRec) return bRec - aRec;
      var aLatest = Math.max.apply(null, [0].concat((a.steps || []).map(function (s) { return Number(s.achieved_at || 0); })));
      var bLatest = Math.max.apply(null, [0].concat((b.steps || []).map(function (s) { return Number(s.achieved_at || 0); })));
      if (bLatest !== aLatest) return bLatest - aLatest;
      var aUv = Number((a.cadence && a.cadence.effect_7d && a.cadence.effect_7d.uv_clean_7d) || 0);
      var bUv = Number((b.cadence && b.cadence.effect_7d && b.cadence.effect_7d.uv_clean_7d) || 0);
      return bUv - aUv;
    });
  }

  // ── Decision-Ready Human Classification (Act vs Wait · Owner · Timing) ───
  function describeStepDecision(st, item) {
    var profile = (item && item.profile) || {};
    var cadence = (item && item.cadence) || {};
    var lifecycle = (item && item.lifecycle_status) || 'active';
    var zh = isZh();
    var isBg = isBackgroundAutoStep(st);
    var isHoldLike = st.horizon === 'hold' || lifecycle === 'sandbox' || lifecycle === 'parked';
    var isCooldown = cadence.cadence_status === 'cooldown';
    var nextSafe = cadence.next_safe_release_date || '';

    // 1. Action (Act or Wait?)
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

    // 2. Owner (Who is responsible?)
    var rawAgent = String(st.assigned_agent || '').trim() || String(profile.owner_agent || '').trim();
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
        hint: zh ? '可在站点计划中编辑并指派 Agent' : 'Edit step in site plan to assign an Agent',
      };
    }

    // 3. Timing (When will it run / when to check results?)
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

  function stepDotInner(kind) {
    if (kind === 'done') return CHECK_SVG;
    if (kind === 'alert') return '!';
    if (kind === 'warn') return '◐';
    if (kind === 'muted') return '–';
    return '';
  }

  function humanStepMeta(st, item) {
    var lifecycle = (item && item.lifecycle_status) || 'active';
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
      return { kind: 'auto', label: isZh() ? '后台自动跑' : 'Auto' };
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

  // ── Engineering-only helpers (ONLY rendered when showEngineering === true) ─
  function cadencePillHtml(cadence) {
    var c = cadence || {};
    var st = c.cadence_status || 'ready';
    var r7 = Number(c.releases_7d || 0);
    var rem = Number(c.cooldown_remaining_days || 0);
    var cls = 'cad-ready';
    var txt = isZh() ? ('可发版 · 7日' + r7 + '次') : ('Ready · ' + r7 + '/7d');
    if (st === 'frozen') {
      var isParked = c.seo_policy === 'parked';
      cls = 'cad-frozen';
      txt = isParked ? (isZh() ? '挂机静默' : 'Parked') : (isZh() ? '沙盒封板' : 'Frozen');
    } else if (st === 'p0_only') {
      cls = 'cad-p0';
      txt = isZh() ? '现金牛仅P0' : 'P0 Only';
    } else if (st === 'burst_warning') {
      cls = 'cad-burst';
      txt = isZh() ? ('7日高频 ' + r7 + '次') : ('Burst ' + r7 + '/7d');
    } else if (st === 'cooldown') {
      cls = 'cad-cooldown';
      txt = isZh() ? ('冷却剩' + rem + '天') : ('Cooldown ' + rem + 'd');
    }
    return '<span class="rm-cad-pill sm ' + cls + '">' + esc(txt) + '</span>';
  }

  function buildProgressHighlightHtml(item) {
    var reasonTag = progressReasonLabel(item);
    var achievedSteps = (item.steps || []).filter(function (s) {
      return s.status === 'achieved' || s.status === 'partial';
    });
    var snippet = '';
    if (achievedSteps.length) {
      achievedSteps.sort(function (a, b) {
        return Number(b.achieved_at || 0) - Number(a.achieved_at || 0) || (b.step_order - a.step_order);
      });
      var latest = achievedSteps[0];
      snippet = (latest.actual_result && latest.actual_result.trim())
        ? latest.actual_result.trim()
        : latest.title;
    }
    if (!snippet && !reasonTag) return '';
    return '<div class="rm-hum-win-strip">'
      + '<span class="rm-hum-win-tag">' + esc(reasonTag) + '</span>'
      + (snippet ? '<span class="rm-hum-win-txt">' + esc(snippet) + '</span>' : '')
      + '</div>';
  }

  // ── On-demand Site Detail Fetch (for full rationale & description on click) ─
  async function ensureSiteDetail(siteId) {
    if (state.siteDetailCache[siteId] || state.siteDetailLoading[siteId]) return;
    state.siteDetailLoading[siteId] = true;
    state.siteDetailError[siteId] = '';
    render();
    try {
      var r = await fetch('/api/sites/' + encodeURIComponent(siteId) + '/roadmap');
      if (r.status === 401) {
        location.href = '/login.html';
        return;
      }
      var d = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
      state.siteDetailCache[siteId] = d;
    } catch (e) {
      state.siteDetailError[siteId] = (e && e.message) || t('Failed to load roadmap');
    } finally {
      state.siteDetailLoading[siteId] = false;
      render();
    }
  }

  function findDetailStep(siteId, stepId) {
    var cached = state.siteDetailCache[siteId];
    if (!cached || !Array.isArray(cached.steps)) return null;
    return cached.steps.find(function (s) { return s.id === stepId; }) || null;
  }

  // ── Inline Decision-Ready Step Detail Card (3-Cell Bar + Structured Copy) ─
  function renderStepExpandedHtml(item, st, href) {
    var detailStep = findDetailStep(item.site_id, st.id);
    var mergedStep = detailStep ? Object.assign({}, st, detailStep) : st;
    var loadingDetail = Boolean(state.siteDetailLoading[item.site_id]);
    var detailErr = state.siteDetailError[item.site_id] || '';
    var decision = describeStepDecision(mergedStep, item);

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

    var rawRationale = detailStep && detailStep.rationale ? detailStep.rationale.trim() : '';
    var rawDesc = detailStep && detailStep.description ? detailStep.description.trim() : '';

    var whyHtml = '';
    var usedDescAsWhy = false;
    if (detailStep) {
      if (rawRationale) {
        whyHtml = '<p class="rm-hum-kv-v">' + esc(rawRationale) + '</p>';
      } else if (rawDesc) {
        usedDescAsWhy = true;
        whyHtml = '<p class="rm-hum-kv-v">' + esc(rawDesc) + '</p>';
      } else {
        whyHtml = '<p class="rm-hum-kv-v is-muted">' + te('No rationale written yet.') + '</p>';
      }
    } else if (loadingDetail) {
      whyHtml = '<p class="rm-hum-kv-v is-muted">' + te('Loading details…') + '</p>';
    } else if (detailErr) {
      whyHtml = '<p class="rm-hum-kv-v is-muted">' + esc(detailErr) + '</p>';
    } else {
      whyHtml = '<p class="rm-hum-kv-v is-muted">' + te('No rationale written yet.') + '</p>';
    }

    // Show concrete action plan (`description`) by default whenever distinct from rationale!
    var planBlockHtml = '';
    if (detailStep && rawDesc && !usedDescAsWhy && rawDesc !== rawRationale) {
      planBlockHtml = '<div class="rm-hum-kv">'
        + '  <div class="rm-hum-kv-k">' + te('What is planned') + '</div>'
        + '  <p class="rm-hum-kv-v">' + esc(rawDesc) + '</p>'
        + '</div>';
    }

    var targetText = (detailStep && detailStep.target_metric) || st.target_metric || '';
    var targetHtml = targetText
      ? '<p class="rm-hum-kv-v">' + esc(targetText) + '</p>'
      : '<p class="rm-hum-kv-v is-muted">' + te('No success criteria set yet.') + '</p>';

    var effectText = detailStep && detailStep.effect_summary ? detailStep.effect_summary.trim() : '';
    var actualText = (detailStep && detailStep.actual_result ? detailStep.actual_result.trim() : '')
      || (st.actual_result ? st.actual_result.trim() : '');
    var progressText = '';
    if (effectText && actualText && effectText !== actualText) {
      progressText = actualText.indexOf(effectText) >= 0 ? actualText : (effectText + '\n' + actualText);
    } else {
      progressText = actualText || effectText;
    }
    var progressHtml = progressText
      ? '<p class="rm-hum-kv-v">' + esc(progressText) + '</p>'
      : '<p class="rm-hum-kv-v is-muted">' + esc(decision.honestFallback) + '</p>';

    var engHtml = '';
    if (state.showEngineering) {
      var hm = HORIZON_META[st.horizon || 'next'] || HORIZON_META.next;
      var sim = SEO_IMPACT_META[st.seo_impact || 'positive'] || SEO_IMPACT_META.positive;
      var verifyText = detailStep && detailStep.verification_plan ? detailStep.verification_plan.trim() : '';
      var fallbackText = detailStep && detailStep.fallback_plan ? detailStep.fallback_plan.trim() : '';
      var baselineText = detailStep && detailStep.baseline_snapshot ? detailStep.baseline_snapshot.trim() : '';
      engHtml = '<div class="rm-hum-eng-box">'
        + '  <div class="rm-hum-eng-tags">'
        + '    <span class="rm-hz-pill ' + hm.cls + '">' + esc(isZh() ? hm.zh : hm.en) + '</span>'
        + '    <span class="rm-seo-pill ' + sim.cls + '">' + esc(isZh() ? sim.zh : sim.en) + '</span>'
        + (st.assigned_agent ? '<span class="rm-agent-tag">' + esc(st.assigned_agent) + '</span>' : '')
        + (st.phase ? '<span class="rm-phase-pill">' + esc(st.phase) + '</span>' : '')
        + '  </div>'
        + (baselineText ? '<div class="rm-hum-eng-line"><b>' + te('Baseline Snapshot') + ':</b> ' + esc(baselineText) + '</div>' : '')
        + (verifyText ? '<div class="rm-hum-eng-line"><b>' + te('Verification Plan') + ':</b> ' + esc(verifyText) + '</div>' : '')
        + (fallbackText ? '<div class="rm-hum-eng-line"><b>' + te('Fallback Follow-up') + ':</b> ' + esc(fallbackText) + '</div>' : '')
        + '</div>';
    }

    return '<div class="rm-hum-step-detail">'
      + '  ' + decisionBarHtml
      + '  <div class="rm-hum-kv">'
      + '    <div class="rm-hum-kv-k">' + te('Why this step') + '</div>'
      + '    ' + whyHtml
      + '  </div>'
      + '  ' + planBlockHtml
      + '  <div class="rm-hum-kv">'
      + '    <div class="rm-hum-kv-k">' + te('Success criteria') + '</div>'
      + '    ' + targetHtml
      + '  </div>'
      + '  <div class="rm-hum-kv">'
      + '    <div class="rm-hum-kv-k">' + te('Where we are now') + '</div>'
      + '    ' + progressHtml
      + '  </div>'
      + '  ' + engHtml
      + '  <div class="rm-hum-step-detail-foot">'
      + '    <a class="rm-hum-detail-link" href="' + href + '">' + te('View full site plan') + ' →</a>'
      + '  </div>'
      + '</div>';
  }

  // ── Clean Human-First Site Plan Card ─────────────────────────────────────
  function renderSiteCardHtml(item, opts) {
    var href = '/site.html?id=' + encodeURIComponent(item.site_id) + '#roadmap';
    var dom = (item.domains && item.domains[0]) || '';
    var stats = item.stats || {};
    var profile = item.profile || {};
    var cadence = item.cadence || {};
    var eff = cadence.effect_7d || {};
    var steps = item.steps || [];
    var uv7 = Number(eff.uv_clean_7d || 0);
    var err7 = Number(eff.errors_7d || 0);
    var showErr = isActionSite(item) && err7 > 0;
    var lc = item.lifecycle_status || 'active';
    var lcTag = lc === 'sandbox'
      ? '<span class="rm-hum-lc-tag">' + te('Sandbox') + '</span>'
      : (lc === 'parked' ? '<span class="rm-hum-lc-tag">' + te('Parked') + '</span>' : '');

    var uvMetric = isZh()
      ? ('7天 ' + fmtNum(uv7) + ' UV')
      : ('7d ' + fmtNum(uv7) + ' UV');
    var uvDeltaChip = (eff.uv_delta_pct != null && Number(eff.uv_delta_pct) >= 15)
      ? '<span class="rm-hum-uv-up">+' + esc(eff.uv_delta_pct) + '%</span>'
      : '';
    var errMetric = showErr
      ? '<span class="rm-hum-err">' + fmtNum(err7) + ' ' + te('errors') + '</span>'
      : '';
    var progMetric = stats.total_steps > 0
      ? '<span class="rm-hum-prog">' + (stats.achieved_steps || 0) + ' / ' + stats.total_steps + ' ' + te('steps done') + '</span>'
      : '<span class="rm-hum-prog is-muted">' + te('Unplanned') + '</span>';

    var engStripHtml = '';
    if (state.showEngineering) {
      var repoEl = (profile.repo_url && isSafeHref(profile.repo_url))
        ? '<a class="rm-ov-repo-pill" href="' + esc(profile.repo_url) + '" target="_blank" rel="noopener noreferrer">'
          + esc(shortRepoName(profile.repo_url)) + ' · <code>' + esc(profile.default_branch || 'main') + '</code></a>'
        : '<span class="rm-ov-repo-pill is-unbind">' + te('Unbound repo') + '</span>';
      var pipeEl = profile.deploy_pipeline
        ? '<span class="rm-pipe-tag">' + esc(deployPipelineLabel(profile.deploy_pipeline)) + '</span>'
        : '';
      engStripHtml = '<div class="rm-hum-eng-strip">'
        + cadencePillHtml(cadence)
        + repoEl
        + pipeEl
        + '<span class="rm-ver-pill sm">v' + esc(profile.plan_version || 1) + '</span>'
        + '<span class="rm-hum-eng-owner">' + te('Owner Agent') + ': ' + esc(profile.owner_agent || '云端管家') + '</span>'
        + '</div>';
    }

    var goalHtml = profile.north_star_goal
      ? '<p class="rm-hum-goal" title="' + esc(profile.north_star_goal) + '">' + esc(profile.north_star_goal) + '</p>'
      : '';

    var winStripHtml = (opts && opts.showWinHighlight) ? buildProgressHighlightHtml(item) : '';

    var openStepId = state.expandedStepBySite[item.site_id] || null;
    var stepsHtml = '';
    if (!steps.length) {
      stepsHtml = '<div class="rm-hum-steps-empty">'
        + '<span>' + te('No milestones planned yet') + '</span>'
        + '<a class="rm-hum-detail-link" href="' + href + '">' + te('View full site plan') + ' →</a>'
        + '</div>';
    } else {
      stepsHtml = '<ol class="rm-hum-steps">'
        + steps.map(function (st) {
            var meta = humanStepMeta(st, item);
            var isOpen = openStepId === st.id;
            var dateStr = st.target_date ? fmtShortMd(st.target_date) : '';
            var rowCls = 'rm-hum-step is-' + meta.kind + (isOpen ? ' is-open' : '');
            return '<li class="' + rowCls + '">'
              + '  <button type="button" class="rm-hum-step-btn" data-ov-step-site="' + esc(item.site_id) + '" data-ov-step-id="' + esc(st.id) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '">'
              + '    <span class="rm-hum-step-idx">' + String(st.step_order).padStart(2, '0') + '</span>'
              + '    <span class="rm-hum-step-dot is-' + meta.kind + '" aria-hidden="true">' + stepDotInner(meta.kind) + '</span>'
              + '    <span class="rm-hum-step-title">' + esc(st.title) + '</span>'
              + '    <span class="rm-hum-step-right">'
              + '      <span class="rm-hum-step-status is-' + meta.kind + '">' + esc(meta.label) + '</span>'
              + (dateStr ? '<span class="rm-hum-step-date">' + esc(dateStr) + '</span>' : '')
              + '      <span class="rm-hum-step-chev' + (isOpen ? ' is-open' : '') + '" aria-hidden="true">' + CHEV_SVG + '</span>'
              + '    </span>'
              + '  </button>'
              + (isOpen ? renderStepExpandedHtml(item, st, href) : '')
              + '</li>';
          }).join('')
        + '</ol>';
    }

    return '<article class="rm-hum-card' + (isActionSite(item) ? ' is-urgent' : '') + '" data-ov-site="' + esc(item.site_id) + '">'
      + '  <header class="rm-hum-card-hd">'
      + '    <div class="rm-hum-card-hl">'
      + '      <a class="rm-hum-site-name" href="' + href + '">' + esc(item.name) + '</a>'
      + '      ' + lcTag
      + (dom ? '<span class="rm-hum-site-dom">' + esc(dom) + '</span>' : '')
      + '    </div>'
      + '    <div class="rm-hum-card-hr">'
      + '      <span class="rm-hum-uv">' + esc(uvMetric) + uvDeltaChip + '</span>'
      + (errMetric ? '<span class="rm-hum-sep" aria-hidden="true">·</span>' + errMetric : '')
      + '      <span class="rm-hum-sep" aria-hidden="true">·</span>'
      + '      ' + progMetric
      + '    </div>'
      + '  </header>'
      + '  ' + engStripHtml
      + '  ' + goalHtml
      + '  ' + winStripHtml
      + '  ' + stepsHtml
      + '</article>';
  }

  // ── Bottom Default-Collapsed Interactive Quiet Drawers ───────────────────
  function renderBgDrawerHtml(allSites) {
    var bgRows = [];
    allSites.forEach(function (site) {
      if (!matchesSearch(site)) return;
      (site.steps || []).forEach(function (st) {
        if (isBackgroundAutoStep(st)) {
          bgRows.push({ site: site, step: st });
        }
      });
    });
    if (!bgRows.length) return '';

    bgRows.sort(function (a, b) {
      var da = a.step.target_date || '9999-99-99';
      var db = b.step.target_date || '9999-99-99';
      return da.localeCompare(db);
    });

    var countTxt = isZh()
      ? ('（' + bgRows.length + ' 项）')
      : (' (' + bgRows.length + ')');
    var autoLabel = isZh() ? 'Linkfield 每日自动跑' : 'Linkfield daily auto';

    return '<details class="rm-quiet-drawer" id="rmBgDrawer"' + (state.bgDrawerOpen ? ' open' : '') + '>'
      + '  <summary class="rm-quiet-summary">'
      + '    <span class="rm-quiet-dot is-auto" aria-hidden="true"></span>'
      + '    <span class="rm-quiet-title">' + te('Linkfield running in background') + esc(countTxt) + '</span>'
      + '    <span class="rm-quiet-chev" aria-hidden="true">' + CHEV_SVG + '</span>'
      + '  </summary>'
      + '  <div class="rm-quiet-body">'
      + '    <ul class="rm-quiet-list">'
      + bgRows.map(function (r) {
          var key = r.site.site_id + ':' + r.step.id;
          var isOpen = state.expandedBgKey === key;
          var href = '/site.html?id=' + encodeURIComponent(r.site.site_id) + '#roadmap';
          var dtTxt = r.step.target_date
            ? (isZh() ? ('复盘日 ' + r.step.target_date) : ('Review ' + r.step.target_date))
            : '';
          return '<li class="rm-quiet-item' + (isOpen ? ' is-open' : '') + '">'
            + '  <button type="button" class="rm-quiet-row-btn" data-bg-site="' + esc(r.site.site_id) + '" data-bg-step="' + esc(r.step.id) + '" aria-expanded="' + (isOpen ? 'true' : 'false') + '">'
            + '    <span class="rm-quiet-site">' + esc(r.site.name) + '</span>'
            + '    <span class="rm-quiet-task">' + esc(r.step.title) + '</span>'
            + '    <span class="rm-quiet-auto-tag">' + esc(autoLabel) + '</span>'
            + (dtTxt ? '<span class="rm-quiet-date">' + esc(dtTxt) + '</span>' : '')
            + '    <span class="rm-hum-step-chev' + (isOpen ? ' is-open' : '') + '" aria-hidden="true">' + CHEV_SVG + '</span>'
            + '  </button>'
            + (isOpen ? '<div class="rm-quiet-expand">' + renderStepExpandedHtml(r.site, r.step, href) + '</div>' : '')
            + '</li>';
        }).join('')
      + '    </ul>'
      + '  </div>'
      + '</details>';
  }

  function renderCalmGroupRowsHtml(title, sites) {
    if (!sites.length) return '';
    return '<div class="rm-quiet-group">'
      + '  <div class="rm-quiet-group-hd">' + esc(title) + ' (' + sites.length + ')</div>'
      + '  <ul class="rm-quiet-list">'
      + sites.map(function (item) {
          var href = '/site.html?id=' + encodeURIComponent(item.site_id) + '#roadmap';
          var eff = (item.cadence && item.cadence.effect_7d) || {};
          var stats = item.stats || {};
          var openStep = (item.steps || []).find(isOpenStep);
          var summaryTxt = openStep
            ? openStep.title
            : ((item.profile && item.profile.north_star_goal) || te('No milestones planned yet'));
          var progTxt = stats.total_steps > 0
            ? (stats.achieved_steps + '/' + stats.total_steps + (isZh() ? ' 步' : ''))
            : '–';
          return '<li class="rm-quiet-row">'
            + '  <a class="rm-quiet-site" href="' + href + '">' + esc(item.name) + '</a>'
            + '  <span class="rm-quiet-task">' + esc(summaryTxt) + '</span>'
            + (state.showEngineering ? cadencePillHtml(item.cadence) : '')
            + '  <span class="rm-quiet-meta">' + fmtNum(eff.uv_clean_7d || 0) + ' UV · ' + esc(progTxt) + '</span>'
            + '</li>';
        }).join('')
      + '  </ul>'
      + '</div>';
  }

  function renderCalmDrawerHtml(allSites, activeTab) {
    var matched = allSites.filter(matchesSearch);
    var calmActive = activeTab === 'all_active'
      ? []
      : matched.filter(function (x) {
          return x.lifecycle_status === 'active' && !isActionSite(x) && !isDueSite(x);
        });
    var sandboxSites = matched.filter(function (x) { return x.lifecycle_status === 'sandbox'; });
    var parkedSites = matched.filter(function (x) { return x.lifecycle_status === 'parked'; });
    var totalCount = calmActive.length + sandboxSites.length + parkedSites.length;
    if (!totalCount) return '';

    var labelKey = activeTab === 'all_active'
      ? 'Sandbox & Parked Sites'
      : 'On Track / Observing / Sandbox & Parked';
    var countTxt = isZh()
      ? ('（' + totalCount + ' 站）')
      : (' (' + totalCount + ')');

    return '<details class="rm-quiet-drawer" id="rmCalmDrawer"' + (state.calmDrawerOpen ? ' open' : '') + '>'
      + '  <summary class="rm-quiet-summary">'
      + '    <span class="rm-quiet-dot is-calm" aria-hidden="true"></span>'
      + '    <span class="rm-quiet-title">' + te(labelKey) + esc(countTxt) + '</span>'
      + '    <span class="rm-quiet-chev" aria-hidden="true">' + CHEV_SVG + '</span>'
      + '  </summary>'
      + '  <div class="rm-quiet-body">'
      + renderCalmGroupRowsHtml(t('On Track / Observing'), calmActive)
      + renderCalmGroupRowsHtml(t('Sandbox sites'), sandboxSites)
      + renderCalmGroupRowsHtml(t('Parked sites'), parkedSites)
      + '  </div>'
      + '</details>';
  }

  // ── Main Render ──────────────────────────────────────────────────────────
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

    var actionSitesAll = sortActionSites(allSites.filter(isActionSite));
    var dueSitesAll = allSites.filter(isDueSite);
    var progressSitesAll = sortProgressSites(allSites.filter(function (x) { return isProgressSite(x); }));
    var activeSitesAll = allSites.filter(function (x) { return x.lifecycle_status === 'active'; });

    var currentTab = state.tab;
    if (!currentTab) {
      if (actionSitesAll.length > 0) currentTab = 'action';
      else if (dueSitesAll.length > 0) currentTab = 'due';
      else if (progressSitesAll.length > 0) currentTab = 'progress';
      else currentTab = 'all_active';
      state.tab = currentTab;
    }

    var bucketRaw = currentTab === 'action'
      ? actionSitesAll
      : (currentTab === 'due'
        ? dueSitesAll
        : (currentTab === 'progress' ? progressSitesAll : activeSitesAll));
    var visibleSites = bucketRaw.filter(matchesSearch);

    // 1. Signal Focus Strip
    var signalTabs = [
      { id: 'action',   label: te('Needs Action'),    cnt: actionSitesAll.length,   tone: actionSitesAll.length > 0 ? 'urgent' : 'calm' },
      { id: 'due',      label: te('Due / Review'),    cnt: dueSitesAll.length,      tone: dueSitesAll.length > 0 ? 'warn' : 'calm' },
      { id: 'progress', label: te('Progress & Wins'), cnt: progressSitesAll.length, tone: 'good' },
    ];

    var signalBarHtml = '<div class="rm-signal-bar">'
      + '  <div class="rm-signal-tabs" role="tablist">'
      + signalTabs.map(function (tb) {
          var isAct = currentTab === tb.id;
          return '<button type="button" role="tab" data-rm-tab="' + tb.id + '"'
            + ' class="rm-signal-tab' + (isAct ? ' is-active' : '') + ' tone-' + tb.tone + '"'
            + ' aria-selected="' + (isAct ? 'true' : 'false') + '">'
            + '<span class="rm-signal-dot" aria-hidden="true"></span>'
            + '<span>' + tb.label + '</span>'
            + '<span class="rm-signal-cnt">' + tb.cnt + '</span>'
            + '</button>';
        }).join('')
      + '  </div>'
      + '  <div class="rm-signal-right">'
      + '    <button type="button" role="tab" data-rm-tab="all_active"'
      + '      class="rm-quiet-pill' + (currentTab === 'all_active' ? ' is-active' : '') + '"'
      + '      aria-selected="' + (currentTab === 'all_active' ? 'true' : 'false') + '">'
      + '      ' + te('All Active Sites') + ' <span class="rm-quiet-pill-cnt">' + activeSitesAll.length + '</span>'
      + '    </button>'
      + '    <label class="rm-eng-switch">'
      + '      <input type="checkbox" id="rmOvEngToggle"' + (state.showEngineering ? ' checked' : '') + '>'
      + '      <span class="rm-eng-track" aria-hidden="true"></span>'
      + '      <span class="rm-eng-lbl">' + te('Engineering / Agent Details') + '</span>'
      + '    </label>'
      + '    <button type="button" class="rm-icon-quiet" id="rmOvRefreshBtn" title="' + te('Refresh') + '" aria-label="' + te('Refresh') + '">↻</button>'
      + '  </div>'
      + '</div>';

    var engSummaryHtml = '';
    if (state.showEngineering) {
      engSummaryHtml = '<div class="rm-eng-overview-bar">'
        + '<span>' + te('Sites with Roadmap') + ': <b>' + (s.active_sites_with_roadmap || 0) + '/' + (s.active_sites || 0) + '</b></span>'
        + '<span>·</span>'
        + '<span>' + te('Cadence Guarded') + ': <b>' + (s.guarded_sites || 0) + '</b></span>'
        + '<span>·</span>'
        + '<span>' + te('Repo Bound Sites') + ': <b>' + (s.repo_bound_sites || 0) + '/' + (s.total_sites || 0) + '</b></span>'
        + '<span>·</span>'
        + '<span>' + te('Achieved Milestones') + ': <b>' + (s.achieved_steps || 0) + '/' + (s.total_steps || 0) + '</b></span>'
        + '<span>·</span>'
        + '<span>' + te('Overdue Alerts') + ': <b>' + (s.overdue_steps || 0) + '</b></span>'
        + '</div>';
    }

    // 2. Main Feed
    var feedHtml = '';
    if (visibleSites.length) {
      feedHtml = '<div class="rm-hum-feed">'
        + visibleSites.map(function (it) {
            return renderSiteCardHtml(it, { showWinHighlight: currentTab === 'progress' });
          }).join('')
        + '</div>';
    } else if (state.searchQuery.trim()) {
      var anySearchMatch = allSites.filter(matchesSearch).length;
      feedHtml = '<div class="rm-hum-calm-empty">'
        + '<p>' + te('No active sites match this filter') + '</p>'
        + (anySearchMatch > 0
            ? '<button type="button" class="btn sm" id="rmOvSwitchAllBtn">' + te('All Active Sites') + '</button>'
            : '')
        + '</div>';
    } else if (currentTab === 'due') {
      feedHtml = '<div class="rm-hum-calm-empty"><p>' + te('Nothing due for review yet — everything is on schedule.') + '</p></div>';
    } else if (currentTab === 'action') {
      feedHtml = '<div class="rm-hum-calm-empty"><p>' + te('No urgent actions right now — everything is running smoothly.') + '</p></div>';
    } else if (currentTab === 'progress') {
      feedHtml = '<div class="rm-hum-calm-empty"><p>' + te('No milestones or lift signals recorded yet.') + '</p></div>';
    } else {
      feedHtml = '<div class="rm-hum-calm-empty"><p>' + te('No sites yet') + '</p></div>';
    }

    // 3. Default-collapsed Quiet Drawers
    var drawersHtml = '<div class="rm-quiet-drawers">'
      + renderBgDrawerHtml(allSites)
      + renderCalmDrawerHtml(allSites, currentTab)
      + '</div>';

    root.innerHTML = '<div class="rm-ov-wrap rm-hum-ov">'
      + signalBarHtml
      + engSummaryHtml
      + feedHtml
      + drawersHtml
      + '</div>';

    bindOverviewEvents(root);
  }

  function bindOverviewEvents(root) {
    root.querySelectorAll('[data-rm-tab]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.tab = btn.dataset.rmTab;
        render();
      });
    });

    var engToggle = root.querySelector('#rmOvEngToggle');
    if (engToggle) {
      engToggle.addEventListener('change', function () {
        state.showEngineering = Boolean(engToggle.checked);
        render();
      });
    }

    var refBtn = root.querySelector('#rmOvRefreshBtn');
    if (refBtn) {
      refBtn.addEventListener('click', function () {
        state.siteDetailCache = {};
        load(true);
      });
    }

    var switchAllBtn = root.querySelector('#rmOvSwitchAllBtn');
    if (switchAllBtn) {
      switchAllBtn.addEventListener('click', function () {
        state.tab = 'all_active';
        render();
      });
    }

    root.querySelectorAll('[data-ov-step-id]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var siteId = btn.dataset.ovStepSite;
        var stepId = btn.dataset.ovStepId;
        if (!siteId || !stepId) return;
        if (state.expandedStepBySite[siteId] === stepId) {
          delete state.expandedStepBySite[siteId];
          render();
          return;
        }
        state.expandedStepBySite[siteId] = stepId;
        render();
        ensureSiteDetail(siteId);
      });
    });

    // Click any item inside Linkfield background drawer to expand full decision detail inline
    root.querySelectorAll('[data-bg-step]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var siteId = btn.dataset.bgSite;
        var stepId = btn.dataset.bgStep;
        if (!siteId || !stepId) return;
        var key = siteId + ':' + stepId;
        state.expandedBgKey = state.expandedBgKey === key ? null : key;
        render();
        if (state.expandedBgKey) ensureSiteDetail(siteId);
      });
    });

    var bgDrawer = root.querySelector('#rmBgDrawer');
    if (bgDrawer) {
      bgDrawer.addEventListener('toggle', function () {
        state.bgDrawerOpen = Boolean(bgDrawer.open);
      });
    }
    var calmDrawer = root.querySelector('#rmCalmDrawer');
    if (calmDrawer) {
      calmDrawer.addEventListener('toggle', function () {
        state.calmDrawerOpen = Boolean(calmDrawer.open);
      });
    }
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
    _classify: {
      isOpenStep: isOpenStep,
      isBackgroundAutoStep: isBackgroundAutoStep,
      isActionRequiredStep: isActionRequiredStep,
      isDueStep: isDueStep,
      isActionSite: isActionSite,
      isDueSite: isDueSite,
      isProgressSite: isProgressSite,
      progressReasonLabel: progressReasonLabel,
      describeStepDecision: describeStepDecision,
      humanStepMeta: humanStepMeta,
    },
  };
})();
