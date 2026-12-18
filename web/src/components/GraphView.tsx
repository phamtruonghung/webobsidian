import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore, type GraphSettings } from '../lib/store';
import { resolveThemeColor } from '../lib/cssColor';
import { THEME_SELECTOR } from '../lib/theme';
import { api } from '../lib/api';
import Icon from './Icon';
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
import { createEdgeLayerFor, type EdgeLayer } from '../lib/graphEdgeMesh';
import { applyCamera, clampResolution, finiteOr, guardedRender, isSoftwareRenderer, MAX_REBUILDS, pixiInitOptions, supportsMesh, watchContextLoss } from '../lib/pixiHost';
import type { Application, Container, Sprite, Text, Texture } from 'pixi.js';

type NodeKind = 'note' | 'attachment' | 'unresolved' | 'tag';

interface GNode {
  id: string;
  label: string;
  kind: NodeKind;
  tags: string[];
  deg: number;
  i: number; // index in the worker simulation (nodeList order)
  fade?: number; // Obsidian's fadeAlpha: dims to 0.2 when another node is hovered
  x?: number;
  y?: number;
}
interface GLink {
  source: GNode | string;
  target: GNode | string;
}
interface RawGraph {
  nodes: { id: string; label: string; kind: 'note' | 'attachment' | 'unresolved'; tags: string[] }[];
  edges: { source: string; target: string }[];
}

interface ColorSet {
  accent: number;
  accentHover: number;
  edge: number;
  text: number;
  textStrong: number;
  attach: number;
  unresolved: number;
  tag: number;
  bg: number;
}
interface PixiCtx {
  app: Application;
  /** app.render() that logs a failed frame once and never throws. */
  render: () => void;
  world: Container;
  edgeLayer: Container;
  nodeLayer: Container;
  labelLayer: Container;
  tex: Texture;
  sprites: Map<GNode, Sprite>;
  /** One Text per node, created on demand (LRU by insertion order); a node's string never changes. */
  labelCache: Map<GNode, Text>;
  /** Texts shown by the previous updateLabels pass. */
  visibleLabels: Text[];
  /** Preallocated edge meshes for the current link set (null before the first build). */
  edges: EdgeData | null;
  cols: ColorSet;
}
interface EdgeData {
  layer: EdgeLayer;
  src: Uint32Array;
  tgt: Uint32Array;
  xs: Float32Array;
  ys: Float32Array;
}

const LABEL_FONT =
  'ui-sans-serif, -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", Roboto, "Inter", sans-serif';
const LABEL_CACHE_MAX = 800;
const LABEL_CACHE_KEEP = 600;
/** Max new label Texts created per updateLabels pass (the hovered label is exempt). */
const LABEL_CREATE_CAP = 24;
const BLOOM_ALPHA = 0.3; // above this the layout is still blooming: edges may refill every 2nd frame

const TEXR = 32; // radius of the shared circle texture (sprites are scaled from this)

// Force mapping (Obsidian's exact physics) lives in lib/graphSim.ts and runs in
// the layout worker; only the slider values are posted from here.
const forceParams = (s: GraphSettings): SimParams => ({
  repelForce: s.repelForce,
  linkForce: s.linkForce,
  linkDistance: s.linkDistance,
  centerForce: s.centerForce,
});
// Obsidian's node sizing: getSize() = nodeSizeMult × clamp(3·√(deg+1), 8, 30).
const nodeRadius = (n: GNode, s: GraphSettings) => baseNodeRadius(n.deg, s.nodeSize);
// Obsidian's renderer works in DEVICE pixels: scale 1 = 1 world unit per device
// px, and nodeScale = √(1/scale) so the on-screen radius is getSize()·√scale
// DEVICE px. Our camera k is in CSS px, so the device scale is e = k·dpr and
// anything following the √zoom law maps to CSS px via √(k/dpr).
// The renderer's resolution is fixed at init (clamped), so camera math uses that, never the live
// window.devicePixelRatio (which can change when the window moves between monitors / zoom).
let rendererRes = clampResolution(typeof window !== 'undefined' ? window.devicePixelRatio : 1);
const dprNow = () => rendererRes;
const devScale = (k: number) => Math.max(1e-6, k) * dprNow();
const renderScale = (k: number) => Math.sqrt(Math.max(1e-6, k) / dprNow()); // CSS px per world unit under the √zoom law
const screenRadius = (n: GNode, s: GraphSettings, k: number) =>
  nodeRadius(n, s) * renderScale(k);
const spriteScale = (n: GNode, s: GraphSettings, k: number) =>
  screenRadius(n, s, k) / (TEXR * Math.max(1e-6, k)); // world-units scale for the sprite
// Obsidian's zoom clamp (device scale) and node dim level for hover fade.
const SCALE_MIN = 1 / 128;
const SCALE_MAX = 8;
const FADE_DIM = 0.2;

/**
 * Graph view — WebGL-rendered via PixiJS (like Obsidian's PixiJS graph), with the
 * d3-force layout running in a Web Worker (positions streamed back as typed
 * arrays; edges move to buffered meshes). Pan/zoom is a GPU camera transform
 * (no geometry rebuild), so it stays smooth at thousands of nodes. The Filters
 * panel mirrors Obsidian: Tags / Attachments / Existing-only / Orphans, color
 * Groups, Display sliders and Forces.
 */
