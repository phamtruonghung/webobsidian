import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyPositions,
  createSim,
  declutter,
  pickLabelsToShow,
  RETAIN_THRESHOLD,
  seedPositions,
} from '../src/lib/graphSim';
import type { LabelBox, SimInit } from '../src/lib/graphSim';

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test('applyPositions drops stale gen', () => {
  const nodes = [{ x: 1, y: 2 }];
  assert.equal(applyPositions(nodes, { gen: 1, x: new Float32Array([5]), y: new Float32Array([6]) }, 2), false);
  assert.deepEqual(nodes, [{ x: 1, y: 2 }]);
});

test('applyPositions drops length mismatch', () => {
  const nodes = [{ x: 1, y: 2 }, {}];
  assert.equal(applyPositions(nodes, { gen: 1, x: new Float32Array([5]), y: new Float32Array([6]) }, 1), false);
  assert.equal(nodes[0].x, 1);
});

test('applyPositions applies and guards non-finite', () => {
  const nodes: { x?: number; y?: number }[] = [{ x: 1, y: 2 }, { x: 3, y: 4 }];
  const ok = applyPositions(nodes, { gen: 3, x: new Float32Array([NaN, 9]), y: new Float32Array([7, Infinity]) }, 3);
  assert.equal(ok, true);
  assert.deepEqual(nodes, [{ x: 1, y: 7 }, { x: 9, y: 4 }]);
});

function naive(boxes: LabelBox[]): boolean[] {
  const placed: LabelBox[] = [];
  return boxes.map((b) => {
    const ok = b.force || !placed.some((o) => b.l < o.r && b.r > o.l && b.t < o.b && b.b > o.t);
    if (ok) placed.push(b);
    return !!ok;
  });
}

test('declutter equals naive pairwise algorithm', () => {
  for (const seed of [1, 2, 3, 4]) {
    const r = rng(seed);
    const boxes: LabelBox[] = [];
    for (let i = 0; i < 500; i++) {
      const l = r() * 1500 - 200;
      const t = r() * 900 - 100;
      const big = r() < 0.05;
      boxes.push({
        l,
        t,
        r: l + (big ? 150 + r() * 400 : 20 + r() * 100),
        b: t + (big ? 40 + r() * 100 : 10 + r() * 14),
        force: r() < 0.03,
      });
    }
    const got = declutter(boxes);
    assert.deepEqual(got, naive(boxes));
    assert.ok(got.some((v) => v) && got.some((v) => !v));
  }
});

test('declutter touching boxes do not overlap', () => {
  assert.deepEqual(
    declutter([{ l: 0, r: 10, t: 0, b: 10 }, { l: 10, r: 20, t: 0, b: 10 }]),
    [true, true],
  );
});

test('seedPositions retains, anchors to neighbours, falls back to disc', () => {
  const next = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const prev = new Map([['a', { x: 100, y: 200 }], ['b', { x: -5, y: 7 }]]);
  const nb: number[][] = [[], [], [0], [2]]; // c->a, d->c (seeded earlier)
  const res = seedPositions(next, prev, 800, 600, (i) => nb[i]);
  assert.equal(res.x[0], 100);
  assert.equal(res.y[0], 200);
  assert.equal(res.x[1], -5);
  assert.equal(res.retained, 0.5);
  assert.ok(res.retained >= RETAIN_THRESHOLD);
  const dc = Math.hypot(res.x[2] - 100, res.y[2] - 200);
  assert.ok(dc > 0 && dc <= 60, `dc=${dc}`);
  const dd = Math.hypot(res.x[3] - res.x[2], res.y[3] - res.y[2]);
  assert.ok(dd > 0 && dd <= 60, `dd=${dd}`);
  const iso = seedPositions([{ id: 'z' }, { id: 'y' }], new Map(), 800, 600, () => []);
  const r1 = 2 * Math.sqrt(1.5);
  assert.ok(Math.abs(iso.x[1] - (400 + Math.cos(2.39996) * r1)) < 1e-9);
  assert.ok(Math.abs(iso.y[1] - (300 + Math.sin(2.39996) * r1)) < 1e-9);
  assert.equal(iso.retained, 0);
});

function ringInit(n: number): SimInit {
  const pairs: number[] = [];
  const deg = new Array<number>(n).fill(0);
  const add = (a: number, b: number) => {
    pairs.push(a, b);
    deg[a]++;
    deg[b]++;
  };
  for (let i = 0; i < n; i++) add(i, (i + 1) % n);
  for (let i = 0; i < n; i += 5) add(i, (i + n / 2) % n);
  return {
    gen: 1,
    nodes: deg.map((d, i) => ({ deg: d, x: 450 + Math.cos(i * 2.4) * 2 * Math.sqrt(i + 0.5), y: 300 + Math.sin(i * 2.4) * 2 * Math.sqrt(i + 0.5) })),
    links: new Uint32Array(pairs),
    params: { repelForce: 10, linkForce: 1, linkDistance: 250, centerForce: 0.52 },
    W: 900,
    H: 600,
    alpha: 1,
  };
}

test('createSim runs, stays finite, spreads out, alpha decreases', () => {
  const sim = createSim(ringInit(30));
  const a0 = sim.snapshot().alpha;
  for (let i = 0; i < 300; i++) sim.step();
  const s = sim.snapshot();
  assert.ok(s.x.every(Number.isFinite) && s.y.every(Number.isFinite));
  const spread = Math.max(...s.x) - Math.min(...s.x);
  assert.ok(spread > 100, `spread=${spread}`);
  assert.ok(s.alpha < a0);
  assert.notEqual(sim.snapshot().x, s.x); // fresh buffers
});

test('createSim stops when cooled and pin holds node', () => {
  const sim = createSim(ringInit(30));
  let guard = 0;
  while (sim.step() && guard++ < 5000);
  assert.equal(sim.running(), false);
  sim.pin(3, 10, 20);
  assert.equal(sim.running(), true);
  for (let i = 0; i < 20; i++) sim.step();
  let s = sim.snapshot();
  assert.equal(s.x[3], 10);
  assert.equal(s.y[3], 20);
  sim.move(3, 50, 60);
  sim.step();
  s = sim.snapshot();
  assert.equal(s.x[3], 50);
  sim.unpin(3);
  sim.reheat(0.9);
  assert.equal(sim.running(), true);
});

test('pickLabelsToShow respects the cap and counts pending', () => {
  const acc = [true, true, true, true, true];
  const r = pickLabelsToShow(acc, () => false, 2);
  assert.deepEqual(r.show, [true, true, false, false, false]);
  assert.equal(r.pending, 3);
});

test('pickLabelsToShow always shows existing Texts and ignores rejected', () => {
  const acc = [true, false, true, true];
  const has = new Set([2, 3]);
  const r = pickLabelsToShow(acc, (i) => has.has(i), 0);
  assert.deepEqual(r.show, [false, false, true, true]);
  assert.equal(r.pending, 1);
});

test('pickLabelsToShow forces the hovered label over the cap without using it', () => {
  const acc = [true, true, true];
  const r = pickLabelsToShow(acc, () => false, 1, 2);
  assert.deepEqual(r.show, [true, false, true]);
  assert.equal(r.pending, 1);
  const r2 = pickLabelsToShow(acc, () => false, 0, 0);
  assert.deepEqual(r2.show, [true, false, false]);
  assert.equal(r2.pending, 2);
});
