/**
 * Site Town 2.0 ("站群微缩小镇 2.0") shared domain logic:
 *   - Site traffic levels (Lv.1 – Lv.5) + milestone progress
 *   - 12-archetype zero-cloning building classifier & greedy neighbor anti-cloning pass
 *   - Semantic district affinity (Core / Games / Creative / Content & Finance / Tools)
 *   - Transparent Business Grade (S / A+ / A / B / C / D) & 4 sub-scores
 *
 * Pure, dependency-free TypeScript shared by workers/api, workers/console, and tests.
 */

export type BuildingArchetype =
  | 'flagship'
  | 'arcade'
  | 'racing'
  | 'puzzle'
  | 'chalet'
  | 'cinema'
  | 'music'
  | 'tool'
  | 'gallery'
  | 'bank'
  | 'content'
  | 'starter';

export type DistrictId = 'core' | 'games' | 'creative' | 'content' | 'tools';

export type BusinessGradeLetter = 'S' | 'A+' | 'A' | 'B' | 'C' | 'D' | '–';

export interface BuildingStyleMeta {
  id: BuildingArchetype;
  asset: string;
  label_zh: string;
  label_en: string;
  icon: string;
  district: DistrictId;
  /** Natural image height / width ratio (all sprites are 512px wide) */
  aspect: number;
}

export const BUILDING_STYLES: ReadonlyArray<BuildingArchetype> = [
  'flagship',
  'arcade',
  'racing',
  'puzzle',
  'chalet',
  'cinema',
  'music',
  'gallery',
  'bank',
  'content',
  'tool',
  'starter',
];

export const BUILDING_STYLE_META: Readonly<Record<BuildingArchetype, BuildingStyleMeta>> = {
  flagship: { id: 'flagship', asset: 'building-flagship.webp', label_zh: '旗舰地标', label_en: 'Flagship Tower', icon: '🏛️', district: 'core',     aspect: 731 / 512 },
  arcade:   { id: 'arcade',   asset: 'building-game.webp',     label_zh: '游艺电玩', label_en: 'Arcade Hall',    icon: '🕹️', district: 'games',    aspect: 548 / 512 },
  racing:   { id: 'racing',   asset: 'building-racing.webp',   label_zh: '赛车工坊', label_en: 'Racing Garage',  icon: '🏎️', district: 'games',    aspect: 450 / 512 },
  puzzle:   { id: 'puzzle',   asset: 'building-puzzle.webp',   label_zh: '解谜咖啡', label_en: 'Puzzle Café',    icon: '🧩', district: 'games',    aspect: 602 / 512 },
  chalet:   { id: 'chalet',   asset: 'building-chalet.webp',   label_zh: '雪山木屋', label_en: 'Alpine Chalet',  icon: '🏔️', district: 'content',  aspect: 563 / 512 },
  cinema:   { id: 'cinema',   asset: 'building-cinema.webp',   label_zh: '影像工坊', label_en: 'AI Cinema',      icon: '🎬', district: 'creative', aspect: 500 / 512 },
  music:    { id: 'music',    asset: 'building-music.webp',    label_zh: '音乐录音', label_en: 'Music Studio',   icon: '🎵', district: 'creative', aspect: 506 / 512 },
  gallery:  { id: 'gallery',  asset: 'building-gallery.webp',  label_zh: '像素画廊', label_en: 'Art Gallery',    icon: '🎨', district: 'creative', aspect: 569 / 512 },
  bank:     { id: 'bank',     asset: 'building-bank.webp',     label_zh: '经典银行', label_en: 'Mini Bank',      icon: '🏦', district: 'content',  aspect: 492 / 512 },
  content:  { id: 'content',  asset: 'building-content.webp',  label_zh: '内容书屋', label_en: 'Story Atelier',  icon: '📚', district: 'content',  aspect: 650 / 512 },
  tool:     { id: 'tool',     asset: 'building-tool.webp',     label_zh: '工具工坊', label_en: 'Tool Studio',    icon: '🔧', district: 'tools',    aspect: 627 / 512 },
  starter:  { id: 'starter',  asset: 'building-starter.webp',  label_zh: '轻巧小铺', label_en: 'Starter Kiosk',  icon: '🏪', district: 'tools',    aspect: 535 / 512 },
};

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

export const VALID_ARCHETYPES: ReadonlySet<BuildingArchetype> = new Set(BUILDING_STYLES);

