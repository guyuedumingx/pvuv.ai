/**
 * Site Memos & Knowledge Base: per-site changelog, AI release notes,
 * owner manual memos, and reusable long-term site knowledge cards
 * (competitor analysis, SEO strategy, audience insights, product decisions, lessons).
 *
 * Shared by:
 *   - Console REST API (`/api/sites/:siteId/memos`)
 *   - Public API worker (`/v1/sites/:siteId/memos`)
 *   - Remote Streamable-HTTP MCP (`/mcp`: list_site_memos, create_site_memo,
 *     update_site_memo, delete_site_memo)
 *
 * All queries strictly enforce `site_id` isolation. Chart annotation sync
 * (`also_annotate`) is best-effort and never blocks memo creation.
 */

import { ApiError, siteTimezone } from './queries';
import { createAnnotation, type AnnotationRow } from './deep-queries';

export const MEMO_ENTRY_TYPES = ['log', 'knowledge'] as const;
export type MemoEntryType = (typeof MEMO_ENTRY_TYPES)[number];

export const LOG_CATEGORIES = [
  'release',
  'seo',
  'content',
  'ops',
  'incident',
  'note',
] as const;

export const KNOWLEDGE_CATEGORIES = [
  'competitor',
  'seo_strategy',
  'audience',
  'product',
  'lesson',
  'reference',
] as const;

export const MEMO_CATEGORIES = [
  ...LOG_CATEGORIES,
  ...KNOWLEDGE_CATEGORIES,
] as const;

export type LogCategory = (typeof LOG_CATEGORIES)[number];
export type KnowledgeCategory = (typeof KNOWLEDGE_CATEGORIES)[number];
export type MemoCategory = (typeof MEMO_CATEGORIES)[number];

export const MEMO_AUTHOR_TYPES = ['ai', 'human'] as const;
export type MemoAuthorType = (typeof MEMO_AUTHOR_TYPES)[number];

const ENTRY_TYPE_SET = new Set<string>(MEMO_ENTRY_TYPES);
const CATEGORY_SET = new Set<string>(MEMO_CATEGORIES);
const KNOWLEDGE_CATEGORY_SET = new Set<string>(KNOWLEDGE_CATEGORIES);
const AUTHOR_TYPE_SET = new Set<string>(MEMO_AUTHOR_TYPES);

const MAX_BODY_CHARS = 60000;

export interface SiteMemoRow {
  id: string;
  site_id: string;
  entry_type: string | null;
  title: string;
  body: string;
  category: string;
  author_type: string;
  author_name: string;
  version: string | null;
  url: string | null;
  tags: string | null;
  occurred_at: string;
  pinned: number;
  annotation_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface SiteMemo {
  id: string;
  site_id: string;
  entry_type: MemoEntryType;
  title: string;
  body: string;
  category: MemoCategory;
  author_type: MemoAuthorType;
  author_name: string;
  version: string;
  url: string;
  tags: string[];
  occurred_at: string;
  pinned: boolean;
  annotation_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface SiteMemoSummary {
  total: number;
  log_count: number;
  knowledge_count: number;
  ai_count: number;
  human_count: number;
  pinned_count: number;
  filtered_total: number;
}

export interface ListSiteMemosResult {
  memos: SiteMemo[];
  total: number;
  limit: number;
  offset: number;
  summary: SiteMemoSummary;
}

export interface ListSiteMemosOptions {
  entry_type?: string | null;
  category?: string | null;
  author_type?: string | null;
  q?: string | null;
  limit?: number;
  offset?: number;
}

export interface CreateSiteMemoInput {
  entry_type?: unknown;
  title?: unknown;
  body?: unknown;
  category?: unknown;
  author_type?: unknown;
  author_name?: unknown;
  version?: unknown;
  url?: unknown;
  tags?: unknown;
  occurred_at?: unknown;
  pinned?: unknown;
  also_annotate?: unknown;
}

export interface CreateSiteMemoDefaults {
  entry_type?: MemoEntryType;
  category?: MemoCategory;
  author_type?: MemoAuthorType;
  author_name?: string;
  also_annotate?: boolean;
}

export interface UpdateSiteMemoInput {
  entry_type?: unknown;
  title?: unknown;
  body?: unknown;
  append_body?: unknown;
  category?: unknown;
  author_type?: unknown;
  author_name?: unknown;
  version?: unknown;
  url?: unknown;
  tags?: unknown;
  occurred_at?: unknown;
  pinned?: unknown;
}

function genMemoId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return `memo_${hex}`;
}

export function mapMemoCategoryToAnnotation(category: MemoCategory): AnnotationRow['category'] {
  switch (category) {
    case 'release':
    case 'content':
      return 'release';
    case 'seo':
    case 'ops':
    case 'seo_strategy':
      return 'marketing';
    case 'incident':
      return 'incident';
    case 'note':
    case 'competitor':
    case 'audience':
    case 'product':
    case 'lesson':
    case 'reference':
    default:
      return 'note';
  }
}

function parseEntryType(raw: unknown, fallback: MemoEntryType): MemoEntryType {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!ENTRY_TYPE_SET.has(s)) {
    throw new ApiError(400, `invalid entry_type: expected 'log' or 'knowledge'`);
  }
  return s as MemoEntryType;
}

