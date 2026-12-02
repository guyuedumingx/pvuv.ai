import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvuv-rollup-tz-test-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });
const bundlePath = path.join(tmpDir, 'bundle.mjs');
const entrySrc = `
export * from ${JSON.stringify(path.resolve('shared/tz.ts'))};
export * from ${JSON.stringify(path.resolve('shared/events.ts'))};
export * from ${JSON.stringify(path.resolve('workers/cron/src/rollup.ts'))};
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

test('1. Timezone-aware local day windows across UTC, Asia/Shanghai, America/New_York, extreme offsets & DST', () => {
  // Moment A: 2026-12-01T16:05:00Z = 2026-12-02 00:05 CST (right after CST midnight)
  const afterCstMidnight = Date.parse('2026-12-01T16:05:00Z');
  assert.equal(mod.localHour(afterCstMidnight, 'Asia/Shanghai'), 0);
  assert.equal(mod.localHour(afterCstMidnight, 'UTC'), 16);
  assert.equal(mod.localHour(afterCstMidnight, 'America/New_York'), 11);

  const shA = mod.selectRollupDaysForSite(afterCstMidnight, 'Asia/Shanghai');
  assert.deepEqual(shA.map((s) => s.day), ['2026-12-02', '2026-12-01']);
  assert.equal(shA[0].startTs, Date.parse('2026-12-01T16:00:00Z'));
  assert.equal(shA[0].endTs, Date.parse('2026-12-02T16:00:00Z'));
  assert.equal(shA[1].startTs, Date.parse('2026-11-30T16:00:00Z'));
  assert.equal(shA[1].endTs, Date.parse('2026-12-01T16:00:00Z'));

  const utcA = mod.selectRollupDaysForSite(afterCstMidnight, 'UTC');
  assert.deepEqual(utcA.map((s) => s.day), ['2026-12-01', '2026-11-30']);

  const nyA = mod.selectRollupDaysForSite(afterCstMidnight, 'America/New_York');
  assert.deepEqual(nyA.map((s) => s.day), ['2026-12-01', '2026-11-30']);
  assert.equal(nyA[0].startTs, Date.parse('2026-12-01T05:00:00Z'));
  assert.equal(nyA[0].endTs, Date.parse('2026-12-02T05:00:00Z'));

  // Moment B: 2026-12-02T00:05:00Z = 2026-12-02 08:05 CST (right after UTC midnight)
  // Previously SETTLE_HOURS=2 skipped yesterday for Asia/Shanghai here!
  const afterUtcMidnight = Date.parse('2026-12-02T00:05:00Z');
  assert.equal(mod.localHour(afterUtcMidnight, 'Asia/Shanghai'), 8);
  assert.equal(mod.localHour(afterUtcMidnight, 'UTC'), 0);
  assert.equal(mod.localHour(afterUtcMidnight, 'America/New_York'), 19);

  const shB = mod.selectRollupDaysForSite(afterUtcMidnight, 'Asia/Shanghai');
  assert.deepEqual(shB.map((s) => s.day), ['2026-12-02', '2026-12-01']);

  const utcB = mod.selectRollupDaysForSite(afterUtcMidnight, 'UTC');
  assert.deepEqual(utcB.map((s) => s.day), ['2026-12-02', '2026-12-01']);

  const nyB = mod.selectRollupDaysForSite(afterUtcMidnight, 'America/New_York');
  assert.deepEqual(nyB.map((s) => s.day), ['2026-12-01', '2026-11-30']);

  // Extreme timezones UTC+14 and UTC-12
  const kiritimati = mod.selectRollupDaysForSite(afterCstMidnight, 'Pacific/Kiritimati');
  assert.deepEqual(kiritimati.map((s) => s.day), ['2026-12-02', '2026-12-01']);
  const gmtMinus12 = mod.selectRollupDaysForSite(afterUtcMidnight, 'Etc/GMT+12');
  assert.deepEqual(gmtMinus12.map((s) => s.day), ['2026-12-01', '2026-11-30']);

  // Unknown timezone safely falls back to UTC
  assert.equal(mod.safeTimezone('Mars/Olympus'), 'UTC');
  assert.deepEqual(mod.selectRollupDaysForSite(afterUtcMidnight, 'Invalid/Zone').map((s) => s.day), ['2026-12-02', '2026-12-01']);

  // 48h lookback auto-heal for missing today-2 when site existed before today-2 ended
  const withHeal = mod.selectRollupDaysForSite(afterUtcMidnight, 'Asia/Shanghai', {
    existingDays: new Set(['2026-12-02']),
    createdAt: Date.parse('2026-11-28T00:00:00Z'),
  });
  assert.deepEqual(withHeal.map((s) => s.day), ['2026-12-02', '2026-12-01', '2026-11-30']);

  // Skip today-2 auto-heal if site was created AFTER today-2 ended or if already present
  const brandNew = mod.selectRollupDaysForSite(afterUtcMidnight, 'Asia/Shanghai', {
    existingDays: new Set(['2026-12-02']),
    createdAt: Date.parse('2026-12-01T05:00:00Z'),
  });
  assert.deepEqual(brandNew.map((s) => s.day), ['2026-12-02', '2026-12-01']);

  const alreadyRolled = mod.selectRollupDaysForSite(afterUtcMidnight, 'Asia/Shanghai', {
    existingDays: new Set(['2026-11-30', '2026-12-01', '2026-12-02']),
    createdAt: Date.parse('2026-11-28T00:00:00Z'),
  });
  assert.deepEqual(alreadyRolled.map((s) => s.day), ['2026-12-02', '2026-12-01']);

  // DST spans in America/New_York (spring forward = 23h, fall back = 25h)
  const springForward = mod.localDaySpan('America/New_York', 2026, 2, 8);
  assert.equal(springForward.endTs - springForward.startTs, 23 * 3_600_000);
  const fallBack = mod.localDaySpan('America/New_York', 2026, 10, 1);
  assert.equal(fallBack.endTs - fallBack.startTs, 25 * 3_600_000);
});

test('2. runHourlyRollup populates yesterday across CST/UTC and backfillRollups cleanly re-buckets timezone migration without zombie rows', async () => {
  const db = createD1(['202612']);

  // Seed sites matching production: sqwr2026 (Asia/Shanghai) and Hy9hdxr5 (initially UTC)
  const insSite = db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at)
     VALUES (?, 'admin', ?, ?, ?, 'active', ?)`,
  );
  insSite.run('sqwr2026', 'Squad Wrapped', '["squadwrapped.com"]', 'Asia/Shanghai', Date.parse('2026-12-01T05:00:00Z'));
  insSite.run('Hy9hdxr5', 'Krillion Unlimited', '["unlimited-krillion.com"]', 'UTC', Date.parse('2026-12-01T15:18:00Z'));

  const insSess = db.sqlite.prepare(
    `INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, exit_page, entry_host, pageviews, events_count, duration_ms, had_interaction, had_pointer, is_bounce, source, channel, verdict, started_at, last_active_at, last_pageview_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, 20000, 1, 1, 0, ?, 'organic_search', 'clean', ?, ?, ?)`,
  );
  const insEv = db.sqlite.prepare(
    `INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_score, bot_flags, ts, created_at)
     VALUES (?, ?, 'pageview', ?, ?, ?, ?, ?, 'clean', 0, 0, ?, ?)`,
  );

  // sqwr2026: 2 sessions on 2026-12-01 CST (06:00Z = 14:00 CST, 14:00Z = 22:00 CST), 1 on 2026-12-02 CST (17:00Z = 01:00 CST)
  const sqEvents = [
    { id: 'sq1', vid: 'sv1', sid: 'ss1', path: '/dec1', ts: Date.parse('2026-12-01T06:00:00Z') },
    { id: 'sq2', vid: 'sv2', sid: 'ss2', path: '/dec1-late', ts: Date.parse('2026-12-01T14:00:00Z') },
    { id: 'sq3', vid: 'sv3', sid: 'ss3', path: '/dec2', ts: Date.parse('2026-12-01T17:00:00Z') },
  ];
  for (const e of sqEvents) {
    insSess.run(e.sid, 'sqwr2026', e.vid, e.path, e.path, 'squadwrapped.com', 1, 'google.com', e.ts, e.ts + 20000, e.ts);
    insEv.run(e.id, 'sqwr2026', e.vid, e.sid, `https://squadwrapped.com${e.path}`, 'squadwrapped.com', e.path, e.ts, e.ts);
  }

  // Hy9hdxr5: 1 event at 2026-12-01 23:30 CST (15:30Z), 2 events at 2026-12-02 01:00 CST (17:00Z) & 05:00 CST (21:00Z), 1 event at 08:02 CST (00:02Z Dec 2)
  const hyEvents = [
    { id: 'hy1', vid: 'hv1', sid: 'hs1', path: '/night-dec1', src: 'google.com', ts: Date.parse('2026-12-01T15:30:00Z') },
    { id: 'hy2', vid: 'hv2', sid: 'hs2', path: '/early-dec2-a', src: 'bing.com', ts: Date.parse('2026-12-01T17:00:00Z') },
    { id: 'hy3', vid: 'hv3', sid: 'hs3', path: '/early-dec2-b', src: 'duckduckgo.com', ts: Date.parse('2026-12-01T21:00:00Z') },
    { id: 'hy4', vid: 'hv4', sid: 'hs4', path: '/morning-dec2', src: 'google.com', ts: Date.parse('2026-12-02T00:02:00Z') },
  ];
  for (const e of hyEvents) {
    insSess.run(e.sid, 'Hy9hdxr5', e.vid, e.path, e.path, 'unlimited-krillion.com', 1, e.src, e.ts, e.ts + 20000, e.ts);
    insEv.run(e.id, 'Hy9hdxr5', e.vid, e.sid, `https://unlimited-krillion.com${e.path}`, 'unlimited-krillion.com', e.path, e.ts, e.ts);
  }

  // Run hourly rollup at 2026-12-02T00:05:00Z (08:05 CST — localHour=8 for Asia/Shanghai!)
  await mod.runHourlyRollup({ DB: db, BLOCKLIST: {} }, Date.parse('2026-12-02T00:05:00Z'));

  const plain = (rows) => rows.map((r) => ({ ...r }));

  const sqRollups = plain(db.sqlite.prepare("SELECT day, pv, uv, sessions FROM rollup_site_daily WHERE site_id='sqwr2026' ORDER BY day").all());
  assert.deepEqual(sqRollups, [
    { day: '2026-12-01', pv: 2, uv: 2, sessions: 2 },
    { day: '2026-12-02', pv: 1, uv: 1, sessions: 1 },
  ]);

  // Under UTC, Hy9hdxr5 has 3 events on Dec 1 UTC (15:30Z, 17:00Z, 21:00Z) and 1 on Dec 2 UTC (00:02Z)
  const hyUtcRollups = plain(db.sqlite.prepare("SELECT day, pv, uv, sessions FROM rollup_site_daily WHERE site_id='Hy9hdxr5' ORDER BY day").all());
  assert.deepEqual(hyUtcRollups, [
    { day: '2026-12-01', pv: 3, uv: 3, sessions: 3 },
    { day: '2026-12-02', pv: 1, uv: 1, sessions: 1 },
  ]);

  // Now migrate Hy9hdxr5 to Asia/Shanghai and run backfillRollups for Dec 1 & Dec 2
  db.sqlite.prepare("UPDATE sites SET timezone = 'Asia/Shanghai' WHERE site_id = 'Hy9hdxr5'").run();
  const res = await mod.backfillRollups(db, { days: ['2026-12-01', '2026-12-02'], siteIds: ['Hy9hdxr5'], now: Date.parse('2026-12-02T00:30:00Z') });
  assert.equal(res.sites_processed, 1);
  assert.equal(res.days_processed, 2);
  assert.deepEqual(res.errors, []);

  // Under Asia/Shanghai: Dec 1 has ONLY 23:30 CST (1 pv), Dec 2 has 01:00 + 05:00 + 08:02 CST (3 pv) -> total 4 pv, zero dupes!
  const hyCstRollups = plain(db.sqlite.prepare("SELECT day, pv, uv, sessions FROM rollup_site_daily WHERE site_id='Hy9hdxr5' ORDER BY day").all());
  assert.deepEqual(hyCstRollups, [
    { day: '2026-12-01', pv: 1, uv: 1, sessions: 1 },
    { day: '2026-12-02', pv: 3, uv: 3, sessions: 3 },
  ]);

  // Verify ZERO zombie pages / sources / visitors remain on 2026-12-01 from the old UTC window!
  const hyDec1Pages = plain(db.sqlite.prepare("SELECT path FROM rollup_page_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-01' ORDER BY path").all());
  assert.deepEqual(hyDec1Pages, [{ path: '/night-dec1' }]);
  const hyDec1Sources = plain(db.sqlite.prepare("SELECT source FROM rollup_source_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-01' ORDER BY source").all());
  assert.deepEqual(hyDec1Sources, [{ source: 'google.com' }]);
  const hyDec1Visitors = plain(db.sqlite.prepare("SELECT visitor_id FROM visitor_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-01' ORDER BY visitor_id").all());
  assert.deepEqual(hyDec1Visitors, [{ visitor_id: 'hv1' }]);
  const hyDec2Visitors = plain(db.sqlite.prepare("SELECT visitor_id FROM visitor_daily WHERE site_id='Hy9hdxr5' AND day='2026-12-02' ORDER BY visitor_id").all());
  assert.deepEqual(hyDec2Visitors, [{ visitor_id: 'hv2' }, { visitor_id: 'hv3' }, { visitor_id: 'hv4' }]);
});

