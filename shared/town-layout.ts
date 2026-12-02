/**
 * Site Town 2.0 ("站群微缩小镇 2.0") — Future-Proof Procedural Isometric Town Layout.
 *
 * Scales cleanly from 0..150+ sites with mathematical zero-overlap guarantees:
 *   - Ring 0 (Core): Central Octagonal Fountain Plaza (0,0), #1 Flagship Terrace north
 *     of the fountain, and South-West Transit Tram Station.
 *   - Ring 1 (Inner 4 Historic Districts, sites #2..#18):
 *       * 游戏区 (Games & Arcade)       — NW quadrant
 *       * 创意影像区 (Creative & AI)     — NE quadrant
 *       * 内容理财区 (Content & Finance) — SE quadrant
 *       * 效率工具区 (Tools & Utilities) — SW quadrant
 *     Small-Town Trim (N <= 6) shrinks the island snugly around occupied core lots.
 *   - Ring 2, 3, 4... (N >= 19 up to 150+):
 *     Turquoise canal moat + 4 arched cobblestone bridges + concentric modular 2x2
 *     outer expansion districts connected seamlessly to the road waypoint graph.
 *
 * Pure, deterministic TypeScript — zero DOM dependencies.
 */

import {
  inferBuildingArchetype,
  inferDistrictId,
  inferSemanticArchetype,
  levelScaleFor,
  normalizeArchetype,
  resolveTownBuildingStyles,
  type BuildingArchetype,
  type DistrictId,
} from './tycoon';

export const TILE_HALF_W = 46;
export const TILE_HALF_H = 23;

/** Guaranteed minimum center-to-center screen-space distance between any two site lots. */
export const MIN_SITE_LOT_SCREEN_DISTANCE = 132;

export interface IsoPoint {
  u: number;
  v: number;
}

export interface WorldPoint {
  x: number;
  y: number;
}

export function isoToWorld(u: number, v: number): WorldPoint {
  return {
    x: (u - v) * TILE_HALF_W,
    y: (u + v) * TILE_HALF_H,
  };
}

export function worldToIso(x: number, y: number): IsoPoint {
  const a = x / TILE_HALF_W;
  const b = y / TILE_HALF_H;
  return {
    u: (a + b) / 2,
    v: (b - a) / 2,
  };
}

export interface TownSiteInput {
  site_id: string;
  name: string;
  domains?: string[];
  visitors?: number;
  pageviews?: number;
  grade_score?: number;
  level?: number;
  archetype_default?: BuildingArchetype | string | null;
  manualOverride?: BuildingArchetype | string | null;
}

export interface PlacedLot {
  lotId: string;
  siteId: string;
  siteName: string;
  rank: number; // 1-based rank by business priority
  ring: number; // 0 = core flagship, 1 = inner historic districts, 2+ = outer expansion
  districtId: string;
  semanticDistrict: DistrictId;
  blockId: string;
  u: number;
  v: number;
  x: number;
  y: number;
  depth: number; // u + v for back-to-front painter sorting
  scale: number;
  style: BuildingArchetype;
  isFlagshipCore: boolean;
  isManualStyle: boolean;
  roadNodeId: string;
  doorAnchor: IsoPoint & WorldPoint;
  neighborLotIds: string[];
}

export interface TownLandmark {
  id: 'fountain' | 'station';
  asset: 'landmark-fountain.webp' | 'landmark-station.webp';
  u: number;
  v: number;
  x: number;
  y: number;
  depth: number;
  width: number;
  roadNodeId: string;
}

export interface IsoRect {
  uMin: number;
  uMax: number;
  vMin: number;
  vMax: number;
}

export interface TownDistrictMeta {
  id: string;
  label_zh: string;
  label_en: string;
  ring: number;
  siteCount: number;
  siteIds: string[];
  centerU: number;
  centerV: number;
  centerX: number;
  centerY: number;
  bounds: { minX: number; maxX: number; minY: number; maxY: number };
}

export interface RoadNode {
  id: string;
  u: number;
  v: number;
  x: number;
  y: number;
  kind: 'center' | 'junction' | 'bridge' | 'door' | 'tram';
  neighbors: string[];
}

export interface RoadSegment {
  from: string;
  to: string;
  u1: number;
  v1: number;
  u2: number;
  v2: number;
  width: number;
  kind: 'avenue' | 'ring' | 'bridge' | 'plaza' | 'driveway';
}

export interface CrosswalkMark {
  u: number;
  v: number;
  axis: 'u' | 'v';
}

export interface CanalBridge {
  id: string;
  u1: number;
  v1: number;
  u2: number;
  v2: number;
  axis: 'u' | 'v';
}

export interface DecorativeProp {
  kind: 'tree-round' | 'tree-pine' | 'lamp' | 'flower';
  u: number;
  v: number;
  x: number;
  y: number;
  depth: number;
  scale: number;
  seed: number;
}

export interface OuterBlockPatch {
  blockId: string;
  districtId: string;
  ring: number;
  bu: number;
  bv: number;
  rect: IsoRect;
}

export interface TownLayout {
  siteCount: number;
  maxRing: number;
  isSmallTownTrim: boolean;
  hasCanal: boolean;
  innerIsland: IsoRect;
  canalOuter: IsoRect | null;
  outerBlocks: OuterBlockPatch[];
  lots: PlacedLot[];
  lotBySiteId: Record<string, PlacedLot>;
  landmarks: TownLandmark[];
  districts: TownDistrictMeta[];
  roadNodes: Record<string, RoadNode>;
  roadSegments: RoadSegment[];
  crosswalks: CrosswalkMark[];
  bridges: CanalBridge[];
  tramNodeId: string;
  props: DecorativeProp[];
  contentBounds: { minX: number; maxX: number; minY: number; maxY: number; width: number; height: number };
  worldBounds: { minX: number; maxX: number; minY: number; maxY: number; width: number; height: number };
}

// ---------------------------------------------------------------------------
// Inner Town Lot Blueprint (Ring 0 + Ring 1 = 18 iconic lots)
// ---------------------------------------------------------------------------

interface LotTemplate {
  lotId: string;
  ring: number;
  districtId: string;
  semanticDistrict: DistrictId;
  blockId: string;
  u: number;
  v: number;
  isFlagshipCore?: boolean;
  smallTownOk?: boolean;
  roadAnchor: IsoPoint;
  roadAxis: 'u' | 'v' | 'center';
  neighbors: string[];
}

const A = 2.55;
const S = 3.05;

