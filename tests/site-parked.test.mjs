import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-site-parked-test-'));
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
  ).run('k3ZaYb5x', 'Drag Bike 201m', '["dragbike201.com","www.dragbike201.com"]', 'Asia/Shanghai', now - 2000);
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

test('1. Migration 0028_site_parked.sql is strictly additive and adds parked/parked_at columns + index', () => {
  const migSql = fs.readFileSync(path.resolve('migrations/0028_site_parked.sql'), 'utf8');
  const migSqlNoComments = migSql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(migSqlNoComments, /\bDROP\s+(TABLE|COLUMN)\b/i, 'migration must never drop tables or columns');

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
  `);

  sqlite.exec(migSql);

  const cols = sqlite.prepare('PRAGMA table_info(sites)').all().map((r) => r.name);
  assert.ok(cols.includes('parked'), 'parked column added');
  assert.ok(cols.includes('parked_at'), 'parked_at column added');

  const row = sqlite.prepare('SELECT parked, parked_at, status, deleted_at FROM sites WHERE site_id = ?').get('k3ZaYb5x');
  assert.equal(row.parked, 0);
  assert.equal(row.parked_at, null);
  assert.equal(row.status, 'active');
  assert.equal(row.deleted_at, null);

  const idxs = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='sites'").all().map((r) => r.name);
  assert.ok(idxs.includes('idx_sites_owner_parked'), 'idx_sites_owner_parked created');
});

test('2. REST API (/api & /v1): park/unpark endpoints, list filtering, street-summary & ranking fields', async () => {
  const db = createD1();
  const { env, kv, cookie, opsKey } = await seedFixture(db);

  // Initial GET /api/sites
  const r0 = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites', { headers: { cookie } }),
    env,
  );
  assert.equal(r0.status, 200);
  const d0 = await r0.json();
  assert.equal(d0.sites.length, 2);
  assert.equal(d0.parked_count, 0);
  assert.equal(d0.sites[0].parked, false);
  assert.equal(d0.sites[0].parked_at, null);
  assert.equal(d0.sites[0].lifecycle_status, 'active');

  // Park via PATCH /api/sites/:id/status (console session)
  const rPark = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/k3ZaYb5x/status', {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'parked' }),
    }),
    env,
  );
  assert.equal(rPark.status, 200);
  const dPark = await rPark.json();
  assert.equal(dPark.ok, true);
  assert.equal(dPark.site_id, 'k3ZaYb5x');
  assert.equal(dPark.parked, true);
  assert.equal(dPark.lifecycle_status, 'parked');
  assert.equal(dPark.changed, true);
  assert.equal(typeof dPark.parked_at, 'number');

  // Verify ingest/cron orthogonality: sites.status stays 'active', deleted_at stays NULL, KV untouched
  const rawSite = db.sqlite.prepare('SELECT status, deleted_at, parked, parked_at FROM sites WHERE site_id = ?').get('k3ZaYb5x');
  assert.equal(rawSite.status, 'active');
  assert.equal(rawSite.deleted_at, null);
  assert.equal(rawSite.parked, 1);
  assert.equal(kv.ops.length, 0, 'parking must not invalidate or alter SITE_CONFIG KV');

  // Idempotent re-park preserves parked_at and reports changed=false
  const rRePark = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/k3ZaYb5x/park', {
      method: 'POST',
      headers: { cookie },
    }),
    env,
  );
  assert.equal(rRePark.status, 200);
  const dRePark = await rRePark.json();
  assert.equal(dRePark.changed, false);
  assert.equal(dRePark.parked_at, dPark.parked_at);

  // GET /api/sites (default includes parked, parked_count = 1) vs include_parked=false
  const rAll = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites', { headers: { cookie } }),
    env,
  );
  const dAll = await rAll.json();
  assert.equal(dAll.sites.length, 2);
  assert.equal(dAll.parked_count, 1);
  const drag = dAll.sites.find((s) => s.site_id === 'k3ZaYb5x');
  assert.equal(drag.parked, true);
  assert.equal(drag.lifecycle_status, 'parked');

  const rActiveOnly = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites?include_parked=false', { headers: { cookie } }),
    env,
  );
  const dActiveOnly = await rActiveOnly.json();
  assert.equal(dActiveOnly.sites.length, 1);
  assert.equal(dActiveOnly.sites[0].site_id, 'WhMzGb57');
  assert.equal(dActiveOnly.parked_count, 1);

  // GET /v1/sites & /v1/sites/street-summary expose parked & lifecycle_status
  const rV1Sites = await mod.apiWorker.fetch(
    new Request('https://api.yohoyes.site/v1/sites', {
      headers: { authorization: `Bearer ${opsKey.plaintext}` },
    }),
    env,
  );
  assert.equal(rV1Sites.status, 200);
  const dV1Sites = await rV1Sites.json();
  assert.equal(dV1Sites.sites.find((s) => s.site_id === 'k3ZaYb5x').parked, true);
  assert.equal(dV1Sites.sites.find((s) => s.site_id === 'WhMzGb57').lifecycle_status, 'active');

  const rStreet = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/street-summary?period=7d', { headers: { cookie } }),
    env,
  );
  assert.equal(rStreet.status, 200);
  const dStreet = await rStreet.json();
  assert.equal(dStreet.sites.find((s) => s.site_id === 'k3ZaYb5x').parked, true);
  assert.equal(dStreet.sites.find((s) => s.site_id === 'k3ZaYb5x').lifecycle_status, 'parked');

  // GET /api/ranking includes parked metadata
  const rRank = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/ranking?period=7d', { headers: { cookie } }),
    env,
  );
  assert.equal(rRank.status, 200);
  const dRank = await rRank.json();
  assert.equal(dRank.sites.find((s) => s.site_id === 'k3ZaYb5x').parked, true);
  assert.equal(dRank.sites.find((s) => s.site_id === 'WhMzGb57').parked, false);

  // Validation errors: invalid status & contradictory fields
  const rBad1 = await mod.apiWorker.fetch(
    new Request('https://api.yohoyes.site/v1/sites/k3ZaYb5x', {
      method: 'PATCH',
      headers: { authorization: `Bearer ${opsKey.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'deleted' }),
    }),
    env,
  );
  assert.equal(rBad1.status, 400);

  const rBad2 = await mod.apiWorker.fetch(
    new Request('https://api.yohoyes.site/v1/sites/k3ZaYb5x/status', {
      method: 'PATCH',
      headers: { authorization: `Bearer ${opsKey.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ parked: true, status: 'active' }),
    }),
    env,
  );
  assert.equal(rBad2.status, 400);

  // Unpark via PATCH /v1/sites/:id with boolean { parked: false }
  const rUnpark = await mod.apiWorker.fetch(
    new Request('https://api.yohoyes.site/v1/sites/k3ZaYb5x', {
      method: 'PATCH',
      headers: { authorization: `Bearer ${opsKey.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ parked: false }),
    }),
    env,
  );
  assert.equal(rUnpark.status, 200);
  const dUnpark = await rUnpark.json();
  assert.equal(dUnpark.parked, false);
  assert.equal(dUnpark.parked_at, null);
  assert.equal(dUnpark.lifecycle_status, 'active');
  assert.equal(dUnpark.changed, true);
});

