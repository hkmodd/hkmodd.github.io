import { useMemo, useRef, useCallback, useState } from 'react';
import { Canvas, useFrame } from '@react-three/fiber';
import DprGovernor from '@/components/canvas/DprGovernor';
import { useAppStore } from '@/store/useAppStore';
import { useNeuralSource } from '@/hooks/useNeuralSource';
import { getSimQuality, getInitialDpr, MIN_DPR } from '@/lib/quality';
import { neuralStats } from '@/lib/neuralStats';
import { supportsScrollTimeline } from '@/lib/runtime';
import { useNeuralFade } from '@/hooks/useNeuralFade';
import * as THREE from 'three';
import {
  nodeVertexShader,
  nodeFragmentShader,
  gridVertexShader,
  gridFragmentShader,
  themeColorHex,
} from './neuralGLShaders';

// Device-tier simulation size, chosen once at load.
const SIM = getSimQuality();
const IS_COARSE =
  typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

/* ═══════════════════════════════════════════════════════════════════
   NEURAL MESH GL — main-thread path (R3F).

   The fallback of NeuralMeshGL: used only where the scene cannot be
   rendered from a worker. The Rust/WASM physics still runs in its own
   Web Worker here (useNeuralSource), inline as a last resort. Same
   shaders as neuralGL.worker (neuralGLShaders).
   ═══════════════════════════════════════════════════════════════════ */

const tmpColor = new THREE.Color();

