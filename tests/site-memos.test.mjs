import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-site-memos-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('shared/agent-keys.ts'))};
export * from ${JSON.stringify(path.resolve('shared/ids.ts'))};
export * from ${JSON.stringify(path.resolve('shared/tokens.ts'))};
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
  const now = Date.parse('2026-12-03T10:00:00Z');
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at)
     VALUES (?, 'admin', ?, ?, ?, ?)`,
  ).run('siteA123', 'Alpha Site', '["alpha.example.com"]', 'Asia/Shanghai', now);
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at)
     VALUES (?, 'admin', ?, ?, ?, ?)`,
  ).run('siteB456', 'Beta Site', '["beta.example.com"]', 'UTC', now);

  // Mint scoped keys: ops (active production scope), readonly, and site-restricted release key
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
    name: 'SiteA Release Bot',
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

  // Mint a legacy personal token (`pvuv_...`)
  const legacyTok = await mod.createToken(hmacKey, 'admin', 'Legacy CLI Token', null);
  db.sqlite.prepare(
    `INSERT INTO api_tokens (token_id, owner_id, name, token_hash, prefix, site_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    legacyTok.row.token_id, legacyTok.row.owner_id, legacyTok.row.name,
    legacyTok.row.token_hash, legacyTok.row.prefix, legacyTok.row.site_id, legacyTok.row.created_at,
  );

  // Mint a signed console session cookie for 'admin'
  const payload = btoa(JSON.stringify({ u: 'admin', exp: Date.now() + 3600e3 }))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sig = await mod.hmacSign(hmacKey, `session|${payload}`);
  const sessionCookie = `_pvc_s=${payload}.${sig}`;

  return {
    now,
    opsToken: opsKey.plaintext,
    readonlyToken: readonlyKey.plaintext,
    siteAOnlyToken: siteAOnlyKey.plaintext,
    legacyToken: legacyTok.plaintext,
    sessionCookie,
  };
}

test('1. Migrations 0026_site_memos.sql + 0027_site_memos_knowledge.sql are strictly additive and build expected schema & indexes', () => {
  const sql26 = fs.readFileSync(path.resolve('migrations/0026_site_memos.sql'), 'utf8');
  const sql27 = fs.readFileSync(path.resolve('migrations/0027_site_memos_knowledge.sql'), 'utf8');
  for (const sql of [sql26, sql27]) {
    const noComments = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(noComments, /\bDROP\s+TABLE\b/i);
    assert.doesNotMatch(noComments, /\bDROP\s+COLUMN\b/i);
  }

  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(sql26);
  // Seed a pre-0027 row to confirm ALTER TABLE backfills entry_type = 'log'
  sqlite.prepare(
    `INSERT INTO site_memos (id, site_id, title, body, category, author_type, author_name, occurred_at, pinned, created_at, updated_at)
     VALUES ('memo_legacy01', 'siteA123', 'Legacy row', '', 'release', 'ai', 'Agent', '2026-12-01T00:00:00Z', 0, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
  ).run();
  sqlite.exec(sql27);

  const cols = sqlite.prepare('PRAGMA table_info(site_memos)').all().map((r) => r.name);
  assert.ok(cols.includes('entry_type'));
  assert.ok(cols.includes('annotation_id'));
  const legacy = sqlite.prepare("SELECT entry_type FROM site_memos WHERE id = 'memo_legacy01'").get();
  assert.equal(legacy.entry_type, 'log');

  const idxs = sqlite.prepare('PRAGMA index_list(site_memos)').all().map((r) => r.name);
  assert.ok(idxs.includes('idx_site_memos_list'));
  assert.ok(idxs.includes('idx_site_memos_entry_type'));
});

