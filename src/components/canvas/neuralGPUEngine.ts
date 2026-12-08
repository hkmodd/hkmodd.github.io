/* ═══════════════════════════════════════════════════════════════════
   NEURAL MESH v5 — GPU-resident simulation (WebGPU / TSL compute).

   The per-frame physics ported from wasm/src/lib.rs runs entirely on the
   GPU as three compute kernels; node/connection/pulse data lives in GPU
   storage buffers that the render materials read directly as attributes.
   The CPU's whole per-frame job is: update a handful of uniforms and
   dispatch. Zero simulation math, zero buffer uploads on the main thread.

   Backend: WebGPU where available; three's WebGL2 backend otherwise
   (TSL transpiles to GLSL, compute runs via transform feedback). All
   kernels are written fallback-safe: no atomics, each thread writes only
   its own output index.

   This module is DOM-free: the same engine is built on the main thread
   (NeuralMeshGPUInline, R3F) and inside neuralGPU.worker (OffscreenCanvas).
   The device tier arrives as an argument — matchMedia does not exist in a
   worker, so the main thread decides it once and hands it over.
   ═══════════════════════════════════════════════════════════════════ */

import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  uniform,
  instancedArray,
  instanceIndex,
  vertexIndex,
  select,
  uv,
  positionLocal,
  positionGeometry,
  positionView,
  varying,
  float,
  int,
  uint,
  vec3,
  vec4,
  sin,
  cos,
  exp,
  pow,
  length,
  dot,
  max,
  clamp,
  smoothstep,
  step,
  mix,
  hash,
  floor,
  fract,
  abs,
  vec2,
} from 'three/tsl';
import { createNeuralLayout } from '@/lib/neuralLayout';
import type { SimQuality } from '@/lib/quality';

// Uniform grid for bounded-neighborhood connections (no atomics).
// Cell size ≈ connectionDist so a 3×3×3 Moore neighbourhood is complete.
// Each cell holds GRID_SLOTS last-writer-wins slots — portable across
// WGSL compute and the GLSL transform-feedback fallback.
const GRID_DIM = 16;
const GRID_SLOTS = 4;
const GRID_HALF = 22.0;
const GRID_CELLS = GRID_DIM * GRID_DIM * GRID_DIM;
const GRID_LEN = GRID_CELLS * GRID_SLOTS;
const CELL_SIZE = (2 * GRID_HALF) / GRID_DIM;

// tan(fov/2) for the fixed 55° camera — used to convert the original
// gl_PointSize device-pixel sizing into world units at any resolution.
export const TAN_HALF_FOV = Math.tan((55 * Math.PI) / 180 / 2);

const tmpColor = new THREE.Color();

export function themeHex(theme: string): string {
  return theme === 'redteam' ? '#ff0033' : theme === 'light' ? '#0066cc' : '#00d4ff';
}

/* ═══════════════════════════════════════════════════════════════════
   ENGINE — buffers, uniforms, kernels, materials (created once)
   ═══════════════════════════════════════════════════════════════════ */

