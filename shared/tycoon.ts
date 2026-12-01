/**
 * Concept C (3D Tactile Clay Isometric "Site Street / 经营街区") shared domain logic:
 *   - Site traffic levels (Lv.1 – Lv.5) + milestone progress
 *   - Smart building archetype inference (starter / tool / game / content / flagship)
 *   - Transparent Business Grade (S / A+ / A / B / C / D) & 4 sub-scores
 *
 * Pure, dependency-free TypeScript shared by workers/api, workers/console, and tests.
 */

export type BuildingArchetype = 'starter' | 'tool' | 'game' | 'content' | 'flagship';
export type BusinessGradeLetter = 'S' | 'A+' | 'A' | 'B' | 'C' | 'D' | '–';

export interface LevelInfo {
  level: 1 | 2 | 3 | 4 | 5;
  title_en: string;
  title_zh: string;
  min: number;
  next: number | null;
  progress_pct: number;
  remaining: number;
}

export interface GradeSubScores {
  human_quality: number | null;
  ux_health: number | null;
  speed_vitals: number | null;
  engagement: number | null;
}

export interface BusinessGradeResult {
  grade: BusinessGradeLetter;
  score: number;
  has_data: boolean;
  sub_scores: GradeSubScores;
}

export interface BusinessGradeInput {
  visitors: number;
  pageviews: number;
  clean_count: number;
  suspect_count: number;
  bot_count: number;
  crawler_count: number;
  friction_count: number;
  js_errors?: number;
  goals_count?: number;
  revenue_total?: number;
  bounce_rate?: number | null;
  avg_duration_ms?: number | null;
  lcp_ms?: number | null;
  cls?: number | null;
  inp_ms?: number | null;
  ttfb_ms?: number | null;
}

const LEVEL_TIERS: ReadonlyArray<{
  level: 1 | 2 | 3 | 4 | 5;
  min: number;
  next: number | null;
  title_en: string;
  title_zh: string;
}> = [
  { level: 1, min: 0,    next: 30,   title_en: 'Starter Kiosk',   title_zh: '初创小铺' },
  { level: 2, min: 30,   next: 150,  title_en: 'Growing Studio',  title_zh: '成长工坊' },
  { level: 3, min: 150,  next: 500,  title_en: 'Thriving Shop',   title_zh: '人气旺铺' },
  { level: 4, min: 500,  next: 2500, title_en: 'Bustling Avenue', title_zh: '街区名店' },
  { level: 5, min: 2500, next: null, title_en: 'Flagship Tower',  title_zh: '地标旗舰' },
];

export const VALID_ARCHETYPES: ReadonlySet<BuildingArchetype> = new Set([
  'starter', 'tool', 'game', 'content', 'flagship',
]);

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Compute Lv.1 – Lv.5 from period visitors:
 *   Lv.1 <30, Lv.2 30–149, Lv.3 150–499, Lv.4 500–2499, Lv.5 >=2500
 */
export function computeSiteLevel(visitors: number): LevelInfo {
  const v = Math.max(0, Math.floor(Number.isFinite(visitors) ? visitors : 0));
  let tier = LEVEL_TIERS[0];
  for (const t of LEVEL_TIERS) {
    if (v >= t.min) tier = t;
  }
  if (tier.next === null) {
    return {
      level: tier.level,
      title_en: tier.title_en,
      title_zh: tier.title_zh,
      min: tier.min,
      next: null,
      progress_pct: 100,
      remaining: 0,
    };
  }
  const span = Math.max(1, tier.next - tier.min);
  const progress = clamp(Math.round(((v - tier.min) / span) * 100), 0, 99);
  return {
    level: tier.level,
    title_en: tier.title_en,
    title_zh: tier.title_zh,
    min: tier.min,
    next: tier.next,
    progress_pct: progress,
    remaining: Math.max(0, tier.next - v),
  };
}

function stableHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const GAME_RE = /\b(game|play|arcade|wrapped|squad|music|quiz|party|fun|club|social|chat|arena|chess|puzzle|sim|trivia|quiz|stream|live|meme)\b|wrapped|arcade|squad|game|play/i;
const CONTENT_RE = /\b(blog|news|docs|wiki|book|read|write|note|notes|journal|craft|story|guide|post|press|mag|media|motif|smith|atelier|gallery|art|design|font|icon|template|directory|list|curated)\b|motif|blog|docs|wiki|book|craft/i;
const TOOL_RE = /\b(tool|studio|compress|compressor|convert|converter|img|image|photo|camera|pdf|calc|edit|editor|maker|gen|ai|dev|api|app|util|redo|file|clip|cut|crop|scan|json|code|analytics|pvuv|dash|metric|check|test|minify|resize|upscale)\b|imgredo|compress|convert|tool|studio|analytics|pvuv/i;