function AestheticWave({ pointerRef }: { pointerRef: React.MutableRefObject<THREE.Vector3> }) {
  const shaderRef = useRef<THREE.ShaderMaterial>(null!);
  const colorRef = useRef(new THREE.Color('#00d4ff'));

  useFrame(({ clock }) => {
    const mat = shaderRef.current;
    if (!mat) return;
    // Read store inside frame loop — avoids React re-render on theme change
    const theme = useAppStore.getState().theme;
    const targetColor = themeColorHex(theme);
    colorRef.current.lerp(tmpColor.set(targetColor), 0.04);
    mat.uniforms.uColor.value.copy(colorRef.current);
    mat.uniforms.uTime.value = clock.getElapsedTime();
    // Ghost mode: barely visible grid in light theme
    // Light mode: grid hidden entirely — it adds gray wash
    mat.uniforms.uOpacity.value = theme === 'light' ? 0.0 : 1.0;

    const p = pointerRef.current;
    mat.uniforms.uPointer.value.set(p.x / 60, p.y / 60);

    // Blending depends on theme too — fold into this single frame callback
    mat.blending = theme === 'light' ? THREE.NormalBlending : THREE.AdditiveBlending;
  });

  const uniforms = useMemo(
    () => ({
      uColor: { value: new THREE.Color('#00d4ff') },
      uTime: { value: 0 },
      uPointer: { value: new THREE.Vector2(0, 0) },
      uOpacity: { value: 1.0 },
    }),
    []
  );

  return (
    <mesh rotation={[-1.02, 0.22, 0]} position={[1.1, -3.4, 2.5]}>
      <planeGeometry args={[30, 11, SIM.waveSegX, SIM.waveSegY]} />
      <shaderMaterial
        ref={shaderRef}
        transparent
        depthWrite={false}
        blending={THREE.AdditiveBlending}
        vertexShader={gridVertexShader}
        fragmentShader={gridFragmentShader}
        uniforms={uniforms}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
}

// ═══════════════════════════════════════════════════════════════════
//  VOLUMETRIC FOG PLANE (unchanged)
// ═══════════════════════════════════════════════════════════════════

function DepthFog() {
  const matRef = useRef<THREE.MeshBasicMaterial>(null!);

  useFrame(() => {
    const theme = useAppStore.getState().theme;
    if (matRef.current) {
      if (theme === 'light') {
        // Ghost mode: white fog pushes far particles out of sight
        matRef.current.color.set('#ffffff');
        matRef.current.opacity = 1.0;
      } else {
        // Dark is already void — a black quad read as a lake.
        matRef.current.opacity = 0.0;
      }
    }
  });

  return (
    <mesh position={[0, 0, -10]}>
      <planeGeometry args={[80, 80]} />
      <meshBasicMaterial
        ref={matRef}
        transparent
        opacity={0.6}
        color="#000000"
        depthWrite={false}
      />
    </mesh>
  );
}

// ═══════════════════════════════════════════════════════════════════
//  CURSOR GLOW (unchanged) — additive orb that rides the pointer's 3D
//  position, hidden until the pointer enters the canvas (sentinel 999).
// ═══════════════════════════════════════════════════════════════════
function CursorGlow({ pointerRef }: { pointerRef: React.MutableRefObject<THREE.Vector3> }) {
  const groupRef = useRef<THREE.Group>(null!);
  const coreMatRef = useRef<THREE.MeshBasicMaterial>(null!);
  const haloMatRef = useRef<THREE.MeshBasicMaterial>(null!);

  useFrame(({ clock }) => {
    const g = groupRef.current;
    if (!g) return;
    const p = pointerRef.current;
    const active = p.x < 100; // sentinel 999 = pointer not yet over the canvas
    g.visible = active;
    if (!active) return;

    g.position.copy(p);

    const theme = useAppStore.getState().theme;
    const hex = themeColorHex(theme);
    tmpColor.set(hex);
    if (coreMatRef.current) coreMatRef.current.color.copy(tmpColor);
    if (haloMatRef.current) haloMatRef.current.color.copy(tmpColor);

    // Gentle breathing
    g.scale.setScalar(1 + Math.sin(clock.getElapsedTime() * 4) * 0.12);

    // Light theme: dim so the white canvas stays pristine
    const dim = theme === 'light' ? 0.25 : 1;
    if (coreMatRef.current) coreMatRef.current.opacity = 0.9 * dim;
    if (haloMatRef.current) haloMatRef.current.opacity = 0.12 * dim;
  });

  return (
    <group ref={groupRef} visible={false}>
      {/* Hot core */}
      <mesh>
        <sphereGeometry args={[0.16, 12, 12]} />
        <meshBasicMaterial ref={coreMatRef} transparent opacity={0.9} blending={THREE.AdditiveBlending} depthWrite={false} toneMapped={false} />
      </mesh>
      {/* Soft halo */}
      <mesh>
        <sphereGeometry args={[0.5, 12, 12]} />
        <meshBasicMaterial ref={haloMatRef} transparent opacity={0.12} blending={THREE.AdditiveBlending} depthWrite={false} toneMapped={false} />
      </mesh>
    </group>
  );
}

// ═══════════════════════════════════════════════════════════════════
//  SCENE — one authoritative frame loop drives all three WASM meshes.
// ═══════════════════════════════════════════════════════════════════

function NeuralMeshScene() {
  const pointerRef = useRef(new THREE.Vector3(999, 999, 0));
  const groupRef = useRef<THREE.Group>(null!);
  const { source, ready } = useNeuralSource();

  // Boot-screen handshake: a few produced frames = shaders compiled,
  // worker (or inline WASM) alive, first-use hitches absorbed.
  const warmFrames = useRef(0);
  /** Last simulated frame uploaded to the GPU (see NeuralFrame.seq). */
  const uploadedSeq = useRef(-1);

  // ── Node buffers ──
  const nodeMatRef = useRef<THREE.ShaderMaterial>(null!);
  const { nodeGeometry, nodePosAttr, nodeOpacAttr, nodeSizeAttr, nodeUniforms } = useMemo(() => {
    const posArr = new Float32Array(SIM.nodes * 3);
    const opacArr = new Float32Array(SIM.nodes);
    const sizeArr = new Float32Array(SIM.nodes);
    const nodePosAttr = new THREE.BufferAttribute(posArr, 3).setUsage(THREE.DynamicDrawUsage);
    const nodeOpacAttr = new THREE.BufferAttribute(opacArr, 1).setUsage(THREE.DynamicDrawUsage);
    const nodeSizeAttr = new THREE.BufferAttribute(sizeArr, 1).setUsage(THREE.DynamicDrawUsage);
    const nodeGeometry = new THREE.BufferGeometry();
    nodeGeometry.setAttribute('position', nodePosAttr);
    nodeGeometry.setAttribute('aOpacity', nodeOpacAttr);
    nodeGeometry.setAttribute('aSize', nodeSizeAttr);
    const nodeUniforms = {
      uColor: { value: new THREE.Color('#00d4ff') },
      uBoost: { value: 1.0 },
      uMinAlpha: { value: 0.0 },
    };
    return { nodeGeometry, nodePosAttr, nodeOpacAttr, nodeSizeAttr, nodeUniforms };
  }, []);

  // ── Connection buffers ──
  const connMatRef = useRef<THREE.LineBasicMaterial>(null!);
  const { connGeometry, connPosAttr, connColAttr } = useMemo(() => {
    const posArr = new Float32Array(SIM.maxConnections * 6);
    const colArr = new Float32Array(SIM.maxConnections * 6);
    const connPosAttr = new THREE.BufferAttribute(posArr, 3).setUsage(THREE.DynamicDrawUsage);
    const connColAttr = new THREE.BufferAttribute(colArr, 3).setUsage(THREE.DynamicDrawUsage);
    const connGeometry = new THREE.BufferGeometry();
    connGeometry.setAttribute('position', connPosAttr);
    connGeometry.setAttribute('color', connColAttr);
    return { connGeometry, connPosAttr, connColAttr };
  }, []);

  // ── Pulse instanced mesh ──
  const pulseMeshRef = useRef<THREE.InstancedMesh>(null!);
  const prevPulseColorKey = useRef('');
  const pulseGeo = useMemo(() => new THREE.SphereGeometry(0.04, 3, 3), []);
  const pulseMat = useMemo(
    () => new THREE.MeshBasicMaterial({
      toneMapped: false,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      // Additive light does not occlude; matches the WebGPU path.
      depthWrite: false,
    }),
    []
  );

  const handlePointerMove = useCallback(
    (e: THREE.Event & { point: THREE.Vector3 }) => {
      pointerRef.current.copy(e.point);
    },
    []
  );

  useFrame(({ clock, gl }, delta) => {
    // ── Skip expensive work when canvas is scrolled off-screen ──
    if (!useAppStore.getState().canvasVisible) return;

    const group = groupRef.current;
    if (!group) return;

    // Slow rotation
    const t = clock.getElapsedTime();
    group.rotation.y = t * 0.015;
    group.rotation.x = Math.sin(t * 0.04) * 0.04;

    if (!source) return;

    // ── Telemetry (plain assignments — read by the HUD at its own pace) ──
    neuralStats.backend = source.mode === 'inline' ? 'wasm-inline' : 'wasm-worker';
    neuralStats.nodes = SIM.nodes;
    neuralStats.connCap = SIM.maxConnections;
    neuralStats.pulses = SIM.pulses;
    neuralStats.resW = gl.domElement.width;
    neuralStats.resH = gl.domElement.height;
    neuralStats.dpr = gl.getPixelRatio();

    // ── Per-frame inputs (theme colour resolved on the main thread) ──
    const { theme, redTeamTransitioning } = useAppStore.getState();
    const targetColor = themeColorHex(theme);
    tmpColor.set(targetColor);
    const p = pointerRef.current;

    const frame = source.update({
      dt: delta,
      px: p.x,
      py: p.y,
      pz: p.z,
      r: tmpColor.r,
      g: tmpColor.g,
      b: tmpColor.b,
      transitioning: redTeamTransitioning,
    });
    if (!frame) return;
    neuralStats.connections = frame.connCount;
    if (warmFrames.current < 3 && ++warmFrames.current === 3) {
      useAppStore.getState().setEngineReady(true);
    }

    // Same simulated frame as last refresh → the GPU already holds it.
    const fresh = frame.seq !== uploadedSeq.current;
    uploadedSeq.current = frame.seq;

    // ══ NODES ══
    if (fresh) {
      (nodePosAttr.array as Float32Array).set(frame.positions);
      (nodeOpacAttr.array as Float32Array).set(frame.opacities);
      (nodeSizeAttr.array as Float32Array).set(frame.sizes);
      nodePosAttr.needsUpdate = true;
      nodeOpacAttr.needsUpdate = true;
      nodeSizeAttr.needsUpdate = true;
    }

    nodeUniforms.uColor.value.setRGB(frame.colorR, frame.colorG, frame.colorB);
    const nodeMat = nodeMatRef.current;
    if (nodeMat) {
      nodeMat.blending = theme === 'light' ? THREE.NormalBlending : THREE.AdditiveBlending;
    }
    nodeUniforms.uBoost.value = theme === 'light' ? 0.35 : 1.0;
    nodeUniforms.uMinAlpha.value = 0.0;

    // ══ CONNECTIONS ══
    if (fresh) {
      const used = frame.connCount * 6; // active floats; the rest is stale/never drawn
      (connPosAttr.array as Float32Array).set(frame.connPositions.subarray(0, used));
      (connColAttr.array as Float32Array).set(frame.connColors.subarray(0, used));
      connPosAttr.clearUpdateRanges();
      connPosAttr.addUpdateRange(0, used);
      connPosAttr.needsUpdate = true;
      connColAttr.clearUpdateRanges();
      connColAttr.addUpdateRange(0, used);
      connColAttr.needsUpdate = true;
    }

    // Light mode: hide connections entirely — they compound into gray.
    connGeometry.setDrawRange(0, theme === 'light' ? 0 : frame.connCount * 2);
    const connMat = connMatRef.current;
    if (connMat) {
      connMat.blending = theme === 'light' ? THREE.NormalBlending : THREE.AdditiveBlending;
      connMat.opacity = theme === 'light' ? 0 : 0.7;
    }

    // ══ PULSES ══
    const mesh = pulseMeshRef.current;
    if (mesh) {
      if (fresh) {
        (mesh.instanceMatrix.array as Float32Array).set(frame.pulseMatrices);
        mesh.instanceMatrix.needsUpdate = true;
      }

      const cMul = theme === 'light' ? 0.08 : 2.0;
      const colorKey = `${(frame.colorR * 100) | 0},${(frame.colorG * 100) | 0},${(frame.colorB * 100) | 0},${theme}`;
      if (colorKey !== prevPulseColorKey.current) {
        prevPulseColorKey.current = colorKey;
        tmpColor.setRGB(frame.colorR * cMul, frame.colorG * cMul, frame.colorB * cMul);
        for (let i = 0; i < SIM.pulses; i++) mesh.setColorAt(i, tmpColor);
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      }
      pulseMat.blending = theme === 'light' ? THREE.NormalBlending : THREE.AdditiveBlending;
      pulseMat.opacity = theme === 'light' ? 0.03 : 1.0;
    }
  });

  return (
    <>
      {/* Desktop only — R3F hit plane + canvas events steal the mobile pan. */}
      {!IS_COARSE && (
        <mesh visible={false} position={[0, 0, 0]} onPointerMove={handlePointerMove}>
          <planeGeometry args={[100, 100]} />
          <meshBasicMaterial />
        </mesh>
      )}

      {useAppStore.getState().theme === 'light' && <DepthFog />}

      {/* Perspective grid (beneath neural mesh) — desktop only: on a
          phone it reads as haze while costing a full-screen fragment pass */}
      {SIM.grid && !new URLSearchParams(window.location.search).has('nowave') && (
        <AestheticWave pointerRef={pointerRef} />
      )}

      {/* Cursor-reactive glow — rides the pointer in world space */}
      <CursorGlow pointerRef={pointerRef} />

      {/* Neural network group with parallax */}
      <group ref={groupRef}>
        {ready && (
          <>
            <points geometry={nodeGeometry} frustumCulled={false}>
              <shaderMaterial
                ref={nodeMatRef}
                vertexShader={nodeVertexShader}
                fragmentShader={nodeFragmentShader}
                uniforms={nodeUniforms}
                transparent
                depthWrite={false}
                blending={THREE.AdditiveBlending}
              />
            </points>

            <lineSegments geometry={connGeometry} frustumCulled={false}>
              <lineBasicMaterial
                ref={connMatRef}
                vertexColors
                transparent
                opacity={0.7}
                blending={THREE.AdditiveBlending}
                depthWrite={false}
              />
            </lineSegments>

            <instancedMesh ref={pulseMeshRef} args={[pulseGeo, pulseMat, SIM.pulses]} frustumCulled={false} />
          </>
        )}
      </group>
    </>
  );
}

// ═══════════════════════════════════════════════════════════════════
//  EXPORT - Canvas with depth-aware camera settings
// ═══════════════════════════════════════════════════════════════════

export default function NeuralMeshGLInline() {
  const wrapperRef = useRef<HTMLDivElement>(null);

  const theme = useAppStore((s) => s.theme);

  // ── Scroll-synced fade ── shared with the WebGPU path: native scroll
  // timeline where available, the original JS curve everywhere else.
  useNeuralFade(wrapperRef, theme);

  const canvasVisible = useAppStore((s) => s.canvasVisible);
  const reducedMotion = useAppStore((s) => s.reducedMotion);

  // Adaptive render resolution: starts at native, PerformanceMonitor drops
  // it ONLY if the device can't hold its refresh rate, then recovers.
  const [dpr, setDpr] = useState(getInitialDpr);

  // Ghost mode: pure white canvas for light theme
  const canvasBg = theme === 'light' ? '#ffffff' : 'transparent';

  if (reducedMotion) return null;

  return (
    <div
      ref={wrapperRef}
      className="neural-canvas fixed inset-0 z-0 pointer-events-none"
      {...(supportsScrollTimeline ? { 'data-scroll-driven': '' } : null)}
    >
      <Canvas
        camera={{
          position: [0, 0, 10],
          fov: 55,
          near: 0.1,
          far: 50,
        }}
        dpr={dpr}
        flat
        performance={{ min: 0.5 }}
        gl={{
          antialias: false,
          alpha: true,
          powerPreference: 'high-performance',
          stencil: false,
          // Nothing in this scene writes depth: every layer is additive light
          // with depthWrite off. A full-screen depth attachment (≈33 MB at
          // 2× on a 4K panel) would only be cleared and tested every frame.
          depth: false,
        }}
        style={{ background: canvasBg, pointerEvents: IS_COARSE ? 'none' : 'auto', touchAction: 'pan-y' }}
        frameloop={canvasVisible ? 'always' : 'demand'}
      >
        {/* Self-tuning quality: keep FPS pinned to the display by trading
            render resolution, never by capping the framerate. */}
        <DprGovernor
          onDecline={() => setDpr((d) => Math.max(MIN_DPR, +(d - 0.5).toFixed(2)))}
          onIncline={() => setDpr((d) => Math.min(getInitialDpr(), +(d + 0.5).toFixed(2)))}
          flipflops={3}
          onFallback={() => setDpr(MIN_DPR)}
        />
        <NeuralMeshScene />
      </Canvas>
    </div>
  );
}
