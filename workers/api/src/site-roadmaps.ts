/**
 * Site Roadmaps: Single Source of Truth for per-site strategic direction,
 * sequential milestone pipelines, target metrics/dates, verification check-ins,
 * and audited plan revisions.
 *
 * Shared by:
 *   - Console REST API (`/api/roadmaps/overview`, `/api/sites/:siteId/roadmap...`)
 *   - Public API worker (`/v1/roadmaps/overview`, `/v1/sites/:siteId/roadmap...`)
 *   - Remote Streamable-HTTP MCP (`/mcp`: 7 roadmap tools)
 *
 * Strictly enforces `site_id` isolation, contiguous 1..N `step_order`,
 * automatic `plan_version` bumps, and full audit logging in `site_roadmap_revisions`.
 */

import { ApiError } from './queries';
import { callerSiteSqlFilter, type CallerIdentity } from './auth';
import {
  buildLifecycleWhereClause,
  normalizeSiteLifecycle,
  type SiteLifecycleFields,
} from './site-lifecycle';
import { dayStr, localYMD, parseDayStr, safeTimezone } from '../../../shared/tz';

export const ROADMAP_CATEGORIES = [
  'product',
  'seo',
  'content',
  'monetization',
  'growth',
  'ops',
  'tech',
] as const;
export type RoadmapCategory = (typeof ROADMAP_CATEGORIES)[number];

export const ROADMAP_STATUSES = [
  'planned',
  'in_progress',
  'achieved',
  'partial',
  'missed',
  'blocked',
  'skipped',
] as const;
export type RoadmapStatus = (typeof ROADMAP_STATUSES)[number];

export const ROADMAP_ACTOR_TYPES = ['human', 'ai'] as const;
export type RoadmapActorType = (typeof ROADMAP_ACTOR_TYPES)[number];

export const ROADMAP_REVISION_ACTIONS = [
  'profile_updated',
  'step_created',
  'step_updated',
  'step_status_changed',
  'steps_reordered',
  'step_deleted',
] as const;
export type RoadmapRevisionAction = (typeof ROADMAP_REVISION_ACTIONS)[number];

const CATEGORY_SET = new Set<string>(ROADMAP_CATEGORIES);
const STATUS_SET = new Set<string>(ROADMAP_STATUSES);
const ACTOR_SET = new Set<string>(ROADMAP_ACTOR_TYPES);
const TERMINAL_STATUSES = new Set<RoadmapStatus>(['achieved', 'skipped']);

const DEFAULT_OWNER_AGENT = '云端管家';
const DAY_MS = 86_400_000;
const MAX_DESCRIPTION_CHARS = 40_000;
const MAX_REVISIONS_RETURNED = 30;

interface SiteMetaRow {
  site_id: string;
  name: string;
  allowed_domains: string | null;
  timezone: string | null;
  created_at: number;
  status?: string | null;
  deleted_at?: number | null;
  lifecycle_status: string | null;
  status_changed_at: number | null;
  parked: number | null;
  parked_at: number | null;
}

export interface RoadmapProfileRow {
  site_id: string;
  north_star_goal: string;
  core_positioning: string;
  owner_agent: string;
  plan_version: number;
  created_at: number;
  updated_at: number;
}

export interface RoadmapProfile {
  site_id: string;
  north_star_goal: string;
  core_positioning: string;
  owner_agent: string;
  plan_version: number;
  configured: boolean;
  created_at: number | null;
  updated_at: number | null;
}

export interface RoadmapStepRow {
  id: string;
  site_id: string;
  step_order: number;
  phase: string;
  category: string;
  title: string;
  description: string;
  target_metric: string;
  target_date: string | null;
  status: string;
  actual_result: string;
  achieved_at: number | null;
  linked_memo_id: string | null;
  source: string;
  assigned_agent: string;
  created_by_type: string;
  created_by_name: string;
  created_at: number;
  updated_at: number;
}

export interface RoadmapStep {
  id: string;
  site_id: string;
  step_order: number;
  phase: string;
  category: RoadmapCategory;
  title: string;
  description: string;
  target_metric: string;
  target_date: string | null;
  status: RoadmapStatus;
  actual_result: string;
  achieved_at: number | null;
  linked_memo_id: string | null;
  linked_memo_title: string | null;
  source: string;
  assigned_agent: string;
  created_by_type: RoadmapActorType;
  created_by_name: string;
  created_at: number;
  updated_at: number;
  is_overdue: boolean;
  is_due_today: boolean;
  days_remaining: number | null;
  overdue_days: number;
}

export interface RoadmapCompactStep {
  id: string;
  step_order: number;
  phase: string;
  category: RoadmapCategory;
  title: string;
  target_metric: string;
  target_date: string | null;
  status: RoadmapStatus;
  actual_result: string;
  achieved_at: number | null;
  assigned_agent: string;
  is_overdue: boolean;
  is_due_today: boolean;
  days_remaining: number | null;
  overdue_days: number;
}

export interface RoadmapRevisionRow {
  id: string;
  site_id: string;
  step_id: string | null;
  action: string;
  actor_type: string;
  actor_name: string;
  reason: string;
  summary: string;
  created_at: number;
}

export interface RoadmapRevision {
  id: string;
  site_id: string;
  step_id: string | null;
  action: RoadmapRevisionAction;
  actor_type: RoadmapActorType;
  actor_name: string;
  reason: string;
  summary: string;
  created_at: number;
}

export interface RoadmapStats {
  total_steps: number;
  achieved_steps: number;
  in_progress_steps: number;
  planned_steps: number;
  partial_steps: number;
  missed_steps: number;
  blocked_steps: number;
  skipped_steps: number;
  overdue_steps: number;
  completion_pct: number;
}

export interface SiteRoadmapSiteInfo extends SiteLifecycleFields {
  site_id: string;
  name: string;
  domains: string[];
  timezone: string;
  created_at: number;
}

export interface SiteRoadmapDetail {
  site: SiteRoadmapSiteInfo;
  profile: RoadmapProfile;
  stats: RoadmapStats;
  steps: RoadmapStep[];
  current_step: RoadmapStep | null;
  next_due_step: RoadmapStep | null;
  revisions: RoadmapRevision[];
}

