import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { DEFAULT_GRAPH_SETTINGS, useStore, type GraphSettings } from '../lib/store';
import { resolveThemeColor } from '../lib/cssColor';
import { themedRoot } from '../lib/theme';
import {
  applyPositions,
  declutter,
  pickLabelsToShow,
  nodeRadius as baseNodeRadius,
  RETAIN_THRESHOLD,
  seedPositions,
  type LabelBox,
  type SimParams,
  type TickMessage,
  type ToWorker,
} from '../lib/graphSim';
import { createEdgeLayer, type EdgeLayer } from '../lib/graphEdgeMesh';
import {
  dashSegments, finiteOr, fitTarget, pairKeys, rectContains, sanitizeCam, shouldAutoFit, viewRect, type Rect,
} from '../lib/issueMapRender';
import { labelOrder, type GraphStatus, type IssueGraph } from '../lib/issueGraph';
import type { Application, Container, Graphics, Sprite, Text, Texture } from 'pixi.js';

export interface IssueNetworkCanvasProps {
  graph: IssueGraph;
  selectedId: string | null;
  onNodeClick(id: string): void; // select + open (parent decides)
  onNodeContextMenu(id: string, clientX: number, clientY: number): void; // right-click / "⋯" button
  onBackgroundClick?(): void;
  /** draw dependency (blocked-by) edges, blocker halos, ⛓ N badges and cycle marks. Default true. */
  showDeps?: boolean;
}
export interface IssueNetworkCanvasHandle {
  /** node centre in client (viewport) coords, or null if unknown — for positioning DOM overlays */
  nodeClientPos(id: string): { x: number; y: number } | null;
  /** centre the camera on a node and zoom to at least ~1.4 (clamped to the zoom limits), animated */
  focusNode(id: string): void;
}

interface GNode {
  id: string;
  kind: 'issue' | 'task';
  title: string;
  statusId: GraphStatus;
  deg: number;
  blockScore: number;
  depCycle: boolean;
  i: number; // index in the worker simulation
  fade: number; // hover fade (1 → FADE_DIM)
  x?: number;
  y?: number;
}
interface NodeSprite {
  box: Container; // positioned + √zoom-scaled; carries the alpha
  disc: Sprite;
  ring: Sprite;
  halo?: Container; // blocker glow + outline, behind the disc
}
interface ColorSet {
  accent: number;
  accentHover: number;
  edge: number;
  textStrong: number;
  bg: number;
  open: number;
  inProgress: number;
  blocked: number;
  done: number;
  unknown: number;
}
interface EdgeData {
  layer: EdgeLayer;
  src: Uint32Array;
  tgt: Uint32Array;
  xs: Float32Array;
  ys: Float32Array;
}
interface PixiCtx {
  app: Application;
  world: Container;
  edgeLayer: Container;
  nodeLayer: Container;
  labelLayer: Container;
  depGfx: Graphics;
  badgeLayer: Container;
  badges: Map<GNode, { c: Container; score: number }>;
  warns: Map<GNode, Text>;
  glowTex: Texture;
  tex: Texture;
  ringTex: Texture;
  sprites: Map<GNode, NodeSprite>;
  labelCache: Map<GNode, Text>;
  visibleLabels: Text[];
  edges: EdgeData | null;
  cols: ColorSet;
}

const LABEL_FONT =
  'ui-sans-serif, -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", Roboto, "Inter", sans-serif';
const LABEL_CACHE_MAX = 800;
const LABEL_CACHE_KEEP = 600;
const LABEL_CREATE_CAP = 24;
const BLOOM_ALPHA = 0.3;
const TEXR = 32;
const ISSUE_MUL = 1.6; // issues are hubs
const DONE_ALPHA = 0.55;
const SCALE_MIN = 1 / 128;
const SCALE_MAX = 8;
const FADE_DIM = 0.2;
/** Blocker badges (⛓ N) and cycle marks are hidden below this zoom (device-scale, same unit as the label law). */
export const BADGE_MIN_ZOOM = 0.35;
const FOCUS_ZOOM = 1.4;
const DEP_COLOR = 0xe8590c;
const BTN = 22; // "⋯" button size (px)

const forceParams = (s: GraphSettings): SimParams => ({
  repelForce: s.repelForce,
  linkForce: s.linkForce,
  linkDistance: s.linkDistance,
  centerForce: s.centerForce,
});
const nodeRadius = (n: GNode, s: GraphSettings) =>
  baseNodeRadius(n.deg, s.nodeSize) * (n.kind === 'issue' ? ISSUE_MUL : 1);
// Obsidian's device-pixel √zoom law (see GraphView.tsx).
const dprNow = () => window.devicePixelRatio || 1;
const devScale = (k: number) => Math.max(1e-6, k) * dprNow();
const renderScale = (k: number) => Math.sqrt(Math.max(1e-6, k) / dprNow());
const screenRadius = (n: GNode, s: GraphSettings, k: number) => nodeRadius(n, s) * renderScale(k);
const spriteScale = (n: GNode, s: GraphSettings, k: number) =>
  screenRadius(n, s, k) / (TEXR * Math.max(1e-6, k));

const structSig = (g: IssueGraph) =>
  g.nodes.map((n) => `${n.id}|${n.kind}|${n.deg}`).join('\n') +
  '\n--\n' +
  g.edges.map((e) => `${e.source}>${e.target}`).join('\n');

/**
 * Force-directed network canvas for the Issue map. Same engine as the main Graph view:
 * d3-force in a Web Worker, PixiJS WebGL rendering, Obsidian's √zoom camera law.
 */
