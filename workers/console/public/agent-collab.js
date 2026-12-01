/**
 * Phase 5: Agent Collaboration Hub, Remote MCP Config, One-Click Agent Handoff,
 * Optimization Verification Ledger (48h/7d Loop), Proactive Alerts & Onboarding Kit.
 *
 * Plain vanilla JS, zero dependencies, shared by /sites.html and /site.html.
 */
(function () {
  var lastMintedKey = '';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function t(s) { return (window.PVI18N && window.PVI18N.t) ? window.PVI18N.t(s) : s; }
  function te(s) { return esc(t(s)); }
  function fmtTs(ts) {
    if (!ts) return '–';
    try { return new Date(ts).toISOString().slice(0, 16).replace('T', ' '); } catch (e) { return '–'; }
  }
  async function guard(r) {
    if (r.status === 401) { location.href = '/login.html'; throw new Error('auth'); }
    return r;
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
      btn.textContent = t('Copied!');
      setTimeout(function () { btn.textContent = prev; }, 1600);
    }
  }

  function showModal(title, html, wide) {
    var box = document.querySelector('#modal .modal-box');
    if (box) box.classList.toggle('wide', !!wide);
    document.getElementById('modalTitle').textContent = title;
    document.getElementById('modalBody').innerHTML = html;
    document.getElementById('modal').hidden = false;
  }

  function apiBaseUrl() {
    return location.origin.replace(/^(https?:\/\/)(?:www|console|analytics)\./, '$1api.');
  }

  function buildMcpSnippets(keyPlaceholder, siteId) {
    var k = keyPlaceholder || '<your-pvuv-ak-key>';
    var mcpUrl = location.origin + '/mcp';
    var remoteJson = JSON.stringify({
      mcpServers: {
        pvuv: {
          type: 'http',
          url: mcpUrl,
          headers: {
            Authorization: 'Bearer ' + k,
          },
        },
      },
    }, null, 2);
    var orcaCmd = 'orca bot tools add pvuv ' + mcpUrl + ' --header "Authorization: Bearer ' + k + '"';
    var sid = siteId || '<site_id>';
    var cliCmd = 'export PVUV_API_URL="' + apiBaseUrl() + '"\nexport PVUV_TOKEN="' + k + '"\nnode cli/pvuv.mjs diagnose ' + sid + ' --period 7d';
    return { mcpUrl: mcpUrl, remoteJson: remoteJson, orcaCmd: orcaCmd, cliCmd: cliCmd };
  }

  // =========================================================================
  // 1. AGENT COLLABORATION HUB MODAL (Keys | Remote MCP | Alerts & Handoff | Audit)
  // =========================================================================
  var PRESET_SCOPES = {
    readonly: ['read', 'sql'],
    release: ['read', 'annotate'],
    ops: ['read', 'sql', 'annotate', 'write_sites', 'webhooks'],
    admin: ['read', 'sql', 'annotate', 'write_sites', 'webhooks', 'admin'],
  };
  var ALL_SCOPES = ['read', 'sql', 'annotate', 'write_sites', 'webhooks', 'admin'];
  var RULE_TYPES = [
    ['js_error_spike', 'JS error spike'],
    ['404_spike', '404 route spike'],
    ['traffic_drop', 'Traffic drop vs baseline'],
    ['traffic_zero', 'Zero traffic (site silent)'],
    ['traffic_spike', 'Traffic spike'],
    ['human_share_drop', 'Human share drop (bot wave)'],
    ['revenue_received', 'Revenue received'],
    ['milestone_reached', 'Visitor milestone reached'],
  ];

  async function openHub(initialTab, opts) {
    opts = opts || {};
    var activeTab = initialTab || 'keys';
    var defaultSiteId = opts.siteId || '';
    var sitesList = [];
    try {
      var sr = await (await guard(await fetch('/api/sites'))).json();
      sitesList = sr.sites || [];
    } catch (e) { sitesList = []; }

    function renderFrame() {
      var tabs = [
        ['keys', '🔑 ' + t('Scoped API keys')],
        ['mcp', '🔌 ' + t('Remote MCP & CLI')],
        ['alerts', '🔔 ' + t('Alerts & Handoff')],
        ['audit', '📜 ' + t('Audit log')],
      ];
      showModal('🤖 ' + t('Agent Collaboration Hub'),
        '<div class="hub-tabs" id="hubTabs">'
        + tabs.map(function (tb) {
          return '<button type="button" data-htab="' + tb[0] + '"' + (activeTab === tb[0] ? ' class="active"' : '') + '>' + esc(tb[1]) + '</button>';
        }).join('')
        + '</div><div id="hubBody"><p class="loading">' + te('loading…') + '</p></div>',
        true);

      document.querySelectorAll('#hubTabs button').forEach(function (b) {
        b.addEventListener('click', function () {
          activeTab = b.dataset.htab;
          document.querySelectorAll('#hubTabs button').forEach(function (x) { x.classList.toggle('active', x === b); });
          loadTab();
        });
      });
      loadTab();
    }

    async function loadTab() {
      var body = document.getElementById('hubBody');
      if (!body) return;
      body.innerHTML = '<p class="loading">' + te('loading…') + '</p>';
      if (activeTab === 'keys') await renderKeysTab(body);
      else if (activeTab === 'mcp') renderMcpTab(body);
      else if (activeTab === 'alerts') await renderAlertsTab(body);
      else if (activeTab === 'audit') await renderAuditTab(body);
    }

    async function renderKeysTab(body) {
      var d = { keys: [] };
      try { d = await (await guard(await fetch('/api/agent/keys'))).json(); } catch (e) { /* ignore */ }
      var liveKeys = (d.keys || []).filter(function (k) { return !k.revoked_at; });

      var siteOpts = '<option value="">' + te('All my sites') + '</option>'
        + sitesList.map(function (s) {
          return '<option value="' + esc(s.site_id) + '"' + (s.site_id === defaultSiteId ? ' selected' : '') + '>' + esc(s.name) + ' (' + esc(s.site_id) + ')</option>';
        }).join('');

      body.innerHTML = '<p class="muted" style="margin:0 0 12px;font-size:12.5px">'
        + te('Create fine-grained pvuv_ak_... keys for your AI agents. Only SHA-256 hashes are stored; plaintext is shown once.') + '</p>'
        + '<form id="akCreateForm" class="hub-card">'
        + '<div class="hub-grid">'
        + '<label><span>' + te('Key name') + '</span><input id="akName" required maxlength="80" placeholder="Orca Butler / Claude Code"></label>'
        + '<label><span>' + te('Role preset') + '</span><select id="akPreset">'
        + '<option value="readonly">' + te('Read-only review key (read, sql)') + '</option>'
        + '<option value="release">' + te('Release annotation key (read, annotate)') + '</option>'
        + '<option value="ops">' + te('Ops collaboration key (read, sql, annotate, sites, webhooks)') + '</option>'
        + '<option value="admin">' + te('Full admin key (admin)') + '</option>'
        + '</select></label>'
        + '<label><span>' + te('Site scope') + '</span><select id="akSite">' + siteOpts + '</select></label>'
        + '<label><span>' + te('Expires in days (optional)') + '</span><input id="akExp" type="number" min="1" max="3650" placeholder="' + esc(t('Never')) + '"></label>'
        + '</div>'
        + '<div class="scope-row" id="akScopes">'
        + ALL_SCOPES.map(function (sc) {
          var checked = PRESET_SCOPES.readonly.indexOf(sc) >= 0 ? ' checked' : '';
          return '<label class="scope-chip"><input type="checkbox" value="' + sc + '"' + checked + '> <code>' + sc + '</code></label>';
        }).join('')
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:10px;margin-top:10px">'
        + '<button type="submit" class="btn sm primary">＋ ' + te('Create scoped key') + '</button>'
        + '<span class="muted" id="akMsg" style="font-size:12px"></span>'
        + '</div>'
        + '</form>'
        + '<div id="akNewBox" class="tok-box" style="margin-top:12px" hidden>'
        + '<div style="font-size:12px;color:var(--good-text);margin-bottom:6px;font-weight:600">' + te('Copy this key now — it will never be shown again:') + '</div>'
        + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
        + '<code id="akNewVal" style="font-size:12.5px;word-break:break-all;flex:1"></code>'
        + '<button type="button" class="btn sm primary" id="akCopyNew">' + te('Copy') + '</button>'
        + '<button type="button" class="btn sm" id="akJumpMcp">' + te('Copy Remote MCP config →') + '</button>'
        + '</div></div>'
        + '<h3 style="margin:16px 0 8px">' + te('Active scoped keys') + ' (' + liveKeys.length + ')</h3>'
        + (liveKeys.length
          ? '<table><tr><th>' + te('Name') + '</th><th>' + te('Prefix') + '</th><th>' + te('Scopes') + '</th><th>' + te('Sites') + '</th><th>' + te('Last used') + '</th><th></th></tr>'
            + liveKeys.map(function (k) {
              return '<tr><td><b>' + esc(k.name) + '</b></td>'
                + '<td><code>' + esc(k.key_prefix) + '…</code></td>'
                + '<td>' + (k.scopes || []).map(function (s) { return '<span class="tag info" style="margin:1px 2px">' + esc(s) + '</span>'; }).join('') + '</td>'
                + '<td class="muted">' + (k.site_ids ? esc(k.site_ids.join(', ')) : te('all sites')) + '</td>'
                + '<td class="muted nowrap">' + (k.last_used_at ? esc(fmtTs(k.last_used_at)) : te('never used')) + '</td>'
                + '<td class="num"><button type="button" class="btn sm danger" data-ak-rev="' + esc(k.id) + '">' + te('Revoke') + '</button></td></tr>';
            }).join('') + '</table>'
          : '<p class="muted">' + te('No scoped agent keys yet. Create one above to connect Remote MCP.') + '</p>');

      var presetSel = document.getElementById('akPreset');
      presetSel.addEventListener('change', function () {
        var list = PRESET_SCOPES[presetSel.value] || ['read'];
        document.querySelectorAll('#akScopes input[type="checkbox"]').forEach(function (cb) {
          cb.checked = list.indexOf(cb.value) >= 0;
        });
      });

      document.getElementById('akCreateForm').addEventListener('submit', async function (e) {
        e.preventDefault();
        var msg = document.getElementById('akMsg');
        var scopes = [];
        document.querySelectorAll('#akScopes input:checked').forEach(function (cb) { scopes.push(cb.value); });
        if (!scopes.length) scopes = ['read'];
        var siteVal = document.getElementById('akSite').value;
        var expDays = parseInt(document.getElementById('akExp').value, 10);
        msg.textContent = t('creating…');
        try {
          var r = await guard(await fetch('/api/agent/keys', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name: document.getElementById('akName').value.trim(),
              scopes: scopes,
              site_ids: siteVal ? [siteVal] : null,
              expires_in_days: expDays > 0 ? expDays : undefined,
            }),
          }));
          var res = await r.json();
          if (!r.ok) { msg.style.color = 'var(--bad-text)'; msg.textContent = res.error || t('failed'); return; }
          lastMintedKey = res.key;
          msg.style.color = 'var(--good-text)';
          msg.textContent = t('Created!');
          document.getElementById('akName').value = '';
          await renderKeysTab(body);
          var box = document.getElementById('akNewBox');
          var val = document.getElementById('akNewVal');
          if (box && val) {
            val.textContent = lastMintedKey;
            box.hidden = false;
            document.getElementById('akCopyNew').onclick = function (ev) { copyText(lastMintedKey, ev.target); };
            document.getElementById('akJumpMcp').onclick = function () {
              activeTab = 'mcp';
              document.querySelectorAll('#hubTabs button').forEach(function (x) { x.classList.toggle('active', x.dataset.htab === 'mcp'); });
              loadTab();
            };
          }
        } catch (err) {
          msg.style.color = 'var(--bad-text)';
          msg.textContent = t('failed');
        }
      });

      body.querySelectorAll('[data-ak-rev]').forEach(function (btn) {
        btn.addEventListener('click', async function () {
          if (!confirm(t('Revoke this key? Agents using it will be rejected immediately.'))) return;
          await guard(await fetch('/api/agent/keys/' + encodeURIComponent(btn.dataset.akRev), { method: 'DELETE' }));
          renderKeysTab(body);
        });
      });
    }

    function renderMcpTab(body) {
      var sidForSnip = defaultSiteId || (sitesList[0] && sitesList[0].site_id) || '<site_id>';
      var sn = buildMcpSnippets(lastMintedKey || '<your-pvuv-ak-key>', sidForSnip);
      var inHost = location.hostname.replace(/^(www|console|analytics)\./, 'in.');
      var s2sUrl = 'https://' + inHost + '/v1/s2s/event';
      var s2sCurl = 'curl -X POST "' + s2sUrl + '" \\\n'
        + '  -H "Authorization: Bearer ' + (lastMintedKey || '<your-pvuv-ak-or-s2s-key>') + '" \\\n'
        + '  -H "Content-Type: application/json" \\\n'
        + '  -d \'{"site_id":"' + sidForSnip + '","event_name":"ai_generation_success","path":"/generate","external_user_id":"usr_42","revenue":9.99,"currency":"USD"}\'';
      body.innerHTML = '<p class="muted" style="margin:0 0 12px;font-size:12.5px">'
        + te('Connect Antigravity, Claude Code, Codex, Cursor, or Orca Butlers directly via Remote Streamable-HTTP MCP — zero local server install needed.') + '</p>'
        + '<div class="hub-card" style="margin-bottom:12px">'
        + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">'
        + '<div><b>' + te('Remote MCP Endpoint') + '</b> · <code>' + esc(sn.mcpUrl) + '</code></div>'
        + '<button type="button" class="btn sm" id="mcpProbeBtn">🔍 ' + te('Test /mcp connectivity') + '</button>'
        + '</div>'
        + '<div id="mcpProbeOut" class="muted" style="font-size:12px;margin-top:6px"></div>'
        + '</div>'
        + '<h3>1. ' + te('Remote Streamable-HTTP MCP JSON (Antigravity / Claude Code / Codex / Cursor)') + '</h3>'
        + '<pre class="code-block" id="hubMcpJson">' + esc(sn.remoteJson) + '</pre>'
        + '<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">'
        + '<button type="button" class="btn sm primary" id="copyHubMcp">' + te('Copy Remote MCP JSON') + '</button>'
        + (!lastMintedKey ? '<button type="button" class="btn sm" id="quickMintBtn">⚡ ' + te('Generate read-only key & fill') + '</button>' : '')
        + '</div>'
        + '<h3 style="margin-top:16px">2. ' + te('Orca Butler one-line attach') + '</h3>'
        + '<pre class="code-block">' + esc(sn.orcaCmd) + '</pre>'
        + '<button type="button" class="btn sm" style="margin-top:6px" id="copyOrcaCmd">' + te('Copy Orca command') + '</button>'
        + '<h3 style="margin-top:16px">3. ' + te('CLI 1-call diagnosis') + '</h3>'
        + '<pre class="code-block">' + esc(sn.cliCmd) + '</pre>'
        + '<button type="button" class="btn sm" style="margin-top:6px" id="copyCliCmd">' + te('Copy CLI commands') + '</button>'
        + '<h3 style="margin-top:16px">4. ' + te('Server-Side Events API (S2S · AdBlocker-proof)') + '</h3>'
        + '<pre class="code-block">' + esc(s2sCurl) + '</pre>'
        + '<button type="button" class="btn sm" style="margin-top:6px" id="copyS2sCmd">' + te('Copy S2S curl') + '</button>';

      document.getElementById('copyHubMcp').onclick = function (ev) { copyText(sn.remoteJson, ev.target); };
      document.getElementById('copyOrcaCmd').onclick = function (ev) { copyText(sn.orcaCmd, ev.target); };
      document.getElementById('copyCliCmd').onclick = function (ev) { copyText(sn.cliCmd, ev.target); };
      document.getElementById('copyS2sCmd').onclick = function (ev) { copyText(s2sCurl, ev.target); };

      var qm = document.getElementById('quickMintBtn');
      if (qm) {
        qm.onclick = async function () {
          qm.disabled = true;
          try {
            var r = await guard(await fetch('/api/agent/keys', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: 'Remote MCP Read-Only', preset: 'readonly' }),
            }));
            var d = await r.json();
            if (r.ok && d.key) {
              lastMintedKey = d.key;
              renderMcpTab(body);
            }
          } catch (e) { qm.disabled = false; }
        };
      }

      document.getElementById('mcpProbeBtn').onclick = async function () {
        var out = document.getElementById('mcpProbeOut');
        out.textContent = t('checking…');
        try {
          var r = await fetch('/mcp');
          var d = await r.json();
          out.style.color = r.ok ? 'var(--good-text)' : 'var(--bad-text)';
          out.textContent = r.ok
            ? ('✅ ' + d.server.name + ' v' + d.server.version + ' · ' + d.protocol + ' · ' + d.tools_count + ' ' + t('tools ready'))
            : ('HTTP ' + r.status);
        } catch (e) {
          out.style.color = 'var(--bad-text)';
          out.textContent = t('failed');
        }
      };
    }

    async function renderAlertsTab(body) {
      var [whRes, ruleRes, delRes] = await Promise.all([
        guard(await fetch('/api/agent/handoff-webhooks')).then(function (r) { return r.json(); }).catch(function () { return { webhooks: [] }; }),
        guard(await fetch('/api/alert-rules')).then(function (r) { return r.json(); }).catch(function () { return { rules: [] }; }),
        guard(await fetch('/api/alert-deliveries?limit=20')).then(function (r) { return r.json(); }).catch(function () { return { deliveries: [] }; }),
      ]);
      var hooks = whRes.webhooks || [];
      var rules = ruleRes.rules || [];
      var delivs = delRes.deliveries || [];

      var siteOpts = '<option value="*">' + te('All sites (*)') + '</option>'
        + sitesList.map(function (s) {
          return '<option value="' + esc(s.site_id) + '"' + (s.site_id === defaultSiteId ? ' selected' : '') + '>' + esc(s.name) + '</option>';
        }).join('');

      body.innerHTML = '<h3>1. ' + te('Agent Handoff Webhook (Orca Automation / Coding Worker)') + '</h3>'
        + '<p class="muted" style="margin:0 0 8px;font-size:12px">' + te('Used by one-click "Hand off to Agent" buttons and 48h/7d verification verdict notifications.') + '</p>'
        + (hooks.length
          ? '<table style="margin-bottom:10px"><tr><th>' + te('Name') + '</th><th>' + te('Format') + '</th><th>URL</th><th></th></tr>'
            + hooks.map(function (h) {
              return '<tr><td><b>' + esc(h.name) + '</b></td><td><span class="tag info">' + esc(h.webhook_format) + '</span></td>'
                + '<td class="muted" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(h.webhook_url) + '">' + esc(h.webhook_url) + '</td>'
                + '<td class="num"><button type="button" class="btn sm danger" data-hwh-del="' + esc(h.id) + '">×</button></td></tr>';
            }).join('') + '</table>'
          : '')
        + '<form id="hwhForm" class="hub-card" style="margin-bottom:16px"><div class="hub-grid">'
        + '<label><span>' + te('Name') + '</span><input id="hwhName" required value="Orca Automation Webhook" maxlength="80"></label>'
        + '<label><span>' + te('Format') + '</span><select id="hwhFmt"><option value="orca">Orca Webhook</option><option value="generic">Generic JSON</option><option value="feishu">Feishu / Lark</option><option value="slack">Slack</option><option value="telegram">Telegram</option></select></label>'
        + '<label class="full-span"><span>Webhook URL</span><input id="hwhUrl" required type="url" placeholder="https://..."></label>'
        + '<label class="full-span"><span>' + te('Optional Authorization header') + '</span><input id="hwhAuth" placeholder="Bearer ..."></label>'
        + '</div><div style="display:flex;gap:8px;align-items:center;margin-top:8px"><button type="submit" class="btn sm primary">' + te('Save handoff webhook') + '</button><span id="hwhMsg" class="muted" style="font-size:12px"></span></div></form>'

        + '<h3>2. ' + te('Proactive Anomaly & Crash Alert Rules') + '</h3>'
        + (rules.length
          ? '<table style="margin-bottom:12px"><tr><th>' + te('Rule') + '</th><th>' + te('Site') + '</th><th>' + te('Type') + '</th><th>' + te('Format') + '</th><th>' + te('Cooldown') + '</th><th></th></tr>'
            + rules.map(function (r) {
              return '<tr><td><b>' + esc(r.name) + '</b></td>'
                + '<td><code>' + esc(r.site_id) + '</code></td>'
                + '<td><span class="tag">' + esc(r.rule_type) + '</span></td>'
                + '<td><span class="tag info">' + esc(r.webhook_format) + '</span></td>'
                + '<td class="muted">' + esc(r.cooldown_minutes) + 'm</td>'
                + '<td class="num nowrap">'
                + '<button type="button" class="btn sm" data-alr-test="' + esc(r.id) + '">' + te('Send test alert') + '</button> '
                + '<button type="button" class="btn sm danger" data-alr-del="' + esc(r.id) + '">×</button>'
                + '</td></tr>';
            }).join('') + '</table><div id="alrTestMsg" class="muted" style="font-size:12px;margin-bottom:10px"></div>'
          : '<p class="muted" style="margin:0 0 10px;font-size:12.5px">' + te('No proactive alert rules configured yet.') + '</p>')

        + '<form id="alrForm" class="hub-card" style="margin-bottom:16px"><div class="hub-grid">'
        + '<label><span>' + te('Rule name') + '</span><input id="alrName" required placeholder="JS Error Crash Alert" maxlength="100"></label>'
        + '<label><span>' + te('Target site') + '</span><select id="alrSite">' + siteOpts + '</select></label>'
        + '<label><span>' + te('Rule type') + '</span><select id="alrType">'
        + RULE_TYPES.map(function (rt) { return '<option value="' + rt[0] + '">' + te(rt[1]) + '</option>'; }).join('')
        + '</select></label>'
        + '<label><span>' + te('Threshold (number)') + '</span><input id="alrThresh" type="number" step="any" value="5"></label>'
        + '<label><span>' + te('Webhook format') + '</span><select id="alrFmt"><option value="orca">Orca Webhook</option><option value="feishu">Feishu / Lark</option><option value="slack">Slack</option><option value="telegram">Telegram</option><option value="generic">Generic JSON</option></select></label>'
        + '<label><span>' + te('Cooldown (minutes)') + '</span><input id="alrCool" type="number" min="5" max="10080" value="180"></label>'
        + '<label class="full-span"><span>Webhook URL</span><input id="alrUrl" required type="url" placeholder="https://..."></label>'
        + '</div><div style="display:flex;gap:8px;align-items:center;margin-top:8px"><button type="submit" class="btn sm primary">＋ ' + te('Add alert rule') + '</button><span id="alrMsg" class="muted" style="font-size:12px"></span></div></form>'

        + '<h3>3. ' + te('Recent Alert Deliveries') + '</h3>'
        + (delivs.length
          ? '<table><tr><th>' + te('Time') + '</th><th>' + te('Site') + '</th><th>' + te('Alert') + '</th><th class="num">HTTP</th></tr>'
            + delivs.map(function (dl) {
              return '<tr><td class="muted nowrap">' + esc(fmtTs(dl.created_at)) + '</td>'
                + '<td><code>' + esc(dl.site_id) + '</code></td>'
                + '<td>' + esc(dl.title) + '</td>'
                + '<td class="num"><span class="tag ' + (dl.ok ? 'good' : 'bad') + '">' + (dl.http_status || 'ERR') + '</span></td></tr>';
            }).join('') + '</table>'
          : '<p class="muted" style="font-size:12.5px">' + te('No deliveries recorded yet.') + '</p>');

      document.getElementById('hwhForm').addEventListener('submit', async function (e) {
        e.preventDefault();
        var msg = document.getElementById('hwhMsg');
        var r = await guard(await fetch('/api/agent/handoff-webhooks', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: document.getElementById('hwhName').value.trim(),
            webhook_format: document.getElementById('hwhFmt').value,
            webhook_url: document.getElementById('hwhUrl').value.trim(),
            auth_header: document.getElementById('hwhAuth').value.trim() || undefined,
          }),
        }));
        var d = await r.json().catch(function () { return {}; });
        if (!r.ok) { msg.style.color = 'var(--bad-text)'; msg.textContent = d.error || t('save failed'); return; }
        renderAlertsTab(body);
      });

      body.querySelectorAll('[data-hwh-del]').forEach(function (b) {
        b.onclick = async function () {
          await guard(await fetch('/api/agent/handoff-webhooks/' + encodeURIComponent(b.dataset.hwhDel), { method: 'DELETE' }));
          renderAlertsTab(body);
        };
      });

      document.getElementById('alrForm').addEventListener('submit', async function (e) {
        e.preventDefault();
        var msg = document.getElementById('alrMsg');
        var threshVal = Number(document.getElementById('alrThresh').value);
        var r = await guard(await fetch('/api/alert-rules', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: document.getElementById('alrName').value.trim(),
            site_id: document.getElementById('alrSite').value,
            rule_type: document.getElementById('alrType').value,
            threshold: Number.isFinite(threshVal) ? { threshold: threshVal } : {},
            webhook_format: document.getElementById('alrFmt').value,
            cooldown_minutes: parseInt(document.getElementById('alrCool').value, 10) || 180,
            webhook_url: document.getElementById('alrUrl').value.trim(),
          }),
        }));
        var d = await r.json().catch(function () { return {}; });
        if (!r.ok) { msg.style.color = 'var(--bad-text)'; msg.textContent = d.error || t('save failed'); return; }
        renderAlertsTab(body);
      });

      body.querySelectorAll('[data-alr-del]').forEach(function (b) {
        b.onclick = async function () {
          await guard(await fetch('/api/alert-rules/' + encodeURIComponent(b.dataset.alrDel), { method: 'DELETE' }));
          renderAlertsTab(body);
        };
      });

      body.querySelectorAll('[data-alr-test]').forEach(function (b) {
        b.onclick = async function () {
          var out = document.getElementById('alrTestMsg');
          b.disabled = true;
          if (out) out.textContent = t('Sending test alert…');
          try {
            var r = await guard(await fetch('/api/alert-rules/' + encodeURIComponent(b.dataset.alrTest) + '/test', { method: 'POST' }));
            var d = await r.json();
            if (out) {
              out.style.color = d.ok ? 'var(--good-text)' : 'var(--bad-text)';
              out.textContent = (d.ok ? '✅ ' : '⚠ ') + 'HTTP ' + (d.http_status || 0) + (d.response_body ? ' · ' + d.response_body.slice(0, 120) : '');
            }
            setTimeout(function () { renderAlertsTab(body); }, 1000);
          } catch (e) {
            if (out) { out.style.color = 'var(--bad-text)'; out.textContent = t('failed'); }
            b.disabled = false;
          }
        };
      });
    }

    async function renderAuditTab(body) {
      var d = { entries: [] };
      try { d = await (await guard(await fetch('/api/agent/audit?limit=80'))).json(); } catch (e) { /* ignore */ }
      var rows = d.entries || [];
      body.innerHTML = '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">'
        + '<span class="muted" style="font-size:12.5px">' + te('Every SQL sandbox call, release annotation, site creation, webhook edit, and denied access attempt is logged here.') + '</span>'
        + '<button type="button" class="btn sm" id="auditRefresh">' + te('Refresh') + '</button></div>'
        + (rows.length
          ? '<table><tr><th>' + te('Time') + '</th><th>' + te('Key') + '</th><th>' + te('Action') + '</th><th>' + te('Site') + '</th><th>' + te('Summary') + '</th><th>' + te('Status') + '</th></tr>'
            + rows.map(function (e) {
              var cls = e.status === 'ok' ? 'good' : e.status === 'denied' ? 'bad' : 'warn';
              return '<tr><td class="muted nowrap">' + esc(fmtTs(e.created_at)) + '</td>'
                + '<td class="nowrap"><b>' + esc(e.key_name) + '</b></td>'
                + '<td><code>' + esc(e.action) + '</code></td>'
                + '<td class="muted">' + esc(e.site_id || '–') + '</td>'
                + '<td style="max-width:260px;word-break:break-word;font-size:12px" class="muted">' + esc(e.summary || '') + '</td>'
                + '<td><span class="tag ' + cls + '">' + esc(e.status) + '</span></td></tr>';
            }).join('') + '</table>'
          : '<p class="muted">' + te('No agent calls audited yet.') + '</p>');
      document.getElementById('auditRefresh').onclick = function () { renderAuditTab(body); };
    }

    renderFrame();
  }

  // =========================================================================
  // 2. UPGRADED CONNECT AI MODAL (Remote Streamable-HTTP MCP first!)
  // =========================================================================
  function openConnectAiModal(siteId) {
    var sn = buildMcpSnippets(lastMintedKey || '<your-pvuv-ak-key>', siteId);
    showModal('🤖 ' + t('Connect AI'),
      '<p class="muted" style="margin:0 0 12px;font-size:13px">'
      + te('Connect Antigravity, Claude Code, Codex, Cursor, or Orca directly to this instance over Remote Streamable-HTTP MCP (32 tools including 1-call diagnosis & read-only SQL).') + '</p>'
      + '<h3>1. ' + te('Remote Streamable-HTTP MCP config') + '</h3>'
      + '<pre class="code-block" id="caiMcpJson">' + esc(sn.remoteJson) + '</pre>'
      + '<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">'
      + '<button type="button" class="btn sm primary" id="caiCopyMcp">' + te('Copy Remote MCP config') + '</button>'
      + '<button type="button" class="btn sm" id="caiQuickKey">⚡ ' + te('Create read-only key now') + '</button>'
      + '<button type="button" class="btn sm" id="caiOpenHub">⚙ ' + te('Agent Collaboration Hub') + ' →</button>'
      + '</div>'
      + '<h3 style="margin-top:16px">2. ' + te('Orca Butler attach') + '</h3>'
      + '<pre class="code-block" id="caiOrca">' + esc(sn.orcaCmd) + '</pre>'
      + '<h3 style="margin-top:16px">3. ' + te('CLI 1-call diagnosis') + '</h3>'
      + '<pre class="code-block" id="caiCli">' + esc(sn.cliCmd) + '</pre>',
      true);

    document.getElementById('caiCopyMcp').onclick = function (ev) {
      copyText(document.getElementById('caiMcpJson').textContent, ev.target);
    };
    document.getElementById('caiOpenHub').onclick = function () { openHub('keys', { siteId: siteId }); };
    document.getElementById('caiQuickKey').onclick = async function (ev) {
      var btn = ev.target;
      btn.disabled = true;
      btn.textContent = t('creating…');
      try {
        var r = await guard(await fetch('/api/agent/keys', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'AI Assistant (Read-Only)', preset: 'readonly', site_ids: siteId ? [siteId] : null }),
        }));
        var d = await r.json();
        if (r.ok && d.key) {
          lastMintedKey = d.key;
          openConnectAiModal(siteId);
        } else {
          btn.textContent = d.error || t('failed');
          btn.disabled = false;
        }
      } catch (e) {
        btn.textContent = t('failed');
        btn.disabled = false;
      }
    };
  }

  // =========================================================================
  // 3. ONE-CLICK "HAND OFF TO AGENT / COPY DIAGNOSIS PACKET" MODAL
  // =========================================================================
  async function openHandoffModal(siteId, payload) {
    payload = payload || {};
    var defaultWin = Number(payload.verify_window_hours) || 48;
    showModal('🤖 ' + t('Hand off to Agent'),
      '<p class="muted" style="margin:0 0 10px;font-size:12.5px">'
      + te('Log this issue into the Optimization Verification Ledger and either copy a structured Agent Diagnosis Packet (Markdown) or dispatch directly to your configured Orca/Agent webhook.') + '</p>'
      + '<div class="hub-card" style="margin-bottom:12px">'
      + '<div class="hub-grid">'
      + '<label class="full-span"><span>' + te('Issue title') + '</span><input id="hoTitle" value="' + esc(payload.title || '') + '" maxlength="180"></label>'
      + '<label><span>' + te('Target path / element') + '</span><input id="hoPath" value="' + esc(payload.target_path || '/') + '"></label>'
      + '<label><span>' + te('Verification window') + '</span><select id="hoWin">'
      + '<option value="48"' + (defaultWin < 120 ? ' selected' : '') + '>' + te('48 hours post-release') + '</option>'
      + '<option value="168"' + (defaultWin >= 120 ? ' selected' : '') + '>' + te('7 days (168h) post-release') + '</option>'
      + '</select></label>'
      + '</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">'
      + '<button type="button" class="btn sm primary" id="hoCreateCopy">📋 ' + te('Log & copy diagnosis packet') + '</button>'
      + '<button type="button" class="btn sm" id="hoDispatch">🚀 ' + te('Dispatch to Agent webhook') + '</button>'
      + '<span id="hoStatus" class="muted" style="font-size:12px;align-self:center"></span>'
      + '</div></div>'
      + '<div id="hoPacketWrap" hidden>'
      + '<h3 style="margin:8px 0 6px">' + te('Agent Diagnosis Packet (Markdown)') + '</h3>'
      + '<pre class="code-block" id="hoPacketMd" style="max-height:280px;overflow:auto"></pre>'
      + '</div>',
      true);

    var createdItemId = payload.existing_item_id || null;

    async function ensureItemAndPacket() {
      var title = document.getElementById('hoTitle').value.trim() || payload.title || 'Optimization task';
      var targetPath = document.getElementById('hoPath').value.trim() || null;
      var win = parseInt(document.getElementById('hoWin').value, 10) || 48;
      if (!createdItemId) {
        var r = await guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/optimizations', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: title,
            source_type: payload.source_type || 'manual',
            target_path: targetPath,
            metric_key: payload.metric_key || 'friction_score',
            baseline_value: typeof payload.baseline_value === 'number' ? payload.baseline_value : undefined,
            target_direction: payload.target_direction || undefined,
            verify_window_hours: win,
            agent_context: payload.agent_context || undefined,
            include_packet: true,
          }),
        }));
        var d = await r.json();
        if (!r.ok) throw new Error(d.error || 'failed');
        createdItemId = d.item ? d.item.id : d.id;
        return d.packet;
      }
      var r2 = await guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/optimizations/' + encodeURIComponent(createdItemId) + '/handoff', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dispatch_webhook: false }),
      }));
      return await r2.json();
    }

    document.getElementById('hoCreateCopy').onclick = async function (ev) {
      var st = document.getElementById('hoStatus');
      st.textContent = t('building packet…');
      try {
        var pkt = await ensureItemAndPacket();
        var md = pkt && pkt.markdown ? pkt.markdown : '';
        document.getElementById('hoPacketMd').textContent = md;
        document.getElementById('hoPacketWrap').hidden = false;
        await copyText(md, ev.target);
        st.style.color = 'var(--good-text)';
        st.textContent = '✅ ' + t('Logged in Optimization Ledger & copied to clipboard!');
      } catch (err) {
        st.style.color = 'var(--bad-text)';
        st.textContent = err.message || t('failed');
      }
    };

    document.getElementById('hoDispatch').onclick = async function () {
      var st = document.getElementById('hoStatus');
      st.textContent = t('dispatching…');
      try {
        await ensureItemAndPacket();
        var r = await guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/optimizations/' + encodeURIComponent(createdItemId) + '/handoff', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ dispatch_webhook: true }),
        }));
        var d = await r.json();
        if (!r.ok) throw new Error(d.error || t('dispatch failed'));
        if (d.packet && d.packet.markdown) {
          document.getElementById('hoPacketMd').textContent = d.packet.markdown;
          document.getElementById('hoPacketWrap').hidden = false;
        }
        st.style.color = d.ok ? 'var(--good-text)' : 'var(--bad-text)';
        st.textContent = d.ok
          ? ('✅ ' + t('Dispatched to') + ' ' + d.webhook_name + ' (HTTP ' + d.http_status + ')')
          : ('⚠ HTTP ' + d.http_status + ' ' + (d.response_preview || ''));
      } catch (err) {
        st.style.color = 'var(--bad-text)';
        st.textContent = err.message || t('failed');
      }
    };
  }

  // =========================================================================
  // 4. OPTIMIZATION VERIFICATION LEDGER (48h / 7d Closed Loop)
  // =========================================================================
  var OPT_STATUS = {
    open:               { cls: '',     label: 'Open' },
    handed_off:         { cls: 'info', label: 'Handed off' },
    deployed:           { cls: 'warn', label: 'Deployed · awaiting check' },
    verified_improved:  { cls: 'good', label: 'Verified improved' },
    verified_unchanged: { cls: '',     label: 'Unchanged' },
    verified_regressed: { cls: 'bad',  label: 'Regressed' },
    dismissed:          { cls: '',     label: 'Dismissed' },
  };

  async function renderOptimizationLedger(container, siteId, compact) {
    if (!container) return;
    container.innerHTML = '<div class="panel"><p class="loading">' + te('loading…') + '</p></div>';
    var items = [];
    try {
      var d = await (await guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/optimizations?limit=60'))).json();
      items = d.items || [];
    } catch (e) { items = []; }

    var openCnt = items.filter(function (x) { return x.status === 'open' || x.status === 'handed_off'; }).length;
    var depCnt = items.filter(function (x) { return x.status === 'deployed'; }).length;
    var impCnt = items.filter(function (x) { return x.status === 'verified_improved'; }).length;
    var regCnt = items.filter(function (x) { return x.status === 'verified_regressed'; }).length;

    var cards = '<div class="cards cards-4" style="margin-bottom:14px">'
      + '<div class="card"><div class="v">' + openCnt + '</div><div class="k">' + te('Open / Handed off') + '</div></div>'
      + '<div class="card"><div class="v" style="color:var(--warn-text)">' + depCnt + '</div><div class="k">' + te('Deployed · verifying') + '</div></div>'
      + '<div class="card"><div class="v" style="color:var(--good-text)">' + impCnt + '</div><div class="k">' + te('Verified improved') + '</div></div>'
      + '<div class="card"><div class="v" style="color:' + (regCnt ? 'var(--bad-text)' : 'var(--text)') + '">' + regCnt + '</div><div class="k">' + te('Regressed') + '</div></div>'
      + '</div>';

    var tableHtml = items.length
      ? '<table><tr><th>' + te('Optimization') + '</th><th>' + te('Metric') + '</th><th class="num">' + te('Baseline → Post') + '</th><th>' + te('Status') + '</th><th></th></tr>'
        + items.map(function (it) {
          var sm = OPT_STATUS[it.status] || { cls: '', label: it.status };
          var deltaTxt = it.delta_pct != null ? (' (' + (it.delta_pct > 0 ? '+' : '') + it.delta_pct + '%)') : '';
          var vals = (it.baseline_value != null ? it.baseline_value : '–')
            + (it.post_value != null ? (' → <b>' + it.post_value + '</b>' + deltaTxt) : (' <span class="muted">(' + (it.verify_window_hours || 48) + 'h)</span>'));
          var acts = '<button type="button" class="btn sm" data-opt-pkt="' + esc(it.id) + '" title="' + te('Diagnosis packet') + '">📋</button>';
          if (it.status === 'open' || it.status === 'handed_off') {
            acts += ' <button type="button" class="btn sm primary" data-opt-dep="' + esc(it.id) + '">' + te('Mark deployed') + '</button>';
          }
          if (it.status === 'deployed' || it.status.indexOf('verified_') === 0) {
            acts += ' <button type="button" class="btn sm" data-opt-ver="' + esc(it.id) + '">' + te('Verify now') + '</button>';
          }
          acts += ' <button type="button" class="btn sm danger" data-opt-del="' + esc(it.id) + '">×</button>';
          return '<tr><td><b>' + esc(it.title) + '</b>'
            + '<div class="muted" style="font-size:11.5px">' + esc(it.source_type) + (it.target_path ? ' · <code>' + esc(it.target_path) + '</code>' : '') + '</div>'
            + (it.verdict_summary ? '<div style="font-size:11.5px;margin-top:2px;color:var(--text-2)">' + esc(it.verdict_summary) + '</div>' : '')
            + '</td>'
            + '<td><code>' + esc(it.metric_key) + '</code> ' + (it.target_direction === 'up' ? '↑' : '↓') + '</td>'
            + '<td class="num nowrap">' + vals + '</td>'
            + '<td><span class="tag ' + sm.cls + '">' + te(sm.label) + '</span></td>'
            + '<td class="num nowrap">' + acts + '</td></tr>';
        }).join('') + '</table>'
      : '<p class="muted">' + te('No optimization items yet. Click "🤖 Agent" on any high-friction page, JS error, 404 route, or funnel drop-off to start a 48h/7d closed-loop fix!') + '</p>';

    var addForm = compact ? '' : (
      '<form id="optQuickForm" class="tp-add">'
      + '<input id="optQTitle" required placeholder="' + esc(t('Log manual optimization (e.g. Fix mobile CTA click area)')) + '" maxlength="180">'
      + '<input id="optQPath" placeholder="' + esc(t('Path (e.g. /pricing)')) + '" style="max-width:160px">'
      + '<select id="optQMetric" style="max-width:165px">'
      + '<option value="friction_score">friction_score ↓</option><option value="error_count">error_count ↓</option>'
      + '<option value="404_count">404_count ↓</option><option value="bounce_rate">bounce_rate ↓</option>'
      + '<option value="lcp_p75">lcp_p75 ↓</option><option value="human_share">human_share ↑</option>'
      + '</select>'
      + '<button type="submit" class="btn sm primary">＋ ' + te('Log item') + '</button>'
      + '</form>'
    );

    container.innerHTML = (compact ? '' : cards)
      + '<div class="panel"><div class="sec-head" style="margin-top:0"><h2>' + te('Optimization verification ledger') + '</h2>'
      + '<button type="button" class="all-btn" id="optOpenHub">⚙ ' + te('Agent Collaboration Hub') + '</button></div>'
      + tableHtml + addForm + '</div>';

    var hubBtn = container.querySelector('#optOpenHub');
    if (hubBtn) hubBtn.onclick = function () { openHub('alerts', { siteId: siteId }); };

    var qf = container.querySelector('#optQuickForm');
    if (qf) {
      qf.onsubmit = async function (e) {
        e.preventDefault();
        var title = container.querySelector('#optQTitle').value.trim();
        if (!title) return;
        await guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/optimizations', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: title,
            source_type: 'manual',
            target_path: container.querySelector('#optQPath').value.trim() || null,
            metric_key: container.querySelector('#optQMetric').value,
          }),
        }));
        renderOptimizationLedger(container, siteId, compact);
      };
    }

    container.querySelectorAll('[data-opt-pkt]').forEach(function (b) {
      b.onclick = function () {
        var it = items.find(function (x) { return x.id === b.dataset.optPkt; });
        if (it) openHandoffModal(siteId, { existing_item_id: it.id, title: it.title, target_path: it.target_path, verify_window_hours: it.verify_window_hours });
      };
    });
    container.querySelectorAll('[data-opt-dep]').forEach(function (b) {
      b.onclick = async function () {
        await guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/optimizations/' + encodeURIComponent(b.dataset.optDep), {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'deployed' }),
        }));
        renderOptimizationLedger(container, siteId, compact);
      };
    });
    container.querySelectorAll('[data-opt-ver]').forEach(function (b) {
      b.onclick = async function () {
        b.disabled = true;
        await guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/optimizations/' + encodeURIComponent(b.dataset.optVer) + '/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }));
        renderOptimizationLedger(container, siteId, compact);
      };
    });
    container.querySelectorAll('[data-opt-del]').forEach(function (b) {
      b.onclick = async function () {
        await guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/optimizations/' + encodeURIComponent(b.dataset.optDel), { method: 'DELETE' }));
        renderOptimizationLedger(container, siteId, compact);
      };
    });
  }

  // =========================================================================
  // 5. AGENT ONBOARDING PROMPT + INGESTION SELF-VERIFICATION
  // =========================================================================
  async function copyAgentOnboardingSpec(siteId, btn) {
    var prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = t('loading…'); }
    try {
      var r = await guard(await fetch('/api/agent/onboard-site', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ site_id: siteId }),
      }));
      var d = await r.json();
      if (!r.ok || !d.coding_agent_prompt) throw new Error(d.error || 'failed');
      await copyText(d.coding_agent_prompt);
      if (btn) {
        btn.disabled = false;
        btn.textContent = '✅ ' + t('Agent prompt copied!');
        setTimeout(function () { btn.textContent = prev; }, 2000);
      }
      return d;
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = prev; }
      return null;
    }
  }

  async function runVerifyIngestion(siteId, outEl) {
    if (!outEl) return;
    outEl.innerHTML = '<p class="loading" style="margin:8px 0">' + te('Verifying ingestion pipeline…') + '</p>';
    try {
      var r = await guard(await fetch('/api/sites/' + encodeURIComponent(siteId) + '/verify-ingestion', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ minutes: 60, check_sdk: true }),
      }));
      var d = await r.json();
      var badge = d.ok ? '<span class="tag good">✅ ' + te('Ingestion healthy') + '</span>' : '<span class="tag warn">⚠ ' + te('No recent events') + '</span>';
      outEl.innerHTML = '<div class="hub-card" style="margin-top:10px">'
        + '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">' + badge
        + '<span class="muted" style="font-size:12px">' + esc(d.totals.events) + ' ' + te('events') + ' · ' + esc(d.totals.sessions) + ' ' + te('sessions (60m)') + '</span></div>'
        + '<div class="verify-checks">'
        + (d.checks || []).map(function (c) {
          return '<div class="verify-check">' + (c.ok ? '✅' : '⚠️') + ' <b>' + esc(c.name) + '</b>: <span class="muted">' + esc(c.detail) + '</span></div>';
        }).join('')
        + '</div></div>';
    } catch (e) {
      outEl.innerHTML = '<p class="muted">' + te('failed') + '</p>';
    }
  }

  window.PVAgent = {
    openHub: openHub,
    openConnectAiModal: openConnectAiModal,
    openHandoffModal: openHandoffModal,
    renderOptimizationLedger: renderOptimizationLedger,
    copyAgentOnboardingSpec: copyAgentOnboardingSpec,
    runVerifyIngestion: runVerifyIngestion,
  };
})();
