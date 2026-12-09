/* ═══════════════════════════════════════════════════════════════════
   NEURAL OFFSCREEN RUNTIME — the part of an R3F <Canvas> a worker needs.

   Both neural backends (WebGPU/TSL and WebGL/WASM) render from a worker
   on an OffscreenCanvas. What R3F used to do for them on the main thread
   lives here once, three-free, so the two workers cannot drift:
     • the frame loop: vsync rAF while visible, one demand frame on resize;
     • R3F's clock: zeroed and restarted on every frameloop change;
     • DprGovernor: same windows, thresholds, step and permanent fallback,
       applied at the start of the next frame — exactly when R3F's setDpr
       re-render would land (setSize after a render in the same task would
       clear the frame before it is committed);
     • R3F's rule that nothing renders before the container has a size;
     • the inputs mirrored from the store: theme, red-team burst, pointer.
   ═══════════════════════════════════════════════════════════════════ */

import type { SimQuality } from '@/lib/quality';
import type { EngineBackend } from '@/lib/neuralStats';

export type ToWorker =
  | {
      type: 'init';
      canvas: OffscreenCanvas;
      sim: SimQuality;
      /** getInitialDpr() — start value and incline cap. */
      dpr: number;
      minDpr: number;
      theme: string;
      transitioning: boolean;
      /** WebGPU path: render through three's WebGL2 backend. */
      forceWebGL?: boolean;
      /** WebGL path: the `?nowave` test hook. */
      noWave?: boolean;
    }
  | { type: 'size'; w: number; h: number }
  | { type: 'run'; on: boolean }
  | { type: 'theme'; theme: string }
  | { type: 'trans'; on: boolean }
  /** Pointer in NDC, computed from offsetX/Y exactly as R3F does. */
  | { type: 'ptr'; x: number; y: number };

export type InitMsg = Extract<ToWorker, { type: 'init' }>;

export type FromWorker =
  | { type: 'backend'; backend: EngineBackend; connCap: number }
  | { type: 'stats'; resW: number; resH: number; dpr: number }
  /** Active connection segments, CPU-side engines only — HUD-rate. */
  | { type: 'conn'; n: number }
  | { type: 'ready' }
  | { type: 'error'; message: string }
  /** GPU worker only, once, at start: did a WebGPU device come up (gpuDevice). */
  | { type: 'gpu'; ok: boolean };

/** What the workers' scene code sees of the mirrored state. */
export interface Runtime {
  readonly theme: string;
  readonly transitioning: boolean;
  /** frameloop 'always' (hero on screen) vs 'demand'. */
  readonly running: boolean;
  send(m: FromWorker): void;
  /** Boot handshake: call once per produced frame; fires after three. */
  warm(): void;
  /** Asynchronous failure: stop and hand over to the main-thread path. */
  fail(err: unknown): void;
}

export interface OffscreenScene {
  /** Apply a size or dpr change to renderer and camera. */
  resize(w: number, h: number, dpr: number): void;
  /** One R3F frame: every useFrame callback, then the render. */
  frame(t: number, delta: number): void;
  /** NDC pointer — the scene owns its camera and hit plane. */
  pointer(x: number, y: number): void;
  theme?(theme: string): void;
}

const WARMUP_WINDOWS = 2;
const PAUSE_S = 0.5;
const FLIPFLOPS = 3;
/** The HUD samples at 4 Hz; posting a count every vsync would be noise. */
export const HUD_PERIOD_MS = 250;

