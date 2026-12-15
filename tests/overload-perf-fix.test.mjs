/**
 * Regression & architectural verification tests for the PVUV 503-overload &
 * slow-loading root fix (Migration 0033, auth-isolated SWR response cache,
 * consumer batch coalescing, v33 rollups & settled-today hourly hybrid,
 * cron batch self-heal cooldown, covering-index query plans, and console
 * frontend lazy-loading / blank-page resilience).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const SCHEMA_SQL = fs.readFileSync(path.resolve('shared/schema.sql'), 'utf8');
const MIG_0033_SQL = fs.readFileSync(path.resolve('migrations/0033_perf_overload_root_fix.sql'), 'utf8');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-overload-test-'));
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entryPath = path.join(tmpDir, 'entry.ts');

fs.writeFileSync(
  entryPath,
  `
export * from ${JSON.stringify(path.resolve('shared/events.ts'))};
export * from ${JSON.stringify(path.resolve('shared/agent-keys.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/queries.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/street-queries.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/deep-queries.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/site-roadmaps.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/sql-sandbox.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/auth.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/response-cache.ts'))};
export { default as apiWorker } from ${JSON.stringify(path.resolve('workers/api/src/index.ts'))};
export { default as consoleWorker } from ${JSON.stringify(path.resolve('workers/console/src/index.ts'))};
export { default as consumerWorker, coalesceConsumerBatch } from ${JSON.stringify(path.resolve('workers/consumer/src/index.ts'))};
export {
  runHourlyRollup, backfillRollups, backfillV33RollupsOnce, selectRollupDaysForSite,
} from ${JSON.stringify(path.resolve('workers/cron/src/rollup.ts'))};
export {
  runDailyBatch, isDailyBatchStale, shouldRunStaleDailyBatch, HEAL_COOLDOWN_MS,
} from ${JSON.stringify(path.resolve('workers/cron/src/batch.ts'))};
`,
);

await build({
  entryPoints: [entryPath],
  outfile: bundlePath,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  mainFields: ['module', 'main'],
});

const mod = await import(bundlePath);

function createD1(extraMonths = ['202612'], opts = {}) {
  const sqlite = new DatabaseSync(':memory:');
  if (!opts.skipSchema) {
    sqlite.exec(SCHEMA_SQL);
    for (const m of extraMonths) {
      if (m === '202607') continue;
      for (const ddl of mod.eventsTableDDL(m)) sqlite.exec(ddl);
    }
  }
  const executedSql = [];
  function wrap(sql, params = []) {
    return {
      bind(...args) { return wrap(sql, args); },
      async first(col) {
        executedSql.push(sql);
        const row = sqlite.prepare(sql).get(...params);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async all() {
        executedSql.push(sql);
        return { results: sqlite.prepare(sql).all(...params), success: true };
      },
      async run() {
        executedSql.push(sql);
        const r = sqlite.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(r.changes ?? 0) } };
      },
      _exec() {
        executedSql.push(sql);
        const stmt = sqlite.prepare(sql);
        if (/^\s*SELECT\b/i.test(sql)) return { results: stmt.all(...params), success: true };
        const r = stmt.run(...params);
        return { success: true, meta: { changes: Number(r.changes ?? 0) } };
      },
    };
  }
  return {
    sqlite,
    executedSql,
    prepare(sql) { return wrap(sql, []); },
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = stmts.map((s) => s._exec());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

function makeKv() {
  const store = new Map();
  return {
    store,
    async get(k, type) {
      const v = store.get(k);
      if (v === undefined) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); },
  };
}

// ============================================================================
// 1. Migration 0033 safety + Real 70-col EXPLAIN QUERY PLAN (before & after ANALYZE)
// ============================================================================
test('1. Migration 0033 is strictly additive, preserves rows, and critical queries hit indexes (both without & with ANALYZE)', () => {
  const stripped = MIG_0033_SQL.replace(/--[^\n]*/g, '');
  assert.doesNotMatch(stripped, /\bDROP\s+(?:TABLE|COLUMN|INDEX)\b/i, '0033 must never DROP tables/columns/indexes');
  assert.doesNotMatch(stripped, /\bDELETE\s+FROM\b/i, '0033 must never DELETE historical rows');
  assert.doesNotMatch(stripped, /\bUPDATE\s+/i, '0033 must never mutate existing rows');
  assert.doesNotMatch(stripped, /\bevents_\d{6}\b/i, '0033 must never hardcode retention-aged events_YYYYMM tables');

  // Build a pre-0033 database, seed rows, then apply migration 0033
  const pre = new DatabaseSync(':memory:');
  pre.exec(`
    CREATE TABLE sites (site_id TEXT PRIMARY KEY, owner_id TEXT, name TEXT, timezone TEXT, status TEXT, created_at INTEGER);
    CREATE TABLE visitor_profiles (
      site_id TEXT NOT NULL, visitor_id TEXT NOT NULL,
      events_count INTEGER DEFAULT 0, sessions_count INTEGER DEFAULT 0,
      interval_mean REAL, interval_m2 REAL, interval_cv REAL,
      interval_n INTEGER NOT NULL DEFAULT 0, active_hours INTEGER,
      fp_hash TEXT, ip24_hash TEXT, asn INTEGER,
      bot_score INTEGER DEFAULT 0, verdict TEXT DEFAULT 'clean',
      first_seen INTEGER, last_seen INTEGER,
      PRIMARY KEY (site_id, visitor_id)
    );
    CREATE TABLE rollup_site_daily (
      site_id TEXT, day TEXT, pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0, sessions INTEGER DEFAULT 0,
      rollup_version INTEGER DEFAULT 0, PRIMARY KEY (site_id, day)
    );
    CREATE TABLE rollup_site_hourly (
      site_id TEXT NOT NULL, day TEXT NOT NULL, hour INTEGER NOT NULL,
      visitors INTEGER NOT NULL DEFAULT 0, pageviews INTEGER NOT NULL DEFAULT 0,
      conversions INTEGER NOT NULL DEFAULT 0, bots INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (site_id, day, hour)
    );
  `);
  pre.prepare("INSERT INTO sites VALUES ('Hy9hdxr5', 'admin', 'Krillion', 'Asia/Shanghai', 'active', 1700000000000)").run();
  pre.prepare("INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, rollup_version) VALUES ('Hy9hdxr5', '2026-12-10', 15000, 9000, 11000, 2)").run();
  pre.prepare("INSERT INTO rollup_site_hourly VALUES ('Hy9hdxr5', '2026-12-10', 12, 800, 1200, 4500, 40)").run();
  const insVp = pre.prepare("INSERT INTO visitor_profiles (site_id, visitor_id, interval_n, interval_mean, interval_m2, last_seen) VALUES ('Hy9hdxr5', ?, ?, ?, ?, ?)");
  for (let i = 0; i < 200; i++) {
    insVp.run(`v_${i}`, i < 25 ? 5 : 0, i < 25 ? 2000 : null, i < 25 ? 100 : null, 1797300000000 + i * 1000);
  }

  pre.exec(MIG_0033_SQL);

  // Existing rows 100% preserved & defaults populated
  const rsd = pre.prepare("SELECT pv, uv, rollup_version, hourly_settled_until_ts, sess_total FROM rollup_site_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-10'").get();
  assert.equal(rsd.pv, 15000);
  assert.equal(rsd.hourly_settled_until_ts, 0);
  assert.equal(rsd.sess_total, 0);
  const rsh = pre.prepare("SELECT conversions, revenue_usd FROM rollup_site_hourly WHERE site_id='Hy9hdxr5' AND day='2026-12-10' AND hour=12").get();
  assert.equal(rsh.conversions, 4500);
  assert.equal(rsh.revenue_usd, 0);
  const tables = new Set(pre.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
  assert.ok(tables.has('rollup_goal_daily'), 'rollup_goal_daily created');
  assert.ok(tables.has('rollup_dim_daily'), 'rollup_dim_daily created');

  // Create real 70-column events_202612 table & seed skewed data
  for (const ddl of mod.eventsTableDDL('202612')) pre.exec(ddl);
  const colCount = pre.prepare('PRAGMA table_info(events_202612)').all().length;
  assert.ok(colCount >= 68, `real events_202612 must have >=68 columns (got ${colCount}) to catch SQLite 64-bit colUsed overflow`);

  const insEv = pre.prepare(`
    INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_flags, bot_category, err_count, rage_count, dead_count, quick_back_count, http_status, lcp_ms, browser, os, lang, ts, created_at)
    VALUES (?, 'Hy9hdxr5', ?, ?, ?, 'https://x.test/', 'x.test', '/', ?, ?, ?, ?, 0, 0, 0, ?, ?, 'Chrome', 'Windows', 'en', ?, ?)
  `);
  for (let i = 0; i < 400; i++) {
    const ts = 1797300000000 + i * 1000;
    const ev = i % 10 === 0 ? 'pageview' : (i % 5 === 0 ? 'page_leave' : 'ai_judge_use');
    const err = ev === 'page_leave' && i % 20 === 0 ? 1 : 0;
    const botCat = ev === 'pageview' && i % 40 === 0 ? 'search' : null;
    insEv.run(`e_${i}`, ev, `v_${i % 60}`, `s_${i % 60}`, 'clean', i % 50 === 0 ? 8 : 0, botCat, err, i === 10 ? 404 : 200, ev === 'page_leave' ? 1200 : null, ts, ts);
  }

  const verifyPlans = (phase) => {
    // A. site-roadmaps covering-index error query
    const roadmapPlan = pre.prepare(`
      EXPLAIN QUERY PLAN
      SELECT site_id,
             COALESCE(SUM(CASE WHEN ts >= ? AND ts <= ? THEN COALESCE(err_count, 0) ELSE 0 END), 0) AS errors_7d
      FROM events_202612
      WHERE site_id IN ('Hy9hdxr5')
        AND event IN ('page_leave', 'page_pulse')
        AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0)
        AND err_count > 0
        AND verdict NOT IN ('bot', 'crawler')
        AND ts >= ? AND ts <= ?
      GROUP BY site_id
    `).all(1797200000000, 1797400000000, 1797100000000, 1797400000000).map((r) => r.detail).join(' | ');
    assert.ok(
      roadmapPlan.includes('COVERING INDEX idx_ev202612_friction'),
      `[${phase}] roadmap error query must hit COVERING INDEX idx_ev202612_friction, got: ${roadmapPlan}`,
    );

    // B. batch.ts sessionDriftReverdict query (must NEVER full-scan!)
    const driftPlan = pre.prepare(`
      EXPLAIN QUERY PLAN
      SELECT site_id, session_id FROM events_202612
      WHERE site_id IN (SELECT site_id FROM sites)
        AND event = 'pageview'
        AND ts > ? AND ts <= ? AND verdict != 'crawler'
      GROUP BY site_id, session_id
      HAVING COUNT(DISTINCT CASE WHEN browser IS NOT NULL AND browser != 'unknown' THEN browser END) > 1
          OR COUNT(DISTINCT CASE WHEN os IS NOT NULL AND os != 'unknown' THEN os END) > 1
          OR COUNT(DISTINCT lang) > 1
    `).all(1797200000000, 1797400000000).map((r) => r.detail).join(' | ');
    assert.match(
      driftPlan,
      /SEARCH events_202612 USING (?:COVERING )?INDEX idx_ev202612_(?:site_ev_ts|pv_agg)/,
      `[${phase}] sessionDriftReverdict must use indexed SEARCH, never SCAN, got: ${driftPlan}`,
    );
    assert.doesNotMatch(driftPlan, /\bSCAN events_202612\b/, `[${phase}] sessionDriftReverdict must never SCAN events_202612`);

    // C. batch.ts updateProfiles CV query (must hit partial index idx_vp_interval_last_seen!)
    const vpPlan = pre.prepare(`
      EXPLAIN QUERY PLAN
      UPDATE visitor_profiles SET interval_cv = 0.5
      WHERE interval_n > 0 AND last_seen > ?
    `).all(1797300000000).map((r) => r.detail).join(' | ');
    assert.ok(
      vpPlan.includes('SEARCH visitor_profiles USING INDEX idx_vp_interval_last_seen'),
      `[${phase}] updateProfiles CV must hit partial index idx_vp_interval_last_seen, got: ${vpPlan}`,
    );

    // C2. batch.ts Step 6 mechanical timing verdict promotion (P1-2 regression guard:
    //     EXACT SQL from workers/cron/src/batch.ts — MUST include literal interval_n > 0 AND last_seen > ?
    //     so SQLite hits idx_vp_interval_last_seen and never full-scans visitor_profiles!)
    const vpStep6Plan = pre.prepare(`
      EXPLAIN QUERY PLAN
      UPDATE visitor_profiles SET verdict = 'suspect', bot_score = MAX(bot_score, 31)
      WHERE interval_n > 0 AND last_seen > ?
        AND interval_n >= ? AND interval_mean > 0 AND interval_cv IS NOT NULL
        AND interval_cv <= ? AND verdict = 'clean'
    `).all(1797300000000, 6, 0.12).map((r) => r.detail).join(' | ');
    assert.ok(
      vpStep6Plan.includes('SEARCH visitor_profiles USING INDEX idx_vp_interval_last_seen'),
      `[${phase}] batch Step 6 mechanical timing promotion must hit idx_vp_interval_last_seen, got: ${vpStep6Plan}`,
    );
    assert.doesNotMatch(
      vpStep6Plan,
      /\bSCAN visitor_profiles\b/,
      `[${phase}] batch Step 6 must NEVER full-scan visitor_profiles, got: ${vpStep6Plan}`,
    );

    // D. bot_category query must hit index SEARCH (never full table SCAN)
    const botCatPlan = pre.prepare(`
      EXPLAIN QUERY PLAN
      SELECT bot_category, COUNT(*) FROM events_202612
      WHERE site_id = ? AND event = 'pageview' AND bot_category > '' AND ts >= ? AND ts < ?
      GROUP BY bot_category
    `).all('Hy9hdxr5', 1797200000000, 1797400000000).map((r) => r.detail).join(' | ');
    assert.ok(
      botCatPlan.includes('SEARCH events_202612 USING INDEX'),
      `[${phase}] bot_category breakdown must use indexed SEARCH, got: ${botCatPlan}`,
    );
  };

  verifyPlans('no-ANALYZE');
  pre.exec('ANALYZE');
  verifyPlans('after-ANALYZE');
});

