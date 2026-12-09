/* ═══════════════════════════════════════════════════════════════════
   NEURAL EARLY — the WebGPU worker, spawned from the entry chunk.

   Its first act is to bring WebGPU up (gpuDevice): a hold of the GPU
   process's main thread that freezes every compositor frame. Spawned here
   it lands while the page is still assembling its first paint, not on the
   lock screen's running animations; and its answer replaces the separate
   probe worker, which was a second WebGPU client paying the same hold.

   Only where the GPU worker is the likely winner; everywhere else the
   NeuralMesh selector probes exactly as before.
   ═══════════════════════════════════════════════════════════════════ */

import { useAppStore } from '@/store/useAppStore';
import { preferWebGPU } from '@/lib/runtime';

let worker: Worker | null = null;

/** true/false from the worker's device request; null: ask the old way. */
export const earlyGPUAnswer: Promise<boolean | null> | null = (() => {
  if (typeof window === 'undefined') return null;
  const { reducedMotion, reducedData } = useAppStore.getState();
  if (reducedMotion || reducedData || !preferWebGPU() || !('gpu' in navigator)) return null;
  if (typeof OffscreenCanvas === 'undefined' || !('transferControlToOffscreen' in HTMLCanvasElement.prototype)) {
    return null;
  }
  try {
    worker = new Worker(new URL('./neuralGPU.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
  const w = worker;
  return new Promise<boolean | null>((resolve) => {
    const settle = (v: boolean | null) => {
      w.removeEventListener('message', onMessage);
      w.removeEventListener('error', onError);
      if (!v && worker === w) {
        worker = null;
        w.terminate();
      }
      resolve(v);
    };
    const onMessage = (e: MessageEvent<{ type?: string; ok?: boolean }>) => {
      if (e.data?.type === 'gpu') settle(!!e.data.ok);
    };
    const onError = () => settle(null);
    w.addEventListener('message', onMessage);
    w.addEventListener('error', onError);
  });
})();

/** Hands the early worker over, once. */
export function takeEarlyGPUWorker(): Worker | null {
  const w = worker;
  worker = null;
  return w;
}