export function createEngine(SIM: SimQuality) {
  // Per-node connection budget: K slots × nodes = fixed segment pool, drawn
  // every frame with degenerate (A==B) segments for empty slots — no
  // compaction, no atomics, backend-portable.
  const K_PER_NODE = SIM.kPerNode;
  const CONN_COUNT = SIM.nodes * K_PER_NODE;

  const layout = createNeuralLayout(SIM.nodes, SIM.pulses);

  // ── Uniforms (CPU → GPU, a few floats per frame) ──
  const uTime = uniform(0);
  const uDt = uniform(0);
  const uPointer = uniform(new THREE.Vector3(999, 999, 0));
  const uColor = uniform(new THREE.Color('#00d4ff'));
  const uBurst = uniform(1);
  const uTransMul = uniform(1);
  const uBoost = uniform(1);
  const uConnOpacity = uniform(0.7);
  const uPulseColor = uniform(new THREE.Color('#00d4ff').multiplyScalar(2));
  const uPulseOpacity = uniform(1);
  const uSeed = uniform(0);
  // (drawing-buffer height / 2) / tan(fov/2) — updated per frame so the
  // px→world size conversion tracks the real canvas like gl_PointSize did.
  const uProjFactor = uniform(691.6);

  // ── Storage buffers ──
  const basePos = instancedArray(layout.basePositions, 'vec3');
  const baseOpac = instancedArray(layout.baseOpacities, 'float');
  const baseSize = instancedArray(layout.baseSizes, 'float');
  const phases = instancedArray(layout.phases, 'float');
  const speeds = instancedArray(layout.speeds, 'float');

  const livePos = instancedArray(SIM.nodes, 'vec3');
  const liveOpac = instancedArray(SIM.nodes, 'float');
  const liveSize = instancedArray(SIM.nodes, 'float');

  const connA = instancedArray(CONN_COUNT, 'vec3');
  const connB = instancedArray(CONN_COUNT, 'vec3');
  const connCol = instancedArray(CONN_COUNT, 'vec3');

  const pulseFrom = instancedArray(layout.pulseFrom, 'float');
  const pulseTo = instancedArray(layout.pulseTo, 'float');
  const pulseProg = instancedArray(layout.pulseProgress, 'float');
  const pulseSpd = instancedArray(layout.pulseSpeed, 'float');
  const pulsePos = instancedArray(SIM.pulses, 'vec3');
  const pulseScale = instancedArray(SIM.pulses, 'float');

  // Cell occupancy as float indices (-1 = empty). Float storage is the
  // portable type on the WebGL2 transform-feedback fallback.
  const gridSlot = instancedArray(GRID_LEN, 'float');

  // Every buffer READ inside a compute kernel or by index in a render
  // shader needs PBO-texture backing on the WebGL2 fallback backend
  // (official examples do the same); harmless no-op on real WebGPU.
  for (const b of [
    basePos, baseOpac, baseSize, phases, speeds,
    livePos, liveOpac, liveSize,
    connA, connB, connCol,
    pulseFrom, pulseTo, pulseProg, pulseSpd,
    gridSlot,
  ]) {
    (b as unknown as { setPBO?: (v: boolean) => void }).setPBO?.(true);
  }

  // ═══ KERNEL 1 — nodes: drift + pointer repulsion (port of lib.rs) ═══
  const computeNodes = Fn(() => {
    const i = instanceIndex;
    const base = basePos.element(i);
    const phase = phases.element(i).toVar();
    const speed = speeds.element(i).toVar();
    const t = uTime;

    const breathe = sin(t.mul(0.5)).mul(0.35);
    const pos = vec3(
      base.x.add(sin(t.mul(0.25).mul(speed).add(phase)).mul(1.2).mul(uBurst)),
      base.y.add(cos(t.mul(0.2).mul(speed).add(phase.mul(1.3))).mul(1.2).mul(uBurst)),
      base.z.add(sin(t.mul(0.15).mul(speed).add(phase.mul(0.7))).mul(0.6)).add(breathe),
    ).toVar();

    const d = pos.sub(uPointer).toVar();
    const dist = length(d).toVar();
    If(dist.lessThan(4.5).and(dist.greaterThan(0.001)), () => {
      const norm = float(1).sub(dist.div(4.5));
      const force = norm.mul(norm).mul(2.8);
      const push = d.div(dist).mul(force).mul(vec3(1, 1, 0.5));
      pos.assign(pos.add(push));
    });

    livePos.element(i).assign(pos);

    const pd = length(pos.xy.sub(uPointer.xy));
    const prox = max(float(1).sub(pd.div(6)), 0);
    liveOpac.element(i).assign(baseOpac.element(i).add(prox.mul(0.7)));
    liveSize.element(i).assign(baseSize.element(i).mul(prox.add(1)));
  })().compute(SIM.nodes);

  // ═══ KERNEL 2a — clear grid slots (one thread per slot) ═══
  const computeClearGrid = Fn(() => {
    gridSlot.element(instanceIndex).assign(float(-1));
  })().compute(GRID_LEN);

  // ═══ KERNEL 2b — scatter each node into its cell (last-writer-wins) ═══
  const computeScatter = Fn(() => {
    const i = instanceIndex;
    const p = livePos.element(i);
    const inv = float(1 / CELL_SIZE);
    const half = float(GRID_HALF);
    const dimMax = float(GRID_DIM - 0.001);
    const dimi = int(GRID_DIM);
    const cx = int(clamp(p.x.add(half).mul(inv), float(0), dimMax));
    const cy = int(clamp(p.y.add(half).mul(inv), float(0), dimMax));
    const cz = int(clamp(p.z.add(half).mul(inv), float(0), dimMax));
    const cell = cx.add(cy.mul(dimi)).add(cz.mul(dimi).mul(dimi));
    const slot = int(i.mod(uint(GRID_SLOTS)));
    gridSlot.element(cell.mul(int(GRID_SLOTS)).add(slot)).assign(float(i));
  })().compute(SIM.nodes);

  // ═══ KERNEL 2c — connections: 27-cell × SLOTS neighbourhood ═══
  // Thread c owns (node i = c/K, slot s = c%K) and scans only the
  // Moore neighbourhood of i's cell. Each thread writes only its own
  // index — portable across WGSL compute and GLSL transform-feedback.
  const computeConnections = Fn(() => {
    const c = instanceIndex;
    const nodeI = int(c.div(uint(K_PER_NODE))).toVar();
    const slotWanted = int(c.mod(uint(K_PER_NODE))).toVar();

    const a = livePos.element(nodeI).toVar();
    const found = int(-1).toVar();
    const cnt = int(0).toVar();
    const distSq = float(SIM.connectionDist * SIM.connectionDist);

    const inv = float(1 / CELL_SIZE);
    const half = float(GRID_HALF);
    const dimMax = float(GRID_DIM - 0.001);
    const dimi = int(GRID_DIM);
    const icx = int(clamp(a.x.add(half).mul(inv), float(0), dimMax)).toVar();
    const icy = int(clamp(a.y.add(half).mul(inv), float(0), dimMax)).toVar();
    const icz = int(clamp(a.z.add(half).mul(inv), float(0), dimMax)).toVar();

    // Fixed-bound 108-iteration loop (27 cells × 4 slots). Straight-line
    // select accumulation — no Break, no divergent writes.
    Loop({ start: int(0), end: int(27 * GRID_SLOTS), type: 'int', condition: '<' }, ({ i: n }) => {
      const neigh = n.div(int(GRID_SLOTS));
      const slot = n.mod(int(GRID_SLOTS));
      const ndx = neigh.mod(int(3)).sub(int(1));
      const ndy = neigh.div(int(3)).mod(int(3)).sub(int(1));
      const ndz = neigh.div(int(9)).sub(int(1));
      const nx = icx.add(ndx);
      const ny = icy.add(ndy);
      const nz = icz.add(ndz);
      const inside = nx.greaterThanEqual(0).and(nx.lessThan(dimi))
        .and(ny.greaterThanEqual(0)).and(ny.lessThan(dimi))
        .and(nz.greaterThanEqual(0)).and(nz.lessThan(dimi));
      const cell = nx.add(ny.mul(dimi)).add(nz.mul(dimi).mul(dimi));
      const safeCell = select(inside, cell, int(0));
      const raw = gridSlot.element(safeCell.mul(int(GRID_SLOTS)).add(slot));
      const j = int(raw);
      const valid = inside.and(raw.greaterThanEqual(0)).and(j.greaterThan(nodeI));
      const b = livePos.element(select(j.greaterThanEqual(0), uint(j), uint(0)));
      const diff = a.sub(b);
      const dsq = dot(diff, diff);
      const hit = valid.and(dsq.lessThan(distSq));
      found.assign(select(hit.and(cnt.equal(slotWanted)), j, found));
      cnt.addAssign(select(hit, int(1), int(0)));
    });

    // Default: degenerate segment (A==B rasterizes nothing) with black color.
    connA.element(c).assign(a);
    connB.element(c).assign(a);
    connCol.element(c).assign(vec3(0));

    If(found.greaterThanEqual(0), () => {
      const b = livePos.element(found).toVar();
      const dd = length(a.sub(b));
      const alpha = float(1).sub(dd.div(SIM.connectionDist));
      const mid = a.add(b).mul(0.5);
      const pd = length(mid.xy.sub(uPointer.xy));
      const prox = max(float(1).sub(pd.div(4)), 0);
      const bright = alpha.mul(0.5).add(prox.mul(1.2)).mul(uTransMul);
      const avgZ = a.z.add(b.z).mul(0.5);
      const fog = smoothstep(float(-10), float(4), avgZ);
      const fb = bright.mul(fog.mul(0.7).add(0.3));

      connB.element(c).assign(b);
      connCol.element(c).assign(uColor.rgb.mul(fb));
    });
  })().compute(CONN_COUNT);

  // ═══ KERNEL 3 — pulses (port of lib.rs pulse pass) ═══
  const computePulses = Fn(() => {
    const i = instanceIndex;
    const prog = pulseProg.element(i).toVar();
    prog.addAssign(uDt.mul(pulseSpd.element(i)));

    If(prog.greaterThanEqual(1), () => {
      pulseFrom.element(i).assign(pulseTo.element(i));
      const h1 = hash(i.add(uint(uSeed)));
      pulseTo.element(i).assign(floor(h1.mul(SIM.nodes)).min(SIM.nodes - 1));
      prog.assign(0);
      const h2 = hash(i.add(uint(uSeed)).add(uint(7919)));
      pulseSpd.element(i).assign(h2.mul(0.8).add(0.3));
    });
    pulseProg.element(i).assign(prog);

    const f = livePos.element(uint(pulseFrom.element(i)));
    const tt = livePos.element(uint(pulseTo.element(i)));
    const arc = sin(prog.mul(Math.PI));
    const p = mix(f, tt, prog);
    pulsePos.element(i).assign(vec3(p.x, p.y, p.z.add(arc.mul(0.8))));
    pulseScale.element(i).assign(arc.mul(1.2).add(1));
  })().compute(SIM.pulses);

  // ═══ MATERIAL — nodes (instanced sprites; port of the GLSL shaders) ═══
  const nodeMat = new THREE.SpriteNodeMaterial();
  nodeMat.transparent = true;
  nodeMat.depthWrite = false;
  nodeMat.blending = THREE.AdditiveBlending;
  nodeMat.positionNode = livePos.toAttribute();
  // Faithful port of the GL sizing: px = clamp(aSize * 300/dist, 1, 12),
  // converted back to world units (world = px * dist / projFactor). The
  // group only rotates a few degrees, so camera-in-object-space ≈ (0,0,10).
  nodeMat.scaleNode = Fn(() => {
    const dist = length(livePos.toAttribute().sub(vec3(0, 0, 10))).max(0.1);
    const px = clamp(liveSize.toAttribute().mul(300).div(dist), 1, 12);
    return px.mul(dist).div(uProjFactor);
  })();
  nodeMat.colorNode = Fn(() => {
    const dC = length(uv().sub(0.5)).toVar();
    const vDist = positionView.z.negate().toVar();
    const defocus = smoothstep(float(4), float(16), vDist);
    const core = smoothstep(float(0), float(0.5), dC).oneMinus().mul(float(1).sub(defocus.mul(0.5)));
    const glow = exp(dC.mul(-4)).mul(0.8).mul(defocus.mul(0.6).add(1));
    const fogN = smoothstep(float(5), float(25), vDist).oneMinus();
    const alpha = clamp(
      core.add(glow).mul(liveOpac.toAttribute()).mul(fogN).mul(uBoost),
      0,
      1,
    ).mul(step(dC, float(0.5)));
    return vec4(uColor.rgb.mul(glow.mul(0.5).add(1)), alpha);
  })();

  // ═══ MATERIAL — connections ═══
  const connMat = new THREE.LineBasicNodeMaterial();
  connMat.transparent = true;
  connMat.depthWrite = false;
  connMat.blending = THREE.AdditiveBlending;
  // Plain (non-instanced) LineSegments: each of the CONN_COUNT*2 vertices
  // computes its segment index and reads endpoints/colors straight from
  // the compute storage buffers by index — no instanced line draw, no
  // per-instance attributes, just the vertexIndex pattern verified on
  // both node builders.
  connMat.positionNode = Fn(() => {
    const c = vertexIndex.div(uint(2));
    const endpoint = float(vertexIndex.mod(uint(2)));
    return mix(connA.element(c), connB.element(c), endpoint);
  })();
  connMat.colorNode = Fn(() => {
    const c = vertexIndex.div(uint(2));
    return vec4(connCol.element(c), uConnOpacity);
  })();

  // ═══ MATERIAL — pulses ═══
  const pulseMat = new THREE.MeshBasicNodeMaterial();
  pulseMat.transparent = true;
  pulseMat.depthWrite = false;
  pulseMat.blending = THREE.AdditiveBlending;
  pulseMat.positionNode = positionLocal
    .mul(pulseScale.toAttribute())
    .add(pulsePos.toAttribute());
  pulseMat.colorNode = vec4(uPulseColor.rgb, uPulseOpacity);

  return {
    uniforms: {
      uTime, uDt, uPointer, uColor, uBurst, uTransMul, uBoost,
      uConnOpacity, uPulseColor, uPulseOpacity, uSeed, uProjFactor,
    },
    kernels: { computeNodes, computeClearGrid, computeScatter, computeConnections, computePulses },
    /** Dispatch order = data dependency order. */
    pipeline: [computeNodes, computeClearGrid, computeScatter, computeConnections, computePulses],
    materials: { nodeMat, connMat, pulseMat },
    connCount: CONN_COUNT,
  };
}

