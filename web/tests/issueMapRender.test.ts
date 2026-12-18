import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clipRange, dashSegments, fitTarget, pairKeys, rectContains, sanitizeCam, shouldAutoFit, viewRect,
} from '../src/lib/issueMapRender';

const R = { x0: 0, y0: 0, x1: 100, y1: 100 };

test('viewRect maps camera to world, with margin', () => {
  assert.deepEqual(viewRect({ x: 0, y: 0, k: 2 }, 200, 100), { x0: -0, y0: -0, x1: 100, y1: 50 });
  assert.deepEqual(viewRect({ x: 10, y: 0, k: 1 }, 100, 100, 1), { x0: -110, y0: -100, x1: 190, y1: 200 });
});

test('rectContains', () => {
  assert.ok(rectContains(R, { x0: 10, y0: 10, x1: 90, y1: 90 }));
  assert.ok(!rectContains(R, { x0: -1, y0: 10, x1: 90, y1: 90 }));
});

test('clipRange clips, rejects, and handles axis-parallel lines', () => {
  assert.deepEqual(clipRange(-50, 50, 1, 0, 300, R), [50, 150]);
  assert.equal(clipRange(-50, 150, 1, 0, 300, R), null);
  assert.equal(clipRange(200, 50, 1, 0, 50, R), null);
  assert.deepEqual(clipRange(10, 10, 1, 0, 20, R), [0, 20]);
});

test('dashSegments: unclipped matches regular dashing, capped at ~400', () => {
  const s = dashSegments(0, 0, 1, 0, 100, 6, 4, null);
  assert.equal(s.length, 10);
  assert.deepEqual(s[1], [10, 16]);
  assert.ok(dashSegments(0, 0, 1, 0, 1e6, 6, 4, null).length <= 401);
});

test('dashSegments: clipping bounds off-screen dashes and keeps phase', () => {
  const s = dashSegments(-1e6, 50, 1, 0, 2e6, 6, 4, R);
  assert.ok(s.length > 0 && s.length <= 401);
  assert.ok(s.every(([a]) => ((a + 1e6) % 10) === 0 || s.length === 401));
  assert.deepEqual(dashSegments(-500, 500, 1, 0, 100, 6, 4, R), []);
  const small = dashSegments(-1000, 50, 1, 0, 2000, 6, 4, R);
  assert.ok(small.length <= 12);
});

test('pairKeys', () => {
  const k = pairKeys([{ a: { id: 'x' }, b: { id: 'y' } }]);
  assert.ok(k.has('x\u0000y') && !k.has('y\u0000x'));
});

test('sanitizeCam rejects non-finite / non-positive', () => {
  assert.ok(sanitizeCam({ x: 1, y: 2, k: 1 }));
  assert.equal(sanitizeCam({ x: NaN, y: 2, k: 1 }), null);
  assert.equal(sanitizeCam({ x: 1, y: Infinity, k: 1 }), null);
  assert.equal(sanitizeCam({ x: 1, y: 2, k: 0 }), null);
});

test('fitTarget skips non-finite nodes and returns null when none', () => {
  assert.equal(fitTarget([], 800, 600, 80, 1, 0.1), null);
  assert.equal(fitTarget([{ x: NaN, y: 0 }, { x: undefined, y: 1 }], 800, 600, 80, 1, 0.1), null);
  const f = fitTarget([{ x: 0, y: 0 }, { x: 640, y: 440 }, { x: NaN, y: NaN }], 800, 600, 80, 1, 0.1)!;
  assert.equal(f.target, 1);
  assert.equal(f.cx, 320);
  assert.equal(f.cy, 220);
  assert.equal(fitTarget([{ x: 0, y: 0 }, { x: 1e6, y: 0 }], 800, 600, 80, 1, 0.1)!.target, 0.1);
});

test('shouldAutoFit', () => {
  assert.ok(shouldAutoFit({ fitted: false, alpha: 0.05, userMoved: false }));
  assert.ok(!shouldAutoFit({ fitted: true, alpha: 0.05, userMoved: false }));
  assert.ok(!shouldAutoFit({ fitted: false, alpha: 0.5, userMoved: false }));
  assert.ok(!shouldAutoFit({ fitted: false, alpha: 0.05, userMoved: true }));
});