/**
 * Smart building theme inference from level + name/domain semantics.
 * Users can override per site in localStorage via the card `⋯` menu.
 */
export function inferBuildingArchetype(input: {
  site_id: string;
  name?: string;
  domains?: string[];
  level: number;
}): BuildingArchetype {
  if (input.level >= 5) return 'flagship';
  const hay = `${input.name || ''} ${(input.domains || []).join(' ')}`.toLowerCase();
  if (input.level <= 1) return 'starter';
  if (GAME_RE.test(hay)) return 'game';
  if (CONTENT_RE.test(hay)) return 'content';
  if (TOOL_RE.test(hay)) return 'tool';
  // Deterministic visual diversity across sites without explicit keyword matches
  const palette: BuildingArchetype[] = ['tool', 'game', 'content', 'starter'];
  return palette[stableHash(input.site_id || input.name || 'site') % palette.length];
}

/** Score Core Web Vitals on a 0–100 scale using Google's CWV thresholds. */
export function computeVitalsScore(v: {
  lcp_ms?: number | null;
  cls?: number | null;
  inp_ms?: number | null;
  ttfb_ms?: number | null;
}): number | null {
  const parts: number[] = [];

  if (v.lcp_ms != null && Number.isFinite(v.lcp_ms) && v.lcp_ms > 0) {
    const lcp = v.lcp_ms;
    if (lcp <= 2500) parts.push(100);
    else if (lcp <= 4000) parts.push(100 - ((lcp - 2500) / 1500) * 35);
    else parts.push(clamp(65 - ((lcp - 4000) / 4000) * 40, 20, 65));
  }

  if (v.cls != null && Number.isFinite(v.cls) && v.cls >= 0) {
    const cls = v.cls;
    if (cls <= 0.1) parts.push(100);
    else if (cls <= 0.25) parts.push(100 - ((cls - 0.1) / 0.15) * 35);
    else parts.push(clamp(65 - ((cls - 0.25) / 0.35) * 40, 20, 65));
  }

  if (v.inp_ms != null && Number.isFinite(v.inp_ms) && v.inp_ms > 0) {
    const inp = v.inp_ms;
    if (inp <= 200) parts.push(100);
    else if (inp <= 500) parts.push(100 - ((inp - 200) / 300) * 35);
    else parts.push(clamp(65 - ((inp - 500) / 700) * 40, 20, 65));
  }

  if (parts.length === 0 && v.ttfb_ms != null && Number.isFinite(v.ttfb_ms) && v.ttfb_ms > 0) {
    const ttfb = v.ttfb_ms;
    if (ttfb <= 800) parts.push(100);
    else if (ttfb <= 1800) parts.push(100 - ((ttfb - 800) / 1000) * 35);
    else parts.push(clamp(65 - ((ttfb - 1800) / 2200) * 40, 20, 65));
  }

  if (parts.length === 0) return null;
  return Math.round(parts.reduce((a, b) => a + b, 0) / parts.length);
}

export function scoreToGradeLetter(score: number): BusinessGradeLetter {
  if (!Number.isFinite(score)) return '–';
  if (score >= 95) return 'S';
  if (score >= 90) return 'A+';
  if (score >= 82) return 'A';
  if (score >= 70) return 'B';
  if (score >= 55) return 'C';
  return 'D';
}

/**
 * Transparent 4-pillar Business Grade:
 *   - human_quality (weight 0.35): Clean & human traffic share
 *   - ux_health     (weight 0.30): Friction-free UX (rage, dead, quick-back, JS errors, 404s)
 *   - speed_vitals  (weight 0.15): Core Web Vitals (LCP / CLS / INP / TTFB when present)
 *   - engagement    (weight 0.20): Depth, dwell, non-bounce, goals & revenue bonus
 *
 * Missing pillars (e.g. no CWV samples yet) re-normalize across available pillars
 * so sites without optional telemetry are scored fairly.
 */