const INNER_LOT_TEMPLATES: ReadonlyArray<LotTemplate> = [
  // Ring 0 Core Flagship (#1 site, directly North of Central Fountain)
  {
    lotId: 'core-0', ring: 0, districtId: 'core', semanticDistrict: 'core', blockId: 'block-core',
    u: -2.80, v: -2.80, isFlagshipCore: true, smallTownOk: true,
    roadAnchor: { u: -1.1, v: -1.1 }, roadAxis: 'center', neighbors: [],
  },

  // Ring 1 — Games & Arcade (NW quadrant, 5 lots)
  {
    lotId: 'games-0', ring: 1, districtId: 'games', semanticDistrict: 'games', blockId: 'block-games',
    u: -A, v: A, smallTownOk: true,
    roadAnchor: { u: -A, v: 0 }, roadAxis: 'u', neighbors: ['games-2'],
  },
  {
    lotId: 'games-1', ring: 1, districtId: 'games', semanticDistrict: 'games', blockId: 'block-games',
    u: -(A + S), v: -A, smallTownOk: true,
    roadAnchor: { u: -(A + S), v: 0 }, roadAxis: 'u', neighbors: ['games-2'],
  },
  {
    lotId: 'games-2', ring: 1, districtId: 'games', semanticDistrict: 'games', blockId: 'block-games',
    u: -(A + S), v: A, smallTownOk: true,
    roadAnchor: { u: -(A + S), v: 0 }, roadAxis: 'u', neighbors: ['games-0', 'games-1', 'games-3', 'games-4'],
  },
  {
    lotId: 'games-3', ring: 1, districtId: 'games', semanticDistrict: 'games', blockId: 'block-games',
    u: -(A + 2 * S), v: A, smallTownOk: false,
    roadAnchor: { u: -(A + 2 * S), v: 0 }, roadAxis: 'u', neighbors: ['games-2', 'games-4'],
  },
  {
    lotId: 'games-4', ring: 1, districtId: 'games', semanticDistrict: 'games', blockId: 'block-games',
    u: -(A + S), v: A + S, smallTownOk: false,
    roadAnchor: { u: -(A + S), v: 0 }, roadAxis: 'u', neighbors: ['games-2', 'games-3'],
  },

  // Ring 1 — Creative & AI Studio (NE quadrant, 5 lots — mirror of Games)
  {
    lotId: 'creative-0', ring: 1, districtId: 'creative', semanticDistrict: 'creative', blockId: 'block-creative',
    u: A, v: -A, smallTownOk: true,
    roadAnchor: { u: 0, v: -A }, roadAxis: 'v', neighbors: ['creative-2'],
  },
  {
    lotId: 'creative-1', ring: 1, districtId: 'creative', semanticDistrict: 'creative', blockId: 'block-creative',
    u: -A, v: -(A + S), smallTownOk: true,
    roadAnchor: { u: 0, v: -(A + S) }, roadAxis: 'v', neighbors: ['creative-2'],
  },
  {
    lotId: 'creative-2', ring: 1, districtId: 'creative', semanticDistrict: 'creative', blockId: 'block-creative',
    u: A, v: -(A + S), smallTownOk: true,
    roadAnchor: { u: 0, v: -(A + S) }, roadAxis: 'v', neighbors: ['creative-0', 'creative-1', 'creative-3', 'creative-4'],
  },
  {
    lotId: 'creative-3', ring: 1, districtId: 'creative', semanticDistrict: 'creative', blockId: 'block-creative',
    u: A, v: -(A + 2 * S), smallTownOk: false,
    roadAnchor: { u: 0, v: -(A + 2 * S) }, roadAxis: 'v', neighbors: ['creative-2', 'creative-4'],
  },
  {
    lotId: 'creative-4', ring: 1, districtId: 'creative', semanticDistrict: 'creative', blockId: 'block-creative',
    u: A + S, v: -(A + S), smallTownOk: false,
    roadAnchor: { u: 0, v: -(A + S) }, roadAxis: 'v', neighbors: ['creative-2', 'creative-3'],
  },

  // Ring 1 — Content & Finance (SE quadrant, 4 lots)
  {
    lotId: 'content-0', ring: 1, districtId: 'content', semanticDistrict: 'content', blockId: 'block-content',
    u: A + S, v: -A, smallTownOk: true,
    roadAnchor: { u: A + S, v: 0 }, roadAxis: 'u', neighbors: ['content-1', 'content-2'],
  },
  {
    lotId: 'content-1', ring: 1, districtId: 'content', semanticDistrict: 'content', blockId: 'block-content',
    u: A + S, v: A, smallTownOk: true,
    roadAnchor: { u: A + S, v: 0 }, roadAxis: 'u', neighbors: ['content-0', 'content-3'],
  },
  {
    lotId: 'content-2', ring: 1, districtId: 'content', semanticDistrict: 'content', blockId: 'block-content',
    u: A + 2 * S, v: -A, smallTownOk: false,
    roadAnchor: { u: A + 2 * S, v: 0 }, roadAxis: 'u', neighbors: ['content-0', 'content-3'],
  },
  {
    lotId: 'content-3', ring: 1, districtId: 'content', semanticDistrict: 'content', blockId: 'block-content',
    u: A + S, v: A + S, smallTownOk: false,
    roadAnchor: { u: A + S, v: 0 }, roadAxis: 'u', neighbors: ['content-1', 'content-2'],
  },

  // Ring 1 — Tools & Utilities (SW quadrant, 3 lots + Tram Station)
  {
    lotId: 'tools-0', ring: 1, districtId: 'tools', semanticDistrict: 'tools', blockId: 'block-tools',
    u: -A, v: A + S, smallTownOk: true,
    roadAnchor: { u: 0, v: A + S }, roadAxis: 'v', neighbors: ['tools-1', 'tools-2'],
  },
  {
    lotId: 'tools-1', ring: 1, districtId: 'tools', semanticDistrict: 'tools', blockId: 'block-tools',
    u: A, v: A + S, smallTownOk: false, // reserved for compact Tram Station when N <= 6
    roadAnchor: { u: 0, v: A + S }, roadAxis: 'v', neighbors: ['tools-0'],
  },
  {
    lotId: 'tools-2', ring: 1, districtId: 'tools', semanticDistrict: 'tools', blockId: 'block-tools',
    u: -A, v: A + 2 * S, smallTownOk: false,
    roadAnchor: { u: 0, v: A + 2 * S }, roadAxis: 'v', neighbors: ['tools-0'],
  },
];

const INNER_DISTRICT_LABELS: Record<string, { zh: string; en: string }> = {
  core:     { zh: '核心地标', en: 'Town Core' },
  games:    { zh: '游戏区',   en: 'Games & Arcade' },
  creative: { zh: '创意区',   en: 'Creative & AI' },
  content:  { zh: '内容理财区', en: 'Content & Finance' },
  tools:    { zh: '工具区',   en: 'Tools & Utilities' },
};

