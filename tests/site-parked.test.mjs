import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-site-lifecycle-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('shared/agent-keys.ts'))};
export * from ${JSON.stringify(path.resolve('shared/ids.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/site-lifecycle.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/mcp-http.ts'))};
export { default as apiWorker } from ${JSON.stringify(path.resolve('workers/api/src/index.ts'))};
export { default as consoleWorker } from ${JSON.stringify(path.resolve('workers/console/src/index.ts'))};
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
const localMcp = await import(pathToFileURL(path.resolve('mcp/tools.mjs')).href);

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
        return {
          success: true,
          meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
        };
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

function createMemoryKv() {
  const store = new Map();
  const ops = [];
  return {
    store,
    ops,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, v); ops.push(['put', k]); },
    async delete(k) { store.delete(k); ops.push(['delete', k]); },
  };
}

async function makeSessionCookie(hmacKey, userId = 'admin') {
  const payload = btoa(JSON.stringify({ u: userId, exp: Date.now() + 3600_000 }))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sig = await mod.hmacSign(hmacKey, `session|${payload}`);
  return `_pvc_s=${payload}.${sig}`;
}

async function seedFixture(db, hmacKey = 'test-hmac-secret') {
  const now = Date.parse('2026-12-04T12:00:00Z');
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at)
     VALUES (?, 'admin', ?, ?, ?, ?)`,
  ).run('k3ZaYb5x', 'Drag Bike 201m', '["dragbike201.com","www.dragbike201.com"]', 'Asia/Shanghai', now - 3000);
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at)
     VALUES (?, 'admin', ?, ?, ?, ?)`,
  ).run('pdugt7Cr', 'ClassBlitz', '["classblitz.com","www.classblitz.com"]', 'Asia/Shanghai', now - 2000);
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at)
     VALUES (?, 'admin', ?, ?, ?, ?)`,
  ).run('WhMzGb57', 'AltoJam', '["altojam.com","www.altojam.com"]', 'UTC', now - 1000);

  const opsKey = await mod.mintAgentKey({
    ownerId: 'admin',
    name: 'Cloud Butler',
    scopes: ['read', 'sql', 'annotate', 'write_sites', 'webhooks'],
    siteIds: null,
    now,
  });
  const readonlyKey = await mod.mintAgentKey({
    ownerId: 'admin',
    name: 'Readonly Analyst',
    scopes: ['read', 'sql'],
    siteIds: null,
    now,
  });
  const releaseKey = await mod.mintAgentKey({
    ownerId: 'admin',
    name: 'Release Bot',
    scopes: ['read', 'annotate'],
    siteIds: null,
    now,
  });
  const scopedWriteKey = await mod.mintAgentKey({
    ownerId: 'admin',
    name: 'AltoJam Writer',
    scopes: ['read', 'write_sites'],
    siteIds: ['WhMzGb57'],
    now,
  });

  const insKey = db.sqlite.prepare(
    `INSERT INTO agent_api_keys (id, owner_id, name, key_prefix, key_hash, scopes_json, site_ids_json, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const k of [opsKey, readonlyKey, releaseKey, scopedWriteKey]) {
    insKey.run(
      k.row.id, k.row.owner_id, k.row.name, k.row.key_prefix, k.row.key_hash,
      k.row.scopes_json, k.row.site_ids_json, k.row.expires_at, k.row.created_at,
    );
  }

  const kv = createMemoryKv();
  await kv.put('site:k3ZaYb5x', JSON.stringify({
    site_id: 'k3ZaYb5x',
    allowed_domains: ['dragbike201.com', 'www.dragbike201.com'],
    adguard_mode: 'off',
    adclient: null,
    status: 'active',
    shadow_until: null,
  }));
  kv.ops.length = 0;

  const cookie = await makeSessionCookie(hmacKey, 'admin');
  const env = {
    DB: db,
    SITE_CONFIG: kv,
    HMAC_KEY: hmacKey,
    API_TOKEN: 'master-secret-token',
    ADMIN_EMAILS: 'guyuedumingx@gmail.com',
    INGEST_HOST: 'in.yohoyes.site',
  };

  return { now, env, kv, cookie, opsKey, readonlyKey, releaseKey, scopedWriteKey };
}