test('3. sitesStreetSummary, sitesSummary & timeseries fall back to live raw events for missing past rollup days without double-counting rolled-up days', async () => {
  const db = createD1(['202612']);
  const now = Date.parse('2026-12-02T00:50:00Z'); // 2026-12-02 08:50 CST, 2026-12-01 19:50 EST

  const insSite = db.sqlite.prepare(
    `INSERT INTO sites (site_id, owner_id, name, allowed_domains, timezone, status, created_at)
     VALUES (?, 'admin', ?, ?, ?, 'active', ?)`,
  );
  insSite.run('sq_missing', 'Squad Wrapped', '["squadwrapped.com"]', 'Asia/Shanghai', Date.parse('2026-12-01T05:00:00Z'));
  insSite.run('sq_rolled', 'Middle Word', '["middleword.games"]', 'Asia/Shanghai', Date.parse('2026-12-01T05:00:00Z'));
  insSite.run('ny_site', 'NY News', '["nynews.io"]', 'America/New_York', Date.parse('2026-11-30T05:00:00Z'));

  const insSess = db.sqlite.prepare(
    `INSERT INTO sessions (session_id, site_id, visitor_id, entry_page, exit_page, entry_host, pageviews, events_count, duration_ms, had_interaction, had_pointer, is_bounce, source, channel, verdict, started_at, last_active_at, last_pageview_at)
     VALUES (?, ?, ?, '/', '/', ?, 1, 1, 15000, 1, 1, 0, ?, 'organic_search', ?, ?, ?, ?)`,
  );
  const insEv = db.sqlite.prepare(
    `INSERT INTO events_202612 (eid, site_id, event, visitor_id, session_id, url, hostname, path, verdict, bot_score, bot_flags, revenue_usd, ts, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '/', ?, 0, 0, ?, ?, ?)`,
  );

  // sq_missing: NO 2026-12-01 rollup row! Has 3 clean + 1 bot pageviews on Dec 1 CST and 2 clean on Dec 2 CST.
  const sqMissingRows = [
    { eid: 'm1', vid: 'mv1', sid: 'ms1', verdict: 'clean', ts: Date.parse('2026-12-01T06:00:00Z') }, // 14:00 CST Dec 1
    { eid: 'm2', vid: 'mv2', sid: 'ms2', verdict: 'clean', ts: Date.parse('2026-12-01T10:00:00Z') }, // 18:00 CST Dec 1
    { eid: 'm3', vid: 'mv3', sid: 'ms3', verdict: 'clean', ts: Date.parse('2026-12-01T15:30:00Z') }, // 23:30 CST Dec 1
    { eid: 'm4', vid: 'mv4', sid: 'ms4', verdict: 'bot',   ts: Date.parse('2026-12-01T15:45:00Z') }, // 23:45 CST Dec 1
    { eid: 'm5', vid: 'mv5', sid: 'ms5', verdict: 'clean', ts: Date.parse('2026-12-01T16:30:00Z') }, // 00:30 CST Dec 2
    { eid: 'm6', vid: 'mv6', sid: 'ms6', verdict: 'clean', ts: Date.parse('2026-12-02T00:15:00Z') }, // 08:15 CST Dec 2
  ];
  for (const r of sqMissingRows) {
    insSess.run(r.sid, 'sq_missing', r.vid, 'squadwrapped.com', 'google.com', r.verdict, r.ts, r.ts + 15000, r.ts);
    insEv.run(r.eid, 'sq_missing', 'pageview', r.vid, r.sid, 'https://squadwrapped.com/', 'squadwrapped.com', r.verdict, null, r.ts, r.ts);
  }
  // Custom goal + revenue on missing Dec 1
  insEv.run('m_goal', 'sq_missing', 'purchase', 'mv1', 'ms1', 'https://squadwrapped.com/', 'squadwrapped.com', 'clean', 25, Date.parse('2026-12-01T06:01:00Z'), Date.parse('2026-12-01T06:01:00Z'));

  // sq_rolled: HAS 2026-12-01 rollup row (pv=20, uv=15, sessions=16, clean=18, bot=2) AND raw events on Dec 1 + Dec 2!
  // Dec 1 raw events MUST NOT be double-counted on top of the rollup row.
  db.sqlite.prepare(`
    INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions, clean_count, suspect_count, bot_count, crawler_count, conversions, revenue_usd)
    VALUES ('sq_rolled', '2026-12-01', 20, 15, 16, 18, 0, 2, 0, 2, 40)
  `).run();
  insSess.run('rs1', 'sq_rolled', 'rv1', 'middleword.games', 'google.com', 'clean', Date.parse('2026-12-01T07:00:00Z'), Date.parse('2026-12-01T07:01:00Z'), Date.parse('2026-12-01T07:00:00Z'));
  insEv.run('r1', 'sq_rolled', 'pageview', 'rv1', 'rs1', 'https://middleword.games/', 'middleword.games', 'clean', null, Date.parse('2026-12-01T07:00:00Z'), Date.parse('2026-12-01T07:00:00Z'));
  insSess.run('rs2', 'sq_rolled', 'rv2', 'middleword.games', 'chatgpt.com', 'clean', Date.parse('2026-12-02T00:10:00Z'), Date.parse('2026-12-02T00:11:00Z'), Date.parse('2026-12-02T00:10:00Z'));
  insEv.run('r2', 'sq_rolled', 'pageview', 'rv2', 'rs2', 'https://middleword.games/', 'middleword.games', 'clean', null, Date.parse('2026-12-02T00:10:00Z'), Date.parse('2026-12-02T00:10:00Z'));

  // ny_site: America/New_York — at 2026-12-02T00:50:00Z it is 2026-12-01 19:50 EST ("today" = 2026-12-01!)
  insSess.run('ns1', 'ny_site', 'nv1', 'nynews.io', 'google.com', 'clean', Date.parse('2026-12-02T00:30:00Z'), Date.parse('2026-12-02T00:31:00Z'), Date.parse('2026-12-02T00:30:00Z'));
  insEv.run('n1', 'ny_site', 'pageview', 'nv1', 'ns1', 'https://nynews.io/', 'nynews.io', 'clean', null, Date.parse('2026-12-02T00:30:00Z'), Date.parse('2026-12-02T00:30:00Z'));

  const sitesMeta = [
    { site_id: 'sq_missing', name: 'Squad Wrapped', allowed_domains: '["squadwrapped.com"]', timezone: 'Asia/Shanghai' },
    { site_id: 'sq_rolled', name: 'Middle Word', allowed_domains: '["middleword.games"]', timezone: 'Asia/Shanghai' },
    { site_id: 'ny_site', name: 'NY News', allowed_domains: '["nynews.io"]', timezone: 'America/New_York' },
  ];

  // 1. sitesStreetSummary('7d') — missing Dec 1 is filled from live events, rolled Dec 1 is NOT double-counted
  const street7d = await mod.sitesStreetSummary(db, sitesMeta, '7d', now);
  const sMissing = street7d.sites.find((s) => s.site_id === 'sq_missing');
  const ovMissing = await mod.overview(db, 'sq_missing', mod.parsePeriod('7d', 'Asia/Shanghai', now));
  assert.equal(sMissing.pv, 6);
  assert.equal(sMissing.visitors, 6);
  assert.equal(sMissing.uv_clean, 5);
  assert.equal(sMissing.sessions, 6);
  assert.equal(sMissing.blocked_bots, 1);
  assert.equal(sMissing.goals_count, 1);
  assert.equal(sMissing.revenue_total, 25);
  assert.equal(sMissing.pv, ovMissing.pv);
  assert.equal(sMissing.sessions, ovMissing.sessions);
  assert.equal(street7d.hourly24h.length, 24);
  assert.ok(sMissing.source_mix.search > 0);
  assert.ok(sMissing.business_grade !== '–');
  assert.equal(sMissing.level, 1);

  const sRolled = street7d.sites.find((s) => s.site_id === 'sq_rolled');
  assert.equal(sRolled.pv, 21, '20 from rollup Dec 1 + 1 from live Dec 2 (Dec 1 raw NOT double-counted)');
  assert.equal(sRolled.visitors, 16, '15 from rollup Dec 1 + 1 from live Dec 2');
  assert.equal(sRolled.sessions, 17, '16 from rollup Dec 1 + 1 from live Dec 2');
  assert.equal(sRolled.revenue_total, 40);
  // uv_clean must reflect Dec 1 rolled-up (~14) + Dec 2 live (1) = 15, NOT just 1!
  assert.equal(sRolled.uv_clean, 15);

  const sNy = street7d.sites.find((s) => s.site_id === 'ny_site');
  assert.equal(sNy.pv, 1);
  assert.equal(sNy.visitors, 1);

  // 2. sitesStreetSummary('yesterday') — pure past period with missing rollup STILL recovers Dec 1 live!
  const streetYday = await mod.sitesStreetSummary(db, sitesMeta, 'yesterday', now);
  const yMissing = streetYday.sites.find((s) => s.site_id === 'sq_missing');
  assert.equal(yMissing.pv, 4);
  assert.equal(yMissing.visitors, 4);
  assert.equal(yMissing.sessions, 4);
  assert.equal(yMissing.goals_count, 1);
  assert.equal(yMissing.revenue_total, 25);
  const yRolled = streetYday.sites.find((s) => s.site_id === 'sq_rolled');
  assert.equal(yRolled.pv, 20, 'uses rollup row without double-counting raw Dec 1');

  // 3. sitesSummary('7d') (Card View) matches the exact same fallback + zero double-count contract
  const summary7d = await mod.sitesSummary(db, sitesMeta, '7d', now);
  const sumMissing = summary7d.sites.find((s) => s.site_id === 'sq_missing');
  assert.equal(sumMissing.pv, 6);
  assert.equal(sumMissing.uv, 6);
  assert.equal(sumMissing.sessions, 6);
  const sumRolled = summary7d.sites.find((s) => s.site_id === 'sq_rolled');
  assert.equal(sumRolled.pv, 21);
  assert.equal(sumRolled.uv, 16);

  // 4. timeseries('7d', 'day') recovers missing Dec 1 instead of plotting 0
  const tsMissing = await mod.timeseries(db, 'sq_missing', 'pv', mod.parsePeriod('7d', 'Asia/Shanghai', now), 'day');
  const dec1Pt = tsMissing.points.find((p) => p.day === '2026-12-01');
  const dec2Pt = tsMissing.points.find((p) => p.day === '2026-12-02');
  assert.equal(dec1Pt?.value, 4);
  assert.equal(dec2Pt?.value, 2);
});
