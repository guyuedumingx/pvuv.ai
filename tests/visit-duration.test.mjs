import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-visit-dur-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('shared/ids.ts'))};
export * from ${JSON.stringify(path.resolve('shared/events.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/queries.ts'))};
export * from ${JSON.stringify(path.resolve('workers/api/src/agent-collab.ts'))};
export * from ${JSON.stringify(path.resolve('workers/cron/src/rollup.ts'))};
export { default as consumerWorker } from ${JSON.stringify(path.resolve('workers/consumer/src/index.ts'))};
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

function makeEventRow(overrides = {}) {
  const ts = overrides.ts ?? Date.parse('2026-12-02T04:00:00Z');
  return {
    eid: overrides.eid ?? `ev_${Math.random().toString(36).slice(2, 10)}`,
    site_id: overrides.site_id ?? 'site_game',
    event: overrides.event ?? 'pageview',
    visitor_id: overrides.visitor_id ?? 'v1',
    session_id: overrides.session_id ?? 's1',
    user_id: null,
    url: 'https://game.example.com/',
    hostname: 'game.example.com',
    path: overrides.path ?? '/',
    referrer: null,
    ref_domain: null,
    utm_source: null,
    utm_medium: null,
    utm_campaign: null,
    utm_term: null,
    utm_content: null,
    click_id: null,
    click_id_type: null,
    extra_params: null,
    country: 'US',
    region: null,
    city: null,
    browser: 'Chrome',
    os: 'macOS',
    device_type: 'desktop',
    screen_w: 1440,
    screen_h: 900,
    lang: 'en-US',
    ip_hash: 'h1',
    ip24_hash: 'h24',
    asn: 13335,
    asn_type: 'isp',
    fp_hash: 'fp1',
    duration_ms: overrides.duration_ms ?? null,
    scroll_depth: overrides.scroll_depth ?? null,
    had_interaction: 1,
    had_pointer: 1,
    revenue: null,
    revenue_usd: null,
    currency: null,
    props: null,
    ft_source: null,
    ft_medium: null,
    ft_campaign: null,
    ft_referrer: null,
    bot_score: 0,
    verdict: 'clean',
    bot_flags: 0,
    score_stage: 'realtime',
    bot_category: null,
    lcp_ms: null,
    cls: null,
    inp_ms: null,
    fcp_ms: null,
    ttfb_ms: null,
    err_count: 0,
    rage_count: 0,
    dead_count: 0,
    quick_back_count: 0,
    experiment: null,
    variant: null,
    http_status: null,
    release: null,
    source_channel: 'sdk',
    ts,
    created_at: ts,
  };
}