// ============================================================================
// 2. Auth-Isolated SWR Cache, Single-Flight, Write Invalidation & Stale-on-503
// ============================================================================
test('2. Response cache enforces strict auth/site/owner isolation, deduplicates in-flight, invalidates on write, and serves STALE on D1 503', async () => {
  mod.resetResponseCacheForTests();
  const db = createD1(['202612']);
  const now = Date.parse('2026-12-15T12:00:00Z');
  db.sqlite.prepare("INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES ('siteA', 'admin', 'Site A', '[\"a.example\"]', 'UTC', 'active', ?)").run(now - 86_400_000 * 10);
  db.sqlite.prepare("INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES ('siteB', 'admin', 'Site B', '[\"b.example\"]', 'UTC', 'active', ?)").run(now - 86_400_000 * 10);
  db.sqlite.prepare("INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES ('siteOther', 'other_user', 'Other', '[\"o.example\"]', 'UTC', 'active', ?)").run(now - 86_400_000 * 10);

  const insertKey = async (ownerId, name, scopes, siteIds) => {
    const minted = await mod.mintAgentKey({ ownerId, name, scopes, siteIds, now });
    db.sqlite.prepare(`
      INSERT INTO agent_api_keys (id, owner_id, name, key_prefix, key_hash, scopes_json, site_ids_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(minted.row.id, minted.row.owner_id, minted.row.name, minted.row.key_prefix, minted.row.key_hash, minted.row.scopes_json, minted.row.site_ids_json, minted.row.created_at);
    return minted;
  };
  const keyA = await insertKey('admin', 'Key A', ['read', 'annotate'], ['siteA']);
  const keyB = await insertKey('admin', 'Key B', ['read'], ['siteB']);
  const keyAll = await insertKey('admin', 'Key All', ['read'], null);
  const env = { DB: db, HMAC_KEY: 'test-hmac', API_TOKEN: 'master-tok' };

  // Warm /v1/sites/siteA/overview via keyA
  db.executedSql.length = 0;
  const r1 = await mod.apiWorker.fetch(
    new Request('https://api.example.com/v1/sites/siteA/overview?period=7d', {
      headers: { authorization: `Bearer ${keyA.plaintext}` },
    }),
    env,
  );
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-pvuv-cache'), 'MISS');
  assert.equal(r1.headers.get('cache-control'), 'private, no-store');

  // Second hit with keyA must be HIT with ZERO raw events queries!
  db.executedSql.length = 0;
  const r2 = await mod.apiWorker.fetch(
    new Request('https://api.example.com/v1/sites/siteA/overview?period=7d', {
      headers: { authorization: `Bearer ${keyA.plaintext}` },
    }),
    env,
  );
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('x-pvuv-cache'), 'HIT');
  assert.equal(db.executedSql.filter((s) => s.includes('events_202612')).length, 0, 'cache HIT must not touch events_202612');

  // Security 2a: Unauthenticated request MUST get 401 even when cache is warm!
  const unauth = await mod.apiWorker.fetch(
    new Request('https://api.example.com/v1/sites/siteA/overview?period=7d'),
    env,
  );
  assert.equal(unauth.status, 401, 'unauthenticated request must NEVER receive cached data');

  // Security 2b: keyB (restricted to siteB) MUST get 403 on siteA even when cache is warm!
  const forbidden = await mod.apiWorker.fetch(
    new Request('https://api.example.com/v1/sites/siteA/overview?period=7d', {
      headers: { authorization: `Bearer ${keyB.plaintext}` },
    }),
    env,
  );
  assert.equal(forbidden.status, 403, 'wrong-site scoped key must NEVER receive cached data');

  // Security 2c: Multi-site street-summary isolates scoped keyA vs keyAll
  const stA = await mod.apiWorker.fetch(
    new Request('https://api.example.com/v1/sites/street-summary?period=7d', {
      headers: { authorization: `Bearer ${keyA.plaintext}` },
    }),
    env,
  );
  const stAll = await mod.apiWorker.fetch(
    new Request('https://api.example.com/v1/sites/street-summary?period=7d', {
      headers: { authorization: `Bearer ${keyAll.plaintext}` },
    }),
    env,
  );
  assert.equal(stA.status, 200);
  assert.equal(stAll.status, 200);
  const bodyA = await stA.json();
  const bodyAll = await stAll.json();
  assert.deepEqual(bodyA.sites.map((s) => s.site_id), ['siteA'], 'site-scoped keyA sees only siteA');
  assert.deepEqual(bodyAll.sites.map((s) => s.site_id).sort(), ['siteA', 'siteB'], 'owner keyAll sees siteA + siteB (never siteOther)');

  // Write invalidation: POST /annotations invalidates siteA read cache immediately
  const postAnn = await mod.apiWorker.fetch(
    new Request('https://api.example.com/v1/sites/siteA/annotations', {
      method: 'POST',
      headers: { authorization: `Bearer ${keyA.plaintext}`, 'content-type': 'application/json' },
      body: JSON.stringify({ event_date: '2026-12-15', title: 'v2 release', category: 'release' }),
    }),
    env,
  );
  assert.equal(postAnn.status, 201);
  const afterWrite = await mod.apiWorker.fetch(
    new Request('https://api.example.com/v1/sites/siteA/overview?period=7d', {
      headers: { authorization: `Bearer ${keyA.plaintext}` },
    }),
    env,
  );
  assert.equal(afterWrite.status, 200);
  assert.equal(afterWrite.headers.get('x-pvuv-cache'), 'MISS', 'write mutation must invalidate site read cache');

  // Single-flight deduplication + Stale-on-503 fallback
  const fakeDb = {};
  let computeCount = 0;
  const results = await Promise.all(
    Array.from({ length: 5 }, () => mod.cachedJsonResponse({
      db: fakeDb,
      scopeKey: 'site:sf1',
      siteId: 'sf1',
      endpoint: 'test:sf',
      queryKey: 'period=7d',
      freshMs: 1000,
      staleMs: 60_000,
      useEdgeCache: false,
      now: 10_000,
      compute: async () => {
        computeCount++;
        await new Promise((r) => setTimeout(r, 30));
        return { pv: 42 };
      },
    })),
  );
  assert.equal(computeCount, 1, '5 concurrent identical requests must single-flight into 1 D1 compute');
  const states = results.map((r) => r.headers.get('x-pvuv-cache')).sort();
  assert.equal(states.filter((s) => s === 'MISS').length, 1);
  assert.equal(states.filter((s) => s === 'DEDUP').length, 4);

  // After freshMs expires (now = 12_000 < staleUntil 70_000), transient D1 overload returns STALE 200!
  let overloadAttempts = 0;
  const staleResp = await mod.cachedJsonResponse({
    db: fakeDb,
    scopeKey: 'site:sf1',
    siteId: 'sf1',
    endpoint: 'test:sf',
    queryKey: 'period=7d',
    freshMs: 1000,
    staleMs: 60_000,
    useEdgeCache: false,
    maxRetries: 1,
    now: 12_000,
    compute: async () => {
      overloadAttempts++;
      throw new Error('D1_ERROR: D1 DB is overloaded.');
    },
  });
  assert.equal(staleResp.status, 200, 'transient D1 503 with stale copy must return 200 STALE');
  assert.equal(staleResp.headers.get('x-pvuv-cache'), 'STALE');
  assert.equal(overloadAttempts, 2, 'must retry once before falling back to stale');
  assert.deepEqual(await staleResp.json(), { pv: 42 });
});

// ============================================================================
// 3. Consumer Batch Coalescing Equivalence & Statement Reduction
// ============================================================================
test('3. Consumer batch coalescing cuts D1 write statements and produces 100% identical sessions, profiles, identities & revenue state', async () => {
  const baseTs = Date.parse('2026-12-15T10:00:00Z');
  const mkRow = (overrides) => ({
    eid: `eid_${Math.random().toString(36).slice(2)}`,
    site_id: 'Hy9hdxr5',
    event: 'pageview',
    visitor_id: 'v1',
    session_id: 's1',
    user_id: null,
    url: 'https://unlimited-krillion.com/',
    hostname: 'unlimited-krillion.com',
    path: '/',
    referrer: 'https://google.com/',
    ref_domain: 'google.com',
    utm_source: null, utm_medium: null, utm_campaign: null, utm_term: null, utm_content: null,
    click_id: null, click_id_type: null, extra_params: null,
    country: 'US', region: 'CA', city: 'SF',
    browser: 'Chrome', os: 'Windows', device_type: 'desktop',
    screen_w: 1440, screen_h: 900, lang: 'en',
    ip_hash: 'iph1', ip24_hash: 'ip24_1', asn: 12345, asn_type: 'isp',
    fp_hash: null,
    duration_ms: 0, scroll_depth: null, had_interaction: 0, had_pointer: null,
    revenue: null, revenue_usd: null, currency: null, props: null,
    ft_source: null, ft_medium: null, ft_campaign: null, ft_referrer: null,
    bot_score: 0, verdict: 'clean', bot_flags: 0, score_stage: 'realtime',
    bot_category: null,
    lcp_ms: null, cls: null, inp_ms: null, fcp_ms: null, ttfb_ms: null,
    err_count: 0, rage_count: 0, dead_count: 0, quick_back_count: 0,
    tls_fp: null, tcp_rtt: null, http_protocol: 'h3',
    http_status: 200, release: null, experiment: null, variant: null,
    source_channel: 'sdk',
    ts: baseTs, created_at: baseTs,
    ...overrides,
  });

  const rows = [
    mkRow({ eid: 'e_dup', event: 'pageview', session_id: 's1', visitor_id: 'v1', path: '/', ts: baseTs }),
    mkRow({ eid: 'e_dup', event: 'pageview', session_id: 's1', visitor_id: 'v1', path: '/', ts: baseTs }), // exact duplicate eid!
    mkRow({ eid: 'e_2', event: 'page_pulse', session_id: 's1', visitor_id: 'v1', duration_ms: 8000, had_interaction: 1, had_pointer: 0, ts: baseTs + 8000 }),
    mkRow({ eid: 'e_3', event: 'ai_judge_use', session_id: 's1', visitor_id: 'v1', user_id: 'u42', ts: baseTs + 12000 }),
    mkRow({ eid: 'e_4', event: 'pageview', session_id: 's1', visitor_id: 'v1', path: '/play', ts: baseTs + 15000 }),
    mkRow({ eid: 'e_5', event: 'page_leave', session_id: 's1', visitor_id: 'v1', path: '/play', duration_ms: 12000, had_interaction: 1, had_pointer: 1, revenue: 4.99, revenue_usd: 4.99, currency: 'USD', ts: baseTs + 27000 }),
    // Same visitor v1 in a 2nd session s2 with legacy NULL had_pointer
    mkRow({ eid: 'e_6', event: 'pageview', session_id: 's2', visitor_id: 'v1', path: '/about', had_pointer: null, ts: baseTs + 40000 }),
    mkRow({ eid: 'e_7', event: 'page_pulse', session_id: 's2', visitor_id: 'v1', path: '/about', duration_ms: 3000, had_pointer: null, ts: baseTs + 43000 }),
    // Separate crawler session s3 verifying strict > preserves 'crawler' verdict on equal bot_score=0
    mkRow({ eid: 'e_8', event: 'pageview', session_id: 's3', visitor_id: 'v_bot', path: '/', verdict: 'crawler', bot_score: 0, bot_flags: 0x0008, ts: baseTs + 50000 }),
    mkRow({ eid: 'e_9', event: 'page_leave', session_id: 's3', visitor_id: 'v_bot', path: '/', verdict: 'clean', bot_score: 0, bot_flags: 0x0010, ts: baseTs + 51000 }),
  ];

  const coalesced = mod.coalesceConsumerBatch(rows, () => 15_000);
  assert.equal(coalesced.events.length, 9, 'duplicate eid deduplicated in memory');
  assert.equal(coalesced.sessions.length, 3, '10 rows coalesced into 3 session upserts');
  assert.equal(coalesced.profiles.length, 2, '10 rows coalesced into 2 visitor_profile upserts');
  assert.equal(coalesced.identities.length, 1);

  const db = createD1(['202612']);
  db.sqlite.prepare("INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, engaged_seconds, status, created_at) VALUES ('Hy9hdxr5', 'admin', 'Krillion', '[\"unlimited-krillion.com\"]', 'Asia/Shanghai', 15, 'active', ?)").run(baseTs - 86_400_000);

  let acked = false;
  await mod.consumerWorker.queue(
    { messages: rows.map((body) => ({ body })), ackAll() { acked = true; }, retryAll() { throw new Error('unexpected retryAll'); } },
    { DB: db },
  );
  assert.equal(acked, true);

  const s1 = db.sqlite.prepare("SELECT * FROM sessions WHERE site_id='Hy9hdxr5' AND session_id='s1'").get();
  assert.equal(s1.entry_page, '/');
  assert.equal(s1.exit_page, '/play');
  assert.equal(s1.pageviews, 2);
  assert.equal(s1.events_count, 4, 'page_pulse excluded from events_count, duplicate eid excluded');
  assert.equal(s1.duration_ms, 20000);
  assert.equal(s1.had_pointer, 1);
  assert.equal(s1.is_bounce, 0);
  assert.equal(s1.user_id, 'u42');
  assert.equal(s1.last_pageview_at, baseTs + 15000);

  const s2 = db.sqlite.prepare("SELECT * FROM sessions WHERE site_id='Hy9hdxr5' AND session_id='s2'").get();
  assert.equal(s2.had_pointer, null, 'tri-state NULL had_pointer preserved when all events are NULL');
  assert.equal(s2.is_bounce, 1);

  const s3 = db.sqlite.prepare("SELECT * FROM sessions WHERE site_id='Hy9hdxr5' AND session_id='s3'").get();
  assert.equal(s3.verdict, 'crawler', 'strict > preserves crawler verdict on equal bot_score=0 tie');
  assert.equal(s3.bot_flags, 0x0018, 'bot_flags bitwise-ORed');

  const vp1 = db.sqlite.prepare("SELECT * FROM visitor_profiles WHERE site_id='Hy9hdxr5' AND visitor_id='v1'").get();
  assert.equal(vp1.events_count, 5, '4 non-pulse events in s1 + 1 in s2');
  assert.equal(vp1.first_seen, baseTs);
  assert.equal(vp1.last_seen, baseTs + 43000);

  const rev = db.sqlite.prepare("SELECT * FROM revenue_events WHERE site_id='Hy9hdxr5'").all();
  assert.equal(rev.length, 1);
  assert.equal(rev[0].source, 'google.com', 'revenue_events inherits session attribution');
});

// ============================================================================
// 4. v33 Rollup Parity, Settled-Today Hybrid, Zero Double-Count & Backfill
// ============================================================================
test('4. v33 rollups (goal/dim/sess/settled-today-hourly) match live raw calculations 100% with zero past raw scans', async () => {
  const db = createD1(['202612']);
  // 2026-12-08 07:05 UTC = 2026-12-08 15:05 Asia/Shanghai (hours 0..14 settled, hour 15 in-progress!)
  const now = Date.parse('2026-12-08T07:05:00Z');
  db.sqlite.prepare("INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES ('Hy9hdxr5', 'admin', 'Krillion', '[\"unlimited-krillion.com\"]', 'Asia/Shanghai', 'active', ?)").run(Date.parse('2026-12-01T00:00:00Z'));

  const insSess = db.sqlite.prepare(`
    INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, exit_page, entry_host, pageviews, events_count, duration_ms, had_interaction, had_pointer, is_bounce, source, channel, verdict, started_at, last_active_at, last_pageview_at)
    VALUES (?, 'Hy9hdxr5', ?, '/', '/', 'unlimited-krillion.com', ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202612 (
      eid, site_id, event, visitor_id, session_id, url, hostname, path, ref_domain,
      country, browser, os, device_type, screen_w, duration_ms, verdict, bot_category,
      revenue_usd, err_count, ts, created_at
    ) VALUES (?, 'Hy9hdxr5', ?, ?, ?, 'https://unlimited-krillion.com/', 'unlimited-krillion.com', '/', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let seq = 0;
  const seedVisit = (ts, vid, sid, opts = {}) => {
    const verdict = opts.verdict || 'clean';
    const src = opts.source || 'google.com';
    const dur = opts.dur ?? 30_000;
    const pv = opts.pv ?? 1;
    const bounce = opts.bounce ?? 0;
    insSess.run(sid, vid, pv, pv + 3, dur, bounce, src, 'organic_search', verdict, ts, ts + dur, ts);
    for (let p = 0; p < pv; p++) {
      insEv.run(`e_${++seq}`, 'pageview', vid, sid, src, opts.country || 'US', opts.browser || 'Chrome', opts.os || 'Windows', opts.device || 'desktop', opts.sw ?? 1440, 0, verdict, opts.botCat || null, null, 0, ts + p * 1000, ts + p * 1000);
    }
    if (opts.goals) {
      for (let g = 0; g < opts.goals; g++) {
        insEv.run(`e_${++seq}`, opts.goalName || 'ai_judge_use', vid, sid, src, opts.country || 'US', opts.browser || 'Chrome', opts.os || 'Windows', opts.device || 'desktop', opts.sw ?? 1440, 0, verdict, null, g === 0 ? (opts.rev || null) : null, 0, ts + 2000 + g * 500, ts + 2000 + g * 500);
      }
    }
    if (opts.err) {
      insEv.run(`e_${++seq}`, 'page_leave', vid, sid, src, opts.country || 'US', opts.browser || 'Chrome', opts.os || 'Windows', opts.device || 'desktop', opts.sw ?? 1440, dur, verdict, null, null, opts.err, ts + dur, ts + dur);
    }
  };

  // Yesterday (2026-12-07 CST = Dec 6 16:00 UTC .. Dec 7 16:00 UTC)
  const ydayMid = Date.parse('2026-12-07T04:00:00Z'); // 12:00 CST Dec 7
  seedVisit(ydayMid, 'vy1', 'sy1', { country: 'US', device: 'desktop', browser: 'Chrome', os: 'Windows', sw: 1440, goals: 3, goalName: 'ai_judge_use', rev: 4.99, dur: 40_000, bounce: 0, pv: 2, err: 2 });
  seedVisit(ydayMid + 60_000, 'vy2', 'sy2', { country: 'GB', device: 'mobile', browser: 'Safari', os: 'iOS', sw: 390, goals: 2, goalName: 'game_start', source: 'reddit.com', dur: 10_000, bounce: 1, pv: 1 });
  seedVisit(ydayMid + 120_000, 'vy_bot', 'sy_bot', { verdict: 'crawler', botCat: 'search', country: 'US', goals: 5, dur: 0, bounce: 1, pv: 1 });

  // Today (2026-12-08 CST):
  //  - Settled hours (10:00 CST = 02:00 UTC, hour 10 < 15): 4 goals + $2.50 rev
  //  - Unsettled current hour (15:02 CST = 07:02 UTC, hour 15): 2 goals + $1.25 rev
  const todayH10 = Date.parse('2026-12-08T02:10:00Z'); // 10:10 CST
  const todayH15 = Date.parse('2026-12-08T07:02:00Z'); // 15:02 CST (within current hour 15!)
  seedVisit(todayH10, 'vt1', 'st1', { country: 'JP', device: 'desktop', goals: 4, goalName: 'ai_judge_use', rev: 2.5, dur: 25_000, bounce: 0, pv: 2 });
  seedVisit(todayH15, 'vt2', 'st2', { country: 'DE', device: 'tablet', sw: 800, goals: 2, goalName: 'game_start', rev: 1.25, dur: 12_000, bounce: 1, pv: 1, err: 1 });

  const p7d = mod.parsePeriod('7d', 'Asia/Shanghai', now);
  const pToday = mod.parsePeriod('today', 'Asia/Shanghai', now);
  const pYday = mod.parsePeriod('yesterday', 'Asia/Shanghai', now);

  // Capture 100% live raw ground-truth BEFORE any rollups exist
  const rawOv7d = await mod.overview(db, 'Hy9hdxr5', p7d);
  const rawOvToday = await mod.overview(db, 'Hy9hdxr5', pToday);
  const rawStreet7d = await mod.sitesStreetSummary(db, [{ site_id: 'Hy9hdxr5', name: 'Krillion', allowed_domains: '["unlimited-krillion.com"]', timezone: 'Asia/Shanghai' }], '7d', now);
  const rawStreetToday = await mod.sitesStreetSummary(db, [{ site_id: 'Hy9hdxr5', name: 'Krillion', allowed_domains: '["unlimited-krillion.com"]', timezone: 'Asia/Shanghai' }], 'today', now);
  const rawGoalsYday = await mod.breakdown(db, 'Hy9hdxr5', 'goal', pYday);
  const rawCountryYday = await mod.breakdown(db, 'Hy9hdxr5', 'country', pYday);
  const rawSizeYday = await mod.breakdown(db, 'Hy9hdxr5', 'size', pYday);
  const rawBotCatYday = await mod.breakdown(db, 'Hy9hdxr5', 'bot_category', pYday);

  // Now run hourly rollup at now = 15:05 CST Dec 8
  await mod.runHourlyRollup({ DB: db, BLOCKLIST: makeKv() }, now);

  // Verify v3 rollup metadata & settled-hour watermark on today (2026-12-08 CST)
  const rToday = db.sqlite.prepare("SELECT rollup_version, hourly_settled_until_ts FROM rollup_site_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-08'").get();
  assert.equal(rToday.rollup_version, 3);
  const dec8MidnightUtc = Date.parse('2026-12-07T16:00:00Z');
  assert.equal(rToday.hourly_settled_until_ts, dec8MidnightUtc + 15 * 3_600_000, 'settled through hour 14 (15:00 CST)');

  // Now simulate ONE MORE live event arriving at 15:06 CST (AFTER rollup ran!)
  const todayH15Late = Date.parse('2026-12-08T07:06:00Z');
  seedVisit(todayH15Late, 'vt3', 'st3', { country: 'CA', goals: 3, goalName: 'ai_judge_use', rev: 0.75, dur: 18_000, bounce: 0, pv: 1 });

  // Verify parity on overview(today) + overview(7d) INCLUDING the post-rollup live event (+3 goals, +$0.75)
  const hybOvToday = await mod.overview(db, 'Hy9hdxr5', pToday);
  assert.equal(hybOvToday.conversions, rawOvToday.conversions + 3, 'settled hourly + live tail conversions exact (zero overlap/gap)');
  assert.equal(hybOvToday.revenue, Math.round((rawOvToday.revenue + 0.75) * 100) / 100, 'settled hourly + live tail revenue exact');

  const hybOv7d = await mod.overview(db, 'Hy9hdxr5', p7d);
  assert.equal(hybOv7d.conversions, rawOv7d.conversions + 3);
  assert.equal(hybOv7d.revenue, Math.round((rawOv7d.revenue + 0.75) * 100) / 100);
  // Session sums from v3 rollup_site_daily must match live sessions bit-for-bit on yesterday!
  const hybOvYday = await mod.overview(db, 'Hy9hdxr5', pYday);
  const liveSessYday = db.sqlite.prepare(`
    SELECT COUNT(*) AS n,
      ROUND(AVG(CASE WHEN is_bounce = 1 THEN 1.0 ELSE 0.0 END), 4) AS br,
      ROUND(AVG(CASE WHEN pageviews <= 1 THEN 1.0 ELSE 0.0 END), 4) AS brs
    FROM sessions WHERE site_id='Hy9hdxr5' AND started_at >= ? AND started_at < ?
  `).get(pYday.startTs, pYday.endTs);
  assert.equal(hybOvYday.bounce_rate, liveSessYday.br, 'v3 rollup bounce_rate matches live sessions exact');
  assert.equal(hybOvYday.bounce_rate_single, liveSessYday.brs, 'v3 rollup bounce_rate_single matches live sessions exact');

  // Verify sitesStreetSummary(today) & (7d) parity (settled hourly + live tail!)
  const hybStreetToday = await mod.sitesStreetSummary(db, [{ site_id: 'Hy9hdxr5', name: 'Krillion', allowed_domains: '["unlimited-krillion.com"]', timezone: 'Asia/Shanghai' }], 'today', now);
  assert.equal(hybStreetToday.sites[0].goals_count, rawStreetToday.sites[0].goals_count + 3);
  assert.equal(hybStreetToday.sites[0].revenue_total, Math.round((rawStreetToday.sites[0].revenue_total + 0.75) * 100) / 100);
  const hybStreet7d = await mod.sitesStreetSummary(db, [{ site_id: 'Hy9hdxr5', name: 'Krillion', allowed_domains: '["unlimited-krillion.com"]', timezone: 'Asia/Shanghai' }], '7d', now);
  assert.equal(hybStreet7d.sites[0].goals_count, rawStreet7d.sites[0].goals_count + 3);
  assert.equal(hybStreet7d.sites[0].revenue_total, Math.round((rawStreet7d.sites[0].revenue_total + 0.75) * 100) / 100);

  // Verify ZERO raw events_202612 or sessions scans on yesterday for goal/country/size/bot_category/source/street-summary!
  db.executedSql.length = 0;
  const [gY, cY, sY, bY, srcY, stY] = await Promise.all([
    mod.breakdown(db, 'Hy9hdxr5', 'goal', pYday),
    mod.breakdown(db, 'Hy9hdxr5', 'country', pYday),
    mod.breakdown(db, 'Hy9hdxr5', 'size', pYday),
    mod.breakdown(db, 'Hy9hdxr5', 'bot_category', pYday),
    mod.breakdown(db, 'Hy9hdxr5', 'source', pYday),
    mod.sitesStreetSummary(db, [{ site_id: 'Hy9hdxr5', name: 'Krillion', allowed_domains: '["unlimited-krillion.com"]', timezone: 'Asia/Shanghai' }], 'yesterday', now),
  ]);
  const rawEvScans = db.executedSql.filter((s) => s.includes('events_202612')).length;
  const rawSessScans = db.executedSql.filter((s) => /\bFROM\s+sessions\b/i.test(s)).length;
  assert.equal(rawEvScans, 0, 'all v3 rolled-up yesterday breakdowns & street-summary must perform ZERO raw events_202612 scans');
  assert.equal(rawSessScans, 0, 'all v3 rolled-up yesterday breakdowns & street-summary must perform ZERO raw sessions scans');
  const plain = (x) => JSON.parse(JSON.stringify(x));
  assert.deepEqual(plain(gY.rows), plain(rawGoalsYday.rows), 'rollup_goal_daily matches raw goal breakdown 100%');
  assert.deepEqual(plain(cY.rows), plain(rawCountryYday.rows), 'rollup_dim_daily(country) matches raw 100%');
  assert.deepEqual(plain(sY.rows), plain(rawSizeYday.rows), 'rollup_dim_daily(size) matches raw 100%');
  assert.deepEqual(plain(bY.rows), plain(rawBotCatYday.rows), 'rollup_dim_daily(bot_category) matches raw 100%');
  assert.equal(srcY.rows.find((r) => r.key === 'google.com')?.pv, 3);
  assert.equal(stY.sites[0].goals_count, 5);

  // Verify selectRollupDaysForSite skips already-settled v3 yesterday after 03:00 local,
  // keeps yesterday at 01:05 local, and preserves legacy behavior when settledV3Days omitted
  const existingSet = new Set(['2026-12-06', '2026-12-07']);
  const settledSet = new Set(['2026-12-07']);
  const at1505 = mod.selectRollupDaysForSite(now, 'Asia/Shanghai', { existingDays: existingSet, settledV3Days: settledSet });
  assert.deepEqual(at1505.map((s) => s.day), ['2026-12-08'], 'after 03:00 local, settled v3 yesterday is skipped');
  const at0105 = mod.selectRollupDaysForSite(Date.parse('2026-12-07T17:05:00Z'), 'Asia/Shanghai', { existingDays: existingSet, settledV3Days: settledSet });
  assert.deepEqual(at0105.map((s) => s.day), ['2026-12-08', '2026-12-07'], 'before 03:00 local, yesterday still settles');
  const legacy = mod.selectRollupDaysForSite(now, 'Asia/Shanghai');
  assert.deepEqual(legacy.map((s) => s.day), ['2026-12-08', '2026-12-07'], 'legacy call without settledV3Days unchanged');

  // Verify backfillV33RollupsOnce upgrades a v2 row to v3 cleanly
  db.sqlite.prepare("UPDATE rollup_site_daily SET rollup_version = 2, sess_total = 0 WHERE site_id='Hy9hdxr5' AND day='2026-12-07'").run();
  db.sqlite.prepare("DELETE FROM rollup_goal_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-07'").run();
  db.sqlite.prepare("DELETE FROM instance_settings WHERE key LIKE 'rollup_v33_%'").run();
  await mod.backfillV33RollupsOnce({ DB: db, BLOCKLIST: makeKv() });
  const upgraded = db.sqlite.prepare("SELECT rollup_version, sess_total FROM rollup_site_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-07'").get();
  assert.equal(upgraded.rollup_version, 3, 'backfillV33RollupsOnce promotes v2 -> v3');
  assert.equal(upgraded.sess_total, 3);
  const goalsAfterBf = db.sqlite.prepare("SELECT COUNT(*) AS n FROM rollup_goal_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-07'").get();
  assert.ok(goalsAfterBf.n >= 2);
});

// ============================================================================
// 5. Cron Self-Heal 6h Cooldown & Roadmap Rollup-Backed Error Telemetry
// ============================================================================
test('5. Cron self-heal enforces 6h cooldown (no hourly death spiral) and site-roadmaps uses rollup err_count + today-only scan', async () => {
  const db = createD1(['202612']);
  const now = Date.parse('2026-12-15T15:05:00Z');

  // Seed a stale cluster watermark (8 days old, matching production incident!)
  db.sqlite.prepare("INSERT INTO instance_settings (key, value, updated_at) VALUES ('batch_wm_clusters_ts', ?, ?)").run(String(now - 8 * 86_400_000), now - 8 * 86_400_000);

  assert.equal(await mod.isDailyBatchStale(db, now), true);
  assert.equal(await mod.shouldRunStaleDailyBatch(db, now), true, 'first overdue self-heal triggers');
  assert.equal(await mod.shouldRunStaleDailyBatch(db, now + 3_600_000), false, '1h later blocked by 6h cooldown');
  assert.equal(await mod.shouldRunStaleDailyBatch(db, now + 5 * 3_600_000), false, '5h later still blocked by 6h cooldown');
  assert.equal(await mod.shouldRunStaleDailyBatch(db, now + mod.HEAL_COOLDOWN_MS + 1000), true, 'after 6h cooldown, self-heal retries');

  // Roadmap telemetry: v2+ rolled-up past days read rollup_site_daily.err_count + today-only covering scan
  db.sqlite.prepare("INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES ('rmSite1', 'admin', 'RM Site', '[\"rm.example\"]', 'UTC', 'active', ?)").run(now - 20 * 86_400_000);
  db.sqlite.prepare("INSERT INTO rollup_site_daily (site_id, day, pv, uv, uv_clean, sessions, clean_count, err_count, rollup_version) VALUES ('rmSite1', '2026-12-14', 500, 300, 280, 320, 480, 11, 2)").run();
  db.sqlite.prepare("INSERT INTO rollup_site_daily (site_id, day, pv, uv, uv_clean, sessions, clean_count, err_count, rollup_version) VALUES ('rmSite1', '2026-12-06', 400, 250, 240, 260, 390, 7, 2)").run();
  // Seed 3 errors today (2026-12-15 UTC)
  db.sqlite.prepare("INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, err_count, ts, created_at) VALUES ('rm_e1', 'rmSite1', 'page_leave', 'v1', 's1', 'https://rm.example/', 'rm.example', '/', 'clean', 3, ?, ?)").run(now - 60_000, now - 60_000);

  db.executedSql.length = 0;
  const rm = await mod.getSiteRoadmap(db, 'rmSite1', {}, now);
  assert.equal(rm.cadence.effect_7d.errors_7d, 14, '11 from rollup (Dec 14) + 3 live today (Dec 15)');
  assert.equal(rm.cadence.effect_7d.errors_prev_7d, 7, '7 from rollup (Dec 6)');
  const evSql = db.executedSql.filter((s) => s.includes('events_202612'));
  assert.equal(evSql.length, 1);
  assert.match(evSql[0], /rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0/, 'uses exact idx_evYYYYMM_friction partial predicate');
});

// ============================================================================
// 6. Console Frontend Hygiene, Blank-Page Fix & Lazy-Loading Guards
// ============================================================================
test('6. Console frontend syntax valid, blank-page 503 bug fixed, IntersectionObserver lazy-loading & concurrency queue wired', () => {
  for (const rel of [
    'workers/console/public/site.html',
    'workers/console/public/sites.html',
  ]) {
    const html = fs.readFileSync(path.resolve(rel), 'utf8');
    const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    assert.ok(scripts.length >= 1, `${rel} must have inline script`);
    for (const s of scripts) {
      assert.doesNotThrow(() => new Function(s), `${rel} inline JS must parse cleanly`);
    }
  }
  for (const rel of [
    'workers/console/public/site-roadmap.js',
    'workers/console/public/site-memos.js',
    'workers/console/public/site-briefing.js',
    'workers/console/public/site-deep.js',
    'workers/console/public/site-pro.js',
    'workers/console/public/site-modules.js',
    'workers/console/public/i18n.js',
  ]) {
    const src = fs.readFileSync(path.resolve(rel), 'utf8');
    assert.doesNotThrow(() => new Function(src), `${rel} must parse cleanly`);
  }

  const siteHtml = fs.readFileSync(path.resolve('workers/console/public/site.html'), 'utf8');
  assert.match(siteHtml, /MAX_API_CONCURRENCY\s*=\s*[23]/, 'site.html must cap concurrent API requests');
  assert.match(siteHtml, /window\.__pvRunQueuedApi\s*=\s*runQueuedApi;/, 'site.html must expose shared runQueuedApi queue');
  assert.match(siteHtml, /new IntersectionObserver\(/, 'site.html must lazy-load below-the-fold Overview blocks');
  assert.match(siteHtml, /rootMargin:\s*'60px 0px'/, 'Overview lazy observer must use tight 60px rootMargin so zero-scroll 1440x900 stays quiet');
  assert.match(siteHtml, /'ov-geo-devices'[\s\S]*'ov-utm-goals'[\s\S]*'ov-auto-events'[\s\S]*'ov-ai-quality'/, 'all 4 below-the-fold Overview blocks registered for lazy-loading');
  assert.match(siteHtml, /showSection\(activeSec,\s*\{\s*push:\s*false,\s*skipLoader:\s*true\s*\}\)/, 'site.html must unhide active section even when overview fails with 503');
  assert.match(siteHtml, /if \(document\.hidden\) return;/, 'pollRealtime must pause in hidden tabs');
  assert.match(siteHtml, /setInterval\(\(\)\s*=>\s*\{\s*if\s*\(!document\.hidden\)\s*pollRealtime\(\);\s*\},\s*30000\)/, 'realtime polling interval must be >= 30s and visibility-aware');
  assert.doesNotMatch(siteHtml, /setInterval\(pollRealtime,\s*15000\)/, 'must not poll realtime every 15s unconditionally');

  // P1-1 guards: renderSecNav() must NEVER issue network fetches; armOverviewLazyBlocks runs AFTER sources & pages
  const renderSecNavBlock = siteHtml.slice(siteHtml.indexOf('function renderSecNav()'), siteHtml.indexOf('async function showSection('));
  assert.doesNotMatch(renderSecNavBlock, /\.refreshBadge\(/, 'renderSecNav() must NOT call network-fetching refreshBadge()');
  assert.match(renderSecNavBlock, /\.syncBadge\(/, 'renderSecNav() must call synchronous syncBadge() only');
  const secLoadersPos = siteHtml.indexOf('const SECTION_LOADERS = {');
  const ovLoaderBlock = siteHtml.slice(secLoadersPos, siteHtml.indexOf('behavior:', secLoadersPos));
  const sourcesIdx = ovLoaderBlock.indexOf("loadPanel('sources')");
  const armIdx = ovLoaderBlock.indexOf('armOverviewLazyBlocks(gen)');
  assert.ok(sourcesIdx > 0 && armIdx > sourcesIdx, 'armOverviewLazyBlocks(gen) must run AFTER loadPanel(sources/pages)');

  // P2-3 guard: #ovBusyBanner must live outside <section data-sec="overview"> in shared <main>
  const bannerPos = siteHtml.indexOf('id="ovBusyBanner"');
  const overviewSecPos = siteHtml.indexOf('<section class="sec" data-sec="overview"');
  assert.ok(bannerPos > 0 && overviewSecPos > bannerPos, '#ovBusyBanner must be mounted in shared top slot BEFORE overview section');

  const sitesHtml = fs.readFileSync(path.resolve('workers/console/public/sites.html'), 'utf8');
  assert.match(sitesHtml, /settingsLoadedOnce/, 'sites.html must defer settings fetches until settings panel opens');
  const startupTail = sitesHtml.slice(sitesHtml.lastIndexOf('loadHomeSettings()'));
  assert.doesNotMatch(startupTail, /loadAiSettings\(\)|loadCfSettings\(\)|loadBotdir\(\)/, 'sites.html startup must not fire hidden AI/CF/Botdir settings queries');
  assert.match(startupTail, /await loadSites\(\);\s*loadRanking\(\);/, 'sites.html must sequence loadRanking after loadSites finishes');
});

// ============================================================================
// 7. P1-3: Real-Zone Origin Edge Cache, ctx.waitUntil(edge.delete) & /mcp Write Invalidation
// ============================================================================
test('7. Edge cache uses real zone origin (never .internal), blocks /__pvuv_cache/* externally, tracks edge.delete via waitUntil, and invalidates on /mcp writes', async () => {
  mod.resetResponseCacheForTests();
  assert.equal(mod.normalizeZoneCacheOrigin('https://analytics.yohoyes.site'), 'https://analytics.yohoyes.site');
  assert.equal(mod.normalizeZoneCacheOrigin('https://api.example.com/v1/foo'), 'https://api.example.com');
  assert.equal(mod.normalizeZoneCacheOrigin('https://pvuv-cache.internal'), null, 'must reject non-routable .internal host');
  assert.equal(mod.normalizeZoneCacheOrigin('https://foo.local'), null, 'must reject .local host');

  const db = createD1(['202612']);
  const now = Date.parse('2026-12-15T12:00:00Z');
  db.sqlite.prepare("INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES ('mcpSite', 'admin', 'MCP Site', '[\"mcp.example\"]', 'UTC', 'active', ?)").run(now - 86_400_000 * 10);
  const minted = await mod.mintAgentKey({
    ownerId: 'admin', name: 'MCP RW Key',
    scopes: ['read', 'annotate', 'manage'], siteIds: ['mcpSite'], now,
  });
  db.sqlite.prepare(`
    INSERT INTO agent_api_keys (id, owner_id, name, key_prefix, key_hash, scopes_json, site_ids_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(minted.row.id, minted.row.owner_id, minted.row.name, minted.row.key_prefix, minted.row.key_hash, minted.row.scopes_json, minted.row.site_ids_json, minted.row.created_at);
  const env = { DB: db, HMAC_KEY: 'test-hmac', API_TOKEN: 'master-tok' };

  // External probing of internal cache namespace must ALWAYS return 404
  const probeApi = await mod.apiWorker.fetch(new Request('https://api.example.com/__pvuv_cache/v1/deadbeef'), env);
  assert.equal(probeApi.status, 404, 'apiWorker must block external /__pvuv_cache/* with 404');
  const probeConsole = await mod.consoleWorker.fetch(new Request('https://analytics.yohoyes.site/__pvuv_cache/v1/deadbeef'), env);
  assert.equal(probeConsole.status, 404, 'consoleWorker must block external /__pvuv_cache/* with 404');

  // Install mock globalThis.caches.default + ctx.waitUntil spy
  const edgeStore = new Map();
  const edgeDeletes = [];
  const edgePuts = [];
  const waitUntilPromises = [];
  const fakeCtx = {
    waitUntil(p) { waitUntilPromises.push(Promise.resolve(p)); },
    passThroughOnException() {},
  };
  const prevCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(req) {
        const u = typeof req === 'string' ? req : req.url;
        const hit = edgeStore.get(u);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        const u = typeof req === 'string' ? req : req.url;
        edgePuts.push(u);
        edgeStore.set(u, res.clone());
      },
      async delete(req) {
        const u = typeof req === 'string' ? req : req.url;
        edgeDeletes.push(u);
        return edgeStore.delete(u);
      },
    },
  };

  try {
    // Warm GET /v1/sites/mcpSite/overview via apiWorker with real origin + ctx
    const rWarm = await mod.apiWorker.fetch(
      new Request('https://api.example.com/v1/sites/mcpSite/overview?period=7d', {
        headers: { authorization: `Bearer ${minted.plaintext}` },
      }),
      env,
      fakeCtx,
    );
    assert.equal(rWarm.status, 200);
    assert.equal(rWarm.headers.get('x-pvuv-cache'), 'MISS');
    await Promise.all(waitUntilPromises.splice(0));

    assert.equal(edgePuts.length, 1, 'must write to caches.default once');
    assert.ok(edgePuts[0].startsWith('https://api.example.com/__pvuv_cache/v1/'), `edge key must use real zone origin, got: ${edgePuts[0]}`);
    assert.ok(!edgePuts[0].includes('.internal'), 'edge key must NEVER use .internal domain');

    // Confirm warm HIT
    const rHit = await mod.apiWorker.fetch(
      new Request('https://api.example.com/v1/sites/mcpSite/overview?period=7d', {
        headers: { authorization: `Bearer ${minted.plaintext}` },
      }),
      env,
      fakeCtx,
    );
    assert.equal(rHit.headers.get('x-pvuv-cache'), 'HIT');

    // Call /mcp write tool (create_annotation) -> MUST invalidate read cache AND waitUntil(edge.delete)
    const mcpWrite = await mod.apiWorker.fetch(
      new Request('https://api.example.com/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${minted.plaintext}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'create_annotation',
            arguments: { site_id: 'mcpSite', event_date: '2026-12-15', title: 'MCP release', category: 'release' },
          },
        }),
      }),
      env,
      fakeCtx,
    );
    assert.equal(mcpWrite.status, 200);
    const mcpBody = await mcpWrite.json();
    assert.ok(!mcpBody.error && !mcpBody.result?.isError, `MCP create_annotation must succeed: ${JSON.stringify(mcpBody)}`);
    assert.ok(waitUntilPromises.length >= 1, 'invalidateSiteCache must register edge.delete work via ctx.waitUntil');
    await Promise.all(waitUntilPromises.splice(0));
    assert.ok(edgeDeletes.includes(edgePuts[0]), 'ctx.waitUntil must have deleted the real-origin edge cache entry');

    // Subsequent GET MUST be a fresh MISS (proving both in-isolate and edge caches were invalidated!)
    const rAfterMcp = await mod.apiWorker.fetch(
      new Request('https://api.example.com/v1/sites/mcpSite/overview?period=7d', {
        headers: { authorization: `Bearer ${minted.plaintext}` },
      }),
      env,
      fakeCtx,
    );
    assert.equal(rAfterMcp.headers.get('x-pvuv-cache'), 'MISS', '/mcp write tool must invalidate cached overview');
  } finally {
    globalThis.caches = prevCaches;
  }
});

// ============================================================================
// 8. P1-4 & P2-4: Partial v3 Rollout >31d History Guard, v0/v1/v2 Backfill & Roadmap uv_clean=0
// ============================================================================
test('8. Partial v3 rollout preserves >31d v2 history (overview, breakdown, street-summary), backfill promotes v0/v1/v2 -> v3, and roadmap trusts v2 uv_clean=0', async () => {
  mod.resetPartitionCacheForTests();
  const db = createD1(['202610', '202611', '202612']);
  const now = Date.parse('2026-12-15T12:00:00Z');
  const siteId = 'histSite';
  db.sqlite.prepare("INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Hist Site', '[\"hist.example\"]', 'UTC', 'active', ?)").run(siteId, now - 100 * 86_400_000);

  // Day A: 45 days ago (2026-10-31, BEFORE the 31-day fallback cap!), rollup_version = 2 (NOT yet v3!)
  const oldTs = Date.parse('2026-10-31T10:00:00Z');
  db.sqlite.prepare(`
    INSERT INTO events_202610 (eid, site_id, event, visitor_id, session_id, url, hostname, path, country, verdict, ts, created_at)
    VALUES ('old_pv1', ?, 'pageview', 'v_old1', 's_old1', 'https://hist.example/', 'hist.example', '/', 'DE', 'clean', ?, ?)
  `).run(siteId, oldTs, oldTs);
  db.sqlite.prepare(`
    INSERT INTO events_202610 (eid, site_id, event, visitor_id, session_id, url, hostname, path, country, verdict, revenue_usd, ts, created_at)
    VALUES ('old_g1', ?, 'legacy_signup', 'v_old1', 's_old1', 'https://hist.example/', 'hist.example', '/', 'DE', 'clean', 15, ?, ?)
  `).run(siteId, oldTs + 5000, oldTs + 5000);
  db.sqlite.prepare(`
    INSERT INTO sessions (session_id, site_id, visitor_id, started_at, last_active_at, pageviews, duration_ms, is_bounce, verdict, source, country)
    VALUES ('s_old1', ?, 'v_old1', ?, ?, 2, 45000, 0, 'clean', 'google.com', 'DE')
  `).run(siteId, oldTs, oldTs + 45000);
  db.sqlite.prepare(`
    INSERT INTO rollup_site_daily (site_id, day, pv, uv, uv_clean, sessions, clean_count, conversions, revenue_usd, rollup_version)
    VALUES (?, '2026-10-31', 1, 1, 1, 1, 1, 1, 15, 2)
  `).run(siteId);

  // Day B: 2 days ago (2026-12-13, INSIDE 31-day cap), rollup_version = 3!
  const recTs = Date.parse('2026-12-13T10:00:00Z');
  db.sqlite.prepare(`
    INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, country, verdict, ts, created_at)
    VALUES ('rec_pv1', ?, 'pageview', 'v_rec1', 's_rec1', 'https://hist.example/', 'hist.example', '/', 'US', 'clean', ?, ?)
  `).run(siteId, recTs, recTs);
  db.sqlite.prepare(`
    INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, country, verdict, revenue_usd, ts, created_at)
    VALUES ('rec_g1', ?, 'new_signup', 'v_rec1', 's_rec1', 'https://hist.example/', 'hist.example', '/', 'US', 'clean', 20, ?, ?)
  `).run(siteId, recTs + 2000, recTs + 2000);
  db.sqlite.prepare(`
    INSERT INTO sessions (session_id, site_id, visitor_id, started_at, last_active_at, pageviews, duration_ms, is_bounce, verdict, source, country)
    VALUES ('s_rec1', ?, 'v_rec1', ?, ?, 1, 10000, 1, 'clean', 'bing.com', 'US')
  `).run(siteId, recTs, recTs + 10000);
  db.sqlite.prepare(`
    INSERT INTO rollup_site_daily (site_id, day, pv, uv, uv_clean, sessions, clean_count, conversions, revenue_usd, rollup_version, sess_total, sess_bounces, sess_bounces_single, sess_dur_ms, sess_visit_dur_ms, sess_clean, sess_clean_bounces, sess_clean_dur_ms)
    VALUES (?, '2026-12-13', 1, 1, 1, 1, 1, 1, 20, 3, 1, 1, 1, 10000, 10000, 1, 1, 10000)
  `).run(siteId);
  db.sqlite.prepare(`
    INSERT INTO rollup_goal_daily (site_id, day, event, count, uv, count_clean, revenue_usd)
    VALUES (?, '2026-12-13', 'new_signup', 1, 1, 1, 20)
  `).run(siteId);
  db.sqlite.prepare(`
    INSERT INTO rollup_dim_daily (site_id, day, dim, value, pv, pv_clean, uv)
    VALUES (?, '2026-12-13', 'country', 'US', 1, 1, 1)
  `).run(siteId);

  // Query 90d while 2026-10-31 is still v2 -> MUST NOT silently drop >31d v2 history!
  const p90d = mod.parsePeriod('90d', 'UTC', now);
  const [ov90, goal90, ctry90, st90] = await Promise.all([
    mod.overview(db, siteId, p90d),
    mod.breakdown(db, siteId, 'goal', p90d),
    mod.breakdown(db, siteId, 'country', p90d),
    mod.sitesStreetSummary(db, [{ site_id: siteId, name: 'Hist Site', allowed_domains: '["hist.example"]', timezone: 'UTC' }], '90d', now),
  ]);

  // Both sessions (s_old1: 0 bounce, 45000ms + s_rec1: 1 bounce, 10000ms) => bounce_rate = 0.5, avg_duration_ms = 27500!
  assert.equal(ov90.bounce_rate, 0.5, '90d overview must preserve >31d v2 session in bounce_rate (0.5, not 1.0)');
  assert.equal(ov90.avg_duration_ms, 27500, '90d overview must preserve >31d v2 session in avg_duration_ms');
  assert.ok(goal90.rows.some((r) => r.key === 'legacy_signup'), '90d goal breakdown must NOT drop >31d v2 legacy_signup');
  assert.ok(goal90.rows.some((r) => r.key === 'new_signup'), '90d goal breakdown must include recent v3 new_signup');
  assert.ok(ctry90.rows.some((r) => r.key === 'DE'), '90d country breakdown must NOT drop >31d v2 country DE');
  assert.ok(ctry90.rows.some((r) => r.key === 'US'), '90d country breakdown must include recent v3 country US');
  assert.ok(st90.sites[0].sub_scores.engagement > 50, `90d street-summary engagement (${st90.sites[0].sub_scores.engagement}) must reflect preserved >31d v2 45s non-bounce session`);

  // First backfill the existing v2 row (2026-10-31) -> v3 and confirm 100% parity with pre-backfill!
  db.sqlite.prepare("DELETE FROM instance_settings WHERE key LIKE 'rollup_v33_%'").run();
  await mod.backfillV33RollupsOnce({ DB: db, BLOCKLIST: makeKv() });
  const st90After = await mod.sitesStreetSummary(db, [{ site_id: siteId, name: 'Hist Site', allowed_domains: '["hist.example"]', timezone: 'UTC' }], '90d', now);
  assert.equal(st90After.sites[0].sub_scores.engagement, st90.sites[0].sub_scores.engagement, 'pre-backfill & post-backfill 90d street engagement must match 100%');

  // Test backfillV33RollupsOnce also upgrades v0 and v1 rows uniformly to v3 (no cursor reset loop!)
  db.sqlite.prepare("INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, rollup_version) VALUES (?, '2026-12-10', 10, 5, 5, 10, 0)").run(siteId);
  db.sqlite.prepare("INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, rollup_version) VALUES (?, '2026-12-11', 12, 6, 6, 12, 1)").run(siteId);
  db.sqlite.prepare("DELETE FROM instance_settings WHERE key LIKE 'rollup_v33_%'").run();
  await mod.backfillV33RollupsOnce({ DB: db, BLOCKLIST: makeKv() });
  const vers = db.sqlite.prepare("SELECT day, rollup_version FROM rollup_site_daily WHERE site_id = ? ORDER BY day").all(siteId);
  for (const r of vers) {
    assert.equal(r.rollup_version, 3, `backfillV33RollupsOnce must promote ${r.day} (v0/v1/v2) cleanly to rollup_version=3`);
  }
  const doneFlag = db.sqlite.prepare("SELECT value FROM instance_settings WHERE key = 'rollup_v33_backfilled'").get();
  assert.equal(doneFlag?.value, '1', 'backfillV33RollupsOnce must mark rollup_v33_backfilled=1 when no <3 rows remain');

  // P2-4: site-roadmaps trusts r.uv_clean === 0 directly on rollup_version >= 2 (no proportional fallback!)
  const botSite = 'allSuspectSite';
  db.sqlite.prepare("INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Suspect Site', '[\"s.example\"]', 'UTC', 'active', ?)").run(botSite, now - 20 * 86_400_000);
  db.sqlite.prepare("INSERT INTO rollup_site_daily (site_id, day, pv, uv, uv_clean, sessions, clean_count, suspect_count, rollup_version) VALUES (?, '2026-12-14', 50, 50, 0, 50, 0, 50, 2)").run(botSite);
  const rmBot = await mod.getSiteRoadmap(db, botSite, {}, now);
  assert.equal(rmBot.cadence.effect_7d.uv_clean_7d, 0, 'P2-4: rollup_version >= 2 must trust uv_clean=0 directly');
});

// ============================================================================
// 9. Cloudflare D1 SQLITE_MAX_COMPOUND_SELECT = 5 Guard Across Rollups & Queries
// ============================================================================
function maxCompoundSelectTerms(sql) {
  // Strip SQL comments and single-quoted string literals so only real syntax tokens remain
  const cleaned = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''");
  const stack = [0]; // number of compound operators at each parenthesis nesting level
  let maxTerms = 1;
  const tokenRe = /\(|\)|\bUNION(?:\s+ALL)?\b|\bINTERSECT\b|\bEXCEPT\b/gi;
  let m;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    const tok = m[0];
    if (tok === '(') {
      stack.push(0);
    } else if (tok === ')') {
      const ops = stack.pop() ?? 0;
      if (ops + 1 > maxTerms) maxTerms = ops + 1;
      if (stack.length === 0) stack.push(0);
    } else {
      stack[stack.length - 1] += 1;
      if (stack[stack.length - 1] + 1 > maxTerms) maxTerms = stack[stack.length - 1] + 1;
    }
  }
  for (const ops of stack) {
    if (ops + 1 > maxTerms) maxTerms = ops + 1;
  }
  return maxTerms;
}

test('9. Every rollup, backfill, query, and sql-sandbox SQL stays strictly <= 5 compound SELECT terms (Cloudflare D1 limit)', async () => {
  mod.resetPartitionCacheForTests();
  assert.equal(mod.D1_MAX_COMPOUND_SELECT, 5);

  // 9a. unionAllBalanced preserves exact rows & <= 5 compound arms for 1, 5, 6, 7, 12, 26 parts
  const mem = new DatabaseSync(':memory:');
  for (const n of [1, 5, 6, 7, 12, 26]) {
    const parts = Array.from({ length: n }, (_, i) => `SELECT ${i + 1} AS id`);
    const u = mod.unionAllBalanced(parts);
    const terms = maxCompoundSelectTerms(u);
    assert.ok(terms <= 5, `unionAllBalanced(${n}) exceeded D1 max 5 compound terms (got ${terms}): ${u}`);
    const row = mem.prepare(`SELECT COUNT(*) AS c, COUNT(DISTINCT id) AS d FROM (${u})`).get();
    assert.equal(row.c, n, `unionAllBalanced(${n}) count mismatch`);
    assert.equal(row.d, n, `unionAllBalanced(${n}) distinct mismatch`);
  }

  // 9b. sql-sandbox virtual `events` view with 6 partitions stays <= 5 compound terms
  const sandboxPlan = mod.buildScopedReadonlySql(
    'SELECT COUNT(*) AS n FROM events',
    'Hy9hdxr5',
    ['events_202612', 'events_202611', 'events_202610', 'events_202609', 'events_202608', 'events_202607'],
  );
  assert.ok(
    maxCompoundSelectTerms(sandboxPlan.scopedSql) <= 5,
    `sql-sandbox 6-partition events view must stay <= 5 compound terms, got ${maxCompoundSelectTerms(sandboxPlan.scopedSql)}`,
  );

  // 9c. Full rollup + v33 backfill + 7-month cross-partition queries all stay <= 5 compound terms
  const months = ['202606', '202607', '202608', '202609', '202610', '202611', '202612'];
  const db = createD1(months);
  const now = Date.parse('2026-12-15T12:00:00Z');
  db.sqlite.prepare("INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES ('d1Cap', 'admin', 'D1 Cap', '[\"d1cap.example\"]', 'UTC', 'active', ?)").run(Date.parse('2026-06-01T00:00:00Z'));

  // Seed one pageview + one goal in each of the 7 months (including bot_category on yesterday)
  for (const m of months) {
    const y = m.slice(0, 4);
    const mo = m.slice(4, 6);
    const ts = Date.parse(`${y}-${mo}-14T10:00:00Z`);
    db.sqlite.prepare(`
      INSERT INTO events_${m} (eid, site_id, event, visitor_id, session_id, url, hostname, path, country, device_type, browser, os, screen_w, verdict, bot_category, ts, created_at)
      VALUES ('pv_${m}', 'd1Cap', 'pageview', 'v_${m}', 's_${m}', 'https://d1cap.example/', 'd1cap.example', '/', 'US', 'desktop', 'Chrome', 'Windows', 1920, 'clean', 'search', ?, ?)
    `).run(ts, ts);
    db.sqlite.prepare(`
      INSERT INTO events_${m} (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, revenue_usd, ts, created_at)
      VALUES ('g_${m}', 'd1Cap', 'signup', 'v_${m}', 's_${m}', 'https://d1cap.example/', 'd1cap.example', '/', 'clean', 5, ?, ?)
    `).run(ts + 1000, ts + 1000);
    db.sqlite.prepare(`
      INSERT INTO sessions (session_id, site_id, visitor_id, started_at, last_active_at, pageviews, duration_ms, is_bounce, verdict, source, country)
      VALUES ('s_${m}', 'd1Cap', 'v_${m}', ?, ?, 1, 15000, 0, 'clean', 'google.com', 'US')
    `).run(ts, ts + 15000);
  }

  // First run 7-month raw `this_year` overview + breakdown BEFORE rollups exist so
  // unionAllBalanced(7 partitions) executes across all 7 events_YYYYMM tables!
  db.executedSql.length = 0;
  const pYear = mod.parsePeriod('this_year', 'UTC', now);
  const ovYear = await mod.overview(db, 'd1Cap', pYear);
  assert.equal(ovYear.pv, 7, '7-month balanced UNION ALL overview counts all 7 pageviews');
  const goalYear = await mod.breakdown(db, 'd1Cap', 'goal', pYear);
  assert.equal(goalYear.rows[0]?.pv, 7, '7-month balanced UNION ALL goal breakdown counts all 7 goals');

  // Now run hourly rollup + demote yesterday to v2 + backfillV33RollupsOnce
  await mod.runHourlyRollup({ DB: db, BLOCKLIST: makeKv() }, now);
  db.sqlite.prepare("UPDATE rollup_site_daily SET rollup_version = 2 WHERE site_id='d1Cap' AND day='2026-12-14'").run();
  db.sqlite.prepare("DELETE FROM instance_settings WHERE key LIKE 'rollup_v33_%'").run();
  await mod.backfillV33RollupsOnce({ DB: db, BLOCKLIST: makeKv() });

  // Assert ALL 7 rollup_dim_daily dimensions were populated for 2026-12-14 despite 4+3 split!
  const dims = db.sqlite.prepare("SELECT DISTINCT dim FROM rollup_dim_daily WHERE site_id='d1Cap' AND day='2026-12-14' ORDER BY dim").all().map((r) => r.dim);
  assert.deepEqual(dims, ['ai_crawler', 'bot_category', 'browser', 'country', 'device', 'os', 'size'], '4+3 split must populate all 7 rollup_dim_daily dimensions');

  // Every single executed SQL statement across rollup, backfill, and 7-month queries must obey <= 5 compound terms!
  for (const sql of db.executedSql) {
    const terms = maxCompoundSelectTerms(sql);
    assert.ok(terms <= 5, `SQL exceeded Cloudflare D1 max 5 compound SELECT terms (got ${terms}):\n${sql.slice(0, 400)}`);
  }
});
