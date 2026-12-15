/**
 * Phase 5: Controlled Read-Only SQL Sandbox (`query_readonly_sql`) + Schema Catalog.
 *
 * Security model (defense in depth):
 *  1. Strict SQL lexer strips comments (rejecting unclosed comments) and parses
 *     string literals, quoted identifiers, words, and punctuation accurately.
 *  2. Single statement only (rejects any non-trailing `;`).
 *  3. Must begin with `SELECT` or `WITH` (rejects `RECURSIVE` to prevent infinite CTE DoS).
 *  4. Rejects ALL DDL/DML/admin keywords anywhere (`INSERT`, `UPDATE`, `DELETE`, `DROP`,
 *     `ALTER`, `CREATE`, `REPLACE`, `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM`, `REINDEX`,
 *     `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, `TRIGGER`, `EXPLAIN`,
 *     `LOAD_EXTENSION`, `RECURSIVE`).
 *  5. Rejects restricted/secret/internal tables anywhere (`sqlite_master`, `sqlite_schema`,
 *     `api_tokens`, `agent_api_keys`, `agent_audit_log`, `agent_handoff_webhooks`,
 *     `alert_rules`, `alert_deliveries`, `users`, `instance_settings`, `sites`, etc.).
 *  6. Strict analytics table allowlist — every table referenced after `FROM` / `JOIN`
 *     (excluding query-defined CTEs) MUST be an allowed analytics table or existing
 *     `events_YYYYMM` partition.
 *  7. Mandatory `site_id` isolation — every allowed table reference is rewritten into a
 *     bound subquery `(SELECT ... FROM <table> WHERE site_id = ?)` so an agent can NEVER
 *     read another site's rows even if it omits `WHERE site_id` or passes `OR 1=1`.
 *  8. Virtual `events` alias expands to `UNION ALL` across existing recent `events_YYYYMM`
 *     partitions (up to 6 most recent) with canonical columns and `WHERE site_id = ?`.
 *  9. Hard row cap (`LIMIT <= 200`), SQL length cap (4,000 chars), and execution timeout.
 */

import { ensureEventColumns, unionAllBalanced } from '../../../shared/events';
import { ApiError } from './queries';

const MAX_SQL_LEN = 4000;
export const MAX_SQL_ROWS = 200;
const MAX_EVENT_PARTITIONS = 6;
const QUERY_TIMEOUT_MS = 10_000;

const FORBIDDEN_KEYWORDS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'CREATE', 'REPLACE',
  'ATTACH', 'DETACH', 'PRAGMA', 'VACUUM', 'REINDEX', 'BEGIN', 'COMMIT',
  'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'TRIGGER', 'EXPLAIN', 'ANALYZE',
  'LOAD_EXTENSION', 'RECURSIVE', 'INTO', 'SET',
]);

const FORBIDDEN_TABLES = new Set([
  'sqlite_master', 'sqlite_schema', 'sqlite_temp_master', 'sqlite_temp_schema', 'sqlite_sequence',
  'api_tokens', 'agent_api_keys', 'agent_audit_log', 'agent_handoff_webhooks',
  'site_s2s_keys', 'gsc_connections',
  'alert_rules', 'alert_deliveries', 'users', 'instance_settings', 'sites',
  'sessions_auth', 'd1_migrations',
]);

/** Canonical real D1 analytics tables allowed inside the read-only SQL sandbox. */
const ALLOWED_REAL_TABLES = new Set([
  'sessions',
  'visitor_profiles',
  'identities',
  'rollup_site_daily',
  'rollup_page_daily',
  'rollup_source_daily',
  'rollup_edge_daily',
  'rollup_edge_agent_daily',
  'funnels',
  'annotations',
  'revenue_events',
  'visitor_daily',
  'tracking_plans',
  'anomaly_reports',
  'optimization_items',
  'ai_reports',
  'cluster_flags',
  'gsc_daily_metrics',
  'saved_segments',
  'backup_snapshots',
  'site_memos',
  'site_roadmap_profiles',
  'site_roadmap_steps',
  'site_roadmap_revisions',
]);

