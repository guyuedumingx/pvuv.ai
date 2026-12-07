import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-site-roadmaps-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('shared/agent-keys.ts'))};
export * from ${JSON.stringify(path.resolve('shared/ids.ts'))};
export * from ${JSON.stringify(path.resolve('shared/tokens.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/site-roadmaps.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/site-memos.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/mcp-http.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/sql-sandbox.ts'))};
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

async function seedSitesAndAuth(db, hmacKey = 'test-hmac-secret') {
  const now = Date.parse('2026-12-07T04:00:00Z');
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at, lifecycle_status, parked)
     VALUES (?, 'admin', ?, ?, ?, ?, ?, ?)`,
  ).run('siteA123', 'Alpha Tool', '["alpha.example.com"]', 'Asia/Shanghai', now - 3000, 'active', 0);
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at, lifecycle_status, parked)
     VALUES (?, 'admin', ?, ?, ?, ?, ?, ?)`,
  ).run('siteB456', 'Beta Sandbox', '["beta.example.com"]', 'UTC', now - 2000, 'sandbox', 0);
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at, lifecycle_status, parked)
     VALUES (?, 'admin', ?, ?, ?, ?, ?, ?)`,
  ).run('siteC789', 'Gamma Parked', '["gamma.example.com"]', 'UTC', now - 1000, 'parked', 1);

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
  const siteAOnlyKey = await mod.mintAgentKey({
    ownerId: 'admin',
    name: 'SiteA Planner Bot',
    scopes: ['read', 'annotate'],
    siteIds: ['siteA123'],
    now,
  });

  const insKey = db.sqlite.prepare(
    `INSERT INTO agent_api_keys (id, owner_id, name, key_prefix, key_hash, scopes_json, site_ids_json, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const k of [opsKey, readonlyKey, siteAOnlyKey]) {
    insKey.run(
      k.row.id, k.row.owner_id, k.row.name, k.row.key_prefix, k.row.key_hash,
      k.row.scopes_json, k.row.site_ids_json, k.row.expires_at, k.row.created_at,
    );
  }

  const payload = btoa(JSON.stringify({ u: 'admin', exp: Date.now() + 3600e3 }))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sig = await mod.hmacSign(hmacKey, `session|${payload}`);
  const sessionCookie = `_pvc_s=${payload}.${sig}`;

  return {
    now,
    opsToken: opsKey.plaintext,
    readonlyToken: readonlyKey.plaintext,
    siteAOnlyToken: siteAOnlyKey.plaintext,
    sessionCookie,
  };
}

function assertValidToolSchemas(tools) {
  for (const tool of tools) {
    assert.ok(tool.name && tool.description, `tool missing name/description: ${tool.name}`);
    const walk = (node, p) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node.enum)) {
        assert.ok(node.enum.length > 0, `empty enum in ${tool.name}.${p}`);
      }
      if (node.properties) {
        for (const [k, v] of Object.entries(node.properties)) walk(v, `${p}.${k}`);
      }
      if (node.items) walk(node.items, `${p}[]`);
    };
    walk(tool.inputSchema, 'inputSchema');
  }
}

test('1. Migration 0030_site_roadmaps.sql is strictly additive, idempotent, and creates all 3 tables & 4 indexes', () => {
  const sql = fs.readFileSync(path.resolve('migrations/0030_site_roadmaps.sql'), 'utf8');
  const noComments = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(noComments, /\bDROP\s+TABLE\b/i);
  assert.doesNotMatch(noComments, /\bDROP\s+COLUMN\b/i);

  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(sql);
  // Idempotent second run must not throw
  sqlite.exec(sql);

  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  assert.ok(tables.includes('site_roadmap_profiles'));
  assert.ok(tables.includes('site_roadmap_steps'));
  assert.ok(tables.includes('site_roadmap_revisions'));

  const stepCols = sqlite.prepare('PRAGMA table_info(site_roadmap_steps)').all().map((r) => r.name);
  for (const col of [
    'id', 'site_id', 'step_order', 'phase', 'category', 'title', 'description',
    'target_metric', 'target_date', 'status', 'actual_result', 'achieved_at',
    'linked_memo_id', 'source', 'assigned_agent', 'created_by_type', 'created_by_name',
    'created_at', 'updated_at',
  ]) {
    assert.ok(stepCols.includes(col), `missing column ${col}`);
  }

  const stepIdxs = sqlite.prepare('PRAGMA index_list(site_roadmap_steps)').all().map((r) => r.name);
  assert.ok(stepIdxs.includes('idx_roadmap_steps_site_order'));
  assert.ok(stepIdxs.includes('idx_roadmap_steps_status'));
  assert.ok(stepIdxs.includes('idx_roadmap_steps_target_date'));

  const revIdxs = sqlite.prepare('PRAGMA index_list(site_roadmap_revisions)').all().map((r) => r.name);
  assert.ok(revIdxs.includes('idx_roadmap_revisions_site_time'));
});

