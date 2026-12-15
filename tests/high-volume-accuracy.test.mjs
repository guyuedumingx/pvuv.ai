import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-highvol-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('shared/events.ts'))};
export * from ${JSON.stringify(path.resolve('shared/agent-keys.ts'))};
export * from ${JSON.stringify(path.resolve('shared/flags.ts'))};
export * from ${JSON.stringify(path.resolve('workers/cron/src/rollup.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/queries.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/street-queries.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/deep-queries.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/agent-collab.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/auth.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/mcp-http.ts'))};
export { ensureConsumerPartition } from ${JSON.stringify(path.resolve('workers/consumer/src/index.ts'))};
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

function createD1(extraMonths = ['202612']) {
  const sqlite = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.resolve('shared/schema.sql'), 'utf8');
  sqlite.exec(schema);
  for (const suffix of extraMonths) {
    for (const ddl of mod.eventsTableDDL(suffix)) sqlite.exec(ddl);
  }
  const executedSql = [];
  const executedCalls = [];

  function makeStmt(sql, binds = []) {
    return {
      bind(...args) {
        return makeStmt(sql, args.map((v) => (v === undefined ? null : v)));
      },
      async all() {
        executedSql.push(sql);
        executedCalls.push({ sql, binds: [...binds] });
        const s = sqlite.prepare(sql);
        return { results: s.all(...binds), success: true, meta: {} };
      },
      async first(col) {
        executedSql.push(sql);
        executedCalls.push({ sql, binds: [...binds] });
        const s = sqlite.prepare(sql);
        const row = s.get(...binds);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async run() {
        executedSql.push(sql);
        executedCalls.push({ sql, binds: [...binds] });
        const s = sqlite.prepare(sql);
        const info = s.run(...binds);
        return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
      },
    };
  }

  return {
    sqlite,
    executedSql,
    executedCalls,
    prepare(sql) { return makeStmt(sql); },
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const res = [];
        for (const st of stmts) res.push(await st.run());
        sqlite.exec('COMMIT');
        return res;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

test('1. Migration 0032 is strictly additive, preserves rows, and hits COVERING INDEX on the real 70-col schema (no ANALYZE)', () => {
  const mig32 = fs.readFileSync(path.resolve('migrations/0032_high_volume_perf_and_accuracy.sql'), 'utf8');
  const noComments = mig32.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(noComments, /\bDROP\s+(TABLE|COLUMN|INDEX)\b/i, '0032 must never DROP anything');
  assert.doesNotMatch(noComments, /\bDELETE\s+FROM\b/i, '0032 must never DELETE historical rows');

  // 1a. Simulate pre-0032 retention-aged database (events_202607 already purged by
  // retention; only rollup_site_daily exists) & verify additive migration succeeds and preserves rows
  const preSqlite = new DatabaseSync(':memory:');
  preSqlite.exec(`
    CREATE TABLE rollup_site_daily (
      site_id TEXT, day TEXT,
      pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0, sessions INTEGER DEFAULT 0,
      clean_count INTEGER DEFAULT 0, suspect_count INTEGER DEFAULT 0,
      bot_count INTEGER DEFAULT 0, crawler_count INTEGER DEFAULT 0,
      PRIMARY KEY (site_id, day)
    );
    INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count)
    VALUES ('Hy9hdxr5', '2026-12-02', 13928, 12316, 12352, 12000);
  `);
  preSqlite.exec(mig32);
  const preserved = preSqlite.prepare("SELECT pv, uv, uv_clean, rollup_version FROM rollup_site_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-02'").get();
  assert.equal(preserved.pv, 13928);
  assert.equal(preserved.uv, 12316);
  assert.equal(preserved.uv_clean, 0);
  assert.equal(preserved.rollup_version, 0);
  const tbl = preSqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='rollup_site_hourly'").get();
  assert.equal(tbl?.name, 'rollup_site_hourly');

  // Also verify eventsTableDDL('202607') builds the real 70-col table + all 5 covering indexes cleanly
  for (const ddl of mod.eventsTableDDL('202607')) preSqlite.exec(ddl);

  // 1b. Real 70-column schema from shared/schema.sql (ALL legacy indexes present, ZERO ANALYZE)
  // Verifies SQLite chooses COVERING INDEX even when ts is column #68 (>= 63 colUsed overflow)
  // and competing index idx_ev202607_site_ev_ts(site_id, event, ts) exists.
  const fullDb = createD1(['202612']);
  const cols = fullDb.sqlite.prepare('PRAGMA table_info(events_202607)').all();
  assert.ok(cols.length >= 68, `expected real ~70-col events_202607 table, got ${cols.length} cols`);

  function assertCoveringPlans(tableName, suffix) {
    const plans = [
      [`idx_ev${suffix}_pv_agg`, `SELECT COUNT(*) AS pv, COUNT(DISTINCT visitor_id) AS uv, COUNT(DISTINCT CASE WHEN verdict='clean' THEN visitor_id END) AS uv_clean, COUNT(DISTINCT session_id) AS sessions, SUM(CASE WHEN verdict='clean' THEN 1 ELSE 0 END) AS clean_count FROM ${tableName} WHERE site_id=? AND event='pageview' AND ts>=? AND ts<?`],
      [`idx_ev${suffix}_pv_agg`, `SELECT site_id, COUNT(*) AS pv, COUNT(DISTINCT visitor_id) AS uv, COUNT(DISTINCT CASE WHEN verdict='clean' THEN visitor_id END) AS uv_clean FROM ${tableName} WHERE site_id IN (?,?) AND event='pageview' AND ts>=? AND ts<? GROUP BY site_id`],
      [`idx_ev${suffix}_pv_agg`, `SELECT CAST(((ts - ?) / 3600000) AS INTEGER) AS bucket, COUNT(*) AS pv, COUNT(DISTINCT visitor_id) AS uv, COUNT(DISTINCT CASE WHEN verdict='clean' THEN visitor_id END) AS uv_clean FROM ${tableName} WHERE site_id=? AND event='pageview' AND ts>=? AND ts<? GROUP BY bucket`],
      [`idx_ev${suffix}_pv_flags`, `SELECT SUM(CASE WHEN (bot_flags & 1) != 0 THEN 1 ELSE 0 END) FROM ${tableName} WHERE site_id=? AND event='pageview' AND bot_flags != 0 AND ts>=? AND ts<?`],
      [`idx_ev${suffix}_404`, `SELECT path AS key, COUNT(*) AS pv, COUNT(DISTINCT visitor_id) AS uv, COALESCE(MAX(NULLIF(referrer, '')), '') AS sample_ref FROM ${tableName} WHERE site_id=? AND (http_status = 404 OR event = '404') AND verdict NOT IN ('bot','crawler') AND ts>=? AND ts<? GROUP BY path`],
      [`idx_ev${suffix}_404`, `SELECT site_id, COUNT(*) AS n FROM ${tableName} WHERE site_id IN (?,?) AND (http_status = 404 OR event = '404') AND verdict NOT IN ('bot','crawler') AND ts>=? AND ts<? GROUP BY site_id`],
      [`idx_ev${suffix}_vitals`, `SELECT path, lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms FROM ${tableName} WHERE site_id=? AND event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') AND (lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL OR fcp_ms IS NOT NULL OR ttfb_ms IS NOT NULL) AND ts>=? AND ts<?`],
      [`idx_ev${suffix}_vitals`, `SELECT site_id, SUM(CASE WHEN lcp_ms > 0 AND lcp_ms < 60000 THEN lcp_ms ELSE 0 END) AS lcp_sum, SUM(CASE WHEN lcp_ms > 0 AND lcp_ms < 60000 THEN 1 ELSE 0 END) AS lcp_n, SUM(CASE WHEN cls >= 0 AND cls < 10 THEN cls ELSE 0 END) AS cls_sum, SUM(CASE WHEN inp_ms > 0 AND inp_ms < 60000 THEN inp_ms ELSE 0 END) AS inp_sum FROM ${tableName} WHERE site_id IN (?,?) AND event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') AND (lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL OR fcp_ms IS NOT NULL OR ttfb_ms IS NOT NULL) AND ts>=? AND ts<? GROUP BY site_id`],
      [`idx_ev${suffix}_friction`, `SELECT COALESCE(path, '/') AS path, SUM(COALESCE(rage_count, 0)) AS rage, SUM(COALESCE(dead_count, 0)) AS dead, SUM(COALESCE(err_count, 0)) AS errors, SUM(COALESCE(quick_back_count, 0)) AS quick_backs, COUNT(DISTINCT visitor_id) AS affected_visitors FROM ${tableName} WHERE site_id=? AND event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0) AND ts>=? AND ts<? GROUP BY path`],
      [`idx_ev${suffix}_friction`, `SELECT site_id, SUM(COALESCE(rage_count, 0)) AS rage, SUM(COALESCE(dead_count, 0)) AS dead, SUM(COALESCE(err_count, 0)) AS err, SUM(COALESCE(quick_back_count, 0)) AS qb FROM ${tableName} WHERE site_id IN (?,?) AND event IN ('page_leave','page_pulse') AND verdict NOT IN ('bot','crawler') AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0) AND ts>=? AND ts<? GROUP BY site_id`],
    ];
    for (const [idxName, sql] of plans) {
      const details = fullDb.sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail).join(' | ');
      assert.match(details, new RegExp(`COVERING INDEX ${idxName}`), `[${tableName}] expected COVERING INDEX ${idxName}, got: ${details}`);
    }
  }

  assertCoveringPlans('events_202607', '202607');
  assertCoveringPlans('events_202612', '202612');
});

test('2. Auth returns HTTP 503 (never 401) on D1 overload and debounces last_used_at writes', async () => {
  const db = createD1([]);
  const now = Date.parse('2026-12-07T15:00:00Z');
  const key = await mod.mintAgentKey({
    ownerId: 'admin',
    name: 'Test Agent',
    scopes: ['read'],
    siteIds: null,
    now,
  });
  db.sqlite.prepare(`
    INSERT INTO agent_api_keys (id, owner_id, name, key_prefix, key_hash, scopes_json, site_ids_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(key.row.id, key.row.owner_id, key.row.name, key.row.key_prefix, key.row.key_hash, key.row.scopes_json, key.row.site_ids_json, key.row.created_at);

  // Debounce test: 2 requests within 60s execute only 1 UPDATE last_used_at; request +6m later executes 2nd UPDATE
  const req1 = new Request('https://api.example.com/v1/sites', { headers: { authorization: `Bearer ${key.plaintext}` } });
  await mod.authenticateRequest(req1, { DB: db, HMAC_KEY: 'hmac' }, now);
  const updatesAfter1 = db.executedSql.filter((s) => s.includes('UPDATE agent_api_keys SET last_used_at')).length;
  assert.equal(updatesAfter1, 1);

  await mod.authenticateRequest(req1, { DB: db, HMAC_KEY: 'hmac' }, now + 60_000);
  const updatesAfter2 = db.executedSql.filter((s) => s.includes('UPDATE agent_api_keys SET last_used_at')).length;
  assert.equal(updatesAfter2, 1, 'second auth within 5 min must skip last_used_at UPDATE');

  await mod.authenticateRequest(req1, { DB: db, HMAC_KEY: 'hmac' }, now + 6 * 60_000);
  const updatesAfter3 = db.executedSql.filter((s) => s.includes('UPDATE agent_api_keys SET last_used_at')).length;
  assert.equal(updatesAfter3, 2, 'auth after 5 min debounce window updates last_used_at');

  // Overload simulation: D1 throws "D1_ERROR: D1 DB is overloaded"
  const overloadedDb = {
    prepare() {
      const stmt = {
        bind() { return stmt; },
        async first() { throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'); },
        async all() { throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'); },
        async run() { throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.'); },
      };
      return stmt;
    },
    async batch() { throw new Error('D1_ERROR: D1 DB is overloaded.'); },
  };
  const envOverloaded = { DB: overloadedDb, HMAC_KEY: 'hmac', API_TOKEN: 'master' };

  // /mcp must return 503 with Retry-After and NEVER 401 + www-authenticate
  const mcpResp = await mod.handleMcpHttp(
    new Request('https://analytics.example.com/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${key.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    }),
    envOverloaded,
    now,
  );
  assert.equal(mcpResp.status, 503, 'MCP auth lookup overload must return 503, not 401');
  assert.equal(mcpResp.headers.get('www-authenticate'), null, '503 must NOT emit www-authenticate');
  assert.equal(mcpResp.headers.get('retry-after'), '2');

  // /v1/sites must also return 503 retryable
  const apiResp = await mod.apiWorker.fetch(
    new Request('https://api.example.com/v1/sites', { headers: { authorization: `Bearer ${key.plaintext}` } }),
    envOverloaded,
  );
  assert.equal(apiResp.status, 503);
  const apiBody = await apiResp.json();
  assert.equal(apiBody.retryable, true);
});

test('3. High-volume Hy9hdxr5-profile accuracy: rollups skip raw past scans, RPV precision preserved, diagnosis bundle deduplicates, ranking uses site tz + live today', async () => {
  const db = createD1(['202612']);
  // 2026-12-07 17:30 UTC = 2026-12-08 01:30 Asia/Shanghai (cross-midnight CST vs UTC!)
  const now = Date.parse('2026-12-07T17:30:00Z');
  const insSite = db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at)
     VALUES (?, 'admin', ?, ?, ?, 'active', ?)`,
  );
  insSite.run('Hy9hdxr5', 'Krillion Unlimited', '["unlimited-krillion.com"]', 'Asia/Shanghai', Date.parse('2026-12-01T15:00:00Z'));
  insSite.run('otherUtc', 'UTC Helper', '["utchelper.dev"]', 'UTC', Date.parse('2026-12-01T00:00:00Z'));

  const insSess = db.sqlite.prepare(`
    INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, exit_page, entry_host, pageviews, events_count, duration_ms, had_interaction, had_pointer, is_bounce, source, channel, verdict, started_at, last_active_at, last_pageview_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insVp = db.sqlite.prepare(`
    INSERT OR REPLACE INTO visitor_profiles (site_id, visitor_id, events_count, sessions_count, verdict, first_seen, last_seen)
    VALUES (?, ?, 5, ?, ?, ?, ?)
  `);
  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202612 (
      eid, site_id, event, visitor_id, session_id, url, hostname, path, ref_domain,
      country, browser, os, device_type, screen_w,
      duration_ms, scroll_depth, verdict, bot_score, bot_flags,
      lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms,
      err_count, rage_count, dead_count, quick_back_count, http_status, props, ts, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'US', 'Chrome', 'Windows', 'desktop', 1440, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 200, ?, ?, ?)
  `);

  // Seed 600 clean + 30 suspect + 40 bot + 20 crawler sessions on Dec 6 CST (past) and Dec 7 CST (yesterday) and 40 on Dec 8 CST (today)
  // Plus 8x custom gameplay events (ai_judge_use) and $4.99 single revenue order -> RPV = 4.99 / 640 ≈ $0.0078 (<$0.01!)
  const dec6 = Date.parse('2026-12-06T04:00:00Z'); // 12:00 CST Dec 6
  const dec7 = Date.parse('2026-12-07T04:00:00Z'); // 12:00 CST Dec 7
  const dec8Cst = Date.parse('2026-12-07T16:30:00Z'); // 00:30 CST Dec 8 (still Dec 7 in UTC!)

  let evSeq = 0;
  function seedBatch(baseTs, cleanN, suspectN, botN, dayTag) {
    for (let i = 0; i < cleanN; i++) {
      const vid = `v_${dayTag}_c_${i}`;
      const sid = `s_${dayTag}_c_${i}`;
      const ts = baseTs + i * 1000;
      const isReturn = dayTag === 'd7' && i < 15;
      const actualVid = isReturn ? `v_d6_c_${i}` : vid;
      const firstTs = isReturn ? dec6 + i * 1000 : ts;
      insSess.run(sid, 'Hy9hdxr5', actualVid, '/', '/', 'unlimited-krillion.com', 1, 10, 95_000, 0, 'google.com', 'organic_search', 'clean', ts, ts + 95_000, ts);
      insVp.run('Hy9hdxr5', actualVid, isReturn ? 2 : 1, 'clean', firstTs, ts);
      insEv.run(`e_${++evSeq}`, 'Hy9hdxr5', 'pageview', actualVid, sid, 'https://unlimited-krillion.com/', 'unlimited-krillion.com', '/', 'google.com', null, null, 'clean', 0, null, null, null, null, null, 0, 0, 0, 0, null, ts, ts);
      // Behavior carrier with vitals + JS error on every 5th clean visitor
      const hasErr = i % 5 === 0 ? 1 : 0;
      const props = hasErr ? JSON.stringify({ err: [{ m: 'resource load failed: script', n: 1 }] }) : null;
      insEv.run(`e_${++evSeq}`, 'Hy9hdxr5', 'page_leave', actualVid, sid, 'https://unlimited-krillion.com/', 'unlimited-krillion.com', '/', 'google.com', 95_000, 80, 'clean', 0, 1200 + (i % 5) * 200, 0.02, 80, 700, 180, hasErr, 0, 0, 0, props, ts + 95_000, ts + 95_000);
      // 4 high-frequency gameplay custom events per visitor
      for (let g = 0; g < 4; g++) {
        insEv.run(`e_${++evSeq}`, 'Hy9hdxr5', 'ai_judge_use', actualVid, sid, 'https://unlimited-krillion.com/', 'unlimited-krillion.com', '/', 'google.com', null, null, 'clean', 0, null, null, null, null, null, 0, 0, 0, 0, null, ts + 15_000 + g * 5000, ts + 15_000 + g * 5000);
      }
    }
    for (let i = 0; i < suspectN; i++) {
      const vid = `v_${dayTag}_s_${i}`, sid = `s_${dayTag}_s_${i}`, ts = baseTs + 500_000 + i * 1000;
      insSess.run(sid, 'Hy9hdxr5', vid, '/', '/', 'unlimited-krillion.com', 1, 1, 2000, 1, 'bing.com', 'organic_search', 'suspect', ts, ts + 2000, ts);
      insEv.run(`e_${++evSeq}`, 'Hy9hdxr5', 'pageview', vid, sid, 'https://unlimited-krillion.com/', 'unlimited-krillion.com', '/', 'bing.com', null, null, 'suspect', mod.FLAG.DATACENTER_ASN, null, null, null, null, null, 0, 0, 0, 0, null, ts, ts);
    }
    for (let i = 0; i < botN; i++) {
      const vid = `v_${dayTag}_b_${i}`, sid = `s_${dayTag}_b_${i}`, ts = baseTs + 700_000 + i * 1000;
      insSess.run(sid, 'Hy9hdxr5', vid, '/', '/', 'unlimited-krillion.com', 1, 1, 0, 1, null, 'direct', 'bot', ts, ts, ts);
      insEv.run(`e_${++evSeq}`, 'Hy9hdxr5', 'pageview', vid, sid, 'https://unlimited-krillion.com/', 'unlimited-krillion.com', '/', null, null, null, 'bot', mod.FLAG.DATACENTER_ASN, null, null, null, null, null, 0, 0, 0, 0, null, ts, ts);
    }
  }

  seedBatch(dec6, 300, 10, 20, 'd6');
  seedBatch(dec7, 300, 10, 20, 'd7');
  seedBatch(dec8Cst, 40, 2, 4, 'd8'); // today in Asia/Shanghai (2026-12-08), yesterday in UTC!

  // Seed 1 revenue order ($4.99 USD) on Dec 6
  db.sqlite.prepare(`
    INSERT INTO revenue_events (site_id, order_id, visitor_id, session_id, ts, created_at, amount, currency, amount_usd, product, provider, source, channel, landing_page)
    VALUES ('Hy9hdxr5', 'ord_kr1', 'v_d6_c_0', 's_d6_c_0', ?, ?, 4.99, 'USD', 4.99, 'Supporter', 'stripe', 'google.com', 'organic_search', '/')
  `).run(dec6 + 60_000, dec6 + 60_000);

  // Run backfillRollups for Dec 6 & Dec 7 (Asia/Shanghai)
  const bf = await mod.backfillRollups(db, { days: ['2026-12-06', '2026-12-07'], siteIds: ['Hy9hdxr5'], now });
  assert.deepEqual(bf.errors, []);

  // Confirm rollup_site_daily has rollup_version>=2 (v33 promotes to 3) and exact uv_clean + err_count + rollup_site_hourly populated
  const rDec6 = db.sqlite.prepare("SELECT pv, uv, uv_clean, err_count, rollup_version FROM rollup_site_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-06'").get();
  assert.equal(rDec6.pv, 330);
  assert.equal(rDec6.uv, 330);
  assert.equal(rDec6.uv_clean, 300);
  assert.equal(rDec6.err_count, 60);
  assert.ok(rDec6.rollup_version >= 2, `expected rollup_version >= 2, got ${rDec6.rollup_version}`);
  const hrDec6 = db.sqlite.prepare("SELECT SUM(visitors) AS v, SUM(conversions) AS c, SUM(bots) AS b FROM rollup_site_hourly WHERE site_id='Hy9hdxr5' AND day='2026-12-06'").get();
  assert.equal(hrDec6.v, 310);
  assert.equal(hrDec6.c, 1200);
  assert.equal(hrDec6.b, 20);

  // 1) Yesterday (2026-12-07 CST, fully rolled up v32): sitesSummary & sitesStreetSummary must perform ZERO raw events_202612 scans!
  db.executedSql.length = 0;
  const ydaySum = await mod.sitesSummary(db, [{ site_id: 'Hy9hdxr5', timezone: 'Asia/Shanghai' }], 'yesterday', now);
  const ydayRawReadsSum = db.executedSql.filter((s) => s.includes('events_202612')).length;
  assert.equal(ydayRawReadsSum, 0, 'sitesSummary(yesterday) must not scan raw events_202612 when rolled up');
  assert.equal(ydaySum.sites[0].pv, 330);
  assert.equal(ydaySum.sites[0].uv_clean, 300);

  db.executedSql.length = 0;
  const ydayStreet = await mod.sitesStreetSummary(db, [{ site_id: 'Hy9hdxr5', name: 'Krillion Unlimited', allowed_domains: '["unlimited-krillion.com"]', timezone: 'Asia/Shanghai' }], 'yesterday', now);
  const ydayRawReadsStreet = db.executedSql.filter((s) => s.includes('events_202612')).length;
  assert.equal(ydayRawReadsStreet, 0, 'sitesStreetSummary(yesterday) must not scan raw events_202612 when v32 rolled up');
  assert.equal(ydayStreet.sites[0].pageviews, 330);
  assert.equal(ydayStreet.sites[0].uv_clean, 300);
  assert.equal(ydayStreet.sites[0].friction_breakdown.errors, 60);

  // 2) Overview 7d: exact distinct clean visitors (300 + 300 - 15 returning + 40 = 625) & small non-zero RPV preserved!
  const p7d = mod.parsePeriod('7d', 'Asia/Shanghai', now);
  const ov7d = await mod.overview(db, 'Hy9hdxr5', p7d, [], true);
  assert.equal(ov7d.pv, 706);
  assert.equal(ov7d.uv_clean, 625);
  assert.equal(ov7d.conversions, (300 + 300 + 40) * 4);
  assert.equal(ov7d.revenue, 4.99);
  assert.equal(ov7d.orders, 1);
  assert.ok(ov7d.rpv > 0 && ov7d.rpv < 0.01, `expected precise small non-zero rpv, got ${ov7d.rpv}`);
  assert.ok(ov7d.revenue_conversion_rate > 0 && ov7d.revenue_conversion_rate < 0.01, `expected precise small non-zero conv rate, got ${ov7d.revenue_conversion_rate}`);

  // 3) Timeseries uv_clean matches daily clean visitors (300, 300, 40)
  const tsClean = await mod.timeseries(db, 'Hy9hdxr5', 'uv_clean', p7d, 'day');
  assert.equal(tsClean.points.find((p) => p.day === '2026-12-06')?.value, 300);
  assert.equal(tsClean.points.find((p) => p.day === '2026-12-07')?.value, 300);
  assert.equal(tsClean.points.find((p) => p.day === '2026-12-08')?.value, 40);

  // 4) Quality 7d sums daily rollup + live today accurately and counts bot_flags via partial index
  const q7d = await mod.quality(db, 'Hy9hdxr5', p7d);
  assert.equal(q7d.totals.clean, 640);
  assert.equal(q7d.totals.suspect, 22);
  assert.equal(q7d.totals.bot, 44);
  assert.equal(q7d.flags.DATACENTER_ASN, 66);

  // 5) Vitals 7d runs in ONE single query (not 6!) and returns exact p75
  db.executedSql.length = 0;
  const vt7d = await mod.vitals(db, 'Hy9hdxr5', p7d);
  const vitalsQueries = db.executedSql.filter((s) => s.includes('events_202612')).length;
  assert.equal(vitalsQueries, 1, 'vitals() must run in 1 single query, not 6');
  assert.equal(vt7d.metrics.lcp_ms.count, 640);
  assert.equal(vt7d.metrics.lcp_ms.p75, 1800);

  // 6) Friction Diagnostics 7d returns exact full-period total_errors (60 + 60 + 8 = 128), zero truncation
  const fr7d = await mod.frictionDiagnostics(db, 'Hy9hdxr5', p7d);
  assert.equal(fr7d.summary.total_errors, 128);
  assert.equal(fr7d.errors.length, 1);
  assert.match(fr7d.errors[0].message, /resource load failed: script/);

  // 7) Retention Cohorts 7d includes ALL 3 recent cohorts (Dec 8, Dec 7, Dec 6) for non-bot human traffic (clean + suspect)
  const ret7d = await mod.retentionCohorts(db, 'Hy9hdxr5', p7d, { granularity: 'day' });
  const cDec8 = ret7d.cohorts.find((c) => c.cohort === '2026-12-08');
  const cDec7 = ret7d.cohorts.find((c) => c.cohort === '2026-12-07');
  const cDec6 = ret7d.cohorts.find((c) => c.cohort === '2026-12-06');
  assert.equal(cDec8?.size, 42, 'most recent cohort 2026-12-08 present (40 clean + 2 suspect)');
  assert.equal(cDec7?.size, 295, '2026-12-07 new human visitors = 300 + 10 suspect - 15 returning');
  assert.equal(cDec6?.size, 310, '2026-12-06 cohort = 300 clean + 10 suspect');
  assert.equal(cDec6?.buckets[0].retained, 15, 'D1 retained = 15 visitors');
  assert.equal(cDec6?.buckets[0].rate, Math.round((15 / 310) * 1000) / 1000);

  // 8) Ranking('today') respects Asia/Shanghai timezone & includes live today (2026-12-08 CST), NOT 0/stale UTC!
  const rankToday = await mod.ranking(db, mod.parsePeriod('today', 'UTC', now), 100, 'admin', 'today');
  const rKr = rankToday.sites.find((s) => s.site_id === 'Hy9hdxr5');
  assert.equal(rKr.pv, 46, 'ranking(today) reflects live 2026-12-08 CST events (40 clean + 2 suspect + 4 bot)');
  assert.equal(rKr.clean_pv, 42, 'clean_pv aligns with clean + suspect human traffic');
  assert.equal(rKr.external_pv, 42);
  assert.ok(rKr.internal_pv + rKr.external_pv <= rKr.clean_pv, 'internal + external never exceeds clean_pv');

  // 9) siteBriefing formats small non-zero RPV cleanly (never $0.00!)
  const brief = await mod.siteBriefing(db, { site_id: 'Hy9hdxr5', name: 'Krillion Unlimited', allowed_domains: '["unlimited-krillion.com"]' }, p7d);
  assert.doesNotMatch(brief.bullets.highlight.detail_en, /RPV \$0\.00\b/, 'briefing highlight must not round small non-zero RPV to $0.00');
  assert.doesNotMatch(brief.bullets.highlight.detail_zh, /RPV \$0\.00\b/);

  // 10) getSiteDiagnosisBundle reuses ov/fr/vt/p404 inside siteBriefing (1 vitals scan, not 2!)
  db.executedSql.length = 0;
  const bundle = await mod.getSiteDiagnosisBundle(db, 'Hy9hdxr5', '7d', now);
  assert.equal(bundle.kpis.uv_clean, 625);
  assert.equal(bundle.kpis.revenue, 4.99);
  const bundleVitalsScans = db.executedSql.filter((s) => s.includes('lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms')).length;
  assert.equal(bundleVitalsScans, 1, 'diagnosis bundle must run vitals once (shared with briefing), not twice');
});

test('4. Console frontend JS syntax, retry/error guards, lazy CTIT, and compact RPV formatting hygiene', () => {
  for (const rel of [
    'workers/console/public/site-briefing.js',
    'workers/console/public/site-deep.js',
    'workers/console/public/i18n.js',
  ]) {
    const src = fs.readFileSync(path.resolve(rel), 'utf8');
    new vm.Script(src, { filename: rel });
  }

  for (const rel of ['workers/console/public/site.html', 'workers/console/public/sites.html']) {
    const html = fs.readFileSync(path.resolve(rel), 'utf8');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length > 0, `${rel} must contain inline script`);
    for (let i = 0; i < scripts.length; i++) {
      new vm.Script(scripts[i][1], { filename: `${rel}#script-${i}` });
    }
  }

  const siteHtml = fs.readFileSync(path.resolve('workers/console/public/site.html'), 'utf8');
  assert.match(siteHtml, /if \(r\.ok\) return r\.json\(\)/, 'site.html get() must verify r.ok before parsing JSON');
  assert.match(siteHtml, /r\.status === 503/, 'site.html get() must retry transient 503 overload errors');
  assert.match(siteHtml, /async function loadCtit\(\)\s*\{\s*const gen = dataGen;/, 'site.html loadCtit() must guard against stale period/filter generation');
  assert.match(siteHtml, /async function loadQuality\(\)[\s\S]*renderRetryNotice\(document\.getElementById\('quality'\), loadQuality\)/, 'site.html loadQuality() must render retry notice on failure');
  assert.match(siteHtml, /moneyCompact\(o\.rpv/, 'site.html must format small RPV with moneyCompact');
  assert.match(siteHtml, /pctCompact\(o\.revenue_conversion_rate/, 'site.html must format small conversion rate with pctCompact');
  assert.match(siteHtml, /\['uv_clean', 'Clean visitors'\]/, 'site.html must expose Clean visitors metric');

  const sitesHtml = fs.readFileSync(path.resolve('workers/console/public/sites.html'), 'utf8');
  assert.match(sitesHtml, /async function fetchJsonRetry/, 'sites.html must check r.ok & retry 503');
  assert.match(sitesHtml, /sitesErrBanner/, 'sites.html must expose retry banner on persistent failure');

  const briefingJs = fs.readFileSync(path.resolve('workers/console/public/site-briefing.js'), 'utf8');
  assert.match(briefingJs, /briefRetry/, 'site-briefing.js must render retry action on persistent failure');
  assert.match(briefingJs, /period !== cachedPeriod/, 'site-briefing.js must clear stale briefing cache on period change');

  const deepJs = fs.readFileSync(path.resolve('workers/console/public/site-deep.js'), 'utf8');
  assert.match(deepJs, /d\.sampled_details/, 'site-deep.js must surface sampled details note when sampled_details=true');
});

test('5. P0-2 regression: sitesStreetSummary never double-counts friction/404/vitals/hourly24h when missingCore and missingPerfOnly overlap on pre-0032 rows', async () => {
  const db = createD1(['202612']);
  const now = Date.parse('2026-12-07T12:00:00Z');
  const created = Date.parse('2026-12-01T00:00:00Z');
  const insSite = db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at)
     VALUES (?, 'admin', ?, ?, 'UTC', 'active', ?)`,
  );
  insSite.run('siteA', 'Site A', '["a.example.com"]', created);
  insSite.run('siteB', 'Site B', '["b.example.com"]', created);

  // Site A has pre-0032 rollup rows (rollup_version=0) on Dec 2..Dec 6, missing Dec 1.
  // Site B has NO rollup rows on Dec 2..Dec 6 (only Dec 1).
  // Previously both sites triggered overlapping bounding-box spans causing Site A's Dec 2..6
  // errors, 404s, vitals, and hourly24h to be counted TWICE (20 instead of 10, 2 instead of 1)!
  const insRollup = db.sqlite.prepare(`
    INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, suspect_count, bot_count, crawler_count, rollup_version)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?)
  `);
  for (const d of ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']) {
    insRollup.run('siteA', d, 100, 80, 90, 100, 0);
  }
  insRollup.run('siteB', '2026-12-01', 10, 10, 10, 10, 2);

  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202612 (
      eid, site_id, event, visitor_id, session_id, url, hostname, path,
      verdict, bot_score, bot_flags, lcp_ms, err_count, http_status, ts, created_at
    ) VALUES (?, ?, ?, ?, ?, 'https://a.example.com/', 'a.example.com', '/', 'clean', 0, 0, ?, ?, ?, ?, ?)
  `);
  // Site A Dec 1 (unrolled): 5 pageviews
  for (let i = 0; i < 5; i++) {
    const ts = Date.parse('2026-12-01T10:00:00Z') + i * 1000;
    insEv.run(`a_d1_${i}`, 'siteA', 'pageview', `va_d1_${i}`, `sa_d1_${i}`, null, 0, 200, ts, ts);
  }
  // Site A Dec 2 (pre-0032 rolled up): 10 JS errors + 1 LCP sample + 1 404
  const d2Ts = Date.parse('2026-12-02T10:00:00Z');
  insEv.run('a_d2_err', 'siteA', 'page_leave', 'va_d2_0', 'sa_d2_0', 1800, 10, 200, d2Ts, d2Ts);
  insEv.run('a_d2_404', 'siteA', '404', 'va_d2_1', 'sa_d2_1', null, 0, 404, d2Ts + 1000, d2Ts + 1000);
  // Site A Dec 6 20:00 UTC (within trailing 24h of Dec 7 12:00 UTC, pre-0032 rolled up): 1 pageview
  const d6Late = Date.parse('2026-12-06T20:00:00Z');
  insEv.run('a_d6_late', 'siteA', 'pageview', 'va_d6_0', 'sa_d6_0', null, 0, 200, d6Late, d6Late);
  // Site B Dec 3 (unrolled): 3 pageviews + 4 errors
  const d3Ts = Date.parse('2026-12-03T10:00:00Z');
  insEv.run('b_d3_pv', 'siteB', 'pageview', 'vb_d3_0', 'sb_d3_0', null, 0, 200, d3Ts, d3Ts);
  insEv.run('b_d3_err', 'siteB', 'page_leave', 'vb_d3_0', 'sb_d3_0', null, 4, 200, d3Ts + 1000, d3Ts + 1000);

  const street = await mod.sitesStreetSummary(
    db,
    [
      { site_id: 'siteA', name: 'Site A', allowed_domains: '["a.example.com"]', timezone: 'UTC', created_at: created },
      { site_id: 'siteB', name: 'Site B', allowed_domains: '["b.example.com"]', timezone: 'UTC', created_at: created },
    ],
    '7d',
    now,
  );
  const resA = street.sites.find((s) => s.site_id === 'siteA');
  const resB = street.sites.find((s) => s.site_id === 'siteB');

  assert.equal(resA.pageviews, 505, 'siteA PV = 5*100 rolled + 5 unrolled Dec 1 (no double-count)');
  assert.equal(resA.friction_breakdown.errors, 10, 'siteA errors must be 10, never 20');
  assert.equal(resA.friction_breakdown.hits_404, 1, 'siteA 404s must be 1, never 2');
  assert.equal(resA.friction_count, 11, 'siteA total friction must be 11, never 22');
  assert.ok(resA.sub_scores.speed_vitals > 0, 'siteA LCP sample contributes to speed_vitals sub-score');
  const h20A = resA.hourly_visitors.find((h) => h.hour === 20);
  const h10A = resA.hourly_visitors.find((h) => h.hour === 10);
  assert.equal(h20A?.pageviews, 1, 'siteA Dec 6 20:00 pre-0032 pageview must be counted once (1), never twice (2)');
  assert.equal(h20A?.visitors, 1);
  assert.equal(h10A?.pageviews, 5, 'siteA Dec 1 10:00 unrolled pageviews = 5');
  assert.equal(resA.hourly_visitors.reduce((acc, h) => acc + h.pageviews, 0), 6, 'siteA 24h clock profile total = 5 + 1 = 6');
  assert.equal(street.hourly24h.find((h) => h.hour === 20)?.visitors, 1, 'street hourly24h hour 20 = 1, never 2');

  assert.equal(resB.pageviews, 11, 'siteB PV = 10 rolled Dec 1 + 1 unrolled Dec 3');
  assert.equal(resB.friction_breakdown.errors, 4);
});

