/**
 * pvuv.ai Site Memos & Knowledge Base Frontend Module (`site-memos.js`).
 * Plain vanilla JS, zero dependencies, full Light/Dark & i18n support.
 *
 * Independent per-site workspace combining:
 *   1. Change Logs (`entry_type="log"`): chronological AI release logs & owner memos
 *   2. Knowledge Base (`entry_type="knowledge"`): reusable per-site long-term docs
 *      (competitor analysis, SEO strategy, audience insights, product decisions, lessons)
 *   3. Safe zero-dependency Markdown renderer (headings, lists, bold, code, links, GFM tables)
 *   4. Incremental "Append note" (`append_body`) so AI and owner can keep enriching cards
 *   5. Dual-mode composer (Cmd/Ctrl + Enter), live preview, filters, search, pin, edit & delete
 */
(function () {
  var C = null;
  var PAGE_SIZE = 50;
  var AUTHOR_STORAGE_KEY = 'pvuv.memoAuthorName';
  var TAB_STORAGE_KEY = 'pvuv.memoEntryTab';

  var LOG_CATEGORIES = [
    { id: 'release',  icon: '🚀', label: 'Release',  cls: 'cat-release',  entryType: 'log' },
    { id: 'seo',      icon: '🔍', label: 'SEO',      cls: 'cat-seo',      entryType: 'log' },
    { id: 'content',  icon: '📝', label: 'Content',  cls: 'cat-content',  entryType: 'log' },
    { id: 'ops',      icon: '⚙️', label: 'Ops',      cls: 'cat-ops',      entryType: 'log' },
    { id: 'incident', icon: '🛠️', label: 'Incident', cls: 'cat-incident', entryType: 'log' },
    { id: 'note',     icon: '📌', label: 'Note',     cls: 'cat-note',     entryType: 'log' },
  ];

  var KNOWLEDGE_CATEGORIES = [
    { id: 'competitor',   icon: '⚔️', label: 'Competitor',    cls: 'cat-competitor',   entryType: 'knowledge' },
    { id: 'seo_strategy', icon: '🎯', label: 'SEO Strategy',  cls: 'cat-seo_strategy', entryType: 'knowledge' },
    { id: 'audience',     icon: '💡', label: 'Audience',      cls: 'cat-audience',     entryType: 'knowledge' },
    { id: 'product',      icon: '🏗️', label: 'Product',       cls: 'cat-product',      entryType: 'knowledge' },
    { id: 'lesson',       icon: '🧭', label: 'Lessons',       cls: 'cat-lesson',       entryType: 'knowledge' },
    { id: 'reference',    icon: '📚', label: 'Reference',     cls: 'cat-reference',    entryType: 'knowledge' },
  ];

  var ALL_CATEGORIES = LOG_CATEGORIES.concat(KNOWLEDGE_CATEGORIES);
  var CAT_MAP = {};
  ALL_CATEGORIES.forEach(function (c) { CAT_MAP[c.id] = c; });

  function readSavedTab() {
    try {
      var v = sessionStorage.getItem(TAB_STORAGE_KEY);
      if (v === 'log' || v === 'knowledge' || v === 'all') return v;
    } catch (e) { /* ignore */ }
    return 'all';
  }
  function saveTab(v) {
    try { sessionStorage.setItem(TAB_STORAGE_KEY, v); } catch (e) { /* ignore */ }
  }

  var state = {
    mounted: false,
    loadedOnce: false,
    badgeLoaded: false,
    loading: false,
    loadingMore: false,
    items: [],
    total: 0,
    summary: {
      total: 0, log_count: 0, knowledge_count: 0,
      ai_count: 0, human_count: 0, pinned_count: 0, filtered_total: 0,
    },
    entryTab: readSavedTab(), // 'log' | 'knowledge' | 'all'
    category: '',
    authorType: '',
    q: '',
    composerOpen: false,
    composerType: 'log', // 'log' | 'knowledge'
    expandedIds: {},
    error: '',
  };

  var searchTimer = null;
  var fetchSeq = 0;

  function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function t(s) { return C ? C.t(s) : s; }
  function te(s) { return C ? C.te(s) : escHtml(s); }
  function esc(s) { return C ? C.esc(s) : escHtml(s); }

  function isZh() {
    return (window.PVI18N && window.PVI18N.lang === 'zh') || (typeof document !== 'undefined' && document.documentElement.getAttribute('lang') === 'zh');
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

  function todayIsoDate() {
    var d = new Date();
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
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
    var key = 'memo_cat_' + c.id;
    var tr = t(key);
    return tr !== key ? tr : t(c.label);
  }

  // =========================================================================
  // XSS-Safe Lightweight Markdown Renderer (Zero Dependencies)
  // Supports: # headings, lists (ul/ol), **bold**, *italic*, `code`,
  //           ```fenced code```, > blockquotes, --- hr, [text](https://...),
  //           and GFM pipe tables (| col | col |).
  // =========================================================================
  function renderInlineMarkdown(raw) {
    var str = String(raw ?? '');
    // Split out inline `code` spans first so markdown syntax inside code stays literal
    var parts = str.split(/(`[^`\n]+`)/g);
    return parts.map(function (part) {
      if (part.length >= 2 && part.charAt(0) === '`' && part.charAt(part.length - 1) === '`') {
        return '<code>' + escHtml(part.slice(1, -1)) + '</code>';
      }
      // Escape ALL HTML first (strict XSS protection)
      var s = escHtml(part);
      // Markdown links: [label](url) — strictly allow http:// or https:// only
      s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (_m, label, rawUrl) {
        var decodedUrl = rawUrl.replace(/&amp;/g, '&');
        if (!/^https?:\/\//i.test(decodedUrl)) {
          return label;
        }
        return '<a href="' + escHtml(decodedUrl) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
      });
      // Bold **text**
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      // Italic *text* (avoid matching stray multiplication or bullets)
      s = s.replace(/(^|[\s(>])\*([^*\n]+?)\*(?=[\s.,;:!?)]|$)/g, '$1<em>$2</em>');
      return s;
    }).join('');
  }

  function splitTableCells(line) {
    var trimmed = line.trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
    return trimmed.split('|').map(function (cell) { return cell.trim(); });
  }

  function isTableSeparator(line) {
    var trimmed = line.trim();
    if (!trimmed.includes('-')) return false;
    return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(trimmed);
  }

  function renderSafeMarkdown(rawText) {
    var src = String(rawText ?? '').replace(/\r\n?/g, '\n');
    if (!src.trim()) return '';
    var lines = src.split('\n');
    var out = [];
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];
      var trimmed = line.trim();

      if (!trimmed) { i++; continue; }

      // 1. Fenced code block ```
      if (/^```/.test(trimmed)) {
        var codeLines = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++; // skip closing ```
        out.push('<pre class="memo-md-pre"><code>' + escHtml(codeLines.join('\n')) + '</code></pre>');
        continue;
      }

      // 2. Headings (# .. ####)
      var hm = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hm) {
        var lvl = Math.min(hm[1].length + 2, 6); // render as h3..h6 inside cards
        out.push('<h' + lvl + ' class="memo-md-h">' + renderInlineMarkdown(hm[2]) + '</h' + lvl + '>');
        i++;
        continue;
      }

      // 3. Horizontal rule
      if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
        out.push('<hr class="memo-md-hr">');
        i++;
        continue;
      }

      // 4. GFM Pipe Table
      if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        var headers = splitTableCells(line);
        var sepCells = splitTableCells(lines[i + 1]);
        var aligns = sepCells.map(function (c) {
          var l = c.startsWith(':'), r = c.endsWith(':');
          if (l && r) return 'center';
          if (r) return 'right';
          return 'left';
        });
        i += 2;
        var rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitTableCells(lines[i]));
          i++;
        }
        var thead = '<thead><tr>' + headers.map(function (h, idx) {
          var al = aligns[idx] ? ' style="text-align:' + aligns[idx] + '"' : '';
          return '<th' + al + '>' + renderInlineMarkdown(h) + '</th>';
        }).join('') + '</tr></thead>';
        var tbody = '<tbody>' + rows.map(function (r) {
          return '<tr>' + headers.map(function (_h, idx) {
            var al = aligns[idx] ? ' style="text-align:' + aligns[idx] + '"' : '';
            return '<td' + al + '>' + renderInlineMarkdown(r[idx] ?? '') + '</td>';
          }).join('') + '</tr>';
        }).join('') + '</tbody>';
        out.push('<div class="memo-md-table-wrap"><table class="memo-md-table">' + thead + tbody + '</table></div>');
        continue;
      }

      // 5. Blockquote (> ...)
      if (/^>\s?/.test(trimmed)) {
        var qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ''));
          i++;
        }
        out.push('<blockquote class="memo-md-quote">' + qLines.map(renderInlineMarkdown).join('<br>') + '</blockquote>');
        continue;
      }

      // 6. Unordered list (- / * / +)
      if (/^\s*[-*+]\s+/.test(line)) {
        var ulItems = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          ulItems.push('<li>' + renderInlineMarkdown(lines[i].replace(/^\s*[-*+]\s+/, '')) + '</li>');
          i++;
        }
        out.push('<ul class="memo-md-list">' + ulItems.join('') + '</ul>');
        continue;
      }

      // 7. Ordered list (1. / 1))
      if (/^\s*\d+[.)]\s+/.test(line)) {
        var olItems = [];
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          olItems.push('<li>' + renderInlineMarkdown(lines[i].replace(/^\s*\d+[.)]\s+/, '')) + '</li>');
          i++;
        }
        out.push('<ol class="memo-md-list">' + olItems.join('') + '</ol>');
        continue;
      }

      // 8. Paragraph (consume contiguous plain lines until blank or block start)
      var pLines = [];
      while (i < lines.length) {
        var cur = lines[i];
        var ct = cur.trim();
        if (!ct) break;
        if (pLines.length > 0 && (
          /^```/.test(ct)
          || /^#{1,4}\s+/.test(ct)
          || /^(?:---+|\*\*\*+|___+)$/.test(ct)
          || /^>\s?/.test(ct)
          || /^\s*[-*+]\s+/.test(cur)
          || /^\s*\d+[.)]\s+/.test(cur)
          || (ct.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
        )) {
          break;
        }
        pLines.push(renderInlineMarkdown(ct));
        i++;
      }
      out.push('<p class="memo-md-p">' + pLines.join('<br>') + '</p>');
    }

    return out.join('');
  }

  // =========================================================================
  // API Helpers & Navigation Badges
  // =========================================================================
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

  function runQueued(fn) {
    var q = (C && C.runQueuedApi) || window.__pvRunQueuedApi;
    return typeof q === 'function' ? q(fn) : fn();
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
    return runQueued(async function () {
      var r = await C.guard(await fetch(url, opts));
      var data = null;
      try { data = await r.json(); } catch (e) { data = null; }
      if (!r.ok) {
        throw new Error((data && data.error) || ('HTTP ' + r.status));
      }
      return data;
    });
  }

  // Purely synchronous DOM badge sync from in-memory summary (never triggers network).
  function syncBadge() {
    if (!C) return;
    if ((state.loadedOnce || state.badgeLoaded) && state.summary && typeof state.summary.total === 'number') {
      updateNavBadges(state.summary.total);
    }
  }

  var badgeInFlight = null;
  async function refreshBadge() {
    if (!C) return;
    if (state.loadedOnce || state.badgeLoaded) {
      syncBadge();
      return;
    }
    if (badgeInFlight) return badgeInFlight;
    badgeInFlight = (async function () {
      try {
        var d = await apiMemos('GET', '', undefined, { limit: 1 });
        if (d && d.summary) {
          state.summary = d.summary;
          state.badgeLoaded = true;
          updateNavBadges(d.summary.total);
        }
      } catch (e) { /* non-fatal */ }
      finally { badgeInFlight = null; }
    })();
    return badgeInFlight;
  }

  // =========================================================================
  // Shell & Filter Bar Rendering
  // =========================================================================
  function categoriesForTab(tab) {
    if (tab === 'log') return LOG_CATEGORIES;
    if (tab === 'knowledge') return KNOWLEDGE_CATEGORIES;
    return ALL_CATEGORIES;
  }

  function renderCategoryBar() {
    var catBar = document.getElementById('memoCatBar');
    if (!catBar) return;
    var list = categoriesForTab(state.entryTab);
    if (state.category && !list.some(function (c) { return c.id === state.category; })) {
      state.category = '';
    }
    catBar.innerHTML = '<button type="button" class="memo-chip' + (state.category === '' ? ' active' : '') + '" data-mcat="">'
      + te('All categories') + '</button>'
      + list.map(function (c) {
        return '<button type="button" class="memo-chip ' + c.cls + (state.category === c.id ? ' active' : '') + '" data-mcat="' + c.id + '">'
          + c.icon + ' ' + esc(catLabel(c.id)) + '</button>';
      }).join('');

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

  function buildShell() {
    var root = document.getElementById('memosRoot');
    if (!root) return;

    root.innerHTML = ''
      + '<div class="memo-head">'
      + '  <div class="memo-head-l">'
      + '    <h2 style="margin:0;font-size:17px">' + te('Site Memos & Knowledge') + '</h2>'
      + '    <p class="memo-sub">' + te('Track site releases & changes alongside reusable per-site knowledge (competitors, SEO strategy, audience insights & lessons). AI agents sync here automatically.') + '</p>'
      + '  </div>'
      + '  <div class="memo-head-r">'
      + '    <div class="memo-stats" id="memoStats"></div>'
      + '    <button type="button" class="btn" id="memoAddLogBtn">＋ ' + te('Add memo') + '</button>'
      + '    <button type="button" class="btn primary" id="memoAddKnowBtn">📚 ' + te('Add knowledge') + '</button>'
      + '  </div>'
      + '</div>'
      + '<div class="memo-entry-tabs" id="memoEntryTabs" role="tablist" aria-label="' + te('Entry type') + '">'
      + '  <button type="button" role="tab" data-etype="log" class="' + (state.entryTab === 'log' ? 'active' : '') + '">📋 ' + te('Change logs') + ' <span class="cnt" id="mcntLog">0</span></button>'
      + '  <button type="button" role="tab" data-etype="knowledge" class="' + (state.entryTab === 'knowledge' ? 'active' : '') + '">📚 ' + te('Knowledge base') + ' <span class="cnt" id="mcntKnow">0</span></button>'
      + '  <button type="button" role="tab" data-etype="all" class="' + (state.entryTab === 'all' ? 'active' : '') + '">🗂️ ' + te('All') + ' <span class="cnt" id="mcntEntryAll">0</span></button>'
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
      + '  <div class="memo-cat-bar" id="memoCatBar"></div>'
      + '</div>'
      + '<div id="memoTimelineHost"></div>';

    state.mounted = true;

    // Header dual CTA buttons
    var addLogBtn = document.getElementById('memoAddLogBtn');
    if (addLogBtn) {
      addLogBtn.addEventListener('click', function () {
        if (state.composerOpen && state.composerType === 'log') {
          state.composerOpen = false;
          renderComposer(false);
        } else {
          state.composerType = 'log';
          state.composerOpen = true;
          renderComposer(true);
        }
      });
    }
    var addKnowBtn = document.getElementById('memoAddKnowBtn');
    if (addKnowBtn) {
      addKnowBtn.addEventListener('click', function () {
        if (state.composerOpen && state.composerType === 'knowledge') {
          state.composerOpen = false;
          renderComposer(false);
        } else {
          state.composerType = 'knowledge';
          state.composerOpen = true;
          renderComposer(true);
        }
      });
    }

    // Primary entry_type tabs: Change logs | Knowledge base | All
    var entryTabs = document.getElementById('memoEntryTabs');
    if (entryTabs) {
      entryTabs.querySelectorAll('button').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var next = btn.dataset.etype || 'all';
          if (state.entryTab === next) return;
          state.entryTab = next;
          saveTab(next);
          entryTabs.querySelectorAll('button').forEach(function (b) {
            b.classList.toggle('active', b === btn);
          });
          renderCategoryBar();
          if (!state.composerOpen) renderComposer(false);
          fetchMemos(false);
        });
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

    renderCategoryBar();
    renderStats();
    renderComposer(false);
    renderTimeline();
  }

  function renderStats() {
    var s = state.summary || {
      total: 0, log_count: 0, knowledge_count: 0, ai_count: 0, human_count: 0, pinned_count: 0,
    };
    updateNavBadges(s.total);
    var set = function (id, val) { var el = document.getElementById(id); if (el) el.textContent = String(val || 0); };
    set('mcntLog', s.log_count);
    set('mcntKnow', s.knowledge_count);
    set('mcntEntryAll', s.total);
    set('mcntAll', s.total);
    set('mcntAi', s.ai_count);
    set('mcntHuman', s.human_count);

    var statsEl = document.getElementById('memoStats');
    if (statsEl) {
      statsEl.innerHTML = (s.pinned_count > 0 ? '<span class="tag warn">📌 ' + C.fmt(s.pinned_count) + '</span>' : '');
    }
  }

  // =========================================================================
  // Dual-Mode Composer (Change Log vs Knowledge Card + Live Markdown Preview)
  // =========================================================================
  function categoryOptionsHtml(entryType, selectedCat) {
    var cats = entryType === 'knowledge' ? KNOWLEDGE_CATEGORIES : LOG_CATEGORIES;
    var fallback = entryType === 'knowledge' ? 'competitor' : 'note';
    var chosen = cats.some(function (c) { return c.id === selectedCat; }) ? selectedCat : fallback;
    return cats.map(function (c) {
      return '<option value="' + c.id + '"' + (c.id === chosen ? ' selected' : '') + '>'
        + c.icon + ' ' + esc(catLabel(c.id)) + '</option>';
    }).join('');
  }

  function bindMarkdownPreviewToggle(wrapEl, textareaEl) {
    if (!wrapEl || !textareaEl) return;
    var previewEl = wrapEl.querySelector('.memo-md-preview');
    var tabs = wrapEl.querySelectorAll('[data-md-tab]');
    tabs.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var mode = btn.dataset.mdTab;
        tabs.forEach(function (b) { b.classList.toggle('active', b === btn); });
        if (mode === 'preview') {
          var raw = textareaEl.value || '';
          previewEl.innerHTML = raw.trim()
            ? renderSafeMarkdown(raw)
            : '<p class="muted" style="margin:0">' + te('Nothing to preview yet.') + '</p>';
          textareaEl.hidden = true;
          previewEl.hidden = false;
        } else {
          previewEl.hidden = true;
          textareaEl.hidden = false;
          textareaEl.focus();
        }
      });
    });
  }

  function renderComposer(focusTitle) {
    var host = document.getElementById('memoComposerHost');
    if (!host) return;

    if (!state.composerOpen) {
      var preferKnow = state.entryTab === 'knowledge';
      host.innerHTML = ''
        + '<div class="memo-quick-bar-wrap">'
        + '  <button type="button" class="memo-quick-bar" id="memoQuickBar">'
        + '    <span class="mqb-ico">' + (preferKnow ? '📚' : '✍️') + '</span>'
        + '    <span class="mqb-ph">' + (preferKnow
              ? te('Document competitor analysis, SEO keyword strategy, audience insights, or lessons (Markdown supported)…')
              : te('Quickly add a site memo, release note, SEO action, or reminder…'))
        + '    </span>'
        + '    <span class="mqb-cta">' + (preferKnow ? te('Add knowledge') : te('Add memo')) + '</span>'
        + '  </button>'
        + '</div>';
      var qb = document.getElementById('memoQuickBar');
      if (qb) qb.addEventListener('click', function () {
        state.composerType = state.entryTab === 'knowledge' ? 'knowledge' : 'log';
        state.composerOpen = true;
        renderComposer(true);
      });
      return;
    }

    var isKnow = state.composerType === 'knowledge';
    var titlePh = isKnow
      ? te('e.g. Competitor matrix & traffic moat / Core long-tail keyword strategy / AdSense RPM lessons')
      : te('e.g. Updated pricing table copy / Built 5 backlinks / Fixed mobile checkout');
    var bodyPh = isKnow
      ? te('Supports Markdown: # Headings, - lists, **bold**, `code`, [links](https://...), and | tables |… (Cmd/Ctrl + Enter to submit)')
      : te('What changed, why, scope of impact, and metrics to watch… (Cmd/Ctrl + Enter to submit)');

    host.innerHTML = ''
      + '<form class="panel memo-composer' + (isKnow ? ' is-knowledge-form' : '') + '" id="memoCreateForm">'
      + '  <div class="memo-comp-mode">'
      + '    <div class="memo-seg" id="mcModeSeg">'
      + '      <button type="button" data-cmode="log" class="' + (!isKnow ? 'active' : '') + '">📋 ' + te('Write change memo') + '</button>'
      + '      <button type="button" data-cmode="knowledge" class="' + (isKnow ? 'active' : '') + '">📚 ' + te('Save site knowledge') + '</button>'
      + '    </div>'
      + '    <span class="muted" style="font-size:12px">'
      + (isKnow ? te('Knowledge cards render Markdown & do not add chart release flags by default.') : te('Chronological record of releases, SEO/ops actions, or manual notes.'))
      + '    </span>'
      + '  </div>'
      + '  <div class="memo-comp-row">'
      + '    <div class="memo-field memo-f-title">'
      + '      <label for="mcTitle">' + te('Title') + ' <span style="color:var(--bad)">*</span></label>'
      + '      <input id="mcTitle" name="title" type="text" maxlength="200" required placeholder="' + titlePh + '">'
      + '    </div>'
      + '    <div class="memo-field memo-f-cat">'
      + '      <label for="mcCategory">' + te('Category') + '</label>'
      + '      <select id="mcCategory" name="category">' + categoryOptionsHtml(state.composerType) + '</select>'
      + '    </div>'
      + '  </div>'
      + '  <div class="memo-field memo-md-editor" id="mcBodyWrap">'
      + '    <div class="memo-field-head">'
      + '      <label for="mcBody">' + te('Details') + (isKnow ? ' <span class="muted">(Markdown)</span>' : '') + '</label>'
      + '      <div class="memo-md-tabs">'
      + '        <button type="button" class="active" data-md-tab="write">' + te('Write') + '</button>'
      + '        <button type="button" data-md-tab="preview">' + te('Preview') + '</button>'
      + '      </div>'
      + '    </div>'
      + '    <textarea id="mcBody" name="body" rows="' + (isKnow ? '6' : '4') + '" placeholder="' + bodyPh + '"></textarea>'
      + '    <div class="memo-md memo-md-preview" hidden></div>'
      + '  </div>'
      + '  <div class="memo-meta-grid">'
      + '    <div class="memo-field">'
      + '      <label for="mcVersion">' + te('Version / Commit') + '</label>'
      + '      <input id="mcVersion" name="version" type="text" maxlength="80" placeholder="' + (isKnow ? 'v1 / Q4-2026' : 'v1.4.0 / a1b2c3d') + '">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="mcUrl">' + te('URL / PR / Commit') + '</label>'
      + '      <input id="mcUrl" name="url" type="url" maxlength="500" placeholder="https://…">'
      + '    </div>'
      + '    <div class="memo-field">'
      + '      <label for="mcTags">' + te('Tags (comma-separated)') + '</label>'
      + '      <input id="mcTags" name="tags" type="text" maxlength="200" placeholder="' + (isKnow ? 'competitor, pricing, seo' : 'seo, homepage, launch') + '">'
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
      + '      <label class="memo-chk" id="mcAnnotateWrap"' + (isKnow ? ' hidden' : '') + '><input type="checkbox" id="mcAnnotate"> 🚩 <span>' + te('Also mark on traffic chart') + '</span></label>'
      + '      <label class="memo-chk"><input type="checkbox" id="mcPinned"> 📌 <span>' + te('Pin to top') + '</span></label>'
      + '    </div>'
      + '    <div class="memo-comp-acts">'
      + '      <span class="memo-err" id="mcErr"></span>'
      + '      <span class="muted memo-kbd-hint">⌘/Ctrl + Enter</span>'
      + '      <button type="button" class="btn" id="mcCancel">' + te('Cancel') + '</button>'
      + '      <button type="submit" class="btn primary" id="mcSubmit">' + (isKnow ? te('Save knowledge') : te('Save memo')) + '</button>'
      + '    </div>'
      + '  </div>'
      + '</form>';

    var form = document.getElementById('memoCreateForm');
    bindMarkdownPreviewToggle(document.getElementById('mcBodyWrap'), document.getElementById('mcBody'));

    // Mode toggle inside composer preserves already typed title/body/url/tags!
    var modeSeg = document.getElementById('mcModeSeg');
    if (modeSeg) {
      modeSeg.querySelectorAll('button').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var nextType = btn.dataset.cmode === 'knowledge' ? 'knowledge' : 'log';
          if (nextType === state.composerType) return;
          var draft = {
            title: form.querySelector('#mcTitle').value,
            body: form.querySelector('#mcBody').value,
            version: form.querySelector('#mcVersion').value,
            url: form.querySelector('#mcUrl').value,
            tags: form.querySelector('#mcTags').value,
            occurred: form.querySelector('#mcOccurred').value,
            author: form.querySelector('#mcAuthor').value,
            pinned: form.querySelector('#mcPinned').checked,
          };
          state.composerType = nextType;
          renderComposer(false);
          var f2 = document.getElementById('memoCreateForm');
          if (f2) {
            f2.querySelector('#mcTitle').value = draft.title;
            f2.querySelector('#mcBody').value = draft.body;
            f2.querySelector('#mcVersion').value = draft.version;
            f2.querySelector('#mcUrl').value = draft.url;
            f2.querySelector('#mcTags').value = draft.tags;
            f2.querySelector('#mcOccurred').value = draft.occurred;
            f2.querySelector('#mcAuthor').value = draft.author;
            f2.querySelector('#mcPinned').checked = draft.pinned;
          }
        });
      });
    }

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
    var isKnow = state.composerType === 'knowledge';
    var alsoAnnotate = isKnow ? false : !!form.querySelector('#mcAnnotate').checked;

    var payload = {
      entry_type: state.composerType,
      title: title,
      body: form.querySelector('#mcBody').value || '',
      category: form.querySelector('#mcCategory').value || (isKnow ? 'reference' : 'note'),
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
      // If user is on the opposite single-type tab, switch to the created entry's tab so they see it immediately
      if (state.entryTab !== 'all' && state.entryTab !== state.composerType) {
        state.entryTab = state.composerType;
        saveTab(state.entryTab);
        document.querySelectorAll('#memoEntryTabs button').forEach(function (b) {
          b.classList.toggle('active', b.dataset.etype === state.entryTab);
        });
        renderCategoryBar();
      }
      renderComposer(false);
      await fetchMemos(false);
      if (alsoAnnotate && window.PVDeep && window.PVDeep.loadAnnotations) {
        window.PVDeep.loadAnnotations().then(function () {
          if (C.onAnnotationsChanged) C.onAnnotationsChanged();
        }).catch(function () {});
      }
    } catch (e) {
      if (errEl) errEl.textContent = (e && e.message) || t('save failed');
      if (btn) { btn.disabled = false; btn.textContent = isKnow ? t('Save knowledge') : t('Save memo'); }
    }
  }

  // =========================================================================
  // Card / Timeline Rendering
  // =========================================================================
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
    var isKnowView = state.entryTab === 'knowledge';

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
      } else if (isKnowView) {
        host.innerHTML = '<div class="panel memo-empty">'
          + '<div class="memo-empty-ico">📚</div>'
          + '<b>' + te('No knowledge cards for this site yet') + '</b>'
          + '<p class="muted">' + te('Capture competitor teardowns, SEO keyword playbooks, audience/monetization insights, and lessons learned — Markdown tables & incremental updates supported.') + '</p>'
          + '<button type="button" class="btn primary sm" id="memoEmptyAddKnow">📚 ' + te('Add first knowledge card') + '</button>'
          + '</div>';
        var akBtn = document.getElementById('memoEmptyAddKnow');
        if (akBtn) akBtn.addEventListener('click', function () {
          state.composerType = 'knowledge';
          state.composerOpen = true;
          renderComposer(true);
        });
      } else {
        host.innerHTML = '<div class="panel memo-empty">'
          + '<div class="memo-empty-ico">📝</div>'
          + '<b>' + te('No memos for this site yet') + '</b>'
          + '<p class="muted">' + te('Record your first change note above, or let AI agents log releases & site knowledge automatically via create_site_memo.') + '</p>'
          + '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">'
          + '  <button type="button" class="btn sm" id="memoEmptyAdd">＋ ' + te('Add first memo') + '</button>'
          + '  <button type="button" class="btn primary sm" id="memoEmptyAddK">📚 ' + te('Add first knowledge card') + '</button>'
          + '</div>'
          + '</div>';
        var addBtn = document.getElementById('memoEmptyAdd');
        if (addBtn) addBtn.addEventListener('click', function () {
          state.composerType = 'log';
          state.composerOpen = true;
          renderComposer(true);
        });
        var addKBtn = document.getElementById('memoEmptyAddK');
        if (addKBtn) addKBtn.addEventListener('click', function () {
          state.composerType = 'knowledge';
          state.composerOpen = true;
          renderComposer(true);
        });
      }
      return;
    }

    var cardsHtml = state.items.map(function (m) {
      var isKnow = m.entry_type === 'knowledge';
      var cat = CAT_MAP[m.category] || (isKnow ? CAT_MAP.reference : CAT_MAP.note);
      var isAi = m.author_type === 'ai';

      var entryBadge = state.entryTab === 'all'
        ? (isKnow
          ? '<span class="memo-badge memo-type-know">📚 ' + te('Knowledge') + '</span>'
          : '<span class="memo-badge memo-type-log">📋 ' + te('Change log') + '</span>')
        : '';
      var srcBadge = isAi
        ? '<span class="memo-badge memo-src-ai">🤖 ' + te('AI record') + '</span>'
        : '<span class="memo-badge memo-src-human">✍️ ' + te('Manual memo') + '</span>';
      var catBadge = '<span class="memo-badge memo-cat ' + cat.cls + '">' + cat.icon + ' ' + esc(catLabel(cat.id)) + '</span>';
      var pinBadge = m.pinned ? '<span class="memo-badge memo-pin-badge">📌 ' + te('Pinned') + '</span>' : '';
      var verBadge = m.version ? '<code class="memo-ver">' + esc(m.version) + '</code>' : '';
      var annBadge = m.annotation_id ? '<span class="memo-ann-tag" title="' + te('Synced to traffic trend chart') + '">🚩 ' + te('Chart marked') + '</span>' : '';
      var rel = fmtRelative(m.occurred_at);
      var updatedHint = (m.updated_at && m.updated_at !== m.created_at)
        ? (' · ' + t('updated') + ' ' + fmtDateTime(m.updated_at))
        : '';
      var timeTitle = m.occurred_at + updatedHint;

      var bodyText = m.body || '';
      var expanded = !!state.expandedIds[m.id];
      var clampLimit = isKnow ? 1800 : 620;
      var lineLimit = isKnow ? 24 : 10;
      var isLong = bodyText.length > clampLimit || bodyText.split('\n').length > lineLimit;

      var bodyHtml = '';
      if (bodyText) {
        if (isKnow) {
          bodyHtml = '<div class="memo-body memo-md' + (isLong && !expanded ? ' is-clamped is-kb-clamped' : '') + '">'
            + renderSafeMarkdown(bodyText) + '</div>'
            + (isLong
              ? '<button type="button" class="btn link sm memo-expand" data-exp="' + esc(m.id) + '">'
                + (expanded ? te('Collapse') : te('Show full note')) + '</button>'
              : '');
        } else {
          bodyHtml = '<div class="memo-body' + (isLong && !expanded ? ' is-clamped' : '') + '">' + esc(bodyText) + '</div>'
            + (isLong
              ? '<button type="button" class="btn link sm memo-expand" data-exp="' + esc(m.id) + '">'
                + (expanded ? te('Collapse') : te('Show full note')) + '</button>'
              : '');
        }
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

      return '<article class="memo-card'
        + (m.pinned ? ' is-pinned' : '')
        + (isKnow ? ' is-knowledge' : ' is-log')
        + (isAi ? ' is-ai' : ' is-human')
        + '" data-mid="' + esc(m.id) + '">'
        + (!isKnowView ? '  <div class="memo-rail-dot" aria-hidden="true"></div>' : '')
        + '  <div class="memo-card-in">'
        + '    <div class="memo-card-top">'
        + '      <div class="memo-badges">'
        +          pinBadge + entryBadge + srcBadge + catBadge + verBadge + annBadge
        + '      </div>'
        + '      <div class="memo-card-acts">'
        + '        <button type="button" class="memo-append-btn" data-append="' + esc(m.id) + '" title="' + te('Append a follow-up note without overwriting') + '">＋ ' + te('Append') + '</button>'
        + '        <button type="button" class="memo-act-btn' + (m.pinned ? ' active' : '') + '" data-pin="' + esc(m.id) + '" title="' + (m.pinned ? te('Unpin') : te('Pin to top')) + '" aria-label="' + (m.pinned ? te('Unpin') : te('Pin to top')) + '">📌</button>'
        + '        <button type="button" class="memo-act-btn" data-edit="' + esc(m.id) + '" title="' + te('Edit') + '" aria-label="' + te('Edit') + '">✏️</button>'
        + '        <button type="button" class="memo-act-btn danger" data-del="' + esc(m.id) + '" title="' + te('Delete') + '" aria-label="' + te('Delete') + '">🗑️</button>'
        + '      </div>'
        + '    </div>'
        + '    <h3 class="memo-title">' + esc(m.title) + '</h3>'
        + '    <div class="memo-byline">'
        + (m.author_name ? '<span class="memo-author">' + esc(m.author_name) + '</span><span class="memo-dot">·</span>' : '')
        + '      <time datetime="' + esc(m.occurred_at) + '" title="' + esc(timeTitle) + '">' + esc(fmtDateTime(m.occurred_at)) + (rel ? ' <span class="memo-rel">(' + esc(rel) + ')</span>' : '') + '</time>'
        + (updatedHint ? '<span class="memo-rel">' + esc(updatedHint) + '</span>' : '')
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

    var containerClass = isKnowView ? 'memo-kb-list' : 'memo-timeline';
    host.innerHTML = '<div class="' + containerClass + '">' + cardsHtml + '</div>' + moreHtml;

    host.querySelectorAll('[data-append]').forEach(function (btn) {
      btn.addEventListener('click', function () { openAppendModal(btn.dataset.append); });
    });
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
        entry_type: state.entryTab === 'all' ? 'all' : state.entryTab,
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

      if (!state.loadedOnce) {
        state.loadedOnce = true;
        if ((state.summary.total || 0) === 0 && !state.composerOpen) {
          state.composerType = state.entryTab === 'knowledge' ? 'knowledge' : 'log';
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

  // =========================================================================
  // Incremental Append Modal (`append_body`)
  // =========================================================================
  function openAppendModal(memoId) {
    var item = state.items.find(function (x) { return x.id === memoId; });
    if (!item) return;

    var isKnow = item.entry_type === 'knowledge';
    var dateStamp = todayIsoDate();
    var autoHeadingLabel = isZh()
      ? ('自动添加日期小标题（### ' + dateStamp + ' 补充）')
      : ('Prepend date heading (### ' + dateStamp + ' Update)');

    var html = '<form id="memoAppendForm" class="memo-edit-form">'
      + '<div class="hub-card" style="margin-bottom:4px">'
      + '  <div style="font-weight:600;color:var(--text)">' + esc(item.title) + '</div>'
      + '  <div class="muted" style="font-size:12px;margin-top:3px">' + te('Appends cleanly to the bottom without overwriting existing content.') + '</div>'
      + '</div>'
      + '<div class="memo-field memo-md-editor" id="maBodyWrap">'
      + '  <div class="memo-field-head">'
      + '    <label for="maBody">' + te('Follow-up content') + (isKnow ? ' <span class="muted">(Markdown)</span>' : '') + '</label>'
      + '    <div class="memo-md-tabs">'
      + '      <button type="button" class="active" data-md-tab="write">' + te('Write') + '</button>'
      + '      <button type="button" data-md-tab="preview">' + te('Preview') + '</button>'
      + '    </div>'
      + '  </div>'
      + '  <textarea id="maBody" rows="6" required placeholder="' + te('Add new competitor intel, updated metrics, takeaways, or next actions… (Cmd/Ctrl + Enter to append)') + '"></textarea>'
      + '  <div class="memo-md memo-md-preview" hidden></div>'
      + '</div>'
      + '<div class="memo-comp-foot">'
      + '  <label class="memo-chk"><input type="checkbox" id="maDateHdr" checked> <span>' + esc(autoHeadingLabel) + '</span></label>'
      + '  <div class="memo-comp-acts">'
      + '    <span class="memo-err" id="maErr"></span>'
      + '    <button type="button" class="btn" id="maCancel">' + te('Cancel') + '</button>'
      + '    <button type="submit" class="btn primary" id="maSave">＋ ' + te('Append note') + '</button>'
      + '  </div>'
      + '</div>'
      + '</form>';

    C.openModal(t('Append follow-up note'), html);
    var form = document.getElementById('memoAppendForm');
    if (!form) return;
    var ta = document.getElementById('maBody');
    bindMarkdownPreviewToggle(document.getElementById('maBodyWrap'), ta);

    var submitAppend = async function () {
      var errEl = document.getElementById('maErr');
      var btn = document.getElementById('maSave');
      if (errEl) errEl.textContent = '';

      var text = (ta.value || '').trim();
      if (!text) {
        if (errEl) errEl.textContent = t('Please enter content to append.');
        ta.focus();
        return;
      }
      var withDate = !!form.querySelector('#maDateHdr').checked;
      var heading = isZh() ? ('### ' + dateStamp + ' 补充') : ('### ' + dateStamp + ' Update');
      var appendBody = withDate ? (heading + '\n' + text) : text;

      if (btn) { btn.disabled = true; btn.textContent = t('saving…'); }
      try {
        await apiMemos('PATCH', '/' + encodeURIComponent(memoId), { append_body: appendBody });
        state.expandedIds[memoId] = true; // show freshly appended section immediately
        C.closeModal();
        await fetchMemos(false);
      } catch (e) {
        if (errEl) errEl.textContent = (e && e.message) || t('save failed');
        if (btn) { btn.disabled = false; btn.textContent = '＋ ' + t('Append note'); }
      }
    };

    var cancelBtn = document.getElementById('maCancel');
    if (cancelBtn) cancelBtn.addEventListener('click', C.closeModal);
    form.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        submitAppend();
      }
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      submitAppend();
    });
    if (ta) ta.focus();
  }

  // =========================================================================
  // Pin, Edit & Delete Modals
  // =========================================================================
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
    var curEntryType = item.entry_type === 'knowledge' ? 'knowledge' : 'log';

    var html = '<form id="memoEditForm" class="memo-edit-form">'
      + '<div class="memo-comp-row">'
      + '  <div class="memo-field memo-f-title">'
      + '    <label for="meTitle">' + te('Title') + ' <span style="color:var(--bad)">*</span></label>'
      + '    <input id="meTitle" type="text" maxlength="200" required value="' + esc(item.title) + '">'
      + '  </div>'
      + '  <div class="memo-field memo-f-cat">'
      + '    <label for="meEntryType">' + te('Entry type') + '</label>'
      + '    <select id="meEntryType">'
      + '      <option value="log"' + (curEntryType === 'log' ? ' selected' : '') + '>📋 ' + te('Change log') + '</option>'
      + '      <option value="knowledge"' + (curEntryType === 'knowledge' ? ' selected' : '') + '>📚 ' + te('Knowledge') + '</option>'
      + '    </select>'
      + '  </div>'
      + '</div>'
      + '<div class="memo-field memo-md-editor" id="meBodyWrap">'
      + '  <div class="memo-field-head">'
      + '    <label for="meBody">' + te('Details') + ' <span class="muted">(Markdown)</span></label>'
      + '    <div class="memo-md-tabs">'
      + '      <button type="button" class="active" data-md-tab="write">' + te('Write') + '</button>'
      + '      <button type="button" data-md-tab="preview">' + te('Preview') + '</button>'
      + '    </div>'
      + '  </div>'
      + '  <textarea id="meBody" rows="7">' + esc(item.body || '') + '</textarea>'
      + '  <div class="memo-md memo-md-preview" hidden></div>'
      + '</div>'
      + '<div class="hub-grid">'
      + '  <label>' + te('Category') + '<select id="meCategory">' + categoryOptionsHtml(curEntryType, item.category) + '</select></label>'
      + '  <label>' + te('Author') + '<input id="meAuthor" type="text" maxlength="80" value="' + esc(item.author_name || '') + '"></label>'
      + '  <label>' + te('Version / Commit') + '<input id="meVersion" type="text" maxlength="80" value="' + esc(item.version || '') + '"></label>'
      + '  <label>' + te('Occurred at') + '<input id="meOccurred" type="datetime-local" value="' + esc(toLocalInputValue(item.occurred_at)) + '"></label>'
      + '  <label class="full-span">' + te('URL / PR / Commit') + '<input id="meUrl" type="url" maxlength="500" value="' + esc(item.url || '') + '"></label>'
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
    var box = document.querySelector('#modal .modal-box');
    if (box) box.classList.add('wide');
    var form = document.getElementById('memoEditForm');
    if (!form) return;
    bindMarkdownPreviewToggle(document.getElementById('meBodyWrap'), document.getElementById('meBody'));

    var etSel = document.getElementById('meEntryType');
    var catSel = document.getElementById('meCategory');
    if (etSel && catSel) {
      etSel.addEventListener('change', function () {
        catSel.innerHTML = categoryOptionsHtml(etSel.value, catSel.value);
      });
    }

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
          entry_type: form.querySelector('#meEntryType').value || curEntryType,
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
    // Deferred: site.html triggers PVMemos.refreshBadge() after above-the-fold
    // overview settles so badge fetches don't compete with initial load.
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
    syncBadge: syncBadge,
    refreshBadge: refreshBadge,
    rerender: rerender,
    renderMarkdown: renderSafeMarkdown,
  };
})();