export function serve(build: (m: InitMsg, rt: Runtime) => Promise<OffscreenScene>) {
  const post = (m: FromWorker) => self.postMessage(m);

  let theme = 'default';
  let transitioning = false;
  let running = false;
  let w = 0;
  let h = 0;
  let sizeDirty = false;
  let canvas: OffscreenCanvas | null = null;
  let scene: OffscreenScene | null = null;
  let failed = false;
  let warmFrames = 0;

  // R3F clock
  let start = 0;
  let last = 0;

  // DprGovernor
  let dpr = 1;
  let maxDpr = 1;
  let minDpr = 1;
  let gFrames = 0;
  let gAcc = 0;
  let gDeclines = 0;
  let gLocked = false;
  let gWarmup = WARMUP_WINDOWS;

  let rafId = 0;
  let scheduled = false;

  const rt: Runtime = {
    get theme() {
      return theme;
    },
    get transitioning() {
      return transitioning;
    },
    get running() {
      return running;
    },
    send: post,
    warm() {
      if (warmFrames < 3 && ++warmFrames === 3) post({ type: 'ready' });
    },
    fail: (err) => fail(err),
  };

  function fail(err: unknown) {
    if (failed) return;
    failed = true;
    running = false;
    if (scheduled) cancelAnimationFrame(rafId);
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }

  function setDpr(next: number) {
    if (next === dpr) return;
    dpr = next;
    sizeDirty = true;
  }

  function govern(dt: number) {
    if (gLocked) return;
    if (dt > PAUSE_S) {
      gFrames = 0;
      gAcc = 0;
      return;
    }
    gFrames += 1;
    gAcc += dt;
    if (gAcc < 1) return;
    const fps = gFrames / gAcc;
    gFrames = 0;
    gAcc = 0;
    if (gWarmup > 0) {
      gWarmup -= 1;
      return;
    }
    if (fps < 48) {
      gDeclines += 1;
      setDpr(Math.max(minDpr, +(dpr - 0.5).toFixed(2)));
      if (gDeclines >= FLIPFLOPS) {
        gLocked = true;
        setDpr(minDpr);
      }
    } else if (fps > 56) {
      setDpr(Math.min(maxDpr, +(dpr + 0.5).toFixed(2)));
    }
  }

  function tick() {
    scheduled = false;
    // R3F mounts the root only once its container has a measured size.
    if (failed || !scene || !w) return;
    try {
      const now = performance.now();
      const delta = (now - last) / 1000;
      last = now;
      if (sizeDirty) {
        sizeDirty = false;
        scene.resize(w, h, dpr);
        post({ type: 'stats', resW: canvas!.width, resH: canvas!.height, dpr });
      }
      govern(delta);
      scene.frame((now - start) / 1000, delta);
    } catch (err) {
      fail(err);
      return;
    }
    if (running) schedule();
  }

  function schedule() {
    if (scheduled || failed) return;
    scheduled = true;
    rafId = requestAnimationFrame(tick);
  }

  /** R3F's setFrameloop: clock stopped, zeroed and restarted on every change. */
  function setRunning(on: boolean) {
    if (on === running) return;
    running = on;
    start = last = performance.now();
    if (on) schedule();
    else if (scheduled) {
      cancelAnimationFrame(rafId);
      scheduled = false;
    }
  }

  async function init(m: InitMsg) {
    if (typeof requestAnimationFrame !== 'function') throw new Error('no rAF in worker');
    canvas = m.canvas;
    theme = m.theme;
    transitioning = m.transitioning;
    dpr = maxDpr = m.dpr;
    minDpr = m.minDpr;
    const s = await build(m, rt);
    if (failed) return;
    scene = s;
    // A size or run message may have arrived while the build was awaiting.
    if (running || sizeDirty) schedule();
  }

  self.onmessage = (e: MessageEvent<ToWorker>) => {
    const m = e.data;
    switch (m.type) {
      case 'init':
        init(m).catch(fail);
        break;
      case 'size':
        if (m.w <= 0 || m.h <= 0) break;
        w = m.w;
        h = m.h;
        sizeDirty = true;
        // R3F's demand mode renders one frame on resize.
        if (scene) schedule();
        break;
      case 'run':
        setRunning(m.on);
        break;
      case 'theme':
        theme = m.theme;
        scene?.theme?.(theme);
        break;
      case 'trans':
        transitioning = m.on;
        break;
      case 'ptr':
        scene?.pointer(m.x, m.y);
        break;
    }
  };
}
