import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

// Bundle Site Town 2.0 + Street API modules into a temp ESM for Node testing
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-tycoon-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('shared/tycoon.ts'))};
export * from ${JSON.stringify(path.resolve('shared/town-layout.ts'))};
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

test('1. Level thresholds (Lv.1–Lv.5) & 12-archetype zero-cloning semantic classifier', () => {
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

  // All 12 styles are registered and Lv.1 sites NEVER collapse into identical 'starter' kiosks
  assert.equal(mod.BUILDING_STYLES.length, 12);
  assert.equal(mod.normalizeArchetype('game'), 'arcade');

  assert.equal(mod.inferBuildingArchetype({ site_id: 's1', name: 'Krillion Unlimited', domains: ['unlimited-krillion.com'], level: 5 }), 'flagship');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's2', name: 'Drag Bike 201m', domains: ['dragbike201.com'], level: 1 }), 'racing');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's3', name: 'Seltenfund', domains: ['seltenfund.com'], level: 1 }), 'chalet');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's4', name: 'Middle Word', domains: ['middleword.games'], level: 1 }), 'puzzle');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's5', name: 'DLE Arena', domains: ['dlearena.com'], level: 2 }), 'puzzle');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's6', name: 'stepintoscene', domains: ['stepintoscene.com'], level: 1 }), 'cinema');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's7', name: 'Remove Background From Video', domains: ['removebackgroundfromvideo.org'], level: 1 }), 'cinema');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's8', name: 'rapvideo.si', domains: ['rapvideo.si'], level: 1 }), 'music');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's9', name: 'MotifSmith', domains: ['motifsmith.com'], level: 2 }), 'gallery');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's10', name: 'Retire Growth', domains: ['retiregrowth.com'], level: 1 }), 'bank');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's11', name: 'EulogyFor', domains: ['eulogyfor.com'], level: 1 }), 'content');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's12', name: 'Imgredo', domains: ['imgredo.com'], level: 1 }), 'tool');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's13', name: 'FileCompressor', domains: ['filecompressor.dev'], level: 1 }), 'starter');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's14', name: 'Squad Wrapped', domains: ['squadwrapped.com'], level: 1 }), 'arcade');
  assert.equal(mod.inferBuildingArchetype({ site_id: 's15', name: 'Classroom Games', domains: ['classroom-games.net'], level: 1 }), 'arcade');
});

test('2. Business Grade (S/A+/A/B/C/D) sub-scores, normalization, and Street aggregate grade', () => {
  const empty = mod.computeBusinessGrade({
    visitors: 0, pageviews: 0, clean_count: 0, suspect_count: 0, bot_count: 0, crawler_count: 0, friction_count: 0,
  });
  assert.equal(empty.grade, '–');
  assert.equal(empty.has_data, false);

  const star = mod.computeBusinessGrade({
    visitors: 600, pageviews: 1800, clean_count: 1760, suspect_count: 20, bot_count: 15, crawler_count: 5,
    friction_count: 0, js_errors: 0, goals_count: 45, revenue_total: 420,
    bounce_rate: 0.25, avg_duration_ms: 110_000, lcp_ms: 1600, cls: 0.03, inp_ms: 90,
  });
  assert.equal(star.has_data, true);
  assert.ok(['S', 'A+'].includes(star.grade), `expected S or A+, got ${star.grade} (${star.score})`);
  assert.equal(star.sub_scores.ux_health, 100);
  assert.equal(star.sub_scores.speed_vitals, 100);

  const noVitals = mod.computeBusinessGrade({
    visitors: 120, pageviews: 260, clean_count: 250, suspect_count: 5, bot_count: 5, crawler_count: 0,
    friction_count: 0, goals_count: 4,
  });
  assert.equal(noVitals.sub_scores.speed_vitals, null);
  assert.ok(noVitals.score >= 82, `expected >=82 without vitals penalty, got ${noVitals.score}`);

  const troubled = mod.computeBusinessGrade({
    visitors: 50, pageviews: 200, clean_count: 60, suspect_count: 10, bot_count: 110, crawler_count: 20,
    friction_count: 18, js_errors: 8, bounce_rate: 0.88, lcp_ms: 6200,
  });
  assert.ok(['C', 'D'].includes(troubled.grade), `expected C or D, got ${troubled.grade} (${troubled.score})`);

  const street = mod.computeStreetGrade([
    { visitors: 0, pageviews: 0, grade_score: 0, has_data: false },
    { visitors: 600, pageviews: 1800, grade_score: star.score, has_data: true },
  ]);
  assert.equal(street.score, star.score);
  assert.equal(street.grade, star.grade);
});