test('3. Orthogonality with recycle bin: deleting & restoring a parked site preserves parked state without conflict', async () => {
  const db = createD1();
  const { env, cookie } = await seedFixture(db);

  // Park first
  const r1 = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/k3ZaYb5x/status', {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'parked' }),
    }),
    env,
  );
  const { parked_at: origParkedAt } = await r1.json();

  // Move to recycle bin
  const rDel = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/k3ZaYb5x/delete', {
      method: 'POST',
      headers: { cookie },
    }),
    env,
  );
  assert.equal(rDel.status, 200);

  // Cannot toggle parked status while in recycle bin
  const rBlocked = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/k3ZaYb5x/status', {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    }),
    env,
  );
  assert.equal(rBlocked.status, 400);

  // Listed in trash, absent from /api/sites and parked_count = 0
  const rSites = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites', { headers: { cookie } }),
    env,
  );
  const dSites = await rSites.json();
  assert.equal(dSites.sites.length, 1);
  assert.equal(dSites.trashed_count, 1);
  assert.equal(dSites.parked_count, 0);

  // Restore from recycle bin -> parked state preserved cleanly
  const rRest = await mod.consoleWorker.fetch(
    new Request('https://analytics.yohoyes.site/api/sites/k3ZaYb5x/restore', {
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
  assert.equal(dAfter.sites.length, 2);
  assert.equal(dAfter.trashed_count, 0);
  assert.equal(dAfter.parked_count, 1);
  const restored = dAfter.sites.find((s) => s.site_id === 'k3ZaYb5x');
  assert.equal(restored.parked, true);
  assert.equal(restored.parked_at, origParkedAt);
  assert.equal(restored.lifecycle_status, 'parked');
});

test('4. Remote Streamable-HTTP MCP (/mcp) & local mcp/tools.mjs: list_sites, set_site_status, scopes & audit', async () => {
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

  // tools/list contains set_site_status & updated list_sites
  const listRes = await mcpCall(opsKey.plaintext, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.equal(listRes.status, 200);
  const tools = listRes.json.result.tools;
  const setStatusTool = tools.find((t) => t.name === 'set_site_status');
  assert.ok(setStatusTool, 'set_site_status exposed in remote MCP tools/list');
  assert.deepEqual(setStatusTool.inputSchema.required, ['site_id', 'status']);
  assert.deepEqual(setStatusTool.inputSchema.properties.status.enum, ['active', 'parked']);
  const listSitesTool = tools.find((t) => t.name === 'list_sites');
  assert.ok(listSitesTool.inputSchema.properties.include_parked, 'list_sites exposes include_parked option');

  // Local stdio MCP parity
  assert.ok(localMcp.TOOLS.some((t) => t.name === 'set_site_status'), 'local MCP exposes set_site_status');
  const localListTool = localMcp.TOOLS.find((t) => t.name === 'list_sites');
  assert.ok(localListTool.inputSchema.properties.include_parked, 'local MCP list_sites exposes include_parked');

  // Ops key (write_sites) parks Drag Bike 201m
  const parkCall = await mcpCall(opsKey.plaintext, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'set_site_status', arguments: { site_id: 'k3ZaYb5x', status: 'parked' } },
  });
  assert.equal(parkCall.json.result.isError, undefined);
  const parkData = JSON.parse(parkCall.json.result.content[0].text);
  assert.equal(parkData.ok, true);
  assert.equal(parkData.parked, true);
  assert.equal(parkData.lifecycle_status, 'parked');

  // list_sites default includes parked, include_parked=false excludes it
  const lsAll = await mcpCall(opsKey.plaintext, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'list_sites', arguments: {} },
  });
  const lsAllData = JSON.parse(lsAll.json.result.content[0].text);
  assert.equal(lsAllData.sites.length, 2);
  assert.equal(lsAllData.sites.find((s) => s.site_id === 'k3ZaYb5x').parked, true);
  assert.equal(lsAllData.sites.find((s) => s.site_id === 'k3ZaYb5x').lifecycle_status, 'parked');

  const lsActive = await mcpCall(opsKey.plaintext, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'list_sites', arguments: { include_parked: false } },
  });
  const lsActiveData = JSON.parse(lsActive.json.result.content[0].text);
  assert.equal(lsActiveData.sites.length, 1);
  assert.equal(lsActiveData.sites[0].site_id, 'WhMzGb57');

  // get_street_summary returns parked & lifecycle_status
  const stCall = await mcpCall(opsKey.plaintext, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'get_street_summary', arguments: { period: '7d' } },
  });
  const stData = JSON.parse(stCall.json.result.content[0].text);
  assert.equal(stData.sites.find((s) => s.site_id === 'k3ZaYb5x').parked, true);
  assert.equal(stData.sites.find((s) => s.site_id === 'k3ZaYb5x').lifecycle_status, 'parked');

  // Scope guard: readonly, release-only, and site-restricted keys are denied
  for (const deniedKey of [readonlyKey, releaseKey, scopedWriteKey]) {
    const res = await mcpCall(deniedKey.plaintext, {
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'set_site_status', arguments: { site_id: 'k3ZaYb5x', status: 'active' } },
    });
    assert.equal(res.json.result.isError, true, `${deniedKey.row.name} must be denied`);
  }

  // Audit log recorded ok + denied entries
  const auditRows = db.sqlite.prepare("SELECT action, site_id, status FROM agent_audit_log WHERE action = 'mcp:set_site_status'").all();
  assert.ok(auditRows.some((r) => r.site_id === 'k3ZaYb5x' && r.status === 'ok'), 'audit log recorded ok');
  assert.ok(auditRows.some((r) => r.site_id === 'k3ZaYb5x' && r.status === 'denied'), 'audit log recorded denied');
});

