// Pure geometry for the graph edge/arrow meshes (no pixi import; testable in node).
// Buffers are preallocated once per scene and refilled in place every frame.

export type IndexArray = Uint16Array | Uint32Array;

/** Uint16 when every vertex index fits in 65535, else Uint32 (WebGL2 always supports it). */
export function indexArrayFor(vertexCount: number, length: number): IndexArray {
  return vertexCount <= 65535 ? new Uint16Array(length) : new Uint32Array(length);
}

/** 2 triangles per edge quad, 4 verts per edge. */
export function edgeIndices(edgeCount: number): IndexArray {
  const idx = indexArrayFor(edgeCount * 4, edgeCount * 6);
  for (let e = 0; e < edgeCount; e++) {
    const v = e * 4;
    const o = e * 6;
    idx[o] = v;
    idx[o + 1] = v + 1;
    idx[o + 2] = v + 2;
    idx[o + 3] = v + 1;
    idx[o + 4] = v + 3;
    idx[o + 5] = v + 2;
  }
  return idx;
}

/** 1 triangle per arrow, 3 verts per edge. */
export function arrowIndices(edgeCount: number): IndexArray {
  const idx = indexArrayFor(edgeCount * 3, edgeCount * 3);
  for (let i = 0; i < idx.length; i++) idx[i] = i;
  return idx;
}

/**
 * Writes 4 verts (8 floats) per edge: a quad along the segment with thickness
 * 2*halfWidth. Edges where `mask[e] === 0` (when a mask is given) or `include`
 * returns false, and zero-length edges, collapse to a degenerate quad at the source.
 * `mask` is the fast path; `include` is a convenience callback.
 */
export function fillEdgeQuads(
  out: Float32Array,
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  src: Uint32Array,
  tgt: Uint32Array,
  halfWidth: number,
  include?: ((e: number) => boolean) | Uint8Array,
): void {
  const n = src.length;
  const isFn = typeof include === 'function';
  for (let e = 0; e < n; e++) {
    const a = src[e];
    const b = tgt[e];
    const ax = xs[a];
    const ay = ys[a];
    const o = e * 8;
    let ok = true;
    if (include) ok = isFn ? (include as (e: number) => boolean)(e) : (include as Uint8Array)[e] !== 0;
    const dx = xs[b] - ax;
    const dy = ys[b] - ay;
    const len = ok && Number.isFinite(halfWidth) ? Math.hypot(dx, dy) : 0;
    if (!(len > 0) || !Number.isFinite(len)) {
      // degenerate (zero-area) quad; never emit NaN/Inf
      const fx = Number.isFinite(ax) ? ax : 0;
      const fy = Number.isFinite(ay) ? ay : 0;
      out[o] = out[o + 2] = out[o + 4] = out[o + 6] = fx;
      out[o + 1] = out[o + 3] = out[o + 5] = out[o + 7] = fy;
      continue;
    }
    const px = (-dy / len) * halfWidth;
    const py = (dx / len) * halfWidth;
    const bx = xs[b];
    const by = ys[b];
    out[o] = ax + px;
    out[o + 1] = ay + py;
    out[o + 2] = ax - px;
    out[o + 3] = ay - py;
    out[o + 4] = bx + px;
    out[o + 5] = by + py;
    out[o + 6] = bx - px;
    out[o + 7] = by - py;
  }
}

/** Writes 3 verts (6 floats) per edge: arrowhead at the target's rim. */
export function fillArrows(
  out: Float32Array,
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  src: Uint32Array,
  tgt: Uint32Array,
  size: number,
  radiusOf: (nodeIndex: number) => number,
): void {
  const n = src.length;
  for (let e = 0; e < n; e++) {
    const a = src[e];
    const b = tgt[e];
    const bx = xs[b];
    const by = ys[b];
    const ang = Math.atan2(by - ys[a], bx - xs[a]);
    const r = radiusOf(b);
    const tx = bx - Math.cos(ang) * r;
    const ty = by - Math.sin(ang) * r;
    const o = e * 6;
    if (!Number.isFinite(tx + ty + size)) {
      // degenerate (zero-area) arrow; never emit NaN/Inf
      const fx = Number.isFinite(bx) ? bx : 0;
      const fy = Number.isFinite(by) ? by : 0;
      out[o] = out[o + 2] = out[o + 4] = fx;
      out[o + 1] = out[o + 3] = out[o + 5] = fy;
      continue;
    }
    out[o] = tx;
    out[o + 1] = ty;
    out[o + 2] = tx - Math.cos(ang - 0.4) * size;
    out[o + 3] = ty - Math.sin(ang - 0.4) * size;
    out[o + 4] = tx - Math.cos(ang + 0.4) * size;
    out[o + 5] = ty - Math.sin(ang + 0.4) * size;
  }
}

export interface EdgeStyle {
  halfWidth: number;
  baseAlpha: number;
  arrowSize: number;
  arrowAlpha: number;
}

export function edgeStyle(linkThickness: number, k: number, dpr: number): EdgeStyle {
  const e = k * dpr;
  const width = linkThickness / (Math.max(1e-6, k) * dpr);
  return {
    halfWidth: width / 2,
    baseAlpha: Math.min(0.85, 0.18 + linkThickness * 0.22),
    arrowSize: (8 * Math.sqrt(linkThickness)) / e,
    arrowAlpha: 0.6 * Math.max(0, Math.min(1, 2 * (e - 0.3))),
  };
}