test('1. Migrations 0028 + 0029 are strictly additive, backfill parked rows, and create lifecycle indexes', () => {
  const mig28 = fs.readFileSync(path.resolve('migrations/0028_site_parked.sql'), 'utf8');
  const mig29 = fs.readFileSync(path.resolve('migrations/0029_site_lifecycle_status.sql'), 'utf8');
  for (const [name, sql] of [['0028', mig28], ['0029', mig29]]) {
    const noComments = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(noComments, /\bDROP\s+(TABLE|COLUMN)\b/i, `${name} must never drop tables or columns`);
  }

  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE sites (
      site_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      allowed_domains TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      status TEXT DEFAULT 'active',
      deleted_at INTEGER
    );
    INSERT INTO sites (site_id, name, owner_id, allowed_domains, created_at)
    VALUES ('k3ZaYb5x', 'Drag Bike 201m', 'admin', '["dragbike201.com"]', 1796143940639);
    INSERT INTO sites (site_id, name, owner_id, allowed_domains, created_at)
    VALUES ('pdugt7Cr', 'ClassBlitz', 'admin', '["classblitz.com"]', 1796143943623);
  `);

  sqlite.exec(mig28);
  // Simulate a site already parked under 0028 before 0029 runs
  sqlite.prepare('UPDATE sites SET parked = 1, parked_at = ? WHERE site_id = ?').run(1796409557470, 'k3ZaYb5x');
  sqlite.exec(mig29);

  const cols = sqlite.prepare('PRAGMA table_info(sites)').all().map((r) => r.name);
  assert.ok(cols.includes('parked'), 'parked column present');
  assert.ok(cols.includes('parked_at'), 'parked_at column present');
  assert.ok(cols.includes('lifecycle_status'), 'lifecycle_status column added');
  assert.ok(cols.includes('status_changed_at'), 'status_changed_at column added');

  const parkedRow = sqlite.prepare('SELECT lifecycle_status, status_changed_at, status, deleted_at FROM sites WHERE site_id = ?').get('k3ZaYb5x');
  assert.equal(parkedRow.lifecycle_status, 'parked', '0029 backfills parked=1 row');
  assert.equal(parkedRow.status_changed_at, 1796409557470, '0029 preserves parked_at timestamp');
  assert.equal(parkedRow.status, 'active');
  assert.equal(parkedRow.deleted_at, null);

  const activeRow = sqlite.prepare('SELECT lifecycle_status, status_changed_at FROM sites WHERE site_id = ?').get('pdugt7Cr');
  assert.equal(activeRow.lifecycle_status, 'active');
  assert.equal(activeRow.status_changed_at, null);

  const idxs = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='sites'").all().map((r) => r.name);
  assert.ok(idxs.includes('idx_sites_owner_parked'));
  assert.ok(idxs.includes('idx_sites_deleted_lifecycle'));
});

test('2. REST API (/api & /v1): 3-state active/sandbox/parked transitions, filtering, street-summary & ranking', async () => {
  const db = createD1();
  const { env, kv, cookie, opsKey } = await seedFixture(db);

  // Initial GET /api/sites
  const r0 = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites', { headers: { cookie } }),
    env,
  );
  assert.equal(r0.status, 200);
  const d0 = await r0.json();
  assert.equal(d0.sites.length, 3);
  assert.equal(d0.sandbox_count, 0);
  assert.equal(d0.parked_count, 0);
  assert.equal(d0.sites[0].lifecycle_status, 'active');
  assert.equal(d0.sites[0].status_changed_at, null);
  assert.equal(d0.sites[0].parked, false);
  assert.equal(d0.sites[0].sandboxed, false);

  // Move ClassBlitz to sandbox via PATCH /api/sites/:id/status
  const rSb = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/pdugt7Cr/status', {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ lifecycle_status: 'sandbox' }),
    }),
    env,
  );
  assert.equal(rSb.status, 200);
  const dSb = await rSb.json();
  assert.equal(dSb.ok, true);
  assert.equal(dSb.lifecycle_status, 'sandbox');
  assert.equal(dSb.sandboxed, true);
  assert.equal(dSb.parked, false);
  assert.equal(dSb.parked_at, null);
  assert.equal(typeof dSb.status_changed_at, 'number');
  assert.equal(dSb.changed, true);

  // Park Drag Bike 201m via PATCH /v1/sites/:id
  const rPk = await mod.apiWorker.fetch(
    new Request('https://api.yohoyes.site/v1/sites/k3ZaYb5x', {
      method: 'PATCH',
      headers: { authorization: `Bearer ${opsKey.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'parked' }),
    }),
    env,
  );
  assert.equal(rPk.status, 200);
  const dPk = await rPk.json();
  assert.equal(dPk.lifecycle_status, 'parked');
  assert.equal(dPk.parked, true);
  assert.equal(dPk.sandboxed, false);
  assert.equal(dPk.parked_at, dPk.status_changed_at);

  // Verify ingest/cron orthogonality: sites.status stays 'active', deleted_at stays NULL, KV untouched
  for (const sid of ['pdugt7Cr', 'k3ZaYb5x']) {
    const raw = db.sqlite.prepare('SELECT status, deleted_at FROM sites WHERE site_id = ?').get(sid);
    assert.equal(raw.status, 'active');
    assert.equal(raw.deleted_at, null);
  }
  assert.equal(kv.ops.length, 0, 'lifecycle transitions must never alter SITE_CONFIG KV');

  // Idempotent re-sandbox preserves status_changed_at & changed=false
  const rReSb = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/pdugt7Cr/sandbox', {
      method: 'POST',
      headers: { cookie },
    }),
    env,
  );
  assert.equal(rReSb.status, 200);
  const dReSb = await rReSb.json();
  assert.equal(dReSb.changed, false);
  assert.equal(dReSb.status_changed_at, dSb.status_changed_at);

  // GET /api/sites counts & lifecycle_status filters
  const rAll = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites', { headers: { cookie } }),
    env,
  );
  const dAll = await rAll.json();
  assert.equal(dAll.sites.length, 3);
  assert.equal(dAll.sandbox_count, 1);
  assert.equal(dAll.parked_count, 1);

  for (const [filter, expectedId] of [['active', 'WhMzGb57'], ['sandbox', 'pdugt7Cr'], ['parked', 'k3ZaYb5x']]) {
    const rf = await mod.apiWorker.fetch(
      new Request(`https://api.yohoyes.site/v1/sites?lifecycle_status=${filter}`, {
        headers: { authorization: `Bearer ${opsKey.plaintext}` },
      }),
      env,
    );
    assert.equal(rf.status, 200);
    const df = await rf.json();
    assert.equal(df.sites.length, 1);
    assert.equal(df.sites[0].site_id, expectedId);
    assert.equal(df.sites[0].lifecycle_status, filter);
  }

  // Street summary & ranking expose 3-state fields
  const rStreet = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/street-summary?period=7d', { headers: { cookie } }),
    env,
  );
  const dStreet = await rStreet.json();
  assert.equal(dStreet.sites.find((s) => s.site_id === 'pdugt7Cr').lifecycle_status, 'sandbox');
  assert.equal(dStreet.sites.find((s) => s.site_id === 'pdugt7Cr').sandboxed, true);
  assert.equal(dStreet.sites.find((s) => s.site_id === 'k3ZaYb5x').lifecycle_status, 'parked');
  assert.equal(dStreet.sites.find((s) => s.site_id === 'k3ZaYb5x').parked, true);

  const rRank = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/ranking?period=7d', { headers: { cookie } }),
    env,
  );
  const dRank = await rRank.json();
  assert.equal(dRank.sites.find((s) => s.site_id === 'pdugt7Cr').lifecycle_status, 'sandbox');
  assert.equal(dRank.sites.find((s) => s.site_id === 'k3ZaYb5x').lifecycle_status, 'parked');
  assert.equal(dRank.sites.find((s) => s.site_id === 'WhMzGb57').lifecycle_status, 'active');

  // Invalid enum & conflicting fields -> 400
  const rBad = await mod.apiWorker.fetch(
    new Request('https://api.yohoyes.site/v1/sites/pdugt7Cr/status', {
      method: 'PATCH',
      headers: { authorization: `Bearer ${opsKey.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ lifecycle_status: 'deleted' }),
    }),
    env,
  );
  assert.equal(rBad.status, 400);

  // Restore sandbox -> active clears status_changed_at
  const rRes = await mod.apiWorker.fetch(
    new Request('https://api.yohoyes.site/v1/sites/pdugt7Cr/status', {
      method: 'PATCH',
      headers: { authorization: `Bearer ${opsKey.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ lifecycle_status: 'active' }),
    }),
    env,
  );
  assert.equal(rRes.status, 200);
  const dRes = await rRes.json();
  assert.equal(dRes.lifecycle_status, 'active');
  assert.equal(dRes.status_changed_at, null);
  assert.equal(dRes.sandboxed, false);
  assert.equal(dRes.parked, false);
});