export interface RoadmapOverviewSiteItem extends SiteLifecycleFields {
  site_id: string;
  name: string;
  domains: string[];
  timezone: string;
  created_at: number;
  has_roadmap: boolean;
  profile: RoadmapProfile;
  stats: RoadmapStats;
  steps: RoadmapCompactStep[];
  current_step: RoadmapCompactStep | null;
  next_due_step: RoadmapCompactStep | null;
}

export interface RoadmapOverviewSummary {
  total_sites: number;
  active_sites: number;
  sandbox_sites: number;
  parked_sites: number;
  sites_with_roadmap: number;
  active_sites_with_roadmap: number;
  active_sites_without_roadmap: number;
  total_steps: number;
  in_progress_steps: number;
  achieved_steps: number;
  overdue_steps: number;
  overdue_sites: number;
}

export interface RoadmapOverviewResult {
  sites: RoadmapOverviewSiteItem[];
  summary: RoadmapOverviewSummary;
  generated_at: number;
}

export interface RoadmapActorDefaults {
  actor_type?: RoadmapActorType;
  actor_name?: string;
}

function genId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return `${prefix}_${hex}`;
}

function parseDomainsSafe(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function normalizeShortText(raw: unknown, maxLen: number): string {
  if (raw === undefined || raw === null) return '';
  return String(raw).trim().slice(0, maxLen);
}

function normalizeMultilineText(raw: unknown, maxLen: number): string {
  if (raw === undefined || raw === null) return '';
  return String(raw).replace(/\r\n?/g, '\n').slice(0, maxLen);
}

function parseCategory(raw: unknown, fallback: RoadmapCategory): RoadmapCategory {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!CATEGORY_SET.has(s)) {
    throw new ApiError(400, `invalid category: expected one of ${ROADMAP_CATEGORIES.join(', ')}`);
  }
  return s as RoadmapCategory;
}

function parseStatus(raw: unknown, fallback: RoadmapStatus): RoadmapStatus {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!STATUS_SET.has(s)) {
    throw new ApiError(400, `invalid status: expected one of ${ROADMAP_STATUSES.join(', ')}`);
  }
  return s as RoadmapStatus;
}

function parseActorType(raw: unknown, fallback: RoadmapActorType): RoadmapActorType {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!ACTOR_SET.has(s)) {
    throw new ApiError(400, "invalid actor_type: expected 'human' or 'ai'");
  }
  return s as RoadmapActorType;
}

function parseTargetDate(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const parsed = parseDayStr(s);
  if (!parsed) {
    throw new ApiError(400, 'invalid target_date: expected valid calendar date YYYY-MM-DD');
  }
  return dayStr(parsed.y, parsed.m0, parsed.d);
}

function parseAchievedAt(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw);
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{10,13}$/.test(s)) {
    const num = Number(s);
    return s.length === 10 ? num * 1000 : num;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = parseDayStr(s);
    if (!d) throw new ApiError(400, 'invalid achieved_at date');
    return Date.UTC(d.y, d.m0, d.d, 12, 0, 0);
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) {
    throw new ApiError(400, 'invalid achieved_at: expected epoch ms or ISO date string');
  }
  return Math.round(ms);
}

function parsePositiveInt(raw: unknown, fieldName: string): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new ApiError(400, `${fieldName} must be an integer >= 1`);
  }
  return n;
}

function parseBoolParam(raw: unknown): boolean {
  if (raw === true || raw === 1) return true;
  if (typeof raw === 'string') {
    const s = raw.trim().toLowerCase();
    return s === 'true' || s === '1' || s === 'yes' || s === 'on';
  }
  return false;
}

function todayYmdInTz(now: number, tz?: string | null): string {
  const { y, m0, d } = localYMD(now, safeTimezone(tz));
  return dayStr(y, m0, d);
}

function dayDiffYmd(targetYmd: string, todayYmd: string): number | null {
  const a = parseDayStr(targetYmd);
  const b = parseDayStr(todayYmd);
  if (!a || !b) return null;
  const aMs = Date.UTC(a.y, a.m0, a.d);
  const bMs = Date.UTC(b.y, b.m0, b.d);
  return Math.round((aMs - bMs) / DAY_MS);
}

function computeDueFlags(
  targetDate: string | null,
  status: RoadmapStatus,
  todayYmd: string,
): {
  is_overdue: boolean;
  is_due_today: boolean;
  days_remaining: number | null;
  overdue_days: number;
} {
  if (!targetDate) {
    return { is_overdue: false, is_due_today: false, days_remaining: null, overdue_days: 0 };
  }
  const diff = dayDiffYmd(targetDate, todayYmd);
  if (diff === null) {
    return { is_overdue: false, is_due_today: false, days_remaining: null, overdue_days: 0 };
  }
  if (TERMINAL_STATUSES.has(status)) {
    return { is_overdue: false, is_due_today: false, days_remaining: diff, overdue_days: 0 };
  }
  return {
    is_overdue: diff < 0,
    is_due_today: diff === 0,
    days_remaining: diff,
    overdue_days: diff < 0 ? Math.abs(diff) : 0,
  };
}