test('2. REST API CRUD (/api & /v1): site isolation, pinned ordering, filtering, search, validation & summary counts', async () => {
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

  const reqConsole = (method, p, body, headers = {}) =>
    mod.consoleWorker.fetch(new Request(`https://analytics.example.com${p}`, {
      method,
      headers: {
        cookie: auth.sessionCookie,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    }), consoleEnv);

  const reqApi = (method, p, body, token) =>
    mod.apiWorker.fetch(new Request(`https://api.example.com${p}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }), apiEnv);

  // Create manual human memo via console session
  const r1 = await reqConsole('POST', '/api/sites/siteA123/memos', {
    title: 'Adjusted homepage CTA copy',
    body: 'Line 1: Changed button text\nLine 2: Watching bounce_rate & 50% lift',
    category: 'content',
    author_name: 'Owner',
    tags: ['homepage', 'cta', 'Homepage'], // case-insensitive dedupe
    occurred_at: '2026-12-01T08:00:00Z',
    pinned: false,
    also_annotate: false,
  });
  assert.equal(r1.status, 201);
  const m1 = await r1.json();
  assert.match(m1.id, /^memo_[0-9a-f]{16}$/);
  assert.equal(m1.author_type, 'human');
  assert.equal(m1.category, 'content');
  assert.equal(m1.pinned, false);
  assert.equal(m1.annotation_id, null);
  assert.deepEqual(m1.tags, ['homepage', 'cta']);
  assert.equal(m1.body, 'Line 1: Changed button text\nLine 2: Watching bounce_rate & 50% lift');

  // Create pinned older memo via /v1 with ops agent key
  const r2 = await reqApi('POST', '/v1/sites/siteA123/memos', {
    title: 'Launched core SEO cluster v2.0',
    body: 'Added 12 programmatic landing pages',
    category: 'seo',
    author_type: 'ai',
    author_name: '云端管家',
    version: 'v2.0.1',
    url: 'https://alpha.example.com/seo-guide',
    tags: ['seo', 'backlinks'],
    occurred_at: '2026-11-28T10:00:00Z',
    pinned: true,
    also_annotate: true,
  }, auth.opsToken);
  assert.equal(r2.status, 201);
  const m2 = await r2.json();
  assert.equal(m2.pinned, true);
  assert.equal(m2.author_type, 'ai');
  assert.equal(m2.version, 'v2.0.1');
  assert.ok(m2.annotation_id, 'should create linked chart annotation');

  // Create newer unpinned memo on siteA123
  const r3 = await reqApi('POST', '/v1/sites/siteA123/memos', {
    title: 'Fixed checkout webhook timeout',
    body: 'Increased retry window',
    category: 'incident',
    author_type: 'ai',
    author_name: 'Antigravity',
    version: '9f8e7d6',
    occurred_at: '2026-12-02T12:00:00Z',
    also_annotate: true,
  }, auth.opsToken);
  assert.equal(r3.status, 201);
  const m3 = await r3.json();

  // Create memo on siteB456 to verify strict site isolation
  const rB = await reqApi('POST', '/v1/sites/siteB456/memos', {
    title: 'Beta site only memo',
    category: 'ops',
  }, auth.opsToken);
  assert.equal(rB.status, 201);
  const mB = await rB.json();

  // Verify ordering on siteA123: pinned m2 first, then m3 (Dec 2), then m1 (Dec 1), zero leakage from siteB456
  const listResp = await reqConsole('GET', '/api/sites/siteA123/memos');
  assert.equal(listResp.status, 200);
  const listData = await listResp.json();
  assert.deepEqual(listData.memos.map((x) => x.id), [m2.id, m3.id, m1.id]);
  assert.equal(listData.total, 3);
  assert.deepEqual(listData.summary, {
    total: 3,
    log_count: 3,
    knowledge_count: 0,
    ai_count: 2,
    human_count: 1,
    pinned_count: 1,
    filtered_total: 3,
  });

  // Verify filters: author_type=human, category=seo, fuzzy q including literal '%' and '_'
  const qHuman = await (await reqConsole('GET', '/api/sites/siteA123/memos?author_type=human')).json();
  assert.deepEqual(qHuman.memos.map((x) => x.id), [m1.id]);
  assert.equal(qHuman.summary.total, 3);
  assert.equal(qHuman.summary.filtered_total, 1);

  const qSearchSpecial = await (await reqConsole('GET', '/api/sites/siteA123/memos?q=50%25')).json();
  assert.deepEqual(qSearchSpecial.memos.map((x) => x.id), [m1.id]);

  const qSearchVersion = await (await reqConsole('GET', '/api/sites/siteA123/memos?q=9f8e7d6')).json();
  assert.deepEqual(qSearchVersion.memos.map((x) => x.id), [m3.id]);

  const qPaged = await (await reqConsole('GET', '/api/sites/siteA123/memos?limit=2&offset=1')).json();
  assert.deepEqual(qPaged.memos.map((x) => x.id), [m3.id, m1.id]);
  assert.equal(qPaged.total, 3);

  // Verify cross-site update/delete blocked (404)
  const crossPatch = await reqConsole('PATCH', `/api/sites/siteA123/memos/${mB.id}`, { title: 'Hacked' });
  assert.equal(crossPatch.status, 404);
  const crossDel = await reqConsole('DELETE', `/api/sites/siteA123/memos/${mB.id}`);
  assert.equal(crossDel.status, 404);

  // Verify PATCH updates fields cleanly
  const patchResp = await reqConsole('PATCH', `/api/sites/siteA123/memos/${m1.id}`, {
    title: 'Adjusted homepage CTA copy (updated)',
    pinned: true,
    version: 'v1.1',
    tags: ['homepage', 'conversion'],
  });
  assert.equal(patchResp.status, 200);
  const patched = await patchResp.json();
  assert.equal(patched.title, 'Adjusted homepage CTA copy (updated)');
  assert.equal(patched.pinned, true);
  assert.equal(patched.version, 'v1.1');
  assert.deepEqual(patched.tags, ['homepage', 'conversion']);

  // Verify validation rejects empty title & javascript: URL
  const badTitle = await reqConsole('POST', '/api/sites/siteA123/memos', { title: '   ' });
  assert.equal(badTitle.status, 400);
  const badUrl = await reqConsole('POST', '/api/sites/siteA123/memos', { title: 'XSS test', url: 'javascript:alert(1)' });
  assert.equal(badUrl.status, 400);
  const badCat = await reqConsole('POST', '/api/sites/siteA123/memos', { title: 'Bad cat', category: 'bogus' });
  assert.equal(badCat.status, 400);

  // Verify DELETE removes memo cleanly
  const delResp = await reqConsole('DELETE', `/api/sites/siteA123/memos/${m3.id}`);
  assert.equal(delResp.status, 200);
  const afterDel = await (await reqConsole('GET', '/api/sites/siteA123/memos')).json();
  assert.equal(afterDel.total, 2);
  assert.ok(!afterDel.memos.some((x) => x.id === m3.id));
});

test('3. also_annotate category mapping & best-effort resilience when annotations write fails', async () => {
  assert.equal(mod.mapMemoCategoryToAnnotation('release'), 'release');
  assert.equal(mod.mapMemoCategoryToAnnotation('content'), 'release');
  assert.equal(mod.mapMemoCategoryToAnnotation('seo'), 'marketing');
  assert.equal(mod.mapMemoCategoryToAnnotation('ops'), 'marketing');
  assert.equal(mod.mapMemoCategoryToAnnotation('incident'), 'incident');
  assert.equal(mod.mapMemoCategoryToAnnotation('note'), 'note');

  const db = createD1();
  await seedSitesAndAuth(db);

  // Verify annotation actually inserted with mapped category and site-timezone date
  const mSeo = await mod.createSiteMemo(db, 'siteA123', {
    title: 'Built 10 DR60+ backlinks',
    category: 'seo',
    occurred_at: '2026-12-03T17:30:00Z', // 2026-12-04 01:30 in Asia/Shanghai!
    also_annotate: true,
  });
  assert.ok(mSeo.annotation_id);
  const annRow = db.sqlite.prepare('SELECT * FROM annotations WHERE id = ?').get(Number(mSeo.annotation_id));
  assert.equal(annRow.category, 'marketing');
  assert.equal(annRow.event_date, '2026-12-04');
  assert.equal(annRow.title, 'Built 10 DR60+ backlinks');

  // Verify best-effort: even if annotations table throws, main memo still persists!
  const brokenAnnDb = {
    prepare(sql) {
      if (/INSERT\s+INTO\s+annotations/i.test(sql)) {
        return {
          bind() { return this; },
          async run() { throw new Error('simulated annotations failure'); },
        };
      }
      return db.prepare(sql);
    },
  };
  const resilient = await mod.createSiteMemo(brokenAnnDb, 'siteA123', {
    title: 'Must persist despite annotation error',
    category: 'release',
    also_annotate: true,
  });
  assert.match(resilient.id, /^memo_/);
  assert.equal(resilient.annotation_id, null);
  const stored = db.sqlite.prepare('SELECT title FROM site_memos WHERE id = ?').get(resilient.id);
  assert.equal(stored.title, 'Must persist despite annotation error');
});

test('4. Remote Streamable-HTTP MCP (/mcp): tools/list, full CRUD lifecycle, scopes & SQL sandbox isolation', async () => {
  const db = createD1();
  const HMAC_KEY = 'test-hmac-secret';
  const auth = await seedSitesAndAuth(db, HMAC_KEY);
  const env = { DB: db, HMAC_KEY, API_TOKEN: 'master-token' };

  const mcpCall = async (token, method, params = {}) => {
    const resp = await mod.handleMcpHttp(new Request('https://analytics.example.com/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }), env);
    assert.equal(resp.status, 200);
    return resp.json();
  };

  // 1. tools/list contains all 4 new site memo tools AND keeps existing tools intact
  const listRes = await mcpCall(auth.opsToken, 'tools/list');
  const names = new Set(listRes.result.tools.map((t) => t.name));
  for (const required of [
    'list_site_memos', 'create_site_memo', 'update_site_memo', 'delete_site_memo',
    'list_annotations', 'create_annotation', 'list_optimization_items', 'create_optimization_item',
  ]) {
    assert.ok(names.has(required), `MCP tools/list missing ${required}`);
  }

  // 2. Existing ops key (same scopes as production Mac/Cloud butler keys) creates memo with AI defaults
  const createdRpc = await mcpCall(auth.opsToken, 'tools/call', {
    name: 'create_site_memo',
    arguments: {
      site_id: 'siteA123',
      title: 'Shipped interactive calculator v3',
      body: '- Added instant PDF export\n- Reduced LCP by 420ms',
      version: 'v3.0.0',
      url: 'https://alpha.example.com/calc',
      tags: ['release', 'perf'],
    },
  });
  assert.ok(!createdRpc.result.isError, `create_site_memo failed: ${createdRpc.result.content[0].text}`);
  const created = JSON.parse(createdRpc.result.content[0].text);
  assert.equal(created.category, 'release');
  assert.equal(created.author_type, 'ai');
  assert.equal(created.author_name, 'AI Agent');
  assert.ok(created.annotation_id, 'MCP create_site_memo defaults also_annotate=true');

  // 3. Legacy personal token (`pvuv_...`) also works seamlessly without 403
  const legacyListRpc = await mcpCall(auth.legacyToken, 'tools/call', {
    name: 'list_site_memos',
    arguments: { site_id: 'siteA123' },
  });
  assert.ok(!legacyListRpc.result.isError);
  const legacyList = JSON.parse(legacyListRpc.result.content[0].text);
  assert.equal(legacyList.memos.length, 1);
  assert.equal(legacyList.memos[0].id, created.id);

  // 4. Readonly key can list_site_memos, but gets scope error on create/update/delete
  const roList = await mcpCall(auth.readonlyToken, 'tools/call', {
    name: 'list_site_memos',
    arguments: { site_id: 'siteA123', q: 'PDF export' },
  });
  assert.ok(!roList.result.isError);
  assert.equal(JSON.parse(roList.result.content[0].text).memos.length, 1);

  const roCreate = await mcpCall(auth.readonlyToken, 'tools/call', {
    name: 'create_site_memo',
    arguments: { site_id: 'siteA123', title: 'Should be denied' },
  });
  assert.equal(roCreate.result.isError, true);
  assert.match(roCreate.result.content[0].text, /insufficient scope/);

  // 5. Site-restricted release key works on siteA123 and is blocked on siteB456
  const restrictedOk = await mcpCall(auth.siteAOnlyToken, 'tools/call', {
    name: 'update_site_memo',
    arguments: {
      site_id: 'siteA123',
      memo_id: created.id,
      pinned: true,
      author_name: 'Antigravity',
    },
  });
  assert.ok(!restrictedOk.result.isError);
  const updated = JSON.parse(restrictedOk.result.content[0].text);
  assert.equal(updated.pinned, true);
  assert.equal(updated.author_name, 'Antigravity');

  const restrictedDenied = await mcpCall(auth.siteAOnlyToken, 'tools/call', {
    name: 'list_site_memos',
    arguments: { site_id: 'siteB456' },
  });
  assert.equal(restrictedDenied.result.isError, true);
  assert.match(restrictedDenied.result.content[0].text, /not valid for this site/);

  // 6. SQL sandbox allows site-isolated SELECT on site_memos
  const sqlRes = await mod.executeReadonlySql(db, 'siteA123', 'SELECT id, title, author_type FROM site_memos');
  assert.equal(sqlRes.row_count, 1);
  assert.equal(sqlRes.rows[0].id, created.id);

  const sqlOther = await mod.executeReadonlySql(db, 'siteB456', 'SELECT id, title FROM site_memos');
  assert.equal(sqlOther.row_count, 0);

  // 7. delete_site_memo cleans up cleanly
  const delRpc = await mcpCall(auth.opsToken, 'tools/call', {
    name: 'delete_site_memo',
    arguments: { site_id: 'siteA123', memo_id: created.id },
  });
  assert.ok(!delRpc.result.isError);
  assert.equal(JSON.parse(delRpc.result.content[0].text).deleted, true);

  // 8. Local stdio MCP tools.mjs stays 1-to-1 aligned
  const localNames = new Set(localMcp.TOOLS.map((t) => t.name));
  for (const n of ['list_site_memos', 'create_site_memo', 'update_site_memo', 'delete_site_memo']) {
    assert.ok(localNames.has(n), `mcp/tools.mjs missing ${n}`);
  }
});

test('5. Console frontend hygiene: site.html nav & site-switcher hash sync, XSS escaping & Cmd/Ctrl+Enter in site-memos.js', () => {
  const siteHtml = fs.readFileSync(path.resolve('workers/console/public/site.html'), 'utf8');
  const memosJs = fs.readFileSync(path.resolve('workers/console/public/site-memos.js'), 'utf8');
  const css = fs.readFileSync(path.resolve('workers/console/public/console.css'), 'utf8');

  assert.match(siteHtml, /id="memosNavBtn"/);
  assert.match(siteHtml, /data-sec="memos"/);
  assert.match(siteHtml, /src="\/site-memos\.js"/);
  assert.match(siteHtml, /SECTION_ORDER\s*=\s*\[[^\]]*'memos'/);
  assert.match(siteHtml, /function gotoSite\(id\)[\s\S]{0,220}activeSec/);

  assert.match(memosJs, /window\.PVMemos\s*=/);
  assert.match(memosJs, /e\.metaKey\s*\|\|\s*e\.ctrlKey/);
  assert.match(memosJs, /\^https\?:\\\/\\\//);
  assert.match(css, /\.memo-timeline/);
  assert.match(css, /\.memo-card\.is-pinned/);
  assert.match(css, /\.memo-kb-list/);
  assert.match(css, /\.memo-md-table/);
});

test('6. Site Knowledge Base (entry_type=knowledge), append_body incremental accumulation & MCP support', async () => {
  const db = createD1();
  const HMAC_KEY = 'test-hmac-secret';
  const auth = await seedSitesAndAuth(db, HMAC_KEY);
  const env = { DB: db, HMAC_KEY, API_TOKEN: 'master-token' };

  const mcpCall = async (token, method, params = {}) => {
    const resp = await mod.handleMcpHttp(new Request('https://analytics.example.com/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }), env);
    assert.equal(resp.status, 200);
    return resp.json();
  };

  // 1. Create a knowledge card via MCP -> also_annotate MUST default to false (zero chart pollution!)
  const kRpc = await mcpCall(auth.opsToken, 'tools/call', {
    name: 'create_site_memo',
    arguments: {
      site_id: 'siteA123',
      entry_type: 'knowledge',
      category: 'competitor',
      title: 'Top 3 Competitor Playbook',
      body: '## Overview\n| Competitor | Strategy |\n| --- | --- |\n| Rival A | Long-tail programmatic pages |',
      author_name: '云端管家',
      tags: ['competitor', 'seo'],
    },
  });
  assert.ok(!kRpc.result.isError, kRpc.result.content[0].text);
  const kCard = JSON.parse(kRpc.result.content[0].text);
  assert.equal(kCard.entry_type, 'knowledge');
  assert.equal(kCard.category, 'competitor');
  assert.equal(kCard.annotation_id, null, 'knowledge entry must default also_annotate=false');

  // 2. Create a second knowledge card omitting entry_type but passing knowledge category -> auto-infers knowledge & defaults also_annotate=false
  const kInferRpc = await mcpCall(auth.opsToken, 'tools/call', {
    name: 'create_site_memo',
    arguments: {
      site_id: 'siteA123',
      category: 'seo_strategy',
      title: 'Keyword Cluster Strategy',
      body: '- Target KD < 25 comparison terms',
    },
  });
  assert.ok(!kInferRpc.result.isError);
  const kInfer = JSON.parse(kInferRpc.result.content[0].text);
  assert.equal(kInfer.entry_type, 'knowledge');
  assert.equal(kInfer.annotation_id, null);

  // 3. Create a regular log entry via MCP -> defaults entry_type='log' and also_annotate=true
  const logRpc = await mcpCall(auth.opsToken, 'tools/call', {
    name: 'create_site_memo',
    arguments: {
      site_id: 'siteA123',
      title: 'Deployed hero speed fix',
      body: 'Preloaded LCP image',
    },
  });
  const logCard = JSON.parse(logRpc.result.content[0].text);
  assert.equal(logCard.entry_type, 'log');
  assert.equal(logCard.category, 'release');
  assert.ok(logCard.annotation_id, 'log entry via MCP defaults also_annotate=true');

  // 4. Filter by entry_type=knowledge, entry_type=log, entry_type=all & verify summary counts
  const listKnow = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'list_site_memos',
    arguments: { site_id: 'siteA123', entry_type: 'knowledge' },
  })).result.content[0].text);
  assert.equal(listKnow.memos.length, 2);
  assert.ok(listKnow.memos.every((m) => m.entry_type === 'knowledge'));
  assert.equal(listKnow.summary.total, 3);
  assert.equal(listKnow.summary.log_count, 1);
  assert.equal(listKnow.summary.knowledge_count, 2);
  assert.equal(listKnow.summary.filtered_total, 2);

  const listLog = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'list_site_memos',
    arguments: { site_id: 'siteA123', entry_type: 'log' },
  })).result.content[0].text);
  assert.equal(listLog.memos.length, 1);
  assert.equal(listLog.memos[0].id, logCard.id);

  // 5. Incremental append_body via MCP update_site_memo preserves original content & separates with blank line
  const app1 = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'update_site_memo',
    arguments: {
      site_id: 'siteA123',
      memo_id: kCard.id,
      append_body: '### 2026-12-03 Update\n- Rival A launched a free calculator tool.',
    },
  })).result.content[0].text);
  assert.ok(app1.body.startsWith('## Overview\n| Competitor | Strategy |'));
  assert.ok(app1.body.includes('\n\n### 2026-12-03 Update\n- Rival A launched a free calculator tool.'));

  // Second append accumulates without clobbering prior appends
  const app2 = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'update_site_memo',
    arguments: {
      site_id: 'siteA123',
      memo_id: kCard.id,
      append_body: '- Counter-move: ship our interactive template gallery next week.',
    },
  })).result.content[0].text);
  assert.ok(app2.body.includes('Rival A launched a free calculator tool.\n\n- Counter-move: ship our interactive template gallery next week.'));

  // 6. Verify switching entry_type works via PATCH
  const switched = JSON.parse((await mcpCall(auth.opsToken, 'tools/call', {
    name: 'update_site_memo',
    arguments: {
      site_id: 'siteA123',
      memo_id: logCard.id,
      entry_type: 'knowledge',
      category: 'lesson',
    },
  })).result.content[0].text);
  assert.equal(switched.entry_type, 'knowledge');
  assert.equal(switched.category, 'lesson');
});

test('7. Lightweight Markdown renderer supports headings, lists, bold, code, links & GFM tables with strict XSS escaping', () => {
  const memosJs = fs.readFileSync(path.resolve('workers/console/public/site-memos.js'), 'utf8');
  const sandbox = { window: {} };
  sandbox.window = sandbox;
  vm.runInNewContext(memosJs, sandbox);
  const renderMd = sandbox.PVMemos.renderMarkdown;
  assert.equal(typeof renderMd, 'function');

  const md = [
    '# Competitor Matrix',
    '',
    'Key **insight** with *emphasis* and `LCP < 1.2s` plus [Docs](https://example.com/guide?a=1&b=2).',
    '',
    '| Site | Traffic | Strength |',
    '| --- | ---: | --- |',
    '| Alpha | 120k | **Programmatic SEO** |',
    '| Beta | 45k | `Fast UX` |',
    '',
    '- Bullet one',
    '- Bullet two',
    '',
    '1. Step one',
    '2. Step two',
    '',
    '> Takeaway quote',
    '',
    '```js',
    'const x = 1 < 2 && 3 > 0;',
    '```',
  ].join('\n');

  const html = renderMd(md);
  assert.match(html, /<h3 class="memo-md-h">Competitor Matrix<\/h3>/);
  assert.match(html, /<strong>insight<\/strong>/);
  assert.match(html, /<em>emphasis<\/em>/);
  assert.match(html, /<code>LCP &lt; 1\.2s<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/guide\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">Docs<\/a>/);
  assert.match(html, /<table class="memo-md-table"><thead><tr>/);
  assert.match(html, /<td style="text-align:right">120k<\/td>/);
  assert.match(html, /<ul class="memo-md-list"><li>Bullet one<\/li><li>Bullet two<\/li><\/ul>/);
  assert.match(html, /<ol class="memo-md-list"><li>Step one<\/li><li>Step two<\/li><\/ol>/);
  assert.match(html, /<blockquote class="memo-md-quote">Takeaway quote<\/blockquote>/);
  assert.match(html, /<pre class="memo-md-pre"><code>const x = 1 &lt; 2 &amp;&amp; 3 &gt; 0;<\/code><\/pre>/);

  // Strict XSS neutralization
  const xssHtml = renderMd([
    '<script>alert(1)</script>',
    '<img src=x onerror="alert(2)">',
    '[bad link](javascript:alert(3))',
    '[bad data](data:text/html,<script>alert(4)</script>)',
  ].join('\n\n'));
  assert.doesNotMatch(xssHtml, /<script>/i);
  assert.doesNotMatch(xssHtml, /<img\s/i);
  assert.doesNotMatch(xssHtml, /javascript:/i);
  assert.doesNotMatch(xssHtml, /data:text\/html/i);
  assert.match(xssHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(xssHtml, /bad link/);
});
