import { useEffect, useRef } from 'react';
import { useAppStore } from '@/store/useAppStore';
import { createArmilla, type ArmillaMsg } from './armilla';

/**
 * ARMILLA host. The drawing lives in `armilla.ts`; this component only owns
 * the box, the observers and the pointer.
 *
 * Where the browser can transfer a canvas, every frame is drawn in a worker:
 * the plasma pixel loop, the paths and gradients no longer queue in front of
 * scroll, input and React on the main thread. Elsewhere — or if the worker
 * cannot start — the identical renderer runs here, as it always did.
 */

const CAN_TRANSFER =
  typeof window !== 'undefined' &&
  typeof Worker !== 'undefined' &&
  typeof OffscreenCanvas !== 'undefined' &&
  'transferControlToOffscreen' in HTMLCanvasElement.prototype;

type Sink = { post: (m: ArmillaMsg) => void; dispose: () => void };

/** The armilla drawn on this thread. */
function localSink(canvas: HTMLCanvasElement): Sink | null {
  const a = createArmilla(canvas);
  return a && { post: a.handle, dispose: a.dispose };
}

export default function DataCore() {
  const wrapRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useAppStore((s) => s.reducedMotion);
  const reducedData = useAppStore((s) => s.reducedData);

  useEffect(() => {
    if (reducedMotion || reducedData) return;
    const wrap = wrapRef.current;
    if (!wrap) return;

    // A canvas can hand its control to a worker exactly once, so each run of
    // this effect (StrictMode runs it twice) mounts a canvas of its own.
    const mountCanvas = () => {
      const c = document.createElement('canvas');
      c.className = 'data-core__canvas';
      wrap.insertBefore(c, wrap.firstChild);
      return c;
    };
    let canvas = mountCanvas();

    // Last value of every channel: replayed if the worker has to be replaced.
    const last = new Map<ArmillaMsg['type'], ArmillaMsg>();
    let sink: Sink | null = null;

    const fallBack = () => {
      sink?.dispose();
      const { width, height } = canvas.style;
      canvas.remove();
      canvas = mountCanvas();
      canvas.style.width = width;
      canvas.style.height = height;
      sink = localSink(canvas);
      if (sink) for (const m of last.values()) sink.post(m);
    };

    if (CAN_TRANSFER) {
      try {
        const off = canvas.transferControlToOffscreen();
        const worker = new Worker(new URL('./armilla.worker.ts', import.meta.url), { type: 'module' });
        worker.addEventListener('error', fallBack, { once: true });
        worker.postMessage({ type: 'init', canvas: off }, [off]);
        sink = { post: (m) => worker.postMessage(m), dispose: () => worker.terminate() };
      } catch {
        fallBack();
      }
    } else {
      sink = localSink(canvas);
    }
    if (!sink) return;

    const send = (m: ArmillaMsg) => {
      last.set(m.type, m);
      sink?.post(m);
    };

    let visible = false;
    const run = () => send({ type: 'run', on: visible && !document.hidden });

    send({ type: 'theme', theme: useAppStore.getState().theme });
    const unsubTheme = useAppStore.subscribe((s, prev) => {
      if (s.theme !== prev.theme) send({ type: 'theme', theme: s.theme });
    });

    const onEnter = () => send({ type: 'hover', on: true });
    const onLeave = () => send({ type: 'hover', on: false });
    const onMove = (e: PointerEvent) => {
      const r = wrap.getBoundingClientRect();
      send({
        type: 'ptr',
        x: ((e.clientX - r.left) / r.width) * 2 - 1,
        y: ((e.clientY - r.top) / r.height) * 2 - 1,
      });
    };

    // Box size read inside the ResizeObserver callback, where layout is
    // already clean; the frame itself never touches layout. No synchronous
    // resize on mount: it forced a layout of the freshly staged section.
    const resize = () => {
      const coarse = window.matchMedia('(pointer: coarse)').matches;
      const dpr = Math.min(window.devicePixelRatio || 1, coarse ? 1.35 : 1.75);
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      send({ type: 'resize', w, h, dpr, size: coarse ? 72 : 112 });
    };

    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    const io = new IntersectionObserver(
      ([e]) => {
        visible = e.isIntersecting;
        run();
      },
      { rootMargin: '120px' },
    );
    io.observe(wrap);
    document.addEventListener('visibilitychange', run);
    wrap.addEventListener('pointerenter', onEnter);
    wrap.addEventListener('pointerleave', onLeave);
    wrap.addEventListener('pointermove', onMove, { passive: true });

    return () => {
      ro.disconnect();
      io.disconnect();
      unsubTheme();
      document.removeEventListener('visibilitychange', run);
      wrap.removeEventListener('pointerenter', onEnter);
      wrap.removeEventListener('pointerleave', onLeave);
      wrap.removeEventListener('pointermove', onMove);
      sink?.dispose();
      sink = null;
      canvas.remove();
    };
  }, [reducedMotion, reducedData]);

  if (reducedMotion || reducedData) return null;

  return (
    <div ref={wrapRef} className="data-core" aria-hidden>
      <div className="data-core__caption">
        <span>ARMILLA</span>
        <span className="data-core__caption-rule" />
        <span>LATTICE 12</span>
      </div>
    </div>
  );
}
