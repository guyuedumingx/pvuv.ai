import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

// Bundle Phase 5 modules into a temp ESM for Node testing
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-phase5-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('shared/agent-keys.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/auth.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/sql-sandbox.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/agent-collab.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/mcp-http.ts'))};
export { default as apiWorker } from ${JSON.stringify(path.resolve('workers/api/src/index.ts'))};
`;
const entryPath = path.join(tmpDir, 'entry.ts');
fs.writeFileSync(entryPath, entrySrc);

await build({
  entryPoints: [entryPath],
  outfile: bundlePath,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  mainFields: ['module', 'main'],
});

const mod = await import(pathToFileURL(bundlePath).href);

function createD1() {
  const sqlite = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.resolve('shared/schema.sql'), 'utf8');
  sqlite.exec(schema);

  function makeStmt(sql, binds = []) {
    return {
      bind(...args) {
        return makeStmt(sql, args.map((v) => (v === undefined ? null : v)));
      },
      async all() {
        const s = sqlite.prepare(sql);
        return { results: s.all(...binds), success: true, meta: {} };
      },
      async first(col) {
        const s = sqlite.prepare(sql);
        const row = s.get(...binds);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async run() {
        const s = sqlite.prepare(sql);
        const info = s.run(...binds);
        return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
      },
    };
  }

  return {
    sqlite,
    prepare(sql) { return makeStmt(sql); },
    async batch(stmts) {
      const res = [];
      for (const st of stmts) res.push(await st.run());
      return res;
    },
  };
}

function seedFixture(db, now = Date.parse('2026-07-10T18:00:00Z')) {
  const dayStart = Date.parse('2026-07-10T00:00:00Z');
  const prevStart = Date.parse('2026-07-09T00:00:00Z');

  const insSite = db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at)
     VALUES (?, 'admin', ?, ?, 'UTC', ?)`
  );
  insSite.run('s_sqd', 'Squad Wrapped', '["squadwrapped.com"]', prevStart);
  insSite.run('s_img', 'Imgredo', '["imgredo.com"]', prevStart);

  // Saved funnel + tracking plan on s_sqd
  db.sqlite.prepare(
    `INSERT INTO funnels (site_id, funnel_id, name, steps, created_at, updated_at)
     VALUES ('s_sqd', 'f_wrap', 'Wrap Checkout', ?, ?, ?)`
  ).run(JSON.stringify([{ type: 'page', value: '/' }, { type: 'event', value: 'purchase' }]), prevStart, prevStart);

  db.sqlite.prepare(
    `INSERT INTO tracking_plans (site_id, event_name, description, required_props, created_at, updated_at)
     VALUES ('s_sqd', 'share_result', 'Player shared wrap card', '["channel"]', ?, ?)`
  ).run(prevStart, prevStart);

  db.sqlite.prepare(
    `INSERT INTO annotations (site_id, event_date, title, category, created_at)
     VALUES ('s_sqd', '2026-07-09', 'Shipped v1.2 chart fix', 'release', ?)`
  ).run(prevStart);

  const insSe = db.sqlite.prepare(`
    INSERT INTO sessions (session_id, site_id, visitor_id, started_at, last_active_at, last_pageview_at, duration_ms, pageviews, is_bounce, entry_page, exit_page, source, channel, verdict)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '/', '/', ?, 'organic_search', ?)
  `);
  insSe.run('se_s1', 's_sqd', 'vs1', dayStart + 10 * 3600e3, dayStart + 10 * 3600e3 + 30e3, dayStart + 10 * 3600e3 + 25e3, 30e3, 2, 0, 'x.com', 'clean');
  insSe.run('se_s2', 's_sqd', 'vs2', dayStart + 12 * 3600e3, dayStart + 12 * 3600e3 + 20e3, dayStart + 12 * 3600e3 + 15e3, 20e3, 1, 1, 'google.com', 'clean');
  insSe.run('se_i1', 's_img', 'vi1', dayStart + 11 * 3600e3, dayStart + 11 * 3600e3 + 50e3, dayStart + 11 * 3600e3 + 45e3, 50e3, 2, 0, 'google.com', 'clean');

  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202607 (
      eid, site_id, ts, created_at, event, url, hostname, path, ref_domain,
      visitor_id, session_id, verdict, duration_ms, scroll_depth,
      lcp_ms, cls, inp_ms, err_count, rage_count, dead_count, quick_back_count, http_status,
      revenue, revenue_usd, props
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Squad Wrapped events: friction + JS errors + 404 + 1 purchase
  insEv.run('es1', 's_sqd', dayStart + 10 * 3600e3 + 1000, dayStart + 10 * 3600e3 + 1000, 'pageview', 'https://squadwrapped.com/', 'squadwrapped.com', '/', 'x.com', 'vs1', 'se_s1', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);
  insEv.run('es2', 's_sqd', dayStart + 10 * 3600e3 + 5000, dayStart + 10 * 3600e3 + 5000, 'page_leave', 'https://squadwrapped.com/', 'squadwrapped.com', '/', 'x.com', 'vs1', 'se_s1', 'clean', 30000, 65, 2900, 0.05, 110, 6, 3, 2, 0, 200, null, null, JSON.stringify({ err: [{ m: 'TypeError: chart is null (wrap.js:42)', n: 6 }] }));
  insEv.run('es3', 's_sqd', dayStart + 12 * 3600e3 + 1000, dayStart + 12 * 3600e3 + 1000, 'pageview', 'https://squadwrapped.com/', 'squadwrapped.com', '/', 'google.com', 'vs2', 'se_s2', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);
  insEv.run('es4', 's_sqd', dayStart + 12 * 3600e3 + 4000, dayStart + 12 * 3600e3 + 4000, '404', 'https://squadwrapped.com/legacy', 'squadwrapped.com', '/legacy', 'google.com', 'vs2', 'se_s2', 'clean', null, null, null, null, null, 0, 0, 0, 0, 404, null, null, null);
  insEv.run('es5', 's_sqd', dayStart + 10 * 3600e3 + 9000, dayStart + 10 * 3600e3 + 9000, 'purchase', 'https://squadwrapped.com/', 'squadwrapped.com', '/', 'x.com', 'vs1', 'se_s1', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, 9.99, 9.99, null);

  // Imgredo secret/isolated events (must NEVER leak into s_sqd SQL queries)
  insEv.run('ei1', 's_img', dayStart + 11 * 3600e3 + 1000, dayStart + 11 * 3600e3 + 1000, 'pageview', 'https://imgredo.com/secret-pricing', 'imgredo.com', '/secret-pricing', 'google.com', 'vi1', 'se_i1', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);

  return { now, dayStart, prevStart };
}