function mapProfile(siteId: string, row: RoadmapProfileRow | null | undefined): RoadmapProfile {
  if (!row) {
    return {
      site_id: siteId,
      north_star_goal: '',
      core_positioning: '',
      owner_agent: DEFAULT_OWNER_AGENT,
      plan_version: 1,
      configured: false,
      created_at: null,
      updated_at: null,
    };
  }
  return {
    site_id: row.site_id,
    north_star_goal: row.north_star_goal || '',
    core_positioning: row.core_positioning || '',
    owner_agent: row.owner_agent || DEFAULT_OWNER_AGENT,
    plan_version: Number(row.plan_version) || 1,
    configured: Boolean(
      (row.north_star_goal && row.north_star_goal.trim())
      || (row.core_positioning && row.core_positioning.trim())
      || (row.owner_agent && row.owner_agent.trim() && row.owner_agent !== DEFAULT_OWNER_AGENT)
      || Number(row.plan_version) > 1,
    ),
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}

function mapStep(
  row: RoadmapStepRow,
  todayYmd: string,
  memoTitles: Map<string, string>,
): RoadmapStep {
  const category = (CATEGORY_SET.has(row.category) ? row.category : 'product') as RoadmapCategory;
  const status = (STATUS_SET.has(row.status) ? row.status : 'planned') as RoadmapStatus;
  const createdByType = (ACTOR_SET.has(row.created_by_type) ? row.created_by_type : 'human') as RoadmapActorType;
  const due = computeDueFlags(row.target_date ?? null, status, todayYmd);
  const linkedMemoId = row.linked_memo_id || null;

  return {
    id: row.id,
    site_id: row.site_id,
    step_order: Number(row.step_order) || 1,
    phase: row.phase || '',
    category,
    title: row.title,
    description: row.description || '',
    target_metric: row.target_metric || '',
    target_date: row.target_date ?? null,
    status,
    actual_result: row.actual_result || '',
    achieved_at: row.achieved_at != null ? Number(row.achieved_at) : null,
    linked_memo_id: linkedMemoId,
    linked_memo_title: linkedMemoId ? (memoTitles.get(linkedMemoId) ?? null) : null,
    source: row.source || '',
    assigned_agent: row.assigned_agent || '',
    created_by_type: createdByType,
    created_by_name: row.created_by_name || '',
    created_at: Number(row.created_at) || 0,
    updated_at: Number(row.updated_at) || 0,
    ...due,
  };
}

function toCompactStep(step: RoadmapStep): RoadmapCompactStep {
  return {
    id: step.id,
    step_order: step.step_order,
    phase: step.phase,
    category: step.category,
    title: step.title,
    target_metric: step.target_metric,
    target_date: step.target_date,
    status: step.status,
    actual_result: step.actual_result,
    achieved_at: step.achieved_at,
    assigned_agent: step.assigned_agent,
    is_overdue: step.is_overdue,
    is_due_today: step.is_due_today,
    days_remaining: step.days_remaining,
    overdue_days: step.overdue_days,
  };
}

function mapRevision(row: RoadmapRevisionRow): RoadmapRevision {
  const action = (
    ROADMAP_REVISION_ACTIONS.includes(row.action as RoadmapRevisionAction)
      ? row.action
      : 'step_updated'
  ) as RoadmapRevisionAction;
  const actorType = (ACTOR_SET.has(row.actor_type) ? row.actor_type : 'human') as RoadmapActorType;
  return {
    id: row.id,
    site_id: row.site_id,
    step_id: row.step_id ?? null,
    action,
    actor_type: actorType,
    actor_name: row.actor_name || '',
    reason: row.reason || '',
    summary: row.summary || '',
    created_at: Number(row.created_at) || 0,
  };
}

function computeStats(steps: ReadonlyArray<{ status: RoadmapStatus; is_overdue: boolean }>): RoadmapStats {
  let achieved = 0;
  let inProgress = 0;
  let planned = 0;
  let partial = 0;
  let missed = 0;
  let blocked = 0;
  let skipped = 0;
  let overdue = 0;

  for (const s of steps) {
    if (s.status === 'achieved') achieved++;
    else if (s.status === 'in_progress') inProgress++;
    else if (s.status === 'planned') planned++;
    else if (s.status === 'partial') partial++;
    else if (s.status === 'missed') missed++;
    else if (s.status === 'blocked') blocked++;
    else if (s.status === 'skipped') skipped++;
    if (s.is_overdue) overdue++;
  }

  const total = steps.length;
  const effective = total - skipped;
  const completionPct = effective > 0 ? Math.round((achieved / effective) * 100) : 0;

  return {
    total_steps: total,
    achieved_steps: achieved,
    in_progress_steps: inProgress,
    planned_steps: planned,
    partial_steps: partial,
    missed_steps: missed,
    blocked_steps: blocked,
    skipped_steps: skipped,
    overdue_steps: overdue,
    completion_pct: completionPct,
  };
}

function pickCurrentStep<T extends { status: RoadmapStatus }>(steps: readonly T[]): T | null {
  return (
    steps.find((s) => s.status === 'in_progress')
    ?? steps.find((s) => s.status === 'blocked')
    ?? steps.find((s) => s.status === 'partial')
    ?? steps.find((s) => s.status === 'planned')
    ?? null
  );
}

function pickNextDueStep<T extends { status: RoadmapStatus; target_date: string | null }>(steps: readonly T[]): T | null {
  let best: T | null = null;
  for (const s of steps) {
    if (TERMINAL_STATUSES.has(s.status) || !s.target_date) continue;
    if (!best || s.target_date < best.target_date!) {
      best = s;
    }
  }
  return best;
}

async function requireActiveSite(db: D1Database, siteId: string): Promise<SiteMetaRow> {
  const row = await db
    .prepare(
      `SELECT site_id, name, allowed_domains, timezone, created_at, status, deleted_at,
              lifecycle_status, status_changed_at, parked, parked_at
         FROM sites
        WHERE site_id = ?`,
    )
    .bind(siteId)
    .first<SiteMetaRow>();
  if (!row || row.deleted_at != null || row.status === 'deleted') {
    throw new ApiError(404, 'site not found');
  }
  return row;
}

async function validateLinkedMemo(
  db: D1Database,
  siteId: string,
  rawMemoId: unknown,
): Promise<{ id: string | null; title: string | null }> {
  if (rawMemoId === undefined || rawMemoId === null) return { id: null, title: null };
  const s = String(rawMemoId).trim();
  if (!s) return { id: null, title: null };
  if (s.length > 64) throw new ApiError(400, 'invalid linked_memo_id');
  const row = await db
    .prepare('SELECT id, title FROM site_memos WHERE id = ? AND site_id = ?')
    .bind(s, siteId)
    .first<{ id: string; title: string }>();
  if (!row) {
    throw new ApiError(400, `linked_memo_id '${s}' not found for this site`);
  }
  return { id: row.id, title: row.title };
}

async function fetchMemoTitleMap(
  db: D1Database,
  siteId: string,
  memoIds: string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(memoIds.filter(Boolean))];
  const map = new Map<string, string>();
  if (!unique.length) return map;
  try {
    const placeholders = unique.map(() => '?').join(',');
    const res = await db
      .prepare(`SELECT id, title FROM site_memos WHERE site_id = ? AND id IN (${placeholders})`)
      .bind(siteId, ...unique)
      .all<{ id: string; title: string }>();
    for (const r of res.results) {
      map.set(r.id, r.title);
    }
  } catch {
    /* best-effort enrichment */
  }
  return map;
}

