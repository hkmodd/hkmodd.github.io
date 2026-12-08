/* ═══════════════════════════════════════════════════════════════════
   NEURAL GPU WORKER — the WebGPU neural field, rendered off the main thread.

   The R3F path spent the main thread on every hero frame: React-three's
   loop, three's scene traversal, WebGPU command encoding and the compute
   dispatch, plus downloading and evaluating three/webgpu + TSL at boot.
   Here the canvas is an OffscreenCanvas owned by this worker, which runs
   its own vsync-aligned rAF. The main thread only forwards the few inputs
   the scene reads: size, run state, theme, red-team burst, pointer.

   Parity with NeuralMeshGPUInline (R3F) is deliberate, line by line:
     • renderer options, NoToneMapping (`flat`), sRGB output;
     • R3F's default camera: (0,0,10), fov 55, near 0.1, far 50, lookAt 0;
     • objects created in the order R3F commits them, so the transparent
       sort (whose last key is the object id) draws in the same order;
     • R3F's clock: reset to 0 on every frameloop change, delta from it;
     • DprGovernor's windows, thresholds and step, applied before the next
       frame exactly when R3F's setDpr re-render would land;
     • the hit plane at z=0 replaced by the same ray∩plane analytically.
   ═══════════════════════════════════════════════════════════════════ */

import * as THREE from 'three/webgpu';
import type { SimQuality } from '@/lib/quality';
import type { EngineBackend } from '@/lib/neuralStats';
import { createEngine, createGridMaterial, stepEngine, themeHex } from './neuralGPUEngine';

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
      forceWebGL: boolean;
    }
  | { type: 'size'; w: number; h: number }
  | { type: 'run'; on: boolean }
  | { type: 'theme'; theme: string }
  | { type: 'trans'; on: boolean }
  /** Pointer in NDC, computed from offsetX/Y exactly as R3F does. */
  | { type: 'ptr'; x: number; y: number };

export type FromWorker =
  | { type: 'backend'; backend: EngineBackend; connCap: number }
  | { type: 'stats'; resW: number; resH: number; dpr: number }
  | { type: 'ready' }
  | { type: 'error'; message: string };

const send = (m: FromWorker) => self.postMessage(m);

// ── State mirrored from the main thread ──
let theme = 'default';
let transitioning = false;
let running = false;
let w = 0;
let h = 0;
let sizeDirty = false;

// ── R3F clock semantics ──
let start = 0;
let last = 0;

// ── DprGovernor (same constants and contract) ──
const WARMUP_WINDOWS = 2;
const PAUSE_S = 0.5;
const FLIPFLOPS = 3;
let dpr = 1;
let maxDpr = 1;
let minDpr = 1;
let gFrames = 0;
let gAcc = 0;
let gDeclines = 0;
let gLocked = false;
let gWarmup = WARMUP_WINDOWS;

let camera: THREE.PerspectiveCamera;
let scene: THREE.Scene;
let frame: (() => void) | null = null;
let fog: THREE.Mesh | null = null;
let failed = false;

const pointer = new THREE.Vector3(999, 999, 0);
const ndc = new THREE.Vector2();
const raycaster = new THREE.Raycaster();
const hitPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);

let rafId = 0;
let scheduled = false;

function fail(err: unknown) {
  if (failed) return;
  failed = true;
  running = false;
  if (scheduled) cancelAnimationFrame(rafId);
  send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
}

