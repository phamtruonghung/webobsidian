// Shared Pixi host helpers for the Graph view and the issue map. Pure helpers are
// unit-tested in node (no pixi runtime import here, types only).
import type { ApplicationOptions } from 'pixi.js';

/** Highest renderer resolution we ever ask for (a 3x/4x canvas buys nothing but fill cost). */
export const MAX_RESOLUTION = 2;
/** How many times a view rebuilds its Pixi app after a context that never came back. */
export const MAX_REBUILDS = 2;

/** Non-finite or non-positive → 1, otherwise min(dpr, MAX_RESOLUTION). */
export function clampResolution(dpr: unknown): number {
  if (typeof dpr !== 'number' || !Number.isFinite(dpr) || dpr <= 0) return 1;
  return Math.min(dpr, MAX_RESOLUTION);
}

export function finiteOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export interface Camera {
  x: number;
  y: number;
  k: number;
}

/** Any non-finite component of `next` keeps the previous value; k is clamped to [kMin, kMax]. */
export function sanitizeCamera(next: Camera, prev: Camera, kMin: number, kMax: number): Camera {
  const k = finiteOr(next.k, prev.k);
  return {
    x: finiteOr(next.x, prev.x),
    y: finiteOr(next.y, prev.y),
    k: Math.min(kMax, Math.max(kMin, k)),
  };
}

/** Write a sanitized camera back into `cam` in place (the views keep the camera in a ref object). */
export function applyCamera(cam: Camera, prev: Camera, kMin: number, kMax: number): void {
  const s = sanitizeCamera(cam, prev, kMin, kMax);
  cam.x = s.x;
  cam.y = s.y;
  cam.k = s.k;
}

/** Shared `app.init` options (same as before, but with a clamped resolution). */
export function pixiInitOptions(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  dpr: unknown = typeof window !== 'undefined' ? window.devicePixelRatio : 1,
): Partial<ApplicationOptions> {
  return {
    canvas,
    width,
    height,
    antialias: true,
    resolution: clampResolution(dpr),
    autoDensity: true,
    backgroundAlpha: 0,
    autoStart: false,
    preference: 'webgl',
    powerPreference: 'high-performance',
  };
}

export interface HostTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: HostTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface ContextLossHandlers {
  onLost?: () => void;
  /** Context came back: regenerate render textures, mark meshes dirty, schedule a render. */
  onRestored: () => void;
  /** No restore within giveUpMs: the caller rebuilds (or shows a message). */
  onGiveUp: () => void;
  giveUpMs?: number;
  timers?: HostTimers;
}

type ListenerTarget = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

/**
 * Watches webglcontextlost/restored on a canvas. Lost → preventDefault (so the browser
 * may restore) and arm a give-up timer; restored → disarm and call onRestored.
 * Returns a disposer that removes the listeners and clears any pending timer.
 */
export function watchContextLoss(canvas: ListenerTarget, h: ContextLossHandlers): () => void {
  const timers = h.timers ?? realTimers;
  const giveUpMs = h.giveUpMs ?? 3000;
  let timer: unknown = null;
  let disposed = false;
  const disarm = () => {
    if (timer !== null) {
      timers.clear(timer);
      timer = null;
    }
  };
  const lost = (e: Event) => {
    e.preventDefault();
    if (disposed) return;
    h.onLost?.();
    disarm();
    timer = timers.set(() => {
      timer = null;
      if (!disposed) h.onGiveUp();
    }, giveUpMs);
  };
  const restored = () => {
    if (disposed) return;
    disarm();
    h.onRestored();
  };
  canvas.addEventListener('webglcontextlost', lost);
  canvas.addEventListener('webglcontextrestored', restored);
  return () => {
    disposed = true;
    disarm();
    canvas.removeEventListener('webglcontextlost', lost);
    canvas.removeEventListener('webglcontextrestored', restored);
  };
}

/** Structural view of a pixi renderer (kept loose so this module stays node-testable). */
export interface RendererLike {
  /** pixi 8.19 RendererType: WEBGL = 1, WEBGPU = 2, CANVAS = 4. */
  type?: number;
  renderPipes?: object;
}

/** True iff the renderer can draw PIXI.Mesh (the canvas renderer has no `mesh` render pipe). */
export function supportsMesh(renderer: RendererLike | null | undefined): boolean {
  return !!(renderer?.renderPipes as Record<string, unknown> | undefined)?.mesh;
}

/**
 * True when the renderer is a software/canvas one, i.e. not WebGL (type 1) or WebGPU (type 2).
 * pixi 8.19 CanvasRenderer has name 'canvas', type RendererType.CANVAS = 4.
 */
export function isSoftwareRenderer(renderer: RendererLike | null | undefined): boolean {
  const t = renderer?.type;
  return t !== 1 && t !== 2;
}

/**
 * Wraps a render function so an exception never kills the rAF/ticker loop. The first failure is
 * logged via console.error('[graph] render failed ...'); later ones are only counted (`failures`).
 */
export function guardedRender(
  fn: () => void,
  label = '',
  log: (...args: unknown[]) => void = (...a) => console.error(...a),
): (() => void) & { failures: number } {
  const wrapped = (() => {
    try {
      fn();
    } catch (err) {
      wrapped.failures++;
      if (wrapped.failures === 1) log(`[graph] render failed${label ? ` (${label})` : ''}`, err);
    }
  }) as (() => void) & { failures: number };
  wrapped.failures = 0;
  return wrapped;
}
