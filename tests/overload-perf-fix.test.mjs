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
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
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
  runHourlyRollup, backfillRollups, backfillV33RollupsOnce, backfillVisitorDailyConvOnce,
  ensurePartitionSchema, INDEX_FAIL_COOLDOWN_MS, selectRollupDaysForSite,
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
  const executedCalls = [];
  const D1_MAX_BINDS = 100;
  function checkBinds(sql, params) {
    if (params.length > D1_MAX_BINDS) {
      throw new Error(`D1_ERROR: too many SQL variables (${params.length} > ${D1_MAX_BINDS}) in: ${sql.slice(0, 120)}`);
    }
  }
  function wrap(sql, params = []) {
    return {
      bind(...args) { return wrap(sql, args); },
      async first(col) {
        checkBinds(sql, params);
        executedSql.push(sql);
        executedCalls.push({ sql, params: [...params] });
        const row = sqlite.prepare(sql).get(...params);
        if (!row) return null;
        return col ? row[col] : row;
      },
      async all() {
        checkBinds(sql, params);
        executedSql.push(sql);
        executedCalls.push({ sql, params: [...params] });
        return { results: sqlite.prepare(sql).all(...params), success: true };
      },
      async run() {
        checkBinds(sql, params);
        executedSql.push(sql);
        executedCalls.push({ sql, params: [...params] });
        const r = sqlite.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(r.changes ?? 0) } };
      },
      _exec() {
        checkBinds(sql, params);
        executedSql.push(sql);
        executedCalls.push({ sql, params: [...params] });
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
    executedCalls,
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

// ============================================================================
// 10. PR #15 Test A: Non-contiguous liveSpans NEVER bridge across rolled days
// ============================================================================
function extractEventScanWindows(calls, tableName) {
  const windows = [];
  const pat = new RegExp(
    `\\bFROM\\s+${tableName}\\b[\\s\\S]{0,200}?\\b(?:ts|started_at)\\s*>=\\s*\\?\\s*AND\\s*(?:ts|started_at)\\s*<\\s*\\?`,
    'gi',
  );
  for (const c of calls) {
    pat.lastIndex = 0;
    let m;
    while ((m = pat.exec(c.sql)) !== null) {
      // Count '?' placeholders before the two ts/? binds inside this match
      const prefix = c.sql.slice(0, m.index + m[0].length);
      const totalQ = (prefix.match(/\?/g) || []).length;
      if (totalQ >= 2) {
        const startTs = c.params[totalQ - 2];
        const endTs = c.params[totalQ - 1];
        if (typeof startTs === 'number' && typeof endTs === 'number') {
          windows.push({ startTs, endTs, sql: m[0] });
        }
      }
    }
  }
  return windows;
}

const normBreakdown = (res) => ({
  ...plain(res),
  rows: plain(res.rows || []).sort(
    (a, b) => (b.pv ?? 0) - (a.pv ?? 0) || String(a.key ?? a.path ?? '').localeCompare(String(b.key ?? b.path ?? '')),
  ),
});

const plain = (x) => JSON.parse(JSON.stringify(x));

test('10. PR #15 Test A: 30d breakdown/timeseries/alerts on 16d site & mid-range hole match raw 100% and NEVER scan rolled-up days', async () => {
  mod.resetPartitionCacheForTests();

  // parseCreatedAtMs safety checks: epoch ms, epoch seconds, ISO string, invalid/null
  assert.equal(mod.parseCreatedAtMs(1796138307210), 1796138307210);
  assert.equal(mod.parseCreatedAtMs(1796138307), 1796138307000);
  assert.equal(mod.parseCreatedAtMs('2026-12-01T14:38:27Z'), Date.parse('2026-12-01T14:38:27Z'));
  assert.equal(mod.parseCreatedAtMs('1796138307210'), 1796138307210);
  assert.equal(mod.parseCreatedAtMs(null), null);
  assert.equal(mod.parseCreatedAtMs(''), null);
  assert.equal(mod.parseCreatedAtMs('not-a-date'), null);

  const db = createD1(['202611', '202612']);
  const siteId = 'Hy9hdxr5';
  const now = Date.parse('2026-12-16T12:00:00Z');
  const createdAt = Date.parse('2026-12-01T14:38:00Z');
  db.sqlite.prepare(
    "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Krillion', '[\"unlimited-krillion.com\"]', 'UTC', 'active', ?)",
  ).run(siteId, createdAt);

  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202612 (
      eid, site_id, event, visitor_id, session_id, url, hostname, path,
      country, device_type, browser, os, screen_w, verdict, bot_category,
      duration_ms, revenue_usd, ts, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'unlimited-krillion.com', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insSess = db.sqlite.prepare(`
    INSERT INTO sessions (
      session_id, site_id, visitor_id, entry_host, entry_page, exit_page,
      pageviews, duration_ms, had_interaction, had_pointer, is_bounce, source, channel, verdict, started_at, last_active_at
    ) VALUES (?, ?, ?, 'unlimited-krillion.com', ?, ?, 1, ?, 1, 1, ?, ?, 'organic_search', ?, ?, ?)
  `);

  // Seed 16 days (Dec 1..Dec 16) with distinct per-day visitors, paths, countries, browsers, goals & crawlers
  for (let d = 1; d <= 16; d++) {
    const day = `2026-12-${String(d).padStart(2, '0')}`;
    const baseTs = Date.parse(`${day}T15:00:00Z`);
    const path = d % 2 === 0 ? '/app' : '/pricing';
    const country = d % 3 === 0 ? 'GB' : 'US';
    const browser = d % 2 === 0 ? 'Safari' : 'Chrome';
    const source = d % 2 === 0 ? 'google.com' : '(direct)';
    const vid = `v_d${d}`;
    const sid = `s_d${d}`;
    const isBounce = d % 4 === 0 ? 1 : 0;

    insEv.run(`pv_${d}`, siteId, 'pageview', vid, sid, `https://unlimited-krillion.com${path}`, path, country, 'desktop', browser, 'macOS', 1440, 'clean', null, null, null, baseTs, baseTs);
    insEv.run(`pl_${d}`, siteId, 'page_leave', vid, sid, `https://unlimited-krillion.com${path}`, path, country, 'desktop', browser, 'macOS', 1440, 'clean', null, 12000, null, baseTs + 12000, baseTs + 12000);
    insEv.run(`goal_${d}`, siteId, d % 2 === 0 ? 'ai_judge_use' : 'signup', vid, sid, `https://unlimited-krillion.com${path}`, path, country, 'desktop', browser, 'macOS', 1440, 'clean', null, null, d % 2 === 0 ? 0 : 9.99, baseTs + 5000, baseTs + 5000);
    // Add one crawler pageview per day to verify bot_category rollup+live parity
    insEv.run(`bot_${d}`, siteId, 'pageview', `bot_v${d}`, `bot_s${d}`, 'https://unlimited-krillion.com/', '/', 'US', 'desktop', 'Bot', 'Linux', 0, 'crawler', 'search', null, null, baseTs + 2000, baseTs + 2000);

    insSess.run(sid, siteId, vid, path, path, isBounce ? 0 : 12000, isBounce, source === '(direct)' ? null : source, 'clean', baseTs, baseTs + 12000);
    insSess.run(`bot_s${d}`, siteId, `bot_v${d}`, '/', '/', 0, 1, null, 'crawler', baseTs + 2000, baseTs + 2000);
  }

  const p30 = mod.parsePeriod('30d', 'UTC', now);
  const coreDims = ['page', 'source', 'country', 'browser', 'goal', 'bot_category'];

  // Capture raw baseline BEFORE rollups exist
  const rawBaseline = {};
  for (const dim of coreDims) {
    rawBaseline[dim] = await mod.breakdown(db, siteId, dim, p30);
  }
  const rawOv = await mod.overview(db, siteId, p30);
  const rawTs = await mod.timeseries(db, siteId, 'pv', p30, 'day');
  const rawQual = await mod.quality(db, siteId, p30);
  const rawAlerts = await mod.alerts(db, siteId, p30);

  // Scenario A1: Dec 1..Dec 15 are v3 rolled up, Dec 16 is live today (pre-creation Nov 17..Nov 30 empty)
  const pastDays = Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
  await mod.backfillRollups(db, { days: pastDays, siteIds: [siteId], now });

  const dec1Start = Date.parse('2026-12-01T00:00:00Z');
  const dec16Start = Date.parse('2026-12-16T00:00:00Z');
  const dec17Start = Date.parse('2026-12-17T00:00:00Z');

  for (const dim of coreDims) {
    db.executedCalls.length = 0;
    const got = await mod.breakdown(db, siteId, dim, p30);
    assert.deepEqual(normBreakdown(got), normBreakdown(rawBaseline[dim]), `A1 30d breakdown(${dim}) must match raw baseline 100%`);

    // Assert NO events_202612 scan overlaps rolled-up Dec 1..Dec 15!
    const evWins = extractEventScanWindows(db.executedCalls, 'events_202612');
    for (const w of evWins) {
      assert.ok(
        w.endTs <= dec1Start || w.startTs >= dec16Start,
        `A1 breakdown(${dim}) illegally scanned rolled-up Dec 1..15 in events_202612: [${new Date(w.startTs).toISOString()}, ${new Date(w.endTs).toISOString()})`,
      );
      if (w.startTs >= dec16Start) {
        assert.equal(w.startTs, dec16Start, `A1 breakdown(${dim}) live run start must be Dec 16 00:00Z`);
        assert.equal(w.endTs, dec17Start, `A1 breakdown(${dim}) live run end must be Dec 17 00:00Z`);
      }
    }
    // Also check sessions scans for source/page never overlap rolled-up Dec 1..15
    const sessWins = extractEventScanWindows(db.executedCalls, 'sessions');
    for (const w of sessWins) {
      assert.ok(
        w.endTs <= dec1Start || w.startTs >= dec16Start,
        `A1 breakdown(${dim}) illegally scanned rolled-up Dec 1..15 in sessions: [${new Date(w.startTs).toISOString()}, ${new Date(w.endTs).toISOString()})`,
      );
    }
  }

  // Verify overview, timeseries, quality, alerts parity + no rolled-up Dec 1..15 scan on timeseries & alerts
  db.executedCalls.length = 0;
  const ovA1 = await mod.overview(db, siteId, p30);
  assert.equal(ovA1.pv, rawOv.pv);
  assert.equal(ovA1.conversions, rawOv.conversions);
  assert.equal(ovA1.revenue, rawOv.revenue);
  assert.equal(ovA1.bounce_rate, rawOv.bounce_rate);
  assert.equal(ovA1.avg_duration_ms, rawOv.avg_duration_ms);

  db.executedCalls.length = 0;
  const tsA1 = await mod.timeseries(db, siteId, 'pv', p30, 'day');
  assert.deepEqual(tsA1, rawTs, 'A1 30d timeseries must match raw baseline 100%');
  for (const w of extractEventScanWindows(db.executedCalls, 'events_202612')) {
    assert.ok(w.endTs <= dec1Start || w.startTs >= dec16Start, 'A1 timeseries must never scan rolled-up Dec 1..15');
  }

  db.executedCalls.length = 0;
  const alertsA1 = await mod.alerts(db, siteId, p30);
  assert.deepEqual(alertsA1.stats, rawAlerts.stats, 'A1 30d alerts stats must match raw baseline 100%');
  for (const w of extractEventScanWindows(db.executedCalls, 'events_202612')) {
    assert.ok(w.endTs <= dec1Start || w.startTs >= dec16Start, 'A1 alerts must never scan rolled-up Dec 1..15');
  }
  for (const w of extractEventScanWindows(db.executedCalls, 'sessions')) {
    assert.ok(w.endTs <= dec1Start || w.startTs >= dec16Start, 'A1 alerts sessions must never scan rolled-up Dec 1..15');
  }

  const qualA1 = await mod.quality(db, siteId, p30);
  assert.deepEqual(qualA1.totals, rawQual.totals, 'A1 30d quality totals must match raw baseline');

  // Scenario A2: Mid-range unrolled hole (Dec 10 deleted from rollups; Dec 1..9 & Dec 11..15 rolled up; Dec 16 live)
  for (const tbl of ['rollup_site_daily', 'rollup_page_daily', 'rollup_source_daily', 'rollup_goal_daily', 'rollup_dim_daily']) {
    db.sqlite.prepare(`DELETE FROM ${tbl} WHERE site_id = ? AND day = '2026-12-10'`).run(siteId);
  }
  const dec10Start = Date.parse('2026-12-10T00:00:00Z');
  const dec11Start = Date.parse('2026-12-11T00:00:00Z');

  for (const dim of coreDims) {
    db.executedCalls.length = 0;
    const got = await mod.breakdown(db, siteId, dim, p30);
    assert.deepEqual(normBreakdown(got), normBreakdown(rawBaseline[dim]), `A2 mid-hole 30d breakdown(${dim}) must match raw baseline 100%`);

    const evWins = extractEventScanWindows(db.executedCalls, 'events_202612');
    for (const w of evWins) {
      const overlapsDec1to9 = w.startTs < dec10Start && w.endTs > dec1Start;
      const overlapsDec11to15 = w.startTs < dec16Start && w.endTs > dec11Start;
      assert.equal(
        overlapsDec1to9,
        false,
        `A2 breakdown(${dim}) illegally spanned across rolled-up Dec 1..9: [${new Date(w.startTs).toISOString()}, ${new Date(w.endTs).toISOString()})`,
      );
      assert.equal(
        overlapsDec11to15,
        false,
        `A2 breakdown(${dim}) illegally spanned across rolled-up Dec 11..15: [${new Date(w.startTs).toISOString()}, ${new Date(w.endTs).toISOString()})`,
      );
    }
    const sessWins = extractEventScanWindows(db.executedCalls, 'sessions');
    for (const w of sessWins) {
      assert.equal(w.startTs < dec10Start && w.endTs > dec1Start, false, `A2 breakdown(${dim}) sessions must not scan rolled Dec 1..9`);
      assert.equal(w.startTs < dec16Start && w.endTs > dec11Start, false, `A2 breakdown(${dim}) sessions must not scan rolled Dec 11..15`);
    }
  }

  db.executedCalls.length = 0;
  const tsA2 = await mod.timeseries(db, siteId, 'pv', p30, 'day');
  assert.deepEqual(tsA2, rawTs, 'A2 mid-hole 30d timeseries must match raw baseline 100%');
  for (const w of extractEventScanWindows(db.executedCalls, 'events_202612')) {
    assert.equal(w.startTs < dec10Start && w.endTs > dec1Start, false, 'A2 timeseries must not scan rolled Dec 1..9');
    assert.equal(w.startTs < dec16Start && w.endTs > dec11Start, false, 'A2 timeseries must not scan rolled Dec 11..15');
  }

  db.executedCalls.length = 0;
  const alertsA2 = await mod.alerts(db, siteId, p30);
  assert.deepEqual(alertsA2.stats, rawAlerts.stats, 'A2 mid-hole 30d alerts stats must match raw baseline 100%');
  for (const w of extractEventScanWindows(db.executedCalls, 'events_202612')) {
    assert.equal(w.startTs < dec10Start && w.endTs > dec1Start, false, 'A2 alerts must not scan rolled Dec 1..9');
    assert.equal(w.startTs < dec16Start && w.endTs > dec11Start, false, 'A2 alerts must not scan rolled Dec 11..15');
  }

  // Test C check on all Test A SQL statements
  for (const sql of db.executedSql) {
    assert.ok(maxCompoundSelectTerms(sql) <= 5, `Test A SQL exceeded D1 max 5 compound terms:\n${sql.slice(0, 300)}`);
  }
});

// ============================================================================
// 11. PR #15 Test B: retentionCohorts(30d) visitor_daily hybrid parity +
//     70-column EXPLAIN QUERY PLAN (before & after ANALYZE)
// ============================================================================
test('11. PR #15 Test B: retentionCohorts(30d) matches raw 100% via visitor_daily, handles backfill/holes/90d, and hits COVERING INDEX idx_ev202612_conv before & after ANALYZE', async () => {
  mod.resetPartitionCacheForTests();
  const db = createD1(['202610', '202611', '202612']);
  const siteId = 'retSite';
  const now = Date.parse('2026-12-16T12:00:00Z');
  const createdAt = Date.parse('2026-12-01T00:00:00Z');

  db.sqlite.prepare(
    "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Ret Site', '[\"ret.example\"]', 'UTC', 'active', ?)",
  ).run(siteId, createdAt);

  const insSess = db.sqlite.prepare(`
    INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, pageviews, duration_ms, is_bounce, source, channel, verdict, started_at, last_active_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
  `);
  const insVp = db.sqlite.prepare(`
    INSERT INTO visitor_profiles (site_id, visitor_id, first_seen, last_seen, events_count, sessions_count, verdict)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, ts, created_at)
    VALUES (?, ?, ?, ?, ?, 'https://ret.example/', 'ret.example', '/', ?, ?, ?)
  `);

  // v_power: active on Dec 1, Dec 2, Dec 5, Dec 10, Dec 16 -> power visitor, converts on Dec 2, Dec 10, Dec 16
  insVp.run(siteId, 'v_power', Date.parse('2026-12-01T10:00:00Z'), Date.parse('2026-12-16T10:00:00Z'), 20, 5, 'clean');
  for (const [idx, day] of ['2026-12-01', '2026-12-02', '2026-12-05', '2026-12-10', '2026-12-16'].entries()) {
    const ts = Date.parse(`${day}T10:00:00Z`);
    insSess.run(`sp_${idx}`, siteId, 'v_power', '/', 3, 25000, 'google.com', 'organic_search', 'clean', ts, ts + 25000);
    insEv.run(`epv_p_${idx}`, siteId, 'pageview', 'v_power', `sp_${idx}`, 'clean', ts, ts);
  }
  insEv.run('ec_p1', siteId, 'ai_judge_use', 'v_power', 'sp_1', 'clean', Date.parse('2026-12-02T10:05:00Z'), Date.parse('2026-12-02T10:05:00Z'));
  insEv.run('ec_p2', siteId, 'ai_judge_use', 'v_power', 'sp_3', 'clean', Date.parse('2026-12-10T10:05:00Z'), Date.parse('2026-12-10T10:05:00Z'));
  insEv.run('ec_p3', siteId, 'purchase', 'v_power', 'sp_4', 'clean', Date.parse('2026-12-16T10:05:00Z'), Date.parse('2026-12-16T10:05:00Z'));

  // v_midnight: starts session on Dec 5 23:55Z, fires conversion across midnight on Dec 6 00:05Z (returning via 2 days)
  insVp.run(siteId, 'v_midnight', Date.parse('2026-12-05T23:55:00Z'), Date.parse('2026-12-08T10:00:00Z'), 5, 2, 'clean');
  insSess.run('sm_1', siteId, 'v_midnight', '/app', 2, 18000, null, 'direct', 'clean', Date.parse('2026-12-05T23:55:00Z'), Date.parse('2026-12-06T00:06:00Z'));
  insSess.run('sm_2', siteId, 'v_midnight', '/app', 1, 10000, null, 'direct', 'clean', Date.parse('2026-12-08T10:00:00Z'), Date.parse('2026-12-08T10:10:00Z'));
  insEv.run('epv_m1', siteId, 'pageview', 'v_midnight', 'sm_1', 'clean', Date.parse('2026-12-05T23:55:00Z'), Date.parse('2026-12-05T23:55:00Z'));
  insEv.run('ec_midnight', siteId, 'signup', 'v_midnight', 'sm_1', 'clean', Date.parse('2026-12-06T00:05:00Z'), Date.parse('2026-12-06T00:05:00Z'));
  insEv.run('epv_m2', siteId, 'pageview', 'v_midnight', 'sm_2', 'clean', Date.parse('2026-12-08T10:00:00Z'), Date.parse('2026-12-08T10:00:00Z'));

  // v_new: single day Dec 14, non-goal reserved events ($outbound, form_submit) + 1 real goal + revenue ledger
  insVp.run(siteId, 'v_new', Date.parse('2026-12-14T11:00:00Z'), Date.parse('2026-12-14T11:10:00Z'), 4, 1, 'clean');
  insSess.run('sn_1', siteId, 'v_new', '/pricing', 2, 14000, 'google.com', 'organic_search', 'clean', Date.parse('2026-12-14T11:00:00Z'), Date.parse('2026-12-14T11:10:00Z'));
  insEv.run('epv_n1', siteId, 'pageview', 'v_new', 'sn_1', 'clean', Date.parse('2026-12-14T11:00:00Z'), Date.parse('2026-12-14T11:00:00Z'));
  insEv.run('eres_n1', siteId, '$outbound', 'v_new', 'sn_1', 'clean', Date.parse('2026-12-14T11:02:00Z'), Date.parse('2026-12-14T11:02:00Z'));
  insEv.run('eres_n2', siteId, 'form_submit', 'v_new', 'sn_1', 'clean', Date.parse('2026-12-14T11:03:00Z'), Date.parse('2026-12-14T11:03:00Z'));
  insEv.run('ec_n1', siteId, 'checkout', 'v_new', 'sn_1', 'clean', Date.parse('2026-12-14T11:05:00Z'), Date.parse('2026-12-14T11:05:00Z'));
  db.sqlite.prepare(
    "INSERT INTO revenue_events (site_id, order_id, visitor_id, amount, amount_usd, currency, source, ts, created_at) VALUES (?, 'ord_n1', 'v_new', 19.99, 19.99, 'USD', 'sdk', ?, ?)",
  ).run(siteId, Date.parse('2026-12-14T11:05:00Z'), Date.parse('2026-12-14T11:05:00Z'));

  // v_bot: bot visitor with custom event (must be excluded!)
  insSess.run('sb_1', siteId, 'v_bot', '/', 1, 1000, null, 'direct', 'bot', Date.parse('2026-12-14T12:00:00Z'), Date.parse('2026-12-14T12:01:00Z'));
  insEv.run('ec_bot', siteId, 'purchase', 'v_bot', 'sb_1', 'bot', Date.parse('2026-12-14T12:00:30Z'), Date.parse('2026-12-14T12:00:30Z'));

  // Seed baseline background pageview traffic on every day Dec 1..Dec 15 (matching a live site
  // like Hy9hdxr5 so rollup_site_daily has a row for all 15 completed past days)
  for (let d = 1; d <= 15; d++) {
    const day = `2026-12-${String(d).padStart(2, '0')}`;
    const ts = Date.parse(`${day}T09:00:00Z`);
    const vid = `v_bg_${d}`;
    const sid = `s_bg_${d}`;
    insVp.run(siteId, vid, ts, ts + 5000, 1, 1, 'clean');
    insSess.run(sid, siteId, vid, '/', 1, 5000, null, 'direct', 'clean', ts, ts + 5000);
    insEv.run(`epv_bg_${d}`, siteId, 'pageview', vid, sid, 'clean', ts, ts);
  }

  const p30 = mod.parsePeriod('30d', 'UTC', now);
  const rawRet = await mod.retentionCohorts(db, siteId, p30);
  const rawSegMap = new Map(rawRet.segments.map((s) => [s.segment, s]));
  assert.equal(rawSegMap.get('power').conversions, 3);
  assert.equal(rawSegMap.get('returning').conversions, 1);
  assert.equal(rawSegMap.get('new').conversions, 1);
  assert.equal(rawSegMap.get('new').revenue_usd, 19.99);

  // Roll up Dec 1..Dec 15
  const pastDays = Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
  await mod.backfillRollups(db, { days: pastDays, siteIds: [siteId], now });

  // Verify Batch 5 populated visitor_daily.conversions including midnight-crossing Dec 6!
  const dec6Vd = db.sqlite.prepare(
    "SELECT visitor_id, conversions FROM visitor_daily WHERE site_id = ? AND day = '2026-12-06' AND conversions > 0",
  ).all(siteId);
  assert.deepEqual(dec6Vd.map((r) => ({ ...r })), [{ visitor_id: 'v_midnight', conversions: 1 }]);

  // Simulate pre-PR #15 production state (visitor_daily.conversions = 0) -> must still match raw 100%!
  db.sqlite.prepare('UPDATE visitor_daily SET conversions = 0 WHERE site_id = ?').run(siteId);
  const preBackfillRet = await mod.retentionCohorts(db, siteId, p30);
  assert.deepEqual(preBackfillRet, rawRet, 'pre-backfill retentionCohorts must match raw baseline 100%');

  // Run backfillVisitorDailyConvOnce until completion flag is set
  for (let i = 0; i < 6; i++) {
    await mod.backfillVisitorDailyConvOnce({ DB: db, BLOCKLIST: makeKv() });
  }
  const vdFlag = db.sqlite.prepare("SELECT value FROM instance_settings WHERE key = 'vd_conv_backfilled_v1'").get();
  assert.equal(vdFlag?.value, '1', 'backfillVisitorDailyConvOnce must mark vd_conv_backfilled_v1=1');

  // Fully backfilled 30d: exact parity AND zero events_202612 scans for rolled Dec 1..15!
  const dec1Start = Date.parse('2026-12-01T00:00:00Z');
  const dec16Start = Date.parse('2026-12-16T00:00:00Z');
  db.executedCalls.length = 0;
  const hybridRet = await mod.retentionCohorts(db, siteId, p30);
  assert.deepEqual(hybridRet, rawRet, 'visitor_daily hybrid retentionCohorts(30d) must match raw 100%');
  for (const w of extractEventScanWindows(db.executedCalls, 'events_202612')) {
    assert.ok(
      w.endTs <= dec1Start || w.startTs >= dec16Start,
      `hybrid retentionCohorts(30d) must never scan rolled Dec 1..15 in events_202612: [${new Date(w.startTs).toISOString()}, ${new Date(w.endTs).toISOString()})`,
    );
  }
  assert.ok(
    db.executedCalls.some((c) => /FROM\s+visitor_daily/i.test(c.sql) && /WITH\s+vis_win/i.test(c.sql)),
    'hybrid retentionCohorts(30d) must read past conversions from visitor_daily',
  );

  // Past-only custom window (Dec 1..Dec 15): ZERO events_202612 scans at all!
  const pPast = mod.parsePeriod('2026-12-01..2026-12-15', 'UTC', now);
  db.executedCalls.length = 0;
  const pastRet = await mod.retentionCohorts(db, siteId, pPast);
  assert.equal(extractEventScanWindows(db.executedCalls, 'events_202612').length, 0, 'past-only retentionCohorts must execute ZERO events_202612 queries');
  assert.equal(new Map(pastRet.segments.map((s) => [s.segment, s])).get('power').conversions, 2);

  // Partial backfill hole on Dec 10 only: exact parity AND only scans Dec 10 + Dec 16 (never Dec 1..9 or Dec 11..15)
  db.sqlite.prepare("UPDATE visitor_daily SET conversions = 0 WHERE site_id = ? AND day = '2026-12-10'").run(siteId);
  const dec10Start = Date.parse('2026-12-10T00:00:00Z');
  const dec11Start = Date.parse('2026-12-11T00:00:00Z');
  db.executedCalls.length = 0;
  const holeRet = await mod.retentionCohorts(db, siteId, p30);
  assert.deepEqual(holeRet, rawRet, 'mid-hole retentionCohorts(30d) must match raw 100%');
  for (const w of extractEventScanWindows(db.executedCalls, 'events_202612')) {
    assert.equal(w.startTs < dec10Start && w.endTs > dec1Start, false, 'hole retentionCohorts must not scan verified Dec 1..9');
    assert.equal(w.startTs < dec16Start && w.endTs > dec11Start, false, 'hole retentionCohorts must not scan verified Dec 11..15');
  }

  // >31d (90d) partial backfill safety: an unverified day older than 31d (2026-10-31) must NOT be dropped!
  const octTs = Date.parse('2026-10-31T10:00:00Z');
  db.sqlite.prepare("UPDATE sites SET created_at = ? WHERE site_id = ?").run(Date.parse('2026-10-01T00:00:00Z'), siteId);
  db.sqlite.prepare(
    "INSERT INTO events_202610 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, ts, created_at) VALUES ('ec_oct', ?, 'legacy_buy', 'v_power', 's_oct', 'https://ret.example/', 'ret.example', '/', 'clean', ?, ?)",
  ).run(siteId, octTs, octTs);
  db.sqlite.prepare(
    "INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, conversions, rollup_version) VALUES (?, '2026-10-31', 1, 1, 1, 1, 1, 3)",
  ).run(siteId);
  const p90 = mod.parsePeriod('90d', 'UTC', now);
  const ret90 = await mod.retentionCohorts(db, siteId, p90);
  assert.equal(new Map(ret90.segments.map((s) => [s.segment, s])).get('power').conversions, 4, '90d retentionCohorts must preserve unverified >31d conversion');

  // Real 70-col EXPLAIN QUERY PLAN BOTH BEFORE AND AFTER ANALYZE
  const expDb = createD1(['202612']);
  const colCount = expDb.sqlite.prepare("PRAGMA table_info('events_202612')").all().length;
  assert.ok(colCount >= 66, `expected full 70-col events_202612 schema, got ${colCount} cols`);
  const insExpEv = expDb.sqlite.prepare(`
    INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, ts, created_at)
    VALUES (?, 'Hy9hdxr5', ?, ?, ?, 'https://x.test/', 'x.test', '/', 'clean', ?, ?)
  `);
  for (let i = 0; i < 400; i++) insExpEv.run(`pv_${i}`, 'pageview', `v${i % 80}`, `s${i % 80}`, 1796100000000 + i * 1000, 1796100000000 + i * 1000);
  for (let i = 0; i < 200; i++) insExpEv.run(`pp_${i}`, 'page_pulse', `v${i % 80}`, `s${i % 80}`, 1796100000000 + i * 1000, 1796100000000 + i * 1000);
  for (let i = 0; i < 120; i++) insExpEv.run(`cv_${i}`, 'ai_judge_use', `v${i % 40}`, `s${i % 40}`, 1796100000000 + i * 1000, 1796100000000 + i * 1000);
  for (let i = 0; i < 80; i++) {
    expDb.sqlite.prepare(
      "INSERT INTO visitor_daily (site_id, day, visitor_id, sessions, pageviews, conversions) VALUES ('Hy9hdxr5', '2026-12-10', ?, 1, 2, 3)",
    ).run(`v${i}`);
  }

  const liveConvSql = `
    SELECT visitor_id, COUNT(*) AS cv
    FROM events_202612
    WHERE site_id = 'Hy9hdxr5' AND ts >= 1796100000000 AND ts < 1796200000000
      AND verdict NOT IN ('bot','crawler')
      AND event NOT IN (${mod.RESERVED_EVENTS_SQL})
    GROUP BY visitor_id
  `;
  const vdConvSql = `
    SELECT visitor_id, SUM(conversions) AS cv
    FROM visitor_daily
    WHERE site_id = 'Hy9hdxr5' AND day >= '2026-12-01' AND day <= '2026-12-15' AND conversions > 0
    GROUP BY visitor_id
  `;
  const fullHybridSegSql = `
    WITH vis_win AS (
      SELECT s.visitor_id, COUNT(*) AS p_sess
      FROM sessions s
      WHERE s.site_id = 'Hy9hdxr5' AND s.verdict NOT IN ('bot','crawler')
        AND s.started_at >= 1796000000000 AND s.started_at < 1796200000000
      GROUP BY s.visitor_id
    ),
    conv_v AS (
      SELECT visitor_id, SUM(cv) AS cv FROM (
        ${vdConvSql}
        UNION ALL
        ${liveConvSql}
      ) GROUP BY visitor_id
    )
    SELECT vw.visitor_id, COALESCE(c.cv, 0) AS cv
    FROM vis_win vw
    LEFT JOIN visitor_profiles vp ON vp.site_id = 'Hy9hdxr5' AND vp.visitor_id = vw.visitor_id
    LEFT JOIN conv_v c ON c.visitor_id = vw.visitor_id
  `;

  for (const stage of ['BEFORE ANALYZE', 'AFTER ANALYZE']) {
    if (stage === 'AFTER ANALYZE') expDb.sqlite.exec('ANALYZE');
    const livePlan = expDb.sqlite.prepare(`EXPLAIN QUERY PLAN ${liveConvSql}`).all().map((r) => r.detail).join(' | ');
    assert.match(livePlan, /COVERING INDEX idx_ev202612_conv/i, `${stage}: live conv_v must use COVERING INDEX idx_ev202612_conv, got: ${livePlan}`);
    assert.doesNotMatch(livePlan, /\bSCAN events_202612\b/i, `${stage}: live conv_v must NEVER full-scan events_202612`);

    const vdPlan = expDb.sqlite.prepare(`EXPLAIN QUERY PLAN ${vdConvSql}`).all().map((r) => r.detail).join(' | ');
    assert.match(vdPlan, /SEARCH visitor_daily USING (?:COVERING )?INDEX/i, `${stage}: visitor_daily conv_v must seek PK index, got: ${vdPlan}`);
    assert.doesNotMatch(vdPlan, /\bSCAN visitor_daily\b/i, `${stage}: visitor_daily conv_v must NEVER full-scan visitor_daily`);

    const segPlan = expDb.sqlite.prepare(`EXPLAIN QUERY PLAN ${fullHybridSegSql}`).all().map((r) => r.detail).join(' | ');
    assert.match(segPlan, /COVERING INDEX idx_ev202612_conv/i, `${stage}: full hybrid segRows must hit COVERING INDEX idx_ev202612_conv, got: ${segPlan}`);
    assert.doesNotMatch(segPlan, /\bSCAN events_202612\b/i, `${stage}: full hybrid segRows must NEVER SCAN events_202612`);
    assert.doesNotMatch(segPlan, /\bSCAN sessions\b/i, `${stage}: full hybrid segRows must NEVER SCAN sessions`);
  }
});

// ============================================================================
// 12. PR #15 Test C: Multi-run & hybrid retention SQL obeys D1 <= 5 compound cap
// ============================================================================
test('12. PR #15 Test C: multi-hole hybrid retentionCohorts & live-run breakdowns strictly obey D1 <= 5 compound SELECT terms', async () => {
  mod.resetPartitionCacheForTests();
  const db = createD1(['202612']);
  const siteId = 'multiHole';
  const now = Date.parse('2026-12-16T12:00:00Z');
  db.sqlite.prepare(
    "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Multi Hole', '[\"mh.example\"]', 'UTC', 'active', ?)",
  ).run(siteId, Date.parse('2026-12-01T00:00:00Z'));

  // Create 15 days of events/sessions, roll all up, then punch 6 non-contiguous holes so
  // conv_v combines 1 visitor_daily arm + 6 live runs + today = 8 UNION ALL arms -> must nest via unionAllBalanced!
  for (let d = 1; d <= 16; d++) {
    const day = `2026-12-${String(d).padStart(2, '0')}`;
    const ts = Date.parse(`${day}T10:00:00Z`);
    db.sqlite.prepare(
      "INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, ts, created_at) VALUES (?, ?, 'pageview', ?, ?, 'https://mh.example/', 'mh.example', '/', 'clean', ?, ?)",
    ).run(`pv_${d}`, siteId, `v${d}`, `s${d}`, ts, ts);
    db.sqlite.prepare(
      "INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, ts, created_at) VALUES (?, ?, 'goal_hit', ?, ?, 'https://mh.example/', 'mh.example', '/', 'clean', ?, ?)",
    ).run(`g_${d}`, siteId, `v${d}`, `s${d}`, ts + 1000, ts + 1000);
    db.sqlite.prepare(
      "INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, pageviews, duration_ms, is_bounce, channel, verdict, started_at, last_active_at) VALUES (?, ?, ?, '/', 1, 10000, 0, 'direct', 'clean', ?, ?)",
    ).run(`s${d}`, siteId, `v${d}`, ts, ts + 10000);
  }
  const pastDays = Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
  await mod.backfillRollups(db, { days: pastDays, siteIds: [siteId], now });

  // Punch 6 non-contiguous unverified days (Dec 2, 4, 6, 8, 10, 12) in visitor_daily
  for (const d of [2, 4, 6, 8, 10, 12]) {
    db.sqlite.prepare('UPDATE visitor_daily SET conversions = 0 WHERE site_id = ? AND day = ?')
      .run(siteId, `2026-12-${String(d).padStart(2, '0')}`);
  }

  db.executedSql.length = 0;
  const p30 = mod.parsePeriod('30d', 'UTC', now);
  const ret = await mod.retentionCohorts(db, siteId, p30);
  const totalConv = ret.segments.reduce((sum, s) => sum + s.conversions, 0);
  assert.equal(totalConv, 16, '8-arm balanced hybrid conv_v must count all 16 conversions without loss');

  for (const sql of db.executedSql) {
    const terms = maxCompoundSelectTerms(sql);
    assert.ok(terms <= 5, `Multi-hole hybrid SQL exceeded D1 max 5 compound terms (got ${terms}):\n${sql.slice(0, 400)}`);
  }
});

// ============================================================================
// 13. PR #15 Test D: /f.js auto-sync on build:sdk & SHA-256 pre-deploy guard
// ============================================================================
test('13. PR #15 Test D: build:sdk auto-syncs workers/console/public/f.js (SHA-256 identical) and verify-console-assets blocks missing/stale/truncated files', () => {
  const repoRoot = path.resolve('.');
  const sdkFjs = path.join(repoRoot, 'sdk/dist/f.js');
  const pubFjs = path.join(repoRoot, 'workers/console/public/f.js');
  const verifyScript = path.join(repoRoot, 'scripts/verify-console-assets.mjs');

  // 1. Run build:sdk and verify-console-assets on real repo
  execFileSync('npm', ['run', 'build:sdk'], { cwd: repoRoot, stdio: 'pipe' });
  execFileSync(process.execPath, [verifyScript], { cwd: repoRoot, stdio: 'pipe' });

  assert.ok(fs.existsSync(sdkFjs), 'sdk/dist/f.js must exist after build:sdk');
  assert.ok(fs.existsSync(pubFjs), 'workers/console/public/f.js must be auto-synced after build:sdk');

  const sdkBuf = fs.readFileSync(sdkFjs);
  const pubBuf = fs.readFileSync(pubFjs);
  assert.ok(pubBuf.length > 5120, `workers/console/public/f.js must be > 5KB, got ${pubBuf.length}B`);
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  assert.equal(sha(pubBuf), sha(sdkBuf), 'workers/console/public/f.js SHA-256 must exactly match sdk/dist/f.js');

  // 2. Verify blocking failure modes in an isolated temp root (missing, truncated, mismatched SHA-256)
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-fjs-guard-'));
  fs.mkdirSync(path.join(sandboxRoot, 'sdk/dist'), { recursive: true });
  fs.mkdirSync(path.join(sandboxRoot, 'workers/console/public'), { recursive: true });
  fs.writeFileSync(path.join(sandboxRoot, 'sdk/dist/f.js'), sdkBuf);
  for (const rel of ['site.html', 'sites.html', 'town-core.js', 'i18n.js']) {
    fs.writeFileSync(path.join(sandboxRoot, 'workers/console/public', rel), 'ok');
  }

  // Case 2a: Missing public/f.js -> must exit non-zero
  const rMissing = spawnSync(process.execPath, [verifyScript, '--root', sandboxRoot], { encoding: 'utf8' });
  assert.notEqual(rMissing.status, 0, 'verify-console-assets must fail when public/f.js is missing');

  // Case 2b: Truncated public/f.js (<= 5KB) -> must exit non-zero
  fs.writeFileSync(path.join(sandboxRoot, 'workers/console/public/f.js'), '// tiny stub');
  const rTiny = spawnSync(process.execPath, [verifyScript, '--root', sandboxRoot], { encoding: 'utf8' });
  assert.notEqual(rTiny.status, 0, 'verify-console-assets must fail when public/f.js is truncated');

  // Case 2c: Stale/mismatched SHA-256 (> 5KB) -> must exit non-zero
  const stale = Buffer.concat([sdkBuf, Buffer.from('\n/* stale */')]);
  fs.writeFileSync(path.join(sandboxRoot, 'workers/console/public/f.js'), stale);
  const rMismatch = spawnSync(process.execPath, [verifyScript, '--root', sandboxRoot], { encoding: 'utf8' });
  assert.notEqual(rMismatch.status, 0, 'verify-console-assets must fail on SHA-256 mismatch');

  // Case 2d: Exact match -> must exit 0
  fs.writeFileSync(path.join(sandboxRoot, 'workers/console/public/f.js'), sdkBuf);
  const rOk = spawnSync(process.execPath, [verifyScript, '--root', sandboxRoot], { encoding: 'utf8' });
  assert.equal(rOk.status, 0, `verify-console-assets must pass on exact match, stderr=${rOk.stderr}`);

  // 3. Verify wrangler.toml build gate and .gitignore policy
  const wranglerToml = fs.readFileSync(path.join(repoRoot, 'workers/console/wrangler.toml'), 'utf8');
  assert.match(wranglerToml, /\[build\][\s\S]*verify:console-assets/, 'workers/console/wrangler.toml must run verify:console-assets in [build]');
  const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8');
  assert.match(gitignore, /^workers\/console\/public\/f\.js$/m, '.gitignore must keep workers/console/public/f.js ignored');
});

// ============================================================================
// 14. PR #15 P1-1: 90d / this_year sparse conversions stay <= 100 binds,
//     preserve real revenue, and narrow catch never swallows non-table errors
// ============================================================================
test('14. PR #15 P1-1: 90d & this_year sparse verified conversions stay well under D1 100-bind limit, preserve revenue, and narrow catch rethrows non-table errors', async () => {
  mod.resetPartitionCacheForTests();
  const db = createD1(['202605', '202606', '202608', '202609', '202610', '202611', '202612']);
  const siteId = 'sparseSite';
  const now = Date.parse('2026-12-16T12:00:00Z');
  db.sqlite.prepare(
    "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Sparse SaaS', '[\"sparse.example\"]', 'UTC', 'active', ?)",
  ).run(siteId, Date.parse('2026-01-01T00:00:00Z'));

  // Seed 229 continuous verified days (2026-05-01..2026-12-15) with sparse conversions
  // every 2nd day in the last 90d (45 non-adjacent days!) and every 3rd day across
  // May..Sep (total >90 non-adjacent conversion days!). Previously this generated 174+
  // SQL bind variables and crashed D1 or silently zeroed out $250 revenue!
  const insRoll = db.sqlite.prepare(
    'INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, conversions, rollup_version) VALUES (?, ?, 5, 1, 1, 5, ?, 3)',
  );
  const insVd = db.sqlite.prepare(
    'INSERT INTO visitor_daily (site_id, day, visitor_id, sessions, pageviews, conversions) VALUES (?, ?, ?, 1, 1, ?)',
  );
  const insSess = db.sqlite.prepare(
    "INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, pageviews, duration_ms, is_bounce, channel, verdict, started_at, last_active_at) VALUES (?, ?, ?, '/', 1, 10000, 0, 'organic_search', 'clean', ?, ?)",
  );

  // Single active period visitor on Dec 14 with $250 real revenue + sparse conversions across the year
  const dec14Ts = Date.parse('2026-12-14T10:00:00Z');
  db.sqlite.prepare(
    "INSERT INTO visitor_profiles (site_id, visitor_id, first_seen, last_seen, events_count, sessions_count, verdict) VALUES (?, 'v_buyer', ?, ?, 1, 1, 'clean')",
  ).run(siteId, dec14Ts, dec14Ts);
  insSess.run('s_buyer', siteId, 'v_buyer', dec14Ts, dec14Ts + 10000);
  db.sqlite.prepare(
    "INSERT INTO revenue_events (site_id, order_id, visitor_id, amount, amount_usd, currency, source, ts, created_at) VALUES (?, 'ord_250', 'v_buyer', 250, 250, 'USD', 'stripe', ?, ?)",
  ).run(siteId, dec14Ts, dec14Ts);

  const startMs = Date.parse('2026-05-01T00:00:00Z');
  const endMs = Date.parse('2026-12-15T00:00:00Z');
  const sep17Ms = Date.parse('2026-09-17T00:00:00Z');
  let expected90dConv = 0;
  let expectedYearConv = 0;
  let dayIdx = 0;
  for (let ms = startMs; ms <= endMs; ms += 86_400_000, dayIdx++) {
    const day = new Date(ms).toISOString().slice(0, 10);
    const hasConv = ms >= sep17Ms ? (dayIdx % 2 === 0) : (dayIdx % 3 === 0);
    const conv = hasConv ? 1 : 0;
    insRoll.run(siteId, day, conv);
    if (conv > 0) {
      insVd.run(siteId, day, 'v_buyer', conv);
      expectedYearConv += conv;
      if (ms >= sep17Ms) expected90dConv += conv;
    }
  }
  assert.ok(expected90dConv >= 41, `fixture must have >=41 non-adjacent conversion days in 90d, got ${expected90dConv}`);
  assert.ok(expectedYearConv >= 77, `fixture must have >=77 non-adjacent conversion days in this_year, got ${expectedYearConv}`);

  // 14a. 90d sparse verified query under strict D1 maxBinds=100 guard
  db.executedCalls.length = 0;
  const ret90 = await mod.retentionCohorts(db, siteId, mod.parsePeriod('90d', 'UTC', now));
  const seg90New = ret90.segments.find((s) => s.segment === 'new');
  assert.equal(seg90New.conversions, expected90dConv, '90d sparse conversions must match exact verified count');
  assert.equal(seg90New.revenue_usd, 250, '90d sparse query must NEVER silently zero $250 real revenue');
  const maxBinds90 = Math.max(...db.executedCalls.map((c) => c.params.length));
  assert.ok(maxBinds90 <= 25, `90d verified sparse query should collapse into 1 range with <=25 binds, got ${maxBinds90}`);

  // 14b. this_year sparse verified query (77+ non-adjacent days) under strict D1 maxBinds=100 guard
  db.executedCalls.length = 0;
  const retYear = await mod.retentionCohorts(db, siteId, mod.parsePeriod('this_year', 'UTC', now));
  const segYearNew = retYear.segments.find((s) => s.segment === 'new');
  assert.equal(segYearNew.conversions, expectedYearConv, 'this_year sparse conversions must match exact verified count');
  assert.equal(segYearNew.revenue_usd, 250, 'this_year sparse query must preserve $250 real revenue');
  const maxBindsYear = Math.max(...db.executedCalls.map((c) => c.params.length));
  assert.ok(maxBindsYear <= 25, `this_year verified sparse query should collapse into 1 range with <=25 binds, got ${maxBindsYear}`);

  // 14c. Narrow catch in retentionCohorts: non-table error MUST be rethrown (never swallowed to $0 revenue!)
  const overloadDb = {
    prepare(sql) {
      const inner = db.prepare(sql);
      const wrap = (stmt) => ({
        bind(...args) { return wrap(stmt.bind(...args)); },
        first(c) { return stmt.first(c); },
        run() { return stmt.run(); },
        async all() {
          if (/FROM\s+revenue_events/i.test(sql)) {
            throw new Error('D1_ERROR: database overloaded');
          }
          return stmt.all();
        },
      });
      return wrap(inner);
    },
  };
  await assert.rejects(
    () => mod.retentionCohorts(overloadDb, siteId, mod.parsePeriod('90d', 'UTC', now)),
    /database overloaded/,
    'retentionCohorts must rethrow D1 overload errors instead of swallowing them to $0 revenue',
  );

  // Genuine missing revenue_events table (pre-0023) still degrades gracefully
  const noRevDb = createD1(['202612']);
  noRevDb.sqlite.exec('DROP TABLE revenue_events');
  noRevDb.sqlite.prepare(
    "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES ('pre23', 'admin', 'Pre23', '[\"p.example\"]', 'UTC', 'active', ?)",
  ).run(dec14Ts - 86_400_000);
  noRevDb.sqlite.prepare(
    "INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, pageviews, duration_ms, is_bounce, channel, verdict, started_at, last_active_at) VALUES ('sp1', 'pre23', 'vp1', '/', 1, 5000, 0, 'direct', 'clean', ?, ?)",
  ).run(dec14Ts, dec14Ts + 5000);
  const pre23Ret = await mod.retentionCohorts(noRevDb, 'pre23', mod.parsePeriod('7d', 'UTC', now));
  assert.equal(pre23Ret.segments.find((s) => s.segment === 'new').visitors, 1, 'pre-0023 DB without revenue_events still succeeds');
});

// ============================================================================
// 15. PR #15 P1-2: growth(30d) uses contiguous live runs + SQL GROUP BY
//     (never bridges rolled Dec 1..15 and never truncates today via LIMIT 25000)
// ============================================================================
test('15. PR #15 P1-2: growth(30d) splits contiguous runs, aggregates in SQL without LIMIT 25000, skips rolled Dec 1..15, and preserves today', async () => {
  mod.resetPartitionCacheForTests();
  const db = createD1(['202611', '202612']);
  const siteId = 'Hy9hdxr5';
  const now = Date.parse('2026-12-16T12:00:00Z');
  db.sqlite.prepare(
    "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Krillion', '[\"unlimited-krillion.com\"]', 'UTC', 'active', ?)",
  ).run(siteId, Date.parse('2026-12-01T14:38:00Z'));

  const insRollSrc = db.sqlite.prepare(
    'INSERT INTO rollup_source_daily (site_id, day, source, medium, campaign, pv, uv, sessions, pv_clean, uv_clean) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insSess = db.sqlite.prepare(
    "INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, pageviews, duration_ms, is_bounce, source, channel, verdict, started_at, last_active_at) VALUES (?, ?, ?, '/', ?, 15000, 0, ?, 'organic_search', 'clean', ?, ?)",
  );

  // Seed Dec 1..Dec 15 in BOTH rollup_source_daily AND raw sessions (simulating busy site history)
  for (let d = 1; d <= 15; d++) {
    const day = `2026-12-${String(d).padStart(2, '0')}`;
    const ts = Date.parse(`${day}T10:00:00Z`);
    insRollSrc.run(siteId, day, 'google.com', '', '', 20, 10, 10, 20, 10);
    for (let k = 0; k < 10; k++) {
      insSess.run(`s_${d}_${k}`, siteId, `v_${d}_${k}`, 2, 'google.com', ts + k * 1000, ts + k * 1000 + 15000);
    }
  }
  // Seed today (Dec 16) ONLY in raw sessions (google.com: 3 visitors / 9 pv; direct: 2 visitors / 4 pv)
  const dec16Ts = Date.parse('2026-12-16T08:00:00Z');
  for (let k = 0; k < 3; k++) {
    insSess.run(`s16_g_${k}`, siteId, `v16_g_${k}`, 3, 'google.com', dec16Ts + k * 1000, dec16Ts + k * 1000 + 15000);
  }
  for (let k = 0; k < 2; k++) {
    insSess.run(`s16_d_${k}`, siteId, `v16_d_${k}`, 2, null, dec16Ts + 5000 + k * 1000, dec16Ts + 20000);
  }

  const dec1Start = Date.parse('2026-12-01T00:00:00Z');
  const dec16Start = Date.parse('2026-12-16T00:00:00Z');

  // 15a. 30d period range on 16-day-old site: MUST NOT scan rolled Dec 1..15, MUST use SQL GROUP BY, MUST preserve today!
  db.executedCalls.length = 0;
  const g30 = await mod.growth(db, siteId, mod.parsePeriod('30d', 'UTC', now), { range: 'period' });
  const google = g30.channels.find((c) => c.key === 'google.com');
  const direct = g30.channels.find((c) => c.key === 'Direct');
  assert.ok(google, 'google.com channel must be present');
  assert.ok(direct, 'Direct channel must be present');
  const todayIdx = g30.days.indexOf('2026-12-16');
  assert.ok(todayIdx >= 0, 'today must be in growth days');
  assert.equal(google.uv[todayIdx], 3, 'today google.com UV must not be truncated to 0');
  assert.equal(google.pv[todayIdx], 9, 'today google.com PV must match exact live sessions');
  assert.equal(direct.uv[todayIdx], 2, 'today Direct UV must match exact live sessions');
  assert.equal(direct.pv[todayIdx], 4, 'today Direct PV must match exact live sessions');
  assert.equal(google.total_uv, 15 * 10 + 3, 'total google.com UV must sum Dec 1..15 rollup + Dec 16 live');

  // Inspect sessions queries executed by growth()
  const sessCalls = db.executedCalls.filter((c) => /\bFROM\s+sessions\b/i.test(c.sql) && /started_at\s*>=\s*\?/i.test(c.sql));
  assert.ok(sessCalls.length > 0, 'growth must query live sessions for today');
  for (const c of sessCalls) {
    assert.doesNotMatch(c.sql, /\bLIMIT\s+25000\b/i, 'growth live fallback must NOT use raw LIMIT 25000');
    assert.match(c.sql, /\bGROUP\s+BY\b/i, 'growth live fallback must aggregate in SQL with GROUP BY');
  }
  for (const w of extractEventScanWindows(sessCalls, 'sessions')) {
    assert.ok(
      w.endTs <= dec1Start || w.startTs >= dec16Start,
      `growth(30d) illegally scanned rolled-up Dec 1..15 in sessions: [${new Date(w.startTs).toISOString()}, ${new Date(w.endTs).toISOString()})`,
    );
  }

  // 15b. Mid-range hole (Dec 10 missing from rollup_source_daily): scans ONLY Dec 10 and Dec 16, never Dec 1..9 or Dec 11..15
  db.sqlite.prepare("DELETE FROM rollup_source_daily WHERE site_id = ? AND day = '2026-12-10'").run(siteId);
  const dec10Start = Date.parse('2026-12-10T00:00:00Z');
  const dec11Start = Date.parse('2026-12-11T00:00:00Z');
  db.executedCalls.length = 0;
  const gHole = await mod.growth(db, siteId, mod.parsePeriod('30d', 'UTC', now), { range: 'period' });
  const googleHole = gHole.channels.find((c) => c.key === 'google.com');
  assert.equal(googleHole.total_uv, 15 * 10 + 3, 'mid-hole growth(30d) must recover Dec 10 from live sessions with exact parity');
  const holeSessCalls = db.executedCalls.filter((c) => /\bFROM\s+sessions\b/i.test(c.sql) && /started_at\s*>=\s*\?/i.test(c.sql));
  for (const w of extractEventScanWindows(holeSessCalls, 'sessions')) {
    assert.equal(w.startTs < dec10Start && w.endTs > dec1Start, false, 'mid-hole growth must not scan rolled Dec 1..9');
    assert.equal(w.startTs < dec16Start && w.endTs > dec11Start, false, 'mid-hole growth must not scan rolled Dec 11..15');
  }
});

// ============================================================================
// 16. PR #15 P2-3: Asia/Shanghai (UTC+8) cross-month boundary parity &
//     pure pre-creation empty liveRuns safety
// ============================================================================
test('16. PR #15 P2-3: Asia/Shanghai UTC+8 cross-month boundary (events_202611 + events_202612) matches raw 100% & pure pre-creation empty liveRuns is safe', async () => {
  mod.resetPartitionCacheForTests();
  const db = createD1(['202611', '202612']);
  const siteId = 'shSite';
  // 2026-12-16 09:00 UTC = 2026-12-16 17:00 Asia/Shanghai
  const now = Date.parse('2026-12-16T09:00:00Z');
  // Created 2026-12-01 00:00 Asia/Shanghai = 2026-11-30 16:00:00Z
  const createdAt = Date.parse('2026-11-30T16:00:00Z');
  db.sqlite.prepare(
    "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Shanghai Site', '[\"sh.example\"]', 'Asia/Shanghai', 'active', ?)",
  ).run(siteId, createdAt);

  // Event 1: 2026-11-30 17:30Z = 2026-12-01 01:30 CST -> lives in events_202611!
  const tsNov = Date.parse('2026-11-30T17:30:00Z');
  db.sqlite.prepare(
    "INSERT INTO events_202611 (eid, site_id, event, visitor_id, session_id, url, hostname, path, country, browser, verdict, ts, created_at) VALUES ('ev_nov_pv', ?, 'pageview', 'v_sh1', 's_sh1', 'https://sh.example/cn', 'sh.example', '/cn', 'CN', 'Chrome', 'clean', ?, ?)",
  ).run(siteId, tsNov, tsNov);
  db.sqlite.prepare(
    "INSERT INTO events_202611 (eid, site_id, event, visitor_id, session_id, url, hostname, path, country, browser, verdict, revenue_usd, ts, created_at) VALUES ('ev_nov_g', ?, 'buy_pro', 'v_sh1', 's_sh1', 'https://sh.example/cn', 'sh.example', '/cn', 'CN', 'Chrome', 'clean', 12, ?, ?)",
  ).run(siteId, tsNov + 2000, tsNov + 2000);
  db.sqlite.prepare(
    "INSERT INTO sessions (session_id, site_id, visitor_id, entry_host, entry_page, pageviews, duration_ms, had_interaction, had_pointer, is_bounce, source, channel, verdict, started_at, last_active_at) VALUES ('s_sh1', ?, 'v_sh1', 'sh.example', '/cn', 1, 15000, 1, 1, 0, 'baidu.com', 'organic_search', 'clean', ?, ?)",
  ).run(siteId, tsNov, tsNov + 15000);
  db.sqlite.prepare(
    "INSERT INTO visitor_profiles (site_id, visitor_id, first_seen, last_seen, events_count, sessions_count, verdict) VALUES (?, 'v_sh1', ?, ?, 2, 1, 'clean')",
  ).run(siteId, tsNov, tsNov + 2000);

  // Events on Dec 1 10:00 CST (events_202612) through Dec 16 10:00 CST (events_202612)
  for (let d = 1; d <= 16; d++) {
    const day = `2026-12-${String(d).padStart(2, '0')}`;
    const ts = Date.parse(`${day}T02:00:00Z`); // 10:00 CST
    db.sqlite.prepare(
      "INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, country, browser, verdict, ts, created_at) VALUES (?, ?, 'pageview', ?, ?, 'https://sh.example/', 'sh.example', '/', 'CN', 'Safari', 'clean', ?, ?)",
    ).run(`ev_dec_pv_${d}`, siteId, `v_sh_${d}`, `s_sh_${d}`, ts, ts);
    if (d === 1 || d === 16) {
      db.sqlite.prepare(
        "INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, country, browser, verdict, revenue_usd, ts, created_at) VALUES (?, ?, 'buy_pro', ?, ?, 'https://sh.example/', 'sh.example', '/', 'CN', 'Safari', 'clean', 10, ?, ?)",
      ).run(`ev_dec_g_${d}`, siteId, `v_sh_${d}`, `s_sh_${d}`, ts + 1000, ts + 1000);
    }
    db.sqlite.prepare(
      "INSERT INTO sessions (session_id, site_id, visitor_id, entry_host, entry_page, pageviews, duration_ms, had_interaction, had_pointer, is_bounce, source, channel, verdict, started_at, last_active_at) VALUES (?, ?, ?, 'sh.example', '/', 1, 10000, 1, 1, 0, 'google.com', 'organic_search', 'clean', ?, ?)",
    ).run(`s_sh_${d}`, siteId, `v_sh_${d}`, ts, ts + 10000);
    db.sqlite.prepare(
      "INSERT INTO visitor_profiles (site_id, visitor_id, first_seen, last_seen, events_count, sessions_count, verdict) VALUES (?, ?, ?, ?, 1, 1, 'clean')",
    ).run(siteId, `v_sh_${d}`, ts, ts + 10000);
  }

  const p30Sh = mod.parsePeriod('30d', 'Asia/Shanghai', now);
  const rawGoal = await mod.breakdown(db, siteId, 'goal', p30Sh);
  const rawCtry = await mod.breakdown(db, siteId, 'country', p30Sh);
  const rawRet = await mod.retentionCohorts(db, siteId, p30Sh);

  // Roll up Dec 1..Dec 15 in Asia/Shanghai (Dec 1 CST bridges events_202611 + events_202612!)
  const pastDays = Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
  await mod.backfillRollups(db, { days: pastDays, siteIds: [siteId], now });

  // Dec 1 CST rollup must include BOTH the 2026-11-30T17:30Z event AND the 2026-12-01T02:00Z event!
  const dec1Roll = db.sqlite.prepare("SELECT pv, conversions FROM rollup_site_daily WHERE site_id = ? AND day = '2026-12-01'").get(siteId);
  assert.equal(dec1Roll.pv, 2, 'Dec 1 CST rollup must include both Nov 30 17:30Z (events_202611) and Dec 1 02:00Z (events_202612)');
  assert.equal(dec1Roll.conversions, 2, 'Dec 1 CST conversions must include both cross-month events');

  const dec1CstStart = Date.parse('2026-11-30T16:00:00Z');
  const dec16CstStart = Date.parse('2026-12-15T16:00:00Z');
  db.executedCalls.length = 0;
  const hybGoal = await mod.breakdown(db, siteId, 'goal', p30Sh);
  const hybCtry = await mod.breakdown(db, siteId, 'country', p30Sh);
  const hybRet = await mod.retentionCohorts(db, siteId, p30Sh);

  assert.deepEqual(normBreakdown(hybGoal), normBreakdown(rawGoal), 'Asia/Shanghai 30d goal breakdown must match raw 100% across month boundary');
  assert.deepEqual(normBreakdown(hybCtry), normBreakdown(rawCtry), 'Asia/Shanghai 30d country breakdown must match raw 100% across month boundary');
  assert.deepEqual(hybRet, rawRet, 'Asia/Shanghai 30d retentionCohorts must match raw 100% across month boundary');

  for (const w of extractEventScanWindows(db.executedCalls, 'events_202612')) {
    assert.ok(
      w.endTs <= dec1CstStart || w.startTs >= dec16CstStart,
      `Asia/Shanghai 30d must never scan rolled Dec 1..15 CST in events_202612: [${new Date(w.startTs).toISOString()}, ${new Date(w.endTs).toISOString()})`,
    );
  }

  // Pure pre-creation window (Nov 10..Nov 20 for a site created Dec 1): liveRuns pruned to [] -> clean empty results, 0 errors!
  const pPre = mod.parsePeriod('2026-11-10..2026-11-20', 'Asia/Shanghai', now);
  db.executedCalls.length = 0;
  const preRuns = await mod.resolveContiguousLiveRuns(db, siteId, mod.recentPastSpans(pPre, pPre.start, pPre.end), null);
  assert.equal(preRuns.length, 0, 'pure pre-creation window must prune to empty liveRuns []');
  const prePage = await mod.breakdown(db, siteId, 'page', pPre);
  const preGoal = await mod.breakdown(db, siteId, 'goal', pPre);
  const preTs = await mod.timeseries(db, siteId, 'pv', pPre, 'day');
  const preGrowth = await mod.growth(db, siteId, pPre, { range: 'period' });
  const preRet = await mod.retentionCohorts(db, siteId, pPre);
  assert.equal(prePage.rows.length, 0);
  assert.equal(preGoal.rows.length, 0);
  assert.ok(Array.isArray(preTs.points) && preTs.points.every((pt) => (pt.value ?? 0) === 0));
  assert.equal(preGrowth.channels.length, 0);
  assert.equal(preRet.cohorts.length, 0);
  assert.equal(extractEventScanWindows(db.executedCalls, 'events_202612').length, 0, 'pure pre-creation window must never scan events_202612');
});

// ============================================================================
// 17. PR #15 P1-3: ensurePartitionSchema idempotent idx_ev202612_conv + 6h fail
//     cooldown & backfillVisitorDailyConvOnce DESC order + 2-column tuple cursor
// ============================================================================
test('17. PR #15 P1-3: ensurePartitionSchema creates idx_ev202612_conv with 6h fail cooldown & backfillVisitorDailyConvOnce backfills newest days first with strict tuple cursor', async () => {
  mod.resetPartitionCacheForTests();
  const db = createD1(['202610', '202611', '202612']);

  // 17a. Pre-PR #15 partition missing idx_ev202612_conv -> ensurePartitionSchema creates it idempotently
  db.sqlite.exec('DROP INDEX IF EXISTS idx_ev202612_conv');
  assert.equal(
    db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_ev202612_conv'").get(),
    undefined,
  );
  const t0 = Date.parse('2026-12-15T12:00:00Z');
  await mod.ensurePartitionSchema({ DB: db }, new Set(['events_202612']), { now: t0 });
  assert.equal(
    db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_ev202612_conv'").get()?.name,
    'idx_ev202612_conv',
    'ensurePartitionSchema must idempotently create idx_ev202612_conv on existing partitions',
  );

  // 17b. Failure cooldown: timeout on idx_ev202612_conv triggers 6h per-partition cooldown, then succeeds after 6h
  db.sqlite.exec('DROP INDEX IF EXISTS idx_ev202612_conv');
  let failConvOnce = true;
  let createCalls = 0;
  const wrappedDb = {
    prepare(sql) {
      const inner = db.prepare(sql);
      const wrap = (stmt) => ({
        bind(...args) { return wrap(stmt.bind(...args)); },
        all() { return stmt.all(); },
        first(c) { return stmt.first(c); },
        async run() {
          if (/CREATE\s+(?:UNIQUE\s+)?INDEX/i.test(sql) && sql.includes('idx_ev202612_conv')) {
            createCalls++;
            if (failConvOnce) {
              failConvOnce = false;
              throw new Error('simulated D1 timeout building idx_ev202612_conv');
            }
          }
          return stmt.run();
        },
      });
      return wrap(inner);
    },
  };
  await mod.ensurePartitionSchema({ DB: wrappedDb }, new Set(['events_202612']), { now: t0 });
  assert.equal(createCalls, 1);
  // 1 hour later: still inside 6h cooldown -> 0 attempts!
  createCalls = 0;
  await mod.ensurePartitionSchema({ DB: wrappedDb }, new Set(['events_202612']), { now: t0 + 3_600_000 });
  assert.equal(createCalls, 0, 'within 6h cooldown, ensurePartitionSchema must skip retrying failed partition');
  // 6h + 1s later: cooldown expired -> retries and succeeds!
  await mod.ensurePartitionSchema({ DB: wrappedDb }, new Set(['events_202612']), { now: t0 + mod.INDEX_FAIL_COOLDOWN_MS + 1000 });
  assert.equal(createCalls, 1, 'after 6h cooldown expires, ensurePartitionSchema retries and creates idx_ev202612_conv');
  assert.equal(
    db.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_ev202612_conv'").get()?.name,
    'idx_ev202612_conv',
  );

  // 17c. backfillVisitorDailyConvOnce: newest-day-first DESC order + strict 2-col tuple cursor for variable-length site_ids
  const sites = [
    { id: 'a', name: 'Short A' },
    { id: 'a_long', name: 'Long A' },
    { id: 'Hy9hdxr5', name: 'Krillion' },
  ];
  for (const s of sites) {
    db.sqlite.prepare(
      "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', ?, '[\"x.example\"]', 'UTC', 'active', ?)",
    ).run(s.id, s.name, Date.parse('2026-10-01T00:00:00Z'));
  }

  const testDays = ['2026-10-05', '2026-11-05', '2026-12-14', '2026-12-15'];
  for (const s of sites) {
    for (const day of testDays) {
      const m = day.slice(0, 4) + day.slice(5, 7);
      const ts = Date.parse(`${day}T10:00:00Z`);
      db.sqlite.prepare(
        `INSERT INTO events_${m} (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, ts, created_at) VALUES (?, ?, 'goal_x', ?, ?, 'https://x.example/', 'x.example', '/', 'clean', ?, ?)`,
      ).run(`ev_${s.id}_${day}`, s.id, `v_${s.id}_${day}`, `s_${s.id}_${day}`, ts, ts);
      db.sqlite.prepare(
        'INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, conversions, rollup_version) VALUES (?, ?, 1, 1, 1, 1, 1, 3)',
      ).run(s.id, day);
    }
  }

  // Batch 1 (budget=3): MUST process newest day 2026-12-15 across all 3 sites FIRST (Hy9hdxr5 NOT starved behind 'a' 2026-10-05!)
  const r1 = await mod.backfillVisitorDailyConvOnce({ DB: db, BLOCKLIST: makeKv() }, { maxDays: 3 });
  assert.equal(r1.processed, 3);
  assert.equal(r1.done, false);
  const doneAfter1 = db.sqlite.prepare('SELECT day, site_id FROM visitor_daily WHERE conversions > 0 ORDER BY day DESC, site_id ASC').all();
  assert.deepEqual(
    doneAfter1.map((r) => `${r.day}|${r.site_id}`),
    ['2026-12-15|Hy9hdxr5', '2026-12-15|a', '2026-12-15|a_long'],
    'first backfill batch must prioritize newest day (2026-12-15) including Hy9hdxr5',
  );
  const curRow = db.sqlite.prepare("SELECT value FROM instance_settings WHERE key = 'vd_conv_cursor_v1'").get();
  assert.deepEqual(JSON.parse(curRow.value), { day: '2026-12-15', site_id: 'a_long' }, 'cursor must be strict 2-col JSON tuple');

  // Drain remaining batches (total 12 site-days across 3 variable-length site_ids): 0 skipped, completes cleanly
  let guard = 0;
  let lastRes = r1;
  while (!lastRes.done && guard < 10) {
    lastRes = await mod.backfillVisitorDailyConvOnce({ DB: db, BLOCKLIST: makeKv() }, { maxDays: 3 });
    guard++;
  }
  assert.equal(lastRes.done, true, 'backfillVisitorDailyConvOnce must finish cleanly without infinite loop');
  const totalVdConv = db.sqlite.prepare('SELECT COUNT(*) AS n FROM visitor_daily WHERE conversions = 1').get().n;
  assert.equal(totalVdConv, 12, 'all 12 (site_id, day) rows across variable-length site_ids must be backfilled');
  assert.equal(
    db.sqlite.prepare("SELECT value FROM instance_settings WHERE key = 'vd_conv_backfilled_v1'").get()?.value,
    '1',
  );

  // Targeted single-site backfill (opts.siteId) backfills ONLY Hy9hdxr5 without altering global flag
  db.sqlite.prepare("UPDATE visitor_daily SET conversions = 0 WHERE site_id IN ('Hy9hdxr5', 'a')").run();
  db.sqlite.prepare("DELETE FROM instance_settings WHERE key IN ('vd_conv_backfilled_v1', 'vd_conv_cursor_v1')").run();
  const targeted = await mod.backfillVisitorDailyConvOnce({ DB: db, BLOCKLIST: makeKv() }, { siteId: 'Hy9hdxr5', maxDays: 10 });
  assert.equal(targeted.processed, 4, 'targeted backfill must fill all 4 Hy9hdxr5 days');
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM visitor_daily WHERE site_id = 'Hy9hdxr5' AND conversions = 1").get().n, 4);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM visitor_daily WHERE site_id = 'a' AND conversions = 1").get().n, 0, 'targeted backfill must not touch other sites');
  assert.equal(db.sqlite.prepare("SELECT value FROM instance_settings WHERE key = 'vd_conv_backfilled_v1'").get(), undefined, 'targeted backfill must not mutate global flag');
});