/** Normalize raw/legacy archetype string (e.g. v1 'game' -> 'arcade'). */
export function normalizeArchetype(raw?: string | null): BuildingArchetype | null {
  if (!raw) return null;
  const k = String(raw).trim().toLowerCase();
  if (k === 'game') return 'arcade';
  return VALID_ARCHETYPES.has(k as BuildingArchetype) ? (k as BuildingArchetype) : null;
}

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

/** Subtle architectural scale factor per level (Lv.1 0.94x -> Lv.5 1.16x; Core #1 Flagship 1.18x). */
export function levelScaleFor(level: number, isFlagshipCore = false): number {
  if (isFlagshipCore) return 1.18;
  if (level >= 5) return 1.16;
  if (level === 4) return 1.10;
  if (level === 3) return 1.04;
  if (level === 2) return 0.99;
  return 0.94;
}

export function stableHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Ordered semantic matchers (never collapsed by Lv.1!)
const RACING_RE  = /dragbike|racing|\brace\b|\bcar\b|\bmoto\b|drift|speed/i;
const CHALET_RE  = /selten|alpine|chalet|cabin|vintage|travel|\bhouse\b/i;
const MUSIC_RE   = /\brap\b|rapvideo|music|audio|\bbeat\b|\bsong\b|podcast|sound/i;
const CINEMA_RE  = /video|animate|scene|movie|cinema|\bfilm\b|removebg|removebackground/i;
const PUZZLE_RE  = /word|\bdle\b|dlearena|puzzle|crossword|trivia|quiz|farflung/i;
const GALLERY_RE = /motif|\bart\b|pixel|gallery|design|\bicon\b|\bdraw\b|\bsvg\b|craft/i;
const BANK_RE    = /retire|\bbank\b|finance|money|\bcalc\b|invest|\btax\b|wealth|growth/i;
const CONTENT_RE = /eulogy|\bblog\b|\bnews\b|\bbook\b|story|write|\bdoc\b|docs|wiki|guide/i;
const STARTER_RE = /compress|\bfile\b|\bzip\b|\btiny\b|\bmini\b|starter/i;
const TOOL_RE    = /\bimg\b|imgredo|photo|redo|\bedit\b|\bpdf\b|convert|\btool\b|\bdev\b|\bapi\b|analytics|pvuv/i;
const ARCADE_RE  = /game|\bplay\b|squad|blitz|classroom|arcade|krillion/i;

const NON_FLAGSHIP_STYLES: ReadonlyArray<BuildingArchetype> = [
  'arcade', 'racing', 'puzzle', 'cinema', 'music', 'gallery',
  'bank', 'content', 'chalet', 'tool', 'starter',
];

/**
 * Semantic 12-archetype classifier based on domain & site name (NOT collapsed by Lv.1).
 * Only #1 top flagship (or Lv.5) promotes to `flagship`.
 */
export function inferBuildingArchetype(input: {
  site_id: string;
  name?: string;
  domains?: string[];
  level: number;
  isTopFlagship?: boolean;
}): BuildingArchetype {
  if (input.isTopFlagship || input.level >= 5) return 'flagship';
  return inferSemanticArchetype(input);
}

/** Pure domain/name semantic archetype without flagship promotion (useful for district routing). */
export function inferSemanticArchetype(input: {
  site_id: string;
  name?: string;
  domains?: string[];
}): BuildingArchetype {
  const hay = `${input.name || ''} ${(input.domains || []).join(' ')}`.toLowerCase();
  if (RACING_RE.test(hay)) return 'racing';
  if (CHALET_RE.test(hay)) return 'chalet';
  if (MUSIC_RE.test(hay)) return 'music';
  if (CINEMA_RE.test(hay)) return 'cinema';
  if (PUZZLE_RE.test(hay)) return 'puzzle';
  if (GALLERY_RE.test(hay)) return 'gallery';
  if (BANK_RE.test(hay)) return 'bank';
  if (CONTENT_RE.test(hay)) return 'content';
  if (STARTER_RE.test(hay)) return 'starter';
  if (TOOL_RE.test(hay)) return 'tool';
  if (ARCADE_RE.test(hay)) return 'arcade';
  // Deterministic visual variety across all 11 non-flagship styles
  return NON_FLAGSHIP_STYLES[stableHash(input.site_id || input.name || 'site') % NON_FLAGSHIP_STYLES.length];
}

/** Infer preferred Inner District for a site based on its semantic archetype. */
export function inferDistrictId(input: {
  site_id: string;
  name?: string;
  domains?: string[];
  archetype?: BuildingArchetype | null;
}): DistrictId {
  const arch = (input.archetype && input.archetype !== 'flagship')
    ? input.archetype
    : inferSemanticArchetype(input);
  const meta = BUILDING_STYLE_META[arch];
  return meta && meta.district !== 'core' ? meta.district : 'tools';
}