test('3. Orthogonality with recycle bin: deleting & restoring sandbox/parked sites preserves lifecycle_status & status_changed_at', async () => {
  const db = createD1();
  const { env, cookie } = await seedFixture(db);

  const r1 = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/pdugt7Cr/status', {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ lifecycle_status: 'sandbox' }),
    }),
    env,
  );
  const { status_changed_at: origChangedAt } = await r1.json();

  // Soft delete into recycle bin
  const rDel = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/pdugt7Cr/delete', {
      method: 'POST',
      headers: { cookie },
    }),
    env,
  );
  assert.equal(rDel.status, 200);

  // Blocked while trashed
  const rBlocked = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/pdugt7Cr/status', {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    }),
    env,
  );
  assert.equal(rBlocked.status, 400);

  const rMid = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites', { headers: { cookie } }),
    env,
  );
  const dMid = await rMid.json();
  assert.equal(dMid.sites.length, 2);
  assert.equal(dMid.trashed_count, 1);
  assert.equal(dMid.sandbox_count, 0);

  // Restore -> sandbox state + timestamp preserved intact
  const rRest = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/pdugt7Cr/restore', {
      method: 'POST',
      headers: { cookie },
    }),
    env,
  );
  assert.equal(rRest.status, 200);

  const rAfter = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites', { headers: { cookie } }),
    env,
  );
  const dAfter = await rAfter.json();
  assert.equal(dAfter.sites.length, 3);
  assert.equal(dAfter.sandbox_count, 1);
  const restored = dAfter.sites.find((s) => s.site_id === 'pdugt7Cr');
  assert.equal(restored.lifecycle_status, 'sandbox');
  assert.equal(restored.status_changed_at, origChangedAt);
  assert.equal(restored.sandboxed, true);
});