const INNER_OVERFLOW_RING_ORDER: Record<DistrictId, DistrictId[]> = {
  core:     ['games', 'creative', 'content', 'tools'],
  games:    ['games', 'tools', 'content', 'creative'],
  creative: ['creative', 'content', 'games', 'tools'],
  content:  ['content', 'creative', 'tools', 'games'],
  tools:    ['tools', 'games', 'content', 'creative'],
};

// ---------------------------------------------------------------------------
// Outer Ring Modular Expansion Formula (Ring 2, 3, 4... up to 150+ sites)
// ---------------------------------------------------------------------------

const INNER_ISLAND_HALF = 10.6;
const CANAL_OUTER_HALF = 13.4;
const OUTER_RING2_CENTER = 19.2;
const OUTER_BAND_STEP = 10.2;
const OUTER_CELL_HALF = 4.0;
const OUTER_LOT_OFFSET = 1.85; // 2x2 internal stride = 3.70 tiles (>190px separation!)

function bandCenter(b: number): number {
  const abs = Math.abs(b);
  const sgn = b < 0 ? -1 : 1;
  if (abs === 1) return sgn * 5.7;
  return sgn * (OUTER_RING2_CENTER + (abs - 2) * OUTER_BAND_STEP);
}

function bandAvenueEdge(b: number): number {
  // Inner edge avenue coordinate separating this outer cell from the next inward ring
  const abs = Math.abs(b);
  const sgn = b < 0 ? -1 : 1;
  if (abs <= 1) return 0;
  return sgn * (OUTER_RING2_CENTER + (abs - 2) * OUTER_BAND_STEP - (OUTER_CELL_HALF + 0.9));
}

interface OuterCellSpec {
  bu: number;
  bv: number;
  ring: number;
  dir: 'e' | 'n' | 'w' | 's';
  districtId: string;
  label_zh: string;
  label_en: string;
  cu: number;
  cv: number;
  blockId: string;
  priorityOrder: number;
}

function outerDistrictMeta(ring: number, dir: 'e' | 'n' | 'w' | 's'): { id: string; zh: string; en: string } {
  const dirIndex = { e: 0, n: 1, w: 2, s: 3 }[dir];
  if (ring === 2) {
    const names = {
      e: { zh: '外扩东区', en: 'East Suburb' },
      n: { zh: '外扩北区', en: 'North Suburb' },
      w: { zh: '外扩西区', en: 'West Suburb' },
      s: { zh: '外扩南区', en: 'South Suburb' },
    }[dir];
    return { id: `ext-r2-${dir}`, zh: names.zh, en: names.en };
  }
  const num = 5 + (ring - 3) * 4 + dirIndex;
  return { id: `ext-r${ring}-${dir}`, zh: `新区 #${num}`, en: `District #${num}` };
}

function generateOuterCellsForRing(ring: number): OuterCellSpec[] {
  const vals: number[] = [];
  for (let k = -ring; k <= ring; k++) {
    if (k !== 0) vals.push(k);
  }
  const byDir: Record<'e' | 'n' | 'w' | 's', OuterCellSpec[]> = { e: [], n: [], w: [], s: [] };
  for (const bu of vals) {
    for (const bv of vals) {
      if (Math.max(Math.abs(bu), Math.abs(bv)) !== ring) continue;
      // Map (bu, bv) quadrant to true screen compass:
      // East (+x): bu > 0, bv < 0
      // North (-y): bu < 0, bv < 0
      // West (-x): bu < 0, bv > 0
      // South (+y): bu > 0, bv > 0
      const dir: 'e' | 'n' | 'w' | 's' =
        bu > 0 && bv < 0 ? 'e'
        : bu < 0 && bv < 0 ? 'n'
        : bu < 0 && bv > 0 ? 'w'
        : 's';
      const meta = outerDistrictMeta(ring, dir);
      const cu = bandCenter(bu);
      const cv = bandCenter(bv);
      // Sort cells within each quadrant closest to bridges/center first
      const distMetric = Math.abs(bu) + Math.abs(bv) + (Math.abs(Math.abs(bu) - Math.abs(bv)) === 0 ? 0.5 : 0);
      byDir[dir].push({
        bu, bv, ring, dir,
        districtId: meta.id,
        label_zh: meta.zh,
        label_en: meta.en,
        cu, cv,
        blockId: `outer_${bu}_${bv}`,
        priorityOrder: distMetric,
      });
    }
  }
  for (const d of ['e', 'n', 'w', 's'] as const) {
    byDir[d].sort((a, b) => (a.priorityOrder - b.priorityOrder) || (Math.abs(a.cu) - Math.abs(b.cu)) || (Math.abs(a.cv) - Math.abs(b.cv)));
  }

  // Interleave East -> North -> West -> South so expansion grows symmetrically around all 4 bridges
  const ordered: OuterCellSpec[] = [];
  const maxLen = Math.max(byDir.e.length, byDir.n.length, byDir.w.length, byDir.s.length);
  for (let i = 0; i < maxLen; i++) {
    for (const d of ['e', 'n', 'w', 's'] as const) {
      if (byDir[d][i]) ordered.push(byDir[d][i]);
    }
  }
  return ordered;
}

function buildOuterCellLots(cell: OuterCellSpec): LotTemplate[] {
  const { cu, cv, blockId, districtId, ring, bu, bv } = cell;
  const sgnU = bu < 0 ? -1 : 1;
  const sgnV = bv < 0 ? -1 : 1;
  // 4 corners in 2x2 ordered closest-to-origin first
  const offsets: Array<[number, number, string]> = [
    [-sgnU * OUTER_LOT_OFFSET, -sgnV * OUTER_LOT_OFFSET, '0'],
    [ sgnU * OUTER_LOT_OFFSET, -sgnV * OUTER_LOT_OFFSET, '1'],
    [-sgnU * OUTER_LOT_OFFSET,  sgnV * OUTER_LOT_OFFSET, '2'],
    [ sgnU * OUTER_LOT_OFFSET,  sgnV * OUTER_LOT_OFFSET, '3'],
  ];
  const ids = offsets.map((o) => `${blockId}_${o[2]}`);
  const adjMap: Record<number, number[]> = { 0: [1, 2], 1: [0, 3], 2: [0, 3], 3: [1, 2] };

  // Connect outer cell lots to the ring boulevard just inside this ring
  const attachOnU = Math.abs(bu) >= Math.abs(bv);
  const roadCoord = attachOnU ? bandAvenueEdge(bu) : bandAvenueEdge(bv);

  const semByDir: Record<'e' | 'n' | 'w' | 's', DistrictId> = {
    e: 'creative', n: 'games', w: 'tools', s: 'content',
  };

  return offsets.map(([du, dv], idx) => {
    const u = cu + du;
    const v = cv + dv;
    return {
      lotId: ids[idx],
      ring,
      districtId,
      semanticDistrict: semByDir[cell.dir],
      blockId,
      u,
      v,
      roadAnchor: attachOnU ? { u: roadCoord, v } : { u, v: roadCoord },
      roadAxis: attachOnU ? 'v' : 'u',
      neighbors: adjMap[idx].map((j) => ids[j]),
    };
  });
}