async function bumpProfileVersion(
  db: D1Database,
  siteId: string,
  now: number,
  patch?: {
    north_star_goal?: string;
    core_positioning?: string;
    owner_agent?: string;
  },
): Promise<RoadmapProfile> {
  const existing = await db
    .prepare('SELECT * FROM site_roadmap_profiles WHERE site_id = ?')
    .bind(siteId)
    .first<RoadmapProfileRow>();

  if (!existing) {
    const northStar = patch?.north_star_goal ?? '';
    const positioning = patch?.core_positioning ?? '';
    const ownerAgent = (patch?.owner_agent ?? '').trim() || DEFAULT_OWNER_AGENT;
    // Virtual unconfigured GET starts at plan_version 1; first mutation bumps to 2.
    const nextVersion = 2;
    await db
      .prepare(
        `INSERT INTO site_roadmap_profiles (
           site_id, north_star_goal, core_positioning, owner_agent, plan_version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(siteId, northStar, positioning, ownerAgent, nextVersion, now, now)
      .run();
    return mapProfile(siteId, {
      site_id: siteId,
      north_star_goal: northStar,
      core_positioning: positioning,
      owner_agent: ownerAgent,
      plan_version: nextVersion,
      created_at: now,
      updated_at: now,
    });
  }

  const northStar = patch?.north_star_goal !== undefined ? patch.north_star_goal : existing.north_star_goal;
  const positioning = patch?.core_positioning !== undefined ? patch.core_positioning : existing.core_positioning;
  const ownerAgent = patch?.owner_agent !== undefined
    ? (patch.owner_agent.trim() || DEFAULT_OWNER_AGENT)
    : (existing.owner_agent || DEFAULT_OWNER_AGENT);
  const nextVersion = (Number(existing.plan_version) || 1) + 1;

  await db
    .prepare(
      `UPDATE site_roadmap_profiles
          SET north_star_goal = ?, core_positioning = ?, owner_agent = ?, plan_version = ?, updated_at = ?
        WHERE site_id = ?`,
    )
    .bind(northStar, positioning, ownerAgent, nextVersion, now, siteId)
    .run();

  return mapProfile(siteId, {
    site_id: siteId,
    north_star_goal: northStar,
    core_positioning: positioning,
    owner_agent: ownerAgent,
    plan_version: nextVersion,
    created_at: existing.created_at,
    updated_at: now,
  });
}

async function insertRevision(
  db: D1Database,
  opts: {
    siteId: string;
    stepId?: string | null;
    action: RoadmapRevisionAction;
    actorType: RoadmapActorType;
    actorName: string;
    reason: string;
    summary: string;
    now: number;
  },
): Promise<RoadmapRevision> {
  const id = genId('rmrev');
  const stepId = opts.stepId ?? null;
  const reason = opts.reason.slice(0, 600);
  const summary = opts.summary.slice(0, 600);
  const actorName = opts.actorName.slice(0, 80);

  await db
    .prepare(
      `INSERT INTO site_roadmap_revisions (
         id, site_id, step_id, action, actor_type, actor_name, reason, summary, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, opts.siteId, stepId, opts.action, opts.actorType, actorName, reason, summary, opts.now)
    .run();

  return {
    id,
    site_id: opts.siteId,
    step_id: stepId,
    action: opts.action,
    actor_type: opts.actorType,
    actor_name: actorName,
    reason,
    summary,
    created_at: opts.now,
  };
}

function resolveActor(
  input: Record<string, unknown>,
  defaults: RoadmapActorDefaults = {},
): { actor_type: RoadmapActorType; actor_name: string } {
  const actor_type = parseActorType(input.actor_type ?? input.created_by_type, defaults.actor_type ?? 'human');
  const rawName = input.actor_name ?? input.created_by_name;
  let actor_name = normalizeShortText(rawName, 80);
  if (!actor_name) {
    actor_name = defaults.actor_name || (actor_type === 'ai' ? 'AI Agent' : 'Owner');
  }
  return { actor_type, actor_name };
}

async function fetchOrderedSteps(db: D1Database, siteId: string): Promise<RoadmapStepRow[]> {
  const res = await db
    .prepare(
      `SELECT * FROM site_roadmap_steps
        WHERE site_id = ?
        ORDER BY step_order ASC, created_at ASC, id ASC`,
    )
    .bind(siteId)
    .all<RoadmapStepRow>();
  return res.results;
}

async function persistOrderIds(
  db: D1Database,
  siteId: string,
  orderedIds: string[],
  now: number,
): Promise<void> {
  if (!orderedIds.length) return;
  const stmts = orderedIds.map((id, idx) =>
    db
      .prepare('UPDATE site_roadmap_steps SET step_order = ?, updated_at = ? WHERE id = ? AND site_id = ?')
      .bind(idx + 1, now, id, siteId),
  );
  await db.batch(stmts);
}

// ============================================================================
// Public Domain Operations
// ============================================================================

export async function getRoadmapsOverview(
  db: D1Database,
  caller: CallerIdentity,
  opts: {
    lifecycle_status?: unknown;
    only_overdue?: unknown;
  } = {},
  now: number = Date.now(),
): Promise<RoadmapOverviewResult> {
  const lc = buildLifecycleWhereClause({ lifecycleStatus: opts.lifecycle_status });
  const f = callerSiteSqlFilter(caller);
  const where = [
    "status = 'active'",
    'deleted_at IS NULL',
    "name != '__pvuv_selftest'",
    ...f.clauses,
    ...lc.clauses,
  ];

  const siteRows = (
    await db
      .prepare(
        `SELECT site_id, name, allowed_domains, timezone, created_at,
                lifecycle_status, status_changed_at, parked, parked_at
           FROM sites
          WHERE ${where.join(' AND ')}
          ORDER BY created_at DESC`,
      )
      .bind(...f.binds, ...lc.binds)
      .all<SiteMetaRow>()
  ).results;

  const siteIds = siteRows.map((s) => s.site_id);
  const profileMap = new Map<string, RoadmapProfileRow>();
  const stepsBySite = new Map<string, RoadmapStepRow[]>();

  // Batch load profiles & steps in chunks to stay well under SQLite bind variable limits
  const CHUNK = 80;
  for (let i = 0; i < siteIds.length; i += CHUNK) {
    const chunk = siteIds.slice(i, i + CHUNK);
    const ph = chunk.map(() => '?').join(',');
    const [profRes, stepRes] = await Promise.all([
      db
        .prepare(`SELECT * FROM site_roadmap_profiles WHERE site_id IN (${ph})`)
        .bind(...chunk)
        .all<RoadmapProfileRow>(),
      db
        .prepare(
          `SELECT * FROM site_roadmap_steps
            WHERE site_id IN (${ph})
            ORDER BY site_id ASC, step_order ASC, created_at ASC, id ASC`,
        )
        .bind(...chunk)
        .all<RoadmapStepRow>(),
    ]);
    for (const p of profRes.results) profileMap.set(p.site_id, p);
    for (const st of stepRes.results) {
      let arr = stepsBySite.get(st.site_id);
      if (!arr) {
        arr = [];
        stepsBySite.set(st.site_id, arr);
      }
      arr.push(st);
    }
  }

  const emptyMemoMap = new Map<string, string>();
  const allItems: RoadmapOverviewSiteItem[] = siteRows.map((s) => {
    const tz = safeTimezone(s.timezone);
    const todayYmd = todayYmdInTz(now, tz);
    const profile = mapProfile(s.site_id, profileMap.get(s.site_id));
    const fullSteps = (stepsBySite.get(s.site_id) ?? []).map((row) =>
      mapStep(row, todayYmd, emptyMemoMap),
    );
    const compactSteps = fullSteps.map(toCompactStep);
    const stats = computeStats(compactSteps);
    const currentStep = pickCurrentStep(compactSteps);
    const nextDueStep = pickNextDueStep(compactSteps);
    const lcFields = normalizeSiteLifecycle(s);

    return {
      site_id: s.site_id,
      name: s.name,
      domains: parseDomainsSafe(s.allowed_domains),
      timezone: tz,
      created_at: Number(s.created_at) || 0,
      ...lcFields,
      has_roadmap: profile.configured || compactSteps.length > 0,
      profile,
      stats,
      steps: compactSteps,
      current_step: currentStep,
      next_due_step: nextDueStep,
    };
  });

  const onlyOverdue = parseBoolParam(opts.only_overdue);
  const filtered = onlyOverdue
    ? allItems.filter((item) => item.stats.overdue_steps > 0)
    : allItems;

  const lcRank: Record<string, number> = { active: 0, sandbox: 1, parked: 2 };
  filtered.sort((a, b) => {
    const lr = (lcRank[a.lifecycle_status] ?? 9) - (lcRank[b.lifecycle_status] ?? 9);
    if (lr !== 0) return lr;
    if (b.stats.overdue_steps !== a.stats.overdue_steps) {
      return b.stats.overdue_steps - a.stats.overdue_steps;
    }
    if (b.stats.in_progress_steps !== a.stats.in_progress_steps) {
      return b.stats.in_progress_steps - a.stats.in_progress_steps;
    }
    if (Number(b.has_roadmap) !== Number(a.has_roadmap)) {
      return Number(b.has_roadmap) - Number(a.has_roadmap);
    }
    return b.created_at - a.created_at;
  });

  const summary: RoadmapOverviewSummary = {
    total_sites: filtered.length,
    active_sites: 0,
    sandbox_sites: 0,
    parked_sites: 0,
    sites_with_roadmap: 0,
    active_sites_with_roadmap: 0,
    active_sites_without_roadmap: 0,
    total_steps: 0,
    in_progress_steps: 0,
    achieved_steps: 0,
    overdue_steps: 0,
    overdue_sites: 0,
  };

  for (const item of filtered) {
    if (item.lifecycle_status === 'active') {
      summary.active_sites++;
      if (item.has_roadmap) summary.active_sites_with_roadmap++;
      else summary.active_sites_without_roadmap++;
    } else if (item.lifecycle_status === 'sandbox') {
      summary.sandbox_sites++;
    } else {
      summary.parked_sites++;
    }
    if (item.has_roadmap) summary.sites_with_roadmap++;
    summary.total_steps += item.stats.total_steps;
    summary.in_progress_steps += item.stats.in_progress_steps;
    summary.achieved_steps += item.stats.achieved_steps;
    summary.overdue_steps += item.stats.overdue_steps;
    if (item.stats.overdue_steps > 0) summary.overdue_sites++;
  }

  return {
    sites: filtered,
    summary,
    generated_at: now,
  };
}

export async function getSiteRoadmap(
  db: D1Database,
  siteId: string,
  opts: { include_revisions?: boolean } = {},
  now: number = Date.now(),
): Promise<SiteRoadmapDetail> {
  const siteRow = await requireActiveSite(db, siteId);
  const tz = safeTimezone(siteRow.timezone);
  const todayYmd = todayYmdInTz(now, tz);
  const includeRevisions = opts.include_revisions !== false;

  const [profRow, stepRows, revRows] = await Promise.all([
    db
      .prepare('SELECT * FROM site_roadmap_profiles WHERE site_id = ?')
      .bind(siteId)
      .first<RoadmapProfileRow>(),
    fetchOrderedSteps(db, siteId),
    includeRevisions
      ? db
          .prepare(
            `SELECT * FROM site_roadmap_revisions
              WHERE site_id = ?
              ORDER BY created_at DESC, id DESC
              LIMIT ?`,
          )
          .bind(siteId, MAX_REVISIONS_RETURNED)
          .all<RoadmapRevisionRow>()
          .then((r) => r.results)
      : Promise.resolve([] as RoadmapRevisionRow[]),
  ]);

  const memoIds = stepRows.map((r) => r.linked_memo_id || '').filter(Boolean);
  const memoTitles = await fetchMemoTitleMap(db, siteId, memoIds);

  const profile = mapProfile(siteId, profRow);
  const steps = stepRows.map((row) => mapStep(row, todayYmd, memoTitles));
  const stats = computeStats(steps);

  return {
    site: {
      site_id: siteRow.site_id,
      name: siteRow.name,
      domains: parseDomainsSafe(siteRow.allowed_domains),
      timezone: tz,
      created_at: Number(siteRow.created_at) || 0,
      ...normalizeSiteLifecycle(siteRow),
    },
    profile,
    stats,
    steps,
    current_step: pickCurrentStep(steps),
    next_due_step: pickNextDueStep(steps),
    revisions: revRows.map(mapRevision),
  };
}

export async function upsertSiteRoadmapProfile(
  db: D1Database,
  siteId: string,
  input: Record<string, unknown>,
  defaults: RoadmapActorDefaults = {},
  now: number = Date.now(),
): Promise<{ profile: RoadmapProfile; revision: RoadmapRevision }> {
  await requireActiveSite(db, siteId);

  const patch: {
    north_star_goal?: string;
    core_positioning?: string;
    owner_agent?: string;
  } = {};
  const changedFields: string[] = [];

  if (input.north_star_goal !== undefined) {
    patch.north_star_goal = normalizeMultilineText(input.north_star_goal, 600).trim();
    changedFields.push('north_star_goal');
  }
  if (input.core_positioning !== undefined) {
    patch.core_positioning = normalizeMultilineText(input.core_positioning, 1200).trim();
    changedFields.push('core_positioning');
  }
  if (input.owner_agent !== undefined) {
    patch.owner_agent = normalizeShortText(input.owner_agent, 80) || DEFAULT_OWNER_AGENT;
    changedFields.push('owner_agent');
  }

  const profile = await bumpProfileVersion(db, siteId, now, patch);
  const actor = resolveActor(input, defaults);
  const reason = normalizeShortText(input.reason, 600);
  const summary = changedFields.length
    ? `Updated roadmap strategy (${changedFields.join(', ')}) → Plan v${profile.plan_version}`
    : `Confirmed roadmap strategy → Plan v${profile.plan_version}`;

  const revision = await insertRevision(db, {
    siteId,
    stepId: null,
    action: 'profile_updated',
    actorType: actor.actor_type,
    actorName: actor.actor_name,
    reason,
    summary,
    now,
  });

  return { profile, revision };
}

export async function createRoadmapStep(
  db: D1Database,
  siteId: string,
  input: Record<string, unknown>,
  defaults: RoadmapActorDefaults = {},
  now: number = Date.now(),
): Promise<{
  step: RoadmapStep;
  profile: RoadmapProfile;
  revision: RoadmapRevision;
  total_steps: number;
}> {
  const siteRow = await requireActiveSite(db, siteId);
  const tz = safeTimezone(siteRow.timezone);
  const todayYmd = todayYmdInTz(now, tz);

  const title = normalizeShortText(input.title, 200);
  if (!title) throw new ApiError(400, 'title is required');

  const description = normalizeMultilineText(input.description, MAX_DESCRIPTION_CHARS);
  const phase = normalizeShortText(input.phase, 60);
  const category = parseCategory(input.category, 'product');
  const targetMetric = normalizeShortText(input.target_metric, 300);
  const targetDate = parseTargetDate(input.target_date);
  const status = parseStatus(input.status, 'planned');
  const actualResult = normalizeMultilineText(input.actual_result, 4000).trim();
  const explicitAchievedAt = input.achieved_at !== undefined ? parseAchievedAt(input.achieved_at) : undefined;
  const achievedAt = explicitAchievedAt !== undefined
    ? explicitAchievedAt
    : (status === 'achieved' || status === 'partial' ? now : null);
  const linkedMemo = await validateLinkedMemo(db, siteId, input.linked_memo_id);
  const source = normalizeShortText(input.source, 160);
  const assignedAgent = normalizeShortText(input.assigned_agent, 80);
  const actor = resolveActor(input, defaults);
  const reason = normalizeShortText(input.reason, 600);
  const requestedOrder = parsePositiveInt(input.step_order, 'step_order');

  const existing = await fetchOrderedSteps(db, siteId);
  const insertIdx = requestedOrder !== null
    ? Math.min(Math.max(requestedOrder - 1, 0), existing.length)
    : existing.length;
  const stepOrder = insertIdx + 1;
  const id = genId('rm');

  await db
    .prepare(
      `INSERT INTO site_roadmap_steps (
         id, site_id, step_order, phase, category, title, description,
         target_metric, target_date, status, actual_result, achieved_at,
         linked_memo_id, source, assigned_agent, created_by_type, created_by_name,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id, siteId, stepOrder, phase, category, title, description,
      targetMetric, targetDate, status, actualResult, achievedAt,
      linkedMemo.id, source, assignedAgent, actor.actor_type, actor.actor_name,
      now, now,
    )
    .run();

  const orderedIds = existing.map((r) => r.id);
  orderedIds.splice(insertIdx, 0, id);
  await persistOrderIds(db, siteId, orderedIds, now);

  const profile = await bumpProfileVersion(db, siteId, now);
  const metaParts: string[] = [];
  if (targetDate) metaParts.push(`due ${targetDate}`);
  if (targetMetric) metaParts.push(`target: ${targetMetric.slice(0, 80)}`);
  const summary = `Added Step #${stepOrder} "${title}"${metaParts.length ? ` (${metaParts.join(' · ')})` : ''}`;

  const revision = await insertRevision(db, {
    siteId,
    stepId: id,
    action: 'step_created',
    actorType: actor.actor_type,
    actorName: actor.actor_name,
    reason,
    summary,
    now,
  });

  const memoMap = new Map<string, string>();
  if (linkedMemo.id && linkedMemo.title) memoMap.set(linkedMemo.id, linkedMemo.title);

  const step = mapStep(
    {
      id,
      site_id: siteId,
      step_order: stepOrder,
      phase,
      category,
      title,
      description,
      target_metric: targetMetric,
      target_date: targetDate,
      status,
      actual_result: actualResult,
      achieved_at: achievedAt,
      linked_memo_id: linkedMemo.id,
      source,
      assigned_agent: assignedAgent,
      created_by_type: actor.actor_type,
      created_by_name: actor.actor_name,
      created_at: now,
      updated_at: now,
    },
    todayYmd,
    memoMap,
  );

  return {
    step,
    profile,
    revision,
    total_steps: orderedIds.length,
  };
}

export async function updateRoadmapStep(
  db: D1Database,
  siteId: string,
  stepId: string,
  input: Record<string, unknown>,
  defaults: RoadmapActorDefaults = {},
  now: number = Date.now(),
): Promise<{
  step: RoadmapStep;
  profile: RoadmapProfile;
  revision: RoadmapRevision;
}> {
  const siteRow = await requireActiveSite(db, siteId);
  const tz = safeTimezone(siteRow.timezone);
  const todayYmd = todayYmdInTz(now, tz);

  const existing = await db
    .prepare('SELECT * FROM site_roadmap_steps WHERE id = ? AND site_id = ?')
    .bind(stepId, siteId)
    .first<RoadmapStepRow>();
  if (!existing) throw new ApiError(404, 'roadmap step not found');

  const prevStatus = parseStatus(existing.status, 'planned');
  const nextTitle = input.title !== undefined ? normalizeShortText(input.title, 200) : existing.title;
  if (!nextTitle) throw new ApiError(400, 'title cannot be empty');

  const nextDescription = input.description !== undefined
    ? normalizeMultilineText(input.description, MAX_DESCRIPTION_CHARS)
    : existing.description;
  const nextPhase = input.phase !== undefined ? normalizeShortText(input.phase, 60) : existing.phase;
  const nextCategory = input.category !== undefined
    ? parseCategory(input.category, 'product')
    : parseCategory(existing.category, 'product');
  const nextTargetMetric = input.target_metric !== undefined
    ? normalizeShortText(input.target_metric, 300)
    : existing.target_metric;
  const nextTargetDate = input.target_date !== undefined
    ? parseTargetDate(input.target_date)
    : existing.target_date;
  const nextStatus = input.status !== undefined
    ? parseStatus(input.status, prevStatus)
    : prevStatus;
  const nextActualResult = input.actual_result !== undefined
    ? normalizeMultilineText(input.actual_result, 4000).trim()
    : existing.actual_result;
  const nextSource = input.source !== undefined ? normalizeShortText(input.source, 160) : existing.source;
  const nextAssignedAgent = input.assigned_agent !== undefined
    ? normalizeShortText(input.assigned_agent, 80)
    : existing.assigned_agent;

  const statusChanged = nextStatus !== prevStatus;
  let nextAchievedAt: number | null;
  if (input.achieved_at !== undefined) {
    nextAchievedAt = parseAchievedAt(input.achieved_at);
  } else if (statusChanged && (nextStatus === 'achieved' || nextStatus === 'partial')) {
    nextAchievedAt = now;
  } else if (statusChanged && (nextStatus === 'planned' || nextStatus === 'in_progress')) {
    nextAchievedAt = null;
  } else {
    nextAchievedAt = existing.achieved_at ?? null;
  }

  let nextLinkedMemoId = existing.linked_memo_id ?? null;
  let linkedMemoTitle: string | null = null;
  if (input.linked_memo_id !== undefined) {
    const validated = await validateLinkedMemo(db, siteId, input.linked_memo_id);
    nextLinkedMemoId = validated.id;
    linkedMemoTitle = validated.title;
  } else if (nextLinkedMemoId) {
    const m = await fetchMemoTitleMap(db, siteId, [nextLinkedMemoId]);
    linkedMemoTitle = m.get(nextLinkedMemoId) ?? null;
  }

  await db
    .prepare(
      `UPDATE site_roadmap_steps
          SET phase = ?, category = ?, title = ?, description = ?,
              target_metric = ?, target_date = ?, status = ?, actual_result = ?,
              achieved_at = ?, linked_memo_id = ?, source = ?, assigned_agent = ?,
              updated_at = ?
        WHERE id = ? AND site_id = ?`,
    )
    .bind(
      nextPhase, nextCategory, nextTitle, nextDescription,
      nextTargetMetric, nextTargetDate, nextStatus, nextActualResult,
      nextAchievedAt, nextLinkedMemoId, nextSource, nextAssignedAgent,
      now, stepId, siteId,
    )
    .run();

  let finalOrder = Number(existing.step_order) || 1;
  const requestedOrder = parsePositiveInt(input.step_order, 'step_order');
  if (requestedOrder !== null && requestedOrder !== finalOrder) {
    const allSteps = await fetchOrderedSteps(db, siteId);
    const ids = allSteps.map((s) => s.id).filter((id) => id !== stepId);
    const clampedIdx = Math.min(Math.max(requestedOrder - 1, 0), ids.length);
    ids.splice(clampedIdx, 0, stepId);
    await persistOrderIds(db, siteId, ids, now);
    finalOrder = clampedIdx + 1;
  }

  const profile = await bumpProfileVersion(db, siteId, now);
  const actor = resolveActor(input, defaults);
  const reason = normalizeShortText(input.reason, 600);

  const changes: string[] = [];
  if (statusChanged) changes.push(`status ${prevStatus} → ${nextStatus}`);
  if (nextTitle !== existing.title) changes.push('title updated');
  if (nextTargetMetric !== existing.target_metric) changes.push(`target_metric="${nextTargetMetric.slice(0, 60)}"`);
  if ((nextTargetDate ?? null) !== (existing.target_date ?? null)) changes.push(`target_date=${nextTargetDate || 'cleared'}`);
  if (nextActualResult !== existing.actual_result) changes.push('actual_result recorded');
  if (nextLinkedMemoId !== (existing.linked_memo_id ?? null)) changes.push(nextLinkedMemoId ? `linked memo ${nextLinkedMemoId}` : 'unlinked memo');
  if (finalOrder !== Number(existing.step_order)) changes.push(`moved to #${finalOrder}`);
  if (!changes.length) changes.push('details updated');

  const action: RoadmapRevisionAction = statusChanged ? 'step_status_changed' : 'step_updated';
  const summary = `Step #${finalOrder} "${nextTitle}": ${changes.join('; ')}`;

  const revision = await insertRevision(db, {
    siteId,
    stepId,
    action,
    actorType: actor.actor_type,
    actorName: actor.actor_name,
    reason,
    summary,
    now,
  });

  const memoMap = new Map<string, string>();
  if (nextLinkedMemoId && linkedMemoTitle) memoMap.set(nextLinkedMemoId, linkedMemoTitle);

  const step = mapStep(
    {
      ...existing,
      step_order: finalOrder,
      phase: nextPhase,
      category: nextCategory,
      title: nextTitle,
      description: nextDescription,
      target_metric: nextTargetMetric,
      target_date: nextTargetDate,
      status: nextStatus,
      actual_result: nextActualResult,
      achieved_at: nextAchievedAt,
      linked_memo_id: nextLinkedMemoId,
      source: nextSource,
      assigned_agent: nextAssignedAgent,
      updated_at: now,
    },
    todayYmd,
    memoMap,
  );

  return { step, profile, revision };
}

export async function reorderRoadmapSteps(
  db: D1Database,
  siteId: string,
  input: Record<string, unknown>,
  defaults: RoadmapActorDefaults = {},
  now: number = Date.now(),
): Promise<{
  ok: true;
  steps: RoadmapStep[];
  profile: RoadmapProfile;
  revision: RoadmapRevision;
}> {
  const siteRow = await requireActiveSite(db, siteId);
  const tz = safeTimezone(siteRow.timezone);
  const todayYmd = todayYmdInTz(now, tz);

  if (!Array.isArray(input.step_ids) || input.step_ids.length === 0) {
    throw new ApiError(400, 'step_ids must be a non-empty array of step IDs');
  }
  const stepIds = input.step_ids.map((x) => String(x ?? '').trim()).filter(Boolean);
  const uniqueRequested = new Set(stepIds);
  if (uniqueRequested.size !== stepIds.length) {
    throw new ApiError(400, 'step_ids contains duplicate IDs');
  }

  const existing = await fetchOrderedSteps(db, siteId);
  const existingMap = new Map(existing.map((r) => [r.id, r]));
  if (stepIds.length !== existing.length) {
    throw new ApiError(
      400,
      `step_ids length (${stepIds.length}) must match all existing steps for this site (${existing.length})`,
    );
  }
  for (const id of stepIds) {
    if (!existingMap.has(id)) {
      throw new ApiError(400, `step_id '${id}' does not belong to this site`);
    }
  }

  await persistOrderIds(db, siteId, stepIds, now);
  const profile = await bumpProfileVersion(db, siteId, now);
  const actor = resolveActor(input, defaults);
  const reason = normalizeShortText(input.reason, 600);
  const orderedTitles = stepIds
    .slice(0, 4)
    .map((id, i) => `#${i + 1} ${existingMap.get(id)?.title || id}`)
    .join(' → ');
  const suffix = stepIds.length > 4 ? ` (+${stepIds.length - 4} more)` : '';
  const summary = `Reordered ${stepIds.length} steps: ${orderedTitles}${suffix}`;

  const revision = await insertRevision(db, {
    siteId,
    stepId: null,
    action: 'steps_reordered',
    actorType: actor.actor_type,
    actorName: actor.actor_name,
    reason,
    summary,
    now,
  });

  const refreshed = await fetchOrderedSteps(db, siteId);
  const memoIds = refreshed.map((r) => r.linked_memo_id || '').filter(Boolean);
  const memoTitles = await fetchMemoTitleMap(db, siteId, memoIds);
  const steps = refreshed.map((r) => mapStep(r, todayYmd, memoTitles));

  return { ok: true, steps, profile, revision };
}

export async function deleteRoadmapStep(
  db: D1Database,
  siteId: string,
  stepId: string,
  input: Record<string, unknown> = {},
  defaults: RoadmapActorDefaults = {},
  now: number = Date.now(),
): Promise<{
  ok: true;
  deleted_id: string;
  remaining_steps: number;
  profile: RoadmapProfile;
  revision: RoadmapRevision;
}> {
  await requireActiveSite(db, siteId);

  const existing = await db
    .prepare('SELECT id, step_order, title FROM site_roadmap_steps WHERE id = ? AND site_id = ?')
    .bind(stepId, siteId)
    .first<{ id: string; step_order: number; title: string }>();
  if (!existing) throw new ApiError(404, 'roadmap step not found');

  await db
    .prepare('DELETE FROM site_roadmap_steps WHERE id = ? AND site_id = ?')
    .bind(stepId, siteId)
    .run();

  const remaining = await fetchOrderedSteps(db, siteId);
  await persistOrderIds(db, siteId, remaining.map((r) => r.id), now);

  const profile = await bumpProfileVersion(db, siteId, now);
  const actor = resolveActor(input, defaults);
  const reason = normalizeShortText(input.reason, 600);
  const summary = `Deleted Step #${existing.step_order} "${existing.title}" (${remaining.length} remaining)`;

  const revision = await insertRevision(db, {
    siteId,
    stepId,
    action: 'step_deleted',
    actorType: actor.actor_type,
    actorName: actor.actor_name,
    reason,
    summary,
    now,
  });

  return {
    ok: true,
    deleted_id: stepId,
    remaining_steps: remaining.length,
    profile,
    revision,
  };
}