async function insertKey(db, opts) {
  const minted = await mod.mintAgentKey({ ownerId: 'admin', ...opts });
  await db.prepare(`
    INSERT INTO agent_api_keys (id, owner_id, name, key_prefix, key_hash, scopes_json, site_ids_json, expires_at, revoked_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    minted.row.id, minted.row.owner_id, minted.row.name, minted.row.key_prefix, minted.row.key_hash,
    minted.row.scopes_json, minted.row.site_ids_json, minted.row.expires_at, opts.revokedAt ?? null, minted.row.created_at,
  ).run();
  return minted;
}

test('1. Scoped Agent API Keys: SHA-256 hashing, scope enforcement, revocation, expiry & site restriction', async () => {
  const db = createD1();
  const { now } = seedFixture(db);
  const env = { DB: db, HMAC_KEY: 'test-hmac-secret', API_TOKEN: 'master-token-xyz' };

  const roKey = await insertKey(db, { name: 'ReadOnly Bot', scopes: ['read', 'sql'], siteIds: ['s_sqd'], now });
  const revKey = await insertKey(db, { name: 'Revoked Bot', scopes: ['admin'], revokedAt: now - 1000, now });
  const expKey = await insertKey(db, { name: 'Expired Bot', scopes: ['read'], expiresAt: now + 5000, now });
  const writeKey = await insertKey(db, { name: 'Release Bot', scopes: ['read', 'annotate'], now });

  // Plaintext is NEVER stored in D1; hash is 64-char SHA-256 hex
  const stored = db.sqlite.prepare('SELECT key_hash, key_prefix FROM agent_api_keys WHERE id = ?').get(roKey.row.id);
  assert.equal(stored.key_hash.length, 64);
  assert.notEqual(stored.key_hash, roKey.plaintext);
  assert.ok(roKey.plaintext.startsWith('pvuv_ak_'));
  assert.ok(stored.key_prefix.startsWith('pvuv_ak_'));

  // Site-restricted read-only key sees ONLY s_sqd in /v1/sites
  const rSites = await mod.apiWorker.fetch(new Request('https://api.example.com/v1/sites', {
    headers: { authorization: `Bearer ${roKey.plaintext}` },
  }), env);
  assert.equal(rSites.status, 200);
  const sitesData = await rSites.json();
  assert.deepEqual(sitesData.sites.map((s) => s.site_id), ['s_sqd']);

  // Site-restricted key is BLOCKED (403) on s_img
  const rOther = await mod.apiWorker.fetch(new Request('https://api.example.com/v1/sites/s_img/overview?period=today', {
    headers: { authorization: `Bearer ${roKey.plaintext}` },
  }), env);
  assert.equal(rOther.status, 403);

  // Read-only key is REJECTED (403) on write routes (annotations, alert rules, onboard)
  const rWriteAnn = await mod.apiWorker.fetch(new Request('https://api.example.com/v1/sites/s_sqd/annotations', {
    method: 'POST',
    headers: { authorization: `Bearer ${roKey.plaintext}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event_date: '2026-07-10', title: 'Should Fail' }),
  }), env);
  assert.equal(rWriteAnn.status, 403);

  // Release key (annotate) SUCCEEDS on POST annotations and writes audit log
  const rAnnOk = await mod.apiWorker.fetch(new Request('https://api.example.com/v1/sites/s_sqd/annotations', {
    method: 'POST',
    headers: { authorization: `Bearer ${writeKey.plaintext}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event_date: '2026-07-10', title: 'Deployed hotfix', category: 'release' }),
  }), env);
  assert.equal(rAnnOk.status, 201);
  const auditRow = db.sqlite.prepare("SELECT action, key_name, status FROM agent_audit_log WHERE action = 'api:create_annotation'").get();
  assert.equal(auditRow.key_name, 'Release Bot');
  assert.equal(auditRow.status, 'ok');

  // Revoked key is REJECTED (401)
  const rRev = await mod.apiWorker.fetch(new Request('https://api.example.com/v1/sites', {
    headers: { authorization: `Bearer ${revKey.plaintext}` },
  }), env);
  assert.equal(rRev.status, 401);

  // Expired key is REJECTED (401) once past expires_at
  await assert.rejects(
    () => mod.authenticateRequest(new Request('https://api.example.com/v1/sites', {
      headers: { authorization: `Bearer ${expKey.plaintext}` },
    }), env, now + 10_000),
    /bad or revoked agent key/,
  );

  // Master API_TOKEN starting with `pvuv_` (as minted by setup.mjs) still authenticates as master!
  const envPvuvMaster = { ...env, API_TOKEN: 'pvuv_master_secret_token_12345' };
  const masterCaller = await mod.authenticateRequest(new Request('https://api.example.com/v1/sites', {
    headers: { authorization: 'Bearer pvuv_master_secret_token_12345' },
  }), envPvuvMaster, now);
  assert.equal(masterCaller.kind, 'master');
  assert.ok(masterCaller.scopes.includes('admin'));
});

test('2. Read-Only SQL Sandbox: blocks DDL/DML/PRAGMA/multi-stmt/auth tables, enforces site_id isolation & LIMIT <= 200', async () => {
  const db = createD1();
  seedFixture(db);

  const badQueries = [
    'DROP TABLE sessions',
    'DELETE FROM sessions WHERE 1=1',
    "INSERT INTO annotations (site_id, event_date, title, created_at) VALUES ('s_sqd','2026-07-10','x',1)",
    "UPDATE sessions SET verdict = 'clean'",
    'ALTER TABLE sessions ADD COLUMN evil TEXT',
    'PRAGMA table_info(agent_api_keys)',
    'SELECT * FROM sessions; DROP TABLE sessions',
    'SELECT * FROM agent_api_keys',
    'SELECT * FROM "agent_api_keys"',
    'SELECT * FROM api_tokens',
    'SELECT * FROM users',
    'SELECT * FROM sites',
    'SELECT * FROM sqlite_master',
    'SELECT * FROM alert_rules',
    'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt) SELECT * FROM cnt',
    'SELECT * FROM main.sessions',
    'SELECT /* unclosed comment * FROM sessions',
  ];

  for (const sql of badQueries) {
    await assert.rejects(
      () => mod.executeReadonlySql(db, 's_sqd', sql),
      (err) => err.status === 400,
      `expected 400 rejection for SQL: ${sql}`,
    );
  }

  // Mandatory site_id isolation even with adversarial WHERE clause (`OR 1=1`)
  const isoEv = await mod.executeReadonlySql(db, 's_sqd', "SELECT site_id, path FROM events WHERE site_id = 's_img' OR 1=1");
  assert.ok(isoEv.row_count > 0);
  assert.ok(isoEv.rows.every((r) => r.site_id === 's_sqd'), 'events query leaked another site!');
  assert.ok(!isoEv.rows.some((r) => r.path === '/secret-pricing'), 's_img path leaked!');

  const isoSess = await mod.executeReadonlySql(db, 's_sqd', 'SELECT site_id, session_id FROM sessions');
  assert.equal(isoSess.row_count, 2);
  assert.ok(isoSess.rows.every((r) => r.site_id === 's_sqd'));

  // WITH CTE ... SELECT works seamlessly
  const cteRes = await mod.executeReadonlySql(
    db, 's_sqd',
    "WITH errs AS (SELECT path, SUM(COALESCE(err_count,0)) AS n FROM events GROUP BY path) SELECT path, n FROM errs WHERE n > 0",
  );
  assert.equal(cteRes.row_count, 1);
  assert.equal(cteRes.rows[0].path, '/');
  assert.equal(cteRes.rows[0].n, 6);

  // Hard LIMIT <= 200 cap even if 250 rows exist and caller requests LIMIT 999
  const insSess = db.sqlite.prepare(
    `INSERT INTO sessions (session_id, site_id, visitor_id, started_at, last_active_at, verdict)
     VALUES (?, 's_sqd', ?, ?, ?, 'clean')`
  );
  for (let i = 0; i < 230; i++) insSess.run(`bulk_${i}`, `bv_${i}`, 1000 + i, 2000 + i);
  const capped = await mod.executeReadonlySql(db, 's_sqd', 'SELECT session_id FROM sessions LIMIT 999', 999);
  assert.equal(capped.row_count, 200);
  assert.equal(capped.limit, 200);
  assert.equal(capped.truncated, true);

  // Schema catalog returns active partitions & sample queries
  const cat = await mod.getSchemaCatalog(db, 's_sqd');
  assert.ok(cat.active_event_partitions.includes('events_202607'));
  assert.ok(cat.sample_queries.length >= 4);
});

test('3. Remote Streamable-HTTP MCP (/mcp): initialize, tools/list, get_site_diagnosis_bundle, query_readonly_sql & scope guard', async () => {
  const db = createD1();
  const { now } = seedFixture(db);
  const env = { DB: db, HMAC_KEY: 'test-hmac-secret', API_TOKEN: 'master-token-xyz' };
  const roKey = await insertKey(db, { name: 'Orca Analyst', scopes: ['read', 'sql'], now });

  // Unauthenticated POST → 401
  const rUnauth = await mod.handleMcpHttp(new Request('https://analytics.example.com/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
  }), env, now);
  assert.equal(rUnauth.status, 401);

  // GET /mcp discovery
  const rGet = await mod.handleMcpHttp(new Request('https://analytics.example.com/mcp'), env, now);
  assert.equal(rGet.status, 200);
  const meta = await rGet.json();
  assert.equal(meta.protocol, 'streamable-http');
  assert.ok(meta.tools_count >= 30);

  const postMcp = async (body, token = roKey.plaintext) => mod.handleMcpHttp(new Request('https://analytics.example.com/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  }), env, now);

  // initialize
  const initRes = await (await postMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })).json();
  assert.equal(initRes.result.protocolVersion, '2025-03-26');
  assert.equal(initRes.result.serverInfo.name, 'pvuv.ai');

  // notifications/initialized → 202
  const notifRes = await postMcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notifRes.status, 202);

  // tools/list
  const listRes = await (await postMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  const toolNames = listRes.result.tools.map((t) => t.name);
  for (const required of [
    'get_site_diagnosis_bundle', 'list_sites', 'get_street_summary', 'get_site_briefing',
    'get_overview', 'get_growth', 'get_funnel', 'get_tracking_health', 'get_experiments',
    'get_user_paths', 'get_friction_diagnostics', 'get_retention_cohorts', 'get_scroll_and_clicks',
    'get_sessions_timeline', 'get_visitor_diary', 'get_revenue_rpv', 'list_annotations',
    'create_annotation', 'create_optimization_item', 'list_optimization_items',
    'query_readonly_sql', 'create_site_and_onboarding_spec', 'verify_site_ingestion',
    'list_alert_rules', 'upsert_alert_rule',
  ]) {
    assert.ok(toolNames.includes(required), `missing MCP tool: ${required}`);
  }

  // tools/call → get_site_diagnosis_bundle (1-call aggregator)
  const diagRpc = await (await postMcp({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'get_site_diagnosis_bundle', arguments: { site_id: 's_sqd', period: 'today' } },
  })).json();
  assert.ok(!diagRpc.result.isError);
  const diag = JSON.parse(diagRpc.result.content[0].text);
  assert.equal(diag.site.site_id, 's_sqd');
  assert.equal(diag.top_js_errors[0].count, 6);
  assert.equal(diag.top_404_urls[0].path, '/legacy');
  assert.equal(diag.biggest_funnel_dropoff.funnel_id, 'f_wrap');
  assert.equal(diag.biggest_funnel_dropoff.dropped, 1);
  assert.equal(diag.tracking_health_issues.missing[0].event_name, 'share_result');
  assert.equal(diag.recent_annotations.length, 1);
  assert.ok(diag.recommended_actions.length >= 2);

  // tools/call → query_readonly_sql
  const sqlRpc = await (await postMcp({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'query_readonly_sql', arguments: { site_id: 's_sqd', sql: 'SELECT path, COUNT(*) AS hits FROM events GROUP BY path ORDER BY hits DESC' } },
  })).json();
  assert.ok(!sqlRpc.result.isError);
  const sqlData = JSON.parse(sqlRpc.result.content[0].text);
  assert.ok(sqlData.row_count >= 2);

  // tools/call → read-only key blocked on mutating create_annotation (returns MCP isError + audit log)
  const deniedRpc = await (await postMcp({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'create_annotation', arguments: { site_id: 's_sqd', title: 'Forbidden' } },
  })).json();
  assert.equal(deniedRpc.result.isError, true);
  assert.match(deniedRpc.result.content[0].text, /insufficient scope/);
});

test('4. Optimization Ledger + Agent Handoff Packet + 48h/7d Verification Loop (improved & regressed)', async () => {
  const db = createD1();
  const { now, dayStart } = seedFixture(db);

  // Configure mock Orca handoff webhook
  await db.prepare(
    `INSERT INTO agent_handoff_webhooks (id, owner_id, name, webhook_url, webhook_format, enabled, created_at, updated_at)
     VALUES ('hwh_1', 'admin', 'Orca Worker', 'https://orca.example.com/hook', 'orca', 1, ?, ?)`
  ).bind(now, now).run();

  // Create two optimization items:
  // Item A: JS errors on '/' (baseline 6, goal down) -> post-release has 0 errors -> verified_improved
  const itemA = await mod.createOptimizationItem(db, 's_sqd', {
    title: 'Fix wrap.js null chart TypeError',
    source_type: 'error',
    target_path: '/',
    metric_key: 'error_count',
    baseline_value: 6,
    verify_window_hours: 48,
  }, now);

  // Dispatch handoff webhook & check Markdown diagnosis packet includes sample session diary
  const sentPayloads = [];
  const mockFetch = async (url, init) => {
    sentPayloads.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const ho = await mod.dispatchHandoffWebhook(db, 'admin', 's_sqd', itemA, 'https://analytics.example.com', null, now, mockFetch);
  assert.equal(ho.ok, true);
  assert.equal(ho.item.status, 'handed_off');
  assert.match(ho.packet.markdown, /PVUV Agent Diagnosis Packet/);
  assert.match(ho.packet.markdown, /Sample Affected Session Diary/);
  assert.equal(sentPayloads[0].body.event, 'pvuv.agent_handoff');

  // Mark Item A deployed -> automatically creates linked release annotation!
  const depTime = now + 1000;
  const deployedA = await mod.updateOptimizationItem(db, 's_sqd', itemA.id, { status: 'deployed' }, depTime);
  assert.equal(deployedA.status, 'deployed');
  assert.ok(deployedA.annotation_id > 0, 'expected auto-created release annotation');

  // Item B: 404 count on '/legacy' (baseline 1, goal down) -> post-release gets 4 more 404s -> verified_regressed!
  const itemB = await mod.createOptimizationItem(db, 's_sqd', {
    title: 'Redirect /legacy route',
    source_type: '404',
    target_path: '/legacy',
    metric_key: '404_count',
    baseline_value: 1,
    verify_window_hours: 48,
  }, now);
  await mod.updateOptimizationItem(db, 's_sqd', itemB.id, { status: 'deployed', create_annotation: false }, depTime);

  // Simulate 4 new 404s occurring inside post-release window for Item B
  const postTs = depTime + 6 * 3600e3;
  const insEv = db.sqlite.prepare(
    `INSERT INTO events_202607 (eid, site_id, ts, created_at, event, url, hostname, path, visitor_id, session_id, verdict, http_status)
     VALUES (?, 's_sqd', ?, ?, '404', 'https://squadwrapped.com/legacy', 'squadwrapped.com', '/legacy', 'vx', 'sx', 'clean', 404)`
  );
  for (let i = 0; i < 4; i++) insEv.run(`post404_${i}`, postTs + i * 1000, postTs + i * 1000);

  // Before 48h window elapses, cron checks 0 due items
  const early = await mod.runOptimizationVerifications(db, depTime + 24 * 3600e3, mockFetch);
  assert.equal(early.checked, 0);

  // At +49h, cron verifies BOTH items accurately!
  const after49h = await mod.runOptimizationVerifications(db, depTime + 49 * 3600e3, mockFetch);
  assert.equal(after49h.checked, 2);
  assert.equal(after49h.verified, 2);

  const resA = after49h.results.find((r) => r.id === itemA.id);
  const resB = after49h.results.find((r) => r.id === itemB.id);
  assert.equal(resA.status, 'verified_improved');
  assert.equal(resA.delta_pct, -100);
  assert.equal(resB.status, 'verified_regressed');
  assert.equal(resB.delta_pct, 300);
  assert.ok(sentPayloads.some((p) => p.body.event === 'pvuv.optimization_verified'));
});

test('5. Proactive Alert Engine: thresholds, cooldown deduplication & 5 webhook formats (generic/orca/slack/feishu/telegram)', async () => {
  const db = createD1();
  const { now } = seedFixture(db);

  // Format check for all 5 webhook formats
  const sample = {
    event: 'pvuv.alert', rule_id: 'alr_1', rule_type: 'js_error_spike', severity: 'critical',
    site_id: 's_sqd', site_name: 'Squad Wrapped', title: 'JS Error Spike', summary: '6 errors',
    metrics: { errors: 6 }, dashboard_url: 'https://analytics.example.com/site.html?id=s_sqd', triggered_at: new Date(now).toISOString(),
  };
  assert.equal(mod.formatWebhookPayload('generic', sample).event, 'pvuv.alert');
  assert.equal(mod.formatWebhookPayload('orca', sample).source, 'pvuv.ai');
  assert.ok(Array.isArray(mod.formatWebhookPayload('slack', sample).blocks));
  assert.equal(mod.formatWebhookPayload('feishu', sample).msg_type, 'interactive');
  assert.equal(mod.formatWebhookPayload('telegram', sample, { chat_id: '12345' }).parse_mode, 'HTML');
  assert.equal(mod.formatWebhookPayload('telegram', sample, { chat_id: '12345' }).chat_id, '12345');

  // Rule 1: js_error_spike >= 5 (should fire on s_sqd which has 6 errors)
  await mod.upsertAlertRule(db, 'admin', {
    site_id: '*',
    name: 'JS Crash Guard',
    rule_type: 'js_error_spike',
    threshold: { threshold: 5, window_hours: 24 },
    webhook_url: 'https://hooks.example.com/orca',
    webhook_format: 'orca',
    cooldown_minutes: 120,
  }, now);

  // Rule 2: 404_spike >= 50 (should NOT fire since only 1 404 exists)
  await mod.upsertAlertRule(db, 'admin', {
    site_id: 's_sqd',
    name: 'High 404 Alert',
    rule_type: '404_spike',
    threshold: { threshold: 50, window_hours: 24 },
    webhook_url: 'https://hooks.example.com/feishu',
    webhook_format: 'feishu',
    cooldown_minutes: 120,
  }, now);

  const delivered = [];
  const mockFetch = async (url, init) => {
    delivered.push({ url: String(url), payload: JSON.parse(init.body) });
    return new Response('ok', { status: 200 });
  };

  // Run 1: fires exactly once (Rule 1 on s_sqd)
  const r1 = await mod.evaluateAlertRules(db, now, mockFetch);
  assert.equal(r1.alerts_sent, 1);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].payload.site_id, 's_sqd');
  assert.equal(delivered[0].payload.source, 'pvuv.ai');

  // Run 2 (30 min later, inside 120m cooldown): suppressed by cooldown!
  const r2 = await mod.evaluateAlertRules(db, now + 30 * 60_000, mockFetch);
  assert.equal(r2.alerts_sent, 0);
  assert.ok(r2.skipped_cooldown >= 1);
  assert.equal(delivered.length, 1);

  // Verify delivery history recorded HTTP 200
  const hist = db.sqlite.prepare('SELECT http_status, ok, site_id FROM alert_deliveries').all();
  assert.equal(hist.length, 1);
  assert.equal(hist[0].http_status, 200);
  assert.equal(hist[0].ok, 1);
});

test('6. Agent Onboarding Kit, Ingestion Self-Verification & Zero sdk/src/f.ts impact', async () => {
  const db = createD1();
  const { now } = seedFixture(db);

  // Create new site via onboarding kit
  const spec1 = await mod.onboardSiteForAgent(db, 'admin', {
    name: 'PixelCraft',
    domains: ['pixelcraft.app'],
    archetype: 'tool',
  }, { consoleOrigin: 'https://analytics.example.com', ingestHost: 'in.example.com' }, now);
  assert.equal(spec1.created, true);
  assert.equal(spec1.archetype, 'tool');
  assert.match(spec1.embed_snippet, /https:\/\/analytics\.example\.com\/f\.js/);
  assert.match(spec1.embed_snippet, /data-api="https:\/\/in\.example\.com"/);
  assert.ok(spec1.recommended_events.some((e) => e.event_name === 'tool_export'));
  assert.match(spec1.coding_agent_prompt, /verify_site_ingestion/);

  // Idempotent second call reuses existing site by domain
  const spec2 = await mod.onboardSiteForAgent(db, 'admin', {
    name: 'PixelCraft',
    domains: ['pixelcraft.app'],
  }, { consoleOrigin: 'https://analytics.example.com', ingestHost: 'in.example.com' }, now);
  assert.equal(spec2.created, false);
  assert.equal(spec2.site_id, spec1.site_id);

  // Verify ingestion passes on s_sqd (active recent events) and fails cleanly on empty new site
  const verOk = await mod.verifySiteIngestion(db, 's_sqd', { minutes: 720, event_name: 'purchase' }, now);
  assert.equal(verOk.ok, true);
  assert.ok(verOk.totals.matched_events >= 1);

  const verEmpty = await mod.verifySiteIngestion(db, spec1.site_id, { minutes: 60 }, now);
  assert.equal(verEmpty.ok, false);
  assert.equal(verEmpty.totals.events, 0);

  // Verify SDK respects strict zero-UX-impact bundle budget (Phase 6 <= +500 B + Dual-Coexistence <= +250 B + Error Noise Filter <= +750 B over Phase 5 7325 B baseline)
  const sdkBuf = fs.readFileSync(path.resolve('sdk/dist/f.js'));
  const { gzipSync } = await import('node:zlib');
  const gzBytes = gzipSync(sdkBuf, { level: 9 }).length;
  assert.ok(gzBytes <= 7325 + 1500, `sdk/dist/f.js gzip (${gzBytes} B) exceeded Phase 6 + Dual-Coexistence + Error Noise Filter <= +1500 B budget`);
});
