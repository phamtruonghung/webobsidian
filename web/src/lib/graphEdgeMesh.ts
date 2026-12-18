import type { Mesh as PixiMesh } from 'pixi.js';
import { arrowIndices, edgeIndices, edgeStyle, fillArrows, fillEdgeQuads } from './graphEdges';

type Pixi = typeof import('pixi.js');

/** Hard cap on drawn edges per scene; the rest are dropped (with a one-time warning). */
export const MAX_EDGES = 200_000;
let warnedCap = false;

/** Alpha multiplier for base edges while a node is hovered. */
const HOVER_DIM = 0.2;

export interface EdgeLayerUpdate {
  xs: ArrayLike<number>;
  ys: ArrayLike<number>;
  src: Uint32Array;
  tgt: Uint32Array;
  /** Hovered node index, or -1. */
  hovered: number;
  /** Bloom: the graph is still expanding; its edges are an unreadable gray tangle. */
  bloom: boolean;
  linkThickness: number;
  k: number;
  dpr: number;
  arrows: boolean;
  /** World radius (+1) of the drawn target node. */
  radiusOf: (nodeIndex: number) => number;
  edgeColor: number;
  hlColor: number;
}

export interface EdgeLayer {
  base: PixiMesh;
  highlight: PixiMesh;
  arrows: PixiMesh;
  update(opts: EdgeLayerUpdate): void;
  /** Re-upload every buffer (after a GPU context restore). */
  markDirty(): void;
  destroy(): void;
}

export function createEdgeLayer(PIXI: Pixi, requestedEdgeCount: number): EdgeLayer {
  const edgeCount = Math.min(requestedEdgeCount, MAX_EDGES);
  if (requestedEdgeCount > MAX_EDGES && !warnedCap) {
    warnedCap = true;
    console.warn(`[graph] ${requestedEdgeCount} edges exceeds ${MAX_EDGES}; extra edges are not drawn`);
  }
  const quadIdx = edgeIndices(edgeCount);
  const arrowIdx = arrowIndices(edgeCount);
  const basePos = new Float32Array(edgeCount * 8);
  const hlPos = new Float32Array(edgeCount * 8);
  const arrowPos = new Float32Array(edgeCount * 6);
  const mask = new Uint8Array(edgeCount);
  const hlMask = new Uint8Array(edgeCount);

  const make = (positions: Float32Array, indices: Uint16Array | Uint32Array): PixiMesh => {
    const geometry = new PIXI.MeshGeometry({
      positions,
      uvs: new Float32Array(positions.length),
      // Pixi's GlGeometrySystem picks UNSIGNED_SHORT/INT from BYTES_PER_ELEMENT; its typings only list Uint32Array.
      indices: indices as Uint32Array,
    });
    // Large, per-frame-updated buffers: never let Pixi's batcher copy them.
    geometry.batchMode = 'no-batch';
    const mesh = new PIXI.Mesh({ geometry, texture: PIXI.Texture.WHITE });
    mesh.visible = false;
    return mesh;
  };
  const base = make(basePos, quadIdx);
  const highlight = make(hlPos, quadIdx);
  const arrows = make(arrowPos, arrowIdx);

  // In place: setting `.data` to the same array bumps _updateID and emits 'update' (re-upload).
  const touch = (mesh: PixiMesh, arr: Float32Array) => {
    mesh.geometry.getBuffer('aPosition').data = arr;
  };

  const update = (o: EdgeLayerUpdate): void => {
    if (edgeCount === 0 || o.bloom) {
      base.visible = highlight.visible = arrows.visible = false;
      return;
    }
    const src = o.src.length > edgeCount ? o.src.subarray(0, edgeCount) : o.src;
    const tgt = o.tgt.length > edgeCount ? o.tgt.subarray(0, edgeCount) : o.tgt;
    const st = edgeStyle(o.linkThickness, o.k, o.dpr);
    const h = o.hovered;
    const hasHover = h >= 0;
    let hasHl = false;
    for (let e = 0; e < edgeCount; e++) {
      const touches = hasHover && (src[e] === h || tgt[e] === h);
      mask[e] = touches ? 0 : 1;
      hlMask[e] = touches ? 1 : 0;
      if (touches) hasHl = true;
    }

    fillEdgeQuads(basePos, o.xs, o.ys, src, tgt, st.halfWidth, mask);
    touch(base, basePos);
    base.tint = o.edgeColor;
    base.alpha = st.baseAlpha * (hasHover ? HOVER_DIM : 1);
    base.visible = true;

    highlight.visible = hasHl;
    if (hasHl) {
      fillEdgeQuads(hlPos, o.xs, o.ys, src, tgt, st.halfWidth, hlMask);
      touch(highlight, hlPos);
      highlight.tint = o.hlColor;
      highlight.alpha = 0.9;
    }

    const showArrows = o.arrows && st.arrowAlpha > 0.001;
    arrows.visible = showArrows;
    if (showArrows) {
      fillArrows(arrowPos, o.xs, o.ys, src, tgt, st.arrowSize, o.radiusOf);
      touch(arrows, arrowPos);
      arrows.tint = o.edgeColor;
      arrows.alpha = st.arrowAlpha;
    }
  };

  const markDirty = (): void => {
    touch(base, basePos);
    touch(highlight, hlPos);
    touch(arrows, arrowPos);
    for (const m of [base, highlight, arrows]) m.geometry.indexBuffer.update?.();
  };

  const destroy = (): void => {
    // Mesh.destroy() leaves the geometry (and its GPU buffers) alive; destroy it explicitly.
    for (const m of [base, highlight, arrows]) {
      const geometry = m.geometry;
      m.destroy();
      geometry.destroy();
    }
  };

  return { base, highlight, arrows, update, markDirty, destroy };
}