function tick() {
  scheduled = false;
  // R3F mounts the root only once its container has a measured size.
  if (failed || !frame || !w) return;
  try {
    frame();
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

async function init(m: Extract<ToWorker, { type: 'init' }>) {
  if (typeof requestAnimationFrame !== 'function') throw new Error('no rAF in worker');
  if (!m.forceWebGL && !('gpu' in self.navigator)) throw new Error('no WebGPU in worker');

  const sim = m.sim;
  theme = m.theme;
  transitioning = m.transitioning;
  dpr = maxDpr = m.dpr;
  minDpr = m.minDpr;

  const r = new THREE.WebGPURenderer({
    canvas: m.canvas as unknown as HTMLCanvasElement,
    antialias: false,
    alpha: true,
    // Every material here is additive with depthWrite off: no depth
    // attachment to clear, store and test every frame.
    depth: false,
    powerPreference: 'high-performance',
    forceWebGL: m.forceWebGL,
  });
  await r.init();
  r.toneMapping = THREE.NoToneMapping;
  r.outputColorSpace = THREE.SRGBColorSpace;

  const backend = (r as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend;

  camera = new THREE.PerspectiveCamera(55, 1, 0.1, 50);
  camera.position.set(0, 0, 10);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();

  scene = new THREE.Scene();

  // ── Objects, in R3F's commit order (see header) ──
  const engine = createEngine(sim);
  const grid = createGridMaterial();

  const nodeSprite = new THREE.Sprite(engine.materials.nodeMat);
  nodeSprite.count = sim.nodes;
  nodeSprite.frustumCulled = false;

  // DepthFog: mounted only in light theme on the R3F path.
  const fogMat = new THREE.MeshBasicMaterial({
    transparent: true,
    opacity: 0.6,
    color: '#000000',
    depthWrite: false,
  });
  fog = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), fogMat);
  fog.position.set(0, 0, -10);
  fog.visible = theme === 'light';
  scene.add(fog);

  if (sim.grid) {
    const gridMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(30, 11, sim.waveSegX, sim.waveSegY),
      grid.mat,
    );
    gridMesh.rotation.set(-1.02, 0.22, 0);
    gridMesh.position.set(1.1, -3.4, 2.5);
    scene.add(gridMesh);
  }

  // CursorGlow
  const glow = new THREE.Group();
  glow.visible = false;
  const glowMat = (opacity: number) =>
    new THREE.MeshBasicMaterial({
      transparent: true,
      opacity,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
  const coreMat = glowMat(0.9);
  const haloMat = glowMat(0.12);
  glow.add(new THREE.Mesh(new THREE.SphereGeometry(0.16, 12, 12), coreMat));
  glow.add(new THREE.Mesh(new THREE.SphereGeometry(0.5, 12, 12), haloMat));
  scene.add(glow);

  const group = new THREE.Group();
  group.add(nodeSprite);
  // Dummy positions — the material's positionNode sources the real
  // endpoints from the compute storage buffers via vertexIndex.
  const connGeometry = new THREE.BufferGeometry();
  connGeometry.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array(engine.connCount * 2 * 3), 3),
  );
  const lines = new THREE.LineSegments(connGeometry, engine.materials.connMat);
  lines.frustumCulled = false;
  group.add(lines);
  const pulses = new THREE.InstancedMesh(
    new THREE.SphereGeometry(0.04, 3, 3),
    engine.materials.pulseMat,
    sim.pulses,
  );
  pulses.frustumCulled = false;
  group.add(pulses);
  scene.add(group);

  const tmpColor = new THREE.Color();
  let warmFrames = 0;

  // Warm every render pipeline while the boot screen still covers the
  // canvas — first-use WGSL compilation must not hit the user.
  r.compileAsync(scene, camera).catch(() => {});

  frame = () => {
    const now = performance.now();
    const delta = (now - last) / 1000;
    last = now;
    const t = (now - start) / 1000;

    if (sizeDirty) {
      sizeDirty = false;
      r.setPixelRatio(dpr);
      r.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      const c = m.canvas;
      send({ type: 'stats', resW: c.width, resH: c.height, dpr });
    }

    govern(delta);

    if (fog!.visible) {
      fogMat.color.set(theme === 'light' ? '#ffffff' : '#000000');
      fogMat.opacity = theme === 'light' ? 1.0 : 0.0;
    }

    const active = pointer.x < 100;
    glow.visible = active;
    if (active) {
      glow.position.copy(pointer);
      tmpColor.set(themeHex(theme));
      coreMat.color.copy(tmpColor);
      haloMat.color.copy(tmpColor);
      glow.scale.setScalar(1 + Math.sin(t * 4) * 0.12);
      const dim = theme === 'light' ? 0.25 : 1;
      coreMat.opacity = 0.9 * dim;
      haloMat.opacity = 0.12 * dim;
    }

    if (running) {
      group.rotation.y = t * 0.015;
      group.rotation.x = Math.sin(t * 0.04) * 0.04;
      stepEngine(r, engine, grid, {
        t,
        delta,
        pointer,
        theme,
        transitioning,
        bufH: m.canvas.height,
      });
      if (warmFrames < 3 && ++warmFrames === 3) send({ type: 'ready' });
    }

    r.render(scene, camera);
  };

  send({
    type: 'backend',
    backend: backend?.isWebGPUBackend ? 'webgpu:worker' : 'webgpu:webgl2-fallback:worker',
    connCap: engine.connCount,
  });

  // A size or run message may have arrived while init was awaiting.
  if (running) schedule();
  else if (sizeDirty) schedule();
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
      if (frame) schedule();
      break;
    case 'run':
      setRunning(m.on);
      break;
    case 'theme':
      theme = m.theme;
      if (fog) fog.visible = theme === 'light';
      break;
    case 'trans':
      transitioning = m.on;
      break;
    case 'ptr':
      if (!camera) break;
      ndc.set(m.x, m.y);
      raycaster.setFromCamera(ndc, camera);
      raycaster.ray.intersectPlane(hitPlane, pointer);
      break;
  }
};
