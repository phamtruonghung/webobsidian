import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampResolution,
  finiteOr,
  pixiInitOptions,
  sanitizeCamera,
  watchContextLoss,
  type HostTimers,
} from '../src/lib/pixiHost';

test('clampResolution', () => {
  assert.equal(clampResolution(NaN), 1);
  assert.equal(clampResolution(undefined), 1);
  assert.equal(clampResolution(Infinity), 1);
  assert.equal(clampResolution(0), 1);
  assert.equal(clampResolution(-2), 1);
  assert.equal(clampResolution(1.5), 1.5);
  assert.equal(clampResolution(3), 2);
});

test('finiteOr', () => {
  assert.equal(finiteOr(NaN, 7), 7);
  assert.equal(finiteOr(3, 7), 3);
});

test('sanitizeCamera keeps prev for non-finite parts and clamps k', () => {
  const prev = { x: 1, y: 2, k: 0.5 };
  assert.deepEqual(sanitizeCamera({ x: NaN, y: 5, k: Infinity }, prev, 0.1, 4), { x: 1, y: 5, k: 0.5 });
  assert.deepEqual(sanitizeCamera({ x: 3, y: 4, k: 100 }, prev, 0.1, 4), { x: 3, y: 4, k: 4 });
  assert.deepEqual(sanitizeCamera({ x: 3, y: 4, k: 0 }, prev, 0.1, 4), { x: 3, y: 4, k: 0.1 });
});

test('pixiInitOptions clamps resolution', () => {
  const o = pixiInitOptions({} as HTMLCanvasElement, 10, 20, 3);
  assert.equal(o.resolution, 2);
  assert.equal(o.antialias, true);
  assert.equal(o.preference, 'webgl');
});

function fakeTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let id = 0;
  const t: HostTimers = {
    set: (fn, ms) => {
      pending.set(++id, { fn, ms });
      return id;
    },
    clear: (h) => void pending.delete(h as number),
  };
  return { t, pending };
}

function setup() {
  const canvas = new EventTarget();
  const { t, pending } = fakeTimers();
  const calls: string[] = [];
  const dispose = watchContextLoss(canvas, {
    timers: t,
    giveUpMs: 1234,
    onLost: () => calls.push('lost'),
    onRestored: () => calls.push('restored'),
    onGiveUp: () => calls.push('giveup'),
  });
  const lose = () => {
    const e = new Event('webglcontextlost', { cancelable: true });
    canvas.dispatchEvent(e);
    return e;
  };
  return { canvas, pending, calls, dispose, lose };
}

test('context loss: lost then restored cancels the give-up timer', () => {
  const { canvas, pending, calls, lose } = setup();
  assert.equal(lose().defaultPrevented, true);
  assert.equal(pending.size, 1);
  assert.equal([...pending.values()][0].ms, 1234);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  assert.equal(pending.size, 0);
  assert.deepEqual(calls, ['lost', 'restored']);
});

test('context loss: lost with no restore gives up', () => {
  const { pending, calls, lose } = setup();
  lose();
  [...pending.values()][0].fn();
  assert.deepEqual(calls, ['lost', 'giveup']);
});

test('context loss: dispose clears the timer and listeners', () => {
  const { canvas, pending, calls, dispose, lose } = setup();
  lose();
  dispose();
  assert.equal(pending.size, 0);
  lose();
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  assert.equal(pending.size, 0);
  assert.deepEqual(calls, ['lost']);
});