export default function GraphView() {
  const openFile = useStore((s) => s.openFile);
  const searchFor = useStore((s) => s.searchFor);
  const settings = useStore((s) => s.graphSettings);
  const theme = useStore((s) => s.theme); // re-render + repaint when the theme changes
  const patch = useStore((s) => s.setGraphSettings);
  const reset = useStore((s) => s.resetGraphSettings);

  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const genRef = useRef(0); // bumped per build; ticks from older gens are dropped
  const pendingTick = useRef<TickMessage | null>(null); // latest worker positions, applied in doRender
  const alphaRef = useRef(1);
  const edgesStale = useRef(false); // positions moved but the edge buffers were not refilled yet
  const edgeSkip = useRef(false); // bloom cadence toggle
  const fittedRef = useRef(false); // per-build: auto-fit already done (or skipped on warm restart)
  const warmRef = useRef(false); // warm rebuild: keep the camera
  const post = (m: ToWorker) => workerRef.current?.postMessage(m);
  const nodesRef = useRef<GNode[]>([]);
  const linksRef = useRef<GLink[]>([]);
  const rawRef = useRef<RawGraph | null>(null);
  const pixi = useRef<PixiCtx | null>(null);
  const mod = useRef<typeof import('pixi.js') | null>(null);
  const cam = useRef({ x: 0, y: 0, k: 1 });
  const lastCam = useRef({ x: 0, y: 0, k: 1 }); // last finite camera (sanitizeCamera fallback)
  const [rebuildKey, setRebuildKey] = useState(0); // bump → destroy + rebuild the Pixi app on a fresh canvas
  const [gpuLost, setGpuLost] = useState(false);
  const [softwareMode, setSoftwareMode] = useState(false);
  const rebuildCount = useRef(0);
  const rebuilding = useRef(false);
  // Obsidian's smooth zoom: wheel sets targetScale (device px), the render loop
  // lerps scale 15% toward it per frame, anchored at the cursor when zooming in
  // and at the viewport center when zooming out.
  const zoomTarget = useRef(1);
  const zoomAnchor = useRef<{ x: number; y: number } | null>(null);
  // "Find node" jump: while set, the camera flies (pan+zoom lerp) to center
  // this node; any manual wheel/drag cancels the flight.
  const flyNode = useRef<GNode | null>(null);
  const adjRef = useRef<Map<GNode, Set<GNode>>>(new Map());
  const hover = useRef<GNode | null>(null);
  const drag = useRef<{ px: number; py: number; moved: number; dragNode?: GNode } | null>(null);
  const dragNode = useRef<GNode | null>(null);
  const rafRef = useRef<number>();
  const fullDirty = useRef(false);
  const edgesDirty = useRef(false);
  const edgesHidden = useRef(true); // edge meshes are not drawn until the layout settles
  const lastEdgeK = useRef(-1);
  const userMoved = useRef(false);
  const sref = useRef(settings);
  sref.current = settings;

  const [rawVersion, setRawVersion] = useState(0);
  const [sceneVersion, setSceneVersion] = useState(0);
  const [jumpQ, setJumpQ] = useState(''); // "Find node" query

  // Keyword match over the nodes currently on the graph: every word must appear
  // in the label or the path; tag nodes always rank first, then
  // prefix > label > path, then by degree.
  const jumpResults = useMemo(() => {
    const words = jumpQ.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const scored: { n: GNode; s: number }[] = [];
    for (const n of nodesRef.current) {
      const label = n.label.toLowerCase();
      const bare = label.startsWith('#') ? label.slice(1) : label; // tags: prefix-match without '#'
      const id = n.id.toLowerCase();
      let ok = true;
      let s = 0;
      for (const w of words) {
        if (label.includes(w)) s += bare.startsWith(w) ? 3 : 2;
        else if (id.includes(w)) s += 1;
        else {
          ok = false;
          break;
        }
      }
      if (ok) scored.push({ n, s: (n.kind === 'tag' ? 1000 : 0) + s * 10 + Math.min(n.deg, 9) });
    }
    scored.sort((a, b) => b.s - a.s || a.n.label.length - b.n.label.length);
    return scored.slice(0, 50).map((x) => x.n);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpQ, sceneVersion]);
  const [panelOpen, setPanelOpen] = useState(false); // Obsidian default: collapsed, cog only
  const [stats, setStats] = useState({ total: 0, shown: 0, orphans: 0 });
  const [buildError, setBuildError] = useState<string | null>(null);

  // ---- colour helpers -----------------------------------------------------
  const getCols = (): ColorSet => {
    const Color = mod.current!.Color;
    // Theme-aware resolution: follows var() alias chains, normalises hsl()/calc() accents
    // to rgb() and finds the themed root by *all* theme classes (see lib/cssColor.ts). The
    // numeric fallback is kept for when the palette variable is genuinely missing.
    const toInt = (name: string, fb: number) => {
      const v = resolveThemeColor(name);
      if (!v) return fb;
      try {
        return new Color(v).toNumber();
      } catch {
        return fb;
      }
    };
    return {
      accent: toInt('--interactive-accent', 0x7852ee),
      accentHover: toInt('--text-accent-hover', 0xa98bff),
      edge: toInt('--text-faint', 0x999999),
      text: toInt('--text-muted', 0x666666),
      textStrong: toInt('--text-normal', 0x222222),
      attach: 0xe0a008,
      unresolved: toInt('--text-faint', 0xaaaaaa),
      tag: 0x3aa757, // Obsidian-like green for tag nodes
      bg: toInt('--bg-primary', 0xffffff),
    };
  };

  const colorOf = (n: GNode, cols: ColorSet): number => {
    for (const g of sref.current.groups) {
      const q = g.query.trim().toLowerCase();
      if (!q) continue;
      if (
        n.label.toLowerCase().includes(q) ||
        n.id.toLowerCase().includes(q) ||
        n.tags.some((t) => t.toLowerCase().includes(q.replace(/^#/, '')))
      ) {
        try {
          return new mod.current!.Color(g.color).toNumber();
        } catch {
          /* ignore bad color */
        }
      }
    }
    if (n.kind === 'attachment') return cols.attach;
    if (n.kind === 'unresolved') return cols.unresolved;
    if (n.kind === 'tag') return cols.tag;
    return cols.text; // Obsidian draws plain notes gray, not accent-colored
  };

  // ---- rendering (camera transform + on-demand repaint) -------------------
  const scheduleRender = (full: boolean) => {
    if (full) fullDirty.current = true;
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = undefined;
      doRender();
    });
  };

  // One step of Obsidian's updateZoom(): lerp the scale 15% toward targetScale
  // around the zoom anchor. Returns true while the animation is still running.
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
    const wx = (a.x - v.x) / v.k; // world point pinned under the anchor
    const wy = (a.y - v.y) / v.k;
    e = e * 0.85 + t * 0.15;
    v.k = e / dpr;
    v.x = a.x - wx * v.k;
    v.y = a.y - wy * v.k;
    return true;
  };

  // Fly-to-node animation: ease the scale toward zoomTarget and the pan toward
  // centering the node, with the same 15%/frame lerp as Obsidian's updateZoom.
  const stepFly = (): boolean => {
    const n = flyNode.current;
    if (!n) return false;
    const v = cam.current;
    const dpr = dprNow();
    const wrap = wrapRef.current;
    const W = wrap?.clientWidth || 900;
    const H = wrap?.clientHeight || 600;
    const t = (zoomTarget.current = Math.min(SCALE_MAX, Math.max(SCALE_MIN, finiteOr(zoomTarget.current, 1))));
    let e = v.k * dpr;
    e = e * 0.85 + t * 0.15;
    v.k = e / dpr;
    const tx = W / 2 - (n.x ?? 0) * v.k;
    const ty = H / 2 - (n.y ?? 0) * v.k;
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

  // Obsidian's hover fade: nodes not linked to the highlighted node ease toward
  // alpha 0.2 (mQ lerp, 90% retained per frame). Returns true while animating.
  const stepFade = (): boolean => {
    const h = hover.current;
    const nb = h ? adjRef.current.get(h) : null;
    let moving = false;
    for (const n of nodesRef.current) {
      const target = !h || n === h || nb?.has(n) ? 1 : FADE_DIM;
      const f = n.fade ?? 1;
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
    for (const [n, sp] of p.sprites) {
      sp.alpha = (n.kind === 'unresolved' ? 0.55 : 1) * (n.fade ?? 1);
    }
  };

  const doRender = () => {
    const p = pixi.current;
    if (!p) return;
    const tick = pendingTick.current;
    if (tick) {
      pendingTick.current = null;
      applyPositions(nodesRef.current, tick, genRef.current);
      // Once the layout has mostly settled, ease out so the whole graph fits.
      if (!fittedRef.current && alphaRef.current < 0.1) {
        fittedRef.current = true;
        if (!userMoved.current) fitToView();
      }
    }
    const zooming = flyNode.current ? stepFly() : stepZoom();
    const fading = stepFade();
    applyCamera(cam.current, lastCam.current, SCALE_MIN / dprNow(), SCALE_MAX / dprNow());
    lastCam.current = { ...cam.current };
    const { x, y, k } = cam.current;
    p.world.position.set(x, y);
    p.world.scale.set(k);
    if (fullDirty.current) updatePositions();
    // edges are drawn in world space at a constant DEVICE-pixel thickness; node
    // sprites follow Obsidian's √zoom law — both need a refresh on layout
    // change, zoom change, or when the hover highlight moves.
    const kChanged = k !== lastEdgeK.current;
    const settled = alphaRef.current <= BLOOM_ALPHA;
    // During bloom the edges are an unreadable gray tangle (all nodes still sit in the
    // tiny seed disc) and cost the most fill pixels in the whole view; draw them only
    // once the layout starts settling.
    let refill = kChanged || edgesDirty.current || edgesHidden.current;
    if (!refill && (fullDirty.current || edgesStale.current)) {
      // Layout-only change: while blooming refill every 2nd frame; once settled
      // always refill (this also flushes the last skipped frame, so the final
      // positions are exact).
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
    updateLabels();
    p.render();
    // debug/testing hook: expose the live camera + the resolved palette (used by automated
    // UI checks — e.g. exercising the theme switch and asserting the label ink matches the
    // active theme's --text-normal instead of eyeballing pixels).
    (window as unknown as { __graphCam?: object }).__graphCam = {
      k,
      x,
      y,
      target: zoomTarget.current,
      dev: devScale(k),
      cols: p.cols,
      labelFill: (p.labelCache.values().next().value?.style as { fill?: number } | undefined)?.fill,
      theme: (document.querySelector(THEME_SELECTOR) as HTMLElement | null)?.className ?? null,
    };
    if (zooming || fading) scheduleRender(false);
  };

  const updatePositions = () => {
    const p = pixi.current;
    if (!p) return;
    for (const [n, sp] of p.sprites) {
      sp.x = n.x ?? 0;
      sp.y = n.y ?? 0;
    }
  };

  const applyNodeScales = () => {
    const p = pixi.current;
    if (!p) return;
    const s = sref.current;
    const k = cam.current.k || 1;
    for (const [n, sp] of p.sprites) {
      sp.scale.set(spriteScale(n, s, k));
      sp.alpha = (n.kind === 'unresolved' ? 0.55 : 1) * (n.fade ?? 1);
    }
  };

  // Stable closure (reads refs only) so drawEdges doesn't allocate one per call.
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
    // Obsidian draws edges at lineSizeMult / scale in world space (constant
    // DEVICE-pixel thickness); hovered edges are highlighted, the rest dim.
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
      arrows: s.arrows,
      radiusOf: radiusOfRef.current,
      edgeColor: p.cols.edge,
      hlColor: p.cols.accentHover,
    });
  };

  // Label string + shared style: used for both Text creation and Text-free measuring.
  const labelText = (n: GNode) => (n.label.length > 44 ? n.label.slice(0, 42) + '…' : n.label);
  const labelStyle = useRef<import('pixi.js').TextStyle | null>(null);
  // Unscaled label box per node (the string is fixed; fill colour doesn't affect metrics).
  const labelSize = useRef(new Map<GNode, { w: number; h: number }>());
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
      // LRU touch: re-insert so the Map's iteration order is least-recently-used first.
      p.labelCache.delete(n);
      p.labelCache.set(n, t);
      return t;
    }
    // Obsidian's node label style: fontSize 14 (+ getSize()/4 applied via the
    // per-node scale), default weight, no outline, resolution 2.
    t = new mod.current!.Text({
      text: labelText(n),
      style: {
        fontFamily: LABEL_FONT,
        fontSize: 14,
        fill: p.cols.textStrong,
      },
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

  const updateLabels = () => {
    const p = pixi.current;
    const wrap = wrapRef.current;
    if (!p || !wrap) return;
    const s = sref.current;
    const { x: cx, y: cy, k } = cam.current;
    const W = wrap.clientWidth;
    const H = wrap.clientHeight;
    const h = hover.current;
    const e = devScale(k);
    const rs = renderScale(k);
    const dpr = dprNow();
    // Obsidian's global text fade (device scale!): textAlpha =
    // clamp(log2(scale) + 1 − fade, 0, 1) — all labels share one zoom-driven
    // alpha, further multiplied by each node's hover-fade; hover is always 1.
    const textAlpha = Math.max(0, Math.min(1, Math.log2(e) + 1 - s.textFade));

    // Fully faded and nothing hovered: just hide whatever was visible.
    if (textAlpha <= 0.001 && !h) {
      for (const t of p.visibleLabels) t.visible = false;
      p.visibleLabels = [];
      return;
    }

    const cand: { n: GNode; sx: number; sy: number; a: number }[] = [];
    for (const n of nodesRef.current) {
      const a = n === h ? 1 : textAlpha * (n.fade ?? 1);
      if (a <= 0.02) continue;
      const sx = (n.x ?? 0) * k + cx;
      const sy = (n.y ?? 0) * k + cy;
      if (sx < -100 || sx > W + 100 || sy < -60 || sy > H + 60) continue;
      cand.push({ n, sx, sy, a });
    }
    // Label pool is bounded; prefer the hovered node, then high-degree nodes.
    cand.sort((u, v) => (v.n === h ? 1 : 0) - (u.n === h ? 1 : 0) || v.n.deg - u.n.deg);
    const MAX = Math.min(cand.length, 400);

    // Declutter: candidates are sorted hovered-first then by degree, so skip any
    // label that would overlap one already placed — hubs keep their labels and
    // the rest appear as you zoom in and they spread apart.
    // Boxes come from cached text metrics (no Text created), one grid-based
    // declutter pass decides which are placed (same result as a pairwise scan
    // in priority order), and only placed labels get a per-node Text — at most
    // LABEL_CREATE_CAP new ones per frame, the rest appear on following frames.
    const boxes: LabelBox[] = [];
    const geo: { sc: number; x: number; y: number }[] = [];
    let forceIdx = -1;
    for (let ci = 0; ci < MAX; ci++) {
      const { n, sx, sy } = cand[ci];
      const isH = n === h;
      if (isH) forceIdx = ci;
      // Obsidian: labels live in world space with scale = nodeScale and font
      // size 14 + getSize()/4, i.e. they shrink with √zoom exactly like nodes;
      // a hovered label never shrinks below 1 device pixel per font unit.
      const r = nodeRadius(n, s);
      const fontMul = (14 + r / 4) / 14;
      const sc = (isH && e < 1 ? 1 / dpr : rs) * fontMul;
      const x = sx;
      const y = sy + (r + 5) * rs + (isH ? 15 / dpr : 0);
      const z = sizeOf(n);
      const w = z.w * sc;
      geo.push({ sc, x, y });
      boxes.push({ l: x - w / 2, r: x + w / 2, t: y, b: y + z.h * sc, force: isH });
    }
    const accepted = declutter(boxes);
    const { show, pending } = pickLabelsToShow(
      accepted,
      (ci) => p.labelCache.has(cand[ci].n),
      LABEL_CREATE_CAP,
      forceIdx,
    );
    const shown: Text[] = [];
    for (let ci = 0; ci < MAX; ci++) {
      if (!show[ci]) continue;
      const { n } = cand[ci];
      const t = labelFor(n);
      const isH = n === h;
      // Keep the label ink in step with the active theme: a live theme switch must repaint
      // text that is neither hovered nor newly created. Guarded so it rewrites only on change
      // (and never re-rasterises a stable label), and `_hv`/fill are one condition so a
      // hover-to-normal transition repaints too.
      const wantFill = isH ? p.cols.accentHover : p.cols.textStrong;
      const hv = t as unknown as { _hv?: boolean };
      if (hv._hv !== isH || t.style.fill !== wantFill) {
        hv._hv = isH;
        t.style.fill = wantFill;
      }
      t.scale.set(geo[ci].sc);
      t.x = geo[ci].x;
      t.y = geo[ci].y;
      t.visible = true;
      t.alpha = cand[ci].a;
      shown.push(t);
    }
    // Hide whatever was visible last frame but isn't accepted now.
    const now = new Set(shown);
    for (const t of p.visibleLabels) if (!now.has(t)) t.visible = false;
    p.visibleLabels = shown;
    trimLabelCache();
    // Labels skipped by the per-frame creation cap appear over the next frames.
    if (pending > 0) scheduleRender(false);
  };

  // ---- scene (re)build ----------------------------------------------------
  const resizeRenderer = () => {
    const p = pixi.current;
    const wrap = wrapRef.current;
    if (!p || !wrap) return;
    const W = wrap.clientWidth || 900;
    const H = wrap.clientHeight || 600;
    p.app.renderer.resize(W, H);
  };

  const buildScene = () => {
    const p = pixi.current;
    if (!p) return;
    try {
      const Sprite = mod.current!.Sprite;
      const s = sref.current;
      p.cols = getCols();
      for (const sp of p.sprites.values()) sp.destroy();
      p.sprites.clear();
      p.nodeLayer.removeChildren();
      destroyLabels(); // cache is keyed by node objects, which change on rebuild
      if (p.edges) {
        p.edges.layer.destroy();
        p.edges = null;
      }
      {
        const nodes = nodesRef.current;
        const links = linksRef.current;
        const src = new Uint32Array(links.length);
        const tgt = new Uint32Array(links.length);
        for (let e = 0; e < links.length; e++) {
          src[e] = (links[e].source as GNode).i;
          tgt[e] = (links[e].target as GNode).i;
        }
        const layer = createEdgeLayerFor(mod.current!, p.app.renderer, links.length);
        p.edgeLayer.addChild(layer.base, layer.highlight, layer.arrows);
        p.edges = { layer, src, tgt, xs: new Float32Array(nodes.length), ys: new Float32Array(nodes.length) };
      }

      for (const n of nodesRef.current) {
        const sp = new Sprite(p.tex);
        sp.anchor.set(0.5);
        sp.tint = colorOf(n, p.cols);
        sp.scale.set(spriteScale(n, s, cam.current.k || 1));
        sp.alpha = n.kind === 'unresolved' ? 0.55 : 1;
        sp.x = n.x ?? 0;
        sp.y = n.y ?? 0;
        p.nodeLayer.addChild(sp);
        p.sprites.set(n, sp);
      }
      if (!userMoved.current && !warmRef.current) resetCamera();
      resizeRenderer();
      fullDirty.current = true;
      scheduleRender(true);
    } catch (err) {
      console.error('Pixi scene build failed:', err);
    }
  };

  // Obsidian's initial viewport: scale 1 in DEVICE pixels (no zoom-to-fit), the
  // spawn point centered — the graph blooms outward past the edges and the user
  // pans/zooms from there. In CSS pixels that's k = 1/devicePixelRatio.
  const resetCamera = () => {
    const wrap = wrapRef.current;
    const W = wrap?.clientWidth || 900;
    const H = wrap?.clientHeight || 600;
    const k = 1 / dprNow();
    cam.current = { k, x: (W / 2) * (1 - k), y: (H / 2) * (1 - k) };
    zoomTarget.current = 1; // device scale, like Obsidian's scale = targetScale = 1
    zoomAnchor.current = null;
  };

  // Animate the camera (via the fly-to animation) so every node fits the view.
  // Only zooms out: a small graph keeps Obsidian's default scale.
  const fitToView = () => {
    const nodes = nodesRef.current;
    const wrap = wrapRef.current;
    if (!nodes.length || !wrap) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of nodes) {
      x0 = Math.min(x0, n.x ?? 0);
      y0 = Math.min(y0, n.y ?? 0);
      x1 = Math.max(x1, n.x ?? 0);
      y1 = Math.max(y1, n.y ?? 0);
    }
    const W = wrap.clientWidth || 900;
    const H = wrap.clientHeight || 600;
    const PAD = 80; // room for node radius + label below the outermost nodes
    const k = Math.min((W - PAD * 2) / Math.max(1, x1 - x0), (H - PAD * 2) / Math.max(1, y1 - y0));
    const target = Math.max(SCALE_MIN, k * dprNow());
    if (!Number.isFinite(target) || !Number.isFinite(x0 + x1 + y0 + y1)) return;
    if (target >= devScale(cam.current.k)) return; // already fits
    zoomTarget.current = target;
    flyNode.current = { x: (x0 + x1) / 2, y: (y0 + y1) / 2 } as GNode;
    scheduleRender(true);
  };

  const applyDisplay = () => {
    const p = pixi.current;
    if (!p) return;
    const s = sref.current;
    p.cols = getCols();
    const k = cam.current.k || 1;
    for (const [n, sp] of p.sprites) {
      sp.tint = n === hover.current ? p.cols.accentHover : colorOf(n, p.cols);
      sp.scale.set(spriteScale(n, s, k));
    }
    // Label ink tracks the palette (see updateLabels); edges are re-styled on the next pass.
    edgesDirty.current = true;
    fullDirty.current = true;
    scheduleRender(true);
  };

  // The graph tab is restored from the saved workspace *before* App applies the saved theme,
  // and the user can toggle the theme with the graph open. In both cases getCols() has stale
  // ink (light-theme text on a dark canvas). Subscribe to the store's theme and repaint when
  // it changes so the canvas always matches the app.
  useEffect(() => {
    applyDisplay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme]);

  // ---- layout worker: one per mount -------------------------------------
  useEffect(() => {
    const w = new Worker(new URL('../workers/graphSim.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<TickMessage>) => {
      const msg = e.data;
      if (msg.gen !== genRef.current) return; // stale tick from a previous build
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

  // ---- init pixi (once) ---------------------------------------------------
  useEffect(() => {
    let destroyed = false;
    let stopWatch: (() => void) | null = null;
    rebuilding.current = false;
    (async () => {
      const PIXI = await import('pixi.js');
      if (destroyed) return;
      // Some hosts serve under a CSP without 'unsafe-eval'. PixiJS v8 generates
      // shader/UBO code via `new Function()` by default, which CSP blocks
      // ("Current environment does not allow unsafe-eval"). Importing Pixi's
      // unsafe-eval module self-installs interpreted (no-eval) polyfills for the
      // shader/UBO/uniform generators, so the WebGL renderer works regardless of
      // CSP. The import runs for its side effect and must precede app.init().
      try {
        await import('pixi.js/unsafe-eval');
      } catch {
        /* older Pixi without the subpath export — ignore */
      }
      if (destroyed) return;
      mod.current = PIXI;
      const wrap = wrapRef.current!;
      const app = new PIXI.Application();
      const canvas = canvasRef.current!;
      await app.init(pixiInitOptions(canvas, wrap.clientWidth || 900, wrap.clientHeight || 600));
      rendererRes = app.renderer.resolution || 1;
      if (destroyed) {
        app.destroy(true);
        return;
      }
      app.ticker.stop();
      const world = new PIXI.Container();
      const edgeLayer = new PIXI.Container();
      const nodeLayer = new PIXI.Container();
      const labelLayer = new PIXI.Container();
      world.addChild(edgeLayer);
      world.addChild(nodeLayer);
      app.stage.addChild(world);
      app.stage.addChild(labelLayer);
      const software = isSoftwareRenderer(app.renderer);
      if (software) {
        console.info('[graph] WebGL unavailable — using canvas renderer');
        setSoftwareMode(true);
      }

      // generateTexture output is a render texture: its pixels die with the GL context,
      // so keep this factory to regenerate it after a context restore.
      const makeDotTexture = () => {
        const cg = new PIXI.Graphics().circle(0, 0, TEXR).fill(0xffffff);
        const t = app.renderer.generateTexture({ target: cg, resolution: 2, antialias: true });
        cg.destroy();
        return t;
      };
      const tex = makeDotTexture();

      // Warm every Pixi pipeline (batch shader for Sprite/Text, mesh shader for the edge
      // and arrow meshes) in its own frame, so first-use shader compile/link is not
      // lumped into the first real graph frame. Drawn to the CANVAS (default target), not
      // an offscreen texture: some backends (e.g. SwiftShader) key pipelines on the
      // attachment format and compile lazily at first draw. Pixi skips a renderable when
      // groupAlpha / worldAlpha is 0 (Container.isRenderable, RenderGroup.isRenderable), so
      // use a tiny non-zero alpha (quantised to 1/255 in the vertex colour) to keep the draw
      // effectively invisible. The next real render clears the canvas.
      // warm the GL pipelines before the first real frame, in one task: a throwaway
      // scene holding every renderable the view uses (node sprite, label Text, edge mesh
      // with its highlight and arrows). One draw hits all of them, so the renderer's
      // lazy compile/link happens here instead of on the graph's opening frame.
      const WARM_ALPHA = 0.004;
      const edgeInput = (arrows: boolean, hovered: number) => ({
        xs: [2, 12],
        ys: [2, 12],
        src: new Uint32Array([0]),
        tgt: new Uint32Array([1]),
        hovered,
        bloom: false,
        linkThickness: 1,
        k: 4,
        dpr: 1,
        arrows,
        radiusOf: () => 2,
        edgeColor: 0xffffff,
        hlColor: 0xffffff,
      });
      if (supportsMesh(app.renderer)) try {
        const root = new PIXI.Container();
        const sprite = new PIXI.Sprite(tex);
        sprite.scale.set(0.5);
        const text = new PIXI.Text({
          text: 'A',
          style: { fontFamily: LABEL_FONT, fontSize: 14, fill: 0xffffff },
          resolution: 2,
        });
        const layer = createEdgeLayerFor(PIXI, app.renderer, 1);
        layer.update(edgeInput(true, 0)); // hovered=0 → highlight drawn; arrows on
        root.addChild(sprite, text, layer.base, layer.highlight, layer.arrows);
        root.alpha = WARM_ALPHA;
        root.position.set(8, 8);
        try {
          app.renderer.render({ container: root });
          // Drain the GL command queue inside this task so a pipeline's compile/link cost
          // is paid here and not lumped into the next sync point.
          (app.renderer as unknown as { gl?: { finish?: () => void } }).gl?.finish?.();
        } finally {
          root.destroy();
          sprite.destroy();
          text.destroy({ texture: true });
          layer.destroy();
        }
      } catch (e) {
        console.warn('[graph] pipeline warm-up failed', e);
      }
      if (destroyed) {
        app.destroy(true, { children: true, texture: true });
        return;
      }

      pixi.current = {
        app,
        render: guardedRender(() => app.render(), 'graph'),
        world,
        edgeLayer,
        nodeLayer,
        labelLayer,
        tex,
        sprites: new Map(),
        labelCache: new Map(),
        visibleLabels: [],
        edges: null,
        cols: getCols(),
      };
      buildScene(); // builds from current data (or nothing yet)
      stopWatch = watchContextLoss(canvas, {
        onRestored: () => {
          const cur = pixi.current;
          if (!cur || destroyed) return;
          const old = cur.tex;
          cur.tex = makeDotTexture();
          buildScene(); // re-creates sprites (new texture) and edge meshes (fresh buffers)
          old.destroy(true);
          edgesDirty.current = true;
          scheduleRender(true);
        },
        onGiveUp: () => {
          if (destroyed) return;
          if (rebuildCount.current < MAX_REBUILDS) {
            rebuildCount.current++;
            rebuilding.current = true;
            setRebuildKey((n) => n + 1);
          } else {
            setGpuLost(true);
          }
        },
      });
    })();
    return () => {
      destroyed = true;
      stopWatch?.();
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      const p = pixi.current;
      if (p) {
        destroyLabels();
        p.edges?.layer.destroy();
        p.edges = null;
        try {
          // On a rebuild React swaps the keyed canvas itself; on unmount Pixi removes it.
          p.app.destroy(!rebuilding.current, { children: true, texture: true });
        } catch (err) {
          console.warn('[graph] app.destroy failed', err);
        }
        pixi.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rebuildKey]);

  // Pane ⋯ menu → "Copy screenshot": extract the Pixi stage to a PNG.
  // (Reading the WebGL canvas directly would be blank — no preserveDrawingBuffer.)
  useEffect(() => {
    const onShot = async () => {
      const p = pixi.current;
      if (!p) return;
      try {
        p.app.render();
        const src = p.app.renderer.extract.canvas(p.app.stage) as HTMLCanvasElement;
        const out = document.createElement('canvas');
        out.width = src.width;
        out.height = src.height;
        const ctx = out.getContext('2d')!;
        // resolved theme bg, so a dark-theme screenshot is not pasted on white
        ctx.fillStyle = '#' + p.cols.bg.toString(16).padStart(6, '0');
        ctx.fillRect(0, 0, out.width, out.height);
        ctx.drawImage(src, 0, 0);
        const blob = await new Promise<Blob | null>((res) => out.toBlob(res, 'image/png'));
        if (!blob) throw new Error('toBlob failed');
        if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
          useStore.getState().notify('Graph screenshot copied');
        } else {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = 'graph.png';
          a.click();
          URL.revokeObjectURL(a.href);
          useStore.getState().notify('Graph screenshot downloaded');
        }
      } catch {
        useStore.getState().notify('Screenshot failed');
      }
    };
    window.addEventListener('wo-graph-screenshot', onShot);
    return () => window.removeEventListener('wo-graph-screenshot', onShot);
  }, []);

  // fetch the raw graph once
  useEffect(() => {
    let cancelled = false;
    api
      .graph()
      .then((g) => {
        if (cancelled) return;
        rawRef.current = g as RawGraph;
        setRawVersion((v) => v + 1);
      })
      .catch(() => {
        rawRef.current = { nodes: [], edges: [] };
        setRawVersion((v) => v + 1);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // (re)build filtered graph + simulation whenever the structural filters change
  useEffect(() => {
    const raw = rawRef.current;
    if (!raw) return;
    const s = sref.current;

    try {
      const byId = new Map<string, GNode>();
      for (const n of raw.nodes) {
        if (n.kind === 'attachment' && !s.attachments) continue;
        if (n.kind === 'unresolved' && s.existingOnly) continue;
        byId.set(n.id, { id: n.id, label: n.label, kind: n.kind, tags: n.tags ?? [], deg: 0, i: 0 });
      }
      if (s.tags) {
        for (const n of raw.nodes) {
          if (!byId.has(n.id) || !n.tags) continue;
          for (const tag of n.tags) {
            const id = `tag:${tag}`;
            if (!byId.has(id)) byId.set(id, { id, label: '#' + tag, kind: 'tag', tags: [], deg: 0, i: 0 });
          }
        }
      }

      const pairs: { source: string; target: string }[] = [];
      for (const e of raw.edges) {
        if (byId.has(e.source) && byId.has(e.target)) pairs.push({ source: e.source, target: e.target });
      }
      if (s.tags) {
        for (const n of raw.nodes) {
          if (!byId.has(n.id) || !n.tags) continue;
          for (const tag of n.tags) pairs.push({ source: n.id, target: `tag:${tag}` });
        }
      }

      let nodeList = [...byId.values()];
      const q = s.search.trim().toLowerCase();
      if (q) {
        const keep = new Set(
          nodeList
            .filter((n) => n.label.toLowerCase().includes(q) || n.id.toLowerCase().includes(q))
            .map((n) => n.id),
        );
        nodeList = nodeList.filter((n) => keep.has(n.id));
      }

      let ids = new Set(nodeList.map((n) => n.id));
      let pairList = pairs.filter((l) => ids.has(l.source) && ids.has(l.target));

      const deg = new Map<string, number>();
      for (const l of pairList) {
        deg.set(l.source, (deg.get(l.source) ?? 0) + 1);
        deg.set(l.target, (deg.get(l.target) ?? 0) + 1);
      }
      nodeList.forEach((n) => (n.deg = deg.get(n.id) ?? 0));

      const orphanCount = nodeList.filter((n) => n.kind === 'note' && (deg.get(n.id) ?? 0) === 0).length;

      if (!s.orphans) {
        nodeList = nodeList.filter((n) => (deg.get(n.id) ?? 0) > 0);
        ids = new Set(nodeList.map((n) => n.id));
        pairList = pairList.filter((l) => ids.has(l.source) && ids.has(l.target));
      }

      const nodeMap = new Map(nodeList.map((n) => [n.id, n] as const));
      const linkList: GLink[] = [];
      const adj = new Map<GNode, Set<GNode>>();
      for (const l of pairList) {
        const a = nodeMap.get(l.source);
        const b = nodeMap.get(l.target);
        if (a && b) {
          linkList.push({ source: a, target: b });
          if (!adj.has(a)) adj.set(a, new Set());
          if (!adj.has(b)) adj.set(b, new Set());
          adj.get(a)!.add(b);
          adj.get(b)!.add(a);
        }
      }
      nodeList.forEach((n) => (n.fade = 1));
      adjRef.current = adj;

      const prevPos = new Map<string, { x: number; y: number }>();
      for (const n of nodesRef.current) {
        if (Number.isFinite(n.x) && Number.isFinite(n.y)) prevPos.set(n.id, { x: n.x!, y: n.y! });
      }
      const hadNodes = nodesRef.current.length > 0;
      nodesRef.current = nodeList;
      linksRef.current = linkList;
      setBuildError(null);
      setStats({
        total: raw.nodes.filter((n) => n.kind === 'note').length,
        shown: nodeList.length,
        orphans: orphanCount,
      });

      const wrap = wrapRef.current!;
      const W = wrap.clientWidth || 900;
      const H = wrap.clientHeight || 600;

      // Position retention: nodes that survive a rebuild keep their spot, new
      // ones spawn next to a neighbour (else the center). A mostly-retained
      // layout restarts warm (low alpha, no camera reset / refit). Otherwise
      // it's Obsidian's "big-bang" from a tiny phyllotaxis disc at the center.
      nodeList.forEach((n, i) => (n.i = i));
      const seed = seedPositions(nodeList, prevPos, W, H, (i) => {
        const set = adj.get(nodeList[i]);
        return set ? [...set].map((m) => m.i) : [];
      });
      nodeList.forEach((n, i) => {
        n.x = seed.x[i];
        n.y = seed.y[i];
      });
      const warm = hadNodes && seed.retained >= RETAIN_THRESHOLD;
      warmRef.current = warm;

      // Obsidian's exact simulation (sim.js) runs in the worker.
      const gen = ++genRef.current;
      pendingTick.current = null;
      if (!warm) userMoved.current = false;
      // Obsidian opens at scale 1 and lets the graph bloom past the edges; on a
      // real vault that leaves most nodes off-screen. Once the layout has mostly
      // settled, ease out (never in) so the whole graph fits — unless the user
      // already took the camera. Not on a warm restart.
      fittedRef.current = warm;
      const links = new Uint32Array(linkList.length * 2);
      linkList.forEach((l, k) => {
        links[2 * k] = (l.source as GNode).i;
        links[2 * k + 1] = (l.target as GNode).i;
      });
      post({
        type: 'init',
        gen,
        nodes: nodeList.map((n) => ({ deg: n.deg, x: n.x ?? 0, y: n.y ?? 0 })),
        links,
        params: forceParams(s),
        W,
        H,
        alpha: warm ? 0.3 : 1,
      });
      setSceneVersion((v) => v + 1); // tell the renderer to (re)create sprites
    } catch (err) {
      console.error('Graph build failed:', err);
      genRef.current++;
      pendingTick.current = null;
      post({ type: 'stop' });
      nodesRef.current = [];
      linksRef.current = [];
      setBuildError('Could not render the graph with the current filters.');
      setSceneVersion((v) => v + 1);
    }

    return () => {
      // drop any in-flight ticks of this build; the next build re-inits the worker
      genRef.current++;
      pendingTick.current = null;
      post({ type: 'stop' });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawVersion, settings.tags, settings.attachments, settings.existingOnly, settings.orphans, settings.search]);

  // rebuild the Pixi scene whenever the data changes (and once Pixi is ready)
  useEffect(() => {
    if (pixi.current) buildScene();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sceneVersion]);

  // forces changed → update in place and reheat
  useEffect(() => {
    post({ type: 'forces', params: forceParams(sref.current) }); // worker reheats to alpha .3, like Obsidian
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.repelForce, settings.linkForce, settings.linkDistance, settings.centerForce]);

  // display-only changes → re-tint / re-scale + repaint
  useEffect(() => {
    applyDisplay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.nodeSize, settings.linkThickness, settings.textFade, settings.arrows, settings.groups]);

  // repaint + resize on container resize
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

  // smooth cursor-anchored zoom (native non-passive wheel listener)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Obsidian's onWheel: targetScale ×= 1.5^(−ΔY/120) clamped to [1/128, 8]
    // (device scale); zooming IN anchors at the cursor, zooming OUT at the
    // viewport center. The actual scale eases toward the target in stepZoom().
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 40;
      else if (e.deltaMode === 2) dy *= 800;
      flyNode.current = null; // manual zoom cancels a fly-to-node in progress
      const t = Math.min(SCALE_MAX, Math.max(SCALE_MIN, zoomTarget.current * Math.pow(1.5, -dy / 120)));
      zoomTarget.current = t;
      if (t < cam.current.k * dprNow()) {
        zoomAnchor.current = null; // zoom out: anchor at viewport center
      } else {
        const rect = canvas.getBoundingClientRect();
        zoomAnchor.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      }
      userMoved.current = true;
      scheduleRender(false);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rebuildKey]);

  // ---- touch interactions (mobile): 1 finger = pan, pinch = zoom, tap = open node ----
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const st: {
      pts: Map<number, { x: number; y: number }>;
      mode: 'pan' | 'pinch' | 'node' | null;
      px: number;
      py: number;
      moved: number;
      dist: number;
      grabNode?: GNode | null;
      timer?: number;
    } = { pts: new Map(), mode: null, px: 0, py: 0, moved: 0, dist: 0, grabNode: null };

    const twoPts = () => {
      const v = [...st.pts.values()];
      return v.length >= 2 ? ([v[0], v[1]] as const) : null;
    };
    const mid = () => {
      const p = twoPts();
      return p ? { x: (p[0].x + p[1].x) / 2, y: (p[0].y + p[1].y) / 2 } : { x: 0, y: 0 };
    };
    const spread = () => {
      const p = twoPts();
      return p ? Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) || 1 : 1;
    };

    const onStart = (e: TouchEvent) => {
      e.preventDefault();
      for (const t of Array.from(e.changedTouches)) st.pts.set(t.identifier, { x: t.clientX, y: t.clientY });
      if (st.pts.size === 1) {
        const p = [...st.pts.values()][0];
        st.mode = 'pan';
        st.px = p.x;
        st.py = p.y;
        st.moved = 0;
        // Long-press on a node grabs it for dragging (pinned in the worker), like the
        // mouse drag; moving or lifting before the timer just pans/taps.
        const n = nodeAt(p.x, p.y);
        st.grabNode = n && n.kind !== 'tag' ? n : null;
        if (st.grabNode) {
          st.timer = window.setTimeout(() => {
            st.timer = undefined;
            if (st.mode === 'pan' && st.moved < 12 && st.grabNode) {
              st.mode = 'node';
              const w = toWorld(st.px, st.py);
              st.grabNode.x = w.x;
              st.grabNode.y = w.y;
              post({ type: 'pin', i: st.grabNode.i, x: w.x, y: w.y });
              flyNode.current = null;
              setHover(st.grabNode); // keep the node's relations lit while dragging
            }
          }, 300);
        }
      } else if (st.pts.size >= 2) {
        if (st.timer) { clearTimeout(st.timer); st.timer = undefined; }
        if (st.grabNode) {
          if (st.mode === 'node') { post({ type: 'unpin', i: st.grabNode.i }); setHover(null); }
          st.grabNode = null;
        }
        const m = mid();
        st.mode = 'pinch';
        st.px = m.x;
        st.py = m.y;
        st.dist = spread();
        st.moved = 999; // a pinch that drops to one finger must not count as a tap
      }
    };
    const onMove = (e: TouchEvent) => {
      e.preventDefault();
      if (!st.mode) return;
      for (const t of Array.from(e.changedTouches)) if (st.pts.has(t.identifier)) st.pts.set(t.identifier, { x: t.clientX, y: t.clientY });
      flyNode.current = null; // manual gesture cancels a fly-to-node in progress
      if (st.mode === 'node' && st.grabNode && st.pts.size === 1) {
        const p = [...st.pts.values()][0];
        const w = toWorld(p.x, p.y);
        st.grabNode.x = w.x;
        st.grabNode.y = w.y;
        post({ type: 'move', i: st.grabNode.i, x: w.x, y: w.y });
        st.px = p.x;
        st.py = p.y;
        st.moved = 999; // never treat as a tap
        userMoved.current = true;
        scheduleRender(true);
      } else if (st.mode === 'pinch' && st.pts.size >= 2) {
        const m = mid();
        const d = spread();
        cam.current.x += m.x - st.px;
        cam.current.y += m.y - st.py;
        const t = Math.min(SCALE_MAX, Math.max(SCALE_MIN, zoomTarget.current * (d / st.dist)));
        zoomTarget.current = t;
        const rect = canvas.getBoundingClientRect();
        zoomAnchor.current = t < cam.current.k * dprNow() ? null : { x: m.x - rect.left, y: m.y - rect.top };
        st.dist = d;
        st.px = m.x;
        st.py = m.y;
      } else if (st.mode === 'pan' && st.pts.size === 1) {
        const p = [...st.pts.values()][0];
        cam.current.x += p.x - st.px;
        cam.current.y += p.y - st.py;
        st.moved += Math.abs(p.x - st.px) + Math.abs(p.y - st.py);
        st.px = p.x;
        st.py = p.y;
      }
      userMoved.current = true;
      scheduleRender(false);
    };
    const onEnd = (e: TouchEvent) => {
      e.preventDefault();
      for (const t of Array.from(e.changedTouches)) st.pts.delete(t.identifier);
      if (st.pts.size === 0) {
        if (st.timer) { clearTimeout(st.timer); st.timer = undefined; }
        if (st.mode === 'node' && st.grabNode) {
          post({ type: 'unpin', i: st.grabNode.i });
          st.grabNode = null;
          setHover(null); // touch has no mousemove to clear the highlight
        }
        if (st.mode === 'pan' && st.moved < 10) {
          const t0 = e.changedTouches[0];
          const n = nodeAt(t0.clientX, t0.clientY);
          if (n) {
            if (n.kind === 'note') openFile(n.id);
            else if (n.kind === 'tag') searchFor(`tag:${n.id.slice(4)}`);
          }
        }
        st.mode = null;
      } else if (st.pts.size === 1 && st.mode === 'pinch') {
        st.grabNode = null; // a leftover finger after pinch just pans
        st.mode = 'pan'; // one finger left after a pinch: keep panning
        const p = [...st.pts.values()][0];
        st.px = p.x;
        st.py = p.y;
      }
    };

    canvas.addEventListener('touchstart', onStart, { passive: false });
    canvas.addEventListener('touchmove', onMove, { passive: false });
    canvas.addEventListener('touchend', onEnd, { passive: false });
    canvas.addEventListener('touchcancel', onEnd, { passive: false });
    return () => {
      canvas.removeEventListener('touchstart', onStart);
      canvas.removeEventListener('touchmove', onMove);
      canvas.removeEventListener('touchend', onEnd);
      canvas.removeEventListener('touchcancel', onEnd);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rebuildKey]);

  // ---- pointer interactions ----------------------------------------------
  const nodeAt = (clientX: number, clientY: number): GNode | null => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    const { x: cx, y: cy, k } = cam.current;
    const s = sref.current;
    let best: GNode | null = null;
    let bestD = Infinity;
    for (const n of nodesRef.current) {
      const px = (n.x ?? 0) * k + cx;
      const py = (n.y ?? 0) * k + cy;
      const d = Math.hypot(px - mx, py - my);
      if (d < Math.max(12, screenRadius(n, s, k) + 2) && d < bestD) {
        bestD = d;
        best = n;
      }
    }
    return best;
  };

  const setHover = (n: GNode | null) => {
    if (n === hover.current) return;
    const p = pixi.current;
    if (p) {
      const prev = hover.current;
      if (prev) {
        const sp = p.sprites.get(prev);
        if (sp) sp.tint = colorOf(prev, p.cols);
      }
      if (n) {
        const sp = p.sprites.get(n);
        if (sp) sp.tint = p.cols.accentHover;
      }
    }
    hover.current = n;
    edgesDirty.current = true; // hovered node's edges get the highlight color
    if (canvasRef.current) canvasRef.current.style.cursor = n ? 'pointer' : 'grab';
    scheduleRender(false);
  };

  // "Find node" jump: fly the camera to the node (zoom in to at least 2× device
  // scale) and light it up like a hover until the user moves the mouse.
  const flyTo = (n: GNode) => {
    zoomTarget.current = Math.min(SCALE_MAX, Math.max(2, devScale(cam.current.k)));
    flyNode.current = n;
    userMoved.current = true;
    setHover(n);
    scheduleRender(false);
  };

  // Node drag (dragNode): pinching a node with the mouse pins it in the worker
  // sim (which reheats, alphaTarget .3, like Obsidian's panel); releasing
  // unpins so physics resumes. Clicks without movement still open the note.
  const toWorld = (clientX: number, clientY: number) => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const { x: cx, y: cy, k } = cam.current;
    return { x: (clientX - rect.left - cx) / k, y: (clientY - rect.top - cy) / k };
  };
  const onDown = (e: React.MouseEvent) => {
    const n = nodeAt(e.clientX, e.clientY);
    drag.current = { px: e.clientX, py: e.clientY, moved: 0, dragNode: n ?? undefined };
    if (n && n.kind !== 'tag') {
      const w = toWorld(e.clientX, e.clientY);
      n.x = w.x; n.y = w.y;
      dragNode.current = n;
      post({ type: 'pin', i: n.i, x: w.x, y: w.y });
      flyNode.current = null;
      setHover(n); // highlight the node + its edges while dragging (Obsidian parity)
    }
  };
  const onMove = (e: React.MouseEvent) => {
    if (drag.current) {
      const dx = e.clientX - drag.current.px;
      const dy = e.clientY - drag.current.py;
      drag.current.px = e.clientX;
      drag.current.py = e.clientY;
      drag.current.moved += Math.abs(dx) + Math.abs(dy);
      if (dragNode.current) {
        const w = toWorld(e.clientX, e.clientY);
        dragNode.current.x = w.x;
        dragNode.current.y = w.y;
        post({ type: 'move', i: dragNode.current.i, x: w.x, y: w.y });
        userMoved.current = true;
        scheduleRender(true);
      } else {
        cam.current.x += dx;
        cam.current.y += dy;
        flyNode.current = null; // manual pan cancels a fly-to-node in progress
        userMoved.current = true;
        scheduleRender(false);
      }
    } else {
      setHover(nodeAt(e.clientX, e.clientY));
    }
  };
  const onUp = (e: React.MouseEvent) => {
    const d = drag.current;
    drag.current = null;
    if (dragNode.current) {
      post({ type: 'unpin', i: dragNode.current.i });
      dragNode.current = null;
    }
    if (d && d.moved < 5) {
      const n = nodeAt(e.clientX, e.clientY);
      if (!n) return;
      if (n.kind === 'note') openFile(n.id);
      else if (n.kind === 'tag') searchFor(`tag:${n.id.slice(4)}`);
    }
  };

  return (
    <div className="graph-view">
      <div className="graph-canvas-wrap" ref={wrapRef}>
        <canvas
          key={rebuildKey}
          ref={canvasRef}
          style={{ cursor: 'grab', position: 'absolute', inset: 0 }}
          onMouseDown={onDown}
          onMouseMove={onMove}
          onMouseUp={onUp}
          onMouseLeave={() => {
            drag.current = null;
            setHover(null);
          }}
        />
        {softwareMode && !gpuLost && (
          <div
            role="status"
            style={{ position: 'absolute', top: 8, left: '50%', transform: 'translateX(-50%)', padding: '4px 10px', borderRadius: 6, fontSize: 12, background: 'var(--bg-secondary)', color: 'var(--text-normal)', border: '1px solid var(--background-modifier-border)', zIndex: 5, pointerEvents: 'none', maxWidth: '90%', textAlign: 'center' }}
          >
            No GPU acceleration — graph runs in slow software mode. Enable Settings → System and performance → “Use graphics acceleration when available”.
          </div>
        )}
        {gpuLost && (
          <div
            role="alert"
            style={{ position: 'absolute', top: 8, left: '50%', transform: 'translateX(-50%)', padding: '4px 10px', borderRadius: 6, fontSize: 12, background: 'var(--bg-secondary)', color: 'var(--text-normal)', border: '1px solid var(--background-modifier-border)', zIndex: 5 }}
          >
            Graph renderer lost the GPU — reload to retry
          </div>
        )}
        <div className="graph-node-search">
          <Icon name="search" size={14} />
          <input
            value={jumpQ}
            placeholder="Find node…"
            spellCheck={false}
            onChange={(e) => setJumpQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && jumpResults.length) {
                flyTo(jumpResults[0]);
                setJumpQ('');
              } else if (e.key === 'Escape') {
                setJumpQ('');
              }
            }}
          />
          {jumpQ.trim() !== '' && (
            <div className="graph-node-results">
              {jumpResults.length === 0 && <div className="graph-node-empty">No matching nodes</div>}
              {jumpResults.map((n) => (
                <button
                  key={n.id}
                  className="graph-node-result"
                  onClick={() => {
                    flyTo(n);
                    setJumpQ('');
                  }}
                >
                  <span className={`gnr-label gnr-${n.kind}`}>{n.label}</span>
                  {n.kind === 'note' && n.id !== n.label && <span className="gnr-path">{n.id}</span>}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="graph-hint">
          {stats.shown} nodes · {stats.total} notes · {stats.orphans} orphans · scroll to zoom · drag to pan · click a tag to search
        </div>

        {buildError && (
          <div className="graph-error">
            <span>{buildError}</span>
            <button className="btn secondary" onClick={reset}>
              Reset filters
            </button>
          </div>
        )}

        {!panelOpen && (
          <button className="graph-panel-open" title="Show filters" onClick={() => setPanelOpen(true)}>
            <Icon name="settings" size={16} />
          </button>
        )}

        {panelOpen && (
          <FilterPanel
            settings={settings}
            patch={patch}
            reset={reset}
            onClose={() => setPanelOpen(false)}
            onAnimate={() => post({ type: 'reheat', alpha: 0.9 })}
          />
        )}
      </div>
    </div>
  );
}

// ----------------------------------------------------------------------------
// Filter panel (Obsidian parity)
// ----------------------------------------------------------------------------

const GROUP_COLORS = ['#e0a008', '#13a8cd', '#3aa757', '#e5534b', '#9b6dff', '#e668c0'];

function FilterPanel({
  settings: s,
  patch,
  reset,
  onClose,
  onAnimate,
}: {
  settings: GraphSettings;
  patch: (p: Partial<GraphSettings>) => void;
  reset: () => void;
  onClose: () => void;
  onAnimate: () => void;
}) {
  // Local text so typing stays instant; the (expensive) graph rebuild fires after 200 ms idle.
  const [searchText, setSearchText] = useState(s.search);
  const searchTimer = useRef<number>();
  useEffect(() => {
    // external change (e.g. reset) → sync, dropping any pending debounced patch
    if (searchTimer.current) {
      clearTimeout(searchTimer.current);
      searchTimer.current = undefined;
    }
    setSearchText(s.search);
  }, [s.search]);
  useEffect(
    () => () => {
      if (searchTimer.current) clearTimeout(searchTimer.current);
    },
    [],
  );
  const addGroup = () =>
    patch({
      groups: [...s.groups, { query: '', color: GROUP_COLORS[s.groups.length % GROUP_COLORS.length] }],
    });
  const setGroup = (i: number, g: Partial<{ query: string; color: string }>) =>
    patch({ groups: s.groups.map((x, j) => (j === i ? { ...x, ...g } : x)) });
  const delGroup = (i: number) => patch({ groups: s.groups.filter((_, j) => j !== i) });

  return (
    <div className="graph-panel">
      <Section
        title="Filters"
        actions={
          <>
            <button className="nav-action" title="Reset to defaults" onClick={reset}>
              <Icon name="refresh-cw" size={14} />
            </button>
            <button className="nav-action" title="Close" onClick={onClose}>
              <Icon name="x" size={14} />
            </button>
          </>
        }
      >
        <input
          className="text-input"
          placeholder="Search files..."
          value={searchText}
          onChange={(e) => {
            const v = e.target.value;
            setSearchText(v);
            if (searchTimer.current) clearTimeout(searchTimer.current);
            searchTimer.current = window.setTimeout(() => {
              searchTimer.current = undefined;
              patch({ search: v });
            }, 200);
          }}
        />
        <Toggle label="Tags" checked={s.tags} onChange={(v) => patch({ tags: v })} />
        <Toggle label="Attachments" checked={s.attachments} onChange={(v) => patch({ attachments: v })} />
        <Toggle label="Existing files only" checked={s.existingOnly} onChange={(v) => patch({ existingOnly: v })} />
        <Toggle label="Orphans" checked={s.orphans} onChange={(v) => patch({ orphans: v })} />
      </Section>

      <Section title="Groups">
        <button className="btn" style={{ width: '100%' }} onClick={addGroup}>
          New group
        </button>
        {s.groups.map((g, i) => (
          <div className="graph-group-row" key={i}>
            <input
              type="color"
              className="graph-color"
              value={g.color}
              onChange={(e) => setGroup(i, { color: e.target.value })}
            />
            <input
              className="text-input"
              placeholder="Search query"
              value={g.query}
              onChange={(e) => setGroup(i, { query: e.target.value })}
            />
            <button className="nav-action" title="Remove group" onClick={() => delGroup(i)}>
              <Icon name="x" size={14} />
            </button>
          </div>
        ))}
      </Section>

      <Section title="Display">
        <Toggle label="Arrows" checked={s.arrows} onChange={(v) => patch({ arrows: v })} />
        <Slider label="Text fade threshold" min={-3} max={3} step={0.1} value={s.textFade} onChange={(v) => patch({ textFade: v })} />
        <Slider label="Node size" min={0.1} max={5} step={0.1} value={s.nodeSize} onChange={(v) => patch({ nodeSize: v })} />
        <Slider label="Link thickness" min={0.1} max={5} step={0.1} value={s.linkThickness} onChange={(v) => patch({ linkThickness: v })} />
        <button className="btn" style={{ width: '100%', marginTop: 6 }} onClick={onAnimate}>
          Animate
        </button>
      </Section>

      <Section title="Forces">
        <Slider label="Center force" min={0} max={1} step={0.01} value={s.centerForce} onChange={(v) => patch({ centerForce: v })} />
        <Slider label="Repel force" min={0} max={20} step={0.1} value={s.repelForce} onChange={(v) => patch({ repelForce: v })} />
        <Slider label="Link force" min={0} max={1} step={0.01} value={s.linkForce} onChange={(v) => patch({ linkForce: v })} />
        <Slider label="Link distance" min={30} max={500} step={1} value={s.linkDistance} onChange={(v) => patch({ linkDistance: v })} />
      </Section>
    </div>
  );
}

function Section({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <div className="graph-section">
      <div className="graph-section-head">
        <button className="graph-section-title" onClick={() => setOpen((o) => !o)}>
          <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
          {title}
        </button>
        <span style={{ flex: 1 }} />
        {actions}
      </div>
      {open && <div className="graph-section-body">{children}</div>}
    </div>
  );
}

function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="graph-row">
      <span className="graph-row-label">{label}</span>
      <button
        className={`graph-switch ${checked ? 'on' : ''}`}
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
      >
        <span className="graph-knob" />
      </button>
    </div>
  );
}

function Slider({
  label,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="graph-slider">
      <span className="graph-row-label">{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        title={String(value)}
        onChange={(e) => onChange(parseFloat(e.target.value))}
      />
    </div>
  );
}