/** Friendly aliases mapped to canonical real tables (or virtual `events`). */
const TABLE_ALIASES: Record<string, string> = {
  visitors: 'visitor_profiles',
  daily_rollups: 'rollup_site_daily',
};

/** Canonical columns projected from every `events_YYYYMM` partition so UNION ALL is
 *  guaranteed column-aligned even when older partitions gained late columns via ALTER TABLE. */
const CANONICAL_EVENT_COLUMNS = [
  'id', 'eid', 'site_id', 'event', 'visitor_id', 'session_id', 'user_id',
  'url', 'hostname', 'path', 'referrer', 'ref_domain',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'country', 'region', 'city', 'browser', 'os', 'device_type', 'screen_w', 'screen_h', 'lang',
  'asn', 'asn_type', 'duration_ms', 'scroll_depth', 'had_interaction', 'had_pointer',
  'revenue', 'revenue_usd', 'currency', 'props',
  'ft_source', 'ft_medium', 'ft_campaign',
  'bot_score', 'verdict', 'bot_flags', 'bot_category',
  'lcp_ms', 'cls', 'inp_ms', 'fcp_ms', 'ttfb_ms',
  'err_count', 'rage_count', 'dead_count', 'quick_back_count',
  'http_status', 'release', 'experiment', 'variant', 'source_channel',
  'ts', 'created_at',
].join(', ');

const CLAUSE_STOP_KEYWORDS = new Set([
  'WHERE', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'NATURAL', 'OUTER',
  'ON', 'USING', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT',
  'WINDOW', 'VALUES', 'SET',
]);

interface Token {
  type: 'word' | 'ident' | 'string' | 'number' | 'punct' | 'ws';
  raw: string;
  value: string; // unquoted for ident, uppercase for word
  start: number;
  end: number;
}