function parseEntryTypeFilter(raw: string | null | undefined): MemoEntryType | null {
  if (!raw || !raw.trim()) return null;
  const s = raw.trim().toLowerCase();
  if (s === 'all') return null;
  if (!ENTRY_TYPE_SET.has(s)) {
    throw new ApiError(400, `invalid entry_type filter: expected 'all', 'log', or 'knowledge'`);
  }
  return s as MemoEntryType;
}

function parseCategory(raw: unknown, fallback: MemoCategory): MemoCategory {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!CATEGORY_SET.has(s)) {
    throw new ApiError(400, `invalid category: expected one of ${MEMO_CATEGORIES.join(', ')}`);
  }
  return s as MemoCategory;
}

function parseAuthorType(raw: unknown, fallback: MemoAuthorType): MemoAuthorType {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!AUTHOR_TYPE_SET.has(s)) {
    throw new ApiError(400, `invalid author_type: expected 'ai' or 'human'`);
  }
  return s as MemoAuthorType;
}

function normalizeUrl(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  const s = String(raw).trim().slice(0, 500);
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    throw new ApiError(400, 'url must start with http:// or https://');
  }
  return s;
}

function normalizeBody(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  return String(raw).replace(/\r\n?/g, '\n').slice(0, MAX_BODY_CHARS);
}

function normalizeShortText(raw: unknown, maxLen: number): string {
  if (raw === undefined || raw === null) return '';
  return String(raw).trim().slice(0, maxLen);
}

export function normalizeTags(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  let items: unknown[] = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        items = Array.isArray(parsed) ? parsed : trimmed.split(/[,，]/);
      } catch {
        items = trimmed.split(/[,，]/);
      }
    } else {
      items = trimmed.split(/[,，]/);
    }
  } else {
    return [];
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const t = String(item ?? '').trim().replace(/^#+/, '').slice(0, 40);
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= 20) break;
  }
  return out;
}

function parseStoredTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map((x) => String(x)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function parseBoolFlag(raw: unknown, fallback: boolean): boolean {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return fallback;
}

function parseOccurredAt(raw: unknown, nowMs: number): { iso: string; ms: number; explicitDateOnly: string | null } {
  if (raw === undefined || raw === null || raw === '') {
    return { iso: new Date(nowMs).toISOString(), ms: nowMs, explicitDateOnly: null };
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) throw new ApiError(400, 'invalid occurred_at timestamp');
    return { iso: d.toISOString(), ms: d.getTime(), explicitDateOnly: null };
  }
  const s = String(raw).trim();
  if (!s) return { iso: new Date(nowMs).toISOString(), ms: nowMs, explicitDateOnly: null };
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T12:00:00.000Z`);
    if (Number.isNaN(ms)) throw new ApiError(400, 'invalid occurred_at date');
    return { iso: new Date(ms).toISOString(), ms, explicitDateOnly: s };
  }
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) throw new ApiError(400, 'invalid occurred_at timestamp (use ISO-8601)');
  return { iso: new Date(ms).toISOString(), ms, explicitDateOnly: null };
}

function formatDateInTz(ms: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function escapeLike(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function rowToMemo(row: SiteMemoRow): SiteMemo {
  const entryType: MemoEntryType = row.entry_type && ENTRY_TYPE_SET.has(row.entry_type)
    ? (row.entry_type as MemoEntryType)
    : 'log';
  return {
    id: row.id,
    site_id: row.site_id,
    entry_type: entryType,
    title: row.title,
    body: row.body ?? '',
    category: CATEGORY_SET.has(row.category) ? (row.category as MemoCategory) : 'note',
    author_type: AUTHOR_TYPE_SET.has(row.author_type) ? (row.author_type as MemoAuthorType) : 'human',
    author_name: row.author_name ?? '',
    version: row.version ?? '',
    url: row.url ?? '',
    tags: parseStoredTags(row.tags),
    occurred_at: row.occurred_at,
    pinned: Boolean(row.pinned),
    annotation_id: row.annotation_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function listSiteMemos(
  db: D1Database,
  siteId: string,
  opts: ListSiteMemosOptions = {},
): Promise<ListSiteMemosResult> {
  const limit = Math.min(Math.max(Number.isFinite(opts.limit) ? Math.floor(opts.limit!) : 50, 1), 200);
  const offset = Math.max(Number.isFinite(opts.offset) ? Math.floor(opts.offset!) : 0, 0);

  const where: string[] = ['site_id = ?'];
  const binds: unknown[] = [siteId];

  const entryTypeFilter = parseEntryTypeFilter(opts.entry_type);
  if (entryTypeFilter) {
    where.push('entry_type = ?');
    binds.push(entryTypeFilter);
  }
  if (opts.category && opts.category.trim()) {
    const cat = parseCategory(opts.category, 'note');
    where.push('category = ?');
    binds.push(cat);
  }
  if (opts.author_type && opts.author_type.trim()) {
    const at = parseAuthorType(opts.author_type, 'human');
    where.push('author_type = ?');
    binds.push(at);
  }
  if (opts.q && opts.q.trim()) {
    const pattern = `%${escapeLike(opts.q.trim().toLowerCase().slice(0, 120))}%`;
    where.push(
      `(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(body) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(version, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(tags, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(author_name, '')) LIKE ? ESCAPE '\\')`,
    );
    binds.push(pattern, pattern, pattern, pattern, pattern);
  }

  const whereSql = where.join(' AND ');

  try {
    const [listRes, filteredCountRow, summaryRow] = await Promise.all([
      db
        .prepare(
          `SELECT id, site_id, entry_type, title, body, category, author_type, author_name, version, url, tags, occurred_at, pinned, annotation_id, created_at, updated_at
           FROM site_memos
           WHERE ${whereSql}
           ORDER BY pinned DESC, occurred_at DESC, created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .bind(...binds, limit, offset)
        .all<SiteMemoRow>(),
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM site_memos WHERE ${whereSql}`)
        .bind(...binds)
        .first<{ cnt: number }>(),
      db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN entry_type = 'log' THEN 1 ELSE 0 END), 0) AS log_count,
             COALESCE(SUM(CASE WHEN entry_type = 'knowledge' THEN 1 ELSE 0 END), 0) AS knowledge_count,
             COALESCE(SUM(CASE WHEN author_type = 'ai' THEN 1 ELSE 0 END), 0) AS ai_count,
             COALESCE(SUM(CASE WHEN author_type = 'human' THEN 1 ELSE 0 END), 0) AS human_count,
             COALESCE(SUM(CASE WHEN pinned = 1 THEN 1 ELSE 0 END), 0) AS pinned_count
           FROM site_memos
           WHERE site_id = ?`,
        )
        .bind(siteId)
        .first<{
          total: number;
          log_count: number;
          knowledge_count: number;
          ai_count: number;
          human_count: number;
          pinned_count: number;
        }>(),
    ]);

    const filteredTotal = Number(filteredCountRow?.cnt ?? 0);
    const summary: SiteMemoSummary = {
      total: Number(summaryRow?.total ?? 0),
      log_count: Number(summaryRow?.log_count ?? 0),
      knowledge_count: Number(summaryRow?.knowledge_count ?? 0),
      ai_count: Number(summaryRow?.ai_count ?? 0),
      human_count: Number(summaryRow?.human_count ?? 0),
      pinned_count: Number(summaryRow?.pinned_count ?? 0),
      filtered_total: filteredTotal,
    };

    return {
      memos: listRes.results.map(rowToMemo),
      total: filteredTotal,
      limit,
      offset,
      summary,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no such table/i.test(msg)) {
      return {
        memos: [],
        total: 0,
        limit,
        offset,
        summary: {
          total: 0,
          log_count: 0,
          knowledge_count: 0,
          ai_count: 0,
          human_count: 0,
          pinned_count: 0,
          filtered_total: 0,
        },
      };
    }
    throw err;
  }
}

