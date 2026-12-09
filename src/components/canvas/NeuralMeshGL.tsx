import { lazy } from 'react';
import { neuralHost } from './neuralHost';

/* NEURAL MESH GL — the Rust/WASM simulation and its WebGL render, both in
   neuralGL.worker: simulation and upload share one thread, so the old
   main↔worker buffer ping-pong and its one-frame lag are gone too.
   Main-thread fallback: NeuralMeshGLInline (R3F + WASM worker, then WASM
   inline), unchanged. */

export default neuralHost(
  () => new Worker(new URL('./neuralGL.worker.ts', import.meta.url), { type: 'module' }),
  lazy(() => import('./NeuralMeshGLInline')),
  {
    noWave:
      typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('nowave'),
  },
);