test('3. Batched sitesStreetSummary (including hourly24h & source_mix) & siteBriefing against D1 fixture', async () => {
  const db = createD1();
  const now = Date.parse('2026-07-10T18:00:00Z');
  const dayStart = Date.parse('2026-07-10T00:00:00Z');
  const prevStart = Date.parse('2026-07-09T00:00:00Z');

  const insSite = db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, created_at)
     VALUES (?, 'admin', ?, ?, 'UTC', ?)`
  );
  insSite.run('s_img', 'Imgredo', '["imgredo.com"]', prevStart);
  insSite.run('s_sqd', 'Squad Wrapped', '["squadwrapped.com"]', prevStart);
  insSite.run('s_quiet', 'QuietBlog', '["quiet.blog"]', prevStart);

  db.sqlite.prepare(`
    INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, suspect_count, bot_count, crawler_count, conversions, revenue_usd)
    VALUES ('s_img', '2026-07-09', 100, 45, 50, 95, 2, 2, 1, 5, 30.0)
  `).run();

  const insSe = db.sqlite.prepare(`
    INSERT INTO sessions (session_id, site_id, visitor_id, started_at, last_active_at, last_pageview_at, duration_ms, pageviews, is_bounce, entry_page, exit_page, source, channel, verdict)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '/', '/', ?, 'organic_search', ?)
  `);
  insSe.run('se_i1', 's_img', 'vi1', dayStart + 10 * 3600e3, dayStart + 10 * 3600e3 + 90e3, dayStart + 10 * 3600e3 + 80e3, 90e3, 3, 0, 'google.com', 'clean');
  insSe.run('se_i2', 's_img', 'vi2', dayStart + 14 * 3600e3, dayStart + 14 * 3600e3 + 60e3, dayStart + 14 * 3600e3 + 50e3, 60e3, 2, 0, 'chatgpt.com', 'clean');
  insSe.run('se_iprev', 's_img', 'vi0', prevStart + 10 * 3600e3, prevStart + 10 * 3600e3 + 40e3, prevStart + 10 * 3600e3 + 35e3, 40e3, 1, 0, 'google.com', 'clean');
  insSe.run('se_s1', 's_sqd', 'vs1', dayStart + 14 * 3600e3, dayStart + 14 * 3600e3 + 25e3, dayStart + 14 * 3600e3 + 20e3, 25e3, 2, 0, 'x.com', 'clean');
  insSe.run('se_sbot', 's_sqd', 'vsbot', dayStart + 15 * 3600e3, dayStart + 15 * 3600e3 + 1e3, dayStart + 15 * 3600e3 + 1e3, 1e3, 1, 1, null, 'bot');

  const insEv = db.sqlite.prepare(`
    INSERT INTO events_202607 (
      eid, site_id, ts, created_at, event, url, hostname, path, ref_domain,
      visitor_id, session_id, verdict, duration_ms, scroll_depth,
      lcp_ms, cls, inp_ms, err_count, rage_count, dead_count, quick_back_count, http_status,
      revenue, revenue_usd, props
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insEv.run('ei1', 's_img', dayStart + 10 * 3600e3 + 1000, dayStart + 10 * 3600e3 + 1000, 'pageview', 'https://imgredo.com/', 'imgredo.com', '/', 'google.com', 'vi1', 'se_i1', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);
  insEv.run('ei2', 's_img', dayStart + 10 * 3600e3 + 5000, dayStart + 10 * 3600e3 + 5000, 'page_leave', 'https://imgredo.com/', 'imgredo.com', '/', 'google.com', 'vi1', 'se_i1', 'clean', 90000, 85, 1450, 0.02, 80, 0, 0, 0, 0, 200, null, null, null);
  insEv.run('ei3', 's_img', dayStart + 14 * 3600e3 + 1000, dayStart + 14 * 3600e3 + 1000, 'pageview', 'https://imgredo.com/compress', 'imgredo.com', '/compress', 'chatgpt.com', 'vi2', 'se_i2', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);
  insEv.run('ei4', 's_img', dayStart + 14 * 3600e3 + 9000, dayStart + 14 * 3600e3 + 9000, 'purchase', 'https://imgredo.com/compress', 'imgredo.com', '/compress', 'chatgpt.com', 'vi2', 'se_i2', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, 49, 49, null);
  insEv.run('ei0', 's_img', prevStart + 10 * 3600e3 + 1000, prevStart + 10 * 3600e3 + 1000, 'pageview', 'https://imgredo.com/', 'imgredo.com', '/', 'google.com', 'vi0', 'se_iprev', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);

  insEv.run('es1', 's_sqd', dayStart + 14 * 3600e3 + 1000, dayStart + 14 * 3600e3 + 1000, 'pageview', 'https://squadwrapped.com/', 'squadwrapped.com', '/', 'x.com', 'vs1', 'se_s1', 'clean', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);
  insEv.run('es2', 's_sqd', dayStart + 14 * 3600e3 + 4000, dayStart + 14 * 3600e3 + 4000, 'page_leave', 'https://squadwrapped.com/', 'squadwrapped.com', '/', 'x.com', 'vs1', 'se_s1', 'clean', 25000, 50, 2100, 0.04, 120, 1, 1, 2, 0, 200, null, null, JSON.stringify({ err: [{ m: 'TypeError: chart null (app.js:12)', n: 1 }] }));
  insEv.run('es3', 's_sqd', dayStart + 14 * 3600e3 + 6000, dayStart + 14 * 3600e3 + 6000, '404', 'https://squadwrapped.com/old-wrap', 'squadwrapped.com', '/old-wrap', 'x.com', 'vs1', 'se_s1', 'clean', null, null, null, null, null, 0, 0, 0, 0, 404, null, null, null);
  insEv.run('es4', 's_sqd', dayStart + 15 * 3600e3 + 1000, dayStart + 15 * 3600e3 + 1000, 'pageview', 'https://squadwrapped.com/', 'squadwrapped.com', '/', null, 'vsbot', 'se_sbot', 'bot', null, null, null, null, null, 0, 0, 0, 0, 200, null, null, null);

  const sitesMeta = [
    { site_id: 's_img', name: 'Imgredo', allowed_domains: '["imgredo.com"]', timezone: 'UTC' },
    { site_id: 's_sqd', name: 'Squad Wrapped', allowed_domains: '["squadwrapped.com"]', timezone: 'UTC' },
    { site_id: 's_quiet', name: 'QuietBlog', allowed_domains: '["quiet.blog"]', timezone: 'UTC' },
  ];

  const todayRes = await mod.sitesStreetSummary(db, sitesMeta, 'today', now);
  assert.equal(todayRes.sites.length, 3);
  assert.equal(todayRes.hourly_labels.length, 24);
  assert.equal(todayRes.hourly24h.length, 24);
  assert.equal(todayRes.hourly24h[10].visitors, 1);
  assert.equal(todayRes.hourly24h[14].visitors, 2);
  assert.equal(todayRes.hourly24h[14].conversions, 1);
  assert.equal(todayRes.hourly24h[15].bots, 1);

  const img = todayRes.sites.find((s) => s.site_id === 's_img');
  assert.equal(img.visitors, 2);
  assert.equal(img.pageviews, 2);
  assert.equal(img.human_share, 100);
  assert.equal(img.blocked_bots, 0);
  assert.equal(img.goals_count, 1);
  assert.equal(img.revenue_total, 49);
  assert.equal(img.friction_count, 0);
  assert.equal(img.source_mix.search, 1);
  assert.equal(img.source_mix.ai, 1);
  assert.equal(img.hourly_visitors[10].visitors, 1);
  assert.equal(img.hourly_visitors[14].visitors, 1);
  assert.equal(img.hourly_visitors[14].conversions, 1);
  assert.ok(['S', 'A+', 'A'].includes(img.business_grade), `expected Imgredo >=A, got ${img.business_grade}`);

  const sqd = todayRes.sites.find((s) => s.site_id === 's_sqd');
  assert.equal(sqd.visitors, 2);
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
  assert.equal(quiet.archetype_default, 'content');

  assert.equal(todayRes.totals.visitors, 4);
  assert.equal(todayRes.totals.blocked_bots, 1);
  assert.equal(todayRes.totals.friction_count, 5);
  assert.equal(todayRes.totals.revenue_total, 49);

  const weekRes = await mod.sitesStreetSummary(db, sitesMeta, '7d', now);
  const img7d = weekRes.sites.find((s) => s.site_id === 's_img');
  assert.equal(img7d.visitors, 47);
  assert.equal(img7d.level, 2);
  assert.equal(img7d.archetype_default, 'tool');
  assert.equal(img7d.revenue_total, 79);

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

test('4. Procedural Town Layout scalability & invariants for N = 0, 1, 4, 12, 18, 36, 45, 80, 120 sites', () => {
  const real18 = [
    { site_id: 'Hy9hdxr5', name: 'Krillion Unlimited', domains: ['unlimited-krillion.com'], visitors: 5094, level: 5 },
    { site_id: 'KrJYVb6k', name: 'MotifSmith', domains: ['motifsmith.com'], visitors: 76, level: 2 },
    { site_id: 'BcAKPYme', name: 'DLE Arena', domains: ['dlearena.com'], visitors: 47, level: 2 },
    { site_id: 'FB74QkQW', name: 'Middle Word', domains: ['middleword.games'], visitors: 30, level: 2 },
    { site_id: 'pvWpXXGD', name: 'Classroom Games', domains: ['classroom-games.net'], visitors: 17, level: 1 },
    { site_id: 'q3ef2LEP', name: 'Farflung Play', domains: ['farflungplay.com'], visitors: 14, level: 1 },
    { site_id: 'vjWH8Wyx', name: 'stepintoscene', domains: ['stepintoscene.com'], visitors: 13, level: 1 },
    { site_id: 'k3ZaYb5x', name: 'Drag Bike 201m', domains: ['dragbike201.com'], visitors: 11, level: 1 },
    { site_id: 'uKDwvkoY', name: 'EulogyFor', domains: ['eulogyfor.com'], visitors: 9, level: 1 },
    { site_id: 'sqwr2026', name: 'Squad Wrapped', domains: ['squadwrapped.com'], visitors: 8, level: 1 },
    { site_id: 'KRZJbS5V', name: 'FileCompressor', domains: ['filecompressor.dev'], visitors: 6, level: 1 },
    { site_id: 'PMBcsQEb', name: 'AnimatePicture', domains: ['animatepicture.net'], visitors: 4, level: 1 },
    { site_id: 'zJYGgLL5', name: 'Retire Growth', domains: ['retiregrowth.com'], visitors: 3, level: 1 },
    { site_id: 'pdugt7Cr', name: 'ClassBlitz', domains: ['classblitz.com'], visitors: 3, level: 1 },
    { site_id: 'mJPPQhhs', name: 'Remove Background From Video', domains: ['removebackgroundfromvideo.org'], visitors: 2, level: 1 },
    { site_id: 'AvJqk6H5', name: 'Seltenfund', domains: ['seltenfund.com'], visitors: 2, level: 1 },
    { site_id: 'MpdANWg4', name: 'Imgredo', domains: ['imgredo.com'], visitors: 1, level: 1 },
    { site_id: 'Z8vqZFmu', name: 'rapvideo.si', domains: ['rapvideo.si'], visitors: 0, level: 1 },
  ];

  const synthPrefixes = ['Race', 'Word', 'Alpine', 'Video', 'Beat', 'Pixel', 'Wealth', 'Story', 'PhotoTool', 'Arcade', 'ZipMini', 'Studio'];

  function makeSites(n) {
    const out = [];
    for (let i = 0; i < n; i++) {
      if (i < real18.length) {
        out.push(real18[i]);
      } else {
        const p = synthPrefixes[i % synthPrefixes.length];
        out.push({
          site_id: `sim_${String(i).padStart(3, '0')}`,
          name: `${p} Hub ${i + 1}`,
          domains: [`${p.toLowerCase()}${i + 1}.app`],
          visitors: Math.max(0, 120 - i),
          level: i < 25 ? 2 : 1,
        });
      }
    }
    return out;
  }

  for (const n of [0, 1, 4, 12, 18, 36, 45, 80, 120]) {
    const input = makeSites(n);
    const layout = mod.computeTownLayout(input);

    // 1. Every site receives a unique lot coordinate
    assert.equal(layout.lots.length, n, `N=${n}: lot count mismatch`);
    const coordSet = new Set();
    const lotById = new Map();
    for (const lot of layout.lots) {
      const key = `${lot.u.toFixed(2)},${lot.v.toFixed(2)}`;
      assert.ok(!coordSet.has(key), `N=${n}: duplicate lot coordinate ${key}`);
      coordSet.add(key);
      lotById.set(lot.lotId, lot);
    }

    // 2. Minimum screen-space distance between any two building footprints exceeds overlap threshold
    for (let i = 0; i < layout.lots.length; i++) {
      for (let j = i + 1; j < layout.lots.length; j++) {
        const a = layout.lots[i];
        const b = layout.lots[j];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        assert.ok(
          dist >= mod.MIN_SITE_LOT_SCREEN_DISTANCE,
          `N=${n}: overlap risk between ${a.lotId} and ${b.lotId}: dist=${dist.toFixed(1)} < ${mod.MIN_SITE_LOT_SCREEN_DISTANCE}`,
        );
      }
    }

    // Also verify no building overlaps Fountain or Station landmarks
    for (const lot of layout.lots) {
      for (const lm of layout.landmarks) {
        const dist = Math.hypot(lot.x - lm.x, lot.y - lm.y);
        assert.ok(
          dist >= 120,
          `N=${n}: building ${lot.lotId} too close to landmark ${lm.id}: dist=${dist.toFixed(1)}`,
        );
      }
    }

    // 3. Every lot connects to a valid road waypoint reachable from tram-stop via BFS
    for (const lot of layout.lots) {
      assert.ok(layout.roadNodes[lot.roadNodeId], `N=${n}: missing road node ${lot.roadNodeId}`);
      const roadPath = mod.findRoadPath(layout, layout.tramNodeId, lot.roadNodeId);
      assert.ok(roadPath.length >= 2, `N=${n}: unreachable lot ${lot.lotId} from tram-stop`);
    }

    // 4. Adjacent lots on the same block NEVER share the same building sprite (when unlocked)
    for (const lot of layout.lots) {
      if (lot.isManualStyle) continue;
      for (const nId of lot.neighborLotIds) {
        const nb = lotById.get(nId);
        if (!nb || nb.blockId !== lot.blockId || nb.isManualStyle) continue;
        assert.notEqual(
          lot.style,
          nb.style,
          `N=${n}: adjacent lots ${lot.lotId} (${lot.siteName}) & ${nb.lotId} (${nb.siteName}) cloned style ${lot.style}`,
        );
      }
    }

    // Ring & Canal checks
    if (n <= 6) {
      assert.equal(layout.isSmallTownTrim, true, `N=${n}: should enable small-town trim`);
      assert.equal(layout.hasCanal, false, `N=${n}: should not have outer canal`);
    } else if (n <= 18) {
      assert.equal(layout.isSmallTownTrim, false);
      assert.equal(layout.hasCanal, false);
      assert.equal(layout.maxRing, 1);
    } else {
      assert.equal(layout.hasCanal, true, `N=${n}: should activate canal moat + bridges`);
      assert.equal(layout.bridges.length, 4, `N=${n}: should build 4 canal bridges`);
      assert.ok(layout.maxRing >= 2, `N=${n}: should expand into Ring 2+`);
      if (n >= 80) assert.ok(layout.maxRing >= 3, `N=${n}: should expand into Ring 3+`);
    }
  }

  // Verify the live 18 sites showcase rich architectural diversity (>=10 distinct building styles!)
  const live18Layout = mod.computeTownLayout(real18);
  const distinctStyles = new Set(live18Layout.lots.map((l) => l.style));
  assert.ok(
    distinctStyles.size >= 10,
    `expected >=10 distinct building styles across live 18 sites, got ${distinctStyles.size}: ${[...distinctStyles].join(', ')}`,
  );
  // Top site occupies Core Flagship
  assert.equal(live18Layout.lotBySiteId['Hy9hdxr5'].isFlagshipCore, true);
  assert.equal(live18Layout.lotBySiteId['Hy9hdxr5'].style, 'flagship');

  // Verify manual overrides are respected even when matching a neighbor
  const forcedOverride = real18.map((s) => (
    s.site_id === 'BcAKPYme' || s.site_id === 'FB74QkQW'
      ? { ...s, manualOverride: 'bank' }
      : s
  ));
  const ovLayout = mod.computeTownLayout(forcedOverride);
  assert.equal(ovLayout.lotBySiteId['BcAKPYme'].style, 'bank');
  assert.equal(ovLayout.lotBySiteId['FB74QkQW'].style, 'bank');
});

test('5. All 15 pre-generated transparent 3D clay .webp assets exist and have valid RIFF/WEBP headers', () => {
  const dir = path.resolve('workers/console/public/assets/tycoon');
  const expected = [
    'building-starter.webp',
    'building-tool.webp',
    'building-game.webp',
    'building-content.webp',
    'building-flagship.webp',
    'building-racing.webp',
    'building-chalet.webp',
    'building-puzzle.webp',
    'building-cinema.webp',
    'building-music.webp',
    'building-bank.webp',
    'building-gallery.webp',
    'landmark-fountain.webp',
    'landmark-station.webp',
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