// ---------------------------------------------------------------------------
// Road Graph Builder
// ---------------------------------------------------------------------------

class RoadGraphBuilder {
  nodes: Record<string, RoadNode> = {};
  segments: RoadSegment[] = [];
  private segKeys = new Set<string>();

  addNode(id: string, u: number, v: number, kind: RoadNode['kind']): RoadNode {
    const existing = this.nodes[id];
    if (existing) return existing;
    const w = isoToWorld(u, v);
    const node: RoadNode = { id, u, v, x: w.x, y: w.y, kind, neighbors: [] };
    this.nodes[id] = node;
    return node;
  }

  connect(aId: string, bId: string, width: number, kind: RoadSegment['kind']): void {
    if (aId === bId) return;
    const a = this.nodes[aId];
    const b = this.nodes[bId];
    if (!a || !b) return;
    const key = aId < bId ? `${aId}|${bId}` : `${bId}|${aId}`;
    if (this.segKeys.has(key)) return;
    this.segKeys.add(key);
    a.neighbors.push(bId);
    b.neighbors.push(aId);
    this.segments.push({
      from: aId, to: bId,
      u1: a.u, v1: a.v, u2: b.u, v2: b.v,
      width, kind,
    });
  }
}

/** Deterministic shortest-path waypoint lookup along roads for animated clay pedestrians. */
export function findRoadPath(
  layout: Pick<TownLayout, 'roadNodes'>,
  fromNodeId: string,
  toNodeId: string,
): Array<IsoPoint & WorldPoint> {
  const nodes = layout.roadNodes;
  if (!nodes[fromNodeId] || !nodes[toNodeId]) return [];
  if (fromNodeId === toNodeId) {
    const n = nodes[fromNodeId];
    return [{ u: n.u, v: n.v, x: n.x, y: n.y }];
  }
  const prev = new Map<string, string | null>();
  const queue: string[] = [fromNodeId];
  prev.set(fromNodeId, null);

  let qi = 0;
  while (qi < queue.length) {
    const cur = queue[qi++];
    if (cur === toNodeId) break;
    const node = nodes[cur];
    if (!node) continue;
    for (const nxt of node.neighbors) {
      if (!prev.has(nxt)) {
        prev.set(nxt, cur);
        queue.push(nxt);
      }
    }
  }

  if (!prev.has(toNodeId)) return [];
  const path: Array<IsoPoint & WorldPoint> = [];
  let cur: string | null = toNodeId;
  while (cur) {
    const n = nodes[cur];
    if (n) path.push({ u: n.u, v: n.v, x: n.x, y: n.y });
    cur = prev.get(cur) ?? null;
  }
  path.reverse();
  return path;
}

// ---------------------------------------------------------------------------
// Main Procedural Town Layout Engine
// ---------------------------------------------------------------------------

function priorityScore(s: TownSiteInput): number {
  const uv = Number(s.visitors) || 0;
  const pv = Number(s.pageviews) || 0;
  const gs = Number(s.grade_score) || 0;
  return uv * 1000 + pv * 10 + gs * 0.1;
}