const IssueNetworkCanvas = forwardRef<IssueNetworkCanvasHandle, IssueNetworkCanvasProps>(
  function IssueNetworkCanvas(props, ref) {
    const settings = useStore((s) => s.graphSettings) ?? DEFAULT_GRAPH_SETTINGS;
    const theme = useStore((s) => s.theme);

    const wrapRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const btnRef = useRef<HTMLButtonElement>(null);
    const workerRef = useRef<Worker | null>(null);
    const genRef = useRef(0);
    const pendingTick = useRef<TickMessage | null>(null);
    const alphaRef = useRef(1);
    const edgesStale = useRef(false);
    const edgeSkip = useRef(false);
    const fittedRef = useRef(false); // auto-fit already done / not wanted for this build
    const firstLoadDone = useRef(false); // a non-empty graph has been loaded once
    const camInit = useRef(false);
    const nodesRef = useRef<GNode[]>([]);
    const byIdRef = useRef<Map<string, GNode>>(new Map());
    const adjRef = useRef<Map<GNode, Set<GNode>>>(new Map());
    const depsRef = useRef<{ a: GNode; b: GNode }[]>([]);
    const depAdjRef = useRef<Map<GNode, Set<GNode>>>(new Map());
    const showDepsOn = () => pref.current.showDeps !== false;
    const graphRef = useRef<IssueGraph>(props.graph);
    const sigRef = useRef<string | null>(null);
    const graphVer = useRef(0);
    const order = useRef<{ key: string; nodes: GNode[] }>({ key: '', nodes: [] });
    const pixi = useRef<PixiCtx | null>(null);
    const mod = useRef<typeof import('pixi.js') | null>(null);
    const cam = useRef({ x: 0, y: 0, k: 1 });
    const zoomTarget = useRef(1);
    const zoomAnchor = useRef<{ x: number; y: number } | null>(null);
    const flyNode = useRef<{ x: number; y: number } | null>(null);
    const hover = useRef<GNode | null>(null);
    const drag = useRef<{ px: number; py: number; moved: number; node: GNode | null } | null>(null);
    const dragNode = useRef<GNode | null>(null);
    const rafRef = useRef<number>();
    const fullDirty = useRef(false);
    const edgesDirty = useRef(false);
    const edgesHidden = useRef(true);
    const lastEdgeK = useRef(-1);
    const userMoved = useRef(false);
    const depsDirty = useRef(true); // dependency layer needs a rebuild (positions / fades / graph / toggle changed)
    const depsView = useRef<{ k: number; clip: Rect } | null>(null); // camera scale + world rect the layer was drawn for
    const depPairs = useRef<Set<string>>(new Set());
    const sref = useRef(settings);
    sref.current = settings;
    const pref = useRef(props);
    pref.current = props;
    const selRef = useRef<string | null>(props.selectedId);
    selRef.current = props.selectedId;
    const labelSize = useRef(new Map<GNode, { w: number; h: number }>());
    const labelStyle = useRef<import('pixi.js').TextStyle | null>(null);

    const post = (m: ToWorker) => workerRef.current?.postMessage(m);

    // ---- colours ----------------------------------------------------------
    const getCols = (): ColorSet => {
      const Color = mod.current!.Color;
      const toInt = (name: string, fb: number) => {
        const v = resolveThemeColor(name);
        if (!v) return fb;
        try {
          return new Color(v).toNumber();
        } catch {
          return fb;
        }
      };
      const cls = themedRoot()?.className ?? '';
      const dark = !/theme-light|theme-ctp-latte/.test(cls) && cls !== '';
      return {
        accent: toInt('--interactive-accent', 0x7852ee),
        accentHover: toInt('--text-accent-hover', 0xa98bff),
        edge: toInt('--text-faint', 0x999999),
        textStrong: toInt('--text-normal', 0x222222),
        bg: toInt('--bg-primary', 0xffffff),
        open: dark ? 0x94a3b8 : 0x4b5563,
        inProgress: toInt('--interactive-accent', 0x7852ee),
        blocked: 0xb45309,
        done: 0x15803d,
        unknown: toInt('--text-faint', 0x9ca3af),
      };
    };
    const statusColor = (n: GNode, c: ColorSet) =>
      n.statusId === 'open'
        ? c.open
        : n.statusId === 'in-progress'
          ? c.inProgress
          : n.statusId === 'blocked'
            ? c.blocked
            : n.statusId === 'done'
              ? c.done
              : c.unknown;
    const alphaOf = (n: GNode) =>
      (n.statusId === 'done' && n.id !== selRef.current ? DONE_ALPHA : 1) * n.fade;

    // ---- render loop --------------------------------------------------------
    const scheduleRender = (full: boolean) => {
      if (full) fullDirty.current = true;
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = undefined;
        doRender();
      });
    };

    const stepZoom = (): boolean => {
      const v = cam.current;
      const dpr = dprNow();
      let e = v.k * dpr;
      const t = (zoomTarget.current = Math.min(SCALE_MAX, Math.max(SCALE_MIN, finiteOr(zoomTarget.current, 1))));
      if ((e > t ? e / t : t / e) - 1 < 0.01) return false;
      const wrap = wrapRef.current;
      const a = zoomAnchor.current ?? {
        x: (wrap?.clientWidth || 900) / 2,
        y: (wrap?.clientHeight || 600) / 2,
      };
      const wx = (a.x - v.x) / v.k;
      const wy = (a.y - v.y) / v.k;
      e = e * 0.85 + t * 0.15;
      v.k = e / dpr;
      v.x = a.x - wx * v.k;
      v.y = a.y - wy * v.k;
      return true;
    };

    const stepFly = (): boolean => {
      const n = flyNode.current;
      if (!n) return false;
      const v = cam.current;
      const dpr = dprNow();
      const wrap = wrapRef.current;
      const W = wrap?.clientWidth || 900;
      const H = wrap?.clientHeight || 600;
      const t = (zoomTarget.current = Math.min(SCALE_MAX, Math.max(SCALE_MIN, finiteOr(zoomTarget.current, 1))));
      if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) {
        flyNode.current = null;
        return false;
      }
      let e = v.k * dpr;
      e = e * 0.85 + t * 0.15;
      v.k = e / dpr;
      const tx = W / 2 - n.x * v.k;
      const ty = H / 2 - n.y * v.k;
      v.x = v.x * 0.85 + tx * 0.15;
      v.y = v.y * 0.85 + ty * 0.15;
      const done =
        Math.abs(v.x - tx) < 0.5 && Math.abs(v.y - ty) < 0.5 && (e > t ? e / t : t / e) - 1 < 0.01;
      if (done) {
        v.x = tx;
        v.y = ty;
        flyNode.current = null;
      }
      return !done;
    };

    // Hover fade: nodes not adjacent to the hovered one ease toward FADE_DIM.
    const stepFade = (): boolean => {
      const h = hover.current;
      const nb = h ? adjRef.current.get(h) : null;
      const dnb = h && showDepsOn() ? depAdjRef.current.get(h) : null;
      let moving = false;
      for (const n of nodesRef.current) {
        const target = !h || n === h || nb?.has(n) || dnb?.has(n) ? 1 : FADE_DIM;
        const f = n.fade;
        if (Math.abs(f - target) < 0.01) {
          if (f !== target) n.fade = target;
          continue;
        }
        n.fade = f * 0.9 + target * 0.1;
        moving = true;
      }
      return moving;
    };

    const applyNodeAlphas = () => {
      const p = pixi.current;
      if (!p) return;
      for (const [n, sp] of p.sprites) sp.box.alpha = alphaOf(n);
    };

    const updatePositions = () => {
      const p = pixi.current;
      if (!p) return;
      for (const [n, sp] of p.sprites) sp.box.position.set(n.x ?? 0, n.y ?? 0);
    };

    const applyNodeScales = () => {
      const p = pixi.current;
      if (!p) return;
      const s = sref.current;
      const k = cam.current.k || 1;
      for (const [n, sp] of p.sprites) {
        sp.box.scale.set(spriteScale(n, s, k));
        sp.box.alpha = alphaOf(n);
      }
    };

    // Fill colour + ring per node (status colour; issues ringed; selected ringed in accent).
    const applyStyles = () => {
      const p = pixi.current;
      if (!p) return;
      for (const [n, sp] of p.sprites) {
        sp.disc.tint = statusColor(n, p.cols);
        const sel = n.id === selRef.current;
        sp.ring.visible = sel || n.kind === 'issue';
        sp.ring.tint = sel ? p.cols.accent : p.cols.textStrong;
        sp.ring.alpha = sel ? 1 : 0.85;
        sp.ring.scale.set(sel ? 1.3 : 1);
        sp.box.alpha = alphaOf(n);
      }
    };

    const radiusOfRef = useRef((j: number): number => {
      const n = nodesRef.current[j];
      return n ? screenRadius(n, sref.current, cam.current.k || 1) / (cam.current.k || 1) + 1 : 1;
    });

    const drawEdges = (bloom = false) => {
      const p = pixi.current;
      const ed = p?.edges;
      if (!p || !ed) return;
      edgesHidden.current = bloom;
      const s = sref.current;
      const k = cam.current.k || 1;
      const nodes = nodesRef.current;
      const { xs, ys } = ed;
      for (let j = 0; j < nodes.length; j++) {
        xs[j] = nodes[j].x ?? 0;
        ys[j] = nodes[j].y ?? 0;
      }
      ed.layer.update({
        xs,
        ys,
        src: ed.src,
        tgt: ed.tgt,
        hovered: hover.current ? hover.current.i : -1,
        bloom,
        linkThickness: s.linkThickness,
        k,
        dpr: dprNow(),
        arrows: false,
        radiusOf: radiusOfRef.current,
        edgeColor: p.cols.edge,
        hlColor: p.cols.accentHover,
      });
    };


    // ---- dependency layer ---------------------------------------------------
    const rebuildDeps = (g: IssueGraph) => {
      const byId = byIdRef.current;
      const out: { a: GNode; b: GNode }[] = [];
      const adj = new Map<GNode, Set<GNode>>();
      for (const d of g.deps ?? []) {
        const a = byId.get(d.source);
        const b = byId.get(d.target);
        if (!a || !b) continue;
        out.push({ a, b });
        if (!adj.has(a)) adj.set(a, new Set());
        if (!adj.has(b)) adj.set(b, new Set());
        adj.get(a)!.add(b);
        adj.get(b)!.add(a);
      }
      depsRef.current = out;
      depPairs.current = pairKeys(out);
      depAdjRef.current = adj;
      depsDirty.current = true;
    };

    // Dashed orange edges, arrowhead at the blocked end stopping at the disc edge. Rebuilt only when scale, positions,
    // fades, deps or settings changed, or the viewport left the clipped region (dashes are clipped to ~3 viewports).
    const drawDeps = () => {
      const p = pixi.current;
      if (!p) return;
      const g = p.depGfx;
      const deps = depsRef.current;
      const k = cam.current.k || 1;
      const wrap = wrapRef.current;
      const W = wrap?.clientWidth || 900;
      const H = wrap?.clientHeight || 600;
      const view = viewRect(cam.current, W, H);
      const cached = depsView.current;
      if (!depsDirty.current && cached && cached.k === k && rectContains(cached.clip, view)) return;
      depsDirty.current = false;
      const clip = viewRect(cam.current, W, H, 1);
      depsView.current = { k, clip };
      g.clear();
      if (!showDepsOn() || !deps.length) return;
      const s = sref.current;
      const px = 1 / k; // world units per CSS pixel
      const lw = 1.6 * px;
      const dash = 6 * px;
      const gap = 4 * px;
      const ah = 9 * px;
      const pairs = depPairs.current;
      for (const { a, b } of deps) {
        const ax = a.x ?? 0, ay = a.y ?? 0, bx = b.x ?? 0, by = b.y ?? 0;
        const dx = bx - ax, dy = by - ay;
        const len = Math.hypot(dx, dy);
        if (len < 1e-6) continue;
        const ux = dx / len, uy = dy / len;
        const ra = screenRadius(a, s, k) * px + px;
        const rb = screenRadius(b, s, k) * px + 2 * px;
        const L = len - ra - rb;
        if (L <= 2 * px) continue;
        // Reciprocal pair (2-cycle): shift each edge to its own right-hand side so both dashed arrows stay visible.
        const off = pairs.has(`${b.id}\u0000${a.id}`) ? 4 * px : 0;
        const ox = -uy * off, oy = ux * off;
        const sx = ax + ux * ra + ox, sy = ay + uy * ra + oy;
        const ex = bx - ux * rb + ox, ey = by - uy * rb + oy;
        const alpha = 0.95 * Math.min(a.fade, b.fade);
        if (alpha < 0.03) continue;
        const lineEnd = Math.max(0, L - ah * 0.8);
        for (const [t, t2] of dashSegments(sx, sy, ux, uy, lineEnd, dash, gap, clip)) {
          g.moveTo(sx + ux * t, sy + uy * t).lineTo(sx + ux * t2, sy + uy * t2);
        }
        g.stroke({ width: lw, color: DEP_COLOR, alpha });
        const bxm = ex - ux * ah, bym = ey - uy * ah;
        const hw = ah * 0.42;
        g.poly([ex, ey, bxm - uy * hw, bym + ux * hw, bxm + uy * hw, bym - ux * hw]).fill({ color: DEP_COLOR, alpha });
      }
    };

    // Create / refresh / drop halos, badges and ⚠ marks so they match each node's blockScore/depCycle.
    const syncDecor = () => {
      const p = pixi.current;
      const M = mod.current;
      if (!p || !M) return;
      const { Sprite, Container, Text, Graphics } = M;
      const on = showDepsOn();
      for (const [n, sp] of p.sprites) {
        const score = on ? n.blockScore : 0;
        if (score > 0) {
          const t = (Math.min(8, Math.max(1, score)) - 1) / 7;
          if (!sp.halo) {
            const c = new Container();
            const glow = new Sprite(p.glowTex);
            glow.anchor.set(0.5);
            glow.tint = DEP_COLOR;
            const outline = new Sprite(p.ringTex);
            outline.anchor.set(0.5);
            outline.tint = DEP_COLOR;
            outline.alpha = 0.9;
            outline.scale.set(1.04);
            c.addChild(glow, outline);
            sp.box.addChildAt(c, 0);
            sp.halo = c;
          }
          const glow = sp.halo.children[0] as Sprite;
          glow.width = glow.height = 2 * TEXR * (2.2 + 0.25 * Math.min(8, score));
          glow.alpha = 0.35 + 0.2 * t;
        } else if (sp.halo) {
          sp.halo.destroy({ children: true });
          sp.halo = undefined;
        }
        let b = p.badges.get(n);
        if (b && b.score !== score) {
          b.c.destroy({ children: true });
          p.badges.delete(n);
          b = undefined;
        }
        if (!b && score > 0) {
          const c = new Container();
          const t = new Text({
            text: `⛓ ${score}`,
            style: { fontFamily: LABEL_FONT, fontSize: 10, fontWeight: '700', fill: 0xffffff },
            resolution: 2,
          });
          t.anchor.set(0, 0.5);
          const H = 14;
          const W = Math.ceil(t.width) + 10;
          const bg = new Graphics().roundRect(0, -H, W, H, H / 2).fill(DEP_COLOR);
          t.position.set(5, -H / 2);
          c.addChild(bg, t);
          p.badgeLayer.addChild(c);
          p.badges.set(n, { c, score });
        }
        const cyc = on && n.depCycle;
        const w = p.warns.get(n);
        if (cyc && !w) {
          const t = new Text({
            text: '⚠',
            style: { fontFamily: LABEL_FONT, fontSize: 13, fontWeight: '700', fill: DEP_COLOR },
            resolution: 2,
          });
          t.anchor.set(1, 1);
          p.badgeLayer.addChild(t);
          p.warns.set(n, t);
        } else if (!cyc && w) {
          w.destroy();
          p.warns.delete(n);
        }
      }
    };
    const destroyDecor = () => {
      const p = pixi.current;
      if (!p) return;
      for (const b of p.badges.values()) b.c.destroy({ children: true });
      for (const w of p.warns.values()) w.destroy();
      p.badges.clear();
      p.warns.clear();
    };

    // Badges / ⚠ live in screen-scaled containers (√zoom law), hidden when zoomed far out.
    const updateBadges = () => {
      const p = pixi.current;
      const wrap = wrapRef.current;
      if (!p || !wrap) return;
      const s = sref.current;
      const { x: cx, y: cy, k } = cam.current;
      const show = showDepsOn() && devScale(k) >= BADGE_MIN_ZOOM;
      const rs = renderScale(k);
      const W = wrap.clientWidth;
      const H = wrap.clientHeight;
      const place = (n: GNode, o: Container | Text, dir: 1 | -1) => {
        const sx = (n.x ?? 0) * k + cx;
        const sy = (n.y ?? 0) * k + cy;
        if (!show || sx < -80 || sx > W + 80 || sy < -80 || sy > H + 80) {
          o.visible = false;
          return;
        }
        const off = (screenRadius(n, s, k) * 0.62) / k;
        o.visible = true;
        o.alpha = n.fade;
        o.scale.set(rs / k);
        o.position.set((n.x ?? 0) + dir * off, (n.y ?? 0) - off);
      };
      for (const [n, b] of p.badges) place(n, b.c, 1);
      for (const [n, w] of p.warns) place(n, w, -1);
    };

    // ---- labels -------------------------------------------------------------
    const labelText = (n: GNode) => (n.title.length > 44 ? n.title.slice(0, 42) + '…' : n.title);
    const sizeOf = (n: GNode) => {
      let z = labelSize.current.get(n);
      if (!z) {
        const M = mod.current!;
        labelStyle.current ??= new M.TextStyle({ fontFamily: LABEL_FONT, fontSize: 14 });
        const m = M.CanvasTextMetrics.measureText(labelText(n), labelStyle.current);
        z = { w: m.width, h: m.height };
        labelSize.current.set(n, z);
      }
      return z;
    };
    const labelFor = (n: GNode): Text => {
      const p = pixi.current!;
      let t = p.labelCache.get(n);
      if (t) {
        p.labelCache.delete(n);
        p.labelCache.set(n, t);
        return t;
      }
      t = new mod.current!.Text({
        text: labelText(n),
        style: { fontFamily: LABEL_FONT, fontSize: 14, fill: p.cols.textStrong },
        resolution: 2,
      });
      t.anchor.set(0.5, 0);
      t.visible = false;
      p.labelLayer.addChild(t);
      p.labelCache.set(n, t);
      return t;
    };
    const destroyLabels = () => {
      const p = pixi.current;
      if (!p) return;
      for (const t of p.labelCache.values()) t.destroy();
      p.labelCache.clear();
      labelSize.current.clear();
      p.visibleLabels = [];
    };
    const trimLabelCache = () => {
      const p = pixi.current!;
      if (p.labelCache.size <= LABEL_CACHE_MAX) return;
      const shown = new Set(p.visibleLabels);
      for (const [n, t] of p.labelCache) {
        if (p.labelCache.size <= LABEL_CACHE_KEEP) break;
        if (shown.has(t)) continue;
        t.destroy();
        p.labelCache.delete(n);
      }
    };

    // Nodes in label priority (hovered, selected, issues, then tasks by degree); cached per key.
    const orderedNodes = (): GNode[] => {
      const h = hover.current?.id ?? null;
      const key = `${h}|${selRef.current}|${graphVer.current}`;
      if (order.current.key !== key) {
        const ids = labelOrder(graphRef.current, { hovered: h, selected: selRef.current });
        const out: GNode[] = [];
        for (const id of ids) {
          const n = byIdRef.current.get(id);
          if (n) out.push(n);
        }
        order.current = { key, nodes: out };
      }
      return order.current.nodes;
    };

    const updateLabels = () => {
      const p = pixi.current;
      const wrap = wrapRef.current;
      if (!p || !wrap) return;
      const s = sref.current;
      const { x: cx, y: cy, k } = cam.current;
      const W = wrap.clientWidth;
      const H = wrap.clientHeight;
      const h = hover.current;
      const sel = selRef.current;
      const e = devScale(k);
      const rs = renderScale(k);
      const dpr = dprNow();
      const textAlpha = Math.max(0, Math.min(1, Math.log2(e) + 1 - s.textFade));

      if (textAlpha <= 0.001 && !h && !(sel && byIdRef.current.has(sel))) {
        for (const t of p.visibleLabels) t.visible = false;
        p.visibleLabels = [];
        return;
      }

      const cand: { n: GNode; sx: number; sy: number; a: number }[] = [];
      for (const n of orderedNodes()) {
        const strong = n === h || n.id === sel;
        const a = strong ? 1 : textAlpha * n.fade;
        if (a <= 0.02) continue;
        const sx = (n.x ?? 0) * k + cx;
        const sy = (n.y ?? 0) * k + cy;
        if (sx < -100 || sx > W + 100 || sy < -60 || sy > H + 60) continue;
        cand.push({ n, sx, sy, a });
        if (cand.length >= 400) break;
      }

      const boxes: LabelBox[] = [];
      const geo: { sc: number; x: number; y: number }[] = [];
      let forceIdx = -1;
      for (let ci = 0; ci < cand.length; ci++) {
        const { n, sx, sy } = cand[ci];
        const isH = n === h;
        const strong = isH || n.id === sel;
        if (isH) forceIdx = ci;
        const r = nodeRadius(n, s);
        const fontMul = (14 + r / 4) / 14;
        const sc = (isH && e < 1 ? 1 / dpr : rs) * fontMul;
        const y = sy + (r + 5) * rs + (isH ? 15 / dpr : 0);
        const z = sizeOf(n);
        const w = z.w * sc;
        geo.push({ sc, x: sx, y });
        boxes.push({ l: sx - w / 2, r: sx + w / 2, t: y, b: y + z.h * sc, force: strong });
      }
      const accepted = declutter(boxes);
      const { show, pending } = pickLabelsToShow(
        accepted,
        (ci) => p.labelCache.has(cand[ci].n),
        LABEL_CREATE_CAP,
        forceIdx,
      );
      const shown: Text[] = [];
      for (let ci = 0; ci < cand.length; ci++) {
        if (!show[ci]) continue;
        const { n } = cand[ci];
        const t = labelFor(n);
        const wantFill = n === h ? p.cols.accentHover : p.cols.textStrong;
        if (t.style.fill !== wantFill) t.style.fill = wantFill;
        t.scale.set(geo[ci].sc);
        t.x = geo[ci].x;
        t.y = geo[ci].y;
        t.visible = true;
        t.alpha = cand[ci].a;
        shown.push(t);
      }
      const now = new Set(shown);
      for (const t of p.visibleLabels) if (!now.has(t)) t.visible = false;
      p.visibleLabels = shown;
      trimLabelCache();
      if (pending > 0) scheduleRender(false);
    };

    // Floating "⋯" button follows the selected node (direct style write, no React render).
    const updateButton = () => {
      const b = btnRef.current;
      if (!b) return;
      const n = selRef.current ? byIdRef.current.get(selRef.current) : undefined;
      const wrap = wrapRef.current;
      if (!n || !wrap) {
        b.style.display = 'none';
        return;
      }
      const { x: cx, y: cy, k } = cam.current;
      const sx = (n.x ?? 0) * k + cx;
      const sy = (n.y ?? 0) * k + cy;
      if (sx < -BTN || sx > wrap.clientWidth + BTN || sy < -BTN || sy > wrap.clientHeight + BTN) {
        b.style.display = 'none';
        return;
      }
      const r = screenRadius(n, sref.current, k) * 1.3;
      b.style.display = 'flex';
      b.style.transform = `translate(${Math.round(sx + r * 0.7 + 2)}px, ${Math.round(sy - r * 0.7 - BTN)}px)`;
    };

    const doRender = () => {
      const p = pixi.current;
      if (!p) return;
      const tick = pendingTick.current;
      if (tick) {
        pendingTick.current = null;
        applyPositions(nodesRef.current, tick, genRef.current);
        depsDirty.current = true;
        if (shouldAutoFit({ fitted: fittedRef.current, alpha: alphaRef.current, userMoved: userMoved.current })) {
          fittedRef.current = true;
          fitToView();
        }
      }
      const zooming = flyNode.current ? stepFly() : stepZoom();
      const fading = stepFade();
      if (fading || fullDirty.current) depsDirty.current = true;
      if (!sanitizeCam(cam.current)) {
        resetCamera();
        depsDirty.current = true;
      }
      const { x, y, k } = cam.current;
      p.world.position.set(x, y);
      p.world.scale.set(k);
      if (fullDirty.current) updatePositions();
      const kChanged = k !== lastEdgeK.current;
      const settled = alphaRef.current <= BLOOM_ALPHA;
      let refill = kChanged || edgesDirty.current || edgesHidden.current;
      if (!refill && (fullDirty.current || edgesStale.current)) {
        edgeSkip.current = !edgeSkip.current;
        refill = settled || edgeSkip.current;
        edgesStale.current = !refill;
      } else if (refill) {
        edgesStale.current = false;
      }
      if (refill) {
        drawEdges(!settled);
        applyNodeScales();
        lastEdgeK.current = k;
        edgesDirty.current = false;
      }
      if (fading) applyNodeAlphas();
      fullDirty.current = false;
      drawDeps();
      updateBadges();
      updateLabels();
      updateButton();
      p.app.render();
      if (zooming || fading) scheduleRender(false);
    };

    // ---- scene / camera -----------------------------------------------------
    const resizeRenderer = () => {
      const p = pixi.current;
      const wrap = wrapRef.current;
      if (!p || !wrap) return;
      p.app.renderer.resize(wrap.clientWidth || 900, wrap.clientHeight || 600);
    };

    const resetCamera = () => {
      const wrap = wrapRef.current;
      const W = wrap?.clientWidth || 900;
      const H = wrap?.clientHeight || 600;
      const k = 1 / dprNow();
      cam.current = { k, x: (W / 2) * (1 - k), y: (H / 2) * (1 - k) };
      zoomTarget.current = 1;
      zoomAnchor.current = null;
    };

    const fitToView = () => {
      const nodes = nodesRef.current;
      const wrap = wrapRef.current;
      if (!nodes.length || !wrap) return;
      const f = fitTarget(nodes, wrap.clientWidth || 900, wrap.clientHeight || 600, 80, dprNow(), SCALE_MIN);
      if (!f || f.target >= devScale(cam.current.k)) return;
      zoomTarget.current = f.target;
      flyNode.current = { x: f.cx, y: f.cy };
      scheduleRender(true);
    };

    const buildScene = () => {
      const p = pixi.current;
      if (!p) return;
      depsDirty.current = true;
      try {
        const { Sprite, Container } = mod.current!;
        p.cols = getCols();
        for (const sp of p.sprites.values()) sp.box.destroy({ children: true });
        p.sprites.clear();
        p.nodeLayer.removeChildren();
        destroyLabels();
        destroyDecor();
        if (p.edges) {
          p.edges.layer.destroy();
          p.edges = null;
        }
        const nodes = nodesRef.current;
        const edges = graphRef.current.edges;
        const src = new Uint32Array(edges.length);
        const tgt = new Uint32Array(edges.length);
        let m = 0;
        for (const e of edges) {
          const a = byIdRef.current.get(e.source);
          const b = byIdRef.current.get(e.target);
          if (!a || !b) continue;
          src[m] = a.i;
          tgt[m] = b.i;
          m++;
        }
        const layer = createEdgeLayer(mod.current!, m);
        p.edgeLayer.addChild(layer.base, layer.highlight, layer.arrows);
        p.edges = {
          layer,
          src: src.subarray(0, m),
          tgt: tgt.subarray(0, m),
          xs: new Float32Array(nodes.length),
          ys: new Float32Array(nodes.length),
        };
        const s = sref.current;
        for (const n of nodes) {
          const box = new Container();
          const disc = new Sprite(p.tex);
          disc.anchor.set(0.5);
          const ring = new Sprite(p.ringTex);
          ring.anchor.set(0.5);
          box.addChild(disc, ring);
          box.scale.set(spriteScale(n, s, cam.current.k || 1));
          box.position.set(n.x ?? 0, n.y ?? 0);
          p.nodeLayer.addChild(box);
          p.sprites.set(n, { box, disc, ring });
        }
        syncDecor();
        applyStyles();
        if (!camInit.current) {
          camInit.current = true;
          resetCamera();
        }
        resizeRenderer();
        edgesDirty.current = true;
        fullDirty.current = true;
        scheduleRender(true);
      } catch (err) {
        console.error('Issue network scene build failed:', err);
      }
    };

    const applyDisplay = () => {
      const p = pixi.current;
      if (!p) return;
      p.cols = getCols();
      const k = cam.current.k || 1;
      for (const [n, sp] of p.sprites) sp.box.scale.set(spriteScale(n, sref.current, k));
      applyStyles();
      edgesDirty.current = true;
      scheduleRender(true);
    };

    // ---- data: structural change = warm restart, status-only = recolour ------
    const syncGraph = (g: IssueGraph) => {
      graphRef.current = g;
      const sig = structSig(g);
      if (sig === sigRef.current) {
        // recolour / retitle only: positions, camera and sim untouched
        let retitled = false;
        for (const gn of g.nodes) {
          const n = byIdRef.current.get(gn.id);
          if (!n) continue;
          if (n.title !== gn.title) retitled = true;
          n.title = gn.title;
          n.statusId = gn.statusId;
          n.blockScore = gn.blockScore ?? 0;
          n.depCycle = !!gn.depCycle;
        }
        rebuildDeps(g);
        syncDecor();
        graphVer.current++;
        if (retitled) destroyLabels();
        applyStyles();
        scheduleRender(true);
        return;
      }
      sigRef.current = sig;
      graphVer.current++;
      const prevPos = new Map<string, { x: number; y: number }>();
      for (const n of nodesRef.current) {
        if (Number.isFinite(n.x) && Number.isFinite(n.y)) prevPos.set(n.id, { x: n.x!, y: n.y! });
      }
      const hadNodes = nodesRef.current.length > 0;
      const nodeList: GNode[] = g.nodes.map((n, i) => ({
        id: n.id,
        kind: n.kind,
        title: n.title,
        statusId: n.statusId,
        deg: n.deg,
        blockScore: n.blockScore ?? 0,
        depCycle: !!n.depCycle,
        i,
        fade: 1,
      }));
      const byId = new Map(nodeList.map((n) => [n.id, n] as const));
      const adj = new Map<GNode, Set<GNode>>();
      const linkPairs: number[] = [];
      for (const e of g.edges) {
        const a = byId.get(e.source);
        const b = byId.get(e.target);
        if (!a || !b) continue;
        linkPairs.push(a.i, b.i);
        if (!adj.has(a)) adj.set(a, new Set());
        if (!adj.has(b)) adj.set(b, new Set());
        adj.get(a)!.add(b);
        adj.get(b)!.add(a);
      }
      if (hover.current && !byId.has(hover.current.id)) hover.current = null;
      if (hover.current) hover.current = byId.get(hover.current.id) ?? null;
      dragNode.current = null;
      drag.current = null;
      nodesRef.current = nodeList;
      byIdRef.current = byId;
      adjRef.current = adj;
      rebuildDeps(g);

      const wrap = wrapRef.current;
      const W = wrap?.clientWidth || 900;
      const H = wrap?.clientHeight || 600;
      const seed = seedPositions(nodeList, prevPos, W, H, (i) => {
        const set = adj.get(nodeList[i]);
        return set ? [...set].map((m) => m.i) : [];
      });
      nodeList.forEach((n, i) => {
        n.x = seed.x[i];
        n.y = seed.y[i];
      });
      const warm = hadNodes && seed.retained >= RETAIN_THRESHOLD;
      const gen = ++genRef.current;
      pendingTick.current = null;
      // Auto-fit only on the very first non-empty load; never reset the camera afterwards.
      fittedRef.current = firstLoadDone.current;
      if (nodeList.length) firstLoadDone.current = true;
      if (nodeList.length === 0) {
        post({ type: 'stop' });
      } else {
        post({
          type: 'init',
          gen,
          nodes: nodeList.map((n) => ({ deg: n.deg, x: n.x ?? 0, y: n.y ?? 0 })),
          links: new Uint32Array(linkPairs),
          params: forceParams(sref.current),
          W,
          H,
          alpha: warm ? 0.3 : 1,
        });
      }
      if (pixi.current) buildScene();
    };

    // ---- effects --------------------------------------------------------------
    useImperativeHandle(ref, () => ({
      nodeClientPos(id: string) {
        const n = byIdRef.current.get(id);
        const canvas = canvasRef.current;
        if (!n || !canvas || n.x == null || n.y == null) return null;
        const rect = canvas.getBoundingClientRect();
        const { x, y, k } = cam.current;
        return { x: rect.left + n.x * k + x, y: rect.top + n.y * k + y };
      },
      focusNode(id: string) {
        const n = byIdRef.current.get(id);
        if (!n || n.x == null || n.y == null) return;
        zoomTarget.current = Math.min(
          SCALE_MAX,
          Math.max(SCALE_MIN, Math.max(devScale(cam.current.k), FOCUS_ZOOM)),
        );
        flyNode.current = { x: n.x, y: n.y };
        userMoved.current = true;
        fittedRef.current = true;
        scheduleRender(false);
      },
    }));

    // theme change → re-resolve palette
    useEffect(() => {
      applyDisplay();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [theme]);

    // layout worker: one per mount
    useEffect(() => {
      const w = new Worker(new URL('../workers/graphSim.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<TickMessage>) => {
        const msg = e.data;
        if (msg.gen !== genRef.current) return;
        pendingTick.current = msg;
        alphaRef.current = msg.alpha;
        scheduleRender(true);
      };
      workerRef.current = w;
      return () => {
        w.terminate();
        workerRef.current = null;
        genRef.current++;
        pendingTick.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // init pixi (once)
    useEffect(() => {
      let destroyed = false;
      (async () => {
        const PIXI = await import('pixi.js');
        if (destroyed) return;
        try {
          await import('pixi.js/unsafe-eval'); // CSP without 'unsafe-eval' (see GraphView)
        } catch {
          /* older Pixi without the subpath export */
        }
        if (destroyed) return;
        mod.current = PIXI;
        const wrap = wrapRef.current!;
        const app = new PIXI.Application();
        await app.init({
          canvas: canvasRef.current!,
          width: wrap.clientWidth || 900,
          height: wrap.clientHeight || 600,
          antialias: true,
          resolution: window.devicePixelRatio || 1,
          autoDensity: true,
          backgroundAlpha: 0, // the wrapper paints the theme background
          autoStart: false,
          preference: 'webgl',
          powerPreference: 'high-performance',
        });
        if (destroyed) {
          app.destroy(true);
          return;
        }
        app.ticker.stop();
        const world = new PIXI.Container();
        const edgeLayer = new PIXI.Container();
        const nodeLayer = new PIXI.Container();
        const labelLayer = new PIXI.Container();
        const depGfx = new PIXI.Graphics();
        const badgeLayer = new PIXI.Container();
        world.addChild(edgeLayer);
        world.addChild(depGfx);
        world.addChild(nodeLayer);
        world.addChild(badgeLayer);
        app.stage.addChild(world);
        app.stage.addChild(labelLayer);
        const cg = new PIXI.Graphics().circle(0, 0, TEXR).fill(0xffffff);
        const tex = app.renderer.generateTexture({ target: cg, resolution: 2, antialias: true });
        cg.destroy();
        const gc = document.createElement('canvas');
        gc.width = gc.height = 128;
        const gx = gc.getContext('2d')!;
        const grad = gx.createRadialGradient(64, 64, 0, 64, 64, 64);
        grad.addColorStop(0, 'rgba(255,255,255,1)');
        grad.addColorStop(0.3, 'rgba(255,255,255,0.9)');
        grad.addColorStop(0.6, 'rgba(255,255,255,0.4)');
        grad.addColorStop(1, 'rgba(255,255,255,0)');
        gx.fillStyle = grad;
        gx.fillRect(0, 0, 128, 128);
        const glowTex = PIXI.Texture.from(gc);
        const rg = new PIXI.Graphics().circle(0, 0, TEXR + 3).stroke({ width: 5, color: 0xffffff });
        const ringTex = app.renderer.generateTexture({ target: rg, resolution: 2, antialias: true });
        rg.destroy();
        pixi.current = {
          app,
          world,
          edgeLayer,
          nodeLayer,
          labelLayer,
          depGfx,
          badgeLayer,
          badges: new Map(),
          warns: new Map(),
          glowTex,
          tex,
          ringTex,
          sprites: new Map(),
          labelCache: new Map(),
          visibleLabels: [],
          edges: null,
          cols: getCols(),
        };
        buildScene();
      })();
      return () => {
        destroyed = true;
        if (rafRef.current) cancelAnimationFrame(rafRef.current);
        rafRef.current = undefined;
        const p = pixi.current;
        if (p) {
          destroyLabels();
          destroyDecor();
          p.edges?.layer.destroy();
          p.edges = null;
          p.app.destroy(true, { children: true, texture: true });
          pixi.current = null;
        }
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // graph prop → recolour or warm restart
    useEffect(() => {
      syncGraph(props.graph);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.graph]);

    // dependency overlay toggled
    useEffect(() => {
      syncDecor();
      if (canvasRef.current && !showDepsOn()) canvasRef.current.title = '';
      scheduleRender(true);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.showDeps]);

    // selection → ring + label + button
    useEffect(() => {
      applyStyles();
      scheduleRender(true);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [props.selectedId]);

    // forces changed → update in place and reheat
    useEffect(() => {
      post({ type: 'forces', params: forceParams(sref.current) });
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [settings.repelForce, settings.linkForce, settings.linkDistance, settings.centerForce]);

    // display-only changes
    useEffect(() => {
      applyDisplay();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [settings.nodeSize, settings.linkThickness, settings.textFade]);

    // resize
    useEffect(() => {
      const wrap = wrapRef.current;
      if (!wrap || typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(() => {
        resizeRenderer();
        scheduleRender(false);
      });
      ro.observe(wrap);
      return () => ro.disconnect();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // cursor-anchored zoom (native non-passive wheel listener)
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        let dy = e.deltaY;
        if (e.deltaMode === 1) dy *= 40;
        else if (e.deltaMode === 2) dy *= 800;
        flyNode.current = null;
        const t = Math.min(SCALE_MAX, Math.max(SCALE_MIN, zoomTarget.current * Math.pow(1.5, -dy / 120)));
        zoomTarget.current = t;
        if (t < cam.current.k * dprNow()) {
          zoomAnchor.current = null;
        } else {
          const rect = canvas.getBoundingClientRect();
          zoomAnchor.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
        }
        userMoved.current = true;
        fittedRef.current = true;
        scheduleRender(false);
      };
      canvas.addEventListener('wheel', onWheel, { passive: false });
      return () => canvas.removeEventListener('wheel', onWheel);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // ---- pointer interactions -------------------------------------------------
    const nodeAt = (clientX: number, clientY: number): GNode | null => {
      const rect = canvasRef.current!.getBoundingClientRect();
      const mx = clientX - rect.left;
      const my = clientY - rect.top;
      const { x: cx, y: cy, k } = cam.current;
      const s = sref.current;
      let best: GNode | null = null;
      let bestD = Infinity;
      for (const n of nodesRef.current) {
        const d = Math.hypot((n.x ?? 0) * k + cx - mx, (n.y ?? 0) * k + cy - my);
        if (d < Math.max(12, screenRadius(n, s, k) + 2) && d < bestD) {
          bestD = d;
          best = n;
        }
      }
      return best;
    };

    const setHover = (n: GNode | null) => {
      if (n === hover.current) return;
      hover.current = n;
      edgesDirty.current = true;
      if (canvasRef.current) {
        canvasRef.current.style.cursor = n ? 'pointer' : 'grab';
        canvasRef.current.title = n?.depCycle && showDepsOn() ? 'dependency cycle' : '';
      }
      scheduleRender(false);
    };

    const toWorld = (clientX: number, clientY: number) => {
      const rect = canvasRef.current!.getBoundingClientRect();
      const { x: cx, y: cy, k } = cam.current;
      return { x: (clientX - rect.left - cx) / k, y: (clientY - rect.top - cy) / k };
    };
    const releaseDrag = () => {
      drag.current = null;
      if (dragNode.current) {
        post({ type: 'unpin', i: dragNode.current.i });
        dragNode.current = null;
      }
    };

    const onDown = (e: React.MouseEvent) => {
      if (e.button !== 0) return;
      const n = nodeAt(e.clientX, e.clientY);
      drag.current = { px: e.clientX, py: e.clientY, moved: 0, node: n };
      if (n) {
        const w = toWorld(e.clientX, e.clientY);
        n.x = w.x;
        n.y = w.y;
        dragNode.current = n;
        post({ type: 'pin', i: n.i, x: w.x, y: w.y });
        flyNode.current = null;
        setHover(n);
      }
    };
    const onMove = (e: React.MouseEvent) => {
      const d = drag.current;
      if (!d) {
        setHover(nodeAt(e.clientX, e.clientY));
        return;
      }
      const dx = e.clientX - d.px;
      const dy = e.clientY - d.py;
      d.px = e.clientX;
      d.py = e.clientY;
      d.moved += Math.abs(dx) + Math.abs(dy);
      if (dragNode.current) {
        const w = toWorld(e.clientX, e.clientY);
        dragNode.current.x = w.x;
        dragNode.current.y = w.y;
        post({ type: 'move', i: dragNode.current.i, x: w.x, y: w.y });
        userMoved.current = true;
        fittedRef.current = true;
        flyNode.current = null;
        scheduleRender(true);
      } else {
        cam.current.x += dx;
        cam.current.y += dy;
        flyNode.current = null;
        userMoved.current = true;
        fittedRef.current = true;
        scheduleRender(false);
      }
    };
    const onUp = (e: React.MouseEvent) => {
      const d = drag.current;
      releaseDrag();
      if (!d || e.button !== 0 || d.moved >= 5) return;
      if (d.node) pref.current.onNodeClick(d.node.id);
      else pref.current.onBackgroundClick?.();
    };
    const onContextMenu = (e: React.MouseEvent) => {
      e.preventDefault();
      releaseDrag();
      const n = nodeAt(e.clientX, e.clientY);
      if (n) pref.current.onNodeContextMenu(n.id, e.clientX, e.clientY);
    };

    return (
      <div
        ref={wrapRef}
        className="issue-network-canvas"
        style={{
          position: 'relative',
          width: '100%',
          height: '100%',
          overflow: 'hidden',
          background: 'var(--bg-primary)',
        }}
      >
        <canvas
          ref={canvasRef}
          style={{ cursor: 'grab', position: 'absolute', inset: 0 }}
          onMouseDown={onDown}
          onMouseMove={onMove}
          onMouseUp={onUp}
          onContextMenu={onContextMenu}
          onMouseLeave={() => {
            releaseDrag();
            setHover(null);
          }}
        />
        <button
          ref={btnRef}
          type="button"
          title="Actions"
          aria-label="Node actions"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            const id = selRef.current;
            if (!id) return;
            const r = e.currentTarget.getBoundingClientRect();
            pref.current.onNodeContextMenu(id, r.x, r.bottom);
          }}
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            display: 'none',
            width: BTN,
            height: BTN,
            alignItems: 'center',
            justifyContent: 'center',
            padding: 0,
            lineHeight: 1,
            borderRadius: BTN / 2,
            border: '1px solid var(--background-modifier-border)',
            background: 'var(--background-secondary)',
            color: 'var(--text-normal)',
            cursor: 'pointer',
            willChange: 'transform',
          }}
        >
          ⋯
        </button>
      </div>
    );
  },
);

export default IssueNetworkCanvas;
