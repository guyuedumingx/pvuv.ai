/**
 * Site Roadmaps (v2): Single Source of Truth for per-site strategic direction,
 * independent GitHub repo & deploy pipeline guardrails, quantified SEO release
 * cadence & 7d effect comparison, sequential milestone pipelines with scientific
 * execution loop (horizon, SEO impact, rationale, structured evidence_refs,
 * verification plan, fallback plan, baseline/effect snapshots), verification
 * check-ins, and audited plan revisions.
 *
 * Shared by:
 *   - Console REST API (`/api/roadmaps/overview`, `/api/sites/:siteId/roadmap...`)
 *   - Public API worker (`/v1/roadmaps/overview`, `/v1/sites/:siteId/roadmap...`)
 *   - Remote Streamable-HTTP MCP (`/mcp`: 7 roadmap tools)
 *
 * Strictly enforces `site_id` isolation, contiguous 1..N `step_order`,
 * automatic `plan_version` bumps, batched GROUP BY queries (zero N+1),
 * and full audit logging in `site_roadmap_revisions`.
 */

import { ApiError, eventTables } from './queries';
import { callerSiteSqlFilter, type CallerIdentity } from './auth';
import {
  buildLifecycleWhereClause,
  normalizeSiteLifecycle,
  type SiteLifecycleFields,
} from './site-lifecycle';
import { addDays, dayStr, localDaySpan, localYMD, parseDayStr, safeTimezone } from '../../../shared/tz';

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

export const ROADMAP_DEPLOY_PIPELINES = [
  'github_main_ci',
  'wrangler_from_main',
  'gefeisites_only',
  'dual_sync_needed',
  'unverified',
] as const;
export type RoadmapDeployPipeline = (typeof ROADMAP_DEPLOY_PIPELINES)[number];
export type RoadmapDeployPipelineValue = RoadmapDeployPipeline | '';

export const ROADMAP_SEO_POLICIES = [
  'growth',
  'cashcow_p0_only',
  'sandbox_freeze',
  'parked',
] as const;
export type RoadmapSeoPolicy = (typeof ROADMAP_SEO_POLICIES)[number];

export const ROADMAP_HORIZONS = [
  'now',
  'next',
  'later',
  'hold',
] as const;
export type RoadmapHorizon = (typeof ROADMAP_HORIZONS)[number];

export const ROADMAP_SEO_IMPACTS = [
  'positive',
  'neutral',
  'guardrail',
  'caution',
] as const;
export type RoadmapSeoImpact = (typeof ROADMAP_SEO_IMPACTS)[number];

export const ROADMAP_CADENCE_STATUSES = [
  'frozen',
  'p0_only',
  'burst_warning',
  'cooldown',
  'ready',
] as const;
export type RoadmapCadenceStatus = (typeof ROADMAP_CADENCE_STATUSES)[number];

const CATEGORY_SET = new Set<string>(ROADMAP_CATEGORIES);
const STATUS_SET = new Set<string>(ROADMAP_STATUSES);
const ACTOR_SET = new Set<string>(ROADMAP_ACTOR_TYPES);
const DEPLOY_PIPELINE_SET = new Set<string>(ROADMAP_DEPLOY_PIPELINES);
const SEO_POLICY_SET = new Set<string>(ROADMAP_SEO_POLICIES);
const HORIZON_SET = new Set<string>(ROADMAP_HORIZONS);
const SEO_IMPACT_SET = new Set<string>(ROADMAP_SEO_IMPACTS);
const TERMINAL_STATUSES = new Set<RoadmapStatus>(['achieved', 'skipped']);

const DEFAULT_OWNER_AGENT = '云端管家';
const DEFAULT_BRANCH = 'main';
const DEFAULT_SEO_POLICY: RoadmapSeoPolicy = 'growth';
const DEFAULT_MIN_RELEASE_INTERVAL_DAYS = 7;
const DAY_MS = 86_400_000;
const MAX_DESCRIPTION_CHARS = 40_000;
const MAX_EVIDENCE_REFS = 20;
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
  repo_url?: string | null;
  default_branch?: string | null;
  deploy_pipeline?: string | null;
  deploy_verify_cmd?: string | null;
  seo_policy?: string | null;
  min_release_interval_days?: number | null;
  release_policy_note?: string | null;
  created_at: number;
  updated_at: number;
}

export interface RoadmapProfile {
  site_id: string;
  north_star_goal: string;
  core_positioning: string;
  owner_agent: string;
  plan_version: number;
  repo_url: string;
  default_branch: string;
  deploy_pipeline: RoadmapDeployPipelineValue;
  deploy_verify_cmd: string;
  seo_policy: RoadmapSeoPolicy;
  min_release_interval_days: number;
  release_policy_note: string;
  configured: boolean;
  created_at: number | null;
  updated_at: number | null;
}

export interface RoadmapEvidenceRef {
  type: string;
  label: string;
  url?: string;
  detail?: string;
}

export interface RoadmapStepRow {
  id: string;
  site_id: string;
  step_order: number;
  phase: string;
  category: string;
  horizon?: string | null;
  seo_impact?: string | null;
  title: string;
  description: string;
  rationale?: string | null;
  evidence_refs?: string | null;
  verification_plan?: string | null;
  fallback_plan?: string | null;
  baseline_snapshot?: string | null;
  effect_summary?: string | null;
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
  horizon: RoadmapHorizon;
  seo_impact: RoadmapSeoImpact;
  title: string;
  description: string;
  rationale: string;
  evidence_refs: RoadmapEvidenceRef[];
  verification_plan: string;
  fallback_plan: string;
  baseline_snapshot: string;
  effect_summary: string;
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
  horizon: RoadmapHorizon;
  seo_impact: RoadmapSeoImpact;
  title: string;
  target_metric: string;
  target_date: string | null;
  status: RoadmapStatus;
  actual_result: string;
  achieved_at: number | null;
  assigned_agent: string;
  evidence_refs: RoadmapEvidenceRef[];
  has_rationale: boolean;
  has_verification: boolean;
  has_fallback: boolean;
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

export interface RoadmapHorizonCounts {
  now: number;
  next: number;
  later: number;
  hold: number;
}

export interface RoadmapEffect7d {
  uv_clean_7d: number;
  uv_clean_prev_7d: number;
  uv_delta_pct: number | null;
  pv_7d: number;
  pv_prev_7d: number;
  errors_7d: number;
  errors_prev_7d: number;
}

export interface RoadmapCadence {
  releases_7d: number;
  releases_30d: number;
  last_release_at: string | null;
  last_release_title: string;
  last_release_version: string;
  days_since_last_release: number | null;
  min_release_interval_days: number;
  seo_policy: RoadmapSeoPolicy;
  cadence_status: RoadmapCadenceStatus;
  cooldown_remaining_days: number;
  next_safe_release_date: string | null;
  effect_7d: RoadmapEffect7d;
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
  cadence: RoadmapCadence;
  stats: RoadmapStats;
  horizon_counts: RoadmapHorizonCounts;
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
  cadence: RoadmapCadence;
  stats: RoadmapStats;
  horizon_counts: RoadmapHorizonCounts;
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
  horizon_counts: RoadmapHorizonCounts;
  now_steps: number;
  guarded_sites: number;
  ready_sites: number;
  cooldown_sites: number;
  burst_warning_sites: number;
  p0_only_sites: number;
  frozen_sites: number;
  repo_bound_sites: number;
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

function parseDeployPipeline(
  raw: unknown,
  fallback: RoadmapDeployPipelineValue,
): RoadmapDeployPipelineValue {
  if (raw === undefined || raw === null) return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!s) return '';
  if (!DEPLOY_PIPELINE_SET.has(s)) {
    throw new ApiError(
      400,
      `invalid deploy_pipeline: expected one of ${ROADMAP_DEPLOY_PIPELINES.join(', ')}`,
    );
  }
  return s as RoadmapDeployPipeline;
}

function parseSeoPolicy(raw: unknown, fallback: RoadmapSeoPolicy): RoadmapSeoPolicy {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!SEO_POLICY_SET.has(s)) {
    throw new ApiError(
      400,
      `invalid seo_policy: expected one of ${ROADMAP_SEO_POLICIES.join(', ')}`,
    );
  }
  return s as RoadmapSeoPolicy;
}

