// Pure, DOM-free graph simulation core shared by the main thread and the
// graph web worker. Must import cleanly in node and in a worker.
import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';
import type { Simulation, SimulationLinkDatum, SimulationNodeDatum } from 'd3-force';

// --- force mapping (exact port of Obsidian's graph physics) -----------------
export interface SimParams {
  repelForce: number;
  linkForce: number;
  linkDistance: number;
  centerForce: number;
}

export const easeStrength = (e: number, t = 0.01): number => (Math.pow(t, 1 - e) - t) / (1 - t);
export const charge = (p: Pick<SimParams, 'repelForce'>): number => -Math.pow(p.repelForce, 3);
export const linkDist = (p: Pick<SimParams, 'linkDistance'>): number => p.linkDistance;
export const centerStr = (p: Pick<SimParams, 'centerForce'>): number => easeStrength(p.centerForce);
export const linkStrength = (linkForce: number, degA: number, degB: number): number =>
  linkForce / Math.min(degA || 1, degB || 1);
export const nodeRadius = (deg: number, nodeSize: number): number =>
  nodeSize * Math.max(8, Math.min(3 * Math.sqrt(deg + 1), 30));

// --- protocol ----------------------------------------------------------------
export interface SimInitNode {
  deg: number;
  x: number;
  y: number;
}

export interface SimInit {
  gen: number;
  nodes: SimInitNode[];
  /** flat [source, target, source, target, ...] node indices */
  links: Uint32Array;
  params: SimParams;
  W: number;
  H: number;
  alpha: number;
}

export type ToWorker =
  | ({ type: 'init' } & SimInit)
  | { type: 'forces'; params: SimParams }
  | { type: 'reheat'; alpha: number }
  | { type: 'pin'; i: number; x: number; y: number }
  | { type: 'move'; i: number; x: number; y: number }
  | { type: 'unpin'; i: number }
  | { type: 'stop' };

export interface TickMessage {
  type: 'tick';
  gen: number;
  x: Float32Array;
  y: Float32Array;
  alpha: number;
}
export type FromWorker = TickMessage;

// --- simulation ----------------------------------------------------------------
interface SNode extends SimulationNodeDatum {
  deg: number;
}
type SLink = SimulationLinkDatum<SNode>;

export interface SimSnapshot {
  x: Float32Array;
  y: Float32Array;
  alpha: number;
}

export interface GraphSim {
  step(): boolean;
  running(): boolean;
  setForces(params: SimParams): void;
  reheat(alpha: number): void;
  pin(i: number, x: number, y: number): void;
  move(i: number, x: number, y: number): void;
  unpin(i: number): void;
  snapshot(): SimSnapshot;
  /** exposed for tests / inspection */
  nodes: readonly SimulationNodeDatum[];
}

export function createSim(init: SimInit): GraphSim {
  const nodes: SNode[] = init.nodes.map((n) => ({ deg: n.deg, x: n.x, y: n.y }));
  const links: SLink[] = [];
  for (let k = 0; k + 1 < init.links.length; k += 2) {
    links.push({ source: init.links[k], target: init.links[k + 1] });
  }
  const degOf = (v: SLink['source']): number => (typeof v === 'object' ? (v as SNode).deg : nodes[v as number]?.deg ?? 0);
  const setLinkForce = (lf: ReturnType<typeof forceLink<SNode, SLink>>, p: SimParams) =>
    lf.distance(linkDist(p)).strength((l) => linkStrength(p.linkForce, degOf(l.source), degOf(l.target)));

  const sim: Simulation<SNode, SLink> = forceSimulation<SNode>(nodes)
    .force('charge', forceManyBody<SNode>().strength(charge(init.params)).theta(0.9).distanceMin(30))
    .force('link', setLinkForce(forceLink<SNode, SLink>(links), init.params))
    .force('x', forceX<SNode>(init.W / 2).strength(centerStr(init.params)))
    .force('y', forceY<SNode>(init.H / 2).strength(centerStr(init.params)))
    .force('collide', forceCollide<SNode>(60).strength(0.5).iterations(1))
    .alpha(init.alpha)
    .alphaDecay(1 - Math.pow(0.001, 1 / 300))
    .velocityDecay(0.4);
  sim.stop(); // d3-timer must never drive this sim

  const running = () => !(sim.alpha() < sim.alphaMin() && sim.alphaTarget() === 0);

  return {
    nodes,
    running,
    step() {
      sim.tick();
      return running();
    },
    setForces(p) {
      sim.force<ReturnType<typeof forceManyBody<SNode>>>('charge')?.strength(charge(p));
      const lf = sim.force<ReturnType<typeof forceLink<SNode, SLink>>>('link');
      if (lf) setLinkForce(lf, p);
      sim.force<ReturnType<typeof forceX<SNode>>>('x')?.strength(centerStr(p));
      sim.force<ReturnType<typeof forceY<SNode>>>('y')?.strength(centerStr(p));
      sim.alpha(0.3);
    },
    reheat(alpha) {
      sim.alpha(alpha);
    },
    pin(i, x, y) {
      const n = nodes[i];
      if (!n) return;
      n.fx = x;
      n.fy = y;
      sim.alphaTarget(0.3);
    },
    move(i, x, y) {
      const n = nodes[i];
      if (!n) return;
      n.fx = x;
      n.fy = y;
    },
    unpin(i) {
      const n = nodes[i];
      if (!n) return;
      n.fx = null;
      n.fy = null;
      sim.alphaTarget(0);
    },
    snapshot() {
      const x = new Float32Array(nodes.length);
      const y = new Float32Array(nodes.length);
      for (let i = 0; i < nodes.length; i++) {
        x[i] = nodes[i].x ?? 0;
        y[i] = nodes[i].y ?? 0;
      }
      return { x, y, alpha: sim.alpha() };
    },
  };
}

