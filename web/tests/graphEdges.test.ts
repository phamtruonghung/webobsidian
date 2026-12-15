import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrowIndices, edgeIndices, edgeStyle, fillArrows, fillEdgeQuads } from '../src/lib/graphEdges';

const near = (a: number, b: number, eps = 1e-5) => assert.ok(Math.abs(a - b) < eps, `${a} !~ ${b}`);

test('edgeIndices: 2 triangles per quad', () => {
  const i = edgeIndices(2);
  assert.deepEqual(Array.from(i), [0, 1, 2, 1, 3, 2, 4, 5, 6, 5, 7, 6]);
  assert.equal(edgeIndices(0).length, 0);
});

test('arrowIndices: 1 triangle per edge', () => {
  assert.deepEqual(Array.from(arrowIndices(2)), [0, 1, 2, 3, 4, 5]);
});

test('fillEdgeQuads: corners lie halfWidth perpendicular to the segment', () => {
  const xs = [0, 10];
  const ys = [0, 0];
  const out = new Float32Array(8);
  fillEdgeQuads(out, xs, ys, Uint32Array.of(0), Uint32Array.of(1), 2);
  assert.deepEqual(Array.from(out), [0, 2, 0, -2, 10, 2, 10, -2]);
  // diagonal segment: every corner is exactly halfWidth from the axis
  const d = new Float32Array(8);
  fillEdgeQuads(d, [0, 3], [0, 4], Uint32Array.of(0), Uint32Array.of(1), 1.5);
  for (let v = 0; v < 4; v++) {
    const px = d[v * 2];
    const py = d[v * 2 + 1];
    const t = (px * 3 + py * 4) / 25;
    near(Math.hypot(px - 3 * t, py - 4 * t), 1.5);
  }
});

test('fillEdgeQuads: excluded and zero-length edges are degenerate', () => {
  const xs = [0, 10, 5];
  const ys = [0, 0, 5];
  const src = Uint32Array.of(0, 1, 2);
  const tgt = Uint32Array.of(1, 2, 2); // edge 2 is zero-length
  const out = new Float32Array(24).fill(99);
  fillEdgeQuads(out, xs, ys, src, tgt, 1, (e) => e !== 0);
  assert.deepEqual(Array.from(out.slice(0, 8)), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(out.slice(16, 24)), [5, 5, 5, 5, 5, 5, 5, 5]);
  assert.notDeepEqual(Array.from(out.slice(8, 16)), Array.from(out.slice(0, 8)));
  const mask = Uint8Array.of(1, 0, 1);
  fillEdgeQuads(out, xs, ys, src, tgt, 1, mask);
  assert.deepEqual(Array.from(out.slice(8, 16)), [10, 0, 10, 0, 10, 0, 10, 0]);
  assert.notEqual(out[1], 0);
});

test('fillArrows: tip and wings match the original formula', () => {
  const xs = [0, 10];
  const ys = [0, 10];
  const out = new Float32Array(6);
  fillArrows(out, xs, ys, Uint32Array.of(0), Uint32Array.of(1), 4, () => 3);
  const ang = Math.atan2(10, 10);
  const tx = 10 - Math.cos(ang) * 3;
  const ty = 10 - Math.sin(ang) * 3;
  near(out[0], tx);
  near(out[1], ty);
  near(out[2], tx - Math.cos(ang - 0.4) * 4);
  near(out[3], ty - Math.sin(ang - 0.4) * 4);
  near(out[4], tx - Math.cos(ang + 0.4) * 4);
  near(out[5], ty - Math.sin(ang + 0.4) * 4);
});

test('edgeStyle: matches the original formulas', () => {
  const s = edgeStyle(1, 2, 2);
  near(s.halfWidth, 1 / (2 * 2) / 2);
  near(s.baseAlpha, 0.4);
  near(s.arrowSize, 8 / 4);
  near(s.arrowAlpha, 0.6);
  assert.equal(edgeStyle(10, 1, 1).baseAlpha, 0.85);
  assert.equal(edgeStyle(1, 0.1, 1).arrowAlpha, 0);
  assert.ok(Number.isFinite(edgeStyle(1, 0, 1).halfWidth));
});