export type NeuralEngine = ReturnType<typeof createEngine>;

/* ═══════════════════════════════════════════════════════════════════
   AESTHETIC WAVE — TSL. Crests only, no filled disc.
   ═══════════════════════════════════════════════════════════════════ */

export function createGridMaterial() {
  const uGridColor = uniform(new THREE.Color('#00d4ff'));
  const uGridTime = uniform(0);
  const uGridPointer = uniform(new THREE.Vector2(0, 0));
  const uGridOpacity = uniform(1);

  const mat = new THREE.MeshBasicNodeMaterial();
  mat.transparent = true;
  mat.depthWrite = false;
  mat.side = THREE.DoubleSide;
  mat.blending = THREE.AdditiveBlending;

  // Height field, evaluated per VERTEX — exactly where the reference GLSL
  // shader computes it. The first TSL port called this from colorNode too,
  // which re-ran four sins, an exp and a ripple sin for every fragment of a
  // half-screen plane at native DPR. positionGeometry (the raw attribute),
  // not positionLocal: it cannot be affected by the positionNode assignment.
  const waveH = Fn(() => {
    const t = uGridTime;
    const p = positionGeometry;
    const x = p.x;
    const y = p.y;
    const w1 = sin(x.mul(0.28).add(t.mul(0.72))).mul(1.15);
    const w2 = sin(y.mul(0.18).sub(t.mul(0.48)).add(x.mul(0.06))).mul(0.72);
    const w3 = sin(x.mul(0.7).add(y).mul(0.48).add(t.mul(1.15))).mul(0.32);
    const w4 = sin(x.mul(1.15).sub(y.mul(0.7)).add(t.mul(1.9))).mul(0.14);
    const gc = uv().sub(0.5);
    const pDist = length(gc.sub(uGridPointer));
    const ripple = exp(pDist.mul(-3.4)).mul(sin(t.mul(2.8).sub(pDist.mul(16)))).mul(0.55);
    return w1.add(w2).add(w3).add(w4).add(ripple);
  });
  const h = waveH();
  // = the GLSL `varying float vCrest`: clamped per vertex, interpolated.
  const vCrest = varying(clamp(h.mul(0.5).add(0.38), 0, 1), 'vCrest');

  mat.positionNode = positionLocal.add(vec3(0, h.mul(0.45), h.mul(0.22)));

  mat.colorNode = Fn(() => {
    const crest = vCrest;
    const band = smoothstep(float(0), float(0.12), uv().y).mul(smoothstep(float(0.82), float(0.36), uv().y));
    const sides = smoothstep(float(0), float(0.08), uv().x).mul(smoothstep(float(1), float(0.92), uv().x));
    const fade = band.mul(sides);

    const foam = pow(smoothstep(float(0.48), float(0.92), crest), 1.2);
    const ridges = float(1).sub(smoothstep(float(0), float(0.07), abs(fract(crest.mul(4.2)).sub(0.5))))
      .mul(smoothstep(float(0.35), float(0.7), crest));
    const drift = uv().add(vec2(uGridTime.mul(0.01), 0));
    const cx = abs(fract(drift.x.mul(3.2)).sub(0.5));
    const cables = float(1).sub(smoothstep(float(0), float(0.012), cx)).mul(0.12).mul(foam);

    const alpha = foam.mul(0.55).add(ridges.mul(0.85)).add(cables).mul(fade).mul(uGridOpacity);

    const magenta = vec3(1, 0.16, 0.42);
    const trough = mix(uGridColor.rgb, magenta, 0.42).mul(0.7);
    const col = mix(trough, uGridColor.rgb.mul(1.35), foam);
    return vec4(col, alpha);
  })();

  // Lerp state for uGridColor, carried across frames.
  const color = new THREE.Color('#00d4ff');
  return { mat, uGridColor, uGridTime, uGridPointer, uGridOpacity, color };
}

