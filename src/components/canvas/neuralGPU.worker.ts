/* ═══════════════════════════════════════════════════════════════════
   NEURAL GPU WORKER — the WebGPU neural field, rendered off the main thread.

   The R3F path spent the main thread on every hero frame: React-three's
   loop, three's scene traversal, WebGPU command encoding and the compute
   dispatch, plus downloading and evaluating three/webgpu + TSL at boot.
   Here the canvas is an OffscreenCanvas owned by this worker; the loop,
   clock, dpr governor and mirrored inputs are neuralOffscreen's.

   Parity with NeuralMeshGPUInline (R3F) is deliberate, line by line:
     • renderer options, NoToneMapping (`flat`), sRGB output;
     • R3F's default camera: (0,0,10), fov 55, near 0.1, far 50, lookAt 0;
     • objects created in the order R3F constructs them, so the transparent
       sort (whose last key is the object id) draws in the same order;
     • the hit plane at z=0 replaced by the same ray∩plane analytically.
   ═══════════════════════════════════════════════════════════════════ */

// First: the device request must leave before three evaluates.
import { devicePromise } from './gpuDevice';
import * as THREE from 'three/webgpu';
import { createEngine, createGridMaterial, stepEngine, themeHex } from './neuralGPUEngine';
import { serve } from './neuralOffscreen';

serve(async (m, rt) => {
  if (!m.forceWebGL && !('gpu' in self.navigator)) throw new Error('no WebGPU in worker');
  const sim = m.sim;
  // Already up (see gpuDevice). Without one, three asks for itself as before.
  const device = m.forceWebGL ? null : await devicePromise;

  const r = new THREE.WebGPURenderer({
    canvas: m.canvas as unknown as HTMLCanvasElement,
    antialias: false,
    alpha: true,
    // Every material here is additive with depthWrite off: no depth
    // attachment to clear, store and test every frame.
    depth: false,
    powerPreference: 'high-performance',
    forceWebGL: m.forceWebGL,
    ...(device ? { device: device as GPUDevice } : null),
  });
  await r.init();
  r.toneMapping = THREE.NoToneMapping;
  r.outputColorSpace = THREE.SRGBColorSpace;
  const backend = (r as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend;

  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 50);
  camera.position.set(0, 0, 10);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();

  const scene = new THREE.Scene();
  const pointer = new THREE.Vector3(999, 999, 0);
  const ndc = new THREE.Vector2();
  const raycaster = new THREE.Raycaster();
  const hitPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);

  // ── Objects, in R3F's construction order (see header) ──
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
  const fog = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), fogMat);
  fog.position.set(0, 0, -10);
  fog.visible = rt.theme === 'light';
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

  // Warm every pipeline before the first frame, one per GPU task. Pipeline
  // creation runs on the GPU process's main thread and holds every
  // compositor frame of the page (the lock screen above us included):
  // left to the first frame, all of them land in one flush (~200 ms).
  // compileAsync builds the render pipelines one by one; the hidden-until-
  // used objects (glow, light-theme fog) are counted in, or their first
  // appearance would compile synchronously under the user's pointer.
  glow.visible = fog.visible = true;
  const warmed = r.compileAsync(scene, camera);
  glow.visible = false;
  fog.visible = rt.theme === 'light';
  await warmed.catch(() => {});
  if (backend?.isWebGPUBackend) {
    // Compute pipelines: a zero-size dispatch builds the pipeline through the
    // public path and executes nothing. One kernel per frame.
    for (const kernel of engine.pipeline) {
      await new Promise((go) => requestAnimationFrame(go));
      r.compute(kernel, [0, 1, 1]);
    }
  }

  rt.send({
    type: 'backend',
    backend: backend?.isWebGPUBackend ? 'webgpu:worker' : 'webgpu:webgl2-fallback:worker',
    connCap: engine.connCount,
  });

  return {
    resize(w, h, dpr) {
      r.setPixelRatio(dpr);
      r.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },

    theme(theme) {
      fog.visible = theme === 'light';
    },

    pointer(x, y) {
      ndc.set(x, y);
      raycaster.setFromCamera(ndc, camera);
      raycaster.ray.intersectPlane(hitPlane, pointer);
    },

    frame(t, delta) {
      const theme = rt.theme;

      if (fog.visible) {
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

      if (rt.running) {
        group.rotation.y = t * 0.015;
        group.rotation.x = Math.sin(t * 0.04) * 0.04;
        stepEngine(r, engine, grid, {
          t,
          delta,
          pointer,
          theme,
          transitioning: rt.transitioning,
          bufH: m.canvas.height,
        });
        rt.warm();
      }

      r.render(scene, camera);
    },
  };
});
