#!/usr/bin/env node
/**
 * pvuv.ai CLI (Phase 1–5) — full-coverage terminal & automation client for a
 * self-hosted pvuv.ai deployment. Shares the API client and vocabularies with
 * `mcp/tools.mjs`. Zero external dependencies.
 *
 *   export PVUV_API_URL=https://api.example.com
 *   export PVUV_TOKEN=pvuv_ak_…
 *   node cli/pvuv.mjs sites
 *   node cli/pvuv.mjs diagnose <site_id> --period 7d --json
 *   node cli/pvuv.mjs sql <site_id> "SELECT path, COUNT(*) AS n FROM events GROUP BY path LIMIT 10"
 */

import { api, PERIODS, DIMENSIONS, METRICS, ALERT_RULE_TYPES } from '../mcp/tools.mjs';

const argv = process.argv.slice(2);

function flagTakesValue(f) {
  return !['--json', '--help', '-h', '--compare', '--verify-now', '--enabled', '--disabled'].includes(f);
}
function flag(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
const asJson = argv.includes('--json');
const positional = argv.filter((a, i) =>
  !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--') && flagTakesValue(argv[i - 1])));

const USAGE = `pvuv — full Phase 1–6 CLI for self-hosted pvuv.ai

Discovery & Portfolio:
  pvuv sites
  pvuv street      [--period today]
  pvuv diagnose    <site_id>  [--period 7d]                # 1-call Agent Diagnosis Bundle
  pvuv briefing    <site_id>  [--period today]

Core & Deep Analytics:
  pvuv overview    <site_id>  [--period 7d] [--compare]
  pvuv realtime    <site_id>
  pvuv timeseries  <site_id>  [--period 7d] [--metric pv] [--interval day] [--compare]
  pvuv breakdown   <site_id>  --dim <dimension> [--period 7d] [--limit 20]
  pvuv growth      <site_id>  [--range launch] [--metric uv] [--mode daily]
  pvuv funnel      <site_id>  [--funnel-id id | --steps JSON] [--breakdown dim] [--period 7d]
  pvuv tracking-health <site_id> [--period 7d]
  pvuv experiments <site_id>  [--experiment name] [--goal ev] [--period 7d]
  pvuv paths       <site_id>  [--direction forward|backward] [--mode pages|pages_events] [--anchor /] [--period 7d]
  pvuv friction    <site_id>  [--period 7d]
  pvuv retention   <site_id>  [--granularity day|week] [--period 30d]
  pvuv engagement  <site_id>  [--path /] [--period 7d]
  pvuv sessions    <site_id>  [--preset all|high_intent_unconverted|friction] [--session-id sid] [--period 7d]
  pvuv diary       <site_id>  <visitor_id> [--period 7d]
  pvuv revenue     <site_id>  [--period 30d]
  pvuv quality     <site_id>  [--period 7d]
  pvuv vitals      <site_id>  [--period 7d]
  pvuv alerts      <site_id>  [--period 7d]
  pvuv adguard     <site_id>  [--period 7d]
  pvuv edge        <site_id>  [--period 7d]
  pvuv traffic     <site_id>  [--period 7d] [--min-score 30] [--limit 50]

Agent Collaboration & Automation:
  pvuv annotations   <site_id> [--start YYYY-MM-DD] [--end YYYY-MM-DD]
  pvuv annotate      <site_id> --title "..." [--date YYYY-MM-DD] [--category release|marketing|incident|note] [--url https://...]
  pvuv optimizations <site_id> [--status open|handed_off|deployed|verified_improved|...]
  pvuv optimize      <site_id> --title "..." [--source friction] [--path /] [--metric friction_score] [--window 48]
  pvuv opt-deploy    <site_id> <item_id> [--window 48] [--url https://...] [--verify-now]
  pvuv opt-verify    <site_id> <item_id>
  pvuv schema        <site_id>
  pvuv sql           <site_id> "<SELECT ...>" [--limit 50]
  pvuv onboard       --name "Site" --domains "example.com" [--archetype tool|game|content|saas]
  pvuv verify-ingestion <site_id> [--minutes 60] [--path /] [--event pageview]
  pvuv alert-rules
  pvuv alert-upsert  --rule-type <type> --webhook-url <url> [--site *] [--name "..."] [--format orca|generic|slack|feishu|telegram] [--threshold '{}'] [--cooldown 180]
  pvuv alert-test    <rule_id>

Pro Analytics (Phase 6):
  pvuv seo             <site_id> [--period 30d] [--search "..."] [--limit 50]
  pvuv segments        <site_id>
  pvuv segment-create  <site_id> --name "..." --filters '[{"dim":"country","value":"US"}]' [--color #2563eb]
  pvuv segment-compare <site_id> --a <segId|preset> --b <segId|preset> [--period 30d] [--metric uv]
  pvuv auto-events     <site_id> [--period 30d] [--limit 25]
  pvuv forms           <site_id> [--period 30d]

  --json    print raw JSON

Environment:
  PVUV_API_URL   base URL of the api worker (e.g. https://api.example.com)
  PVUV_TOKEN     scoped agent key (pvuv_ak_...) or API token

Periods:    ${PERIODS.join(' ')}
Dimensions: ${DIMENSIONS.join(' ')}
Metrics:    ${METRICS.join(' ')}
Rule types: ${ALERT_RULE_TYPES.join(' ')}`;

const num = (v) => typeof v === 'number' && Number.isFinite(v);
function table(rows, columns) {
  if (!rows || !rows.length) return '(no rows)';
  const cols = columns || Object.keys(rows[0]);
  const body = rows.map((r) => cols.map((c) => format(r[c])));
  const w = cols.map((c, i) => Math.max(c.length, ...body.map((b) => b[i].length)));
  const line = (cells) => cells.map((s, i) => (num(rows[0][cols[i]]) ? s.padStart(w[i]) : s.padEnd(w[i]))).join('  ').trimEnd();
  return [line(cols), w.map((n) => '─'.repeat(n)).join('  '), ...body.map(line)].join('\n');
}
function format(v) {
  if (v === null || v === undefined) return '–';
  if (typeof v === 'number') return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toFixed(4).replace(/0+$/, '');
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
function pairs(obj, skip = []) {
  return Object.entries(obj || {})
    .filter(([k, v]) => !skip.includes(k) && (v === null || typeof v !== 'object'))
    .map(([k, v]) => `${k.padEnd(22)} ${format(v)}`).join('\n');
}
function out(data, render) {
  if (asJson || !render) { console.log(JSON.stringify(data, null, 2)); return; }
  console.log(render(data));
}
function needSite() {
  const id = positional[1];
  if (!id) { console.error('error: a site_id is required (run `pvuv sites` to list them)'); process.exit(2); }
  return encodeURIComponent(id);
}

async function main() {
  const cmd = positional[0];
  if (!cmd || cmd === 'help' || argv.includes('-h') || argv.includes('--help')) { console.log(USAGE); return; }
  const period = flag('period', '7d');

  switch (cmd) {
    case 'sites':
      return out(await api('/v1/sites'), (d) => table(d.sites, ['site_id', 'name', 'domains', 'timezone']));
    case 'street':
      return out(await api('/v1/sites/street-summary', { period: flag('period', 'today') }), (d) =>
        `${pairs(d.totals)}\n\n${table(d.sites, ['site_id', 'visitors', 'pageviews', 'human_share', 'blocked_bots', 'friction_count', 'business_grade', 'level'])}`);
    case 'diagnose':
      return out(await api(`/v1/sites/${needSite()}/diagnosis-bundle`, { period }), (d) => {
        const lines = [
          `Site: ${d.site.name} (${d.site.site_id})  Period: ${d.period.start}..${d.period.end}  Grade: ${d.business_grade.grade} (${d.business_grade.score}/100)`,
          '',
          pairs(d.kpis, ['deltas']),
        ];
        if (d.recommended_actions?.length) {
          lines.push('', 'Recommended Actions:', table(d.recommended_actions, ['priority', 'source_type', 'title', 'target_path', 'baseline_value']));
        }
        return lines.join('\n');
      });
    case 'briefing':
      return out(await api(`/v1/sites/${needSite()}/briefing`, { period: flag('period', 'today') }), (d) =>
        `${d.site_name}  Grade: ${d.business_grade} (${d.grade_score}/100)  Lv.${d.level}\n`
        + `Highlight:    ${d.bullets?.highlight?.detail_en || '–'}\n`
        + `Priority Fix: ${d.bullets?.priority_fix?.detail_en || '–'}\n`
        + `Period Delta: ${d.bullets?.period_delta?.detail_en || '–'}`);
    case 'overview':
      return out(await api(`/v1/sites/${needSite()}/overview`, { period, compare: argv.includes('--compare') ? '1' : undefined }),
        (d) => pairs(d, ['period', 'previous', 'deltas']));
    case 'realtime':
      return out(await api(`/v1/sites/${needSite()}/realtime`), (d) => pairs(d, ['minutes']));
    case 'timeseries':
      return out(await api(`/v1/sites/${needSite()}/timeseries`, {
        period, metric: flag('metric', 'pv'), interval: flag('interval'), compare: argv.includes('--compare') ? '1' : undefined,
      }), (d) => table(d.points, ['label', 'value', 'pv', 'invalid', 'status']));
    case 'breakdown': {
      const dim = flag('dim');
      if (!dim || dim === true) { console.error(`error: --dim is required (${DIMENSIONS.join(', ')})`); process.exit(2); }
      return out(await api(`/v1/sites/${needSite()}/breakdown`, { period, dim, limit: flag('limit') }), (d) => table(d.rows));
    }
    case 'growth':
      return out(await api(`/v1/sites/${needSite()}/growth`, {
        period, range: flag('range', 'launch'), metric: flag('metric', 'uv'), mode: flag('mode', 'daily'),
      }));
    case 'funnel':
      return out(await api(`/v1/sites/${needSite()}/funnel`, {
        period, funnel_id: flag('funnel-id'), steps: flag('steps'), breakdown: flag('breakdown'),
      }), (d) => table(d.steps, ['type', 'value', 'visitors', 'dropped']));
    case 'tracking-health':
      return out(await api(`/v1/sites/${needSite()}/tracking_health`, { period }), (d) =>
        table(d.events || [], ['event_name', 'source', 'status', 'count_period', 'visitors_period']));
    case 'experiments':
      return out(await api(`/v1/sites/${needSite()}/experiments`, {
        period, experiment: flag('experiment'), goal: flag('goal'), window_days: flag('window-days'),
      }));
    case 'paths':
      return out(await api(`/v1/sites/${needSite()}/paths`, {
        period, direction: flag('direction', 'forward'), mode: flag('mode', 'pages'), anchor: flag('anchor'), depth: flag('depth', 4),
      }), (d) => table(d.nodes || [], ['col', 'label', 'count', 'share', 'exit_rate']));
    case 'friction':
      return out(await api(`/v1/sites/${needSite()}/friction`, { period }), (d) =>
        `${pairs(d.summary || {})}\n\nTop Friction Pages\n${table(d.pages || [], ['path', 'pv', 'friction_score', 'rage', 'dead', 'quick_backs', 'errors', 'top_issue'])}`
        + `\n\nJS Errors\n${table(d.errors || [], ['message', 'count', 'visitors'])}`);
    case 'retention':
      return out(await api(`/v1/sites/${needSite()}/retention`, {
        period: flag('period', '30d'), granularity: flag('granularity', 'day'), channel: flag('channel'), entry_page: flag('entry-page'),
      }), (d) => table(d.segments || [], ['segment', 'visitors', 'share', 'sessions', 'conversion_rate']));
    case 'engagement':
      return out(await api(`/v1/sites/${needSite()}/engagement`, { period, path: flag('path'), limit: flag('limit') }), (d) =>
        `${pairs(d.summary || {})}\n\nTop Elements\n${table(d.elements || [], ['target', 'path', 'clicks', 'dead_clicks', 'rage_clicks'])}`);
    case 'sessions': {
      const sessId = flag('session-id');
      if (sessId && sessId !== true) {
        return out(await api(`/v1/sites/${needSite()}/sessions/${encodeURIComponent(sessId)}/timeline`, { period }));
      }
      return out(await api(`/v1/sites/${needSite()}/sessions`, {
        period, preset: flag('preset', 'all'), path: flag('path'), limit: flag('limit', 30),
      }), (d) => table(d.sessions || [], ['session_id', 'visitor_id', 'intent_score', 'pageviews', 'duration_ms', 'source', 'country']));
    }
    case 'diary': {
      const vid = positional[2];
      if (!vid) { console.error('error: visitor_id required: pvuv diary <site_id> <visitor_id>'); process.exit(2); }
      const profile = await api(`/v1/sites/${needSite()}/visitors/${encodeURIComponent(vid)}/profile`, { period });
      const sid0 = profile.sessions?.[0]?.session_id;
      const diary = sid0 ? await api(`/v1/sites/${needSite()}/sessions/${encodeURIComponent(sid0)}/timeline`, { period }).catch(() => null) : null;
      return out({ profile, latest_session_diary: diary });
    }
    case 'revenue':
      return out(await api(`/v1/sites/${needSite()}/revenue`, { period: flag('period', '30d') }), (d) =>
        `${pairs(d.summary || {})}\n\nBy Source\n${table(d.by_source || [])}`);
    case 'quality':
      return out(await api(`/v1/sites/${needSite()}/quality`, { period }), (d) => {
        const flags = Object.entries(d.flags || {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
        return `${pairs(d.totals || {})}\n\nsignals that fired\n${table(flags.map(([signal, events]) => ({ signal, events })))}`;
      });
    case 'vitals':
      return out(await api(`/v1/sites/${needSite()}/vitals`, { period }), (d) => table(d.pages || [], ['path', 'n', 'lcp_p75', 'rating']));
    case 'alerts':
      return out(await api(`/v1/sites/${needSite()}/alerts`, { period }), (d) => {
        const a = (d.alerts || []).map((x) => `[${x.severity}] ${x.title}: ${x.detail}`).join('\n');
        return `${pairs(d.stats || {})}\n\n${a || '(no alerts)'}`;
      });
    case 'adguard':
      return out(await api(`/v1/sites/${needSite()}/adguard`, { period }), (d) => {
        const tiers = Object.entries(d.tiers || {}).map(([tier, t]) => ({
          tier, blocked_pv: t.block, block_rate: t.block_rate, est_false_positive: t.fp_rate,
        }));
        return `mode: ${d.current_mode}   pageviews: ${format(d.pv)}\n\n${table(tiers)}`;
      });
    case 'edge':
      return out(await api(`/v1/sites/${needSite()}/edge`, { period }), (d) => {
        if (!d.available) return 'no edge data — Cloudflare API token not configured';
        return `${pairs(d.totals || {})}\n\ntop user agents\n${table((d.agents || []).slice(0, 15))}`;
      });
    case 'traffic':
      return out(await api(`/v1/sites/${needSite()}/traffic`, {
        period, min_score: flag('min-score', 30), limit: flag('limit'),
      }), (d) => table(d.rows, ['visitor_id', 'events', 'sessions', 'country', 'browser', 'os', 'bot_score', 'verdict']));
    case 'annotations':
      return out(await api(`/v1/sites/${needSite()}/annotations`, { start: flag('start'), end: flag('end') }),
        (d) => table(d.annotations || [], ['id', 'event_date', 'category', 'title', 'url']));
    case 'annotate': {
      const title = flag('title');
      if (!title || title === true) { console.error('error: --title is required'); process.exit(2); }
      return out(await api(`/v1/sites/${needSite()}/annotations`, {}, {
        method: 'POST',
        body: {
          event_date: flag('date', new Date().toISOString().slice(0, 10)),
          title,
          category: flag('category', 'release'),
          url: flag('url'),
        },
      }));
    }
    case 'optimizations':
      return out(await api(`/v1/sites/${needSite()}/optimizations`, { status: flag('status'), limit: flag('limit') }),
        (d) => table(d.items || [], ['id', 'status', 'source_type', 'metric_key', 'baseline_value', 'post_value', 'delta_pct', 'title']));
    case 'optimize': {
      const title = flag('title');
      if (!title || title === true) { console.error('error: --title is required'); process.exit(2); }
      return out(await api(`/v1/sites/${needSite()}/optimizations`, {}, {
        method: 'POST',
        body: {
          title,
          source_type: flag('source', 'manual'),
          target_path: flag('path'),
          metric_key: flag('metric', 'friction_score'),
          verify_window_hours: Number(flag('window', 48)) || 48,
        },
      }));
    }
    case 'opt-deploy': {
      const itemId = positional[2];
      if (!itemId) { console.error('error: item_id required: pvuv opt-deploy <site_id> <item_id>'); process.exit(2); }
      const updated = await api(`/v1/sites/${needSite()}/optimizations/${encodeURIComponent(itemId)}`, {}, {
        method: 'PATCH',
        body: { status: 'deployed', verify_window_hours: Number(flag('window', 48)) || 48, release_url: flag('url') },
      });
      if (argv.includes('--verify-now')) {
        return out(await api(`/v1/sites/${needSite()}/optimizations/${encodeURIComponent(itemId)}/verify`, {}, { method: 'POST', body: {} }));
      }
      return out(updated);
    }
    case 'opt-verify': {
      const itemId = positional[2];
      if (!itemId) { console.error('error: item_id required: pvuv opt-verify <site_id> <item_id>'); process.exit(2); }
      return out(await api(`/v1/sites/${needSite()}/optimizations/${encodeURIComponent(itemId)}/verify`, {}, { method: 'POST', body: {} }));
    }
    case 'schema':
      return out(await api(`/v1/sites/${needSite()}/sql-schema`));
    case 'sql': {
      const sql = positional[2];
      if (!sql) { console.error('error: SQL string required: pvuv sql <site_id> "SELECT ..."'); process.exit(2); }
      return out(await api(`/v1/sites/${needSite()}/query-sql`, {}, {
        method: 'POST',
        body: { sql, limit: flag('limit') ? Number(flag('limit')) : undefined },
      }), (d) => `${table(d.rows || [], d.columns)}\n\n(${d.row_count} rows${d.truncated ? ', truncated' : ''}, ${d.elapsed_ms}ms)`);
    }
    case 'onboard': {
      const domainsRaw = flag('domains', '');
      const domains = typeof domainsRaw === 'string' ? domainsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
      return out(await api('/v1/agent/onboard-site', {}, {
        method: 'POST',
        body: {
          site_id: flag('site-id'),
          name: flag('name'),
          domains: domains.length ? domains : undefined,
          archetype: flag('archetype'),
          timezone: flag('timezone'),
        },
      }));
    }
    case 'verify-ingestion':
      return out(await api(`/v1/sites/${needSite()}/verify-ingestion`, {}, {
        method: 'POST',
        body: { minutes: Number(flag('minutes', 60)) || 60, path: flag('path'), event_name: flag('event'), test_tag: flag('tag') },
      }));
    case 'alert-rules':
      return out(await api('/v1/alert-rules'), (d) =>
        table(d.rules || [], ['id', 'site_id', 'rule_type', 'webhook_format', 'cooldown_minutes', 'enabled', 'name']));
    case 'alert-upsert': {
      const ruleType = flag('rule-type');
      const webhookUrl = flag('webhook-url');
      if (!ruleType || !webhookUrl) { console.error('error: --rule-type and --webhook-url are required'); process.exit(2); }
      let threshold = {};
      const rawTh = flag('threshold');
      if (rawTh && typeof rawTh === 'string') threshold = JSON.parse(rawTh);
      return out(await api('/v1/alert-rules', {}, {
        method: 'POST',
        body: {
          id: flag('id'),
          site_id: flag('site', '*'),
          name: flag('name'),
          rule_type: ruleType,
          webhook_url: webhookUrl,
          webhook_format: flag('format', 'generic'),
          threshold,
          cooldown_minutes: Number(flag('cooldown', 180)) || 180,
          enabled: !argv.includes('--disabled'),
        },
      }));
    }
    case 'alert-test': {
      const ruleId = positional[1];
      if (!ruleId) { console.error('error: rule_id required: pvuv alert-test <rule_id>'); process.exit(2); }
      return out(await api(`/v1/alert-rules/${encodeURIComponent(ruleId)}/test`, {}, { method: 'POST', body: {} }));
    }
    case 'seo':
      return out(await api(`/v1/sites/${needSite()}/gsc`, { period: flag('period', '30d'), q: flag('search'), limit: flag('limit', 50) }), (d) =>
        `${pairs(d.summary || {})}\n\nStriking-Distance Opportunities (Pos 4–15)\n${table(d.opportunities || [], ['query', 'landing_page', 'position', 'impressions', 'clicks', 'real_visitors', 'conversions', 'rpv', 'opportunity_score'])}`);
    case 'segments':
      return out(await api(`/v1/sites/${needSite()}/segments`), (d) =>
        `Saved Segments\n${table(d.segments || [], ['id', 'name', 'color'])}\n\nStarter Presets\n${table(d.presets || [], ['id', 'name', 'color'])}`);
    case 'segment-create': {
      const name = flag('name');
      const rawFilters = flag('filters');
      if (!name || !rawFilters) { console.error('error: --name and --filters JSON required'); process.exit(2); }
      return out(await api(`/v1/sites/${needSite()}/segments`, {}, {
        method: 'POST',
        body: { name, description: flag('desc', ''), color: flag('color', '#2563eb'), filters: JSON.parse(rawFilters) },
      }));
    }
    case 'segment-compare':
      return out(await api(`/v1/sites/${needSite()}/segments/compare`, {
        period: flag('period', '30d'), a: flag('a', 'all'), b: flag('b', 'preset_mobile'), metric: flag('metric', 'uv'),
      }));
    case 'auto-events':
      return out(await api(`/v1/sites/${needSite()}/auto_events`, { period: flag('period', '30d'), limit: flag('limit', 25) }), (d) =>
        `${pairs(d.summary || {})}\n\nOutbound Links\n${table(d.outbound || [])}\n\nDownloads\n${table(d.downloads || [])}\n\nSite Search\n${table(d.site_search || [])}`);
    case 'forms':
      return out(await api(`/v1/sites/${needSite()}/forms`, { period: flag('period', '30d') }), (d) =>
        `${pairs(d.summary || {})}\n\nForms\n${table(d.forms || [], ['form', 'path', 'starts', 'submits', 'abandons', 'completion_rate', 'top_dropoff_field'])}`);
    default:
      console.error(`unknown command: ${cmd}\n\n${USAGE}`);
      process.exit(2);
  }
}

main().catch((err) => { console.error(`error: ${err.message}`); process.exit(1); });