test('1. Consumer accumulates multi-pulse dwell accurately and guards out-of-order started_at', async () => {
  const db = createD1(['202612']);
  db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at)
     VALUES ('site_game', 'admin', 'Puzzle Game', '["game.example.com"]', 'Asia/Shanghai', 'active', ?)`,
  ).run(Date.parse('2026-12-01T00:00:00Z'));

  const t0 = Date.parse('2026-12-02T04:00:00Z');
  const rows = [
    // Normal multi-pulse single-page game session (250s total)
    makeEventRow({ eid: 'e1', session_id: 's_game', visitor_id: 'v1', event: 'pageview', ts: t0 }),
    makeEventRow({ eid: 'e2', session_id: 's_game', visitor_id: 'v1', event: 'page_pulse', ts: t0 + 15_000, duration_ms: 15_000 }),
    makeEventRow({ eid: 'e3', session_id: 's_game', visitor_id: 'v1', event: 'page_pulse', ts: t0 + 45_000, duration_ms: 30_000 }),
    makeEventRow({ eid: 'e4', session_id: 's_game', visitor_id: 'v1', event: 'page_pulse', ts: t0 + 105_000, duration_ms: 60_000 }),
    makeEventRow({ eid: 'e5', session_id: 's_game', visitor_id: 'v1', event: 'page_pulse', ts: t0 + 225_000, duration_ms: 120_000 }),
    makeEventRow({ eid: 'e6', session_id: 's_game', visitor_id: 'v1', event: 'page_leave', ts: t0 + 250_000, duration_ms: 25_000 }),
    // Out-of-order arrival: page_leave arrives BEFORE pageview!
    makeEventRow({ eid: 'o1', session_id: 's_ooo', visitor_id: 'v2', event: 'page_leave', ts: t0 + 5_000, duration_ms: 5_000 }),
    makeEventRow({ eid: 'o2', session_id: 's_ooo', visitor_id: 'v2', event: 'pageview', ts: t0 }),
  ];

  let acked = false;
  await mod.consumerWorker.queue(
    { messages: rows.map((body) => ({ body })), ackAll() { acked = true; }, retryAll() { throw new Error('unexpected retry'); } },
    { DB: db },
  );
  assert.equal(acked, true);

  const sGame = db.sqlite.prepare("SELECT * FROM sessions WHERE site_id='site_game' AND session_id='s_game'").get();
  assert.equal(sGame.pageviews, 1);
  assert.equal(sGame.duration_ms, 250_000);
  assert.equal(sGame.started_at, t0);
  assert.equal(sGame.last_active_at, t0 + 250_000);
  assert.equal(sGame.last_pageview_at, t0);
  assert.equal(sGame.is_bounce, 0);

  const sOoo = db.sqlite.prepare("SELECT * FROM sessions WHERE site_id='site_game' AND session_id='s_ooo'").get();
  assert.equal(sOoo.started_at, t0, 'started_at takes MIN across out-of-order events');
  assert.equal(sOoo.last_pageview_at, t0);
  assert.equal(sOoo.last_active_at, t0 + 5_000);
  assert.equal(sOoo.duration_ms, 5_000);
});

test('2. Unified visit_duration_ms across single-page, multi-page, zombie tabs, legacy rows, overview, timeseries & rollup', async () => {
  const db = createD1(['202612']);
  const now = Date.parse('2026-12-02T09:00:00Z'); // 17:00 CST

  const insSite = db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at)
     VALUES (?, 'admin', ?, ?, 'Asia/Shanghai', 'active', ?)`,
  );
  insSite.run('site_tool', 'Single-Page Tool', '["tool.example.com"]', Date.parse('2026-12-01T00:00:00Z'));
  insSite.run('site_game', 'Puzzle Game', '["game.example.com"]', Date.parse('2026-12-01T00:00:00Z'));

  const insSess = db.sqlite.prepare(
    `INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, exit_page, entry_host, pageviews, events_count, duration_ms, had_interaction, had_pointer, is_bounce, source, channel, verdict, started_at, last_active_at, last_pageview_at)
     VALUES (?, ?, ?, '/', ?, ?, ?, 2, ?, 1, 1, ?, 'google.com', 'organic_search', 'clean', ?, ?, ?)`,
  );
  const insEv = db.sqlite.prepare(
    `INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_score, bot_flags, ts, created_at)
     VALUES (?, ?, 'pageview', ?, ?, ?, ?, '/', 'clean', 0, 0, ?, ?)`,
  );

  // --- Site A: site_tool (single-page session, 5.172s dwell) ---
  const tTool = Date.parse('2026-12-02T03:00:00Z');
  insSess.run('tool_1', 'site_tool', 'iv1', '/', 'tool.example.com', 1, 5172, 1, tTool, tTool + 5173, tTool);
  insEv.run('tool_ev1', 'site_tool', 'iv1', 'tool_1', 'https://tool.example.com/', 'tool.example.com', tTool, tTool);

  const ovTool = await mod.overview(db, 'site_tool', mod.parsePeriod('7d', 'Asia/Shanghai', now));
  assert.equal(ovTool.avg_duration_ms, 5172);
  assert.equal(ovTool.visit_duration_ms, 5173, 'single-page visit_duration_ms is NOT 0');
  assert.ok(ovTool.visit_duration_ms >= ovTool.avg_duration_ms, 'no inversion');

  // --- Site B: site_game (comprehensive session archetypes on 2026-12-01 CST & 2026-12-02 CST) ---
  const day1Base = Date.parse('2026-12-01T06:00:00Z'); // 14:00 CST Dec 1
  const day1Cases = [
    // (1) Single-page game active 180s -> dur=180s, visit=180s
    { id: 'd1_s1', pv: 1, dur: 180_000, start: day1Base, lastAct: day1Base + 180_000, lastPv: day1Base, expVisit: 180_000 },
    // (2) Single-page custom events, missing page_leave (dur=0, span=12s) -> dur=0, visit=12s
    { id: 'd1_s2', pv: 1, dur: 0, start: day1Base + 10_000, lastAct: day1Base + 22_000, lastPv: day1Base + 10_000, expVisit: 12_000 },
    // (3) Single-page 9s bounce with zombie background tab closed 10.6h later -> tail > 30m rejected, visit=9s!
    { id: 'd1_s3', pv: 1, dur: 9_078, start: day1Base + 20_000, lastAct: day1Base + 20_000 + 38_380_253, lastPv: day1Base + 20_000, expVisit: 9_078 },
    // (4) Single-page continuous active 45m (>30m) -> dur=45m wins cleanly, visit=45m!
    { id: 'd1_s4', pv: 1, dur: 2_700_000, start: day1Base + 30_000, lastAct: day1Base + 30_000 + 2_700_000, lastPv: day1Base + 30_000, expVisit: 2_700_000 },
    // (5) Multi-page (P1 10s + P2 50s exit) -> pvSpan=10s, tailSpan=50s, dur=60s -> visit=60s (NOT 10s!)
    { id: 'd1_s5', pv: 2, dur: 60_000, start: day1Base + 40_000, lastAct: day1Base + 100_000, lastPv: day1Base + 50_000, expVisit: 60_000 },
    // (6) Multi-page with 30m background pause + 10m exit page (P1@0m 5m active, P2@35m 10m active, leave@45m) -> pvSpan=35m + tail=10m = 45m, dur=15m
    { id: 'd1_s6', pv: 2, dur: 900_000, start: day1Base + 50_000, lastAct: day1Base + 50_000 + 2_700_000, lastPv: day1Base + 50_000 + 2_100_000, expVisit: 2_700_000 },
    // (7) Multi-page with zombie exit tab closed 10h after P2 (P1@0m, P2@5m, zombie@10h5m, dur=60s) -> tail>30m ignored, visit=5m!
    { id: 'd1_s7', pv: 2, dur: 60_000, start: day1Base + 60_000, lastAct: day1Base + 60_000 + 36_300_000, lastPv: day1Base + 60_000 + 300_000, expVisit: 300_000 },
    // (8) Legacy pre-0010 session (last_pageview_at IS NULL, dur=30s) -> included cleanly, visit=30s
    { id: 'd1_s8', pv: 1, dur: 30_000, start: day1Base + 70_000, lastAct: day1Base + 100_000, lastPv: null, expVisit: 30_000 },
  ];

  for (const c of day1Cases) {
    insSess.run(c.id, 'site_game', `v_${c.id}`, c.pv > 1 ? '/p2' : '/', 'game.example.com', c.pv, c.dur, c.pv > 1 || c.dur >= 15_000 ? 0 : 1, c.start, c.lastAct, c.lastPv);
    insEv.run(`ev_${c.id}`, 'site_game', `v_${c.id}`, c.id, 'https://game.example.com/', 'game.example.com', c.start, c.start);
  }

  // Day 2 (today, 2026-12-02 CST): 2 single-page sessions (20s & 40s -> avg dur = 30s, avg visit = 30s)
  const day2Base = Date.parse('2026-12-02T04:00:00Z'); // 12:00 CST Dec 2
  insSess.run('d2_s1', 'site_game', 'v_d2_1', '/', 'game.example.com', 1, 20_000, 0, day2Base, day2Base + 20_000, day2Base);
  insEv.run('ev_d2_1', 'site_game', 'v_d2_1', 'd2_s1', 'https://game.example.com/', 'game.example.com', day2Base, day2Base);
  insSess.run('d2_s2', 'site_game', 'v_d2_2', '/', 'game.example.com', 1, 40_000, 0, day2Base + 10_000, day2Base + 50_000, day2Base + 10_000);
  insEv.run('ev_d2_2', 'site_game', 'v_d2_2', 'd2_s2', 'https://game.example.com/', 'game.example.com', day2Base + 10_000, day2Base + 10_000);

  const expDay1AvgDur = Math.trunc(day1Cases.reduce((s, c) => s + c.dur, 0) / day1Cases.length);
  const expDay1Visit = Math.trunc(day1Cases.reduce((s, c) => s + c.expVisit, 0) / day1Cases.length);
  const expAllAvgDur = Math.trunc((day1Cases.reduce((s, c) => s + c.dur, 0) + 60_000) / 10);
  const expAllVisit = Math.trunc((day1Cases.reduce((s, c) => s + c.expVisit, 0) + 60_000) / 10);

  // Check missing-rollup fallback timeseries BEFORE running rollup
  const p7d = mod.parsePeriod('7d', 'Asia/Shanghai', now);
  const tsFallback = await mod.timeseries(db, 'site_game', 'visit_duration_ms', p7d, 'day');
  const fbDec1 = tsFallback.points.find((p) => p.day === '2026-12-01');
  const fbDec2 = tsFallback.points.find((p) => p.day === '2026-12-02');
  assert.equal(fbDec1?.value, Math.round(day1Cases.reduce((s, c) => s + c.expVisit, 0) / day1Cases.length), 'missing-rollup fallback matches unified visit_duration_ms');
  assert.equal(fbDec2?.value, 30_000, 'live today matches unified visit_duration_ms');

  // Run backfillRollups for Dec 1 & Dec 2
  const bf = await mod.backfillRollups(db, { days: ['2026-12-01', '2026-12-02'], now });
  assert.deepEqual(bf.errors, []);

  // Verify rollup_site_daily row matches overview('yesterday') EXACTLY
  const rollDec1 = db.sqlite.prepare("SELECT avg_duration_ms, visit_duration_ms FROM rollup_site_daily WHERE site_id='site_game' AND day='2026-12-01'").get();
  const ovYday = await mod.overview(db, 'site_game', mod.parsePeriod('yesterday', 'Asia/Shanghai', now), [], true);
  assert.equal(rollDec1.avg_duration_ms, expDay1AvgDur);
  assert.equal(rollDec1.visit_duration_ms, expDay1Visit);
  assert.equal(ovYday.avg_duration_ms, expDay1AvgDur);
  assert.equal(ovYday.visit_duration_ms, expDay1Visit);
  assert.ok(ovYday.visit_duration_ms >= ovYday.avg_duration_ms);

  // Verify overview('today', compare=true) computes BOTH avg_duration_ms and visit_duration_ms deltas
  const ovToday = await mod.overview(db, 'site_game', mod.parsePeriod('today', 'Asia/Shanghai', now), [], true);
  assert.equal(ovToday.avg_duration_ms, 30_000);
  assert.equal(ovToday.visit_duration_ms, 30_000);
  assert.ok(ovToday.deltas.avg_duration_ms !== null, 'overview deltas include avg_duration_ms');
  assert.ok(ovToday.deltas.visit_duration_ms !== null, 'overview deltas include visit_duration_ms');

  // Verify overview('7d') across both days
  const ov7d = await mod.overview(db, 'site_game', p7d);
  assert.equal(ov7d.avg_duration_ms, expAllAvgDur);
  assert.equal(ov7d.visit_duration_ms, expAllVisit);
  assert.ok(ov7d.visit_duration_ms >= ov7d.avg_duration_ms);

  // Verify rolled-up timeseries('day') and live timeseries('hour') & timeseries('week') agree
  const tsDay = await mod.timeseries(db, 'site_game', 'visit_duration_ms', p7d, 'day');
  assert.equal(tsDay.points.find((p) => p.day === '2026-12-01')?.value, expDay1Visit);
  assert.equal(tsDay.points.find((p) => p.day === '2026-12-02')?.value, 30_000);

  const tsWeek = await mod.timeseries(db, 'site_game', 'visit_duration_ms', p7d, 'week');
  const wkPt = tsWeek.points.find((p) => p.day <= '2026-12-02' && p.day_end >= '2026-12-01');
  assert.equal(wkPt?.value, Math.round((day1Cases.reduce((s, c) => s + c.expVisit, 0) + 60_000) / 10));

  const tsHourToday = await mod.timeseries(db, 'site_game', 'visit_duration_ms', mod.parsePeriod('today', 'Asia/Shanghai', now), 'hour');
  const hr12 = tsHourToday.points.find((p) => p.label === '12:00');
  assert.equal(hr12?.value, 30_000, 'subDaySeries hour bucket computes unified visit_duration_ms');

  // Verify MCP diagnosis bundle exposes both avg_duration_ms and visit_duration_ms
  const bundle = await mod.getSiteDiagnosisBundle(db, 'site_game', '7d', now);
  assert.equal(bundle.kpis.avg_duration_ms, expAllAvgDur);
  assert.equal(bundle.kpis.visit_duration_ms, expAllVisit);
});
