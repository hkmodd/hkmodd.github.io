/* ═══════════════════════════════════════════════════════════════════
   NEURAL GL WORKER — the Rust/WASM field and its WebGL render, one thread.

   The main-thread path ran R3F, three's scene traversal and every WebGL
   call on the page's thread, and shipped each simulated frame across a
   worker boundary (~100 KB transferred back and forth, one frame of lag)
   only to upload it. Here the simulation ticks next to the renderer that
   draws it, on an OffscreenCanvas; loop, clock, dpr governor and inputs
   are neuralOffscreen's.

   Parity with NeuralMeshGLInline (R3F), line by line:
     • R3F's renderer: high-performance, no antialias, alpha, no depth or
       stencil, NoToneMapping (`flat`), sRGB output;
     • R3F's default camera: (0,0,10), fov 55, near 0.1, far 50, lookAt 0;
     • objects constructed in R3F's order — the node, line and pulse
       meshes only once the engine is up, as `ready` mounted them — so the
       transparent sort (its last key is the object id) is the same;
     • every useFrame body in subscription order, then one render;
     • the hit plane at z=0 replaced by the same ray∩plane analytically.
   ═══════════════════════════════════════════════════════════════════ */

import * as THREE from 'three';
import initWasm, { NeuralEngine } from '@/wasm/pkg/neural_engine';
import { serve, HUD_PERIOD_MS } from './neuralOffscreen';
import {
  nodeVertexShader,
  nodeFragmentShader,
  gridVertexShader,
  gridFragmentShader,
  themeColorHex,
} from './neuralGLShaders';