// ============================================================================
// 18. PR #16 Fix 1: growth(30d) hybrid crawler rollup + zero rolled-up scan +
//     hole/closed/>31d partial-v3 guard + 70-col pre/post-ANALYZE EXPLAIN
// ============================================================================
test('18. PR #16 Fix 1: growth(30d) crawlers use v3 rollup_dim_daily + indexed 2-arm live tail with 100% raw parity and 0 rolled-up scans', async () => {
  mod.resetPartitionCacheForTests();
  const db = createD1(['202610', '202611', '202612']);
  const siteId = 'growCr';
  const now = Date.parse('2026-12-16T12:00:00Z');
  db.sqlite.prepare(
    "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Growth Crawler', '[\"gc.example\"]', 'UTC', 'active', ?)",
  ).run(siteId, Date.parse('2026-12-01T00:00:00Z'));

  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202612
      (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_category, ts, created_at)
    VALUES (?, ?, ?, ?, ?, 'https://gc.example/', 'gc.example', '/', ?, ?, ?, ?)
  `);
  const insSess = db.sqlite.prepare(`
    INSERT INTO sessions
      (session_id, site_id, visitor_id, entry_page, source, pageviews, duration_ms, is_bounce, channel, verdict, started_at, last_active_at)
    VALUES (?, ?, ?, '/', 'google.com', 1, 12000, 0, 'organic_search', 'clean', ?, ?)
  `);

  // Seed clean traffic across Dec 1..16 + diverse crawler pageviews:
  //   - ai_scraper (bot_category != '' with verdict='bot'): Dec 2 (x2), Dec 8 (x1), Dec 10 (x3), Dec 16 (x2) -> total 8, first_day 2026-12-02
  //   - search (bot_category='search' AND verdict='crawler' overlap test!): Dec 3 (x1), Dec 10 (x2), Dec 16 (x1) -> total 4, first_day 2026-12-03
  //   - crawler (verdict='crawler' with NULL/'' bot_category): Dec 5 (x2), Dec 16 (x1) -> total 3, first_day 2026-12-05
  //   - non-pageview page_leave with verdict='crawler' on Dec 16 -> excluded so live & rollup_dim_daily match 100%
  let seq = 1;
  for (let d = 1; d <= 16; d++) {
    const day = `2026-12-${String(d).padStart(2, '0')}`;
    const ts = Date.parse(`${day}T09:00:00Z`);
    insEv.run(`pv_${seq++}`, siteId, 'pageview', `v_${d}`, `s_${d}`, 'clean', null, ts, ts);
    insSess.run(`s_${d}`, siteId, `v_${d}`, ts, ts + 12000);
  }
  const addCrawler = (day, count, verdict, botCat, event = 'pageview') => {
    for (let i = 0; i < count; i++) {
      const ts = Date.parse(`${day}T10:${String(i).padStart(2, '0')}:00Z`);
      insEv.run(`cr_${seq++}`, siteId, event, `bot_${seq}`, `bs_${seq}`, verdict, botCat, ts, ts);
    }
  };
  addCrawler('2026-12-02', 2, 'bot', 'ai_scraper');
  addCrawler('2026-12-08', 1, 'bot', 'ai_scraper');
  addCrawler('2026-12-10', 3, 'bot', 'ai_scraper');
  addCrawler('2026-12-16', 2, 'bot', 'ai_scraper');
  addCrawler('2026-12-03', 1, 'crawler', 'search');
  addCrawler('2026-12-10', 2, 'crawler', 'search'); // both bot_category AND verdict='crawler' -> must NOT double-count!
  addCrawler('2026-12-16', 1, 'crawler', 'search');
  addCrawler('2026-12-05', 2, 'crawler', null);
  addCrawler('2026-12-16', 1, 'crawler', '');
  addCrawler('2026-12-16', 4, 'crawler', null, 'page_leave'); // non-pageview ignored

  // Also seed an edge-agent crawler row to verify rollup_edge_agent_daily merge stays intact
  db.sqlite.prepare(
    "INSERT INTO rollup_edge_agent_daily (site_id, day, user_agent, requests) VALUES (?, '2026-12-04', 'Mozilla/5.0 AppleWebKit/537.36 (compatible; GPTBot/1.2)', 7)",
  ).run(siteId);

  // 18a. Raw baseline before rollups exist
  const p30 = mod.parsePeriod('30d', 'UTC', now);
  db.executedCalls.length = 0;
  const rawRes = await mod.growth(db, siteId, p30, { range: 'period', metric: 'uv', mode: 'daily' });
  const rawCrawlers = rawRes.crawlers;
  assert.deepEqual(
    rawCrawlers.map((c) => [c.name, c.first_day, c.hits]),
    [
      ['ai_scraper', '2026-12-02', 8],
      ['search', '2026-12-03', 4],
      ['GPTBot', '2026-12-04', 7],
      ['crawler', '2026-12-05', 3],
    ],
    'raw indexed 2-arm baseline must match exact crawler counts and first_day without Arm1/Arm2 double-counting',
  );

  // 18b. Backfill v3 rollups for Dec 1..15 and run hybrid growth(30d)
  const pastDays = Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
  await mod.backfillRollups(db, { days: pastDays, siteIds: [siteId], now });

  db.executedCalls.length = 0;
  const hybRes = await mod.growth(db, siteId, p30, { range: 'period', metric: 'uv', mode: 'daily' });
  assert.deepEqual(hybRes.crawlers, rawCrawlers, 'hybrid growth(30d) crawlers must match raw baseline 100%');
  assert.deepEqual(hybRes.order_of_arrival, rawRes.order_of_arrival, 'hybrid order_of_arrival must match raw baseline 100%');

  const dec1Start = Date.parse('2026-12-01T00:00:00Z');
  const dec15End = Date.parse('2026-12-16T00:00:00Z');
  const ev12Calls = db.executedCalls.filter((c) => /FROM events_202612\b/i.test(c.sql));
  assert.equal(ev12Calls.length, 1, `hybrid growth(30d) should query events_202612 once (for today Dec 16 only), got ${ev12Calls.length}`);
  assert.equal(ev12Calls[0].params.length, 6, '2-arm crawler query must bind exactly 6 params');
  assert.ok(ev12Calls[0].params[1] >= dec15End, `events_202612 crawler scan must NOT touch rolled-up Dec 1..15 (got startTs=${new Date(ev12Calls[0].params[1]).toISOString()})`);
  for (const call of db.executedCalls) {
    assert.ok(call.params.length <= 100, `D1 100-bind cap exceeded: ${call.params.length}`);
    assert.ok(maxCompoundSelectTerms(call.sql) <= 5, `D1 5-term compound cap exceeded: ${maxCompoundSelectTerms(call.sql)}`);
  }

  // 18c. Closed historical range (Dec 1..15, excluding today): ZERO events_202612 queries!
  const pClosed = mod.parsePeriod('2026-12-01..2026-12-15', 'UTC', now);
  db.executedCalls.length = 0;
  const closedRes = await mod.growth(db, siteId, pClosed, { range: 'period', metric: 'uv', mode: 'daily' });
  const closedEv12 = db.executedCalls.filter((c) => /FROM events_202612\b/i.test(c.sql));
  assert.equal(closedEv12.length, 0, 'closed v3 historical growth range must execute 0 events_202612 queries');
  assert.deepEqual(
    closedRes.crawlers.map((c) => [c.name, c.first_day, c.hits]),
    [
      ['ai_scraper', '2026-12-02', 6],
      ['search', '2026-12-03', 3],
      ['GPTBot', '2026-12-04', 7],
      ['crawler', '2026-12-05', 2],
    ],
  );

  // 18d. Mid-range unrolled hole (Dec 10 missing from rollup_site_daily & rollup_dim_daily):
  //      must scan ONLY Dec 10 and Dec 16 (never bridging Dec 11..15) and preserve 100% parity!
  db.sqlite.prepare("DELETE FROM rollup_site_daily WHERE site_id = ? AND day = '2026-12-10'").run(siteId);
  db.sqlite.prepare("DELETE FROM rollup_dim_daily WHERE site_id = ? AND day = '2026-12-10'").run(siteId);
  db.executedCalls.length = 0;
  const holeRes = await mod.growth(db, siteId, p30, { range: 'period', metric: 'uv', mode: 'daily' });
  assert.deepEqual(holeRes.crawlers, rawCrawlers, 'mid-range unrolled hole must still match raw baseline 100%');
  const holeEv12 = db.executedCalls.filter((c) => /FROM events_202612\b/i.test(c.sql));
  assert.equal(holeEv12.length, 2, 'mid-range hole must split into 2 separate contiguous runs (Dec 10 and Dec 16)');
  const dec11Start = Date.parse('2026-12-11T00:00:00Z');
  for (const call of holeEv12) {
    const sTs = call.params[1];
    const eTs = call.params[2];
    const overlapsDec11To15 = sTs < dec15End && eTs > dec11Start;
    assert.equal(overlapsDec11To15, false, `live crawler run must NEVER bridge rolled-up Dec 11..15 (got ${new Date(sTs).toISOString()}..${new Date(eTs).toISOString()})`);
    const overlapsDec1To9 = sTs < Date.parse('2026-12-10T00:00:00Z') && eTs > dec1Start;
    assert.equal(overlapsDec1To9, false, `live crawler run must NEVER scan rolled-up Dec 1..9`);
  }

  // Restore Dec 10 rollup, then test 18e: >31d partial-v3 rollout guard (90d with an old v2 day on 2026-10-15)
  await mod.backfillRollups(db, { days: ['2026-12-10'], siteIds: [siteId], now });
  const oct15Ts = Date.parse('2026-10-15T08:00:00Z');
  db.sqlite.prepare(`
    INSERT INTO events_202610
      (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_category, ts, created_at)
    VALUES ('oct_cr_1', ?, 'pageview', 'bot_oct', 'bs_oct', 'https://gc.example/', 'gc.example', '/', 'bot', 'ai_scraper', ?, ?)
  `).run(siteId, oct15Ts, oct15Ts);
  db.sqlite.prepare(
    "INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, rollup_version) VALUES (?, '2026-10-15', 1, 1, 1, 0, 2)",
  ).run(siteId);
  const p90 = mod.parsePeriod('90d', 'UTC', now);
  const res90 = await mod.growth(db, siteId, p90, { range: 'period', metric: 'uv', mode: 'daily' });
  const aiScraper90 = res90.crawlers.find((c) => c.name === 'ai_scraper');
  assert.ok(aiScraper90, '90d partial-v3 fallback must preserve Oct 15 crawler');
  assert.equal(aiScraper90.first_day, '2026-10-15', '90d partial-v3 fallback must preserve first_day from old v2 day');
  assert.equal(aiScraper90.hits, 9, '90d partial-v3 fallback must include Oct 15 + Dec hits without dropping v2 history');

  // 18f. Real 70-col schema EXPLAIN QUERY PLAN BEFORE & AFTER ANALYZE
  const expDb = createD1(['202612']);
  const bulk = expDb.sqlite.prepare(
    'INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_category, ts, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  expDb.sqlite.exec('BEGIN');
  for (let i = 0; i < 6000; i++) {
    const ev = i % 10 < 5 ? 'ai_judge_use' : i % 10 < 7 ? 'pageview' : 'page_leave';
    const verdict = i % 100 === 0 ? 'crawler' : i % 50 === 0 ? 'bot' : 'clean';
    const botCat = i % 80 === 0 ? 'ai_scraper' : null;
    const ts = dec1Start + i * 100_000;
    bulk.run(`b${i}`, siteId, ev, `v${i % 300}`, `s${i % 400}`, 'https://gc.example/', 'gc.example', '/', verdict, botCat, ts, ts);
  }
  expDb.sqlite.exec('COMMIT');

  const groupedSql = `
    SELECT CASE WHEN ts >= 1765843200000 AND ts < 1765929600000 THEN '2026-12-16' ELSE NULL END AS local_day, cat, COUNT(*) AS n
    FROM (
      SELECT bot_category AS cat, ts FROM events_202612
      WHERE site_id = '${siteId}' AND bot_category > '' AND +ts >= 1765843200000 AND +ts < 1765929600000 AND +event = 'pageview'
      UNION ALL
      SELECT 'crawler' AS cat, ts FROM events_202612
      WHERE site_id = '${siteId}' AND verdict = 'crawler' AND ts >= 1765843200000 AND ts < 1765929600000 AND +event = 'pageview'
        AND (bot_category IS NULL OR bot_category = '')
    ) GROUP BY local_day, cat
  `;
  const spanSql = `
    SELECT cat, MIN(ts) AS first_ts, COUNT(*) AS n
    FROM (
      SELECT bot_category AS cat, ts FROM events_202612
      WHERE site_id = '${siteId}' AND bot_category > '' AND +ts >= 1764547200000 AND +ts < 1765929600000 AND +event = 'pageview'
      UNION ALL
      SELECT 'crawler' AS cat, ts FROM events_202612
      WHERE site_id = '${siteId}' AND verdict = 'crawler' AND ts >= 1764547200000 AND ts < 1765929600000 AND +event = 'pageview'
        AND (bot_category IS NULL OR bot_category = '')
    ) GROUP BY cat
  `;
  for (const stage of ['BEFORE ANALYZE', 'AFTER ANALYZE']) {
    if (stage === 'AFTER ANALYZE') expDb.sqlite.exec('ANALYZE');
    for (const [label, sql] of [['grouped', groupedSql], ['span', spanSql]]) {
      const plan = expDb.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' | ');
      assert.match(plan, /SEARCH events_202612 USING INDEX idx_ev202612_botcat/i, `${stage} ${label}: Arm 1 must hit idx_ev202612_botcat, got: ${plan}`);
      assert.match(plan, /SEARCH events_202612 USING INDEX idx_ev202612_verdict/i, `${stage} ${label}: Arm 2 must hit idx_ev202612_verdict, got: ${plan}`);
      assert.doesNotMatch(plan, /\bSCAN events_202612\b/i, `${stage} ${label}: must NEVER SCAN events_202612`);
      assert.doesNotMatch(plan, /idx_ev202612_site_ts|idx_ev202612_pv_agg/i, `${stage} ${label}: must NEVER regress to wide site_ts/pv_agg scan, got: ${plan}`);
    }
  }

  // 18g. Asia/Shanghai cross-month boundary (2026-11-30T18:00:00Z = 2026-12-01 02:00 CST in events_202611):
  //      verify hybrid growth(30d) matches raw baseline across both rolled-up and live-hole cross-month days!
  const cnSite = 'growCrCn';
  const cnNow = Date.parse('2026-12-16T06:00:00Z'); // 2026-12-16 14:00 CST
  db.sqlite.prepare(
    "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Growth CN', '[\"gcn.example\"]', 'Asia/Shanghai', 'active', ?)",
  ).run(cnSite, Date.parse('2026-12-01T00:00:00+08:00'));
  const cmTs = Date.parse('2026-11-30T18:00:00Z'); // 2026-12-01 02:00 CST -> events_202611
  const dec16CnTs = Date.parse('2026-12-16T02:00:00Z'); // 2026-12-16 10:00 CST -> events_202612
  db.sqlite.prepare(
    "INSERT INTO events_202611 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_category, ts, created_at) VALUES ('cn_cm1', ?, 'pageview', 'vb1', 'sb1', 'https://gcn.example/', 'gcn.example', '/', 'bot', 'ai_scraper', ?, ?)",
  ).run(cnSite, cmTs, cmTs);
  db.sqlite.prepare(
    "INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_category, ts, created_at) VALUES ('cn_d16', ?, 'pageview', 'vb2', 'sb2', 'https://gcn.example/', 'gcn.example', '/', 'bot', 'ai_scraper', ?, ?)",
  ).run(cnSite, dec16CnTs, dec16CnTs);
  const p30Cn = mod.parsePeriod('30d', 'Asia/Shanghai', cnNow);
  const rawCn = await mod.growth(db, cnSite, p30Cn, { range: 'period', metric: 'uv', mode: 'daily' });
  assert.deepEqual(rawCn.crawlers.map((c) => [c.name, c.first_day, c.hits]), [['ai_scraper', '2026-12-01', 2]]);
  await mod.backfillRollups(db, { days: ['2026-12-01'], siteIds: [cnSite], now: cnNow });
  const hybCn = await mod.growth(db, cnSite, p30Cn, { range: 'period', metric: 'uv', mode: 'daily' });
  assert.deepEqual(hybCn.crawlers, rawCn.crawlers, 'Asia/Shanghai cross-month hybrid growth(30d) crawlers must match raw 100%');
});

// ============================================================================
// 19. PR #16 Fix 2: briefing(30d) full parity with frictionDiagnostics,
//     Asia/Shanghai cross-month, all periods, bounded D1 concurrency (<= 3),
//     revenue Wave-2 skip, cache TTL, and 70-col pre/post-ANALYZE EXPLAIN
// ============================================================================
test('19. PR #16 Fix 2: briefing(30d) preserves exact SiteBriefingResponse parity, caps peak D1 concurrency <= 3, handles Asia/Shanghai cross-month & all periods', async () => {
  mod.resetPartitionCacheForTests();
  const db = createD1(['202611', '202612']);
  const siteId = 'brCn';
  const siteMeta = { site_id: siteId, name: 'Briefing CN', allowed_domains: '["br.example"]' };
  // 2026-12-16 14:00 Asia/Shanghai = 2026-12-16T06:00:00Z
  const now = Date.parse('2026-12-16T06:00:00Z');
  db.sqlite.prepare(
    "INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at) VALUES (?, 'admin', 'Briefing CN', '[\"br.example\"]', 'Asia/Shanghai', 'active', ?)",
  ).run(siteId, Date.parse('2026-12-01T00:00:00+08:00'));

  const insEv = (table) => db.sqlite.prepare(`
    INSERT INTO ${table}
      (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict,
       duration_ms, lcp_ms, cls, inp_ms, ttfb_ms, rage_count, dead_count, err_count, quick_back_count,
       http_status, props, ts, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'br.example', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insEv11 = insEv('events_202611');
  const insEv12 = insEv('events_202612');
  const insSess = db.sqlite.prepare(`
    INSERT INTO sessions
      (session_id, site_id, visitor_id, entry_page, source, pageviews, duration_ms, is_bounce, channel, verdict, started_at, last_active_at)
    VALUES (?, ?, ?, ?, ?, 2, 24000, 0, 'organic_search', 'clean', ?, ?)
  `);

  // Cross-month CST event: 2026-12-01 02:00 CST = 2026-11-30T18:00:00Z (lives in events_202611!)
  const crossTs = Date.parse('2026-11-30T18:00:00Z');
  insEv11.run('cm_pv1', siteId, 'pageview', 'v_cm', 's_cm', 'https://br.example/', '/', 'clean', null, null, null, null, null, null, null, null, null, 200, null, crossTs, crossTs);
  insEv11.run('cm_lv1', siteId, 'page_leave', 'v_cm', 's_cm', 'https://br.example/', '/', 'clean', 1500, 1900, 0.04, 110, 320, 0, 0, 0, 0, null, null, crossTs + 1500, crossTs + 1500); // inferred <3s quick_back
  insSess.run('s_cm', siteId, 'v_cm', '/', 'google.com', crossTs, crossTs + 1500);

  // Seed Dec 2..16 in events_202612 with multiple pages, sources, goals, vitals, 404s, and multi-page friction
  let eid = 1;
  for (let d = 2; d <= 16; d++) {
    const day = `2026-12-${String(d).padStart(2, '0')}`;
    const ts = Date.parse(`${day}T10:00:00+08:00`);
    const page = d % 3 === 0 ? '/pricing' : '/';
    const src = d % 2 === 0 ? 'google.com' : 'chatgpt.com';
    insEv12.run(`e${eid++}`, siteId, 'pageview', `v_${d}`, `s_${d}`, `https://br.example${page}`, page, 'clean', null, null, null, null, null, null, null, null, null, 200, null, ts, ts);
    insEv12.run(`e${eid++}`, siteId, 'ai_judge_use', `v_${d}`, `s_${d}`, `https://br.example${page}`, page, 'clean', null, null, null, null, null, null, null, null, null, null, null, ts + 500, ts + 500);
    insSess.run(`s_${d}`, siteId, `v_${d}`, page, src, ts, ts + 24000);
  }
  // Multi-page friction (exercises pageMap.size > 1 denominator ranking parity!):
  //   /pricing has 2 JS errors + 3 rage clicks; / has 1 dead click + 1 explicit quick_back + 1 inferred <3s quick_back (from Nov 30 UTC / Dec 1 CST!)
  const fTs1 = Date.parse('2026-12-06T11:00:00+08:00');
  insEv12.run(`e${eid++}`, siteId, 'page_pulse', 'v_6', 's_6', 'https://br.example/pricing', '/pricing', 'clean', 5000, 2200, 0.05, 130, 350, 3, 0, 2, 0, null, JSON.stringify({ err: [{ m: 'TypeError: boom (app.js)', n: 2 }] }), fTs1, fTs1);
  const fTs2 = Date.parse('2026-12-16T11:00:00+08:00');
  insEv12.run(`e${eid++}`, siteId, 'page_leave', 'v_16', 's_16', 'https://br.example/', '/', 'clean', 9000, 2100, 0.03, 95, 290, 0, 1, 0, 1, null, null, fTs2, fTs2);
  // 404 hit
  insEv12.run(`e${eid++}`, siteId, 'pageview', 'v_10', 's_10', 'https://br.example/old-page', '/old-page', 'clean', null, null, null, null, null, null, null, null, null, 404, null, Date.parse('2026-12-10T11:00:00+08:00'), Date.parse('2026-12-10T11:00:00+08:00'));

  const pastDays = Array.from({ length: 15 }, (_, i) => `2026-12-${String(i + 1).padStart(2, '0')}`);
  await mod.backfillRollups(db, { days: pastDays, siteIds: [siteId], now });

  // Wrap D1 with an async yield so overlapping Promise.all queries genuinely run in-flight together
  function createConcurrencyDb(baseDb) {
    let inFlight = 0;
    let maxInFlight = 0;
    const calls = [];
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    const wrapStmt = (sql, params, stmt) => ({
      bind(...args) { return wrapStmt(sql, args, stmt.bind(...args)); },
      async first(col) {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        calls.push({ sql, params: [...params] });
        try {
          await tick();
          return await stmt.first(col);
        } finally {
          inFlight--;
        }
      },
      async all() {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        calls.push({ sql, params: [...params] });
        try {
          await tick();
          return await stmt.all();
        } finally {
          inFlight--;
        }
      },
      async run() {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        calls.push({ sql, params: [...params] });
        try {
          await tick();
          return await stmt.run();
        } finally {
          inFlight--;
        }
      },
    });
    return {
      prepare(sql) { return wrapStmt(sql, [], baseDb.prepare(sql)); },
      get maxInFlight() { return maxInFlight; },
      reset() { inFlight = 0; maxInFlight = 0; calls.length = 0; },
      calls,
    };
  }

  // 19a. Exact parity between new standalone siteBriefing(30d) and reference full frictionDiagnostics(30d)
  const p30 = mod.parsePeriod('30d', 'Asia/Shanghai', now);
  const fullFr = await mod.frictionDiagnostics(db, siteId, p30, []);
  const refBriefing = await mod.siteBriefing(db, siteMeta, p30, { fr: fullFr });

  const cDb = createConcurrencyDb(db);
  const actualBriefing = await mod.siteBriefing(cDb, siteMeta, p30);
  assert.deepEqual(actualBriefing, refBriefing, 'siteBriefing(30d) with briefingFrictionSummary must match full frictionDiagnostics 100%');
  assert.equal(actualBriefing.friction_summary.errors, 2);
  assert.equal(actualBriefing.friction_summary.rage, 3);
  assert.equal(actualBriefing.friction_summary.dead, 1);
  assert.equal(actualBriefing.friction_summary.quick_backs, 2, 'must include 1 explicit quick_back + 1 inferred <3s cross-month quick_back');
  assert.equal(actualBriefing.friction_summary.hits_404, 1);
  assert.equal(actualBriefing.friction_summary.top_page, '/pricing');
  assert.equal(actualBriefing.friction_summary.top_issue, 'rage_click');
  assert.equal(actualBriefing.friction_summary.top_404_path, '/old-page');

  // 19b. Concurrency & query hygiene assertions
  assert.ok(cDb.maxInFlight <= 3, `siteBriefing(30d) peak concurrent D1 queries must be <= 3 (never 6+ burst!), got ${cDb.maxInFlight}`);
  assert.equal(
    cDb.calls.filter((c) => /props IS NOT NULL/i.test(c.sql)).length,
    0,
    'siteBriefing(30d) must NOT run frictionDiagnostics props LIMIT 4000 scan',
  );
  assert.equal(
    cDb.calls.filter((c) => /webhook_secret IS NOT NULL/i.test(c.sql)).length,
    1,
    'overview(compare=true) must query webhook_secret once (skipping prevP)',
  );
  for (const call of cDb.calls) {
    assert.ok(call.params.length <= 100, `D1 100-bind cap exceeded: ${call.params.length}`);
    assert.ok(maxCompoundSelectTerms(call.sql) <= 5, `D1 5-term compound cap exceeded: ${maxCompoundSelectTerms(call.sql)}`);
  }

  // 19c. All periods (today, 24h, 7d, 30d, 90d) succeed with bounded concurrency <= 3 & valid schema
  for (const tok of ['today', '24h', '7d', '30d', '90d']) {
    cDb.reset();
    const p = mod.parsePeriod(tok, 'Asia/Shanghai', now);
    const br = await mod.siteBriefing(cDb, siteMeta, p);
    assert.equal(br.site_id, siteId, `briefing(${tok}) must return site_id`);
    assert.ok(br.business_grade && typeof br.grade_score === 'number', `briefing(${tok}) must return grade`);
    assert.ok(br.bullets?.highlight && br.bullets?.priority_fix && br.bullets?.period_delta, `briefing(${tok}) must include all 3 bullets`);
    assert.ok(cDb.maxInFlight <= 3, `briefing(${tok}) peak D1 concurrency must be <= 3, got ${cDb.maxInFlight}`);
    for (const call of cDb.calls) {
      assert.ok(call.params.length <= 100, `briefing(${tok}) exceeded 100 binds`);
      assert.ok(maxCompoundSelectTerms(call.sql) <= 5, `briefing(${tok}) exceeded 5 compound terms`);
    }
  }

  // 19d. When revenue > 0, Wave 2 (breakdown source + timeseries) is skipped cleanly while highlight is 'revenue'
  db.sqlite.prepare(
    "INSERT INTO revenue_events (site_id, order_id, visitor_id, amount, amount_usd, currency, source, ts, created_at) VALUES (?, 'ord_br', 'v_10', 49, 49, 'USD', 'stripe', ?, ?)",
  ).run(siteId, Date.parse('2026-12-10T12:00:00+08:00'), Date.parse('2026-12-10T12:00:00+08:00'));
  cDb.reset();
  const revBr = await mod.siteBriefing(cDb, siteMeta, p30);
  assert.equal(revBr.bullets.highlight.kind, 'revenue');
  assert.equal(revBr.revenue_total, 49);
  assert.equal(
    cDb.calls.filter((c) => /FROM rollup_source_daily\b/i.test(c.sql)).length,
    0,
    'when revenue > 0, siteBriefing must skip redundant Wave-2 source breakdown',
  );

  // 19e. Cache TTL tiers for briefing
  assert.deepEqual(mod.ttlForAnalytics('briefing', '30d', now), { freshMs: 60_000, staleMs: 600_000 });
  assert.deepEqual(mod.ttlForAnalytics('briefing', 'today', now), { freshMs: 30_000, staleMs: 300_000 });
  assert.deepEqual(mod.ttlForAnalytics('briefing', 'yesterday', now), { freshMs: 300_000, staleMs: 1_800_000 });

  // 19f. Real 70-col schema EXPLAIN QUERY PLAN BEFORE & AFTER ANALYZE for briefing subqueries
  const expDb = createD1(['202612']);
  const bulk = expDb.sqlite.prepare(
    'INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, duration_ms, lcp_ms, rage_count, http_status, ts, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const baseTs = Date.parse('2026-12-01T00:00:00Z');
  expDb.sqlite.exec('BEGIN');
  for (let i = 0; i < 6000; i++) {
    const ev = i % 10 < 5 ? 'ai_judge_use' : i % 10 < 7 ? 'pageview' : i % 10 < 9 ? 'page_leave' : 'page_pulse';
    const lcp = ev === 'page_leave' && i % 20 === 0 ? 1800 : null;
    const rage = ev === 'page_pulse' && i % 150 === 0 ? 1 : null;
    const dur = ev === 'page_leave' ? (i % 40 === 0 ? 1200 : 15000) : null;
    const st = ev === 'pageview' && i % 300 === 0 ? 404 : 200;
    const ts = baseTs + i * 100_000;
    bulk.run(`x${i}`, siteId, ev, `v${i % 300}`, `s${i % 400}`, 'https://br.example/p', 'br.example', `/p${i % 10}`, 'clean', dur, lcp, rage, st, ts, ts);
  }
  expDb.sqlite.exec('COMMIT');

  const frLightSql = `
    SELECT COALESCE(NULLIF(path, ''), '/') AS path,
           COALESCE(SUM(COALESCE(rage_count, 0)), 0) AS rage,
           COALESCE(SUM(COALESCE(dead_count, 0)), 0) AS dead,
           COALESCE(SUM(COALESCE(err_count, 0)), 0) AS errors,
           COALESCE(SUM(COALESCE(quick_back_count, 0)), 0) AS quick_backs
    FROM (SELECT path, rage_count, dead_count, err_count, quick_back_count FROM events_202612
      WHERE site_id = '${siteId}' AND ts >= ${baseTs} AND ts < ${baseTs + 16 * 86_400_000}
        AND event IN ('page_leave','page_pulse')
        AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0)
        AND verdict NOT IN ('bot','crawler'))
    GROUP BY 1
  `;
  const qbLightSql = `
    SELECT COALESCE(NULLIF(path, ''), '/') AS path, COUNT(*) AS qb
    FROM (SELECT path FROM events_202612
      WHERE site_id = '${siteId}' AND ts >= ${baseTs} AND ts < ${baseTs + 16 * 86_400_000}
        AND event = 'page_leave' AND COALESCE(quick_back_count, 0) = 0 AND duration_ms > 0 AND duration_ms < 3000
        AND verdict NOT IN ('bot','crawler'))
    GROUP BY 1
  `;
  const vitalsSql = `
    SELECT hostname, path, lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms
    FROM (SELECT ts, hostname, path, lcp_ms, cls, inp_ms, fcp_ms, ttfb_ms FROM events_202612
      WHERE site_id = '${siteId}' AND ts >= ${baseTs} AND ts < ${baseTs + 16 * 86_400_000}
        AND event IN ('page_leave','page_pulse')
        AND (lcp_ms IS NOT NULL OR cls IS NOT NULL OR inp_ms IS NOT NULL OR fcp_ms IS NOT NULL OR ttfb_ms IS NOT NULL)
        AND verdict NOT IN ('bot','crawler'))
    ORDER BY ts DESC LIMIT 5000
  `;
  const p404Sql = `
    SELECT path, hostname, COUNT(*) AS pv, COUNT(DISTINCT visitor_id) AS uv
    FROM (SELECT hostname, path, visitor_id, verdict, referrer FROM events_202612
      WHERE site_id = '${siteId}' AND ts >= ${baseTs} AND ts < ${baseTs + 16 * 86_400_000}
        AND (http_status = 404 OR event = '404'))
    GROUP BY hostname, path ORDER BY pv DESC LIMIT 5
  `;
  for (const stage of ['BEFORE ANALYZE', 'AFTER ANALYZE']) {
    if (stage === 'AFTER ANALYZE') expDb.sqlite.exec('ANALYZE');
    const frPlan = expDb.sqlite.prepare(`EXPLAIN QUERY PLAN ${frLightSql}`).all().map((r) => r.detail).join(' | ');
    assert.match(frPlan, /COVERING INDEX idx_ev202612_friction/i, `${stage}: frLight must hit COVERING INDEX idx_ev202612_friction, got: ${frPlan}`);
    const qbPlan = expDb.sqlite.prepare(`EXPLAIN QUERY PLAN ${qbLightSql}`).all().map((r) => r.detail).join(' | ');
    assert.match(qbPlan, /SEARCH events_202612 USING INDEX idx_ev202612_site_ev_ts/i, `${stage}: qbLight must hit idx_ev202612_site_ev_ts, got: ${qbPlan}`);
    const vtPlan = expDb.sqlite.prepare(`EXPLAIN QUERY PLAN ${vitalsSql}`).all().map((r) => r.detail).join(' | ');
    assert.match(vtPlan, /COVERING INDEX idx_ev202612_vitals/i, `${stage}: vitals must hit COVERING INDEX idx_ev202612_vitals, got: ${vtPlan}`);
    const p404Plan = expDb.sqlite.prepare(`EXPLAIN QUERY PLAN ${p404Sql}`).all().map((r) => r.detail).join(' | ');
    assert.match(p404Plan, /COVERING INDEX idx_ev202612_404/i, `${stage}: page_404 must hit COVERING INDEX idx_ev202612_404, got: ${p404Plan}`);
    for (const [n, p] of [['fr', frPlan], ['qb', qbPlan], ['vt', vtPlan], ['404', p404Plan]]) {
      assert.doesNotMatch(p, /\bSCAN events_202612\b/i, `${stage} ${n}: must NEVER SCAN events_202612`);
    }
  }
});
