/**
 * pvuv.ai theme controller — loaded synchronously in <head> before paint so
 * there is zero flash of wrong theme. Supports 'system' (default, light-first
 * when OS is light), 'light', and 'dark', persisted in localStorage.
 */
(function () {
  var KEY = 'pvuv.theme';
  var VALID = { system: 1, light: 1, dark: 1 };
  var mql = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function readPref() {
    try {
      var v = localStorage.getItem(KEY);
      if (v && VALID[v]) return v;
    } catch (e) { /* storage blocked */ }
    return 'system';
  }

  function resolve(pref) {
    if (pref === 'light' || pref === 'dark') return pref;
    return (mql && mql.matches) ? 'dark' : 'light';
  }

  var pref = readPref();
  var resolved = resolve(pref);

  function apply() {
    resolved = resolve(pref);
    var root = document.documentElement;
    root.setAttribute('data-theme', pref);
    root.setAttribute('data-resolved-theme', resolved);
    root.style.colorScheme = resolved;
  }

  apply();

  if (mql) {
    var onSys = function () {
      if (pref !== 'system') return;
      var prev = resolved;
      apply();
      if (resolved !== prev) {
        document.dispatchEvent(new CustomEvent('pvuv:theme', { detail: { pref: pref, resolved: resolved } }));
      }
    };
    if (mql.addEventListener) mql.addEventListener('change', onSys);
    else if (mql.addListener) mql.addListener(onSys);
  }

  function set(next) {
    if (!VALID[next]) return;
    pref = next;
    try { localStorage.setItem(KEY, pref); } catch (e) { /* ignore */ }
    apply();
    document.querySelectorAll('select[data-theme-select]').forEach(function (el) {
      if (el.value !== pref) el.value = pref;
    });
    document.dispatchEvent(new CustomEvent('pvuv:theme', { detail: { pref: pref, resolved: resolved } }));
  }

  function labelFor(code) {
    var t = (window.PVI18N && window.PVI18N.t) ? window.PVI18N.t : function (s) { return s; };
    if (code === 'system') return t('System theme');
    if (code === 'light') return t('Light');
    return t('Dark');
  }

  function renderSelect(el) {
    if (!el) return;
    el.innerHTML = ['system', 'light', 'dark'].map(function (c) {
      return '<option value="' + c + '"' + (c === pref ? ' selected' : '') + '>' + labelFor(c) + '</option>';
    }).join('');
    el.value = pref;
  }

  function mountSelect(el) {
    if (!el) return;
    el.setAttribute('data-theme-select', '1');
    renderSelect(el);
    el.addEventListener('change', function () { set(el.value); });
    document.addEventListener('pvuv:lang', function () { renderSelect(el); });
  }

  window.PVTHEME = {
    get: function () { return pref; },
    resolved: function () { return resolved; },
    set: set,
    mountSelect: mountSelect,
  };
})();
