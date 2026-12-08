import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { useAppStore } from '@/store/useAppStore';
import { getSimQuality, getInitialDpr, MIN_DPR } from '@/lib/quality';
import { neuralStats } from '@/lib/neuralStats';
import { supportsScrollTimeline } from '@/lib/runtime';
import { useNeuralFade } from '@/hooks/useNeuralFade';
import type { FromWorker, ToWorker } from './neuralGPU.worker';

/* ═══════════════════════════════════════════════════════════════════
   NEURAL MESH GPU — host of the WebGPU neural field.

   The scene renders inside neuralGPU.worker on an OffscreenCanvas: no
   three.js, no React-three loop, no WebGPU encoding on the main thread,
   not even the download of three/webgpu — scrolling, the reveals and
   input never share a thread with the background.

   This component owns only the DOM side: the wrapper with the scroll
   dissolve, the canvas element, its size, the pointer, and the store
   flags the scene reads. Where a worker cannot render (no OffscreenCanvas,
   no WebGPU or rAF inside workers, any worker failure) it mounts the
   original main-thread path, NeuralMeshGPUInline, which keeps its own
   demotion to WebGL through NeuralMesh's GPUBoundary.
   ═══════════════════════════════════════════════════════════════════ */

const NeuralMeshGPUInline = lazy(() => import('./NeuralMeshGPUInline'));

const CAN_OFFLOAD =
  typeof Worker !== 'undefined' &&
  typeof OffscreenCanvas !== 'undefined' &&
  typeof HTMLCanvasElement !== 'undefined' &&
  'transferControlToOffscreen' in HTMLCanvasElement.prototype;

const IS_COARSE =
  typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

function spawn(): Worker | null {
  try {
    return new Worker(new URL('./neuralGPU.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
}

// Spawned when this chunk evaluates — behind the boot screen, as the old
// static three/webgpu imports were — so the worker's download, evaluation
// and GPU device setup overlap the boot sequence instead of following it.
let spare: Worker | null = CAN_OFFLOAD ? spawn() : null;

const canvasBg = (theme: string) => (theme === 'light' ? '#ffffff' : 'transparent');

export default function NeuralMeshGPU() {
  const [inline, setInline] = useState(!CAN_OFFLOAD);
  if (inline) {
    return (
      <Suspense fallback={null}>
        <NeuralMeshGPUInline />
      </Suspense>
    );
  }
  return <OffscreenNeuralMesh onFail={() => setInline(true)} />;
}

function OffscreenNeuralMesh({ onFail }: { onFail: () => void }) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const theme = useAppStore((s) => s.theme);

  // ── Scroll-synced fade ── see useNeuralFade; identical to the GL path.
  useNeuralFade(wrapperRef, theme);

  const reducedMotion = useAppStore((s) => s.reducedMotion);
  const onFailRef = useRef(onFail);
  onFailRef.current = onFail;

  useEffect(() => {
    const host = wrapperRef.current;
    if (reducedMotion || !host) return;

    const worker = spare ?? spawn();
    spare = null;
    if (!worker) {
      onFailRef.current();
      return;
    }

    // A fresh element per effect run: control of a canvas transfers once.
    const canvas = document.createElement('canvas');
    const initial = useAppStore.getState();
    canvas.style.cssText =
      `display:block;width:100%;height:100%;touch-action:pan-y;` +
      `pointer-events:${IS_COARSE ? 'none' : 'auto'};background:${canvasBg(initial.theme)}`;
    host.appendChild(canvas);

    let offscreen: OffscreenCanvas;
    try {
      offscreen = canvas.transferControlToOffscreen();
    } catch {
      worker.terminate();
      canvas.remove();
      onFailRef.current();
      return;
    }

    const post = (m: ToWorker, transfer: Transferable[] = []) => worker.postMessage(m, transfer);
    const sim = getSimQuality();
    let w = 0;
    let h = 0;
    let closed = false;

    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width === w && height === h) return;
      w = width;
      h = height;
      post({ type: 'size', w, h });
    });

    const unsubscribe = useAppStore.subscribe((s, prev) => {
      if (s.canvasVisible !== prev.canvasVisible) post({ type: 'run', on: s.canvasVisible });
      if (s.theme !== prev.theme) {
        post({ type: 'theme', theme: s.theme });
        canvas.style.background = canvasBg(s.theme);
      }
      if (s.redTeamTransitioning !== prev.redTeamTransitioning) {
        post({ type: 'trans', on: s.redTeamTransitioning });
      }
    });

    // R3F's pointer: offsetX/Y over the measured size, to NDC.
    const onPointerMove = (e: PointerEvent) => {
      if (!w || !h) return;
      post({ type: 'ptr', x: (e.offsetX / w) * 2 - 1, y: -(e.offsetY / h) * 2 + 1 });
    };

    const close = () => {
      closed = true;
      ro.disconnect();
      unsubscribe();
      canvas.removeEventListener('pointermove', onPointerMove);
      worker.terminate();
      canvas.remove();
    };

    const fail = (why: unknown) => {
      if (closed) return;
      close();
      console.warn('Neural worker failed — rendering on the main thread:', why);
      onFailRef.current();
    };

    worker.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      switch (m.type) {
        case 'backend':
          neuralStats.backend = m.backend;
          neuralStats.nodes = sim.nodes;
          neuralStats.pulses = sim.pulses;
          neuralStats.connections = -1; // GPU-resident: the CPU never sees the count
          neuralStats.connCap = m.connCap;
          break;
        case 'stats':
          neuralStats.resW = m.resW;
          neuralStats.resH = m.resH;
          neuralStats.dpr = m.dpr;
          break;
        case 'ready':
          useAppStore.getState().setEngineReady(true);
          break;
        case 'error':
          fail(m.message);
          break;
      }
    };
    worker.onerror = (e) => {
      e.preventDefault();
      fail(e.message || 'worker error');
    };

    post(
      {
        type: 'init',
        canvas: offscreen,
        sim,
        dpr: getInitialDpr(),
        minDpr: MIN_DPR,
        theme: initial.theme,
        transitioning: initial.redTeamTransitioning,
        forceWebGL: !('gpu' in navigator) || /Gecko\/|Firefox\//.test(navigator.userAgent),
      },
      [offscreen],
    );
    ro.observe(canvas);
    if (initial.canvasVisible) post({ type: 'run', on: true });
    if (!IS_COARSE) canvas.addEventListener('pointermove', onPointerMove);

    return () => {
      if (!closed) close();
    };
  }, [reducedMotion]);

  if (reducedMotion) return null;

  return (
    <div
      ref={wrapperRef}
      className="neural-canvas fixed inset-0 z-0 pointer-events-none"
      {...(supportsScrollTimeline ? { 'data-scroll-driven': '' } : null)}
    />
  );
}