test('6. P1-3 regression: multi-site 30d prunes pre-creation days and never drags rolled-up Hy9hdxr5 into sibling raw scans', async () => {
  const db = createD1(['202612']);
  const now = Date.parse('2026-12-07T12:00:00Z');
  const krCreated = Date.parse('2026-12-01T15:00:00Z');
  const oldCreated = Date.parse('2026-11-01T00:00:00Z');

  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at)
     VALUES (?, 'admin', ?, ?, 'UTC', 'active', ?)`,
  ).run('Hy9hdxr5', 'Krillion Unlimited', '["unlimited-krillion.com"]', krCreated);
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at)
     VALUES (?, 'admin', ?, ?, 'UTC', 'active', ?)`,
  ).run('quietOld', 'Quiet Older Site', '["quiet.example.com"]', oldCreated);

  // Hy9hdxr5 is 100% rolled up (rollup_version=2) for Dec 1..Dec 6 (its entire existence before today)
  const insR = db.sqlite.prepare(`
    INSERT INTO rollup_site_daily (site_id, day, pv, uv, uv_clean, sessions, clean_count, rollup_version)
    VALUES (?, ?, 1000, 900, 880, 920, 980, 2)
  `);
  for (const d of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']) {
    insR.run('Hy9hdxr5', d);
  }
  // quietOld is missing Dec 6 rollup and has an event on Dec 6
  const d6Ts = Date.parse('2026-12-06T09:00:00Z');
  db.sqlite.prepare(`
    INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_score, bot_flags, ts, created_at)
    VALUES ('q_d6_1', 'quietOld', 'pageview', 'vq1', 'sq1', 'https://quiet.example.com/', 'quiet.example.com', '/', 'clean', 0, 0, ?, ?)
  `).run(d6Ts, d6Ts);

  const pastPeriod = 'custom:2026-11-08:2026-12-06'; // 29 past days, no live today
  const siteInputs = [
    { site_id: 'Hy9hdxr5', name: 'Krillion Unlimited', allowed_domains: '["unlimited-krillion.com"]', timezone: 'UTC', created_at: krCreated },
    { site_id: 'quietOld', name: 'Quiet Older Site', allowed_domains: '["quiet.example.com"]', timezone: 'UTC', created_at: oldCreated },
  ];

  // 1) sitesSummary over 30d past window: ZERO events_202612 queries may bind Hy9hdxr5!
  db.executedCalls.length = 0;
  const sSum = await mod.sitesSummary(db, siteInputs, pastPeriod, now);
  const krRawInSummary = db.executedCalls.filter((c) => c.sql.includes('events_202612') && c.binds.includes('Hy9hdxr5'));
  assert.equal(krRawInSummary.length, 0, 'sitesSummary must NOT scan events_202612 for rolled-up Hy9hdxr5');
  assert.equal(sSum.sites.find((s) => s.site_id === 'Hy9hdxr5').pv, 6000);
  assert.equal(sSum.sites.find((s) => s.site_id === 'quietOld').pv, 1);

  // 2) sitesStreetSummary over 30d past window: ZERO events_202612 queries may bind Hy9hdxr5!
  db.executedCalls.length = 0;
  const stSum = await mod.sitesStreetSummary(db, siteInputs, pastPeriod, now);
  const krRawInStreet = db.executedCalls.filter((c) => c.sql.includes('events_202612') && c.binds.includes('Hy9hdxr5'));
  assert.equal(krRawInStreet.length, 0, 'sitesStreetSummary must NOT scan events_202612 for rolled-up Hy9hdxr5');
  assert.equal(stSum.sites.find((s) => s.site_id === 'Hy9hdxr5').pageviews, 6000);
  assert.equal(stSum.sites.find((s) => s.site_id === 'quietOld').pageviews, 1);

  // 3) ranking over 30d past window: ZERO events_202612 queries may bind Hy9hdxr5!
  db.executedCalls.length = 0;
  const rk = await mod.ranking(db, mod.parsePeriod(pastPeriod, 'UTC', now), 100, 'admin', pastPeriod);
  const krRawInRanking = db.executedCalls.filter((c) => c.sql.includes('events_202612') && c.binds.includes('Hy9hdxr5'));
  assert.equal(krRawInRanking.length, 0, 'ranking must NOT scan events_202612 for rolled-up Hy9hdxr5');
  assert.equal(rk.sites.find((s) => s.site_id === 'Hy9hdxr5').pv, 6000);
  assert.equal(rk.sites.find((s) => s.site_id === 'quietOld').pv, 1);
});