function parseMinReleaseIntervalDays(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 365) {
    throw new ApiError(400, 'min_release_interval_days must be an integer between 0 and 365');
  }
  return n;
}

function parseRepoUrl(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  const s = String(raw).trim().slice(0, 300);
  if (!s) return '';
  if (!/^https?:\/\/\S+$/i.test(s)) {
    throw new ApiError(400, 'invalid repo_url: must start with http:// or https://');
  }
  return s;
}

function parseHorizon(raw: unknown, fallback: RoadmapHorizon): RoadmapHorizon {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!HORIZON_SET.has(s)) {
    throw new ApiError(400, `invalid horizon: expected one of ${ROADMAP_HORIZONS.join(', ')}`);
  }
  return s as RoadmapHorizon;
}

function parseSeoImpact(raw: unknown, fallback: RoadmapSeoImpact): RoadmapSeoImpact {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!SEO_IMPACT_SET.has(s)) {
    throw new ApiError(400, `invalid seo_impact: expected one of ${ROADMAP_SEO_IMPACTS.join(', ')}`);
  }
  return s as RoadmapSeoImpact;
}

function isSafeRefUrl(u: string): boolean {
  return /^https?:\/\/\S+$/i.test(u) || /^\/[^\s]*$/.test(u);
}

function normalizeEvidenceItems(arr: unknown[], strict: boolean): RoadmapEvidenceRef[] {
  const out: RoadmapEvidenceRef[] = [];
  for (const item of arr.slice(0, MAX_EVIDENCE_REFS)) {
    if (!item || typeof item !== 'object') {
      if (strict) throw new ApiError(400, 'each evidence_refs item must be an object');
      continue;
    }
    const obj = item as Record<string, unknown>;
    const label = normalizeShortText(obj.label ?? obj.title, 160);
    if (!label) {
      if (strict) continue;
      continue;
    }
    const type = normalizeShortText(obj.type, 32).toLowerCase() || 'ref';
    const url = normalizeShortText(obj.url, 500);
    if (url && !isSafeRefUrl(url)) {
      if (strict) {
        throw new ApiError(400, `invalid evidence_refs url '${url}': must start with http://, https://, or /`);
      }
      continue;
    }
    const detail = normalizeShortText(obj.detail, 400);
    const ref: RoadmapEvidenceRef = { type, label };
    if (url) ref.url = url;
    if (detail) ref.detail = detail;
    out.push(ref);
  }
  return out;
}

function parseEvidenceRefsInput(raw: unknown): RoadmapEvidenceRef[] {
  if (raw === undefined || raw === null || raw === '') return [];
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ApiError(400, 'invalid evidence_refs: expected JSON array');
    }
  }
  if (!Array.isArray(parsed)) {
    throw new ApiError(400, 'invalid evidence_refs: expected an array of {type, label, url?, detail?}');
  }
  return normalizeEvidenceItems(parsed, true);
}

function parseStoredEvidenceRefs(raw: string | null | undefined): RoadmapEvidenceRef[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeEvidenceItems(parsed, false);
  } catch {
    return [];
  }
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

