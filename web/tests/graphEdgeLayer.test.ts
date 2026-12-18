import test from 'node:test';
import assert from 'node:assert/strict';
import { createEdgeLayerFor, createGraphicsEdgeLayer, type EdgeLayerUpdate } from '../src/lib/graphEdgeMesh';
import { guardedRender, isSoftwareRenderer, supportsMesh } from '../src/lib/pixiHost';

class FakeGraphics {
  calls: string[] = [];
  visible = true;
  destroyed = false;
  clear() { this.calls.push('clear'); return this; }
  moveTo(x: number, y: number) { assert.ok(Number.isFinite(x + y)); this.calls.push('moveTo'); return this; }
  lineTo(x: number, y: number) { assert.ok(Number.isFinite(x + y)); this.calls.push('lineTo'); return this; }
  poly(p: number[]) { assert.ok(p.every(Number.isFinite)); this.calls.push('poly'); return this; }
  stroke() { this.calls.push('stroke'); return this; }
  fill() { this.calls.push('fill'); return this; }
  destroy() { this.destroyed = true; }
  count(n: string) { return this.calls.filter((c) => c === n).length; }
}
let meshCount = 0;
function fakePixi() {
  meshCount = 0;
  return {
    Graphics: FakeGraphics,
    Mesh: class { visible = true; geometry = { getBuffer: () => ({}), indexBuffer: {}, destroy() {} }; constructor() { meshCount++; } destroy() {} },
    MeshGeometry: class { constructor() { meshCount++; } },
    Texture: { WHITE: {} },
  } as never;
}
const upd = (over: Partial<EdgeLayerUpdate> = {}): EdgeLayerUpdate => ({
  xs: [0, 100, 200, NaN], ys: [0, 0, 50, 0],
  src: new Uint32Array([0, 1, 2]), tgt: new Uint32Array([1, 2, 3]),
  hovered: -1, bloom: false, linkThickness: 1, k: 1, dpr: 1, arrows: true,
  radiusOf: () => 5, edgeColor: 0x888888, hlColor: 0xff0000, ...over,
});

test('renderer detection', () => {
  assert.equal(supportsMesh({ renderPipes: { mesh: {} } }), true);
  assert.equal(supportsMesh({ renderPipes: {} }), false);
  assert.equal(supportsMesh(undefined), false);
  assert.equal(isSoftwareRenderer({ type: 4 }), true);
  assert.equal(isSoftwareRenderer({ type: 1 }), false);
  assert.equal(isSoftwareRenderer({ type: 2 }), false);
});

test('graphics layer: no mesh, draws, hover, bloom, NaN, destroy', () => {
  const layer = createGraphicsEdgeLayer(fakePixi(), 3);
  const [b, h, a] = [layer.base, layer.highlight, layer.arrows] as unknown as FakeGraphics[];
  layer.update(upd());
  assert.equal(b.calls[0], 'clear');
  assert.equal(b.count('lineTo'), 2); // edge 2->3 has NaN, skipped
  assert.equal(h.visible, false);
  assert.equal(a.count('poly'), 2);
  layer.update(upd({ hovered: 1 }));
  assert.equal(h.visible, true);
  assert.equal(h.count('lineTo'), 2);
  assert.ok(h.count('stroke') >= 1);
  layer.update(upd({ bloom: true }));
  assert.equal(b.visible || h.visible || a.visible, false);
  layer.destroy();
  assert.ok(b.destroyed && h.destroyed && a.destroyed);
  assert.equal(meshCount, 0);
});

test('factory picks by renderer', () => {
  const p = fakePixi();
  createEdgeLayerFor(p, { renderPipes: {} }, 2);
  assert.equal(meshCount, 0);
  createEdgeLayerFor(p, { renderPipes: { mesh: {} } }, 2);
  assert.ok(meshCount >= 3);
});

test('guardedRender logs once', () => {
  const logs: unknown[][] = [];
  const g = guardedRender(() => { throw new Error('x'); }, 't', (...a) => logs.push(a));
  g(); g();
  assert.equal(logs.length, 1);
  assert.equal(g.failures, 2);
  let ran = 0;
  guardedRender(() => { ran++; })();
  assert.equal(ran, 1);
});