const DISTRICT_FALLBACK_ORDER: Record<DistrictId, ReadonlyArray<BuildingArchetype>> = {
  core:     ['flagship', 'bank', 'gallery', 'cinema', 'content', 'arcade', 'tool', 'chalet', 'puzzle', 'music', 'racing', 'starter'],
  games:    ['arcade', 'racing', 'puzzle', 'music', 'cinema', 'gallery', 'chalet', 'tool', 'starter', 'content', 'bank'],
  creative: ['cinema', 'music', 'gallery', 'puzzle', 'chalet', 'content', 'tool', 'arcade', 'racing', 'bank', 'starter'],
  content:  ['bank', 'content', 'chalet', 'gallery', 'puzzle', 'music', 'tool', 'cinema', 'starter', 'arcade', 'racing'],
  tools:    ['tool', 'starter', 'bank', 'gallery', 'cinema', 'content', 'chalet', 'puzzle', 'music', 'racing', 'arcade'],
};

export interface AntiCloneLotInput {
  lotId: string;
  siteId: string;
  blockId: string;
  districtId: DistrictId;
  neighborLotIds: ReadonlyArray<string>;
  priority: number;
  preferredStyle: BuildingArchetype;
  manualOverride?: BuildingArchetype | null;
}

/**
 * Greedy Neighbor Anti-Cloning Pass:
 *   - Higher-priority sites (higher traffic) lock their preferred style first.
 *   - Manual user overrides (`localStorage`) are always respected verbatim.
 *   - If an unlocked site's preferred style collides with any already-assigned neighbor
 *     on the same block, deterministically pick the next visually distinct style
 *     (preferring same-district architectural variety first).
 */
export function resolveTownBuildingStyles(
  lots: ReadonlyArray<AntiCloneLotInput>,
): Map<string, BuildingArchetype> {
  const assigned = new Map<string, BuildingArchetype>();
  const byLotId = new Map<string, AntiCloneLotInput>();
  for (const lot of lots) byLotId.set(lot.lotId, lot);

  // 1. Lock manual overrides first so auto-placed neighbors avoid cloning them too
  for (const lot of lots) {
    if (lot.manualOverride && VALID_ARCHETYPES.has(lot.manualOverride)) {
      assigned.set(lot.lotId, lot.manualOverride);
    }
  }

  // 2. Assign unlocked lots in descending priority order (highest traffic wins preferred style)
  const unlocked = lots
    .filter((l) => !assigned.has(l.lotId))
    .sort((a, b) => (b.priority - a.priority) || a.siteId.localeCompare(b.siteId));

  for (const lot of unlocked) {
    const usedByNeighbors = new Set<BuildingArchetype>();
    for (const nId of lot.neighborLotIds) {
      const nb = byLotId.get(nId);
      if (!nb || nb.blockId !== lot.blockId) continue;
      const st = assigned.get(nId);
      if (st) usedByNeighbors.add(st);
    }

    if (!usedByNeighbors.has(lot.preferredStyle)) {
      assigned.set(lot.lotId, lot.preferredStyle);
      continue;
    }

    // Rotate candidate list slightly per site_id so tie-breakers look varied across blocks
    const baseOrder = DISTRICT_FALLBACK_ORDER[lot.districtId] || NON_FLAGSHIP_STYLES;
    const h = stableHash(lot.siteId);
    // Keep the top 3 same-district styles first, then rotate the rest deterministically
    const head = baseOrder.slice(0, 3);
    const tail = baseOrder.slice(3);
    const rot = tail.length ? h % tail.length : 0;
    const candidates = [...head, ...tail.slice(rot), ...tail.slice(0, rot)];

    const pick = candidates.find((c) => !usedByNeighbors.has(c)) || lot.preferredStyle;
    assigned.set(lot.lotId, pick);
  }

  return assigned;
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
    const depthScore = clamp(54 + Math.min(ppv, 3.5) * 12, 50, 96);
    const pieces: number[] = [depthScore];

    if (input.bounce_rate != null && Number.isFinite(input.bounce_rate)) {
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
    const w = 1 + Math.log10(Math.max(1, s.visitors || s.pageviews || 1));
    weightSum += w;
    scoreSum += s.grade_score * w;
  }
  const avg = Math.round(clamp(scoreSum / Math.max(weightSum, 1), 0, 100));
  return { grade: scoreToGradeLetter(avg), score: avg };
}