function shiftYmd(ymd: string, deltaDays: number): string {
  const p = parseDayStr(ymd);
  if (!p) return ymd;
  const shifted = addDays(p.y, p.m0, p.d, deltaDays);
  return dayStr(shifted.y, shifted.m0, shifted.d);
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
      repo_url: '',
      default_branch: DEFAULT_BRANCH,
      deploy_pipeline: '',
      deploy_verify_cmd: '',
      seo_policy: DEFAULT_SEO_POLICY,
      min_release_interval_days: DEFAULT_MIN_RELEASE_INTERVAL_DAYS,
      release_policy_note: '',
      configured: false,
      created_at: null,
      updated_at: null,
    };
  }
  const deployRaw = (row.deploy_pipeline || '').trim().toLowerCase();
  const deployPipeline: RoadmapDeployPipelineValue = DEPLOY_PIPELINE_SET.has(deployRaw)
    ? (deployRaw as RoadmapDeployPipeline)
    : '';
  const policyRaw = (row.seo_policy || '').trim().toLowerCase();
  const seoPolicy: RoadmapSeoPolicy = SEO_POLICY_SET.has(policyRaw)
    ? (policyRaw as RoadmapSeoPolicy)
    : DEFAULT_SEO_POLICY;
  const minInterval =
    row.min_release_interval_days !== undefined && row.min_release_interval_days !== null && Number.isFinite(Number(row.min_release_interval_days))
      ? Math.max(0, Math.min(365, Math.round(Number(row.min_release_interval_days))))
      : DEFAULT_MIN_RELEASE_INTERVAL_DAYS;
  const repoUrl = (row.repo_url || '').trim();
  const defaultBranch = (row.default_branch || '').trim() || DEFAULT_BRANCH;
  const deployVerifyCmd = (row.deploy_verify_cmd || '').trim();
  const releasePolicyNote = (row.release_policy_note || '').trim();

  return {
    site_id: row.site_id,
    north_star_goal: row.north_star_goal || '',
    core_positioning: row.core_positioning || '',
    owner_agent: row.owner_agent || DEFAULT_OWNER_AGENT,
    plan_version: Number(row.plan_version) || 1,
    repo_url: repoUrl,
    default_branch: defaultBranch,
    deploy_pipeline: deployPipeline,
    deploy_verify_cmd: deployVerifyCmd,
    seo_policy: seoPolicy,
    min_release_interval_days: minInterval,
    release_policy_note: releasePolicyNote,
    configured: Boolean(
      (row.north_star_goal && row.north_star_goal.trim())
      || (row.core_positioning && row.core_positioning.trim())
      || (row.owner_agent && row.owner_agent.trim() && row.owner_agent !== DEFAULT_OWNER_AGENT)
      || repoUrl
      || deployPipeline
      || releasePolicyNote
      || seoPolicy !== DEFAULT_SEO_POLICY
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
  const horizonRaw = (row.horizon || '').trim().toLowerCase();
  const horizon = (HORIZON_SET.has(horizonRaw) ? horizonRaw : 'next') as RoadmapHorizon;
  const seoImpactRaw = (row.seo_impact || '').trim().toLowerCase();
  const seoImpact = (SEO_IMPACT_SET.has(seoImpactRaw) ? seoImpactRaw : 'positive') as RoadmapSeoImpact;
  const createdByType = (ACTOR_SET.has(row.created_by_type) ? row.created_by_type : 'human') as RoadmapActorType;
  const due = computeDueFlags(row.target_date ?? null, status, todayYmd);
  const linkedMemoId = row.linked_memo_id || null;
  const evidenceRefs = parseStoredEvidenceRefs(row.evidence_refs);

  return {
    id: row.id,
    site_id: row.site_id,
    step_order: Number(row.step_order) || 1,
    phase: row.phase || '',
    category,
    horizon,
    seo_impact: seoImpact,
    title: row.title,
    description: row.description || '',
    rationale: row.rationale || '',
    evidence_refs: evidenceRefs,
    verification_plan: row.verification_plan || '',
    fallback_plan: row.fallback_plan || '',
    baseline_snapshot: row.baseline_snapshot || '',
    effect_summary: row.effect_summary || '',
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
    horizon: step.horizon,
    seo_impact: step.seo_impact,
    title: step.title,
    target_metric: step.target_metric,
    target_date: step.target_date,
    status: step.status,
    actual_result: step.actual_result,
    achieved_at: step.achieved_at,
    assigned_agent: step.assigned_agent,
    evidence_refs: step.evidence_refs,
    has_rationale: Boolean(step.rationale && step.rationale.trim()),
    has_verification: Boolean(step.verification_plan && step.verification_plan.trim()),
    has_fallback: Boolean(step.fallback_plan && step.fallback_plan.trim()),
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

function computeHorizonCounts(steps: ReadonlyArray<{ horizon: RoadmapHorizon }>): RoadmapHorizonCounts {
  const counts: RoadmapHorizonCounts = { now: 0, next: 0, later: 0, hold: 0 };
  for (const s of steps) {
    if (s.horizon === 'now') counts.now++;
    else if (s.horizon === 'next') counts.next++;
    else if (s.horizon === 'later') counts.later++;
    else if (s.horizon === 'hold') counts.hold++;
  }
  return counts;
}

function pickCurrentStep<T extends { status: RoadmapStatus; horizon?: RoadmapHorizon }>(steps: readonly T[]): T | null {
  return (
    steps.find((s) => s.status === 'in_progress' && s.horizon === 'now')
    ?? steps.find((s) => s.status === 'in_progress')
    ?? steps.find((s) => s.status === 'blocked')
    ?? steps.find((s) => s.status === 'partial')
    ?? steps.find((s) => s.status === 'planned' && s.horizon === 'now')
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

// ============================================================================
// SEO Cadence & 7d Effect Batch Aggregator (Strict GROUP BY, Zero N+1)
// ============================================================================

interface ReleaseAggRow {
  site_id: string;
  releases_7d: number;
  releases_30d: number;
  last_release_at: string | null;
  last_release_title: string | null;
  last_release_version: string | null;
}

interface RollupEffectAggRow {
  site_id: string;
  pv_7d: number;
  pv_prev_7d: number;
  uv_clean_7d: number;
  uv_clean_prev_7d: number;
}

interface ErrorAggRow {
  site_id: string;
  errors_7d: number;
  errors_prev_7d: number;
}

function buildCadenceForSite(
  profile: RoadmapProfile,
  tz: string,
  now: number,
  rel: ReleaseAggRow | undefined,
  eff: RollupEffectAggRow | undefined,
  err: ErrorAggRow | undefined,
): RoadmapCadence {
  const todayYmd = todayYmdInTz(now, tz);
  const releases7d = Number(rel?.releases_7d ?? 0);
  const releases30d = Number(rel?.releases_30d ?? 0);
  const lastReleaseAt = rel?.last_release_at ? String(rel.last_release_at) : null;
  const lastReleaseTitle = rel?.last_release_title ? String(rel.last_release_title) : '';
  const lastReleaseVersion = rel?.last_release_version ? String(rel.last_release_version) : '';

  let daysSinceLastRelease: number | null = null;
  let lastReleaseYmd: string | null = null;
  if (lastReleaseAt) {
    const lastMs = Date.parse(lastReleaseAt);
    if (Number.isFinite(lastMs)) {
      lastReleaseYmd = todayYmdInTz(lastMs, tz);
      const diff = dayDiffYmd(todayYmd, lastReleaseYmd);
      daysSinceLastRelease = diff !== null ? Math.max(0, diff) : 0;
    }
  }

  const minInterval = profile.min_release_interval_days;
  const seoPolicy = profile.seo_policy;

  let cadenceStatus: RoadmapCadenceStatus;
  if (seoPolicy === 'sandbox_freeze' || seoPolicy === 'parked') {
    cadenceStatus = 'frozen';
  } else if (seoPolicy === 'cashcow_p0_only') {
    cadenceStatus = 'p0_only';
  } else if (releases7d >= 3) {
    cadenceStatus = 'burst_warning';
  } else if (daysSinceLastRelease !== null && daysSinceLastRelease < minInterval) {
    cadenceStatus = 'cooldown';
  } else {
    cadenceStatus = 'ready';
  }

  const rawCooldownRem =
    daysSinceLastRelease !== null && daysSinceLastRelease < minInterval
      ? Math.max(0, minInterval - daysSinceLastRelease)
      : 0;

  let cooldownRemainingDays = 0;
  let nextSafeReleaseDate: string | null = todayYmd;

  if (cadenceStatus === 'frozen') {
    cooldownRemainingDays = 0;
    nextSafeReleaseDate = null;
  } else if (cadenceStatus === 'cooldown') {
    cooldownRemainingDays = rawCooldownRem;
    nextSafeReleaseDate = lastReleaseYmd ? shiftYmd(lastReleaseYmd, minInterval) : todayYmd;
  } else if (cadenceStatus === 'burst_warning') {
    const coolSpan = Math.max(minInterval, 7);
    cooldownRemainingDays =
      rawCooldownRem > 0
        ? rawCooldownRem
        : (daysSinceLastRelease !== null ? Math.max(1, coolSpan - daysSinceLastRelease) : coolSpan);
    nextSafeReleaseDate = lastReleaseYmd ? shiftYmd(lastReleaseYmd, coolSpan) : shiftYmd(todayYmd, coolSpan);
  } else {
    // ready or p0_only
    cooldownRemainingDays = rawCooldownRem;
    nextSafeReleaseDate =
      rawCooldownRem > 0 && lastReleaseYmd ? shiftYmd(lastReleaseYmd, minInterval) : todayYmd;
  }

  const uvClean7d = Math.round(Number(eff?.uv_clean_7d ?? 0));
  const uvCleanPrev7d = Math.round(Number(eff?.uv_clean_prev_7d ?? 0));
  const uvDeltaPct =
    uvCleanPrev7d > 0
      ? Math.round(((uvClean7d - uvCleanPrev7d) / uvCleanPrev7d) * 1000) / 10
      : null;

  return {
    releases_7d: releases7d,
    releases_30d: releases30d,
    last_release_at: lastReleaseAt,
    last_release_title: lastReleaseTitle,
    last_release_version: lastReleaseVersion,
    days_since_last_release: daysSinceLastRelease,
    min_release_interval_days: minInterval,
    seo_policy: seoPolicy,
    cadence_status: cadenceStatus,
    cooldown_remaining_days: cooldownRemainingDays,
    next_safe_release_date: nextSafeReleaseDate,
    effect_7d: {
      uv_clean_7d: uvClean7d,
      uv_clean_prev_7d: uvCleanPrev7d,
      uv_delta_pct: uvDeltaPct,
      pv_7d: Math.round(Number(eff?.pv_7d ?? 0)),
      pv_prev_7d: Math.round(Number(eff?.pv_prev_7d ?? 0)),
      errors_7d: Math.round(Number(err?.errors_7d ?? 0)),
      errors_prev_7d: Math.round(Number(err?.errors_prev_7d ?? 0)),
    },
  };
}

async function fetchBatchedCadenceMaps(
  db: D1Database,
  sites: ReadonlyArray<{ site_id: string; timezone: string | null }>,
  now: number,
): Promise<{
  releaseMap: Map<string, ReleaseAggRow>;
  effectMap: Map<string, RollupEffectAggRow>;
  errorMap: Map<string, ErrorAggRow>;
}> {
  const releaseMap = new Map<string, ReleaseAggRow>();
  const effectMap = new Map<string, RollupEffectAggRow>();
  const errorMap = new Map<string, ErrorAggRow>();
  if (!sites.length) return { releaseMap, effectMap, errorMap };

  const cutoff7Iso = new Date(now - 7 * DAY_MS).toISOString();
  const cutoff30Iso = new Date(now - 30 * DAY_MS).toISOString();
  const cur7StartTs = now - 7 * DAY_MS;
  const prev7StartTs = now - 14 * DAY_MS;
  const CHUNK = 80;

  // Group sites by their local todayYmd (typically 1 group, at most 2 across UTC offsets)
  // so rollup_site_daily uses strict `GROUP BY site_id` with exact timezone windows.
  const sitesByToday = new Map<string, string[]>();
  for (const s of sites) {
    const todayYmd = todayYmdInTz(now, safeTimezone(s.timezone));
    let arr = sitesByToday.get(todayYmd);
    if (!arr) {
      arr = [];
      sitesByToday.set(todayYmd, arr);
    }
    arr.push(s.site_id);
  }

  const allSiteIds = sites.map((s) => s.site_id);

  // 1. Batched site_memos release frequency (GROUP BY site_id)
  const releaseTask = (async () => {
    for (let i = 0; i < allSiteIds.length; i += CHUNK) {
      const chunk = allSiteIds.slice(i, i + CHUNK);
      const ph = chunk.map(() => '?').join(',');
      try {
        const res = await db
          .prepare(
            `WITH ranked AS (
               SELECT site_id, occurred_at, title, COALESCE(version, '') AS version,
                      ROW_NUMBER() OVER (PARTITION BY site_id ORDER BY occurred_at DESC, created_at DESC) AS rn
                 FROM site_memos
                WHERE site_id IN (${ph})
                  AND entry_type = 'log'
                  AND category IN ('release', 'content', 'seo')
             )
             SELECT site_id,
                    COALESCE(SUM(CASE WHEN occurred_at >= ? THEN 1 ELSE 0 END), 0) AS releases_7d,
                    COALESCE(SUM(CASE WHEN occurred_at >= ? THEN 1 ELSE 0 END), 0) AS releases_30d,
                    MAX(CASE WHEN rn = 1 THEN occurred_at END) AS last_release_at,
                    MAX(CASE WHEN rn = 1 THEN title END) AS last_release_title,
                    MAX(CASE WHEN rn = 1 THEN version END) AS last_release_version
               FROM ranked
              GROUP BY site_id`,
          )
          .bind(...chunk, cutoff7Iso, cutoff30Iso)
          .all<ReleaseAggRow>();
        for (const r of res.results) releaseMap.set(r.site_id, r);
      } catch {
        /* best-effort if site_memos table missing in minimal fixture */
      }
    }
  })();

  // 2. Batched rollup_site_daily 7d vs prev-7d clean UV, PV & v32+ JS errors
  //    (single lightweight PK range read; avoids scanning 14d of raw events!)
  const rollupErrorReady = new Set<string>();
  const siteTzMap = new Map<string, string>();
  for (const s of sites) siteTzMap.set(s.site_id, safeTimezone(s.timezone));

  const effectTask = (async () => {
    for (const [todayYmd, groupIds] of sitesByToday.entries()) {
      const curStart = shiftYmd(todayYmd, -6);
      const prevStart = shiftYmd(todayYmd, -13);
      const prevEnd = shiftYmd(todayYmd, -7);
      const ydayYmd = shiftYmd(todayYmd, -1);
      for (let i = 0; i < groupIds.length; i += CHUNK) {
        const chunk = groupIds.slice(i, i + CHUNK);
        const ph = chunk.map(() => '?').join(',');
        type DailyRow = {
          site_id: string; day: string;
          pv: number; uv: number;
          clean_count: number; suspect_count: number; bot_count: number; crawler_count: number;
          uv_clean?: number; err_count?: number; rollup_version?: number;
        };
        let dailyRows: DailyRow[] = [];
        try {
          const res = await db
            .prepare(
              `SELECT site_id, day,
                      COALESCE(pv, 0) AS pv, COALESCE(uv, 0) AS uv,
                      COALESCE(clean_count, 0) AS clean_count,
                      COALESCE(suspect_count, 0) AS suspect_count,
                      COALESCE(bot_count, 0) AS bot_count,
                      COALESCE(crawler_count, 0) AS crawler_count,
                      COALESCE(uv_clean, 0) AS uv_clean,
                      COALESCE(err_count, 0) AS err_count,
                      COALESCE(rollup_version, 0) AS rollup_version
                 FROM rollup_site_daily
                WHERE site_id IN (${ph})
                  AND day >= ? AND day <= ?`,
            )
            .bind(...chunk, prevStart, todayYmd)
            .all<DailyRow>();
          dailyRows = res.results;
        } catch {
          try {
            const res = await db
              .prepare(
                `SELECT site_id, day,
                        COALESCE(pv, 0) AS pv, COALESCE(uv, 0) AS uv,
                        COALESCE(clean_count, 0) AS clean_count,
                        COALESCE(suspect_count, 0) AS suspect_count,
                        COALESCE(bot_count, 0) AS bot_count,
                        COALESCE(crawler_count, 0) AS crawler_count
                   FROM rollup_site_daily
                  WHERE site_id IN (${ph})
                    AND day >= ? AND day <= ?`,
              )
              .bind(...chunk, prevStart, todayYmd)
              .all<DailyRow>();
            dailyRows = res.results;
          } catch {
            /* best-effort */
          }
        }

        const accBySite = new Map<string, {
          pv_7d: number; pv_prev_7d: number; uv_clean_7d: number; uv_clean_prev_7d: number;
          err_past_7d: number; err_prev_7d: number;
          v2PastDays: number; nonV2PastDays: number; hasV2Yday: boolean;
        }>();
        for (const r of dailyRows) {
          let a = accBySite.get(r.site_id);
          if (!a) {
            a = {
              pv_7d: 0, pv_prev_7d: 0, uv_clean_7d: 0, uv_clean_prev_7d: 0,
              err_past_7d: 0, err_prev_7d: 0,
              v2PastDays: 0, nonV2PastDays: 0, hasV2Yday: false,
            };
            accBySite.set(r.site_id, a);
          }
          const totV = r.clean_count + r.suspect_count + r.bot_count + r.crawler_count;
          const cleanUv = (r.rollup_version ?? 0) >= 2 && (r.uv_clean ?? 0) > 0
            ? (r.uv_clean ?? 0)
            : (totV > 0 && r.pv > 0
                ? Math.round(r.uv * Math.min(1.0, (r.clean_count + r.suspect_count) / r.pv))
                : r.uv);
          if (r.day >= curStart && r.day <= todayYmd) {
            a.pv_7d += r.pv;
            a.uv_clean_7d += cleanUv;
          } else if (r.day >= prevStart && r.day <= prevEnd) {
            a.pv_prev_7d += r.pv;
            a.uv_clean_prev_7d += cleanUv;
          }
          // Accumulate v32+ rolled-up past-day JS errors (< todayYmd)
          if (r.day < todayYmd) {
            if ((r.rollup_version ?? 0) >= 2) {
              a.v2PastDays++;
              if (r.day === ydayYmd) a.hasV2Yday = true;
              if (r.day >= curStart) a.err_past_7d += Number(r.err_count) || 0;
              else if (r.day >= prevStart && r.day <= prevEnd) a.err_prev_7d += Number(r.err_count) || 0;
            } else {
              a.nonV2PastDays++;
            }
          }
        }

        for (const [sid, a] of accBySite) {
          effectMap.set(sid, {
            site_id: sid,
            pv_7d: a.pv_7d,
            pv_prev_7d: a.pv_prev_7d,
            uv_clean_7d: a.uv_clean_7d,
            uv_clean_prev_7d: a.uv_clean_prev_7d,
          });
          if (a.v2PastDays > 0 && a.nonV2PastDays === 0 && a.hasV2Yday) {
            rollupErrorReady.add(sid);
            errorMap.set(sid, {
              site_id: sid,
              errors_7d: a.err_past_7d,
              errors_prev_7d: a.err_prev_7d,
            });
          }
        }
      }
    }
  })();

  // Run effectTask first so errorTask knows which sites already have v32+
  // rolled-up past JS errors (only needing a tiny today scan via COVERING INDEX
  // idx_evYYYYMM_friction instead of a 14-day full-partition scan!).
  await Promise.all([releaseTask, effectTask]);

  // 3. Covering-index JS error scan:
  //    - For v32+ rolled-up sites: scan ONLY today's live window via
  //      COVERING INDEX idx_evYYYYMM_friction (~2ms).
  //    - For pre-v32 / test fixtures without v2 rollups: scan [prev7StartTs, now]
  //      via COVERING INDEX idx_evYYYYMM_friction (exact predicate match!).
  const scanErrorWindow = async (
    targetIds: string[],
    winStartTs: number,
    winEndTs: number,
    todayOnly: boolean,
  ): Promise<void> => {
    if (targetIds.length === 0 || winEndTs < winStartTs) return;
    const tables = await eventTables(db, winStartTs, winEndTs + 1);
    if (!tables.length) return;
    for (const table of tables) {
      for (let i = 0; i < targetIds.length; i += CHUNK) {
        const chunk = targetIds.slice(i, i + CHUNK);
        const ph = chunk.map(() => '?').join(',');
        const runCovering = () => db
          .prepare(
            `SELECT site_id,
                    COALESCE(SUM(CASE WHEN ts >= ? AND ts <= ? THEN COALESCE(err_count, 0) ELSE 0 END), 0) AS errors_7d,
                    COALESCE(SUM(CASE WHEN ts >= ? AND ts < ? THEN COALESCE(err_count, 0) ELSE 0 END), 0) AS errors_prev_7d
               FROM ${table}
              WHERE site_id IN (${ph})
                AND event IN ('page_leave', 'page_pulse')
                AND (rage_count > 0 OR dead_count > 0 OR err_count > 0 OR quick_back_count > 0)
                AND err_count > 0
                AND verdict NOT IN ('bot', 'crawler')
                AND ts >= ? AND ts <= ?
              GROUP BY site_id`,
          )
          .bind(
            todayOnly ? winStartTs : cur7StartTs, winEndTs,
            todayOnly ? winStartTs : prev7StartTs, todayOnly ? winStartTs : cur7StartTs,
            ...chunk,
            winStartTs, winEndTs,
          )
          .all<ErrorAggRow>();
        const runLegacy = () => db
          .prepare(
            `SELECT site_id,
                    COALESCE(SUM(CASE WHEN ts >= ? AND ts <= ? THEN COALESCE(err_count, 0) ELSE 0 END), 0) AS errors_7d,
                    COALESCE(SUM(CASE WHEN ts >= ? AND ts < ? THEN COALESCE(err_count, 0) ELSE 0 END), 0) AS errors_prev_7d
               FROM ${table}
              WHERE site_id IN (${ph})
                AND event IN ('page_leave', 'page_pulse')
                AND err_count > 0
                AND verdict NOT IN ('bot', 'crawler')
                AND ts >= ? AND ts <= ?
              GROUP BY site_id`,
          )
          .bind(
            todayOnly ? winStartTs : cur7StartTs, winEndTs,
            todayOnly ? winStartTs : prev7StartTs, todayOnly ? winStartTs : cur7StartTs,
            ...chunk,
            winStartTs, winEndTs,
          )
          .all<ErrorAggRow>();
        try {
          let res: { results: ErrorAggRow[] };
          try {
            res = await runCovering();
          } catch {
            res = await runLegacy();
          }
          for (const r of res.results) {
            const prev = errorMap.get(r.site_id);
            if (!prev) {
              errorMap.set(r.site_id, {
                site_id: r.site_id,
                errors_7d: Number(r.errors_7d) || 0,
                errors_prev_7d: Number(r.errors_prev_7d) || 0,
              });
            } else {
              prev.errors_7d += Number(r.errors_7d) || 0;
              prev.errors_prev_7d += Number(r.errors_prev_7d) || 0;
            }
          }
        } catch {
          /* safe fallback to 0 if partition lacks err_count column */
        }
      }
    }
  };

  try {
    const fallbackIds: string[] = [];
    const todayGroups = new Map<number, string[]>();
    for (const sid of allSiteIds) {
      if (rollupErrorReady.has(sid)) {
        const tz = siteTzMap.get(sid) || 'UTC';
        const ymd = localYMD(now, tz);
        const span = localDaySpan(tz, ymd.y, ymd.m0, ymd.d);
        let arr = todayGroups.get(span.startTs);
        if (!arr) { arr = []; todayGroups.set(span.startTs, arr); }
        arr.push(sid);
      } else {
        fallbackIds.push(sid);
      }
    }
    const errTasks: Array<Promise<void>> = [];
    for (const [todayStartTs, groupIds] of todayGroups) {
      errTasks.push(scanErrorWindow(groupIds, todayStartTs, now, true));
    }
    if (fallbackIds.length > 0) {
      errTasks.push(scanErrorWindow(fallbackIds, prev7StartTs, now, false));
    }
    await Promise.all(errTasks);
  } catch {
    /* safe fallback */
  }

  return { releaseMap, effectMap, errorMap };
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

interface ProfilePatch {
  north_star_goal?: string;
  core_positioning?: string;
  owner_agent?: string;
  repo_url?: string;
  default_branch?: string;
  deploy_pipeline?: RoadmapDeployPipelineValue;
  deploy_verify_cmd?: string;
  seo_policy?: RoadmapSeoPolicy;
  min_release_interval_days?: number;
  release_policy_note?: string;
}

async function bumpProfileVersion(
  db: D1Database,
  siteId: string,
  now: number,
  patch?: ProfilePatch,
): Promise<RoadmapProfile> {
  const existing = await db
    .prepare('SELECT * FROM site_roadmap_profiles WHERE site_id = ?')
    .bind(siteId)
    .first<RoadmapProfileRow>();

  if (!existing) {
    const northStar = patch?.north_star_goal ?? '';
    const positioning = patch?.core_positioning ?? '';
    const ownerAgent = (patch?.owner_agent ?? '').trim() || DEFAULT_OWNER_AGENT;
    const repoUrl = patch?.repo_url ?? '';
    const defaultBranch = (patch?.default_branch ?? '').trim() || DEFAULT_BRANCH;
    const deployPipeline: RoadmapDeployPipelineValue = patch?.deploy_pipeline ?? '';
    const deployVerifyCmd = patch?.deploy_verify_cmd ?? '';
    const seoPolicy: RoadmapSeoPolicy = patch?.seo_policy ?? DEFAULT_SEO_POLICY;
    const minInterval = patch?.min_release_interval_days ?? DEFAULT_MIN_RELEASE_INTERVAL_DAYS;
    const releasePolicyNote = patch?.release_policy_note ?? '';
    // Virtual unconfigured GET starts at plan_version 1; first mutation bumps to 2.
    const nextVersion = 2;

    await db
      .prepare(
        `INSERT INTO site_roadmap_profiles (
           site_id, north_star_goal, core_positioning, owner_agent, plan_version,
           repo_url, default_branch, deploy_pipeline, deploy_verify_cmd,
           seo_policy, min_release_interval_days, release_policy_note,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        siteId, northStar, positioning, ownerAgent, nextVersion,
        repoUrl, defaultBranch, deployPipeline, deployVerifyCmd,
        seoPolicy, minInterval, releasePolicyNote,
        now, now,
      )
      .run();

    return mapProfile(siteId, {
      site_id: siteId,
      north_star_goal: northStar,
      core_positioning: positioning,
      owner_agent: ownerAgent,
      plan_version: nextVersion,
      repo_url: repoUrl,
      default_branch: defaultBranch,
      deploy_pipeline: deployPipeline,
      deploy_verify_cmd: deployVerifyCmd,
      seo_policy: seoPolicy,
      min_release_interval_days: minInterval,
      release_policy_note: releasePolicyNote,
      created_at: now,
      updated_at: now,
    });
  }

  const prevMapped = mapProfile(siteId, existing);
  const northStar = patch?.north_star_goal !== undefined ? patch.north_star_goal : prevMapped.north_star_goal;
  const positioning = patch?.core_positioning !== undefined ? patch.core_positioning : prevMapped.core_positioning;
  const ownerAgent = patch?.owner_agent !== undefined
    ? (patch.owner_agent.trim() || DEFAULT_OWNER_AGENT)
    : prevMapped.owner_agent;
  const repoUrl = patch?.repo_url !== undefined ? patch.repo_url : prevMapped.repo_url;
  const defaultBranch = patch?.default_branch !== undefined
    ? (patch.default_branch.trim() || DEFAULT_BRANCH)
    : prevMapped.default_branch;
  const deployPipeline = patch?.deploy_pipeline !== undefined ? patch.deploy_pipeline : prevMapped.deploy_pipeline;
  const deployVerifyCmd = patch?.deploy_verify_cmd !== undefined ? patch.deploy_verify_cmd : prevMapped.deploy_verify_cmd;
  const seoPolicy = patch?.seo_policy !== undefined ? patch.seo_policy : prevMapped.seo_policy;
  const minInterval = patch?.min_release_interval_days !== undefined
    ? patch.min_release_interval_days
    : prevMapped.min_release_interval_days;
  const releasePolicyNote = patch?.release_policy_note !== undefined
    ? patch.release_policy_note
    : prevMapped.release_policy_note;
  const nextVersion = (Number(existing.plan_version) || 1) + 1;

  await db
    .prepare(
      `UPDATE site_roadmap_profiles
          SET north_star_goal = ?, core_positioning = ?, owner_agent = ?, plan_version = ?,
              repo_url = ?, default_branch = ?, deploy_pipeline = ?, deploy_verify_cmd = ?,
              seo_policy = ?, min_release_interval_days = ?, release_policy_note = ?,
              updated_at = ?
        WHERE site_id = ?`,
    )
    .bind(
      northStar, positioning, ownerAgent, nextVersion,
      repoUrl, defaultBranch, deployPipeline, deployVerifyCmd,
      seoPolicy, minInterval, releasePolicyNote,
      now, siteId,
    )
    .run();

  return mapProfile(siteId, {
    site_id: siteId,
    north_star_goal: northStar,
    core_positioning: positioning,
    owner_agent: ownerAgent,
    plan_version: nextVersion,
    repo_url: repoUrl,
    default_branch: defaultBranch,
    deploy_pipeline: deployPipeline,
    deploy_verify_cmd: deployVerifyCmd,
    seo_policy: seoPolicy,
    min_release_interval_days: minInterval,
    release_policy_note: releasePolicyNote,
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

  // Batch load profiles, steps, and cadence/effect metrics in parallel (zero N+1)
  const CHUNK = 80;
  const loadRoadmapRows = async () => {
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
  };

  const [, cadenceMaps] = await Promise.all([
    loadRoadmapRows(),
    fetchBatchedCadenceMaps(db, siteRows, now),
  ]);

  const emptyMemoMap = new Map<string, string>();
  const allItems: RoadmapOverviewSiteItem[] = siteRows.map((s) => {
    const tz = safeTimezone(s.timezone);
    const todayYmd = todayYmdInTz(now, tz);
    const profile = mapProfile(s.site_id, profileMap.get(s.site_id));
    const cadence = buildCadenceForSite(
      profile,
      tz,
      now,
      cadenceMaps.releaseMap.get(s.site_id),
      cadenceMaps.effectMap.get(s.site_id),
      cadenceMaps.errorMap.get(s.site_id),
    );
    const fullSteps = (stepsBySite.get(s.site_id) ?? []).map((row) =>
      mapStep(row, todayYmd, emptyMemoMap),
    );
    const compactSteps = fullSteps.map(toCompactStep);
    const stats = computeStats(compactSteps);
    const horizonCounts = computeHorizonCounts(compactSteps);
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
      cadence,
      stats,
      horizon_counts: horizonCounts,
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
    horizon_counts: { now: 0, next: 0, later: 0, hold: 0 },
    now_steps: 0,
    guarded_sites: 0,
    ready_sites: 0,
    cooldown_sites: 0,
    burst_warning_sites: 0,
    p0_only_sites: 0,
    frozen_sites: 0,
    repo_bound_sites: 0,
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

    summary.horizon_counts.now += item.horizon_counts.now;
    summary.horizon_counts.next += item.horizon_counts.next;
    summary.horizon_counts.later += item.horizon_counts.later;
    summary.horizon_counts.hold += item.horizon_counts.hold;

    for (const st of item.steps) {
      if (st.horizon === 'now' && !TERMINAL_STATUSES.has(st.status)) {
        summary.now_steps++;
      }
    }

    const cs = item.cadence.cadence_status;
    if (cs === 'ready') summary.ready_sites++;
    else {
      summary.guarded_sites++;
      if (cs === 'cooldown') summary.cooldown_sites++;
      else if (cs === 'burst_warning') summary.burst_warning_sites++;
      else if (cs === 'p0_only') summary.p0_only_sites++;
      else if (cs === 'frozen') summary.frozen_sites++;
    }

    if (item.profile.repo_url && item.profile.repo_url.trim()) {
      summary.repo_bound_sites++;
    }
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

  const [profRow, stepRows, revRows, cadenceMaps] = await Promise.all([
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
    fetchBatchedCadenceMaps(db, [{ site_id: siteRow.site_id, timezone: siteRow.timezone }], now),
  ]);

  const memoIds = stepRows.map((r) => r.linked_memo_id || '').filter(Boolean);
  const memoTitles = await fetchMemoTitleMap(db, siteId, memoIds);

  const profile = mapProfile(siteId, profRow);
  const cadence = buildCadenceForSite(
    profile,
    tz,
    now,
    cadenceMaps.releaseMap.get(siteId),
    cadenceMaps.effectMap.get(siteId),
    cadenceMaps.errorMap.get(siteId),
  );
  const steps = stepRows.map((row) => mapStep(row, todayYmd, memoTitles));
  const stats = computeStats(steps);
  const horizonCounts = computeHorizonCounts(steps);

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
    cadence,
    stats,
    horizon_counts: horizonCounts,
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

  const patch: ProfilePatch = {};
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
  if (input.repo_url !== undefined) {
    patch.repo_url = parseRepoUrl(input.repo_url);
    changedFields.push('repo_url');
  }
  if (input.default_branch !== undefined) {
    patch.default_branch = normalizeShortText(input.default_branch, 80) || DEFAULT_BRANCH;
    changedFields.push('default_branch');
  }
  if (input.deploy_pipeline !== undefined) {
    patch.deploy_pipeline = parseDeployPipeline(input.deploy_pipeline, '');
    changedFields.push('deploy_pipeline');
  }
  if (input.deploy_verify_cmd !== undefined) {
    patch.deploy_verify_cmd = normalizeShortText(input.deploy_verify_cmd, 400);
    changedFields.push('deploy_verify_cmd');
  }
  if (input.seo_policy !== undefined) {
    patch.seo_policy = parseSeoPolicy(input.seo_policy, DEFAULT_SEO_POLICY);
    changedFields.push('seo_policy');
  }
  if (input.min_release_interval_days !== undefined) {
    patch.min_release_interval_days = parseMinReleaseIntervalDays(
      input.min_release_interval_days,
      DEFAULT_MIN_RELEASE_INTERVAL_DAYS,
    );
    changedFields.push('min_release_interval_days');
  }
  if (input.release_policy_note !== undefined) {
    patch.release_policy_note = normalizeMultilineText(input.release_policy_note, 600).trim();
    changedFields.push('release_policy_note');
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
  const horizon = parseHorizon(input.horizon, 'next');
  const seoImpact = parseSeoImpact(input.seo_impact, 'positive');
  const rationale = normalizeMultilineText(input.rationale, 8000).trim();
  const evidenceRefs = parseEvidenceRefsInput(input.evidence_refs);
  const evidenceRefsJson = JSON.stringify(evidenceRefs);
  const verificationPlan = normalizeMultilineText(input.verification_plan, 6000).trim();
  const fallbackPlan = normalizeMultilineText(input.fallback_plan, 6000).trim();
  const baselineSnapshot = normalizeMultilineText(input.baseline_snapshot, 2000).trim();
  const effectSummary = normalizeMultilineText(input.effect_summary, 4000).trim();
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
         id, site_id, step_order, phase, category, horizon, seo_impact,
         title, description, rationale, evidence_refs, verification_plan,
         fallback_plan, baseline_snapshot, effect_summary,
         target_metric, target_date, status, actual_result, achieved_at,
         linked_memo_id, source, assigned_agent, created_by_type, created_by_name,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id, siteId, stepOrder, phase, category, horizon, seoImpact,
      title, description, rationale, evidenceRefsJson, verificationPlan,
      fallbackPlan, baselineSnapshot, effectSummary,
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
  metaParts.push(horizon);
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
      horizon,
      seo_impact: seoImpact,
      title,
      description,
      rationale,
      evidence_refs: evidenceRefsJson,
      verification_plan: verificationPlan,
      fallback_plan: fallbackPlan,
      baseline_snapshot: baselineSnapshot,
      effect_summary: effectSummary,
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
  const prevHorizon = parseHorizon(existing.horizon, 'next');
  const prevSeoImpact = parseSeoImpact(existing.seo_impact, 'positive');
  const prevEvidenceRefs = parseStoredEvidenceRefs(existing.evidence_refs);

  const nextTitle = input.title !== undefined ? normalizeShortText(input.title, 200) : existing.title;
  if (!nextTitle) throw new ApiError(400, 'title cannot be empty');

  const nextDescription = input.description !== undefined
    ? normalizeMultilineText(input.description, MAX_DESCRIPTION_CHARS)
    : existing.description;
  const nextPhase = input.phase !== undefined ? normalizeShortText(input.phase, 60) : existing.phase;
  const nextCategory = input.category !== undefined
    ? parseCategory(input.category, 'product')
    : parseCategory(existing.category, 'product');
  const nextHorizon = input.horizon !== undefined
    ? parseHorizon(input.horizon, prevHorizon)
    : prevHorizon;
  const nextSeoImpact = input.seo_impact !== undefined
    ? parseSeoImpact(input.seo_impact, prevSeoImpact)
    : prevSeoImpact;
  const nextRationale = input.rationale !== undefined
    ? normalizeMultilineText(input.rationale, 8000).trim()
    : (existing.rationale || '');
  const nextEvidenceRefs = input.evidence_refs !== undefined
    ? parseEvidenceRefsInput(input.evidence_refs)
    : prevEvidenceRefs;
  const nextEvidenceRefsJson = JSON.stringify(nextEvidenceRefs);
  const nextVerificationPlan = input.verification_plan !== undefined
    ? normalizeMultilineText(input.verification_plan, 6000).trim()
    : (existing.verification_plan || '');
  const nextFallbackPlan = input.fallback_plan !== undefined
    ? normalizeMultilineText(input.fallback_plan, 6000).trim()
    : (existing.fallback_plan || '');
  const nextBaselineSnapshot = input.baseline_snapshot !== undefined
    ? normalizeMultilineText(input.baseline_snapshot, 2000).trim()
    : (existing.baseline_snapshot || '');
  const nextEffectSummary = input.effect_summary !== undefined
    ? normalizeMultilineText(input.effect_summary, 4000).trim()
    : (existing.effect_summary || '');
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
          SET phase = ?, category = ?, horizon = ?, seo_impact = ?,
              title = ?, description = ?, rationale = ?, evidence_refs = ?,
              verification_plan = ?, fallback_plan = ?, baseline_snapshot = ?, effect_summary = ?,
              target_metric = ?, target_date = ?, status = ?, actual_result = ?,
              achieved_at = ?, linked_memo_id = ?, source = ?, assigned_agent = ?,
              updated_at = ?
        WHERE id = ? AND site_id = ?`,
    )
    .bind(
      nextPhase, nextCategory, nextHorizon, nextSeoImpact,
      nextTitle, nextDescription, nextRationale, nextEvidenceRefsJson,
      nextVerificationPlan, nextFallbackPlan, nextBaselineSnapshot, nextEffectSummary,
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
  if (nextHorizon !== prevHorizon) changes.push(`horizon ${prevHorizon} → ${nextHorizon}`);
  if (nextSeoImpact !== prevSeoImpact) changes.push(`seo_impact ${prevSeoImpact} → ${nextSeoImpact}`);
  if (nextTitle !== existing.title) changes.push('title updated');
  if (nextTargetMetric !== existing.target_metric) changes.push(`target_metric="${nextTargetMetric.slice(0, 60)}"`);
  if ((nextTargetDate ?? null) !== (existing.target_date ?? null)) changes.push(`target_date=${nextTargetDate || 'cleared'}`);
  if (nextActualResult !== existing.actual_result) changes.push('actual_result recorded');
  if (nextEffectSummary !== (existing.effect_summary || '')) changes.push('effect_summary recorded');
  if (nextRationale !== (existing.rationale || '')) changes.push('rationale updated');
  if (nextVerificationPlan !== (existing.verification_plan || '')) changes.push('verification_plan updated');
  if (nextFallbackPlan !== (existing.fallback_plan || '')) changes.push('fallback_plan updated');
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
      horizon: nextHorizon,
      seo_impact: nextSeoImpact,
      title: nextTitle,
      description: nextDescription,
      rationale: nextRationale,
      evidence_refs: nextEvidenceRefsJson,
      verification_plan: nextVerificationPlan,
      fallback_plan: nextFallbackPlan,
      baseline_snapshot: nextBaselineSnapshot,
      effect_summary: nextEffectSummary,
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