function tokenizeSql(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = src.length;

  while (i < n) {
    const ch = src[i];

    // Whitespace
    if (/\s/.test(ch)) {
      const start = i;
      while (i < n && /\s/.test(src[i])) i++;
      tokens.push({ type: 'ws', raw: src.slice(start, i), value: ' ', start, end: i });
      continue;
    }

    // Single-line comment -- ...
    if (ch === '-' && src[i + 1] === '-') {
      const start = i;
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      tokens.push({ type: 'ws', raw: ' ', value: ' ', start, end: i });
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && src[i + 1] === '*') {
      const start = i;
      i += 2;
      let closed = false;
      while (i < n - 1) {
        if (src[i] === '*' && src[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new ApiError(400, 'unclosed block comment in SQL');
      tokens.push({ type: 'ws', raw: ' ', value: ' ', start, end: i });
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      const start = i;
      i++;
      let closed = false;
      while (i < n) {
        if (src[i] === "'") {
          if (src[i + 1] === "'") { i += 2; continue; }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new ApiError(400, 'unterminated string literal in SQL');
      const raw = src.slice(start, i);
      tokens.push({ type: 'string', raw, value: raw, start, end: i });
      continue;
    }

    // Double-quoted or backtick identifier
    if (ch === '"' || ch === '`') {
      const q = ch;
      const start = i;
      i++;
      let closed = false;
      while (i < n) {
        if (src[i] === q) {
          if (src[i + 1] === q) { i += 2; continue; }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) throw new ApiError(400, 'unterminated quoted identifier in SQL');
      const raw = src.slice(start, i);
      const val = raw.slice(1, -1).replaceAll(q + q, q);
      tokens.push({ type: 'ident', raw, value: val, start, end: i });
      continue;
    }

    // Bracket-quoted identifier [col]
    if (ch === '[') {
      const start = i;
      i++;
      let closed = false;
      while (i < n) {
        if (src[i] === ']') { i++; closed = true; break; }
        i++;
      }
      if (!closed) throw new ApiError(400, 'unterminated bracket identifier in SQL');
      const raw = src.slice(start, i);
      tokens.push({ type: 'ident', raw, value: raw.slice(1, -1), start, end: i });
      continue;
    }

    // Word / identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      const raw = src.slice(start, i);
      tokens.push({ type: 'word', raw, value: raw.toUpperCase(), start, end: i });
      continue;
    }

    // Number
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9.]/.test(src[i])) i++;
      const raw = src.slice(start, i);
      tokens.push({ type: 'number', raw, value: raw, start, end: i });
      continue;
    }

    // Punctuation / operator
    tokens.push({ type: 'punct', raw: ch, value: ch, start: i, end: i + 1 });
    i++;
  }

  return tokens;
}

/** Collect CTE names declared in a leading `WITH name AS (...), name2 AS (...)` clause. */
function collectCteNames(sig: Token[]): Set<string> {
  const ctes = new Set<string>();
  if (!sig.length || sig[0].type !== 'word' || sig[0].value !== 'WITH') return ctes;
  let i = 1;
  while (i < sig.length) {
    const nameTok = sig[i];
    if (!nameTok || (nameTok.type !== 'word' && nameTok.type !== 'ident')) break;
    const cteName = (nameTok.type === 'word' ? nameTok.raw : nameTok.value).toLowerCase();
    ctes.add(cteName);
    i++;
    // Optional column list: cte(a, b)
    if (sig[i]?.type === 'punct' && sig[i].value === '(') {
      let depth = 0;
      while (i < sig.length) {
        if (sig[i].type === 'punct' && sig[i].value === '(') depth++;
        else if (sig[i].type === 'punct' && sig[i].value === ')') { depth--; i++; if (depth === 0) break; continue; }
        i++;
      }
    }
    if (sig[i]?.type === 'word' && sig[i].value === 'AS') i++;
    if (sig[i]?.type === 'word' && (sig[i].value === 'NOT' || sig[i].value === 'MATERIALIZED')) {
      if (sig[i].value === 'NOT') i++;
      if (sig[i]?.type === 'word' && sig[i].value === 'MATERIALIZED') i++;
    }
    if (sig[i]?.type === 'punct' && sig[i].value === '(') {
      let depth = 0;
      while (i < sig.length) {
        if (sig[i].type === 'punct' && sig[i].value === '(') depth++;
        else if (sig[i].type === 'punct' && sig[i].value === ')') { depth--; i++; if (depth === 0) break; continue; }
        i++;
      }
    } else {
      break;
    }
    if (sig[i]?.type === 'punct' && sig[i].value === ',') { i++; continue; }
    break;
  }
  return ctes;
}

export async function listExistingEventPartitions(db: D1Database): Promise<string[]> {
  const res = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'events_%' ORDER BY name DESC")
    .all<{ name: string }>();
  return res.results
    .map((r) => r.name)
    .filter((n) => /^events_\d{6}$/.test(n));
}

export interface ScopedSqlPlan {
  scopedSql: string;
  binds: unknown[];
  limit: number;
  tablesUsed: string[];
}

/**
 * Validate raw SQL strictly and rewrite every analytics table reference into a
 * site-scoped subquery `(SELECT ... FROM <table_or_union> WHERE site_id = ?)`.
 */
export function buildScopedReadonlySql(
  rawSql: string,
  siteId: string,
  existingPartitions: string[],
  requestedLimit?: number,
): ScopedSqlPlan {
  const trimmed = String(rawSql ?? '').trim();
  if (!trimmed) throw new ApiError(400, 'sql is required');
  if (trimmed.length > MAX_SQL_LEN) {
    throw new ApiError(400, `sql exceeds max length of ${MAX_SQL_LEN} characters`);
  }

  const allTokens = tokenizeSql(trimmed);
  const sigIdx: number[] = [];
  for (let idx = 0; idx < allTokens.length; idx++) {
    if (allTokens[idx].type !== 'ws') sigIdx.push(idx);
  }
  if (sigIdx.length === 0) throw new ApiError(400, 'sql is empty');

  // Allow at most a single trailing semicolon; reject any interior semicolon (multi-statement).
  let endSigPos = sigIdx.length;
  if (allTokens[sigIdx[endSigPos - 1]].type === 'punct' && allTokens[sigIdx[endSigPos - 1]].value === ';') {
    endSigPos--;
  }
  if (endSigPos === 0) throw new ApiError(400, 'sql is empty');

  const sig: Token[] = [];
  for (let p = 0; p < endSigPos; p++) {
    const tok = allTokens[sigIdx[p]];
    if (tok.type === 'punct' && tok.value === ';') {
      throw new ApiError(400, 'multiple SQL statements are not allowed');
    }
    sig.push(tok);
  }

  // Must start with SELECT or WITH
  const first = sig[0];
  if (first.type !== 'word' || (first.value !== 'SELECT' && first.value !== 'WITH')) {
    throw new ApiError(400, 'only read-only SELECT or WITH ... SELECT queries are allowed');
  }

  // Reject forbidden keywords & forbidden table/system identifiers anywhere
  for (const tok of sig) {
    if (tok.type === 'word') {
      if (FORBIDDEN_KEYWORDS.has(tok.value)) {
        throw new ApiError(400, `forbidden SQL keyword: ${tok.value}`);
      }
      const lower = tok.raw.toLowerCase();
      if (FORBIDDEN_TABLES.has(lower) || lower.startsWith('pragma_') || lower.startsWith('sqlite_')) {
        throw new ApiError(400, `access to restricted table/object '${tok.raw}' is forbidden`);
      }
    } else if (tok.type === 'ident') {
      const lower = tok.value.toLowerCase();
      if (FORBIDDEN_TABLES.has(lower) || lower.startsWith('pragma_') || lower.startsWith('sqlite_')) {
        throw new ApiError(400, `access to restricted table/object '${tok.value}' is forbidden`);
      }
    }
  }

  // Reject schema-qualified table refs like main.api_tokens or temp.foo
  for (let p = 0; p < sig.length - 1; p++) {
    const cur = sig[p];
    const next = sig[p + 1];
    if (
      (cur.type === 'word' || cur.type === 'ident')
      && next.type === 'punct' && next.value === '.'
    ) {
      const lower = (cur.type === 'word' ? cur.raw : cur.value).toLowerCase();
      if (lower === 'main' || lower === 'temp') {
        throw new ApiError(400, `schema-qualified references (${cur.raw}.*) are not allowed`);
      }
    }
  }

  const cteNames = collectCteNames(sig);
  const partitionSet = new Set(existingPartitions);
  const activePartitions = existingPartitions.slice(0, MAX_EVENT_PARTITIONS);

  // Map from token index in `allTokens` -> replacement snippet + binds
  const replacements = new Map<number, { sql: string; binds: unknown[] }>();
  const tablesUsed = new Set<string>();

  const nextSigAt = (p: number): Token | undefined => (p < sig.length ? sig[p] : undefined);

  for (let p = 0; p < sig.length; p++) {
    const tok = sig[p];
    if (tok.type !== 'word') continue;
    if (tok.value !== 'FROM' && tok.value !== 'JOIN') continue;

    // Look at the table target immediately following FROM / JOIN
    const target = nextSigAt(p + 1);
    if (!target) throw new ApiError(400, `missing table name after ${tok.value}`);
    // Subquery: FROM (SELECT ...) → inner FROMs will be inspected as loop continues
    if (target.type === 'punct' && target.value === '(') continue;
    if (target.type !== 'word' && target.type !== 'ident') {
      throw new ApiError(400, `invalid table reference after ${tok.value}`);
    }

    // Disallow schema.table after FROM/JOIN (e.g. db.table)
    const afterTarget = nextSigAt(p + 2);
    if (afterTarget && afterTarget.type === 'punct' && afterTarget.value === '.') {
      throw new ApiError(400, 'qualified table names (schema.table) are not allowed');
    }

    const rawName = (target.type === 'word' ? target.raw : target.value).toLowerCase();

    // Query-local CTE: safe because all base tables inside the CTE are themselves scoped!
    if (cteNames.has(rawName)) continue;

    // Reject table-valued functions like pragma_table_info('...')
    if (afterTarget && afterTarget.type === 'punct' && afterTarget.value === '(') {
      throw new ApiError(400, `table-valued functions (${rawName}(...)) are not allowed`);
    }

    // Resolve alias or partition
    const canonical = TABLE_ALIASES[rawName] ?? rawName;
    const isVirtualEvents = rawName === 'events';
    const isExplicitEventPart = /^events_\d{6}$/.test(rawName);

    if (!isVirtualEvents && !isExplicitEventPart && !ALLOWED_REAL_TABLES.has(canonical)) {
      throw new ApiError(400, `table '${rawName}' is not in the read-only analytics allowlist`);
    }
    if (isExplicitEventPart && !partitionSet.has(rawName)) {
      throw new ApiError(400, `event partition '${rawName}' does not exist`);
    }

    // Determine whether the user already supplied an alias (AS foo or bare foo)
    let hasExplicitAlias = false;
    if (afterTarget) {
      if (afterTarget.type === 'word' && afterTarget.value === 'AS') {
        hasExplicitAlias = true;
      } else if (
        (afterTarget.type === 'word' && !CLAUSE_STOP_KEYWORDS.has(afterTarget.value))
        || afterTarget.type === 'ident'
      ) {
        hasExplicitAlias = true;
      }
    }

    const aliasSuffix = hasExplicitAlias ? '' : ` AS ${rawName}`;
    const tokIdx = sigIdx[p + 1];
    tablesUsed.add(rawName);

    if (isVirtualEvents) {
      if (activePartitions.length === 0) {
        // No event tables exist yet — return an empty typed subquery
        replacements.set(tokIdx, {
          sql: `(SELECT ${CANONICAL_EVENT_COLUMNS.split(', ').map((c) => `NULL AS ${c}`).join(', ')} WHERE 1 = 0)${aliasSuffix}`,
          binds: [],
        });
      } else {
        const unionSql = unionAllBalanced(
          activePartitions.map((pt) => `SELECT ${CANONICAL_EVENT_COLUMNS} FROM ${pt} WHERE site_id = ?`),
        );
        replacements.set(tokIdx, {
          sql: `(${unionSql})${aliasSuffix}`,
          binds: activePartitions.map(() => siteId),
        });
      }
    } else if (isExplicitEventPart) {
      replacements.set(tokIdx, {
        sql: `(SELECT * FROM ${rawName} WHERE site_id = ?)${aliasSuffix}`,
        binds: [siteId],
      });
    } else {
      replacements.set(tokIdx, {
        sql: `(SELECT * FROM ${canonical} WHERE site_id = ?)${aliasSuffix}`,
        binds: [siteId],
      });
    }
  }

  // Reconstruct rewritten SQL up to the last non-trailing-semicolon token
  const lastTokIdx = sigIdx[endSigPos - 1];
  const parts: string[] = [];
  const binds: unknown[] = [];
  for (let idx = 0; idx <= lastTokIdx; idx++) {
    const rep = replacements.get(idx);
    if (rep) {
      parts.push(rep.sql);
      binds.push(...rep.binds);
    } else {
      parts.push(allTokens[idx].raw);
    }
  }

  const limit = Math.min(Math.max(Math.round(Number(requestedLimit) || MAX_SQL_ROWS), 1), MAX_SQL_ROWS);
  // Fetch limit + 1 to detect truncation accurately, then slice to limit
  const scopedSql = `SELECT * FROM (${parts.join('')}) AS _pvuv_q LIMIT ?`;
  binds.push(limit + 1);

  return {
    scopedSql,
    binds,
    limit,
    tablesUsed: [...tablesUsed],
  };
}

export interface SqlQueryResult {
  site_id: string;
  columns: string[];
  rows: Record<string, unknown>[];
  row_count: number;
  limit: number;
  truncated: boolean;
  tables_used: string[];
  elapsed_ms: number;
}

/** Execute a validated, site-scoped read-only SQL query against D1. */
export async function executeReadonlySql(
  db: D1Database,
  siteId: string,
  rawSql: string,
  requestedLimit?: number,
): Promise<SqlQueryResult> {
  const started = Date.now();
  const partitions = await listExistingEventPartitions(db);
  // Ensure late columns exist on the active partitions before UNION ALL
  for (const pt of partitions.slice(0, MAX_EVENT_PARTITIONS)) {
    try { await ensureEventColumns(db, pt); } catch { /* ignore */ }
  }

  const plan = buildScopedReadonlySql(rawSql, siteId, partitions, requestedLimit);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: D1Result<Record<string, unknown>>;
  try {
    const queryPromise = db.prepare(plan.scopedSql).bind(...plan.binds).all<Record<string, unknown>>();
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ApiError(408, 'SQL query timed out (10s limit)')), QUERY_TIMEOUT_MS);
    });
    result = await Promise.race([queryPromise, timeoutPromise]);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new ApiError(400, `SQL error: ${msg}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const rawRows = result.results || [];
  const truncated = rawRows.length > plan.limit;
  const rows = truncated ? rawRows.slice(0, plan.limit) : rawRows;
  const columns = rows.length > 0 ? Object.keys(rows[0]) : [];

  return {
    site_id: siteId,
    columns,
    rows,
    row_count: rows.length,
    limit: plan.limit,
    truncated,
    tables_used: plan.tablesUsed,
    elapsed_ms: Math.max(0, Date.now() - started),
  };
}

/** Return clean schema documentation + sample SQL queries so agents write valid SQL on try #1. */
export async function getSchemaCatalog(db: D1Database, siteId: string) {
  const partitions = await listExistingEventPartitions(db);
  return {
    site_id: siteId,
    dialect: 'SQLite (Cloudflare D1)',
    guardrails: {
      statements: 'Single read-only SELECT or WITH ... SELECT only',
      site_isolation: 'Mandatory automatic site_id scoping on every table (cannot read other sites)',
      max_rows: MAX_SQL_ROWS,
      timeout_ms: QUERY_TIMEOUT_MS,
      blocked: 'DDL/DML, PRAGMA, multi-statements, recursive CTEs, auth/key/webhook/settings tables',
    },
    active_event_partitions: partitions,
    tables: [
      {
        name: 'events',
        kind: 'virtual_union',
        description: `Unified view over the latest ${MAX_EVENT_PARTITIONS} monthly events_YYYYMM partitions (automatically scoped to site_id).`,
        columns: [
          'ts (INTEGER ms)', 'event (TEXT: pageview|page_leave|404|custom)', 'path (TEXT)', 'url (TEXT)',
          'visitor_id (TEXT)', 'session_id (TEXT)', 'verdict (clean|suspect|bot|crawler)', 'bot_score (INT)',
          'ref_domain (TEXT)', 'utm_source', 'utm_medium', 'utm_campaign',
          'country', 'browser', 'os', 'device_type', 'duration_ms', 'scroll_depth',
          'lcp_ms', 'cls', 'inp_ms', 'err_count', 'rage_count', 'dead_count', 'quick_back_count',
          'http_status', 'release', 'experiment', 'variant', 'revenue_usd', 'props (JSON TEXT)',
        ],
      },
      {
        name: 'sessions',
        kind: 'table',
        description: 'Per-visit session rollups maintained live by the consumer worker.',
        columns: [
          'session_id', 'visitor_id', 'entry_page', 'exit_page', 'pageviews', 'events_count',
          'duration_ms', 'is_bounce', 'source', 'medium', 'campaign', 'channel',
          'country', 'device_type', 'verdict', 'bot_score', 'started_at (ms)', 'last_active_at (ms)',
        ],
      },
      {
        name: 'visitor_profiles',
        aliases: ['visitors'],
        kind: 'table',
        description: 'Cross-session visitor lifetime profiles and bot scoring.',
        columns: ['visitor_id', 'events_count', 'sessions_count', 'bot_score', 'verdict', 'first_seen (ms)', 'last_seen (ms)'],
      },
      {
        name: 'rollup_site_daily',
        aliases: ['daily_rollups'],
        kind: 'table',
        description: 'Completed daily site-level KPIs (local site timezone YYYY-MM-DD).',
        columns: [
          'day (YYYY-MM-DD)', 'pv', 'uv', 'sessions', 'bounce_rate', 'bounce_rate_single',
          'avg_duration_ms', 'visit_duration_ms', 'clean_count', 'suspect_count', 'bot_count',
          'crawler_count', 'conversions', 'revenue_usd',
        ],
      },
      {
        name: 'rollup_page_daily',
        kind: 'table',
        description: 'Completed daily per-page PV/UV/bounces.',
        columns: ['day', 'hostname', 'path', 'pv', 'uv', 'sessions', 'bounces', 'pv_clean', 'uv_clean'],
      },
      {
        name: 'rollup_source_daily',
        kind: 'table',
        description: 'Completed daily acquisition source/UTM rollups.',
        columns: ['day', 'source', 'medium', 'campaign', 'pv', 'uv', 'sessions', 'conversions', 'revenue_usd', 'pv_clean', 'uv_clean'],
      },
      {
        name: 'revenue_events',
        kind: 'table',
        description: 'Idempotent payment & revenue attribution ledger (SDK + Stripe/webhooks).',
        columns: ['order_id', 'visitor_id', 'session_id', 'amount', 'currency', 'amount_usd', 'product', 'source', 'channel', 'campaign', 'landing_page', 'provider', 'ts'],
      },
      {
        name: 'annotations',
        kind: 'table',
        description: 'Timeline markers (release | marketing | incident | note).',
        columns: ['id', 'event_date (YYYY-MM-DD)', 'title', 'category', 'url', 'created_at'],
      },
      {
        name: 'site_memos',
        kind: 'table',
        description: 'Per-site change logs (entry_type="log") and reusable site knowledge cards (entry_type="knowledge").',
        columns: ['id', 'entry_type', 'title', 'body', 'category', 'author_type', 'author_name', 'version', 'url', 'tags (JSON)', 'occurred_at', 'pinned', 'annotation_id', 'created_at', 'updated_at'],
      },
      {
        name: 'site_roadmap_profiles',
        kind: 'table',
        description: 'Per-site roadmap North Star goal, core positioning guardrail, repo/deploy pipeline binding, SEO release policy, owner agent, and plan version.',
        columns: [
          'site_id', 'north_star_goal', 'core_positioning', 'owner_agent', 'plan_version',
          'repo_url', 'default_branch', 'deploy_pipeline', 'deploy_verify_cmd',
          'seo_policy', 'min_release_interval_days', 'release_policy_note',
          'created_at', 'updated_at',
        ],
      },
      {
        name: 'site_roadmap_steps',
        kind: 'table',
        description: 'Ordered per-site iteration milestones with horizon, SEO impact, rationale, evidence_refs JSON, verification & fallback plans, baseline/effect snapshots, target metric/date, status, actual result, and linked memo.',
        columns: [
          'id', 'site_id', 'step_order', 'phase', 'category', 'horizon', 'seo_impact',
          'title', 'description', 'rationale', 'evidence_refs', 'verification_plan',
          'fallback_plan', 'baseline_snapshot', 'effect_summary',
          'target_metric', 'target_date', 'status', 'actual_result', 'achieved_at',
          'linked_memo_id', 'source', 'assigned_agent', 'created_by_type', 'created_by_name',
          'created_at', 'updated_at',
        ],
      },
      {
        name: 'site_roadmap_revisions',
        kind: 'table',
        description: 'Audit trail of all roadmap plan changes (who, when, action, reason, summary).',
        columns: ['id', 'site_id', 'step_id', 'action', 'actor_type', 'actor_name', 'reason', 'summary', 'created_at'],
      },
      {
        name: 'funnels',
        kind: 'table',
        description: 'Saved multi-step conversion funnels.',
        columns: ['funnel_id', 'name', 'steps (JSON)', 'created_at', 'updated_at'],
      },
      {
        name: 'tracking_plans',
        kind: 'table',
        description: 'Expected custom events and required properties.',
        columns: ['event_name', 'description', 'required_props (JSON)', 'updated_at'],
      },
      {
        name: 'optimization_items',
        kind: 'table',
        description: 'Agent optimization ledger & post-release verification results.',
        columns: ['id', 'title', 'source_type', 'target_path', 'metric_key', 'baseline_value', 'post_value', 'delta_pct', 'status', 'verdict_summary', 'deployed_at', 'verified_at'],
      },
      {
        name: 'visitor_daily',
        kind: 'table',
        description: 'Daily clean-visitor activity rollup for retention cohort queries.',
        columns: ['day', 'visitor_id', 'channel', 'entry_page', 'sessions', 'pageviews', 'conversions'],
      },
      {
        name: 'anomaly_reports',
        kind: 'table',
        description: 'Daily trend anomalies detected by cron.',
        columns: ['day', 'dimension', 'baseline', 'actual', 'deviation', 'evidence (JSON)', 'status'],
      },
    ],
    sample_queries: [
      {
        name: 'Top friction pages (last 7 days)',
        sql: "SELECT path, COUNT(*) AS rows, SUM(COALESCE(rage_count,0)) AS rage, SUM(COALESCE(dead_count,0)) AS dead, SUM(COALESCE(err_count,0)) AS errs FROM events WHERE verdict NOT IN ('bot','crawler') AND ts >= (CAST(strftime('%s','now') AS INTEGER) - 7*86400) * 1000 GROUP BY path HAVING (rage + dead + errs) > 0 ORDER BY (errs*3 + rage*2 + dead) DESC LIMIT 20",
      },
      {
        name: 'Top 404 paths with referrers',
        sql: "SELECT path, COALESCE(ref_domain, '(direct)') AS ref_domain, COUNT(*) AS hits, COUNT(DISTINCT visitor_id) AS uv FROM events WHERE (event = '404' OR http_status = 404) AND verdict NOT IN ('bot','crawler') GROUP BY path, ref_domain ORDER BY hits DESC LIMIT 20",
      },
      {
        name: 'Daily clean vs bot traffic trend (14d)',
        sql: "SELECT day, pv, uv, clean_count, bot_count, crawler_count, ROUND(100.0 * (clean_count + suspect_count) / MAX(pv, 1), 1) AS human_pct FROM rollup_site_daily ORDER BY day DESC LIMIT 14",
      },
      {
        name: 'High-intent sessions without conversion',
        sql: "SELECT session_id, visitor_id, entry_page, exit_page, pageviews, duration_ms, source, country FROM sessions WHERE verdict = 'clean' AND pageviews >= 3 AND duration_ms >= 30000 ORDER BY started_at DESC LIMIT 25",
      },
      {
        name: 'Revenue by channel and landing page',
        sql: "SELECT COALESCE(channel, 'direct') AS channel, COALESCE(landing_page, '/') AS landing_page, COUNT(*) AS orders, ROUND(SUM(amount_usd), 2) AS revenue_usd FROM revenue_events GROUP BY channel, landing_page ORDER BY revenue_usd DESC LIMIT 20",
      },
    ],
  };
}
