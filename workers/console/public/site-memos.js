/**
 * pvuv.ai Site Memos Frontend Module (`site-memos.js`).
 * Plain vanilla JS, zero dependencies, full Light/Dark & i18n support.
 *
 * Independent per-site changelog & memo timeline:
 *   - Isolated by current site_id (synced with site switcher)
 *   - Displays AI release memos and owner manual memos with clear badges
 *   - Quick composer with Cmd/Ctrl + Enter submit & optional chart annotation sync
 *   - Category filter, source filter (All / AI / Human), live keyword search
 *   - Pin/unpin, modal edit, safe delete confirmation, tag quick-filtering, pagination
 */
(function () {
  var C = null;
  var PAGE_SIZE = 50;
  var AUTHOR_STORAGE_KEY = 'pvuv.memoAuthorName';

  var CATEGORIES = [
    { id: 'release',  icon: '🚀', label: 'Release',  cls: 'cat-release' },
    { id: 'seo',      icon: '🔍', label: 'SEO',      cls: 'cat-seo' },
    { id: 'content',  icon: '📝', label: 'Content',  cls: 'cat-content' },
    { id: 'ops',      icon: '⚙️', label: 'Ops',      cls: 'cat-ops' },
    { id: 'incident', icon: '🛠️', label: 'Incident', cls: 'cat-incident' },
    { id: 'note',     icon: '📌', label: 'Note',     cls: 'cat-note' },
  ];
  var CAT_MAP = {};
  CATEGORIES.forEach(function (c) { CAT_MAP[c.id] = c; });

  var state = {
    mounted: false,
    loadedOnce: false,
    loading: false,
    loadingMore: false,
    items: [],
    total: 0,
    summary: { total: 0, ai_count: 0, human_count: 0, pinned_count: 0, filtered_total: 0 },
    category: '',
    authorType: '',
    q: '',
    composerOpen: false,
    expandedIds: {},
    error: '',
  };

  var searchTimer = null;
  var fetchSeq = 0;

  function t(s) { return C ? C.t(s) : s; }
  function te(s) { return C ? C.te(s) : String(s ?? ''); }
  function esc(s) { return C ? C.esc(s) : String(s ?? ''); }

  function isZh() {
    return (window.PVI18N && window.PVI18N.lang === 'zh') || document.documentElement.getAttribute('lang') === 'zh';
  }

  function defaultHumanAuthor() {
    try {
      var saved = localStorage.getItem(AUTHOR_STORAGE_KEY);
      if (saved && saved.trim()) return saved.trim();
    } catch (e) { /* ignore */ }
    return isZh() ? '站长' : 'Owner';
  }

  function saveHumanAuthor(name) {
    try {
      if (name && name.trim()) localStorage.setItem(AUTHOR_STORAGE_KEY, name.trim().slice(0, 80));
    } catch (e) { /* ignore */ }
  }

  function toLocalInputValue(isoOrDate) {
    var d = isoOrDate ? new Date(isoOrDate) : new Date();
    if (isNaN(d.getTime())) d = new Date();
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
      + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function localInputToIso(val) {
    if (!val || !val.trim()) return undefined;
    var d = new Date(val);
    if (isNaN(d.getTime())) return undefined;
    return d.toISOString();
  }

  function fmtDateTime(iso) {
    if (!iso) return '–';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 16);
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
      + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function fmtRelative(iso) {
    if (!iso) return '';
    var ms = Date.parse(iso);
    if (isNaN(ms)) return '';
    var diffSec = Math.round((Date.now() - ms) / 1000);
    if (diffSec < 0) return '';
    if (diffSec < 60) return isZh() ? '刚刚' : 'just now';
    var min = Math.floor(diffSec / 60);
    if (min < 60) return isZh() ? (min + ' 分钟前') : (min + 'm ago');
    var hr = Math.floor(min / 60);
    if (hr < 24) return isZh() ? (hr + ' 小时前') : (hr + 'h ago');
    var day = Math.floor(hr / 24);
    if (day < 30) return isZh() ? (day + ' 天前') : (day + 'd ago');
    return '';
  }

  function safeHref(url) {
    if (!url || typeof url !== 'string') return '';
    var u = url.trim();
    return /^https?:\/\//i.test(u) ? u : '';
  }

  function shortUrlLabel(url) {
    var s = String(url || '').replace(/^https?:\/\//i, '').replace(/\/$/, '');
    return s.length > 64 ? s.slice(0, 61) + '…' : s;
  }

  function catLabel(catId) {
    var c = CAT_MAP[catId] || CAT_MAP.note;
    return t('memo_cat_' + c.id) !== ('memo_cat_' + c.id) ? t('memo_cat_' + c.id) : t(c.label);
  }

  function updateNavBadges(totalCount) {
    var n = Number(totalCount || 0);
    var hdrBadge = document.getElementById('memosNavBadge');
    if (hdrBadge) {
      hdrBadge.textContent = String(n);
      hdrBadge.hidden = n <= 0;
    }
    var tabBadge = document.querySelector('#secnav a[data-target="memos"] .memo-nav-cnt');
    if (tabBadge) {
      tabBadge.textContent = String(n);
      tabBadge.hidden = n <= 0;
    }
  }

  async function apiMemos(method, suffix, body, queryParams) {
    var url = '/api/sites/' + encodeURIComponent(C.site) + '/memos' + (suffix || '');
    if (queryParams) {
      var qs = new URLSearchParams();
      Object.keys(queryParams).forEach(function (k) {
        var v = queryParams[k];
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      });
      var qStr = qs.toString();
      if (qStr) url += '?' + qStr;
    }
    var opts = { method: method, headers: {} };
    if (body !== undefined) {
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    var r = await C.guard(await fetch(url, opts));
    var data = null;
    try { data = await r.json(); } catch (e) { data = null; }
    if (!r.ok) {
      throw new Error((data && data.error) || ('HTTP ' + r.status));
    }
    return data;
  }

  async function refreshBadge() {
    if (!C) return;
    try {
      var d = await apiMemos('GET', '', undefined, { limit: 1 });
      if (d && d.summary) {
        state.summary = d.summary;
        updateNavBadges(d.summary.total);
      }
    } catch (e) { /* non-fatal */ }
  }

  function buildShell() {
    var root = document.getElementById('memosRoot');
    if (!root) return;

    var catButtons = '<button type="button" class="memo-chip' + (state.category === '' ? ' active' : '') + '" data-mcat="">'
      + te('All categories') + '</button>'
      + CATEGORIES.map(function (c) {
        return '<button type="button" class="memo-chip ' + c.cls + (state.category === c.id ? ' active' : '') + '" data-mcat="' + c.id + '">'
          + c.icon + ' ' + esc(catLabel(c.id)) + '</button>';
      }).join('');

    root.innerHTML = ''
      + '<div class="memo-head">'
      + '  <div class="memo-head-l">'
      + '    <h2 style="margin:0;font-size:17px">' + te('Site Memos') + '</h2>'
      + '    <p class="memo-sub">' + te('Track releases, SEO & link-building changes, ops notes, and manual site reminders. AI agents log deployments here automatically.') + '</p>'
      + '  </div>'
      + '  <div class="memo-head-r">'
      + '    <div class="memo-stats" id="memoStats"></div>'
      + '    <button type="button" class="btn primary" id="memoToggleComposer">＋ ' + te('New memo') + '</button>'
      + '  </div>'
      + '</div>'
      + '<div id="memoComposerHost"></div>'
      + '<div class="memo-toolbar panel">'
      + '  <div class="memo-toolbar-top">'
      + '    <div class="memo-seg" id="memoAuthorSeg" role="tablist" aria-label="' + te('Author filter') + '">'
      + '      <button type="button" data-mauth="" class="' + (state.authorType === '' ? 'active' : '') + '">' + te('All') + ' <span class="cnt" id="mcntAll">0</span></button>'
      + '      <button type="button" data-mauth="ai" class="' + (state.authorType === 'ai' ? 'active' : '') + '">🤖 ' + te('AI records') + ' <span class="cnt" id="mcntAi">0</span></button>'
      + '      <button type="button" data-mauth="human" class="' + (state.authorType === 'human' ? 'active' : '') + '">✍️ ' + te('My memos') + ' <span class="cnt" id="mcntHuman">0</span></button>'
      + '    </div>'
      + '    <div class="memo-search-wrap">'
      + '      <input type="search" id="memoSearch" value="' + esc(state.q) + '" placeholder="' + te('Search title, notes, version, or #tag…') + '" autocomplete="off" aria-label="' + te('Search memos') + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="memo-cat-bar" id="memoCatBar">' + catButtons + '</div>'
      + '</div>'
      + '<div id="memoTimelineHost"></div>';

    state.mounted = true;

    // Bind static shell handlers
    var toggleBtn = document.getElementById('memoToggleComposer');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', function () {
        state.composerOpen = !state.composerOpen;
        renderComposer(state.composerOpen);
      });
    }

    var authSeg = document.getElementById('memoAuthorSeg');
    if (authSeg) {
      authSeg.querySelectorAll('button').forEach(function (btn) {
        btn.addEventListener('click', function () {
          state.authorType = btn.dataset.mauth || '';
          authSeg.querySelectorAll('button').forEach(function (b) {
            b.classList.toggle('active', b === btn);
          });
          fetchMemos(false);
        });
      });
    }

    var catBar = document.getElementById('memoCatBar');
    if (catBar) {
      catBar.querySelectorAll('button').forEach(function (btn) {
        btn.addEventListener('click', function () {
          state.category = btn.dataset.mcat || '';
          catBar.querySelectorAll('button').forEach(function (b) {
            b.classList.toggle('active', b === btn);
          });
          fetchMemos(false);
        });
      });
    }

    var searchEl = document.getElementById('memoSearch');
    if (searchEl) {
      searchEl.addEventListener('input', function () {
        state.q = searchEl.value.trim();
        if (searchTimer) clearTimeout(searchTimer);
        searchTimer = setTimeout(function () { fetchMemos(false); }, 240);
      });
      searchEl.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && searchEl.value) {
          searchEl.value = '';
          state.q = '';
          fetchMemos(false);
        }
      });
    }

    renderStats();
    renderComposer(false);
    renderTimeline();
  }

  function renderStats() {
    var s = state.summary || { total: 0, ai_count: 0, human_count: 0, pinned_count: 0 };
    updateNavBadges(s.total);
    var cAll = document.getElementById('mcntAll');
    var cAi = document.getElementById('mcntAi');
    var cHuman = document.getElementById('mcntHuman');
    if (cAll) cAll.textContent = String(s.total || 0);
    if (cAi) cAi.textContent = String(s.ai_count || 0);
    if (cHuman) cHuman.textContent = String(s.human_count || 0);

    var statsEl = document.getElementById('memoStats');
    if (statsEl) {
      statsEl.innerHTML = ''
        + '<span class="tag">' + te('Total') + ' <b>' + C.fmt(s.total || 0) + '</b></span>'
        + (s.pinned_count > 0 ? '<span class="tag warn">📌 ' + C.fmt(s.pinned_count) + '</span>' : '');
    }
  }

  function renderComposer(focusTitle) {
    var host = document.getElementById('memoComposerHost');
    if (!host) return;
    var toggleBtn = document.getElementById('memoToggleComposer');
    if (toggleBtn) {
      toggleBtn.textContent = state.composerOpen ? ('× ' + t('Close')) : ('＋ ' + t('New memo'));
    }

    if (!state.composerOpen) {
      host.innerHTML = ''
        + '<button type="button" class="memo-quick-bar" id="memoQuickBar">'
        + '  <span class="mqb-ico">✍️</span>'
        + '  <span class="mqb-ph">' + te('Quickly add a site memo, release note, SEO action, or reminder…') + '</span>'
        + '  <span class="mqb-cta">' + te('Add memo') + '</span>'
        + '</button>';
      var qb = document.getElementById('memoQuickBar');
      if (qb) qb.addEventListener('click', function () {
        state.composerOpen = true;
        renderComposer(true);
      });
      return;
    }

    var catOptions = CATEGORIES.map(function (c) {
      return '<option value="' + c.id + '"' + (c.id === 'note' ? ' selected' : '') + '>'
        + c.icon + ' ' + esc(catLabel(c.id)) + '</option>';
    }).join('');

    host.innerHTML = ''
      + '<form class="panel memo-composer" id="memoCreateForm">'
      + '  <div class="memo-comp-row">'
      + '    <div class="memo-field memo-f-title">'
      + '      <label for="mcTitle">' + te('Title') + ' <span style="color:var(--bad)">*</span></label>'
      + '      <input id="mcTitle" name="title" type="text" maxlength="200" required placeholder="' + te('e.g. Updated pricing table copy / Built 5 backlinks / Fixed mobile checkout') + '">'
      + '    </div>'
      + '    <div class="memo-field memo-f-cat">'
      + '      <label for="mcCategory">' + te('Category') + '</label>'
      + '      <select id="mcCategory" name="category">' + catOptions + '</select>'
      + '    </div>'
      + '  </div>'
      + '  <div class="memo-field">'
      + '    <label for="mcBody">' + te('Details') + '</label>'
      + '    <textarea id="mcBody" name="body" rows="4" placeholder="' + te('What changed, why, scope of impact, and metrics to watch… (Cmd/Ctrl + Enter to submit)') + '"></textarea>'
      + '  </div>'
      + '  <div class="memo-meta-grid">'
      + '    <div class="memo-field">'
      + '      <label for="mcVersion">' + te('Version / Commit') + '</label>'
      + '      <input id="mcVersion" name="version" type="text" maxlength="80" placeholder="v1.4.0 / a1b2c3d">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="mcUrl">' + te('URL / PR / Commit') + '</label>'
      + '      <input id="mcUrl" name="url" type="url" maxlength="500" placeholder="https://…">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="mcTags">' + te('Tags (comma-separated)') + '</label>'
      + '      <input id="mcTags" name="tags" type="text" maxlength="200" placeholder="seo, homepage, launch">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="mcOccurred">' + te('Occurred at') + '</label>'
      + '      <input id="mcOccurred" name="occurred_at" type="datetime-local" value="' + esc(toLocalInputValue()) + '">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="mcAuthor">' + te('Author') + '</label>'
      + '      <input id="mcAuthor" name="author_name" type="text" maxlength="80" value="' + esc(defaultHumanAuthor()) + '">'
      + '    </div>'
      + '  </div>'
      + '  <div class="memo-comp-foot">'
      + '    <div class="memo-checks">'
      + '      <label class="memo-chk"><input type="checkbox" id="mcAnnotate"> 🚩 <span>' + te('Also mark on traffic chart') + '</span></label>'
      + '      <label class="memo-chk"><input type="checkbox" id="mcPinned"> 📌 <span>' + te('Pin to top') + '</span></label>'
      + '    </div>'
      + '    <div class="memo-comp-acts">'
      + '      <span class="memo-err" id="mcErr"></span>'
      + '      <span class="muted memo-kbd-hint">⌘/Ctrl + Enter</span>'
      + '      <button type="button" class="btn" id="mcCancel">' + te('Cancel') + '</button>'
      + '      <button type="submit" class="btn primary" id="mcSubmit">' + te('Save memo') + '</button>'
      + '    </div>'
      + '  </div>'
      + '</form>';

    var form = document.getElementById('memoCreateForm');
    var cancelBtn = document.getElementById('mcCancel');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', function () {
        state.composerOpen = false;
        renderComposer(false);
      });
    }

    form.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        submitCreateForm(form);
      }
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      submitCreateForm(form);
    });

    if (focusTitle) {
      var ti = document.getElementById('mcTitle');
      if (ti) ti.focus();
    }
  }

  async function submitCreateForm(form) {
    var errEl = document.getElementById('mcErr');
    var btn = document.getElementById('mcSubmit');
    if (errEl) errEl.textContent = '';

    var title = (form.querySelector('#mcTitle').value || '').trim();
    if (!title) {
      if (errEl) errEl.textContent = t('Title is required.');
      form.querySelector('#mcTitle').focus();
      return;
    }
    var urlVal = (form.querySelector('#mcUrl').value || '').trim();
    if (urlVal && !/^https?:\/\//i.test(urlVal)) {
      if (errEl) errEl.textContent = t('URL must start with http:// or https://');
      form.querySelector('#mcUrl').focus();
      return;
    }

    var authorName = (form.querySelector('#mcAuthor').value || '').trim() || defaultHumanAuthor();
    saveHumanAuthor(authorName);

    var tagsRaw = (form.querySelector('#mcTags').value || '').trim();
    var tags = tagsRaw ? tagsRaw.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean) : [];
    var alsoAnnotate = !!form.querySelector('#mcAnnotate').checked;

    var payload = {
      title: title,
      body: form.querySelector('#mcBody').value || '',
      category: form.querySelector('#mcCategory').value || 'note',
      author_type: 'human',
      author_name: authorName,
      version: (form.querySelector('#mcVersion').value || '').trim(),
      url: urlVal,
      tags: tags,
      occurred_at: localInputToIso(form.querySelector('#mcOccurred').value),
      pinned: !!form.querySelector('#mcPinned').checked,
      also_annotate: alsoAnnotate,
    };

    if (btn) { btn.disabled = true; btn.textContent = t('saving…'); }
    try {
      await apiMemos('POST', '', payload);
      state.composerOpen = false;
      renderComposer(false);
      await fetchMemos(false);
      if (alsoAnnotate && window.PVDeep && window.PVDeep.loadAnnotations) {
        window.PVDeep.loadAnnotations().then(function () {
          if (C.onAnnotationsChanged) C.onAnnotationsChanged();
        }).catch(function () {});
      }
    } catch (e) {
      if (errEl) errEl.textContent = (e && e.message) || t('save failed');
      if (btn) { btn.disabled = false; btn.textContent = t('Save memo'); }
    }
  }

  function renderTimeline() {
    var host = document.getElementById('memoTimelineHost');
    if (!host) return;

    if (state.loading && !state.items.length) {
      host.innerHTML = '<div class="panel"><p class="loading">' + te('loading…') + '</p></div>';
      return;
    }
    if (state.error) {
      host.innerHTML = '<div class="notice bad"><span>⚠</span><span>' + esc(state.error) + '</span></div>';
      return;
    }

    var hasFilter = !!(state.category || state.authorType || state.q);

    if (!state.items.length) {
      if (hasFilter) {
        host.innerHTML = '<div class="panel memo-empty">'
          + '<div class="memo-empty-ico">🔎</div>'
          + '<b>' + te('No matching memos') + '</b>'
          + '<p class="muted">' + te('Try adjusting your category, author filter, or search keywords.') + '</p>'
          + '<button type="button" class="btn sm" id="memoClearFilters">' + te('Clear filters') + '</button>'
          + '</div>';
        var clr = document.getElementById('memoClearFilters');
        if (clr) clr.addEventListener('click', clearFilters);
      } else {
        host.innerHTML = '<div class="panel memo-empty">'
          + '<div class="memo-empty-ico">📝</div>'
          + '<b>' + te('No memos for this site yet') + '</b>'
          + '<p class="muted">' + te('Record your first change note above, or let AI agents log releases automatically via the create_site_memo MCP tool.') + '</p>'
          + '<button type="button" class="btn primary sm" id="memoEmptyAdd">＋ ' + te('Add first memo') + '</button>'
          + '</div>';
        var addBtn = document.getElementById('memoEmptyAdd');
        if (addBtn) addBtn.addEventListener('click', function () {
          state.composerOpen = true;
          renderComposer(true);
        });
      }
      return;
    }

    var cardsHtml = state.items.map(function (m) {
      var cat = CAT_MAP[m.category] || CAT_MAP.note;
      var isAi = m.author_type === 'ai';
      var srcBadge = isAi
        ? '<span class="memo-badge memo-src-ai">🤖 ' + te('AI record') + '</span>'
        : '<span class="memo-badge memo-src-human">✍️ ' + te('Manual memo') + '</span>';
      var catBadge = '<span class="memo-badge memo-cat ' + cat.cls + '">' + cat.icon + ' ' + esc(catLabel(cat.id)) + '</span>';
      var pinBadge = m.pinned ? '<span class="memo-badge memo-pin-badge">📌 ' + te('Pinned') + '</span>' : '';
      var verBadge = m.version ? '<code class="memo-ver">' + esc(m.version) + '</code>' : '';
      var annBadge = m.annotation_id ? '<span class="memo-ann-tag" title="' + te('Synced to traffic trend chart') + '">🚩 ' + te('Chart marked') + '</span>' : '';
      var rel = fmtRelative(m.occurred_at);
      var timeTitle = m.occurred_at + (m.updated_at && m.updated_at !== m.created_at ? (' · ' + t('updated') + ' ' + fmtDateTime(m.updated_at)) : '');

      var bodyText = m.body || '';
      var isLong = bodyText.length > 620 || bodyText.split('\n').length > 10;
      var expanded = !!state.expandedIds[m.id];
      var bodyHtml = '';
      if (bodyText) {
        bodyHtml = '<div class="memo-body' + (isLong && !expanded ? ' is-clamped' : '') + '">' + esc(bodyText) + '</div>'
          + (isLong
            ? '<button type="button" class="btn link sm memo-expand" data-exp="' + esc(m.id) + '">'
              + (expanded ? te('Collapse') : te('Show full note')) + '</button>'
            : '');
      }

      var href = safeHref(m.url);
      var tags = Array.isArray(m.tags) ? m.tags : [];
      var footHtml = '';
      if (href || tags.length) {
        footHtml = '<div class="memo-card-foot">'
          + (href
            ? '<a class="memo-link" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">🔗 ' + esc(shortUrlLabel(href)) + ' ↗</a>'
            : '')
          + (tags.length
            ? '<div class="memo-tags">' + tags.map(function (tg) {
              return '<button type="button" class="memo-tag-btn" data-mtag="' + esc(tg) + '">#' + esc(tg) + '</button>';
            }).join('') + '</div>'
            : '')
          + '</div>';
      }

      return '<article class="memo-card' + (m.pinned ? ' is-pinned' : '') + (isAi ? ' is-ai' : ' is-human') + '" data-mid="' + esc(m.id) + '">'
        + '  <div class="memo-rail-dot" aria-hidden="true"></div>'
        + '  <div class="memo-card-in">'
        + '    <div class="memo-card-top">'
        + '      <div class="memo-badges">'
        +          pinBadge + srcBadge + catBadge + verBadge + annBadge
        + '      </div>'
        + '      <div class="memo-card-acts">'
        + '        <button type="button" class="memo-act-btn' + (m.pinned ? ' active' : '') + '" data-pin="' + esc(m.id) + '" title="' + (m.pinned ? te('Unpin') : te('Pin to top')) + '" aria-label="' + (m.pinned ? te('Unpin') : te('Pin to top')) + '">📌</button>'
        + '        <button type="button" class="memo-act-btn" data-edit="' + esc(m.id) + '" title="' + te('Edit') + '" aria-label="' + te('Edit') + '">✏️</button>'
        + '        <button type="button" class="memo-act-btn danger" data-del="' + esc(m.id) + '" title="' + te('Delete') + '" aria-label="' + te('Delete') + '">🗑️</button>'
        + '      </div>'
        + '    </div>'
        + '    <h3 class="memo-title">' + esc(m.title) + '</h3>'
        + '    <div class="memo-byline">'
        + (m.author_name ? '<span class="memo-author">' + esc(m.author_name) + '</span><span class="memo-dot">·</span>' : '')
        + '      <time datetime="' + esc(m.occurred_at) + '" title="' + esc(timeTitle) + '">' + esc(fmtDateTime(m.occurred_at)) + (rel ? ' <span class="memo-rel">(' + esc(rel) + ')</span>' : '') + '</time>'
        + '    </div>'
        +      bodyHtml
        +      footHtml
        + '  </div>'
        + '</article>';
    }).join('');

    var moreHtml = state.items.length < state.total
      ? '<button type="button" class="more-btn" id="memoLoadMore"' + (state.loadingMore ? ' disabled' : '') + '>'
        + (state.loadingMore ? te('loading…') : (te('Load more') + ' (' + state.items.length + ' / ' + state.total + ')'))
        + '</button>'
      : '';

    host.innerHTML = '<div class="memo-timeline">' + cardsHtml + '</div>' + moreHtml;

    host.querySelectorAll('[data-pin]').forEach(function (btn) {
      btn.addEventListener('click', function () { togglePin(btn.dataset.pin); });
    });
    host.querySelectorAll('[data-edit]').forEach(function (btn) {
      btn.addEventListener('click', function () { openEditModal(btn.dataset.edit); });
    });
    host.querySelectorAll('[data-del]').forEach(function (btn) {
      btn.addEventListener('click', function () { openDeleteConfirm(btn.dataset.del); });
    });
    host.querySelectorAll('[data-exp]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.exp;
        state.expandedIds[id] = !state.expandedIds[id];
        renderTimeline();
      });
    });
    host.querySelectorAll('[data-mtag]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tg = btn.dataset.mtag || '';
        state.q = tg;
        var si = document.getElementById('memoSearch');
        if (si) si.value = tg;
        fetchMemos(false);
      });
    });
    var moreBtn = document.getElementById('memoLoadMore');
    if (moreBtn) {
      moreBtn.addEventListener('click', function () { fetchMemos(true); });
    }
  }

  function clearFilters() {
    state.category = '';
    state.authorType = '';
    state.q = '';
    var si = document.getElementById('memoSearch');
    if (si) si.value = '';
    document.querySelectorAll('#memoAuthorSeg button').forEach(function (b) {
      b.classList.toggle('active', (b.dataset.mauth || '') === '');
    });
    document.querySelectorAll('#memoCatBar button').forEach(function (b) {
      b.classList.toggle('active', (b.dataset.mcat || '') === '');
    });
    fetchMemos(false);
  }

  async function fetchMemos(append) {
    var seq = ++fetchSeq;
    state.error = '';
    if (append) {
      state.loadingMore = true;
      renderTimeline();
    } else {
      state.loading = true;
      if (!state.items.length) renderTimeline();
    }

    try {
      var offset = append ? state.items.length : 0;
      var data = await apiMemos('GET', '', undefined, {
        category: state.category || undefined,
        author_type: state.authorType || undefined,
        q: state.q || undefined,
        limit: PAGE_SIZE,
        offset: offset,
      });
      if (seq !== fetchSeq) return;
      var rows = Array.isArray(data.memos) ? data.memos : [];
      state.items = append ? state.items.concat(rows) : rows;
      state.total = Number(data.total ?? state.items.length);
      if (data.summary) state.summary = data.summary;

      // Auto-expand composer on first visit when site has zero memos so owner can jot right away
      if (!state.loadedOnce) {
        state.loadedOnce = true;
        if ((state.summary.total || 0) === 0 && !state.composerOpen) {
          state.composerOpen = true;
          renderComposer(false);
        }
      }
    } catch (e) {
      if (seq !== fetchSeq) return;
      state.error = (e && e.message) || t('Failed to load memos');
    } finally {
      if (seq === fetchSeq) {
        state.loading = false;
        state.loadingMore = false;
        renderStats();
        renderTimeline();
      }
    }
  }

  async function togglePin(memoId) {
    var item = state.items.find(function (x) { return x.id === memoId; });
    if (!item) return;
    try {
      await apiMemos('PATCH', '/' + encodeURIComponent(memoId), { pinned: !item.pinned });
      await fetchMemos(false);
    } catch (e) {
      alert((e && e.message) || t('save failed'));
    }
  }

  function openEditModal(memoId) {
    var item = state.items.find(function (x) { return x.id === memoId; });
    if (!item) return;

    var catOptions = CATEGORIES.map(function (c) {
      return '<option value="' + c.id + '"' + (c.id === item.category ? ' selected' : '') + '>'
        + c.icon + ' ' + esc(catLabel(c.id)) + '</option>';
    }).join('');

    var html = '<form id="memoEditForm" class="memo-edit-form">'
      + '<div class="memo-comp-row">'
      + '  <div class="memo-field memo-f-title">'
      + '    <label for="meTitle">' + te('Title') + ' <span style="color:var(--bad)">*</span></label>'
      + '    <input id="meTitle" type="text" maxlength="200" required value="' + esc(item.title) + '">'
      + '  </div>'
      + '  <div class="memo-field memo-f-cat">'
      + '    <label for="meCategory">' + te('Category') + '</label>'
      + '    <select id="meCategory">' + catOptions + '</select>'
      + '  </div>'
      + '</div>'
      + '<div class="memo-field">'
      + '  <label for="meBody">' + te('Details') + '</label>'
      + '  <textarea id="meBody" rows="6">' + esc(item.body || '') + '</textarea>'
      + '</div>'
      + '<div class="hub-grid">'
      + '  <label>' + te('Version / Commit') + '<input id="meVersion" type="text" maxlength="80" value="' + esc(item.version || '') + '"></label>'
      + '  <label>' + te('Author') + '<input id="meAuthor" type="text" maxlength="80" value="' + esc(item.author_name || '') + '"></label>'
      + '  <label>' + te('URL / PR / Commit') + '<input id="meUrl" type="url" maxlength="500" value="' + esc(item.url || '') + '"></label>'
      + '  <label>' + te('Occurred at') + '<input id="meOccurred" type="datetime-local" value="' + esc(toLocalInputValue(item.occurred_at)) + '"></label>'
      + '  <label class="full-span">' + te('Tags (comma-separated)') + '<input id="meTags" type="text" maxlength="200" value="' + esc((item.tags || []).join(', ')) + '"></label>'
      + '</div>'
      + '<div class="memo-comp-foot" style="margin-top:12px">'
      + '  <label class="memo-chk"><input type="checkbox" id="mePinned"' + (item.pinned ? ' checked' : '') + '> 📌 <span>' + te('Pin to top') + '</span></label>'
      + '  <div class="memo-comp-acts">'
      + '    <span class="memo-err" id="meErr"></span>'
      + '    <button type="button" class="btn" id="meCancel">' + te('Cancel') + '</button>'
      + '    <button type="submit" class="btn primary" id="meSave">' + te('Save') + '</button>'
      + '  </div>'
      + '</div>'
      + '</form>';

    C.openModal(t('Edit memo'), html);
    var form = document.getElementById('memoEditForm');
    if (!form) return;

    var saveEdit = async function () {
      var errEl = document.getElementById('meErr');
      var btn = document.getElementById('meSave');
      if (errEl) errEl.textContent = '';

      var title = (form.querySelector('#meTitle').value || '').trim();
      if (!title) {
        if (errEl) errEl.textContent = t('Title is required.');
        return;
      }
      var urlVal = (form.querySelector('#meUrl').value || '').trim();
      if (urlVal && !/^https?:\/\//i.test(urlVal)) {
        if (errEl) errEl.textContent = t('URL must start with http:// or https://');
        return;
      }
      var tagsRaw = (form.querySelector('#meTags').value || '').trim();
      var tags = tagsRaw ? tagsRaw.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean) : [];

      if (btn) { btn.disabled = true; btn.textContent = t('saving…'); }
      try {
        await apiMemos('PATCH', '/' + encodeURIComponent(memoId), {
          title: title,
          body: form.querySelector('#meBody').value || '',
          category: form.querySelector('#meCategory').value || item.category,
          author_name: (form.querySelector('#meAuthor').value || '').trim(),
          version: (form.querySelector('#meVersion').value || '').trim(),
          url: urlVal,
          tags: tags,
          occurred_at: localInputToIso(form.querySelector('#meOccurred').value) || item.occurred_at,
          pinned: !!form.querySelector('#mePinned').checked,
        });
        C.closeModal();
        await fetchMemos(false);
      } catch (e) {
        if (errEl) errEl.textContent = (e && e.message) || t('save failed');
        if (btn) { btn.disabled = false; btn.textContent = t('Save'); }
      }
    };

    var cancelBtn = document.getElementById('meCancel');
    if (cancelBtn) cancelBtn.addEventListener('click', C.closeModal);
    form.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        saveEdit();
      }
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      saveEdit();
    });
    var titleEl = document.getElementById('meTitle');
    if (titleEl) titleEl.focus();
  }

  function openDeleteConfirm(memoId) {
    var item = state.items.find(function (x) { return x.id === memoId; });
    if (!item) return;

    var html = '<p style="margin:0 0 12px">' + te('Delete this memo permanently? This cannot be undone.') + '</p>'
      + '<div class="hub-card" style="margin-bottom:14px">'
      + '  <div style="font-weight:600;color:var(--text)">' + esc(item.title) + '</div>'
      + '  <div class="muted" style="font-size:12px;margin-top:4px">' + esc(fmtDateTime(item.occurred_at)) + (item.author_name ? ' · ' + esc(item.author_name) : '') + '</div>'
      + '</div>'
      + '<div style="display:flex;gap:8px;justify-content:flex-end;align-items:center">'
      + '  <span class="memo-err" id="mdErr" style="margin-right:auto"></span>'
      + '  <button type="button" class="btn" id="mdCancel">' + te('Cancel') + '</button>'
      + '  <button type="button" class="btn danger" id="mdConfirm">' + te('Delete') + '</button>'
      + '</div>';

    C.openModal(t('Delete memo'), html);
    var cancelBtn = document.getElementById('mdCancel');
    var confirmBtn = document.getElementById('mdConfirm');
    if (cancelBtn) cancelBtn.addEventListener('click', C.closeModal);
    if (confirmBtn) {
      confirmBtn.addEventListener('click', async function () {
        confirmBtn.disabled = true;
        try {
          await apiMemos('DELETE', '/' + encodeURIComponent(memoId));
          C.closeModal();
          await fetchMemos(false);
        } catch (e) {
          var errEl = document.getElementById('mdErr');
          if (errEl) errEl.textContent = (e && e.message) || t('failed');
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
    if (!state.mounted) buildShell();
    await fetchMemos(false);
  }

  function rerender() {
    if (!C || !state.mounted) return;
    buildShell();
  }

  window.PVMemos = {
    init: init,
    load: load,
    refreshBadge: refreshBadge,
    rerender: rerender,
  };
})();