// --- applying worker output --------------------------------------------------
export function applyPositions(
  nodes: { x?: number; y?: number }[],
  msg: { gen: number; x: ArrayLike<number>; y: ArrayLike<number> },
  currentGen: number,
): boolean {
  if (msg.gen !== currentGen) return false;
  if (msg.x.length !== nodes.length || msg.y.length !== nodes.length) return false;
  for (let i = 0; i < nodes.length; i++) {
    const x = msg.x[i];
    const y = msg.y[i];
    if (Number.isFinite(x)) nodes[i].x = x;
    if (Number.isFinite(y)) nodes[i].y = y;
  }
  return true;
}

// --- label declutter ------------------------------------------------------------
export interface LabelBox {
  l: number;
  r: number;
  t: number;
  b: number;
  force?: boolean;
}

export function declutter(boxes: LabelBox[], cellW = 120, cellH = 24): boolean[] {
  const grid = new Map<number, LabelBox[]>();
  const KEY = 1 << 20; // row stride; offset keeps keys positive for sane coords
  const OFF = 1 << 19;
  const key = (cx: number, cy: number) => (cy + OFF) * KEY + (cx + OFF);
  const out: boolean[] = new Array(boxes.length);
  for (let i = 0; i < boxes.length; i++) {
    const bx = boxes[i];
    const cx0 = Math.floor(bx.l / cellW);
    const cx1 = Math.floor(bx.r / cellW);
    const cy0 = Math.floor(bx.t / cellH);
    const cy1 = Math.floor(bx.b / cellH);
    let ok = true;
    if (!bx.force) {
      scan: for (let cy = cy0; cy <= cy1; cy++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const cell = grid.get(key(cx, cy));
          if (!cell) continue;
          for (const o of cell) {
            if (bx.l < o.r && bx.r > o.l && bx.t < o.b && bx.b > o.t) {
              ok = false;
              break scan;
            }
          }
        }
      }
    }
    out[i] = ok;
    if (ok) {
      for (let cy = cy0; cy <= cy1; cy++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const k = key(cx, cy);
          const cell = grid.get(k);
          if (cell) cell.push(bx);
          else grid.set(k, [bx]);
        }
      }
    }
  }
  return out;
}

/**
 * Decide which declutter-accepted labels get shown this frame. Labels whose Text already
 * exists are always shown; at most `cap` accepted labels without a Text are admitted (in
 * priority order); the forced (hovered) index is always shown and is exempt from the cap.
 * `pending` counts accepted labels skipped because of the cap.
 */
export function pickLabelsToShow(
  accepted: boolean[],
  hasText: (i: number) => boolean,
  cap: number,
  forceIdx = -1,
): { show: boolean[]; pending: number } {
  const show: boolean[] = new Array(accepted.length).fill(false);
  let created = 0;
  let pending = 0;
  for (let i = 0; i < accepted.length; i++) {
    if (!accepted[i]) continue;
    if (i === forceIdx || hasText(i)) {
      show[i] = true;
    } else if (created < cap) {
      show[i] = true;
      created++;
    } else {
      pending++;
    }
  }
  return { show, pending };
}

// --- seeding ---------------------------------------------------------------------
export const RETAIN_THRESHOLD = 0.5;
const GOLDEN = 2.39996;

export function seedPositions(
  next: { id: string }[],
  prevPos: Map<string, { x: number; y: number }>,
  W: number,
  H: number,
  neighbours: (i: number) => number[],
): { x: Float64Array; y: Float64Array; retained: number } {
  const n = next.length;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const placed = new Uint8Array(n);
  let kept = 0;
  for (let i = 0; i < n; i++) {
    const p = prevPos.get(next[i].id);
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      x[i] = p.x;
      y[i] = p.y;
      placed[i] = 1;
      kept++;
    }
  }
  for (let i = 0; i < n; i++) {
    if (placed[i]) continue;
    let anchor = -1;
    for (const j of neighbours(i)) {
      if (j !== i && j >= 0 && j < n && placed[j]) {
        anchor = j;
        break;
      }
    }
    if (anchor >= 0) {
      const a = i * GOLDEN;
      const r = 20 + (i % 3) * 10; // 20..40
      x[i] = x[anchor] + Math.cos(a) * r;
      y[i] = y[anchor] + Math.sin(a) * r;
    } else {
      const r = 2 * Math.sqrt(i + 0.5);
      const a = i * GOLDEN;
      x[i] = W / 2 + Math.cos(a) * r;
      y[i] = H / 2 + Math.sin(a) * r;
    }
    placed[i] = 1;
  }
  return { x, y, retained: n ? kept / n : 0 };
}
