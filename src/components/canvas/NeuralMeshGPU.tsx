import { lazy } from 'react';
import { neuralHost } from './neuralHost';
import { takeEarlyGPUWorker } from './neuralEarly';

/* NEURAL MESH GPU — the WebGPU/TSL field, rendered by neuralGPU.worker.
   Main-thread fallback: NeuralMeshGPUInline (R3F), which keeps its own
   demotion to WebGL through NeuralMesh's GPUBoundary. */

export default neuralHost(
  () =>
    takeEarlyGPUWorker() ?? new Worker(new URL('./neuralGPU.worker.ts', import.meta.url), { type: 'module' }),
  lazy(() => import('./NeuralMeshGPUInline')),
  {
    forceWebGL:
      typeof navigator !== 'undefined' &&
      (!('gpu' in navigator) || /Gecko\/|Firefox\//.test(navigator.userAgent)),
  },
);
