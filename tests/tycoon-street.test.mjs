import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

// Bundle Concept C modules into a temp ESM for Node testing
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-tycoon-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('shared/tycoon.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/queries.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/street-queries.ts'))};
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

test('1. Level thresholds (Lv.1–Lv.5) & building archetype inference', () => {
  assert.equal(mod.computeSiteLevel(0).level, 1);
  assert.equal(mod.computeSiteLevel(29).level, 1);
  assert.equal(mod.computeSiteLevel(29).remaining, 1);
  assert.equal(mod.computeSiteLevel(30).level, 2);
  assert.equal(mod.computeSiteLevel(149).level, 2);
  assert.equal(mod.computeSiteLevel(150).level, 3);
  assert.equal(mod.computeSiteLevel(499).level, 3);
  assert.equal(mod.computeSiteLevel(500).level, 4);
  assert.equal(mod.computeSiteLevel(2499).level, 4);
  const lv5 = mod.computeSiteLevel(2500);
  assert.equal(lv5.level, 5);
  assert.equal(lv5.next, null);
  assert.equal(lv5.progress_pct, 100);
  assert.equal(mod.computeSiteLevel(125000).level, 5);

  assert.equal(mod.inferBuildingArchetype({ site_id: 's1', name: 'Imgredo', domains: ['imgredo.com'], level: 3 }), 'tool');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's2', name: 'Squad Wrapped', domains: ['squadwrapped.com'], level: 3 }), 'game');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's3', name: 'MotifSmith', domains: ['motifsmith.com'], level: 2 }), 'content');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's4', name: 'Tiny Site', domains: ['tiny.dev'], level: 1 }), 'starter');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's5', name: 'Any Mega Site', domains: ['mega.io'], level: 5 }), 'flagship');
});

test('2. Business Grade (S/A+/A/B/C/D) sub-scores, normalization, and Street aggregate grade', () => {
  // Idle 0-traffic site returns neutral '–'
  const empty = mod.computeBusinessGrade({
    visitors: 0, pageviews: 0, clean_count: 0, suspect_count: 0, bot_count: 0, crawler_count: 0, friction_count: 0,
  });
  assert.equal(empty.grade, '–');
  assert.equal(empty.has_data, false);

  // Healthy high-performing site with fast CWV & revenue -> S / A+
  const star = mod.computeBusinessGrade({
    visitors: 600, pageviews: 1800, clean_count: 1760, suspect_count: 20, bot_count: 15, crawler_count: 5,
    friction_count: 0, js_errors: 0, goals_count: 45, revenue_total: 420,
    bounce_rate: 0.25, avg_duration_ms: 110_000, lcp_ms: 1600, cls: 0.03, inp_ms: 90,
  });
  assert.equal(star.has_data, true);
  assert.ok(['S', 'A+'].includes(star.grade), `expected S or A+, got ${star.grade} (${star.score})`);
  assert.equal(star.sub_scores.ux_health, 100);
  assert.equal(star.sub_scores.speed_vitals, 100);

  // Missing vitals re-normalizes cleanly without artificial penalty
  const noVitals = mod.computeBusinessGrade({
    visitors: 120, pageviews: 260, clean_count: 250, suspect_count: 5, bot_count: 5, crawler_count: 0,
    friction_count: 0, goals_count: 4,
  });
  assert.equal(noVitals.sub_scores.speed_vitals, null);
  assert.ok(noVitals.score >= 82, `expected >=82 without vitals penalty, got ${noVitals.score}`);

  // High bot ratio + heavy JS errors -> D or C
  const troubled = mod.computeBusinessGrade({
    visitors: 50, pageviews: 200, clean_count: 60, suspect_count: 10, bot_count: 110, crawler_count: 20,
    friction_count: 18, js_errors: 8, bounce_rate: 0.88, lcp_ms: 6200,
  });
  assert.ok(['C', 'D'].includes(troubled.grade), `expected C or D, got ${troubled.grade} (${troubled.score})`);

  // Street grade ignores 0-traffic sites
  const street = mod.computeStreetGrade([
    { visitors: 0, pageviews: 0, grade_score: 0, has_data: false },
    { visitors: 600, pageviews: 1800, grade_score: star.score, has_data: true },
  ]);
  assert.equal(street.score, star.score);
  assert.equal(street.grade, star.grade);
});

