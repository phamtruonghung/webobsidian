// Pure render helpers for the Issue map canvas (dependency-layer clipping/caching, camera guards, auto-fit policy).

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
export interface Cam {
  x: number;
  y: number;
  k: number;
}

export const MAX_DASHES = 400;

/** Visible world rect for a camera, grown by `margin` x the viewport size on each side. */
export function viewRect(cam: Cam, W: number, H: number, margin = 0): Rect {
  const k = cam.k || 1;
  const mx = W * margin;
  const my = H * margin;
  return {
    x0: (-mx - cam.x) / k,
    y0: (-my - cam.y) / k,
    x1: (W + mx - cam.x) / k,
    y1: (H + my - cam.y) / k,
  };
}

export function rectContains(outer: Rect, inner: Rect): boolean {
  return outer.x0 <= inner.x0 && outer.y0 <= inner.y0 && outer.x1 >= inner.x1 && outer.y1 >= inner.y1;
}

/** Parameter range [t0, t1] (distance along the unit direction from (sx,sy), 0..len) inside `r`, or null. */
export function clipRange(
  sx: number,
  sy: number,
  ux: number,
  uy: number,
  len: number,
  r: Rect,
): [number, number] | null {
  let t0 = 0;
  let t1 = len;
  const axes: [number, number, number, number][] = [
    [sx, ux, r.x0, r.x1],
    [sy, uy, r.y0, r.y1],
  ];
  for (const [o, d, lo, hi] of axes) {
    if (Math.abs(d) < 1e-12) {
      if (o < lo || o > hi) return null;
      continue;
    }
    let a = (lo - o) / d;
    let b = (hi - o) / d;
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a);
    t1 = Math.min(t1, b);
    if (t0 > t1) return null;
  }
  return [t0, t1];
}

/** Dash start/end offsets along a line of length `lineEnd`, only where it intersects `r`; at most ~`max` dashes. */
export function dashSegments(
  sx: number,
  sy: number,
  ux: number,
  uy: number,
  lineEnd: number,
  dash: number,
  gap: number,
  r: Rect | null,
  max = MAX_DASHES,
): [number, number][] {
  const out: [number, number][] = [];
  if (!(lineEnd > 0) || !(dash > 0)) return out;
  const clip = r ? clipRange(sx, sy, ux, uy, lineEnd, r) : ([0, lineEnd] as [number, number]);
  if (!clip) return out;
  const period = dash + gap;
  const step = Math.max(period, (clip[1] - clip[0]) / max);
  // keep the dash phase anchored to the line start so panning/clipping never shifts the pattern
  const first = step === period ? Math.floor(clip[0] / period) * period : clip[0];
  for (let t = first; t < clip[1]; t += step) {
    const t2 = Math.min(t + dash, lineEnd);
    if (t2 > t) out.push([t, t2]);
  }
  return out;
}

/** Set of `a\0b` keys, for reciprocal (2-cycle) lookup. */
export function pairKeys(deps: { a: { id: string }; b: { id: string } }[]): Set<string> {
  return new Set(deps.map((d) => `${d.a.id}\u0000${d.b.id}`));
}

export const isCamFinite = (c: Cam): boolean => Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.k) && c.k > 0;

export function finiteOr(v: number, fallback: number): number {
  return Number.isFinite(v) ? v : fallback;
}

/** Returns the camera if usable, else null (caller resets it). */
export function sanitizeCam(c: Cam): Cam | null {
  return isCamFinite(c) ? c : null;
}

/** Fit target (device scale) + centre for the finite nodes, or null if none / not finite. */
export function fitTarget(
  nodes: { x?: number | null; y?: number | null }[],
  W: number,
  H: number,
  pad: number,
  dpr: number,
  scaleMin: number,
): { target: number; cx: number; cy: number } | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  let any = false;
  for (const n of nodes) {
    const x = n.x;
    const y = n.y;
    if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    any = true;
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  if (!any) return null;
  const k = Math.min((W - pad * 2) / Math.max(1, x1 - x0), (H - pad * 2) / Math.max(1, y1 - y0));
  const target = Math.max(scaleMin, k * dpr);
  if (!Number.isFinite(target) || target <= 0) return null;
  return { target, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
}

/** Auto-fit runs once, when the layout has cooled, and never after the user took the camera. */
export function shouldAutoFit(s: { fitted: boolean; alpha: number; userMoved: boolean }): boolean {
  return !s.fitted && !s.userMoved && s.alpha < 0.1;
}