test('7. P1-1/P1-2/P2-3/P2-1 regressions: sequential DDL, consumer existing-table guard, failure-safe v32 backfill, event-scoped PERF_COLS_SQL, and friction uv clamp', async () => {
  const db = createD1(['202612']);

  // --- P1-1a: ensurePartitionSchema creates missing indexes one-by-one (no batch), tolerates per-index error, 0 DDL when present ---
  for (const idx of ['idx_ev202612_pv_agg', 'idx_ev202612_pv_flags', 'idx_ev202612_404', 'idx_ev202612_vitals', 'idx_ev202612_friction']) {
    db.sqlite.exec(`DROP INDEX IF EXISTS ${idx}`);
  }
  let failFlagsOnce = true;
  let batchCalls = 0;
  let createIdxCalls = 0;
  const wrappedDb = {
    prepare(sql) {
      const inner = db.prepare(sql);
      const wrap = (stmt) => ({
        bind(...args) { return wrap(stmt.bind(...args)); },
        all() { return stmt.all(); },
        first(c) { return stmt.first(c); },
        async run() {
          if (/CREATE\s+(?:UNIQUE\s+)?INDEX/i.test(sql)) {
            createIdxCalls++;
            if (failFlagsOnce && sql.includes('idx_ev202612_pv_flags')) {
              failFlagsOnce = false;
              throw new Error('simulated D1 timeout on one index');
            }
          }
          return stmt.run();
        },
      });
      return wrap(inner);
    },
    async batch(stmts) {
      batchCalls++;
      return db.batch(stmts);
    },
  };

  const t0 = Date.parse('2026-12-15T12:00:00Z');
  await mod.ensurePartitionSchema({ DB: wrappedDb }, new Set(['events_202612']), { now: t0 });
  assert.equal(batchCalls, 0, 'ensurePartitionSchema must NOT batch CREATE INDEX statements');
  assert.equal(createIdxCalls, 5, 'first run attempts only the 5 missing indexes');
  const after1 = new Set(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events_202612'").all().map((r) => r.name));
  assert.equal(after1.has('idx_ev202612_pv_agg'), true, 'succeeding indexes commit independently');
  assert.equal(after1.has('idx_ev202612_pv_flags'), false, 'failed index stayed absent until next run');

  // Within 6h cooldown: throttled (0 CREATE INDEX attempts so hourly :05 ticks don't thrash)
  createIdxCalls = 0;
  await mod.ensurePartitionSchema({ DB: wrappedDb }, new Set(['events_202612']), { now: t0 + 3_600_000 });
  assert.equal(createIdxCalls, 0, 'within 6h cooldown, ensurePartitionSchema skips retrying failed partition');

  // After 6h cooldown expires: creates ONLY the 1 remaining missing index
  createIdxCalls = 0;
  await mod.ensurePartitionSchema({ DB: wrappedDb }, new Set(['events_202612']), { now: t0 + 6 * 3_600_000 + 1000 });
  assert.equal(createIdxCalls, 1, 'post-cooldown run creates only the 1 still-missing index');
  const after2 = new Set(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='events_202612'").all().map((r) => r.name));
  assert.equal(after2.has('idx_ev202612_pv_flags'), true);

  // Third run is a 0-DDL no-op
  createIdxCalls = 0;
  await mod.ensurePartitionSchema({ DB: wrappedDb }, new Set(['events_202612']), { now: t0 + 7 * 3_600_000 });
  assert.equal(createIdxCalls, 0, 'already-indexed partition issues 0 CREATE INDEX statements');

  // --- P1-1b: ensureConsumerPartition skips bulk DDL batch on existing partition, runs full DDL on brand-new partition ---
  batchCalls = 0;
  createIdxCalls = 0;
  await mod.ensureConsumerPartition(wrappedDb, '202612');
  assert.equal(batchCalls, 0, 'consumer must NOT run eventsTableDDL batch on existing partition');
  assert.equal(createIdxCalls, 0);

  await mod.ensureConsumerPartition(wrappedDb, '202701');
  assert.equal(batchCalls, 1, 'consumer creates table + indexes for brand-new empty month partition');
  assert.ok(db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events_202701'").get());

  // --- P1-2: backfillPerfColumnsOnce holds cursor on failure, retries cleanly, only marks done when 0 rows remain < v2 ---
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at)
     VALUES ('bfSite', 'admin', 'Backfill Site', '["bf.example.com"]', 'UTC', 'active', ?)`,
  ).run(Date.parse('2026-12-01T00:00:00Z'));
  const insR = db.sqlite.prepare(`
    INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, rollup_version)
    VALUES ('bfSite', ?, 10, 10, 10, 10, 0)
  `);
  for (const d of ['2026-12-01', '2026-12-02', '2026-12-03']) insR.run(d);

  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_score, bot_flags, lcp_ms, err_count, ts, created_at)
    VALUES (?, 'bfSite', ?, ?, ?, 'https://bf.example.com/', 'bf.example.com', '/', 'clean', 0, 0, ?, ?, ?, ?)
  `);
  for (const [d, idx] of [['2026-12-01', 1], ['2026-12-02', 2], ['2026-12-03', 3]]) {
    const ts = Date.parse(`${d}T10:00:00Z`);
    // P2-3 check: pageview carrying spurious lcp_ms/err_count MUST be ignored by PERF_COLS_SQL!
    insEv.run(`bf_pv_${idx}`, 'pageview', `v_${idx}`, `s_${idx}`, 9999, 77, ts, ts);
    // Real page_leave carrier with valid lcp_ms=1400, err_count=3
    insEv.run(`bf_pl_${idx}`, 'page_leave', `v_${idx}`, `s_${idx}`, 1400, 3, ts + 5000, ts + 5000);
  }

  let failDec2 = true;
  const faultDb = {
    prepare(sql) {
      const inner = db.prepare(sql);
      const wrap = (stmt, curBinds = []) => ({
        bind(...args) { return wrap(stmt.bind(...args), args); },
        all() { return stmt.all(); },
        first(c) { return stmt.first(c); },
        async run() {
          if (failDec2 && sql.includes('UPDATE rollup_site_daily') && curBinds.includes('2026-12-02')) {
            failDec2 = false;
            throw new Error('simulated transient D1 timeout on 2026-12-02');
          }
          return stmt.run();
        },
      });
      return wrap(inner);
    },
    async batch(stmts) { return db.batch(stmts); },
  };

  await mod.backfillPerfColumnsOnce({ DB: faultDb });
  const flagAfterFail = db.sqlite.prepare("SELECT value FROM instance_settings WHERE key='rollup_perfcols_backfilled_v32'").get();
  const cursorAfterFail = db.sqlite.prepare("SELECT value FROM instance_settings WHERE key='rollup_perfcols_cursor_v32'").get();
  const versAfterFail = db.sqlite.prepare("SELECT day, rollup_version, err_count, lcp_sum, lcp_n FROM rollup_site_daily WHERE site_id='bfSite' ORDER BY day").all();
  assert.equal(flagAfterFail, undefined, 'must NOT mark backfill complete when any day failed');
  assert.equal(cursorAfterFail?.value, 'bfSite|2026-12-01', 'cursor must stop before failed day 2026-12-02');
  assert.equal(versAfterFail[0].rollup_version, 2);
  assert.equal(versAfterFail[1].rollup_version, 0, 'failed day stays at rollup_version=0 for retry');
  assert.equal(versAfterFail[2].rollup_version, 2);
  // P2-3 check on backfilled row: spurious pageview err_count=77 & lcp_ms=9999 ignored!
  assert.equal(versAfterFail[0].err_count, 3, 'PERF_COLS_SQL must restrict friction to page_leave/page_pulse');
  assert.equal(versAfterFail[0].lcp_sum, 1400, 'PERF_COLS_SQL must restrict vitals to page_leave/page_pulse');
  assert.equal(versAfterFail[0].lcp_n, 1);

  // Retry succeeds and heals 2026-12-02, then sets done flag
  await mod.backfillPerfColumnsOnce({ DB: faultDb });
  const flagAfterRetry = db.sqlite.prepare("SELECT value FROM instance_settings WHERE key='rollup_perfcols_backfilled_v32'").get();
  const dec2Fixed = db.sqlite.prepare("SELECT rollup_version, err_count, lcp_sum, lcp_n FROM rollup_site_daily WHERE site_id='bfSite' AND day='2026-12-02'").get();
  assert.equal(dec2Fixed.rollup_version, 2, 'failed day healed on retry');
  assert.equal(dec2Fixed.err_count, 3);
  assert.equal(dec2Fixed.lcp_sum, 1400);
  assert.equal(flagAfterRetry?.value, '1', 'done flag set only once 0 rows remain < v2');

  // --- P2-1 check: frictionDiagnostics clamps per-page affected_visitors to pg.uv when inferred quick-backs overlap ---
  const tQb = Date.parse('2026-12-05T10:00:00Z');
  for (let i = 0; i < 2; i++) {
    insEv.run(`qb_pv_${i}`, 'pageview', `vqb_${i}`, `sqb_${i}`, null, 0, tQb + i * 1000, tQb + i * 1000);
    insEv.run(`qb_pl_${i}`, 'page_leave', `vqb_${i}`, `sqb_${i}`, null, 1, tQb + 3000 + i * 1000, tQb + 3000 + i * 1000);
    db.sqlite.prepare(`
      INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, exit_page, entry_host, pageviews, events_count, duration_ms, had_interaction, had_pointer, is_bounce, source, channel, verdict, started_at, last_active_at, last_pageview_at)
      VALUES (?, 'bfSite', ?, '/', '/', 'bf.example.com', 1, 2, 3000, 0, 0, 1, 'google.com', 'organic_search', 'clean', ?, ?, ?)
    `).run(`sqb_${i}`, `vqb_${i}`, tQb + i * 1000, tQb + 3000 + i * 1000, tQb + i * 1000);
  }
  const fr = await mod.frictionDiagnostics(db, 'bfSite', mod.parsePeriod('custom:2026-12-05:2026-12-05', 'UTC', Date.parse('2026-12-07T00:00:00Z')));
  const rootPg = fr.pages.find((p) => p.path === '/');
  assert.equal(rootPg.uv, 2);
  assert.equal(rootPg.affected_visitors, 2, 'affected_visitors must clamp to pg.uv (2), never overflow to 4');
});