test('3. Batched sitesStreetSummary & siteBriefing against D1 fixture', async () => {
  const db = createD1();
  const now = Date.parse('2026-07-10T18:00:00Z');
  const dayStart = Date.parse('2026-07-10T00:00:00Z');
  const prevStart = Date.parse('2026-07-09T00:00:00Z');

  // Seed 3 sites: Imgredo (tool, healthy + revenue), Squad Wrapped (game, friction + 404 + bots), QuietBlog (0 traffic)
  const insSite = db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at)
     VALUES (?, 'admin', ?, ?, 'UTC', ?)`
  );
  insSite.run('s_img', 'Imgredo', '["imgredo.com"]', prevStart);
  insSite.run('s_sqd', 'Squad Wrapped', '["squadwrapped.com"]', prevStart);
  insSite.run('s_quiet', 'QuietBlog', '["quiet.blog"]', prevStart);

  // Seed rollup_site_daily for yesterday (Jul 9) for 7d testing
  db.sqlite.prepare(`
    INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, suspect_count, bot_count, crawler_count, conversions, revenue_usd)
    VALUES ('s_img', '2026-07-09', 100, 45, 50, 95, 2, 2, 1, 5, 30.0)
  `).run();

  // Seed today's sessions
  const insSe = db.sqlite.prepare(`
    INSERT INTO sessions (session_id, site_id, visitor_id, started_at, last_active_at, last_pageview_at, duration_ms, pageviews, is_bounce, entry_page, exit_page, source, channel, verdict)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '/', '/', ?, 'organic_search', ?)
  `);
  // Imgredo: 2 clean human sessions from google.com
  insSe.run('se_i1', 's_img', 'vi1', dayStart + 10 * 3600e3, dayStart + 10 * 3600e3 + 90e3, dayStart + 10 * 3600e3 + 80e3, 90e3, 3, 0, 'google.com', 'clean');
  insSe.run('se_i2', 's_img', 'vi2', dayStart + 14 * 3600e3, dayStart + 14 * 3600e3 + 60e3, dayStart + 14 * 3600e3 + 50e3, 60e3, 2, 0, 'google.com', 'clean');
  // Previous day session for Imgredo PoP comparison
  insSe.run('se_iprev', 's_img', 'vi0', prevStart + 10 * 3600e3, prevStart + 10 * 3600e3 + 40e3, prevStart + 10 * 3600e3 + 35e3, 40e3, 1, 0, 'google.com', 'clean');
  // Squad Wrapped: 1 clean session + 1 bot session
  insSe.run('se_s1', 's_sqd', 'vs1', dayStart + 14 * 3600e3, dayStart + 14 * 3600e3 + 25e3, dayStart + 14 * 3600e3 + 20e3, 25e3, 2, 0, 'x.com', 'clean');
  insSe.run('se_sbot', 's_sqd', 'vsbot', dayStart + 15 * 3600e3, dayStart + 15 * 3600e3 + 1e3, dayStart + 15 * 3600e3 + 1e3, 1e3, 1, 1, null, 'bot');

  // Seed events_202607
  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202607 (
      eid, site_id, ts, created_at, event, url, hostname, path, ref_domain,
      visitor_id, session_id, verdict, duration_ms, scroll_depth,
      lcp_ms, cls, inp_ms, err_count, rage_count, dead_count, quick_back_count, http_status,
      revenue, revenue_usd, props
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Imgredo today: hour 10 + hour 14, fast LCP, 1 purchase goal ($49)
  insEv.run('ei1', 's_img', dayStart + 10 * 3600e3 + 1000, dayStart + 10 * 3600e3 + 1000, 'pageview', 'https://imgredo.com/', 'imgredo.com', '/', 'google.com', 'vi1', 'se_i1', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);
  insEv.run('ei2', 's_img', dayStart + 10 * 3600e3 + 5000, dayStart + 10 * 3600e3 + 5000, 'page_leave', 'https://imgredo.com/', 'imgredo.com', '/', 'google.com', 'vi1', 'se_i1', 'clean', 90000, 85, 1450, 0.02, 80, 0, 0, 0, 0, 200, null, null, null);
  insEv.run('ei3', 's_img', dayStart + 14 * 3600e3 + 1000, dayStart + 14 * 3600e3 + 1000, 'pageview', 'https://imgredo.com/compress', 'imgredo.com', '/compress', 'google.com', 'vi2', 'se_i2', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);
  insEv.run('ei4', 's_img', dayStart + 14 * 3600e3 + 9000, dayStart + 14 * 3600e3 + 9000, 'purchase', 'https://imgredo.com/compress', 'imgredo.com', '/compress', 'google.com', 'vi2', 'se_i2', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, 49, 49, null);
  // Imgredo yesterday event (for briefing PoP comparison)
  insEv.run('ei0', 's_img', prevStart + 10 * 3600e3 + 1000, prevStart + 10 * 3600e3 + 1000, 'pageview', 'https://imgredo.com/', 'imgredo.com', '/', 'google.com', 'vi0', 'se_iprev', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);

  // Squad Wrapped today: hour 14 human + friction (1 rage, 2 dead, 1 JS error) + 1 404; hour 15 bot hit
  insEv.run('es1', 's_sqd', dayStart + 14 * 3600e3 + 1000, dayStart + 14 * 3600e3 + 1000, 'pageview', 'https://squadwrapped.com/', 'squadwrapped.com', '/', 'x.com', 'vs1', 'se_s1', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);
  insEv.run('es2', 's_sqd', dayStart + 14 * 3600e3 + 4000, dayStart + 14 * 3600e3 + 4000, 'page_leave', 'https://squadwrapped.com/', 'squadwrapped.com', '/', 'x.com', 'vs1', 'se_s1', 'clean', 25000, 50, 2100, 0.04, 120, 1, 1, 2, 0, 200, null, null, JSON.stringify({ err: [{ m: 'TypeError: chart null (app.js:12)', n: 1 }] }));
  insEv.run('es3', 's_sqd', dayStart + 14 * 3600e3 + 6000, dayStart + 14 * 3600e3 + 6000, '404', 'https://squadwrapped.com/old-wrap', 'squadwrapped.com', '/old-wrap', 'x.com', 'vs1', 'se_s1', 'clean', null, null, null, null, null, 0, 0, 0, 0, 404, null, null, null);
  insEv.run('es4', 's_sqd', dayStart + 15 * 3600e3 + 1000, dayStart + 15 * 3600e3 + 1000, 'pageview', 'https://squadwrapped.com/', 'squadwrapped.com', '/', null, 'vsbot', 'se_sbot', 'bot', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);

  const sitesMeta = [
    { site_id: 's_img', name: 'Imgredo', allowed_domains: '["imgredo.com"]', timezone: 'UTC' },
    { site_id: 's_sqd', name: 'Squad Wrapped', allowed_domains: '["squadwrapped.com"]', timezone: 'UTC' },
    { site_id: 's_quiet', name: 'QuietBlog', allowed_domains: '["quiet.blog"]', timezone: 'UTC' },
  ];

  // Test `today` street summary
  const todayRes = await mod.sitesStreetSummary(db, sitesMeta, 'today', now);
  assert.equal(todayRes.sites.length, 3);
  assert.equal(todayRes.hourly_labels.length, 24);

  const img = todayRes.sites.find((s) => s.site_id === 's_img');
  assert.equal(img.visitors, 2);
  assert.equal(img.pageviews, 2);
  assert.equal(img.human_share, 100);
  assert.equal(img.blocked_bots, 0);
  assert.equal(img.goals_count, 1);
  assert.equal(img.revenue_total, 49);
  assert.equal(img.friction_count, 0);
  assert.equal(img.top_source, 'google.com');
  assert.equal(img.hourly_visitors[10].visitors, 1);
  assert.equal(img.hourly_visitors[14].visitors, 1);
  assert.ok(['S', 'A+', 'A'].includes(img.business_grade), `expected Imgredo >=A, got ${img.business_grade}`);

  const sqd = todayRes.sites.find((s) => s.site_id === 's_sqd');
  assert.equal(sqd.visitors, 2); // 1 human + 1 bot pageview visitor
  assert.equal(sqd.blocked_bots, 1);
  assert.equal(sqd.human_share, 50);
  assert.equal(sqd.friction_count, 5, '1 rage + 2 dead + 1 error + 1 404 = 5');
  assert.equal(sqd.friction_breakdown.hits_404, 1);
  assert.equal(sqd.hourly_visitors[14].visitors, 1);
  assert.equal(sqd.hourly_visitors[15].bots, 1);

  const quiet = todayRes.sites.find((s) => s.site_id === 's_quiet');
  assert.equal(quiet.visitors, 0);
  assert.equal(quiet.business_grade, '–');
  assert.equal(quiet.level, 1);

  assert.equal(todayRes.totals.visitors, 4);
  assert.equal(todayRes.totals.blocked_bots, 1);
  assert.equal(todayRes.totals.friction_count, 5);
  assert.equal(todayRes.totals.revenue_total, 49);

  // Test `7d` multi-day hybrid (rollup + today live) -> Imgredo crosses Lv.2 (45 + 2 = 47 >= 30)!
  const weekRes = await mod.sitesStreetSummary(db, sitesMeta, '7d', now);
  const img7d = weekRes.sites.find((s) => s.site_id === 's_img');
  assert.equal(img7d.visitors, 47);
  assert.equal(img7d.level, 2);
  assert.equal(img7d.archetype_default, 'tool');
  assert.equal(img7d.revenue_total, 79); // 30 rollup + 49 today

  // Test `siteBriefing` for Squad Wrapped (prioritizes JS error fix) and Imgredo (revenue highlight + PoP +100%)
  const periodToday = mod.parsePeriod('today', 'UTC', now);
  const sqdBrief = await mod.siteBriefing(db, { site_id: 's_sqd', name: 'Squad Wrapped', allowed_domains: '["squadwrapped.com"]' }, periodToday);
  assert.equal(sqdBrief.bullets.priority_fix.kind, 'js_error');
  assert.equal(sqdBrief.bullets.priority_fix.target_hash, '#friction');
  assert.equal(sqdBrief.friction_summary.errors, 1);
  assert.equal(sqdBrief.friction_summary.hits_404, 1);

  const imgBrief = await mod.siteBriefing(db, { site_id: 's_img', name: 'Imgredo', allowed_domains: '["imgredo.com"]' }, periodToday);
  assert.equal(imgBrief.bullets.highlight.kind, 'revenue');
  assert.equal(imgBrief.bullets.priority_fix.kind, 'healthy');
  assert.equal(imgBrief.bullets.period_delta.uv_delta_pct, 100);
  assert.equal(imgBrief.vitals_snapshot.lcp_p75, 1450);
});

test('4. Pre-generated transparent 3D clay .webp assets exist and have valid RIFF/WEBP headers', () => {
  const dir = path.resolve('workers/console/public/assets/tycoon');
  const expected = [
    'building-starter.webp',
    'building-tool.webp',
    'building-game.webp',
    'building-content.webp',
    'building-flagship.webp',
    'prop-bot-shield.webp',
  ];
  for (const name of expected) {
    const fp = path.join(dir, name);
    assert.ok(fs.existsSync(fp), `missing asset ${name}`);
    const buf = fs.readFileSync(fp);
    assert.ok(buf.length > 5000, `asset ${name} unexpectedly tiny (${buf.length}B)`);
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF', `${name} RIFF header`);
    assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP', `${name} WEBP header`);
  }
});
