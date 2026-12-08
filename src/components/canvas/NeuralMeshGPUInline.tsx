import { useMemo, useRef, useCallback, useState } from 'react';
import * as THREE from 'three/webgpu';
import { Canvas, useFrame, extend } from '@react-three/fiber';
import DprGovernor from '@/components/canvas/DprGovernor';
import { useAppStore } from '@/store/useAppStore';
import { getSimQuality, getInitialDpr, MIN_DPR } from '@/lib/quality';
import { neuralStats } from '@/lib/neuralStats';
import { supportsScrollTimeline } from '@/lib/runtime';
import { useNeuralFade } from '@/hooks/useNeuralFade';
import { createEngine, createGridMaterial, stepEngine, themeHex } from './neuralGPUEngine';

/* ═══════════════════════════════════════════════════════════════════
   NEURAL MESH GPU — main-thread path (R3F).

   The fallback of NeuralMeshGPU: used only where the scene cannot be
   rendered from a worker (no OffscreenCanvas, no WebGPU or rAF inside
   workers, or a worker failure). Same engine, same per-frame step.
   ═══════════════════════════════════════════════════════════════════ */

extend(THREE as unknown as Parameters<typeof extend>[0]);

// Device-tier simulation size, chosen once at load.
const SIM = getSimQuality();
const tmpColor = new THREE.Color();
const IS_COARSE =
  typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

/* ═══════════════════════════════════════════════════════════════════
   SCENE
   ═══════════════════════════════════════════════════════════════════ */

function DepthFog() {
  const matRef = useRef<THREE.MeshBasicMaterial>(null!);
  useFrame(() => {
    const theme = useAppStore.getState().theme;
    if (matRef.current) {
      matRef.current.color.set(theme === 'light' ? '#ffffff' : '#000000');
      matRef.current.opacity = theme === 'light' ? 1.0 : 0.0;
    }
  });
  return (
    <mesh position={[0, 0, -10]}>
      <planeGeometry args={[80, 80]} />
      <meshBasicMaterial ref={matRef} transparent opacity={0.6} color="#000000" depthWrite={false} />
    </mesh>
  );
}

function CursorGlow({ pointerRef }: { pointerRef: React.MutableRefObject<THREE.Vector3> }) {
  const groupRef = useRef<THREE.Group>(null!);
  const coreMatRef = useRef<THREE.MeshBasicMaterial>(null!);
  const haloMatRef = useRef<THREE.MeshBasicMaterial>(null!);

  useFrame(({ clock }) => {
    const g = groupRef.current;
    if (!g) return;
    const p = pointerRef.current;
    const active = p.x < 100;
    g.visible = active;
    if (!active) return;
    g.position.copy(p);

    const theme = useAppStore.getState().theme;
    tmpColor.set(themeHex(theme));
    if (coreMatRef.current) coreMatRef.current.color.copy(tmpColor);
    if (haloMatRef.current) haloMatRef.current.color.copy(tmpColor);
    g.scale.setScalar(1 + Math.sin(clock.getElapsedTime() * 4) * 0.12);
    const dim = theme === 'light' ? 0.25 : 1;
    if (coreMatRef.current) coreMatRef.current.opacity = 0.9 * dim;
    if (haloMatRef.current) haloMatRef.current.opacity = 0.12 * dim;
  });

  return (
    <group ref={groupRef} visible={false}>
      <mesh>
        <sphereGeometry args={[0.16, 12, 12]} />
        <meshBasicMaterial ref={coreMatRef} transparent opacity={0.9} blending={THREE.AdditiveBlending} depthWrite={false} toneMapped={false} />
      </mesh>
      <mesh>
        <sphereGeometry args={[0.5, 12, 12]} />
        <meshBasicMaterial ref={haloMatRef} transparent opacity={0.12} blending={THREE.AdditiveBlending} depthWrite={false} toneMapped={false} />
      </mesh>
    </group>
  );
}

