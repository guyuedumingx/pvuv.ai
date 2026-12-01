import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

// Bundle the TypeScript analytics modules into a single temp ESM for Node testing
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('workers/api/src/queries.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/deep-queries.ts'))};
export * from ${JSON.stringify(path.resolve('shared/revenue.ts'))};
export * from ${JSON.stringify(path.resolve('shared/revenue-webhook.ts'))};
export * from ${JSON.stringify(path.resolve('shared/ids.ts'))};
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

// Minimal faithful D1 adapter backed by Node 24's built-in SQLite engine
function createD1() {
  const sqlite = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.resolve('shared/schema.sql'), 'utf8');
  sqlite.exec(schema);

  // Also ensure migrations/0023_deep_analytics.sql runs idempotently on a fresh schema
  // (ignoring only duplicate-column errors since shared/schema.sql already includes them)
  const mig = fs.readFileSync(path.resolve('migrations/0023_deep_analytics.sql'), 'utf8');
  for (const stmt of mig.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean)) {
    try { sqlite.exec(stmt); } catch (e) {
      if (!String(e.message || e).includes('duplicate column')) throw e;
    }
  }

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
      _sql: sql,
      _binds: binds,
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

function seedFixture(db) {
  const siteId = 'site_demo';
  const now = Date.parse('2026-07-10T18:00:00Z');
  const dayStart = Date.parse('2026-07-10T00:00:00Z');
  const prevDayStart = Date.parse('2026-07-09T00:00:00Z');
  const d1DayStart = Date.parse('2026-07-07T00:00:00Z');

  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at, webhook_secret)
     VALUES (?, 'owner_1', 'Demo Site', '["demo.example"]', 'UTC', ?, ?)`
  ).run(siteId, d1DayStart, 'whsec_test_secret_123');

  // Seed visitor profiles:
  // v1: returning converted buyer (first seen Jul 7, visited Jul 7, Jul 8, Jul 10 -> power/returning)
  // v2: high-intent unconverted (new Jul 10, 4 pages, deep scroll, long dwell, no conversion)
  // v3: friction victim on /checkout (new Jul 10, dead click + rage click + JS error + quick back)
  // v4: previous-period visitor on Jul 9 (for PoP comparison)
  // v5: bot visitor (must be excluded from clean deep analytics)
  const insVp = db.sqlite.prepare(
    `INSERT INTO visitor_profiles (site_id, visitor_id, first_seen, last_seen, events_count, sessions_count, verdict)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  insVp.run(siteId, 'v1', d1DayStart + 3600e3, dayStart + 7200e3, 12, 4, 'clean');
  insVp.run(siteId, 'v2', dayStart + 3600e3, dayStart + 4200e3, 6, 1, 'clean');
  insVp.run(siteId, 'v3', dayStart + 5000e3, dayStart + 5100e3, 4, 1, 'clean');
  insVp.run(siteId, 'v4', prevDayStart + 3600e3, prevDayStart + 3900e3, 3, 1, 'clean');
  insVp.run(siteId, 'v5_bot', dayStart + 1000e3, dayStart + 1010e3, 1, 1, 'bot');

  // Seed sessions
  const insSe = db.sqlite.prepare(
    `INSERT INTO sessions (session_id, site_id, visitor_id, started_at, last_active_at, last_pageview_at, duration_ms, pageviews, is_bounce, entry_page, exit_page, source, channel, campaign, country, device_type, verdict)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  // v1 on Jul 7, Jul 8, Jul 9, Jul 10 (4 distinct active days -> power visitor)
  insSe.run('s1_d0', siteId, 'v1', d1DayStart + 3600e3, d1DayStart + 3900e3, d1DayStart + 3800e3, 120000, 2, 0, '/', '/pricing', 'google.com', 'organic_search', 'summer', 'US', 'desktop', 'clean');
  insSe.run('s1_d1', siteId, 'v1', d1DayStart + 86400e3 + 3600e3, d1DayStart + 86400e3 + 3800e3, d1DayStart + 86400e3 + 3750e3, 90000, 2, 0, '/', '/pricing', 'google.com', 'organic_search', 'summer', 'US', 'desktop', 'clean');
  insSe.run('s1_d2', siteId, 'v1', prevDayStart + 7200e3, prevDayStart + 7400e3, prevDayStart + 7350e3, 80000, 2, 0, '/', '/pricing', 'google.com', 'organic_search', 'summer', 'US', 'desktop', 'clean');
  insSe.run('s1_d3', siteId, 'v1', dayStart + 3600e3, dayStart + 4200e3, dayStart + 4100e3, 180000, 3, 0, '/', '/checkout', 'google.com', 'organic_search', 'summer', 'US', 'desktop', 'clean');
  // v2 on Jul 10 (hot unconverted)
  insSe.run('s2', siteId, 'v2', dayStart + 4000e3, dayStart + 4300e3, dayStart + 4250e3, 150000, 4, 0, '/', '/pricing', 'x.com', 'organic_social', 'launch', 'GB', 'mobile', 'clean');
  // v3 on Jul 10 (friction victim)
  insSe.run('s3', siteId, 'v3', dayStart + 5000e3, dayStart + 5020e3, dayStart + 5015e3, 18000, 2, 0, '/', '/checkout', 'google.com', 'organic_search', 'summer', 'DE', 'desktop', 'clean');
  // v4 on Jul 9 (previous period)
  insSe.run('s4_prev', siteId, 'v4', prevDayStart + 3600e3, prevDayStart + 3700e3, prevDayStart + 3680e3, 60000, 2, 0, '/', '/pricing', 'google.com', 'organic_search', 'summer', 'US', 'desktop', 'clean');
  // v5_bot on Jul 10
  insSe.run('s5_bot', siteId, 'v5_bot', dayStart + 1000e3, dayStart + 1001e3, dayStart + 1000e3, 0, 1, 1, '/', '/', '(direct)', 'direct', null, 'US', 'desktop', 'bot');

  // Seed visitor_daily for retention cohorts (v1 active on 4 distinct days -> power visitor)
  const insVd = db.sqlite.prepare(
    `INSERT INTO visitor_daily (site_id, day, visitor_id, sessions, pageviews) VALUES (?, ?, ?, ?, ?)`
  );
  insVd.run(siteId, '2026-07-07', 'v1', 1, 2);
  insVd.run(siteId, '2026-07-08', 'v1', 1, 2);
  insVd.run(siteId, '2026-07-09', 'v1', 1, 1);
  insVd.run(siteId, '2026-07-10', 'v1', 1, 3);
  insVd.run(siteId, '2026-07-10', 'v2', 1, 4);
  insVd.run(siteId, '2026-07-10', 'v3', 1, 2);
  insVd.run(siteId, '2026-07-09', 'v4', 1, 2);

  // Seed events_202607
  const insEv = db.sqlite.prepare(
    `INSERT INTO events_202607 (
       eid, site_id, ts, created_at, event, url, hostname, path, ref_domain, utm_source, utm_campaign,
       visitor_id, session_id, verdict, country, device_type, browser, os,
       duration_ms, scroll_depth, err_count, rage_count, dead_count, quick_back_count, revenue, revenue_usd, props
     ) VALUES (?, ?, ?, ?, ?, ?, 'demo.example', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  // s1_d3 (v1 converted: / -> /pricing -> /checkout -> purchase)
  insEv.run('e1', siteId, dayStart + 3600e3, dayStart + 3600e3, 'pageview', 'https://demo.example/', '/', 'google.com', null, 'summer', 'v1', 's1_d3', 'clean', 'US', 'desktop', 'Chrome', 'macOS', null, null, null, null, null, null, null, null, null);
  insEv.run('e2', siteId, dayStart + 3660e3, dayStart + 3660e3, 'page_leave', 'https://demo.example/', '/', 'google.com', null, 'summer', 'v1', 's1_d3', 'clean', 'US', 'desktop', 'Chrome', 'macOS', 60000, 92, 0, 0, 0, 0, null, null, JSON.stringify({ ck: [{ s: '@hero-cta', n: 1 }] }));
  insEv.run('e3', siteId, dayStart + 3665e3, dayStart + 3665e3, 'pageview', 'https://demo.example/pricing', '/pricing', 'google.com', null, 'summer', 'v1', 's1_d3', 'clean', 'US', 'desktop', 'Chrome', 'macOS', null, null, null, null, null, null, null, null, null);
  insEv.run('e4', siteId, dayStart + 3730e3, dayStart + 3730e3, 'page_leave', 'https://demo.example/pricing', '/pricing', 'google.com', null, 'summer', 'v1', 's1_d3', 'clean', 'US', 'desktop', 'Chrome', 'macOS', 65000, 80, 0, 0, 0, 0, null, null, JSON.stringify({ ck: [{ s: 'button#pro|Start Pro', n: 1 }] }));
  insEv.run('e5', siteId, dayStart + 3735e3, dayStart + 3735e3, 'pageview', 'https://demo.example/checkout', '/checkout', 'google.com', null, 'summer', 'v1', 's1_d3', 'clean', 'US', 'desktop', 'Chrome', 'macOS', null, null, null, null, null, null, null, null, null);
  insEv.run('e6', siteId, dayStart + 3790e3, dayStart + 3790e3, 'purchase', 'https://demo.example/checkout', '/checkout', 'google.com', null, 'summer', 'v1', 's1_d3', 'clean', 'US', 'desktop', 'Chrome', 'macOS', null, null, null, null, null, null, 49.0, 49.0, JSON.stringify({ revenue: 49.0, order_id: 'ord_v1' }));

  // s2 (v2 high-intent unconverted: / -> /features -> /pricing -> /faq)
  insEv.run('e10', siteId, dayStart + 4000e3, dayStart + 4000e3, 'pageview', 'https://demo.example/', '/', 'x.com', null, 'launch', 'v2', 's2', 'clean', 'GB', 'mobile', 'Safari', 'iOS', null, null, null, null, null, null, null, null, null);
  insEv.run('e11', siteId, dayStart + 4050e3, dayStart + 4050e3, 'page_leave', 'https://demo.example/', '/', 'x.com', null, 'launch', 'v2', 's2', 'clean', 'GB', 'mobile', 'Safari', 'iOS', 50000, 85, 0, 0, 0, 0, null, null, JSON.stringify({ ck: [{ s: '@hero-cta', n: 1 }] }));
  insEv.run('e12', siteId, dayStart + 4055e3, dayStart + 4055e3, 'pageview', 'https://demo.example/features', '/features', 'x.com', null, 'launch', 'v2', 's2', 'clean', 'GB', 'mobile', 'Safari', 'iOS', null, null, null, null, null, null, null, null, null);
  insEv.run('e13', siteId, dayStart + 4120e3, dayStart + 4120e3, 'pageview', 'https://demo.example/pricing', '/pricing', 'x.com', null, 'launch', 'v2', 's2', 'clean', 'GB', 'mobile', 'Safari', 'iOS', null, null, null, null, null, null, null, null, null);
  insEv.run('e14', siteId, dayStart + 4220e3, dayStart + 4220e3, 'page_leave', 'https://demo.example/pricing', '/pricing', 'x.com', null, 'launch', 'v2', 's2', 'clean', 'GB', 'mobile', 'Safari', 'iOS', 100000, 95, 0, 0, 0, 0, null, null, JSON.stringify({ ck: [{ s: 'button#pro|Start Pro', n: 1 }] }));
  insEv.run('e15', siteId, dayStart + 4230e3, dayStart + 4230e3, 'pageview', 'https://demo.example/faq', '/faq', 'x.com', null, 'launch', 'v2', 's2', 'clean', 'GB', 'mobile', 'Safari', 'iOS', null, null, null, null, null, null, null, null, null);

  // s3 (v3 friction victim: / -> /checkout with rage + dead + JS error + quick back!)
  insEv.run('e20', siteId, dayStart + 5000e3, dayStart + 5000e3, 'pageview', 'https://demo.example/', '/', 'google.com', null, 'summer', 'v3', 's3', 'clean', 'DE', 'desktop', 'Firefox', 'Windows', null, null, null, null, null, null, null, null, null);
  insEv.run('e21', siteId, dayStart + 5010e3, dayStart + 5010e3, 'page_leave', 'https://demo.example/', '/', 'google.com', null, 'summer', 'v3', 's3', 'clean', 'DE', 'desktop', 'Firefox', 'Windows', 10000, 55, 0, 0, 0, 0, null, null, null);
  insEv.run('e22', siteId, dayStart + 5012e3, dayStart + 5012e3, 'pageview', 'https://demo.example/checkout', '/checkout', 'google.com', null, 'summer', 'v3', 's3', 'clean', 'DE', 'desktop', 'Firefox', 'Windows', null, null, null, null, null, null, null, null, null);
  insEv.run('e23', siteId, dayStart + 5014e3, dayStart + 5014e3, 'page_leave', 'https://demo.example/checkout', '/checkout', 'google.com', null, 'summer', 'v3', 's3', 'clean', 'DE', 'desktop', 'Firefox', 'Windows', 2000, 30, 2, 1, 3, 1, null, null, JSON.stringify({
    err: [{ m: 'TypeError: stripe is undefined (pay.js:88)', n: 2 }],
    ck: [{ s: 'button#pay|Pay Now', n: 4, d: 3, r: 1 }],
  }));

  // s4_prev (v4 on Jul 9 for PoP comparison)
  insEv.run('e30', siteId, prevDayStart + 3600e3, prevDayStart + 3600e3, 'pageview', 'https://demo.example/', '/', 'google.com', null, 'summer', 'v4', 's4_prev', 'clean', 'US', 'desktop', 'Chrome', 'macOS', null, null, null, null, null, null, null, null, null);
  insEv.run('e31', siteId, prevDayStart + 3650e3, prevDayStart + 3650e3, 'pageview', 'https://demo.example/pricing', '/pricing', 'google.com', null, 'summer', 'v4', 's4_prev', 'clean', 'US', 'desktop', 'Chrome', 'macOS', null, null, null, null, null, null, null, null, null);

  // s5_bot (bot traffic — must be excluded)
  insEv.run('e40', siteId, dayStart + 1000e3, dayStart + 1000e3, 'pageview', 'https://demo.example/', '/', null, null, null, 'v5_bot', 's5_bot', 'bot', 'US', 'desktop', 'Chrome', 'Linux', null, null, null, null, null, null, null, null, null);

  // Seed one revenue_events row for v1's purchase
  db.sqlite.prepare(
    `INSERT INTO revenue_events (site_id, order_id, visitor_id, session_id, ts, created_at, amount, currency, amount_usd, product, provider, source, channel, landing_page, campaign)
     VALUES (?, 'ord_v1', 'v1', 's1_d3', ?, ?, 49.0, 'USD', 49.0, 'Pro Plan', 'sdk', 'google.com', 'organic_search', '/', 'summer')`
  ).run(siteId, dayStart + 3790e3, dayStart + 3790e3);

  const periodToday = mod.parsePeriod('today', 'UTC', now);
  const period7d = mod.parsePeriod('7d', 'UTC', now);
  return { siteId, now, periodToday, period7d };
}

test('1. User Paths / Sankey (forward, backward, pages vs pages+events, node drop-off)', async () => {
  const db = createD1();
  const { siteId, periodToday } = seedFixture(db);

  const fwd = await mod.userPaths(db, siteId, periodToday, { direction: 'forward', mode: 'pages_events', depth: 4 });
  assert.equal(fwd.sessions_total, 3, 'excludes bot session');
  assert.ok(fwd.nodes.some((n) => n.col === 0 && n.token === '/'), 'entry node / present');
  assert.ok(fwd.nodes.some((n) => n.kind === 'event' && n.label === 'purchase'), 'key event purchase included');
  assert.ok(fwd.links.length > 0, 'Sankey links produced');

  const bwd = await mod.userPaths(db, siteId, periodToday, { direction: 'backward', mode: 'pages', anchor: '/checkout', depth: 3 });
  assert.equal(bwd.matched_sessions, 2, 'v1 and v3 reached /checkout');
  assert.ok(bwd.nodes.some((n) => n.col === 2 && n.token === '/checkout'));

  const drop = await mod.pathNodeVisitors(db, siteId, periodToday, { direction: 'forward', mode: 'pages_events', depth: 4, node: '/checkout', col: 1 });
  assert.equal(drop.total, 1, 'v3 reached /checkout at step 2');
  assert.equal(drop.visitors[0].visitor_id, 'v3');
  assert.equal(drop.visitors[0].dropped, true);
});

test('2. Friction Diagnostics & Funnel drop-off friction pills (rage, dead, quick-back, JS errors)', async () => {
  const db = createD1();
  const { siteId, periodToday } = seedFixture(db);

  const fr = await mod.frictionDiagnostics(db, siteId, periodToday);
  assert.equal(fr.summary.total_rage, 1);
  assert.equal(fr.summary.total_dead, 3);
  assert.equal(fr.summary.total_quick_backs, 1);
  assert.equal(fr.summary.total_errors, 2);
  assert.equal(fr.pages[0].path, '/checkout', '/checkout ranks #1 on Page Friction Score');
  assert.ok(fr.pages[0].friction_score > 0);
  assert.equal(fr.errors.length, 1);
  assert.match(fr.errors[0].message, /stripe is undefined/);
  assert.equal(fr.errors[0].filename, 'pay.js:88');
  assert.deepEqual(fr.errors[0].browsers, ['Firefox']);

  // Funnel drop-off integration: / -> /checkout -> purchase
  const fn = await mod.funnel(db, siteId, periodToday, [
    { type: 'page', value: '/' },
    { type: 'page', value: '/checkout' },
    { type: 'event', value: 'purchase' },
  ]);
  assert.equal(fn.steps[0].visitors, 3);
  assert.equal(fn.steps[1].visitors, 2);
  assert.equal(fn.steps[2].visitors, 1);
  // Dropper at step 1 (/checkout -> purchase) is v3!
  const step1Friction = fn.steps[1].friction;
  assert.equal(step1Friction.droppers, 1);
  assert.equal(step1Friction.rage_visitors, 1);
  assert.equal(step1Friction.dead_visitors, 1);
  assert.equal(step1Friction.quick_back_visitors, 1);
  assert.equal(step1Friction.err_visitors, 1);
  assert.match(step1Friction.top_error, /stripe is undefined/);
  assert.equal(step1Friction.top_dead_el, 'button#pay|Pay Now');
  assert.equal(fn.revenue_summary.revenue, 49);
});

test('3. Retention Cohorts (D1/D3/D7/D14/D30 & W1-W4) + New / Returning / Power segments', async () => {
  const db = createD1();
  const { siteId, period7d } = seedFixture(db);

  const daily = await mod.retentionCohorts(db, siteId, period7d, { granularity: 'day' });
  assert.deepEqual(daily.offsets, ['D1', 'D3', 'D7', 'D14', 'D30']);
  const cJul7 = daily.cohorts.find((c) => c.cohort === '2026-07-07');
  assert.ok(cJul7, 'cohort 2026-07-07 exists');
  assert.equal(cJul7.size, 1);
  assert.equal(cJul7.buckets[0].rate, 1, 'D1 = 100% (v1 returned Jul 8)');
  assert.equal(cJul7.buckets[1].rate, 1, 'D3 = 100% (v1 returned Jul 10)');

  const segPower = daily.segments.find((s) => s.segment === 'power');
  const segNew = daily.segments.find((s) => s.segment === 'new');
  assert.equal(segPower.visitors, 1, 'v1 (4 active days) is power visitor');
  assert.equal(segPower.revenue_usd, 49);
  assert.equal(segNew.visitors, 3, 'v2, v3, v4 are new visitors');

  const weekly = await mod.retentionCohorts(db, siteId, period7d, { granularity: 'week', channel: 'organic_search' });
  assert.deepEqual(weekly.offsets, ['W1', 'W2', 'W3', 'W4']);
});

test('4. Scroll Depth Funnel (25/50/75/90% + median) & Element Click Map', async () => {
  const db = createD1();
  const { siteId, periodToday } = seedFixture(db);

  const eng = await mod.scrollAndClicks(db, siteId, periodToday);
  assert.equal(eng.summary.samples, 9, '9 unique (session, path) page visits across 3 clean sessions');
  assert.ok(eng.summary.reach_25 > 0.5, 'majority of visits scrolled >=25%');
  assert.ok(eng.summary.median_scroll >= 80, `median scroll expected >=80, got ${eng.summary.median_scroll}`);
  const payBtn = eng.elements.find((e) => e.target === 'button#pay|Pay Now');
  assert.ok(payBtn, 'pay button in click map');
  assert.equal(payBtn.clicks, 4);
  assert.equal(payBtn.dead_clicks, 3);
  assert.equal(payBtn.dead_ratio, 0.75);

  const pageOnly = await mod.scrollAndClicks(db, siteId, periodToday, { path: '/' });
  assert.equal(pageOnly.elements.length, 1);
  assert.equal(pageOnly.elements[0].target, '@hero-cta');
  assert.equal(pageOnly.elements[0].unique_visitors, 2);
});

test('5. Real Visitor Sessions Feed + Intent Score + Behavior Diary Timeline', async () => {
  const db = createD1();
  const { siteId, periodToday } = seedFixture(db);

  const all = await mod.sessionsFeed(db, siteId, periodToday, { preset: 'all' });
  assert.equal(all.summary.total, 3);
  assert.equal(all.summary.converted, 1);
  assert.equal(all.summary.hot_unconverted, 2, 'v2 (hot) + v3 (warm >=40 on checkout)');
  assert.equal(all.summary.friction_sessions, 1);

  const hot = await mod.sessionsFeed(db, siteId, periodToday, { preset: 'hot_unconverted' });
  assert.equal(hot.sessions.length, 2);
  const v2Sess = hot.sessions.find((s) => s.visitor_id === 'v2');
  assert.ok(v2Sess, 'v2 in hot_unconverted');
  assert.equal(v2Sess.intent_tier, 'hot');

  const fric = await mod.sessionsFeed(db, siteId, periodToday, { preset: 'friction' });
  assert.equal(fric.sessions.length, 1);
  assert.equal(fric.sessions[0].visitor_id, 'v3');

  const diary = await mod.sessionTimeline(db, siteId, 's3', periodToday);
  assert.ok(diary, 'diary found');
  assert.equal(diary.session.visitor_id, 'v3');
  assert.equal(diary.diary.length, 2, '/ and /checkout');
  assert.ok(diary.diary[1].quick_back >= 1);
  assert.equal(diary.diary[1].errors.length, 1);
  assert.equal(diary.diary[1].clicks[0].target, 'button#pay|Pay Now');
});

test('6. Revenue Attribution, Stripe/Generic Webhook Verification, Idempotency & RPV', async () => {
  const db = createD1();
  const { siteId, now, periodToday } = seedFixture(db);

  // Stripe checkout.session.completed signed with whsec_test_secret_123
  const tsSec = Math.floor(now / 1000);
  const stripeBody = JSON.stringify({
    id: 'evt_stripe_1',
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_live_1001',
        amount_total: 2000, // 20.00 EUR -> ~21.60 USD
        currency: 'eur',
        client_reference_id: 'v2',
        metadata: { product: 'Team Plan' },
      },
    },
  });
  const sigHex = await mod.hmacHex('whsec_test_secret_123', `${tsSec}.${stripeBody}`);

  // Tampered signature must be rejected (401)
  const badReq = new Request(`https://in.example.com/v1/webhooks/revenue/${siteId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${tsSec},v1=deadbeef` },
    body: stripeBody,
  });
  const badRes = await mod.handleRevenueWebhook(badReq, db, siteId, now);
  assert.equal(badRes.status, 401);

  // Valid Stripe signature succeeds and attributes to v2's x.com / organic_social session!
  const goodReq = new Request(`https://in.example.com/v1/webhooks/revenue/${siteId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${tsSec},v1=${sigHex}` },
    body: stripeBody,
  });
  const goodRes = await mod.handleRevenueWebhook(goodReq, db, siteId, now);
  assert.equal(goodRes.status, 200);
  const goodJson = await goodRes.json();
  assert.equal(goodJson.deduplicated, false);
  assert.equal(goodJson.amount_usd, 21.6);

  // Replay of same Stripe order is idempotently deduplicated
  const dupReq = new Request(`https://in.example.com/v1/webhooks/revenue/${siteId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${tsSec},v1=${sigHex}` },
    body: stripeBody,
  });
  const dupRes = await mod.handleRevenueWebhook(dupReq, db, siteId, now);
  assert.equal(dupRes.status, 200);
  assert.equal((await dupRes.json()).deduplicated, true);

  // Generic signed webhook with X-PVUV-Signature
  const genBody = JSON.stringify({ order_id: 'ord_gen_1', amount: 10, currency: 'USD', visitor_id: 'v3', product: 'Addon' });
  const genSig = await mod.hmacHex('whsec_test_secret_123', genBody);
  const genReq = new Request(`https://in.example.com/v1/webhooks/revenue/${siteId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pvuv-signature': genSig },
    body: genBody,
  });
  const genRes = await mod.handleRevenueWebhook(genReq, db, siteId, now);
  assert.equal(genRes.status, 200);

  // Revenue analytics + RPV across Overview & Breakdowns
  const rev = await mod.revenueAnalytics(db, siteId, periodToday);
  assert.equal(rev.summary.orders, 3);
  assert.equal(rev.summary.revenue, 80.6); // 49 + 21.6 + 10
  assert.equal(rev.summary.paying_visitors, 3);
  assert.ok(rev.summary.rpv > 26);

  const srcBd = await mod.breakdown(db, siteId, 'source', periodToday);
  const xRow = srcBd.rows.find((r) => r.key === 'x.com');
  assert.equal(xRow.revenue, 21.6);
  assert.equal(xRow.rpv, 21.6);
});

test('7. Timeline Annotations CRUD & Period-over-Period Comparison (overview + timeseries)', async () => {
  const db = createD1();
  const { siteId, periodToday } = seedFixture(db);

  // Annotations CRUD
  const created = await mod.createAnnotation(db, siteId, {
    event_date: '2026-07-10',
    title: 'Shipped v2.4 checkout fix',
    category: 'release',
    url: 'https://github.com/example/repo/pull/42',
  }, Date.parse('2026-07-10T12:00:00Z'));
  assert.ok(created.id > 0);
  assert.equal(created.category, 'release');

  const listed = await mod.listAnnotations(db, siteId);
  assert.equal(listed.annotations.length, 1);
  assert.equal(listed.annotations[0].title, 'Shipped v2.4 checkout fix');

  const updated = await mod.updateAnnotation(db, siteId, created.id, { title: 'Shipped v2.4.1 hotfix', category: 'incident' });
  assert.equal(updated.title, 'Shipped v2.4.1 hotfix');
  assert.equal(updated.category, 'incident');

  const deleted = await mod.deleteAnnotation(db, siteId, created.id);
  assert.equal(deleted.ok, true);
  assert.equal((await mod.listAnnotations(db, siteId)).annotations.length, 0);

  // Period-over-Period Comparison: today (Jul 10) vs yesterday (Jul 9)
  const ovCmp = await mod.overview(db, siteId, periodToday, [], true);
  assert.ok(ovCmp.previous, 'previous period summary returned');
  assert.equal(ovCmp.previous.uv_clean, 1, 'Jul 9 had 1 clean visitor (v4)');
  assert.equal(ovCmp.uv_clean, 3, 'Jul 10 has 3 clean visitors (v1, v2, v3)');
  assert.equal(ovCmp.deltas.uv, 200, '+200% visitors vs yesterday');

  const tsCmp = await mod.timeseries(db, siteId, 'pv', periodToday, 'hour', [], true);
  assert.ok(tsCmp.previous, 'previous timeseries returned');
  assert.equal(tsCmp.points.length, tsCmp.previous.points.length);
  assert.equal(tsCmp.points[0].day, '2026-07-10');
});
