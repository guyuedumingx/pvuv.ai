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

  function makeStmt(sql, binds = []) {
    return {
      bind(...args) {
        return makeStmt(sql, args.map((v) => (v === undefined ? null : v)));
      },
      async all() {
        executedSql.push(sql);
        const s = sqlite.prepare(sql);
        return { results: s.all(...binds), success: true, meta: {} };
      },
      async first(col) {
        executedSql.push(sql);
        const s = sqlite.prepare(sql);
        const row = s.get(...binds);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async run() {
        executedSql.push(sql);
        const s = sqlite.prepare(sql);
        const info = s.run(...binds);
        return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
      },
    };
  }

  return {
    sqlite,
    executedSql,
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

test('1. Migration 0032 is strictly additive, preserves rows, and enables covering partial index query plans', () => {
  const mig32 = fs.readFileSync(path.resolve('migrations/0032_high_volume_perf_and_accuracy.sql'), 'utf8');
  const noComments = mig32.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(noComments, /\bDROP\s+(TABLE|COLUMN|INDEX)\b/i, '0032 must never DROP anything');
  assert.doesNotMatch(noComments, /\bDELETE\s+FROM\b/i, '0032 must never DELETE historical rows');

  // Simulate pre-0032 database with existing rollup_site_daily row
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE events_202607 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      site_id TEXT NOT NULL, event TEXT NOT NULL, visitor_id TEXT NOT NULL, session_id TEXT NOT NULL,
      path TEXT NOT NULL, ref_domain TEXT, verdict TEXT DEFAULT 'clean', bot_flags INTEGER DEFAULT 0,
      lcp_ms INTEGER, cls REAL, inp_ms INTEGER, fcp_ms INTEGER, ttfb_ms INTEGER,
      err_count INTEGER, rage_count INTEGER, dead_count INTEGER, quick_back_count INTEGER,
      http_status INTEGER, ts INTEGER NOT NULL
    );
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

  sqlite.exec(mig32);

  // Existing row 100% preserved with default rollup_version = 0
  const preserved = sqlite.prepare("SELECT pv, uv, uv_clean, rollup_version FROM rollup_site_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-02'").get();
  assert.equal(preserved.pv, 13928);
  assert.equal(preserved.uv, 12316);
  assert.equal(preserved.uv_clean, 0);
  assert.equal(preserved.rollup_version, 0);

  // Verify rollup_site_hourly table created
  const tbl = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='rollup_site_hourly'").get();
  assert.equal(tbl?.name, 'rollup_site_hourly');

  // Verify all 5 partial covering indexes are chosen as COVERING INDEX by SQLite query planner
  const plans = [
    ['idx_ev202607_pv_agg', "SELECT COUNT(*), COUNT(DISTINCT visitor_id), COUNT(DISTINCT session_id), SUM(verdict='clean') FROM events_202607 WHERE site_id=? AND event='pageview' AND ts>=? AND ts<?"],
    ['idx_ev202607_pv_flags', "SELECT SUM(CASE WHEN bot_flags & 1 THEN 1 ELSE 0 END) FROM events_202607 WHERE site_id=? AND event='pageview' AND bot_flags != 0 AND ts>=? AND ts<?"],
    ['idx_ev202607_404', "SELECT path, COUNT(*), COUNT(DISTINCT visitor_id) FROM events_202607 WHERE site_id=? AND (http_status = 404 OR event = '404') AND ts>=? AND ts<? GROUP BY path"],
    ['idx_ev202607_vitals', "SELECT path, lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms FROM events_202607 WHERE site_id=? AND event IN ('page_leave','page_pulse') AND (lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL OR fcp_ms IS NOT NULL OR ttfb_ms IS NOT NULL) AND ts>=? AND ts<?"],
    ['idx_ev202607_friction', "SELECT path, SUM(rage_count), SUM(dead_count), SUM(err_count), SUM(quick_back_count) FROM events_202607 WHERE site_id=? AND event IN ('page_leave','page_pulse') AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0) AND ts>=? AND ts<? GROUP BY path"],
  ];
  for (const [idxName, sql] of plans) {
    const details = sqlite.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => r.detail).join(' | ');
    assert.match(details, new RegExp(`COVERING INDEX ${idxName}`), `expected COVERING INDEX ${idxName}, got: ${details}`);
  }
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

  // Confirm rollup_site_daily has rollup_version=2 and exact uv_clean + err_count + rollup_site_hourly populated
  const rDec6 = db.sqlite.prepare("SELECT pv, uv, uv_clean, err_count, rollup_version FROM rollup_site_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-06'").get();
  assert.equal(rDec6.pv, 330);
  assert.equal(rDec6.uv, 330);
  assert.equal(rDec6.uv_clean, 300);
  assert.equal(rDec6.err_count, 60);
  assert.equal(rDec6.rollup_version, 2);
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
  assert.match(siteHtml, /async function loadCtit\(\)/, 'site.html must lazy-load CTIT');
  assert.match(siteHtml, /moneyCompact\(o\.rpv/, 'site.html must format small RPV with moneyCompact');
  assert.match(siteHtml, /pctCompact\(o\.revenue_conversion_rate/, 'site.html must format small conversion rate with pctCompact');
  assert.match(siteHtml, /\['uv_clean', 'Clean visitors'\]/, 'site.html must expose Clean visitors metric');

  const sitesHtml = fs.readFileSync(path.resolve('workers/console/public/sites.html'), 'utf8');
  assert.match(sitesHtml, /async function fetchJsonRetry/, 'sites.html must check r.ok & retry 503');
});