test('4. Remote Streamable-HTTP MCP (/mcp) & local mcp/tools.mjs: 3-state set_site_status, list_sites filter, scopes & audit', async () => {
  const db = createD1();
  const { env, opsKey, readonlyKey, releaseKey, scopedWriteKey } = await seedFixture(db);

  async function mcpCall(token, body) {
    const res = await mod.consoleWorker.fetch(
      new Request('https://analytics.yohoyes.site/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env,
    );
    return { status: res.status, json: await res.json() };
  }

  // tools/list schema checks
  const listRes = await mcpCall(opsKey.plaintext, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.equal(listRes.status, 200);
  const tools = listRes.json.result.tools;
  const setStatusTool = tools.find((t) => t.name === 'set_site_status');
  assert.ok(setStatusTool);
  assert.deepEqual(setStatusTool.inputSchema.properties.status.enum, ['active', 'sandbox', 'parked']);
  const listSitesTool = tools.find((t) => t.name === 'list_sites');
  assert.deepEqual(listSitesTool.inputSchema.properties.lifecycle_status.enum, ['all', 'active', 'sandbox', 'parked']);

  // Local MCP parity
  const localSet = localMcp.TOOLS.find((t) => t.name === 'set_site_status');
  assert.deepEqual(localSet.inputSchema.properties.status.enum, ['active', 'sandbox', 'parked']);
  const localList = localMcp.TOOLS.find((t) => t.name === 'list_sites');
  assert.deepEqual(localList.inputSchema.properties.lifecycle_status.enum, ['all', 'active', 'sandbox', 'parked']);

  // Ops key sets sandbox on ClassBlitz & parked on Drag Bike 201m
  const sbCall = await mcpCall(opsKey.plaintext, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'set_site_status', arguments: { site_id: 'pdugt7Cr', status: 'sandbox' } },
  });
  assert.equal(sbCall.json.result.isError, undefined);
  assert.equal(JSON.parse(sbCall.json.result.content[0].text).lifecycle_status, 'sandbox');

  const pkCall = await mcpCall(opsKey.plaintext, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'set_site_status', arguments: { site_id: 'k3ZaYb5x', status: 'parked' } },
  });
  assert.equal(pkCall.json.result.isError, undefined);
  assert.equal(JSON.parse(pkCall.json.result.content[0].text).lifecycle_status, 'parked');

  // list_sites default returns all 3; lifecycle_status filters each bucket accurately
  const lsAll = JSON.parse((await mcpCall(opsKey.plaintext, {
    jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_sites', arguments: {} },
  })).json.result.content[0].text);
  assert.equal(lsAll.sites.length, 3);

  for (const [st, expectedId] of [['active', 'WhMzGb57'], ['sandbox', 'pdugt7Cr'], ['parked', 'k3ZaYb5x']]) {
    const ls = JSON.parse((await mcpCall(opsKey.plaintext, {
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'list_sites', arguments: { lifecycle_status: st } },
    })).json.result.content[0].text);
    assert.equal(ls.sites.length, 1);
    assert.equal(ls.sites[0].site_id, expectedId);
  }

  // Scope guard: readonly, release-only, and site-restricted keys are denied
  for (const deniedKey of [readonlyKey, releaseKey, scopedWriteKey]) {
    const res = await mcpCall(deniedKey.plaintext, {
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'set_site_status', arguments: { site_id: 'pdugt7Cr', status: 'active' } },
    });
    assert.equal(res.json.result.isError, true, `${deniedKey.row.name} must be denied`);
  }

  const auditRows = db.sqlite.prepare("SELECT action, site_id, status FROM agent_audit_log WHERE action = 'mcp:set_site_status'").all();
  assert.ok(auditRows.some((r) => r.site_id === 'pdugt7Cr' && r.status === 'ok'));
  assert.ok(auditRows.some((r) => r.site_id === 'k3ZaYb5x' && r.status === 'ok'));
  assert.ok(auditRows.some((r) => r.site_id === 'pdugt7Cr' && r.status === 'denied'));
});

