// Thin message shell around createSim (see lib/graphSim.ts).
import { createSim } from '../lib/graphSim';
import type { GraphSim, TickMessage, ToWorker } from '../lib/graphSim';

const ctx = self as unknown as {
  postMessage(m: unknown, t: Transferable[]): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
};

let sim: GraphSim | null = null;
let gen = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

function loop() {
  timer = null;
  if (!sim) return;
  const more = sim.step();
  const s = sim.snapshot();
  const msg: TickMessage = { type: 'tick', gen, x: s.x, y: s.y, alpha: s.alpha };
  ctx.postMessage(msg, [s.x.buffer, s.y.buffer]);
  if (more) timer = setTimeout(loop, 16);
}

function kick() {
  if (sim && timer === null) timer = setTimeout(loop, 16);
}

ctx.onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case 'init':
      if (timer !== null) clearTimeout(timer);
      timer = null;
      gen = m.gen;
      sim = createSim(m);
      kick();
      break;
    case 'forces':
      sim?.setForces(m.params);
      kick();
      break;
    case 'reheat':
      sim?.reheat(m.alpha);
      kick();
      break;
    case 'pin':
      sim?.pin(m.i, m.x, m.y);
      kick();
      break;
    case 'move':
      sim?.move(m.i, m.x, m.y);
      kick();
      break;
    case 'unpin':
      sim?.unpin(m.i);
      kick();
      break;
    case 'stop':
      if (timer !== null) clearTimeout(timer);
      timer = null;
      break;
  }
};