export function computeBusinessGrade(input: BusinessGradeInput): BusinessGradeResult {
  const pv = Math.max(0, Number(input.pageviews) || 0);
  const uv = Math.max(0, Number(input.visitors) || 0);
  const clean = Math.max(0, Number(input.clean_count) || 0);
  const suspect = Math.max(0, Number(input.suspect_count) || 0);
  const friction = Math.max(0, Number(input.friction_count) || 0);
  const jsErrors = Math.max(0, Number(input.js_errors) || 0);
  const goals = Math.max(0, Number(input.goals_count) || 0);
  const revenue = Math.max(0, Number(input.revenue_total) || 0);

  if (pv === 0 && uv === 0 && friction === 0) {
    return {
      grade: '–',
      score: 0,
      has_data: false,
      sub_scores: {
        human_quality: null,
        ux_health: null,
        speed_vitals: null,
        engagement: null,
      },
    };
  }

  // 1. Human Quality (0–100)
  let humanQuality: number | null = null;
  if (pv > 0) {
    const humanRatio = clamp((clean + suspect) / pv, 0, 1);
    const cleanRatio = clamp(clean / pv, 0, 1);
    humanQuality = Math.round(clamp((humanRatio * 0.8 + cleanRatio * 0.2) * 100, 0, 100));
  }

  // 2. Friction-Free UX (0–100)
  const humanPv = clean + suspect;
  let uxHealth: number | null = null;
  if (humanPv > 0 || friction > 0) {
    const weightedFriction = friction + jsErrors * 0.5;
    const per100 = (weightedFriction / Math.max(humanPv, 12)) * 100;
    let raw = 100 - per100 * 6.5;
    if (friction > 0) raw = Math.min(raw, 96);
    if (jsErrors > 0) raw = Math.min(raw, 92);
    uxHealth = Math.round(clamp(raw, 15, 100));
  }

  // 3. Speed / Web Vitals (0–100, nullable when no CWV samples)
  const speedVitals = computeVitalsScore({
    lcp_ms: input.lcp_ms,
    cls: input.cls,
    inp_ms: input.inp_ms,
    ttfb_ms: input.ttfb_ms,
  });

  // 4. Engagement / Conversion (0–100)
  let engagement: number | null = null;
  if (uv > 0 || humanPv > 0) {
    const ppv = humanPv / Math.max(uv, 1);
    // 1.0 pv/uv -> 66, 1.8 -> 80, 3.0+ -> 94
    const depthScore = clamp(54 + Math.min(ppv, 3.5) * 12, 50, 96);
    const pieces: number[] = [depthScore];

    if (input.bounce_rate != null && Number.isFinite(input.bounce_rate)) {
      // 30% bounce -> 88, 60% bounce -> 70, 90% bounce -> 52
      const bScore = clamp(106 - input.bounce_rate * 60, 42, 98);
      pieces.push(bScore);
    }
    if (input.avg_duration_ms != null && Number.isFinite(input.avg_duration_ms) && input.avg_duration_ms >= 0) {
      const sec = input.avg_duration_ms / 1000;
      const dScore = sec <= 5 ? 50 : sec <= 30 ? 50 + ((sec - 5) / 25) * 28 : sec <= 120 ? 78 + ((sec - 30) / 90) * 17 : 96;
      pieces.push(clamp(dScore, 45, 98));
    }

    let base = pieces.reduce((a, b) => a + b, 0) / pieces.length;
    if (goals > 0) base += Math.min(8, 3 + Math.log10(goals + 1) * 4);
    if (revenue > 0) base += Math.min(8, 4 + Math.log10(revenue + 1) * 2);
    engagement = Math.round(clamp(base, 25, 100));
  }

  const weighted: Array<[number | null, number]> = [
    [humanQuality, 0.35],
    [uxHealth, 0.30],
    [speedVitals, 0.15],
    [engagement, 0.20],
  ];

  let wSum = 0;
  let total = 0;
  for (const [val, w] of weighted) {
    if (val != null) {
      total += val * w;
      wSum += w;
    }
  }
  const composite = wSum > 0 ? Math.round(clamp(total / wSum, 0, 100)) : 0;

  return {
    grade: wSum > 0 ? scoreToGradeLetter(composite) : '–',
    score: composite,
    has_data: wSum > 0,
    sub_scores: {
      human_quality: humanQuality,
      ux_health: uxHealth,
      speed_vitals: speedVitals,
      engagement,
    },
  };
}

/** Weighted street-level business grade across all active sites. */
export function computeStreetGrade(
  sites: ReadonlyArray<{ visitors: number; pageviews: number; grade_score: number; has_data: boolean }>,
): { grade: BusinessGradeLetter; score: number } {
  const active = sites.filter((s) => s.has_data);
  if (active.length === 0) return { grade: '–', score: 0 };
  let weightSum = 0;
  let scoreSum = 0;
  for (const s of active) {
    // Log-dampened traffic weighting so one mega-site doesn't completely drown smaller storefronts
    const w = 1 + Math.log10(Math.max(1, s.visitors || s.pageviews || 1));
    weightSum += w;
    scoreSum += s.grade_score * w;
  }
  const avg = Math.round(clamp(scoreSum / Math.max(weightSum, 1), 0, 100));
  return { grade: scoreToGradeLetter(avg), score: avg };
}
