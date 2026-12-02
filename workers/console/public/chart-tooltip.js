/**
 * Shared chart hover tooltip positioning & annotation marker popover helper.
 * Plain vanilla JS, zero dependencies. Attached to window.PVChartTip in the
 * browser and also importable from Node tests.
 */
(function (root) {
  function clamp(v, lo, hi) {
    if (lo > hi) return lo;
    return v < lo ? lo : v > hi ? hi : v;
  }

  /**
   * Pure geometry solver for data-point tooltips and annotation popovers.
   * All returned coordinates are relative to the positioned host container.
   */
  function computeTooltipPosition(opts) {
    var hostW = Math.max(0, Number(opts.hostW) || 0);
    var hostH = Math.max(0, Number(opts.hostH) || 0);
    var hostLeft = Number(opts.hostLeft) || 0;
    var hostTop = Number(opts.hostTop) || 0;
    var viewportW = Math.max(240, Number(opts.viewportW) || 1280);
    var viewportH = Math.max(240, Number(opts.viewportH) || 800);
    var tipW = Math.max(0, Number(opts.tipW) || 0);
    var tipH = Math.max(0, Number(opts.tipH) || 0);
    var anchorX = Number(opts.anchorX) || 0;
    var anchorY = Number(opts.anchorY) || 0;
    var halfAW = (Number(opts.anchorW) || 0) / 2;
    var anchorH = Number(opts.anchorH) || 0;
    var mode = opts.mode === 'popover' ? 'popover' : 'data';
    var pad = opts.pad != null ? Number(opts.pad) : 8;
    var gap = opts.gap != null ? Number(opts.gap) : (mode === 'popover' ? 8 : 16);
    var vpMargin = 12;

    // Horizontal bounds: stay inside chart card AND inside viewport - 24px
    var cardMinX = pad;
    var cardMaxX = Math.max(pad, hostW - tipW - pad);
    var vpMinX = vpMargin - hostLeft;
    var vpMaxX = viewportW - vpMargin - tipW - hostLeft;

    var minX, maxX;
    if (cardMaxX >= vpMinX && cardMinX <= vpMaxX) {
      minX = Math.max(cardMinX, vpMinX);
      maxX = Math.min(cardMaxX, vpMaxX);
    } else {
      minX = vpMinX;
      maxX = Math.max(vpMinX, vpMaxX);
    }

    var rightX = anchorX + halfAW + gap;
    var leftX = anchorX - halfAW - gap - tipW;
    var fitsRight = rightX >= minX && rightX <= maxX;
    var fitsLeft = leftX >= minX && leftX <= maxX;

    var left, side;
    if (fitsRight) {
      left = rightX;
      side = 'right';
    } else if (fitsLeft) {
      left = leftX;
      side = 'left';
    } else {
      left = clamp(anchorX - tipW / 2, minX, maxX);
      side = 'center';
    }

    // Vertical placement
    var safeBottom = hostH - pad;
    if (opts.safeBottom != null && Number(opts.safeBottom) - pad >= tipH) {
      safeBottom = Math.min(safeBottom, Number(opts.safeBottom));
    }
    var cardMaxY = Math.max(pad, safeBottom - tipH);
    var vpMinY = vpMargin - hostTop;
    var vpMaxY = viewportH - vpMargin - tipH - hostTop;

    var top, vplace;
    if (mode === 'popover') {
      if (side === 'center') {
        var belowBadge = anchorY + (anchorH || 15) + 8;
        if (hostTop + belowBadge + tipH <= viewportH - vpMargin) {
          top = belowBadge;
          vplace = 'below';
        } else {
          top = clamp(anchorY - tipH - 8, vpMinY, Math.max(vpMinY, vpMaxY));
          vplace = 'above';
        }
      } else {
        var wantedY = anchorY - 4;
        if (tipH <= hostH - 2 * pad) {
          top = clamp(wantedY, pad, Math.max(pad, hostH - tipH - pad));
        } else {
          top = clamp(wantedY, Math.max(pad, vpMinY), Math.max(pad, vpMaxY));
        }
        vplace = 'aligned';
      }
    } else if (side === 'right' || side === 'left') {
      // Horizontally clear of hovered point and crosshair: prefer above anchorY
      var aboveY = anchorY - tipH - 12;
      if (aboveY >= pad) {
        top = Math.min(aboveY, cardMaxY);
        vplace = 'above';
      } else {
        top = pad;
        vplace = 'top';
      }
    } else {
      // Narrow screen fallback where tooltip horizontally spans anchorX:
      // keep vertically clear of anchorY (and below card on very short mobile charts)
      if (anchorY - tipH - 14 >= pad) {
        top = anchorY - tipH - 14;
        vplace = 'above';
      } else if (anchorY + 14 + tipH <= hostH - pad) {
        top = anchorY + 14;
        vplace = 'below';
      } else if (hostTop + hostH + 6 + tipH <= viewportH - 8) {
        top = hostH + 6;
        vplace = 'below-card';
      } else if (hostTop - tipH - 6 >= 8) {
        top = -tipH - 6;
        vplace = 'above-card';
      } else {
        top = clamp(pad, vpMinY, Math.max(vpMinY, vpMaxY));
        vplace = 'clamped';
      }
    }

    return {
      left: Math.round(left),
      top: Math.round(top),
      side: side,
      vplace: vplace,
    };
  }

  /**
   * Measure & position a visible tooltip/popover inside hostEl.
   */
  function positionTooltip(hostEl, tipEl, opts) {
    if (!hostEl || !tipEl) return null;
    var o = opts || {};
    var hostRect = hostEl.getBoundingClientRect();
    var rawVpW = window.innerWidth || document.documentElement.clientWidth || 1280;
    var visVpW = (window.visualViewport && window.visualViewport.width) || rawVpW;
    var vpW = Math.min(rawVpW, visVpW);
    var vpH = window.innerHeight || document.documentElement.clientHeight || 800;
    var baseMaxW = o.maxWidth || (o.mode === 'popover' ? 360 : 300);
    var hostCap = hostRect.width > 0 ? Math.max(220, hostRect.width - 12) : baseMaxW;
    var effMaxW = Math.max(160, Math.min(baseMaxW, vpW - 24, hostCap));

    // Reset coords before measuring so right-edge shrink-to-fit never distorts offsetWidth
    tipEl.style.maxWidth = effMaxW + 'px';
    tipEl.style.left = '0px';
    tipEl.style.top = '0px';
    tipEl.hidden = false;

    var tipW = tipEl.offsetWidth;
    var tipH = tipEl.offsetHeight;

    var pos = computeTooltipPosition({
      hostW: hostRect.width,
      hostH: hostRect.height,
      hostLeft: hostRect.left,
      hostTop: hostRect.top,
      viewportW: vpW,
      viewportH: vpH,
      tipW: tipW,
      tipH: tipH,
      anchorX: o.anchorX,
      anchorY: o.anchorY,
      anchorW: o.anchorW || 0,
      anchorH: o.anchorH || 0,
      plotTop: o.plotTop,
      plotBottom: o.plotBottom,
      safeBottom: o.safeBottom,
      gap: o.gap,
      pad: o.pad,
      mode: o.mode,
    });

    tipEl.style.left = pos.left + 'px';
    tipEl.style.top = pos.top + 'px';
    tipEl.dataset.side = pos.side;
    return pos;
  }

  function defaultEsc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * Single compact annotation summary line for data-point tooltips.
   * Never renders full annotation texts.
   */
  function buildAnnotationSummaryRow(anns, tFn, escFn) {
    if (!anns || !anns.length) return '';
    var t = typeof tFn === 'function' ? tFn : function (s) { return s; };
    var esc = typeof escFn === 'function' ? escFn : defaultEsc;
    var n = anns.length;
    var tpl = n === 1
      ? t('{n} release annotation · hover flag')
      : t('{n} release annotations · hover flag');
    var label = tpl.replace('{n}', String(n));
    return '<div class="tt-ann-sum">🚩 ' + esc(label) + '</div>';
  }

  /**
   * Popover HTML for an annotation marker badge (single-line ellipsis items,
   * full text in title attribute, max 5 shown + "+N more").
   */
  function buildAnnotationPopoverHtml(anns, dateLabel, meta, tFn, escFn, maxItems) {
    if (!anns || !anns.length) return '';
    var t = typeof tFn === 'function' ? tFn : function (s) { return s; };
    var esc = typeof escFn === 'function' ? escFn : defaultEsc;
    var mMap = meta || {};
    var limit = maxItems > 0 ? maxItems : 5;
    var n = anns.length;
    var countStr = (n === 1 ? t('{n} annotation') : t('{n} annotations')).replace('{n}', String(n));
    var multiDay = false;
    var firstDate = anns[0] && anns[0].event_date;
    for (var i = 1; i < anns.length; i++) {
      if (anns[i] && anns[i].event_date !== firstDate) { multiDay = true; break; }
    }

    var shown = anns.slice(0, limit);
    var itemsHtml = shown.map(function (a) {
      var am = mMap[a.category] || { icon: '📝' };
      var rawTitle = String(a.title || '');
      var display = multiDay && a.event_date ? (a.event_date.slice(5) + ' ' + rawTitle) : rawTitle;
      var fullAttr = multiDay && a.event_date ? (a.event_date + ' · ' + rawTitle) : rawTitle;
      var inner = a.url
        ? '<a class="ann-pop-txt" href="' + esc(a.url) + '" target="_blank" rel="noopener" title="' + esc(fullAttr) + '">' + esc(display) + '</a>'
        : '<span class="ann-pop-txt" title="' + esc(fullAttr) + '">' + esc(display) + '</span>';
      return '<div class="ann-pop-item"><span class="ann-pop-ico" aria-hidden="true">' + am.icon + '</span>' + inner + '</div>';
    }).join('');

    var rem = n - shown.length;
    var moreHtml = rem > 0
      ? '<button type="button" class="ann-pop-more" data-ann-manage="1">' + esc(t('+{n} more').replace('{n}', String(rem))) + '</button>'
      : '';

    return '<div class="ann-pop-hd">'
      + '<span class="ann-pop-date" title="' + esc(dateLabel + ' · ' + countStr) + '">' + esc(dateLabel) + ' · ' + esc(countStr) + '</span>'
      + '<button type="button" class="ann-pop-manage" data-ann-manage="1">' + esc(t('Manage')) + '</button>'
      + '<button type="button" class="ann-pop-close" data-ann-close="1" aria-label="' + esc(t('Close')) + '">×</button>'
      + '</div>'
      + '<div class="ann-pop-list">' + itemsHtml + '</div>'
      + moreHtml;
  }

  // Single global delegated dismiss handler (prevents listener leaks across chart re-renders)
  var activePopovers = new Set();
  var globalBound = false;
  function ensureGlobalDismiss() {
    if (globalBound || typeof document === 'undefined') return;
    globalBound = true;
    document.addEventListener('pointerdown', function (evt) {
      activePopovers.forEach(function (ctrl) {
        if (!ctrl.host.isConnected) { activePopovers.delete(ctrl); return; }
        if (ctrl.pop.hidden) return;
        if (ctrl.pop.contains(evt.target)) return;
        if (evt.target && evt.target.closest && evt.target.closest('.ann-badge') && ctrl.host.contains(evt.target)) return;
        ctrl.hide();
      });
    });
    document.addEventListener('keydown', function (evt) {
      if (evt.key !== 'Escape') return;
      activePopovers.forEach(function (ctrl) {
        if (!ctrl.host.isConnected) { activePopovers.delete(ctrl); return; }
        if (!ctrl.pop.hidden) ctrl.hide();
      });
    });
  }

  /**
   * Attach hover + click + keyboard popover interactions to all .ann-badge
   * elements rendered inside svgEl.
   */
  function bindAnnotationMarkers(hostEl, svgEl, popEl, groups, opts) {
    var noop = { hide: function () {}, hideIfUnpinned: function () {}, isPinned: function () { return false; } };
    if (!hostEl || !svgEl || !popEl || !groups) return noop;
    var badges = svgEl.querySelectorAll('.ann-badge');
    if (!badges.length) return noop;

    ensureGlobalDismiss();
    var o = opts || {};
    var t = o.t || function (s) { return s; };
    var esc = o.esc || defaultEsc;
    var meta = o.meta || {};
    var pinnedKey = null;
    var openKey = null;
    var closeTimer = null;

    function clearCloseTimer() {
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    }

    function setOpenBadgeClass(key) {
      badges.forEach(function (b) {
        b.classList.toggle('is-open', key != null && b.dataset.annKey === key);
      });
    }

    function hide() {
      clearCloseTimer();
      pinnedKey = null;
      openKey = null;
      popEl.hidden = true;
      setOpenBadgeClass(null);
    }

    function hideIfUnpinned() {
      if (!pinnedKey) hide();
    }

    function scheduleClose() {
      clearCloseTimer();
      if (pinnedKey) return;
      closeTimer = setTimeout(function () {
        if (!pinnedKey) hide();
      }, 180);
    }

    function openForBadge(badgeEl, pin) {
      var key = badgeEl.dataset.annKey;
      var grp = groups[key];
      if (!grp || !grp.list || !grp.list.length) return;
      clearCloseTimer();
      if (typeof o.onBeforeShow === 'function') o.onBeforeShow();
      openKey = key;
      if (pin) pinnedKey = key;
      setOpenBadgeClass(key);

      popEl.innerHTML = buildAnnotationPopoverHtml(grp.list, grp.dateLabel, meta, t, esc, o.maxItems || 5);
      var hostRect = hostEl.getBoundingClientRect();
      var badgeBg = badgeEl.querySelector('.ann-badge-bg') || badgeEl;
      var bRect = badgeBg.getBoundingClientRect();
      var ax = (bRect.left - hostRect.left) + bRect.width / 2;
      var ay = bRect.top - hostRect.top;

      positionTooltip(hostEl, popEl, {
        anchorX: ax,
        anchorY: ay,
        anchorW: bRect.width,
        anchorH: bRect.height,
        maxWidth: o.maxWidth || 360,
        gap: 8,
        pad: 8,
        mode: 'popover',
      });

      var closeBtn = popEl.querySelector('[data-ann-close]');
      if (closeBtn) closeBtn.addEventListener('click', function (e) { e.stopPropagation(); hide(); });
      popEl.querySelectorAll('[data-ann-manage]').forEach(function (btn) {
        btn.addEventListener('click', function (e) {
          e.stopPropagation();
          hide();
          if (typeof o.onManage === 'function') o.onManage(grp);
        });
      });
    }

    badges.forEach(function (b) {
      b.addEventListener('pointerenter', function () {
        if (pinnedKey && pinnedKey !== b.dataset.annKey) return;
        openForBadge(b, false);
      });
      b.addEventListener('pointerleave', scheduleClose);
      b.addEventListener('click', function (evt) {
        evt.stopPropagation();
        var key = b.dataset.annKey;
        if (pinnedKey === key && !popEl.hidden) {
          hide();
        } else {
          openForBadge(b, true);
        }
      });
      b.addEventListener('keydown', function (evt) {
        if (evt.key === 'Enter' || evt.key === ' ') {
          evt.preventDefault();
          evt.stopPropagation();
          var key = b.dataset.annKey;
          if (pinnedKey === key && !popEl.hidden) hide();
          else openForBadge(b, true);
        } else if (evt.key === 'Escape') {
          hide();
        }
      });
    });

    popEl.addEventListener('pointerenter', clearCloseTimer);
    popEl.addEventListener('pointerleave', scheduleClose);

    var ctrl = {
      host: hostEl,
      pop: popEl,
      hide: hide,
      hideIfUnpinned: hideIfUnpinned,
      isPinned: function () { return pinnedKey !== null; },
    };
    activePopovers.add(ctrl);
    return ctrl;
  }

  var api = {
    computeTooltipPosition: computeTooltipPosition,
    positionTooltip: positionTooltip,
    buildAnnotationSummaryRow: buildAnnotationSummaryRow,
    buildAnnotationPopoverHtml: buildAnnotationPopoverHtml,
    bindAnnotationMarkers: bindAnnotationMarkers,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.PVChartTip = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