export function computeTownLayout(sites: ReadonlyArray<TownSiteInput>): TownLayout {
  const count = sites.length;
  const isSmallTownTrim = count <= 6;

  // Sort sites by business score / visitors so highest-traffic flagship occupies Ring 0 & prime inner lots
  const ranked = sites
    .map((s) => ({
      site: s,
      score: priorityScore(s),
      semanticStyle: inferSemanticArchetype({ site_id: s.site_id, name: s.name, domains: s.domains }),
    }))
    .sort((a, b) => (b.score - a.score) || a.site.name.localeCompare(b.site.name) || a.site.site_id.localeCompare(b.site.site_id));

  // Partition available templates
  const flagshipTpl = INNER_LOT_TEMPLATES[0];
  const innerTemplates = INNER_LOT_TEMPLATES.slice(1).filter((t) => !isSmallTownTrim || t.smallTownOk !== false);

  const freeInnerByDistrict: Record<DistrictId, LotTemplate[]> = {
    core: [],
    games: [],
    creative: [],
    content: [],
    tools: [],
  };
  for (const tpl of innerTemplates) {
    freeInnerByDistrict[tpl.semanticDistrict].push(tpl);
  }

  // Track chosen site -> template assignments
  interface RawAssignment {
    site: TownSiteInput;
    rank: number;
    score: number;
    tpl: LotTemplate;
    preferredStyle: BuildingArchetype;
    manualOverride: BuildingArchetype | null;
  }

  const assignments: RawAssignment[] = [];
  const overflowSites: Array<{ site: TownSiteInput; rank: number; score: number; semanticStyle: BuildingArchetype }> = [];

  for (let i = 0; i < ranked.length; i++) {
    const item = ranked[i];
    const rank = i + 1;
    const isTopFlagship = rank === 1 && (count === 1 || (Number(item.site.visitors) || 0) > 0 || (Number(item.site.level) || 1) >= 5);
    const manual = normalizeArchetype(item.site.manualOverride);

    if (rank === 1) {
      const preferred: BuildingArchetype = isTopFlagship
        ? 'flagship'
        : inferBuildingArchetype({
            site_id: item.site.site_id,
            name: item.site.name,
            domains: item.site.domains,
            level: Number(item.site.level) || 1,
            isTopFlagship: count > 1,
          });
      assignments.push({
        site: item.site,
        rank,
        score: item.score,
        tpl: flagshipTpl,
        preferredStyle: preferred,
        manualOverride: manual,
      });
      continue;
    }

    const wantDistrict = inferDistrictId({
      site_id: item.site.site_id,
      name: item.site.name,
      domains: item.site.domains,
      archetype: item.semanticStyle,
    });

    // Try preferred inner district first, then adjacent inner districts before overflowing to Ring 2
    let picked: LotTemplate | null = null;
    for (const d of INNER_OVERFLOW_RING_ORDER[wantDistrict]) {
      const pool = freeInnerByDistrict[d];
      if (pool && pool.length > 0) {
        picked = pool.shift()!;
        break;
      }
    }

    if (picked) {
      const preferred = inferBuildingArchetype({
        site_id: item.site.site_id,
        name: item.site.name,
        domains: item.site.domains,
        level: Number(item.site.level) || 1,
        isTopFlagship: false,
      });
      assignments.push({
        site: item.site,
        rank,
        score: item.score,
        tpl: picked,
        preferredStyle: preferred,
        manualOverride: manual,
      });
    } else {
      overflowSites.push({ site: item.site, rank, score: item.score, semanticStyle: item.semanticStyle });
    }
  }

  // Materialize outer rings (Ring 2, 3, 4...) ONLY as needed for N >= 19
  const activeOuterCells: OuterCellSpec[] = [];
  const outerDistrictLabelMap = new Map<string, { zh: string; en: string; ring: number }>();
  let maxRing = count === 0 ? 0 : 1;

  if (overflowSites.length > 0) {
    let ring = 2;
    let remaining = overflowSites.slice();
    while (remaining.length > 0) {
      const cells = generateOuterCellsForRing(ring);
      for (const cell of cells) {
        if (remaining.length === 0) break;
        const cellLots = buildOuterCellLots(cell);
        activeOuterCells.push(cell);
        outerDistrictLabelMap.set(cell.districtId, { zh: cell.label_zh, en: cell.label_en, ring });
        maxRing = Math.max(maxRing, ring);

        for (const tpl of cellLots) {
          if (remaining.length === 0) break;
          const next = remaining.shift()!;
          const manual = normalizeArchetype(next.site.manualOverride);
          const preferred = inferBuildingArchetype({
            site_id: next.site.site_id,
            name: next.site.name,
            domains: next.site.domains,
            level: Number(next.site.level) || 1,
            isTopFlagship: false,
          });
          assignments.push({
            site: next.site,
            rank: next.rank,
            score: next.score,
            tpl,
            preferredStyle: preferred,
            manualOverride: manual,
          });
        }
      }
      ring++;
    }
  }

  // Greedy Neighbor Anti-Cloning Pass across all lots
  const styleMap = resolveTownBuildingStyles(
    assignments.map((a) => ({
      lotId: a.tpl.lotId,
      siteId: a.site.site_id,
      blockId: a.tpl.blockId,
      districtId: a.tpl.semanticDistrict,
      neighborLotIds: a.tpl.neighbors,
      priority: a.score + (10000 - a.rank),
      preferredStyle: a.preferredStyle,
      manualOverride: a.manualOverride,
    })),
  );

  // Landmarks: Central Fountain (0, 0) + South-West Transit Tram Station
  const stationPos: IsoPoint = isSmallTownTrim ? { u: A, v: A + S } : { u: A, v: A + 2 * S };
  const fountainW = isoToWorld(0, 0);
  const stationW = isoToWorld(stationPos.u, stationPos.v);

  const landmarks: TownLandmark[] = [
    {
      id: 'fountain',
      asset: 'landmark-fountain.webp',
      u: 0, v: 0, x: fountainW.x, y: fountainW.y, depth: 0,
      width: 142,
      roadNodeId: 'center',
    },
    {
      id: 'station',
      asset: 'landmark-station.webp',
      u: stationPos.u, v: stationPos.v, x: stationW.x, y: stationW.y,
      depth: stationPos.u + stationPos.v,
      width: 142,
      roadNodeId: 'tram-stop',
    },
  ];

  // Inner Island perimeter (tight Small-Town Trim for N <= 6, full iconic island for N >= 7)
  let innerIsland: IsoRect;
  if (isSmallTownTrim) {
    let uMin = -4.8;
    let uMax = 4.6;
    let vMin = -4.8;
    let vMax = stationPos.v + 2.2;
    for (const a of assignments) {
      uMin = Math.min(uMin, a.tpl.u - 2.3);
      uMax = Math.max(uMax, a.tpl.u + 2.3);
      vMin = Math.min(vMin, a.tpl.v - 2.3);
      vMax = Math.max(vMax, a.tpl.v + 2.3);
    }
    innerIsland = {
      uMin: Math.max(-INNER_ISLAND_HALF, Math.round(uMin * 10) / 10),
      uMax: Math.min(INNER_ISLAND_HALF, Math.round(uMax * 10) / 10),
      vMin: Math.max(-INNER_ISLAND_HALF, Math.round(vMin * 10) / 10),
      vMax: Math.min(INNER_ISLAND_HALF, Math.round(vMax * 10) / 10),
    };
  } else {
    innerIsland = {
      uMin: -INNER_ISLAND_HALF,
      uMax: INNER_ISLAND_HALF,
      vMin: -INNER_ISLAND_HALF,
      vMax: INNER_ISLAND_HALF,
    };
  }

  const hasCanal = maxRing >= 2;
  const canalOuter: IsoRect | null = hasCanal
    ? { uMin: -CANAL_OUTER_HALF, uMax: CANAL_OUTER_HALF, vMin: -CANAL_OUTER_HALF, vMax: CANAL_OUTER_HALF }
    : null;

  const outerBlocks: OuterBlockPatch[] = activeOuterCells.map((cell) => ({
    blockId: cell.blockId,
    districtId: cell.districtId,
    ring: cell.ring,
    bu: cell.bu,
    bv: cell.bv,
    rect: {
      uMin: cell.cu - OUTER_CELL_HALF,
      uMax: cell.cu + OUTER_CELL_HALF,
      vMin: cell.cv - OUTER_CELL_HALF,
      vMax: cell.cv + OUTER_CELL_HALF,
    },
  }));

  // -------------------------------------------------------------------------
  // Build Connected Road Waypoint Graph (Inner Cross + Bridges + Outer Rings)
  // -------------------------------------------------------------------------
  const rg = new RoadGraphBuilder();
  rg.addNode('center', 0, 0, 'center');

  // Main Cross Avenues on Inner Island
  const innerRoadU = [innerIsland.uMin + 0.5, -(A + 2 * S), -(A + S), -A, 0, A, A + S, A + 2 * S, innerIsland.uMax - 0.5]
    .filter((x) => x >= innerIsland.uMin + 0.4 && x <= innerIsland.uMax - 0.4);
  const innerRoadV = [innerIsland.vMin + 0.5, -(A + 2 * S), -(A + S), -A, 0, A, A + S, A + 2 * S, innerIsland.vMax - 0.5]
    .filter((x) => x >= innerIsland.vMin + 0.4 && x <= innerIsland.vMax - 0.4);

  const uniqSorted = (arr: number[]) => {
    const s = [...arr].sort((a, b) => a - b);
    const out: number[] = [];
    for (const v of s) {
      if (out.length === 0 || Math.abs(v - out[out.length - 1]) > 0.15) out.push(Math.round(v * 100) / 100);
    }
    return out;
  };

  const uStops = uniqSorted(innerRoadU);
  const vStops = uniqSorted(innerRoadV);

  const axisUId = (u: number) => (Math.abs(u) < 0.05 ? 'center' : `av_u_${u.toFixed(2)}`);
  const axisVId = (v: number) => (Math.abs(v) < 0.05 ? 'center' : `av_v_${v.toFixed(2)}`);

  for (let i = 0; i < uStops.length; i++) {
    const u = uStops[i];
    rg.addNode(axisUId(u), u, 0, Math.abs(u) < 0.05 ? 'center' : 'junction');
    if (i > 0) rg.connect(axisUId(uStops[i - 1]), axisUId(u), 1.4, 'avenue');
  }
  for (let i = 0; i < vStops.length; i++) {
    const v = vStops[i];
    rg.addNode(axisVId(v), 0, v, Math.abs(v) < 0.05 ? 'center' : 'junction');
    if (i > 0) rg.connect(axisVId(vStops[i - 1]), axisVId(v), 1.4, 'avenue');
  }

  // Tram Station boarding node right on the SW avenue
  const tramStopV = stationPos.v;
  rg.addNode('tram-stop', 0, tramStopV, 'tram');
  // Insert tram-stop onto v-axis cleanly
  const nearestV = vStops.reduce((best, cur) => (Math.abs(cur - tramStopV) < Math.abs(best - tramStopV) ? cur : best), 0);
  rg.connect('tram-stop', axisVId(nearestV), 1.35, 'avenue');

  // Crosswalks around Central Fountain Plaza
  const crosswalks: CrosswalkMark[] = [
    { u: -1.65, v: 0, axis: 'u' },
    { u:  1.65, v: 0, axis: 'u' },
    { u: 0, v: -1.65, axis: 'v' },
    { u: 0, v:  1.65, axis: 'v' },
  ];

  // Bridges & Outer Ring Boulevards when Ring >= 2
  const bridges: CanalBridge[] = [];
  if (hasCanal) {
    const bInner = INNER_ISLAND_HALF - 0.5;
    const bOuter = OUTER_RING2_CENTER - (OUTER_CELL_HALF + 0.9); // 14.3
    const bridgeSpecs: Array<{ id: string; axis: 'u' | 'v'; u1: number; v1: number; u2: number; v2: number; innerNode: string }> = [
      { id: 'bridge-nw', axis: 'u', u1: -bInner, v1: 0, u2: -bOuter, v2: 0, innerNode: axisUId(uStops[0]) },
      { id: 'bridge-se', axis: 'u', u1:  bInner, v1: 0, u2:  bOuter, v2: 0, innerNode: axisUId(uStops[uStops.length - 1]) },
      { id: 'bridge-ne', axis: 'v', u1: 0, v1: -bInner, u2: 0, v2: -bOuter, innerNode: axisVId(vStops[0]) },
      { id: 'bridge-sw', axis: 'v', u1: 0, v1:  bInner, u2: 0, v2:  bOuter, innerNode: axisVId(vStops[vStops.length - 1]) },
    ];
    for (const br of bridgeSpecs) {
      bridges.push({ id: br.id, axis: br.axis, u1: br.u1, v1: br.v1, u2: br.u2, v2: br.v2 });
      const nIn = `${br.id}_in`;
      const nOut = `${br.id}_out`;
      rg.addNode(nIn, br.u1, br.v1, 'bridge');
      rg.addNode(nOut, br.u2, br.v2, 'bridge');
      rg.connect(br.innerNode, nIn, 1.4, 'avenue');
      rg.connect(nIn, nOut, 1.45, 'bridge');
    }

    // Build ring road loops for each active outer ring (Ring 2 .. maxRing)
    for (let r = 2; r <= maxRing; r++) {
      const edge = OUTER_RING2_CENTER + (r - 2) * OUTER_BAND_STEP - (OUTER_CELL_HALF + 0.9);
      const nN = `r${r}_n`;
      const nS = `r${r}_s`;
      const nW = `r${r}_w`;
      const nE = `r${r}_e`;
      const cNW = `r${r}_cnw`;
      const cNE = `r${r}_cne`;
      const cSE = `r${r}_cse`;
      const cSW = `r${r}_csw`;

      rg.addNode(nW, -edge, 0, 'junction');
      rg.addNode(nE,  edge, 0, 'junction');
      rg.addNode(nN, 0, -edge, 'junction');
      rg.addNode(nS, 0,  edge, 'junction');
      rg.addNode(cNW, -edge, -edge, 'junction');
      rg.addNode(cNE,  edge, -edge, 'junction');
      rg.addNode(cSE,  edge,  edge, 'junction');
      rg.addNode(cSW, -edge,  edge, 'junction');

      // Loop around the ring
      rg.connect(nW, cNW, 1.25, 'ring');
      rg.connect(cNW, nN, 1.25, 'ring');
      rg.connect(nN, cNE, 1.25, 'ring');
      rg.connect(cNE, nE, 1.25, 'ring');
      rg.connect(nE, cSE, 1.25, 'ring');
      rg.connect(cSE, nS, 1.25, 'ring');
      rg.connect(nS, cSW, 1.25, 'ring');
      rg.connect(cSW, nW, 1.25, 'ring');

      if (r === 2) {
        rg.connect('bridge-nw_out', nW, 1.35, 'avenue');
        rg.connect('bridge-se_out', nE, 1.35, 'avenue');
        rg.connect('bridge-ne_out', nN, 1.35, 'avenue');
        rg.connect('bridge-sw_out', nS, 1.35, 'avenue');
      } else {
        rg.connect(`r${r - 1}_w`, nW, 1.3, 'avenue');
        rg.connect(`r${r - 1}_e`, nE, 1.3, 'avenue');
        rg.connect(`r${r - 1}_n`, nN, 1.3, 'avenue');
        rg.connect(`r${r - 1}_s`, nS, 1.3, 'avenue');
      }
    }
  }

  // Finalize PlacedLots + connect every lot's front-door waypoint into the road graph
  const lots: PlacedLot[] = [];
  const lotBySiteId: Record<string, PlacedLot> = {};

  for (const a of assignments) {
    const style = styleMap.get(a.tpl.lotId) || a.preferredStyle;
    const w = isoToWorld(a.tpl.u, a.tpl.v);
    const doorW = isoToWorld(a.tpl.roadAnchor.u, a.tpl.roadAnchor.v);
    const doorNodeId = `door_${a.tpl.lotId}`;
    rg.addNode(doorNodeId, a.tpl.roadAnchor.u, a.tpl.roadAnchor.v, 'door');

    // Attach doorNodeId to nearest road graph node on its street
    if (a.tpl.ring <= 1) {
      if (a.tpl.roadAxis === 'center') {
        rg.connect(doorNodeId, 'center', 1.0, 'plaza');
      } else if (a.tpl.roadAxis === 'u') {
        const nearest = uStops.reduce((b, c) => (Math.abs(c - a.tpl.roadAnchor.u) < Math.abs(b - a.tpl.roadAnchor.u) ? c : b), 0);
        rg.connect(doorNodeId, axisUId(nearest), 0.9, 'driveway');
      } else {
        const nearest = vStops.reduce((b, c) => (Math.abs(c - a.tpl.roadAnchor.v) < Math.abs(b - a.tpl.roadAnchor.v) ? c : b), 0);
        rg.connect(doorNodeId, axisVId(nearest), 0.9, 'driveway');
      }
    } else {
      // Connect outer lot door to nearest ring junction of its ring
      const r = a.tpl.ring;
      const candidates = [`r${r}_n`, `r${r}_s`, `r${r}_w`, `r${r}_e`, `r${r}_cnw`, `r${r}_cne`, `r${r}_cse`, `r${r}_csw`];
      let bestId = candidates[0];
      let bestDist = Infinity;
      for (const cid of candidates) {
        const cn = rg.nodes[cid];
        if (!cn) continue;
        const d = Math.hypot(cn.u - a.tpl.roadAnchor.u, cn.v - a.tpl.roadAnchor.v);
        if (d < bestDist) { bestDist = d; bestId = cid; }
      }
      rg.connect(doorNodeId, bestId, 1.05, 'driveway');
    }

    const level = Math.max(1, Math.min(5, Number(a.site.level) || 1));
    const lot: PlacedLot = {
      lotId: a.tpl.lotId,
      siteId: a.site.site_id,
      siteName: a.site.name,
      rank: a.rank,
      ring: a.tpl.ring,
      districtId: a.tpl.districtId,
      semanticDistrict: a.tpl.semanticDistrict,
      blockId: a.tpl.blockId,
      u: a.tpl.u,
      v: a.tpl.v,
      x: w.x,
      y: w.y,
      depth: a.tpl.u + a.tpl.v,
      scale: levelScaleFor(level, !!a.tpl.isFlagshipCore),
      style,
      isFlagshipCore: !!a.tpl.isFlagshipCore,
      isManualStyle: !!a.manualOverride,
      roadNodeId: doorNodeId,
      doorAnchor: { u: a.tpl.roadAnchor.u, v: a.tpl.roadAnchor.v, x: doorW.x, y: doorW.y },
      neighborLotIds: a.tpl.neighbors.slice(),
    };
    lots.push(lot);
    lotBySiteId[lot.siteId] = lot;
  }

  // -------------------------------------------------------------------------
  // District Metadata & Camera Jump Bounds
  // -------------------------------------------------------------------------
  const districtGroups = new Map<string, PlacedLot[]>();
  for (const l of lots) {
    const arr = districtGroups.get(l.districtId) || [];
    arr.push(l);
    districtGroups.set(l.districtId, arr);
  }

  const districtOrder = ['core', 'games', 'creative', 'content', 'tools', ...outerDistrictLabelMap.keys()];
  const districts: TownDistrictMeta[] = [];

  for (const did of districtOrder) {
    const group = districtGroups.get(did);
    if (!group || group.length === 0) continue;
    const innerMeta = INNER_DISTRICT_LABELS[did];
    const outerMeta = outerDistrictLabelMap.get(did);
    const label_zh = innerMeta ? innerMeta.zh : (outerMeta ? outerMeta.zh : did);
    const label_en = innerMeta ? innerMeta.en : (outerMeta ? outerMeta.en : did);
    const ring = innerMeta ? (did === 'core' ? 0 : 1) : (outerMeta ? outerMeta.ring : 2);

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let sumU = 0, sumV = 0;
    for (const l of group) {
      minX = Math.min(minX, l.x - 110);
      maxX = Math.max(maxX, l.x + 110);
      minY = Math.min(minY, l.y - 140);
      maxY = Math.max(maxY, l.y + 80);
      sumU += l.u;
      sumV += l.v;
    }
    if (did === 'core') {
      minX = Math.min(minX, fountainW.x - 180);
      maxX = Math.max(maxX, fountainW.x + 180);
      minY = Math.min(minY, fountainW.y - 220);
      maxY = Math.max(maxY, fountainW.y + 140);
    }
    const centerU = sumU / group.length;
    const centerV = sumV / group.length;
    const cW = isoToWorld(centerU, centerV);
    districts.push({
      id: did,
      label_zh,
      label_en,
      ring,
      siteCount: group.length,
      siteIds: group.map((g) => g.siteId),
      centerU,
      centerV,
      centerX: cW.x,
      centerY: cW.y,
      bounds: { minX, maxX, minY, maxY },
    });
  }

  // -------------------------------------------------------------------------
  // Decorative Environment (Clay Trees, Vintage Streetlamps, Flower Tufts)
  // -------------------------------------------------------------------------
  const props: DecorativeProp[] = [];
  const occupiedSpots: Array<{ u: number; v: number; r: number }> = [
    ...lots.map((l) => ({ u: l.u, v: l.v, r: 1.75 })),
    ...landmarks.map((lm) => ({ u: lm.u, v: lm.v, r: 1.95 })),
  ];

  const isSpotClear = (u: number, v: number, pad = 0.25): boolean => {
    // Keep off main cross avenues (|u| < 1.05 or |v| < 1.05)
    if (Math.abs(u) < 1.05 || Math.abs(v) < 1.05) return false;
    for (const o of occupiedSpots) {
      if (Math.hypot(u - o.u, v - o.v) < o.r + pad) return false;
    }
    return true;
  };

  const tryAddProp = (kind: DecorativeProp['kind'], u: number, v: number, scale: number, seed: number) => {
    if (!isSpotClear(u, v)) return;
    const w = isoToWorld(u, v);
    props.push({ kind, u, v, x: w.x, y: w.y, depth: u + v, scale, seed });
  };

  // North Pine Grove behind Flagship + South Garden Plaza below Fountain + Corner Trees
  const candidateTrees: Array<[DecorativeProp['kind'], number, number, number]> = [
    ['tree-pine',  -5.4, -5.6, 1.08],
    ['tree-round', -6.8, -5.2, 0.94],
    ['tree-pine',  -5.2, -6.9, 0.92],
    ['tree-round', -8.8, -5.4, 0.95],
    ['tree-pine',  -5.4, -8.8, 0.95],
    ['tree-round',  2.4,  2.3, 0.84], // sunny south plaza garden corner
    ['tree-round', -8.8, -8.8, 1.05],
    ['tree-pine',  -9.3,  8.9, 1.02],
    ['tree-round',  9.1, -9.0, 1.02],
    ['tree-pine',   9.1,  8.8, 1.05],
    ['tree-round', -9.2,  5.6, 0.90],
    ['tree-pine',   5.6, -9.2, 0.90],
    ['tree-round',  8.9,  5.5, 0.92],
    ['tree-round',  5.5,  8.9, 0.92],
    ['tree-round', -5.6,  8.9, 0.88],
    ['tree-pine',   8.8, -5.8, 0.90],
  ];

  candidateTrees.forEach(([kind, u, v, sc], idx) => {
    if (u >= innerIsland.uMin + 0.7 && u <= innerIsland.uMax - 0.7 && v >= innerIsland.vMin + 0.7 && v <= innerIsland.vMax - 0.7) {
      tryAddProp(kind, u, v, sc, idx + 1);
    }
  });

  // Vintage Streetlamps along the 4 main avenues
  const lampCandidates: Array<[number, number]> = [
    [-1.25, -1.25], [1.25, -1.25], [-1.25, 1.25], [1.25, 1.25],
    [-4.1, -1.15], [-7.1, 1.15],
    [ 4.1, -1.15], [ 7.1, 1.15],
    [-1.15, -4.1], [ 1.15, -7.1],
    [-1.15,  4.1], [ 1.15,  7.1],
  ];
  lampCandidates.forEach(([u, v], idx) => {
    if (u >= innerIsland.uMin + 0.9 && u <= innerIsland.uMax - 0.9 && v >= innerIsland.vMin + 0.9 && v <= innerIsland.vMax - 0.9) {
      // Allow lamps closer to road edges (they sit on sidewalks!)
      let tooClose = false;
      for (const o of occupiedSpots) {
        if (Math.hypot(u - o.u, v - o.v) < 1.35) { tooClose = true; break; }
      }
      if (!tooClose) {
        const w = isoToWorld(u, v);
        props.push({ kind: 'lamp', u, v, x: w.x, y: w.y, depth: u + v, scale: 1, seed: 100 + idx });
      }
    }
  });

  // Flower tufts in inner garden pockets
  const flowerSpots: Array<[number, number]> = [
    [1.8, 3.1], [3.2, 1.8], [-4.2, -4.1], [-1.7, -4.2], [4.1, 4.1], [-4.1, 4.1], [4.1, -4.1],
  ];
  flowerSpots.forEach(([u, v], idx) => {
    if (u >= innerIsland.uMin + 0.9 && u <= innerIsland.uMax - 0.9 && v >= innerIsland.vMin + 0.9 && v <= innerIsland.vMax - 0.9) {
      tryAddProp('flower', u, v, 1, 200 + idx);
    }
  });

  // Outer block corner trees & bridge lanterns for Ring 2+
  if (hasCanal) {
    const bridgeLamps: Array<[number, number]> = [
      [-11.0, -1.15], [-13.3, 1.15],
      [ 11.0, -1.15], [ 13.3, 1.15],
      [-1.15, -11.0], [ 1.15, -13.3],
      [-1.15,  11.0], [ 1.15,  13.3],
    ];
    bridgeLamps.forEach(([u, v], idx) => {
      const w = isoToWorld(u, v);
      props.push({ kind: 'lamp', u, v, x: w.x, y: w.y, depth: u + v, scale: 0.95, seed: 300 + idx });
    });

    activeOuterCells.forEach((cell, idx) => {
      const corners: Array<[number, number, DecorativeProp['kind']]> = [
        [cell.cu - 3.35, cell.cv - 3.35, idx % 2 === 0 ? 'tree-round' : 'tree-pine'],
        [cell.cu + 3.35, cell.cv + 3.35, idx % 2 === 0 ? 'tree-pine' : 'tree-round'],
      ];
      for (const [tu, tv, tk] of corners) {
        const w = isoToWorld(tu, tv);
        props.push({ kind: tk, u: tu, v: tv, x: w.x, y: w.y, depth: tu + tv, scale: 0.88, seed: 400 + idx });
      }
    });
  }

  // -------------------------------------------------------------------------
  // World Bounding Box (for exact fit-to-screen camera & Mini-Map Radar)
  // -------------------------------------------------------------------------
  const rectsToBound: IsoRect[] = [innerIsland];
  if (canalOuter) rectsToBound.push(canalOuter);
  for (const ob of outerBlocks) rectsToBound.push(ob.rect);

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const r of rectsToBound) {
    const corners: IsoPoint[] = [
      { u: r.uMin, v: r.vMin },
      { u: r.uMax, v: r.vMin },
      { u: r.uMax, v: r.vMax },
      { u: r.uMin, v: r.vMax },
    ];
    for (const c of corners) {
      const w = isoToWorld(c.u, c.v);
      minX = Math.min(minX, w.x);
      maxX = Math.max(maxX, w.x);
      minY = Math.min(minY, w.y);
      maxY = Math.max(maxY, w.y);
    }
  }
  // Include headroom for tall flagship roof + island earthen skirt
  minX -= 85;
  maxX += 85;
  minY -= 155;
  maxY += 95;

  // Tight content bounds around actual buildings & landmarks for optimal initial camera fit
  let cMinX = Infinity, cMaxX = -Infinity, cMinY = Infinity, cMaxY = -Infinity;
  for (const l of lots) {
    cMinX = Math.min(cMinX, l.x - 105);
    cMaxX = Math.max(cMaxX, l.x + 105);
    cMinY = Math.min(cMinY, l.y - 148 * l.scale);
    cMaxY = Math.max(cMaxY, l.y + 68);
  }
  for (const lm of landmarks) {
    cMinX = Math.min(cMinX, lm.x - 100);
    cMaxX = Math.max(cMaxX, lm.x + 100);
    cMinY = Math.min(cMinY, lm.y - 95);
    cMaxY = Math.max(cMaxY, lm.y + 72);
  }
  if (!Number.isFinite(cMinX)) {
    cMinX = minX; cMaxX = maxX; cMinY = minY; cMaxY = maxY;
  }

  return {
    siteCount: count,
    maxRing,
    isSmallTownTrim,
    hasCanal,
    innerIsland,
    canalOuter,
    outerBlocks,
    lots,
    lotBySiteId,
    landmarks,
    districts,
    roadNodes: rg.nodes,
    roadSegments: rg.segments,
    crosswalks,
    bridges,
    tramNodeId: 'tram-stop',
    props,
    contentBounds: {
      minX: cMinX,
      maxX: cMaxX,
      minY: cMinY,
      maxY: cMaxY,
      width: cMaxX - cMinX,
      height: cMaxY - cMinY,
    },
    worldBounds: {
      minX,
      maxX,
      minY,
      maxY,
      width: maxX - minX,
      height: maxY - minY,
    },
  };
}