export type NeuralGrid = ReturnType<typeof createGridMaterial>;

/* ═══════════════════════════════════════════════════════════════════
   STEP — the CPU's entire per-frame contribution. One function so the
   R3F path and the worker path cannot drift apart: uniforms, theme blend
   modes, grid uniforms, then the single compute dispatch.
   ═══════════════════════════════════════════════════════════════════ */

export interface StepInput {
  t: number;
  delta: number;
  pointer: THREE.Vector3;
  theme: string;
  transitioning: boolean;
  /** Drawing-buffer height in device px. */
  bufH: number;
}

export function stepEngine(
  renderer: { compute: (nodes: NeuralEngine['pipeline']) => unknown },
  engine: NeuralEngine,
  grid: NeuralGrid,
  { t, delta, pointer, theme, transitioning, bufH }: StepInput,
): void {
  const u = engine.uniforms;

  u.uTime.value = t;
  u.uDt.value = Math.min(delta, 0.1);
  u.uPointer.value.copy(pointer);
  u.uBurst.value = transitioning ? 5 : 1;
  u.uTransMul.value = transitioning ? 2 : 1;
  u.uSeed.value = (u.uSeed.value + 1) % 1000000;
  u.uProjFactor.value = (bufH * 0.5) / TAN_HALF_FOV;

  // Theme colour lerp (same 0.04 rate the WASM engine used)
  tmpColor.set(themeHex(theme));
  (u.uColor.value as THREE.Color).lerp(tmpColor, 0.04);

  u.uBoost.value = theme === 'light' ? 0.35 : 1.0;
  u.uConnOpacity.value = theme === 'light' ? 0 : 0.7;
  const cMul = theme === 'light' ? 0.08 : 2.0;
  (u.uPulseColor.value as THREE.Color).copy(u.uColor.value as THREE.Color).multiplyScalar(cMul);
  u.uPulseOpacity.value = theme === 'light' ? 0.03 : 1.0;

  const blend = theme === 'light' ? THREE.NormalBlending : THREE.AdditiveBlending;
  engine.materials.nodeMat.blending = blend;
  engine.materials.connMat.blending = blend;
  engine.materials.pulseMat.blending = blend;

  // Grid uniforms
  grid.color.lerp(tmpColor.set(themeHex(theme)), 0.04);
  (grid.uGridColor.value as THREE.Color).copy(grid.color);
  grid.uGridTime.value = t;
  grid.uGridOpacity.value = theme === 'light' ? 0 : 1;
  (grid.uGridPointer.value as THREE.Vector2).set(pointer.x / 60, pointer.y / 60);
  grid.mat.blending = blend;

  // One call, one compute pass, one submit. WebGPU orders dispatches in
  // a pass and makes each one's storage writes visible to the next.
  renderer.compute(engine.pipeline);
}