serve(async (m, rt) => {
  const sim = m.sim;

  const r = new THREE.WebGLRenderer({
    canvas: m.canvas as unknown as HTMLCanvasElement,
    powerPreference: 'high-performance',
    antialias: false,
    alpha: true,
    stencil: false,
    // Nothing in this scene writes depth: every layer is additive light
    // with depthWrite off.
    depth: false,
  });
  r.outputColorSpace = THREE.SRGBColorSpace;
  r.toneMapping = THREE.NoToneMapping;

  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 50);
  camera.position.set(0, 0, 10);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();

  const scene = new THREE.Scene();
  const pointer = new THREE.Vector3(999, 999, 0);
  const ndc = new THREE.Vector2();
  const raycaster = new THREE.Raycaster();
  const hitPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
  const tmpColor = new THREE.Color();

  // ── DepthFog: mounted only in light theme on the R3F path ──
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

  // ── AestheticWave ──
  let wave: THREE.ShaderMaterial | null = null;
  const waveColor = new THREE.Color('#00d4ff');
  if (sim.grid && !m.noWave) {
    wave = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: gridVertexShader,
      fragmentShader: gridFragmentShader,
      uniforms: {
        uColor: { value: new THREE.Color('#00d4ff') },
        uTime: { value: 0 },
        uPointer: { value: new THREE.Vector2(0, 0) },
        uOpacity: { value: 1.0 },
      },
      side: THREE.DoubleSide,
    });
    const waveMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(30, 11, sim.waveSegX, sim.waveSegY),
      wave,
    );
    waveMesh.rotation.set(-1.02, 0.22, 0);
    waveMesh.position.set(1.1, -3.4, 2.5);
    scene.add(waveMesh);
  }

  // ── CursorGlow ──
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
  const core = new THREE.Mesh(new THREE.SphereGeometry(0.16, 12, 12), coreMat);
  const halo = new THREE.Mesh(new THREE.SphereGeometry(0.5, 12, 12), haloMat);
  const glow = new THREE.Group();
  glow.visible = false;
  glow.add(core, halo);
  scene.add(glow);

  // ── Neural group: filled once the engine is up, shown from its first
  // simulated frame (R3F mounted it on the first produced frame) ──
  const group = new THREE.Group();
  group.visible = false;
  scene.add(group);

  interface Field {
    engine: NeuralEngine;
    memory: WebAssembly.Memory;
    views: {
      buf: ArrayBuffer;
      pos: Float32Array;
      opac: Float32Array;
      size: Float32Array;
      connPos: Float32Array;
      connCol: Float32Array;
      pulse: Float32Array;
    } | null;
    nodePos: THREE.BufferAttribute;
    nodeOpac: THREE.BufferAttribute;
    nodeSize: THREE.BufferAttribute;
    nodeMat: THREE.ShaderMaterial;
    connPos: THREE.BufferAttribute;
    connCol: THREE.BufferAttribute;
    connGeometry: THREE.BufferGeometry;
    connMat: THREE.LineBasicMaterial;
    pulses: THREE.InstancedMesh;
    pulseMat: THREE.MeshBasicMaterial;
  }
  let field: Field | null = null;
  let pulseColorKey = '';
  let lastConnPost = -Infinity;

  initWasm()
    .then((out) => {
      const engine = new NeuralEngine(sim.nodes, sim.maxConnections, sim.pulses, sim.connectionDist);

      const dyn = (n: number, size: number) =>
        new THREE.BufferAttribute(new Float32Array(n * size), size).setUsage(THREE.DynamicDrawUsage);
      const nodePos = dyn(sim.nodes, 3);
      const nodeOpac = dyn(sim.nodes, 1);
      const nodeSize = dyn(sim.nodes, 1);
      const nodeGeometry = new THREE.BufferGeometry();
      nodeGeometry.setAttribute('position', nodePos);
      nodeGeometry.setAttribute('aOpacity', nodeOpac);
      nodeGeometry.setAttribute('aSize', nodeSize);
      const nodeMat = new THREE.ShaderMaterial({
        vertexShader: nodeVertexShader,
        fragmentShader: nodeFragmentShader,
        uniforms: {
          uColor: { value: new THREE.Color('#00d4ff') },
          uBoost: { value: 1.0 },
          uMinAlpha: { value: 0.0 },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });

      const connPos = dyn(sim.maxConnections * 2, 3);
      const connCol = dyn(sim.maxConnections * 2, 3);
      const connGeometry = new THREE.BufferGeometry();
      connGeometry.setAttribute('position', connPos);
      connGeometry.setAttribute('color', connCol);
      const connMat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.7,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });

      const pulseMat = new THREE.MeshBasicMaterial({
        toneMapped: false,
        transparent: true,
        opacity: 1,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });

      // Construction order = R3F's: points, lineSegments, instancedMesh.
      const points = new THREE.Points(nodeGeometry, nodeMat);
      points.frustumCulled = false;
      const lines = new THREE.LineSegments(connGeometry, connMat);
      lines.frustumCulled = false;
      const pulses = new THREE.InstancedMesh(new THREE.SphereGeometry(0.04, 3, 3), pulseMat, sim.pulses);
      pulses.frustumCulled = false;
      group.add(points, lines, pulses);

      field = {
        engine,
        memory: out.memory,
        views: null,
        nodePos,
        nodeOpac,
        nodeSize,
        nodeMat,
        connPos,
        connCol,
        connGeometry,
        connMat,
        pulses,
        pulseMat,
      };
    })
    // The host then mounts the main-thread path, which retries the engine
    // in a worker and then inline.
    .catch(rt.fail);

  rt.send({ type: 'backend', backend: 'wasm-worker:offscreen', connCap: sim.maxConnections });

  /** Zero-copy views into WASM memory; rebuilt only when memory.grow detaches them. */
  function views(f: Field) {
    const buf = f.memory.buffer;
    if (!f.views || f.views.buf !== buf) {
      const e = f.engine;
      f.views = {
        buf,
        pos: new Float32Array(buf, e.positions_ptr(), e.positions_len()),
        opac: new Float32Array(buf, e.opacities_ptr(), e.opacities_len()),
        size: new Float32Array(buf, e.sizes_ptr(), e.sizes_len()),
        connPos: new Float32Array(buf, e.conn_positions_ptr(), e.conn_positions_len()),
        connCol: new Float32Array(buf, e.conn_colors_ptr(), e.conn_colors_len()),
        pulse: new Float32Array(buf, e.pulse_matrices_ptr(), e.pulse_matrices_len()),
      };
    }
    return f.views;
  }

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
      const light = theme === 'light';

      // ── DepthFog ──
      if (fog.visible) {
        fogMat.color.set('#ffffff');
        fogMat.opacity = 1.0;
      }

      // ── AestheticWave ──
      if (wave) {
        const u = wave.uniforms;
        waveColor.lerp(tmpColor.set(themeColorHex(theme)), 0.04);
        u.uColor.value.copy(waveColor);
        u.uTime.value = t;
        u.uOpacity.value = light ? 0.0 : 1.0;
        u.uPointer.value.set(pointer.x / 60, pointer.y / 60);
        wave.blending = light ? THREE.NormalBlending : THREE.AdditiveBlending;
      }

      // ── CursorGlow ──
      const active = pointer.x < 100; // sentinel 999 = pointer not yet over the canvas
      glow.visible = active;
      if (active) {
        glow.position.copy(pointer);
        tmpColor.set(themeColorHex(theme));
        coreMat.color.copy(tmpColor);
        haloMat.color.copy(tmpColor);
        glow.scale.setScalar(1 + Math.sin(t * 4) * 0.12);
        const dim = light ? 0.25 : 1;
        coreMat.opacity = 0.9 * dim;
        haloMat.opacity = 0.12 * dim;
      }

      // ── Scene: rotation, simulation, upload ──
      if (rt.running) {
        group.rotation.y = t * 0.015;
        group.rotation.x = Math.sin(t * 0.04) * 0.04;

        const f = field;
        if (f) {
          tmpColor.set(themeColorHex(theme));
          const e = f.engine;
          e.tick(delta, pointer.x, pointer.y, pointer.z, tmpColor.r, tmpColor.g, tmpColor.b, rt.transitioning);
          const v = views(f);
          const connCount = e.conn_count();
          const cr = e.color_r();
          const cg = e.color_g();
          const cb = e.color_b();
          rt.warm();

          const now = performance.now();
          if (now - lastConnPost >= HUD_PERIOD_MS) {
            lastConnPost = now;
            rt.send({ type: 'conn', n: connCount });
          }

          // Nodes
          (f.nodePos.array as Float32Array).set(v.pos);
          (f.nodeOpac.array as Float32Array).set(v.opac);
          (f.nodeSize.array as Float32Array).set(v.size);
          f.nodePos.needsUpdate = true;
          f.nodeOpac.needsUpdate = true;
          f.nodeSize.needsUpdate = true;
          const nu = f.nodeMat.uniforms;
          nu.uColor.value.setRGB(cr, cg, cb);
          f.nodeMat.blending = light ? THREE.NormalBlending : THREE.AdditiveBlending;
          nu.uBoost.value = light ? 0.35 : 1.0;
          nu.uMinAlpha.value = 0.0;

          // Connections: only the active range (the rest is stale, never drawn)
          const used = connCount * 6;
          (f.connPos.array as Float32Array).set(v.connPos.subarray(0, used));
          (f.connCol.array as Float32Array).set(v.connCol.subarray(0, used));
          f.connPos.clearUpdateRanges();
          f.connPos.addUpdateRange(0, used);
          f.connPos.needsUpdate = true;
          f.connCol.clearUpdateRanges();
          f.connCol.addUpdateRange(0, used);
          f.connCol.needsUpdate = true;
          // Light mode: hide connections entirely — they compound into gray.
          f.connGeometry.setDrawRange(0, light ? 0 : connCount * 2);
          f.connMat.blending = light ? THREE.NormalBlending : THREE.AdditiveBlending;
          f.connMat.opacity = light ? 0 : 0.7;

          // Pulses
          const mesh = f.pulses;
          (mesh.instanceMatrix.array as Float32Array).set(v.pulse);
          mesh.instanceMatrix.needsUpdate = true;
          const cMul = light ? 0.08 : 2.0;
          const key = `${(cr * 100) | 0},${(cg * 100) | 0},${(cb * 100) | 0},${theme}`;
          if (key !== pulseColorKey) {
            pulseColorKey = key;
            tmpColor.setRGB(cr * cMul, cg * cMul, cb * cMul);
            for (let i = 0; i < sim.pulses; i++) mesh.setColorAt(i, tmpColor);
            if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
          }
          f.pulseMat.blending = light ? THREE.NormalBlending : THREE.AdditiveBlending;
          f.pulseMat.opacity = light ? 0.03 : 1.0;
          group.visible = true;
        }
      }

      r.render(scene, camera);
    },
  };
});