test('5. Console frontend syntax, default-collapsed parked UI, Town View hiding, site switcher grouping & zh i18n', () => {
  const sitesHtml = fs.readFileSync(path.resolve('workers/console/public/sites.html'), 'utf8');
  const siteHtml = fs.readFileSync(path.resolve('workers/console/public/site.html'), 'utf8');
  const streetJs = fs.readFileSync(path.resolve('workers/console/public/street-view.js'), 'utf8');
  const i18nJs = fs.readFileSync(path.resolve('workers/console/public/i18n.js'), 'utf8');

  // Parse every JS file and HTML inline script cleanly
  new Function(streetJs);
  new Function(i18nJs);
  for (const [label, html] of [['sites.html', sitesHtml], ['site.html', siteHtml]]) {
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1])
      .filter((s) => s.trim());
    assert.ok(scripts.length >= 1, `${label} has inline script`);
    for (const s of scripts) new Function(s);
  }

  // sites.html: default collapsed parked section, active-only main grid, town/ranking default hidden
  assert.match(sitesHtml, /id="parkedSection"/);
  assert.match(sitesHtml, /let parkedExpanded = false;/);
  assert.match(sitesHtml, /let showParkedInTown = false;/);
  assert.match(sitesHtml, /let showParkedInRanking = false;/);
  assert.match(sitesHtml, /const activeList = list\.filter\(\(s\) => !s\.parked\)/);
  assert.match(sitesHtml, /data-act="park"/);
  assert.match(sitesHtml, /data-act="unpark"/);
  assert.match(sitesHtml, /id="rankingShowParked"/);

  // street-view.js: parked toggle, drawer badge & quick actions
  assert.match(streetJs, /id="townParkedToggle"/);
  assert.match(streetJs, /dr-parked-pill/);
  assert.match(streetJs, /data-dr-act="park"/);
  assert.match(streetJs, /data-dr-act="unpark"/);

  // site.html: grouped switcher, header parked badge & toggle button, parked banner
  assert.match(siteHtml, /id="siteParkedBadge"/);
  assert.match(siteHtml, /id="siteLifecycleBtn"/);
  assert.match(siteHtml, /id="parkedBanner"/);
  assert.match(siteHtml, /data-group="parked"/);
  assert.match(siteHtml, /li\[data-id\]/);

  // Evaluate i18n.js in a minimal VM and confirm complete zh translations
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
  const requiredZhKeys = [
    'Parked',
    'Parked sites',
    'Active sites',
    'Park site',
    'Resume active',
    'Expand',
    'Collapse',
    'Show parked',
    'Still collecting data',
    'Undo',
  ];
  for (const key of requiredZhKeys) {
    const tr = ctx.window.PVI18N.t(key);
    assert.notEqual(tr, key, `missing zh translation for "${key}"`);
  }
});