test('5. Console frontend syntax, dual collapsed Sandbox & Parked sections, Town/Ranking hiding, 3-group switcher & zh i18n', () => {
  const sitesHtml = fs.readFileSync(path.resolve('workers/console/public/sites.html'), 'utf8');
  const siteHtml = fs.readFileSync(path.resolve('workers/console/public/site.html'), 'utf8');
  const streetJs = fs.readFileSync(path.resolve('workers/console/public/street-view.js'), 'utf8');
  const i18nJs = fs.readFileSync(path.resolve('workers/console/public/i18n.js'), 'utf8');

  new Function(streetJs);
  new Function(i18nJs);
  for (const [label, html] of [['sites.html', sitesHtml], ['site.html', siteHtml]]) {
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1])
      .filter((s) => s.trim());
    assert.ok(scripts.length >= 1, `${label} has inline script`);
    for (const s of scripts) new Function(s);
  }

  // sites.html dual collapsed sections + active-only main grid + ranking toggles
  assert.match(sitesHtml, /id="sandboxSection"/);
  assert.match(sitesHtml, /id="parkedSection"/);
  assert.match(sitesHtml, /let sandboxExpanded = false;/);
  assert.match(sitesHtml, /let parkedExpanded = false;/);
  assert.match(sitesHtml, /let showSandboxInTown = false;/);
  assert.match(sitesHtml, /let showParkedInTown = false;/);
  assert.match(sitesHtml, /let showSandboxInRanking = false;/);
  assert.match(sitesHtml, /let showParkedInRanking = false;/);
  assert.match(sitesHtml, /data-act="sandbox"/);
  assert.match(sitesHtml, /data-act="park"/);
  assert.match(sitesHtml, /data-act="activate"/);
  assert.match(sitesHtml, /id="rankingShowSandbox"/);
  assert.match(sitesHtml, /id="rankingShowParked"/);

  // street-view.js dual toggles + drawer badges & quick actions
  assert.match(streetJs, /id="townSandboxToggle"/);
  assert.match(streetJs, /id="townParkedToggle"/);
  assert.match(streetJs, /dr-sandbox-pill/);
  assert.match(streetJs, /dr-parked-pill/);
  assert.match(streetJs, /data-dr-act="sandbox"/);
  assert.match(streetJs, /data-dr-act="park"/);
  assert.match(streetJs, /data-dr-act="activate"/);

  // site.html 3-group switcher + 3-state dropdown + banner
  assert.match(siteHtml, /id="siteLifecycleWrap"/);
  assert.match(siteHtml, /id="siteLifecyclePop"/);
  assert.match(siteHtml, /id="lifecycleBanner"/);
  assert.match(siteHtml, /data-group="sandbox"/);
  assert.match(siteHtml, /data-group="parked"/);
  assert.match(siteHtml, /data-set-lc="sandbox"/);
  assert.match(siteHtml, /data-set-lc="parked"/);
  assert.match(siteHtml, /data-set-lc="active"/);

  // i18n zh translations complete
  const ctx = {
    window: {},
    document: {
      documentElement: { setAttribute() {} },
      querySelectorAll() { return []; },
      dispatchEvent() {},
    },
    navigator: { language: 'zh-CN' },
    localStorage: { getItem() { return 'zh'; }, setItem() {} },
    CustomEvent: class { constructor(name, init) { this.type = name; this.detail = init?.detail; } },
  };
  ctx.window = ctx;
  vm.runInNewContext(i18nJs, ctx);
  assert.equal(ctx.window.PVI18N.lang, 'zh');
  for (const key of [
    'Active (main)', 'Active sites', 'Sandbox', 'Sandbox sites', 'Move to sandbox',
    'Switch to sandbox', 'Parked', 'Parked sites', 'Park site', 'Switch to parked',
    'Resume active', 'Lifecycle status', 'Expand', 'Collapse', 'Show sandbox', 'Show parked',
    'Still collecting data', 'Undo', 'In sandbox · {d}d', 'Sandboxed today',
  ]) {
    assert.notEqual(ctx.window.PVI18N.t(key), key, `missing zh translation for "${key}"`);
  }
});