export async function createSiteMemo(
  db: D1Database,
  siteId: string,
  input: CreateSiteMemoInput,
  defaults: CreateSiteMemoDefaults = {},
  nowMs: number = Date.now(),
): Promise<SiteMemo> {
  const title = normalizeShortText(input.title, 200);
  if (!title) throw new ApiError(400, 'title is required');

  const hasExplicitEntryType = input.entry_type !== undefined && input.entry_type !== null && String(input.entry_type).trim() !== '';
  const hasExplicitCategory = input.category !== undefined && input.category !== null && String(input.category).trim() !== '';

  // Validate explicit category early if supplied so we can infer entry_type when omitted
  const preCategory = hasExplicitCategory ? parseCategory(input.category, 'note') : null;
  const inferredEntryType: MemoEntryType = hasExplicitEntryType
    ? parseEntryType(input.entry_type, defaults.entry_type ?? 'log')
    : (preCategory && KNOWLEDGE_CATEGORY_SET.has(preCategory) ? 'knowledge' : (defaults.entry_type ?? 'log'));

  const defaultCatForType: MemoCategory = inferredEntryType === 'knowledge'
    ? 'reference'
    : (defaults.category ?? 'note');
  const category: MemoCategory = preCategory ?? defaultCatForType;

  const body = normalizeBody(input.body);
  const authorType = parseAuthorType(input.author_type, defaults.author_type ?? 'human');
  const authorName = normalizeShortText(
    input.author_name !== undefined && input.author_name !== null && String(input.author_name).trim() !== ''
      ? input.author_name
      : (defaults.author_name ?? ''),
    80,
  );
  const version = normalizeShortText(input.version, 80);
  const url = normalizeUrl(input.url);
  const tags = normalizeTags(input.tags);
  const occurred = parseOccurredAt(input.occurred_at, nowMs);
  const pinned = parseBoolFlag(input.pinned, false) ? 1 : 0;

  // Knowledge entries default also_annotate=false so they never pollute release chart pins
  const defaultAnnotate = inferredEntryType === 'knowledge' ? false : (defaults.also_annotate ?? false);
  const alsoAnnotate = parseBoolFlag(input.also_annotate, defaultAnnotate);

  const id = genMemoId();
  const nowIso = new Date(nowMs).toISOString();

  await db
    .prepare(
      `INSERT INTO site_memos (
         id, site_id, entry_type, title, body, category, author_type, author_name,
         version, url, tags, occurred_at, pinned, annotation_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      siteId,
      inferredEntryType,
      title,
      body,
      category,
      authorType,
      authorName,
      version,
      url,
      JSON.stringify(tags),
      occurred.iso,
      pinned,
      null,
      nowIso,
      nowIso,
    )
    .run();

  let annotationId: string | null = null;
  if (alsoAnnotate) {
    try {
      const tz = await siteTimezone(db, siteId);
      const eventDate = occurred.explicitDateOnly ?? formatDateInTz(occurred.ms, tz);
      const ann = await createAnnotation(
        db,
        siteId,
        {
          event_date: eventDate,
          title: title.slice(0, 140),
          category: mapMemoCategoryToAnnotation(category),
          url: url || null,
        },
        nowMs,
      );
      if (ann && ann.id) {
        annotationId = String(ann.id);
        await db
          .prepare('UPDATE site_memos SET annotation_id = ? WHERE id = ? AND site_id = ?')
          .bind(annotationId, id, siteId)
          .run();
      }
    } catch {
      // Best-effort annotation sync must never block or fail memo persistence
    }
  }

  return {
    id,
    site_id: siteId,
    entry_type: inferredEntryType,
    title,
    body,
    category,
    author_type: authorType,
    author_name: authorName,
    version,
    url,
    tags,
    occurred_at: occurred.iso,
    pinned: Boolean(pinned),
    annotation_id: annotationId,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

export async function updateSiteMemo(
  db: D1Database,
  siteId: string,
  memoId: string,
  input: UpdateSiteMemoInput,
  nowMs: number = Date.now(),
): Promise<SiteMemo> {
  const existing = await db
    .prepare(
      `SELECT id, site_id, entry_type, title, body, category, author_type, author_name, version, url, tags, occurred_at, pinned, annotation_id, created_at, updated_at
       FROM site_memos WHERE id = ? AND site_id = ?`,
    )
    .bind(memoId, siteId)
    .first<SiteMemoRow>();

  if (!existing) throw new ApiError(404, 'memo not found');

  const cur = rowToMemo(existing);
  const entryType = input.entry_type !== undefined ? parseEntryType(input.entry_type, cur.entry_type) : cur.entry_type;
  const title = input.title !== undefined ? normalizeShortText(input.title, 200) : cur.title;
  if (!title) throw new ApiError(400, 'title is required');

  let body = input.body !== undefined ? normalizeBody(input.body) : cur.body;
  if (input.append_body !== undefined && input.append_body !== null) {
    const chunk = normalizeBody(input.append_body).trim();
    if (chunk) {
      const trimmedBase = body.replace(/\s+$/, '');
      body = (trimmedBase ? `${trimmedBase}\n\n${chunk}` : chunk).slice(0, MAX_BODY_CHARS);
    }
  }

  const category = input.category !== undefined ? parseCategory(input.category, cur.category) : cur.category;
  const authorType = input.author_type !== undefined ? parseAuthorType(input.author_type, cur.author_type) : cur.author_type;
  const authorName = input.author_name !== undefined ? normalizeShortText(input.author_name, 80) : cur.author_name;
  const version = input.version !== undefined ? normalizeShortText(input.version, 80) : cur.version;
  const url = input.url !== undefined ? normalizeUrl(input.url) : cur.url;
  const tags = input.tags !== undefined ? normalizeTags(input.tags) : cur.tags;
  const occurredAt = input.occurred_at !== undefined ? parseOccurredAt(input.occurred_at, nowMs).iso : cur.occurred_at;
  const pinned = input.pinned !== undefined ? (parseBoolFlag(input.pinned, cur.pinned) ? 1 : 0) : (cur.pinned ? 1 : 0);
  const updatedAt = new Date(nowMs).toISOString();

  await db
    .prepare(
      `UPDATE site_memos
       SET entry_type = ?, title = ?, body = ?, category = ?, author_type = ?, author_name = ?,
           version = ?, url = ?, tags = ?, occurred_at = ?, pinned = ?, updated_at = ?
       WHERE id = ? AND site_id = ?`,
    )
    .bind(
      entryType,
      title,
      body,
      category,
      authorType,
      authorName,
      version,
      url,
      JSON.stringify(tags),
      occurredAt,
      pinned,
      updatedAt,
      memoId,
      siteId,
    )
    .run();

  return {
    ...cur,
    entry_type: entryType,
    title,
    body,
    category,
    author_type: authorType,
    author_name: authorName,
    version,
    url,
    tags,
    occurred_at: occurredAt,
    pinned: Boolean(pinned),
    updated_at: updatedAt,
  };
}

export async function deleteSiteMemo(
  db: D1Database,
  siteId: string,
  memoId: string,
): Promise<{ ok: true; id: string; deleted: true }> {
  const existing = await db
    .prepare('SELECT id FROM site_memos WHERE id = ? AND site_id = ?')
    .bind(memoId, siteId)
    .first<{ id: string }>();

  if (!existing) throw new ApiError(404, 'memo not found');

  await db.prepare('DELETE FROM site_memos WHERE id = ? AND site_id = ?').bind(memoId, siteId).run();
  return { ok: true, id: memoId, deleted: true };
}