function NeuralMeshGPUScene() {
  const pointerRef = useRef(new THREE.Vector3(999, 999, 0));
  const groupRef = useRef<THREE.Group>(null!);

  // useFrame runs in rAF, outside React's error boundaries. Capture any
  // runtime failure of the compute path and re-throw it during render so
  // the selector's GPUBoundary can demote to the WebGL path.
  const [frameError, setFrameError] = useState<Error | null>(null);
  if (frameError) throw frameError;

  // Boot-screen handshake: after a few real simulated+rendered frames the
  // WGSL pipelines are compiled and the first-use hitches are behind us.
  const warmFrames = useRef(0);

  const engine = useMemo(() => createEngine(SIM), []);
  const grid = useMemo(createGridMaterial, []);

  // Sprite object with instance count (three's instanced-sprites path)
  const nodeSprite = useMemo(() => {
    const s = new THREE.Sprite(engine.materials.nodeMat);
    s.count = SIM.nodes;
    s.frustumCulled = false;
    return s;
  }, [engine]);

  const connGeometry = useMemo(() => {
    // Dummy positions — the material's positionNode sources the real
    // endpoints from the compute storage buffers via vertexIndex.
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(engine.connCount * 2 * 3), 3));
    return g;
  }, []);

  const pulseGeo = useMemo(() => new THREE.SphereGeometry(0.04, 3, 3), []);


  const handlePointerMove = useCallback(
    (e: THREE.Event & { point: THREE.Vector3 }) => {
      pointerRef.current.copy(e.point);
    },
    []
  );

  useFrame(({ clock, gl }, delta) => {
    if (!useAppStore.getState().canvasVisible) return;
    const group = groupRef.current;
    if (!group) return;

    const t = clock.getElapsedTime();
    group.rotation.y = t * 0.015;
    group.rotation.x = Math.sin(t * 0.04) * 0.04;

    const { theme, redTeamTransitioning } = useAppStore.getState();
    const dom = (gl as unknown as { domElement?: HTMLCanvasElement }).domElement;
    const bufH = dom?.height ?? 720;

    // ── Telemetry (plain assignments — read by the HUD at its own pace) ──
    neuralStats.nodes = SIM.nodes;
    neuralStats.pulses = SIM.pulses;
    neuralStats.connections = -1; // GPU-resident: the CPU never sees the count
    neuralStats.connCap = engine.connCount;
    neuralStats.resW = dom?.width ?? 0;
    neuralStats.resH = bufH;
    neuralStats.dpr = (gl as unknown as { getPixelRatio?: () => number }).getPixelRatio?.() ?? 1;

    // ── Uniforms + dispatch of the simulation on the GPU ──
    const renderer = gl as unknown as {
      compute?: (n: unknown) => void;
      computeAsync?: (n: unknown) => Promise<void>;
    };
    try {
      const compute = (renderer.compute ?? renderer.computeAsync)!.bind(renderer);
      stepEngine({ compute }, engine, grid, {
        t,
        delta,
        pointer: pointerRef.current,
        theme,
        transitioning: redTeamTransitioning,
        bufH,
      });
      if (warmFrames.current < 3 && ++warmFrames.current === 3) {
        useAppStore.getState().setEngineReady(true);
      }
    } catch (err) {
      setFrameError(err instanceof Error ? err : new Error(String(err)));
    }
  });

  return (
    <>
      {!IS_COARSE && (
        <mesh visible={false} position={[0, 0, 0]} onPointerMove={handlePointerMove}>
          <planeGeometry args={[100, 100]} />
          <meshBasicMaterial />
        </mesh>
      )}

      {useAppStore.getState().theme === 'light' && <DepthFog />}

      {SIM.grid && (
        <mesh rotation={[-1.02, 0.22, 0]} position={[1.1, -3.4, 2.5]} material={grid.mat}>
          <planeGeometry args={[30, 11, SIM.waveSegX, SIM.waveSegY]} />
        </mesh>
      )}

      <CursorGlow pointerRef={pointerRef} />

      <group ref={groupRef}>
        <primitive object={nodeSprite} />
        <lineSegments geometry={connGeometry} material={engine.materials.connMat} frustumCulled={false} />
        <instancedMesh args={[pulseGeo, engine.materials.pulseMat, SIM.pulses]} frustumCulled={false} />
      </group>
    </>
  );
}

/* ═══════════════════════════════════════════════════════════════════
   EXPORT — Canvas wrapper (scroll fade / dpr / theme, same as GL path)
   ═══════════════════════════════════════════════════════════════════ */

export default function NeuralMeshGPUInline() {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const theme = useAppStore((s) => s.theme);

  // ── Scroll-synced fade ── see useNeuralFade; identical to the GL path.
  useNeuralFade(wrapperRef, theme);

  const canvasVisible = useAppStore((s) => s.canvasVisible);
  const reducedMotion = useAppStore((s) => s.reducedMotion);
  const [dpr, setDpr] = useState(getInitialDpr);
  const canvasBg = theme === 'light' ? '#ffffff' : 'transparent';

  if (reducedMotion) return null;

  return (
    <div
      ref={wrapperRef}
      className="neural-canvas fixed inset-0 z-0 pointer-events-none"
      {...(supportsScrollTimeline ? { 'data-scroll-driven': '' } : null)}
    >
      <Canvas
        camera={{ position: [0, 0, 10], fov: 55, near: 0.1, far: 50 }}
        dpr={dpr}
        flat
        performance={{ min: 0.5 }}
        gl={async (glProps) => {
          const renderer = new THREE.WebGPURenderer({
            ...(glProps as ConstructorParameters<typeof THREE.WebGPURenderer>[0]),
            antialias: false,
            alpha: true,
            // Every material here is additive with depthWrite off: no depth
            // attachment to clear, store and test every frame.
            depth: false,
            powerPreference: 'high-performance',
            forceWebGL:
              typeof navigator !== 'undefined' &&
              (!('gpu' in navigator) || /Gecko\/|Firefox\//.test(navigator.userAgent)),
          });
          await renderer.init();
          const backend = (renderer as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend;
          neuralStats.backend = backend?.isWebGPUBackend ? 'webgpu' : 'webgpu:webgl2-fallback';
          if (import.meta.env.DEV) {
            console.log(
              `%c⚡ Neural source ready [backend: ${neuralStats.backend}]`,
              'color: #00d4ff; font-weight: bold',
            );
          }
          return renderer;
        }}
        style={{ background: canvasBg, pointerEvents: IS_COARSE ? 'none' : 'auto', touchAction: 'pan-y' }}
        frameloop={canvasVisible ? 'always' : 'demand'}
        onCreated={({ gl: renderer, scene, camera }) => {
          // Warm every render pipeline while the boot screen still covers
          // the canvas — first-use WGSL compilation must not hit the user.
          (renderer as unknown as { compileAsync?: (s: unknown, c: unknown) => Promise<unknown> })
            .compileAsync?.(scene, camera)
            ?.catch(() => {});
        }}
      >
        <DprGovernor
          onDecline={() => setDpr((d) => Math.max(MIN_DPR, +(d - 0.5).toFixed(2)))}
          onIncline={() => setDpr((d) => Math.min(getInitialDpr(), +(d + 0.5).toFixed(2)))}
          flipflops={3}
          onFallback={() => setDpr(MIN_DPR)}
        />
        <NeuralMeshGPUScene />
      </Canvas>
    </div>
  );
}