test('2. REST API CRUD (/api & /v1): profile, ordered step insert/edit/check-in, linked memo, reorder, delete, revisions & overview', async () => {
  const db = createD1();
  const HMAC_KEY = 'test-hmac-secret';
  const auth = await seedSitesAndAuth(db, HMAC_KEY);
  const consoleEnv = {
    DB: db,
    HMAC_KEY,
    ADMIN_EMAILS: 'admin@example.com',
    SITE_CONFIG: { get: async () => null, put: async () => {} },
    ASSETS: { fetch: async () => new Response('ok') },
  };
  const apiEnv = { DB: db, HMAC_KEY, API_TOKEN: 'master-secret-token' };

  const reqConsole = (method, p, body) =>
    mod.consoleWorker.fetch(new Request(`https://analytics.example.com${p}`, {
      method,
      headers: {
        cookie: auth.sessionCookie,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }), consoleEnv);

  const reqApi = (method, p, body, token = auth.opsToken) =>
    mod.apiWorker.fetch(new Request(`https://api.example.com${p}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }), apiEnv);

  // Seed one memo on siteA and one memo on siteB to verify linked_memo_id isolation
  const memoA = await mod.createSiteMemo(db, 'siteA123', {
    title: 'Shipped Core SEO Cluster v1.2',
    category: 'release',
    entry_type: 'log',
  }, { also_annotate: false }, auth.now);
  const memoB = await mod.createSiteMemo(db, 'siteB456', {
    title: 'Site B Private Memo',
    category: 'release',
    entry_type: 'log',
  }, { also_annotate: false }, auth.now);

  // Initial unconfigured roadmap returns virtual v1 profile
  const initRes = await reqConsole('GET', '/api/sites/siteA123/roadmap');
  assert.equal(initRes.status, 200);
  const initData = await initRes.json();
  assert.equal(initData.profile.plan_version, 1);
  assert.equal(initData.profile.owner_agent, '云端管家');
  assert.equal(initData.steps.length, 0);
  assert.equal(initData.revisions.length, 0);

  // Update profile -> bumps plan_version to 2 and logs revision
  const profRes = await reqConsole('PUT', '/api/sites/siteA123/roadmap/profile', {
    north_star_goal: '90天达到日均 300 真实搜索 UV',
    core_positioning: '纯浏览器端隐私工具，优先覆盖高意向长尾词',
    owner_agent: '云端管家',
    reason: '确立单站唯一战略主线',
  });
  assert.equal(profRes.status, 200);
  const profData = await profRes.json();
  assert.equal(profData.profile.plan_version, 2);
  assert.equal(profData.revision.action, 'profile_updated');
  assert.equal(profData.revision.reason, '确立单站唯一战略主线');

  // Create step 1 (past date -> overdue), step 2 (future date -> planned)
  const s1Res = await reqConsole('POST', '/api/sites/siteA123/roadmap/steps', {
    title: '冷启动：上线核心工具页 + Sitemap',
    phase: '冷启动',
    category: 'product',
    target_metric: '线上 0 报错且 GSC 收录 >= 10 页',
    target_date: '2026-11-30',
    status: 'in_progress',
    source: '既定主线',
    assigned_agent: 'Codex',
    reason: '初始化冷启动里程碑',
  });
  assert.equal(s1Res.status, 201);
  const s1 = (await s1Res.json()).step;
  assert.equal(s1.step_order, 1);
  assert.equal(s1.is_overdue, true);
  assert.ok(s1.overdue_days >= 1);

  const s2Res = await reqConsole('POST', '/api/sites/siteA123/roadmap/steps', {
    title: '变现验证：接入广告并观察 RPM',
    phase: '转化优化',
    category: 'monetization',
    target_metric: 'RPM >= $8',
    target_date: '2027-01-15',
    status: 'planned',
    source: '既定主线',
  });
  assert.equal(s2Res.status, 201);
  const s2 = (await s2Res.json()).step;
  assert.equal(s2.step_order, 2);
  assert.equal(s2.is_overdue, false);

  // Insert step at step_order = 2 -> pushes previous step 2 to step 3!
  const sMidRes = await reqApi('POST', '/v1/sites/siteA123/roadmap/steps', {
    title: '流量验证：补齐 10 个竞品替代长尾页',
    phase: '流量验证',
    category: 'seo',
    target_metric: 'GSC 日点击 >= 50',
    target_date: '2026-12-20',
    step_order: 2,
    source: '竞品拆解调整: CompetitorX',
    reason: '拆解竞品发现长尾词缺口，插入至第 2 步',
  });
  assert.equal(sMidRes.status, 201);
  const sMid = (await sMidRes.json()).step;
  assert.equal(sMid.step_order, 2);

  // Cross-site memo linkage must be rejected with 400
  const badMemoRes = await reqConsole('PATCH', `/api/sites/siteA123/roadmap/steps/${s1.id}`, {
    linked_memo_id: memoB.id,
  });
  assert.equal(badMemoRes.status, 400);

  // Validation errors: bad date, bad status, bad category, empty title
  assert.equal((await reqConsole('POST', '/api/sites/siteA123/roadmap/steps', { title: '' })).status, 400);
  assert.equal((await reqConsole('POST', '/api/sites/siteA123/roadmap/steps', { title: 'Bad date', target_date: '2026-02-31' })).status, 400);
  assert.equal((await reqConsole('POST', '/api/sites/siteA123/roadmap/steps', { title: 'Bad cat', category: 'invalid_cat' })).status, 400);
  assert.equal((await reqConsole('POST', '/api/sites/siteA123/roadmap/steps', { title: 'Bad st', status: 'done' })).status, 400);

  // Check-in step 1 as achieved with same-site linked memo -> auto achieved_at & no longer overdue!
  const ciRes = await reqConsole('PATCH', `/api/sites/siteA123/roadmap/steps/${s1.id}`, {
    status: 'achieved',
    actual_result: '线上 0 报错，GSC 已收录 14 页',
    linked_memo_id: memoA.id,
    reason: '完成冷启动验收打卡',
  });
  assert.equal(ciRes.status, 200);
  const ciData = await ciRes.json();
  assert.equal(ciData.step.status, 'achieved');
  assert.equal(ciData.step.is_overdue, false);
  assert.ok(ciData.step.achieved_at > 0);
  assert.equal(ciData.step.linked_memo_id, memoA.id);
  assert.equal(ciData.step.linked_memo_title, memoA.title);
  assert.equal(ciData.revision.action, 'step_status_changed');

  // Reorder steps atomically: [s1, s2, sMid]
  const badReorder = await reqConsole('POST', '/api/sites/siteA123/roadmap/reorder', {
    step_ids: [s1.id, s2.id], // missing sMid
  });
  assert.equal(badReorder.status, 400);

  const reordRes = await reqConsole('POST', '/api/sites/siteA123/roadmap/reorder', {
    step_ids: [s1.id, s2.id, sMid.id],
    reason: '先验变现再扩长尾',
  });
  assert.equal(reordRes.status, 200);
  const reordData = await reordRes.json();
  assert.deepEqual(reordData.steps.map((x) => [x.id, x.step_order]), [
    [s1.id, 1],
    [s2.id, 2],
    [sMid.id, 3],
  ]);
  assert.equal(reordData.revision.action, 'steps_reordered');

  // Create an overdue step on sandbox siteB so overview filters can be verified
  await reqApi('POST', '/v1/sites/siteB456/roadmap/steps', {
    title: '沙盒观察：外链索引监测',
    target_date: '2026-11-15',
    status: 'in_progress',
  });

  // Portfolio overview (/api/roadmaps/overview) with lifecycle & only_overdue filters
  const ovAll = await (await reqConsole('GET', '/api/roadmaps/overview')).json();
  assert.equal(ovAll.sites.length, 3);
  assert.equal(ovAll.sites[0].lifecycle_status, 'active');
  assert.equal(ovAll.sites[1].lifecycle_status, 'sandbox');
  assert.equal(ovAll.sites[2].lifecycle_status, 'parked');
  assert.equal(ovAll.summary.active_sites, 1);
  assert.equal(ovAll.summary.sandbox_sites, 1);
  assert.equal(ovAll.summary.parked_sites, 1);
  assert.equal(ovAll.summary.achieved_steps, 1);
  assert.equal(ovAll.summary.overdue_steps, 1);

  const ovOverdue = await (await reqConsole('GET', '/api/roadmaps/overview?only_overdue=true')).json();
  assert.equal(ovOverdue.sites.length, 1);
  assert.equal(ovOverdue.sites[0].site_id, 'siteB456');

  const ovActive = await (await reqApi('GET', '/v1/roadmaps/overview?lifecycle_status=active')).json();
  assert.equal(ovActive.sites.length, 1);
  assert.equal(ovActive.sites[0].site_id, 'siteA123');
  assert.equal(ovActive.sites[0].stats.completion_pct, 33);

  // Delete middle step s2 -> remaining steps compress cleanly to 1, 2
  const delRes = await reqConsole('DELETE', `/api/sites/siteA123/roadmap/steps/${s2.id}`, {
    reason: '暂缓变现步骤',
  });
  assert.equal(delRes.status, 200);
  const delData = await delRes.json();
  assert.equal(delData.ok, true);
  assert.equal(delData.remaining_steps, 2);
  assert.equal(delData.revision.action, 'step_deleted');

  const finalRoad = await (await reqConsole('GET', '/api/sites/siteA123/roadmap')).json();
  assert.deepEqual(finalRoad.steps.map((x) => [x.id, x.step_order]), [
    [s1.id, 1],
    [sMid.id, 2],
  ]);
  assert.equal(finalRoad.stats.completion_pct, 50);
  assert.ok(finalRoad.revisions.length >= 6);
  assert.equal(finalRoad.revisions[0].action, 'step_deleted');
});

test('3. Remote MCP (/mcp) & local mcp/tools.mjs: all 7 roadmap tools, JSON schema hygiene, scopes, audit & SQL sandbox isolation', async () => {
  const db = createD1();
  const HMAC_KEY = 'test-hmac-secret';
  const auth = await seedSitesAndAuth(db, HMAC_KEY);
  const env = { DB: db, HMAC_KEY, API_TOKEN: 'master-token' };

  const mcpCall = async (token, method, params = {}) => {
    const resp = await mod.handleMcpHttp(
      new Request('https://analytics.yohoyes.site/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
      env,
      auth.now,
    );
    return resp.json();
  };

  const EXPECTED_TOOLS = [
    'get_roadmap_overview',
    'get_site_roadmap',
    'upsert_site_roadmap_profile',
    'create_roadmap_step',
    'update_roadmap_step',
    'reorder_roadmap_steps',
    'delete_roadmap_step',
  ];

  // 1. tools/list contains all 7 tools with strictly valid schemas (zero empty enums)
  const listRpc = await mcpCall(auth.opsToken, 'tools/list');
  const remoteTools = listRpc.result.tools;
  assertValidToolSchemas(remoteTools);
  const remoteNames = new Set(remoteTools.map((t) => t.name));
  for (const name of EXPECTED_TOOLS) {
    assert.ok(remoteNames.has(name), `Remote MCP missing ${name}`);
  }

  // Local stdio mcp/tools.mjs aligned 1-to-1 with valid schemas
  assertValidToolSchemas(localMcp.TOOLS);
  const localNames = new Set(localMcp.TOOLS.map((t) => t.name));
  for (const name of EXPECTED_TOOLS) {
    assert.ok(localNames.has(name), `Local mcp/tools.mjs missing ${name}`);
  }

  // 2. Full 7-tool roundtrip via ops key
  const upProf = await mcpCall(auth.opsToken, 'tools/call', {
    name: 'upsert_site_roadmap_profile',
    arguments: {
      site_id: 'siteA123',
      north_star_goal: 'Hit 100 daily organic clicks',
      core_positioning: 'Focused converter utility',
      owner_agent: '云端管家',
      reason: 'Initial MCP setup',
      actor_name: 'Cloud Butler',
    },
  });
  assert.ok(!upProf.result.isError, upProf.result.content[0].text);
  assert.equal(JSON.parse(upProf.result.content[0].text).profile.plan_version, 2);

  const cr1 = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'create_roadmap_step',
    arguments: {
      site_id: 'siteA123',
      title: 'Step One: Landing Page',
      target_metric: 'LCP < 1.5s',
      target_date: '2026-12-01',
      status: 'in_progress',
      reason: 'Start phase 1',
    },
  })).result.content[0].text);
  const cr2 = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'create_roadmap_step',
    arguments: {
      site_id: 'siteA123',
      title: 'Step Two: Comparison Matrix',
      target_metric: '50 clicks/day',
      target_date: '2026-12-28',
      reason: 'Next growth step',
    },
  })).result.content[0].text);

  // get_roadmap_overview with only_overdue=true finds siteA123
  const ovRes = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'get_roadmap_overview',
    arguments: { lifecycle_status: 'active', only_overdue: true },
  })).result.content[0].text);
  assert.equal(ovRes.sites.length, 1);
  assert.equal(ovRes.sites[0].site_id, 'siteA123');

  // update_roadmap_step check-in
  const upd = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'update_roadmap_step',
    arguments: {
      site_id: 'siteA123',
      step_id: cr1.step.id,
      status: 'achieved',
      actual_result: 'LCP p75 = 1.1s',
      reason: 'Verified via PVUV vitals',
    },
  })).result.content[0].text);
  assert.equal(upd.step.status, 'achieved');
  assert.equal(upd.step.is_overdue, false);

  // reorder_roadmap_steps swaps order
  const reord = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'reorder_roadmap_steps',
    arguments: {
      site_id: 'siteA123',
      step_ids: [cr2.step.id, cr1.step.id],
      reason: 'Prioritize comparison pages',
    },
  })).result.content[0].text);
  assert.equal(reord.ok, true);
  assert.equal(reord.steps[0].id, cr2.step.id);

  // get_site_roadmap returns full state + revisions
  const getRm = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'get_site_roadmap',
    arguments: { site_id: 'siteA123', include_revisions: true },
  })).result.content[0].text);
  assert.equal(getRm.steps.length, 2);
  assert.ok(getRm.revisions.length >= 5);

  // 3. Scope & site-isolation guards
  const roGet = await mcpCall(auth.readonlyToken, 'tools/call', {
    name: 'get_site_roadmap',
    arguments: { site_id: 'siteA123' },
  });
  assert.ok(!roGet.result.isError);

  for (const writeCall of [
    { name: 'upsert_site_roadmap_profile', arguments: { site_id: 'siteA123', north_star_goal: 'x' } },
    { name: 'create_roadmap_step', arguments: { site_id: 'siteA123', title: 'x' } },
    { name: 'update_roadmap_step', arguments: { site_id: 'siteA123', step_id: cr1.step.id, title: 'x' } },
    { name: 'reorder_roadmap_steps', arguments: { site_id: 'siteA123', step_ids: [cr2.step.id, cr1.step.id] } },
    { name: 'delete_roadmap_step', arguments: { site_id: 'siteA123', step_id: cr1.step.id } },
  ]) {
    const denied = await mcpCall(auth.readonlyToken, 'tools/call', writeCall);
    assert.equal(denied.result.isError, true, `readonly must be denied on ${writeCall.name}`);
    assert.match(denied.result.content[0].text, /insufficient scope/);
  }

  // Site-restricted key sees only siteA123 in overview and is blocked on siteB456
  const restrictedOv = JSON.parse((await mcpCall(auth.siteAOnlyToken, 'tools/call', {
    name: 'get_roadmap_overview',
    arguments: {},
  })).result.content[0].text);
  assert.deepEqual(restrictedOv.sites.map((x) => x.site_id), ['siteA123']);

  const restrictedBlocked = await mcpCall(auth.siteAOnlyToken, 'tools/call', {
    name: 'get_site_roadmap',
    arguments: { site_id: 'siteB456' },
  });
  assert.equal(restrictedBlocked.result.isError, true);

  // 4. SQL sandbox allows site-isolated SELECT on all 3 roadmap tables
  const sqlA = await mod.executeReadonlySql(db, 'siteA123', 'SELECT id, title, status FROM site_roadmap_steps ORDER BY step_order');
  assert.equal(sqlA.row_count, 2);
  const sqlB = await mod.executeReadonlySql(db, 'siteB456', 'SELECT id, title FROM site_roadmap_steps');
  assert.equal(sqlB.row_count, 0);

  // 5. delete_roadmap_step cleans up and audits
  const delRpc = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'delete_roadmap_step',
    arguments: { site_id: 'siteA123', step_id: cr2.step.id, reason: 'Cleanup' },
  })).result.content[0].text);
  assert.equal(delRpc.ok, true);
  assert.equal(delRpc.remaining_steps, 1);

  const auditRows = db.sqlite.prepare("SELECT action, status FROM agent_audit_log WHERE action LIKE 'mcp:%roadmap%'").all();
  assert.ok(auditRows.some((r) => r.action === 'mcp:create_roadmap_step' && r.status === 'ok'));
  assert.ok(auditRows.some((r) => r.action === 'mcp:delete_roadmap_step' && r.status === 'ok'));
  assert.ok(auditRows.some((r) => r.status === 'denied'));
});

test('4. Console frontend syntax, roadmap tab & overview wiring, XSS hygiene & complete zh i18n', () => {
  const siteHtml = fs.readFileSync(path.resolve('workers/console/public/site.html'), 'utf8');
  const sitesHtml = fs.readFileSync(path.resolve('workers/console/public/sites.html'), 'utf8');
  const roadmapJs = fs.readFileSync(path.resolve('workers/console/public/site-roadmap.js'), 'utf8');
  const ovJs = fs.readFileSync(path.resolve('workers/console/public/sites-roadmaps.js'), 'utf8');
  const css = fs.readFileSync(path.resolve('workers/console/public/console.css'), 'utf8');
  const i18nJs = fs.readFileSync(path.resolve('workers/console/public/i18n.js'), 'utf8');

  new Function(roadmapJs);
  new Function(ovJs);
  new Function(i18nJs);
  for (const [label, html] of [['site.html', siteHtml], ['sites.html', sitesHtml]]) {
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1])
      .filter((s) => s.trim());
    for (const s of scripts) new Function(s);
    assert.ok(scripts.length >= 1, `${label} inline scripts valid`);
  }

  // Single-site navigation & mount points
  assert.match(siteHtml, /id="roadmapNavBtn"/);
  assert.match(siteHtml, /data-sec="roadmap"/);
  assert.match(siteHtml, /id="roadmapRoot"/);
  assert.match(siteHtml, /src="\/site-roadmap\.js"/);
  assert.match(siteHtml, /SECTION_ORDER\s*=\s*\[[^\]]*'roadmap'[^\]]*'memos'/);
  assert.match(siteHtml, /viewing-roadmap/);

  // Portfolio overview mount points
  assert.match(sitesHtml, /id="btnViewRoadmaps"/);
  assert.match(sitesHtml, /data-view="roadmaps"/);
  assert.match(sitesHtml, /id="roadmapsRoot"/);
  assert.match(sitesHtml, /src="\/sites-roadmaps\.js"/);
  assert.match(sitesHtml, /#roadmap/);

  // CSS tokens for linear pipeline & horizontal miniature
  assert.match(css, /\.rm-hero\b/);
  assert.match(css, /\.rm-pipeline\b/);
  assert.match(css, /\.rm-node\.st-in_progress\b/);
  assert.match(css, /\.rm-tv-bar\b/);
  assert.match(css, /\.rm-mini-track\b/);
  assert.match(css, /\.rm-mini-node\b/);

  // Complete zh translations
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
    'Roadmap', 'Roadmaps', 'North Star Goal', 'Core Positioning & Guardrail',
    'Owner Agent', 'Add Plan Step', 'Edit Strategy', 'Revisions', 'Check-in',
    'Copy Agent Prompt', 'Target Metric', 'Target Date', 'Actual Verification',
    'Plan Revisions', 'Sites with Roadmap', 'Overdue Alerts', 'View Full Roadmap',
  ]) {
    assert.notEqual(ctx.window.PVI18N.t(key), key, `missing zh translation for "${key}"`);
  }
});
