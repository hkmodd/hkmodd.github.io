import { useEffect, useRef, useCallback } from 'react';
import { isGecko } from '@/lib/runtime';

/**
 * useSnapScroll — Desktop-only section-snapping via wheel/keyboard.
 *
 * Tracks current section index explicitly (no guessing from scroll position).
 * Scroll down → snap one section at a time.
 * Scroll up  → accelerated: rapid up-scrolls jump straight to top.
 * Home/End   → instant jump to first/last section.
 * Mobile/touch → no-op (native scroll preserved).
 */

const SNAP_SELECTOR = '[data-snap]';
const COOLDOWN_MS   = 480;    // minimum ms between snaps
const UP_COOLDOWN   = 300;    // shorter cooldown for scrolling up
const MIN_DELTA     = 25;     // ignore tiny trackpad noise
const RAPID_WINDOW  = 1200;   // ms window for detecting rapid scroll intent
const RAPID_COUNT   = 3;      // wheel-up ticks within window → jump to top
const EDGE_PX       = 72;     // leftover inside a tall section before we snap away
const PAGE_RATIO    = 0.86;   // intra-section page size, as a fraction of the viewport

export function useSnapScroll() {
  const currentIdx    = useRef(0);
  const snapLock      = useRef(false);
  const upTicks       = useRef<number[]>([]);   // timestamps of recent up-scrolls
  const cachedTargets = useRef<HTMLElement[]>([]);

  const getTargets = useCallback((): HTMLElement[] => {
    return Array.from(document.querySelectorAll<HTMLElement>(SNAP_SELECTOR));
  }, []);

  /* Document-space tops of every target, cached. syncIndex runs on every
     native scroll frame (trackpad, scrollbar drag); reading eight bounding
     rects there could force a synchronous layout per frame. A target's top
     only moves when some target's SIZE changes — one ResizeObserver over
     all of them (and the viewport) invalidates the cache. */
  const tops = useRef<number[] | null>(null);
  const ro = useRef<ResizeObserver | null>(null);

  const updateTargets = useCallback(() => {
    cachedTargets.current = getTargets();
    tops.current = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro.current ??= new ResizeObserver(() => { tops.current = null; });
      ro.current.disconnect();
      for (const el of cachedTargets.current) ro.current.observe(el);
    }
  }, [getTargets]);

  const getTops = useCallback((targets: HTMLElement[]): number[] => {
    if (!tops.current || tops.current.length !== targets.length) {
      const y = window.scrollY;
      tops.current = targets.map((el) => el.getBoundingClientRect().top + y);
    }
    return tops.current;
  }, []);

  /**
   * Which snap range contains the viewport probe — not "nearest top".
   * Tall sections (Operations, Certs) would otherwise lose the index
   * as soon as the next heading entered the upper third of the screen.
   */
  const syncIndex = useCallback((targets: HTMLElement[]) => {
    if (targets.length === 0) return;
    const t = getTops(targets);
    const probe = window.scrollY + window.innerHeight * 0.35;
    let best = 0;
    for (let i = 0; i < targets.length; i++) {
      const top = t[i];
      const next = i + 1 < targets.length ? t[i + 1] : Number.POSITIVE_INFINITY;
      if (probe >= top && probe < next) {
        currentIdx.current = i;
        return;
      }
      if (probe >= top) best = i;
    }
    currentIdx.current = best;
  }, [getTops]);

  /** Page inside a tall snap target instead of jumping to the next one. */
  const pageInside = useCallback((el: HTMLElement, direction: 1 | -1, cooldown: number): boolean => {
    const rect = el.getBoundingClientRect();
    if (direction === 1) {
      const leftover = rect.bottom - window.innerHeight;
      if (leftover <= EDGE_PX) return false;
      snapLock.current = true;
      window.scrollBy({
        top: Math.min(window.innerHeight * PAGE_RATIO, leftover),
        behavior: 'smooth',
      });
      setTimeout(() => { snapLock.current = false; }, cooldown);
      return true;
    }
    if (rect.top >= -EDGE_PX) return false;
    snapLock.current = true;
    window.scrollBy({
      top: -Math.min(window.innerHeight * PAGE_RATIO, -rect.top),
      behavior: 'smooth',
    });
    setTimeout(() => { snapLock.current = false; }, cooldown);
    return true;
  }, []);

  const snapTo = useCallback((targets: HTMLElement[], idx: number, cooldown = COOLDOWN_MS) => {
    const clamped = Math.max(0, Math.min(idx, targets.length - 1));
    if (clamped === currentIdx.current) return; // already there

    const el = targets[clamped];
    if (!el) return;

    currentIdx.current = clamped;
    snapLock.current = true;

    el.scrollIntoView({ behavior: 'smooth', block: 'start' });

    // Release lock after animation completes
    setTimeout(() => {
      snapLock.current = false;
    }, cooldown);
  }, []);

  useEffect(() => {
    // Native pan on touch. Native wheel on Gecko — preventDefault + 480ms
    // snap lock is why Firefox felt like the whole page was stuck.
    if (isGecko) return;
    if (matchMedia('(pointer: coarse)').matches) return;

    updateTargets();
    if (cachedTargets.current.length === 0) return;

    // Watch only until the post-lock section list is populated.
    // Observing document.body subtree forever re-walked the DOM on every
    // motion/class tick — after boot the snap set is stable.
    const observer = new MutationObserver(() => {
      updateTargets();
      if (cachedTargets.current.length >= 6) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    if (cachedTargets.current.length >= 6) observer.disconnect();

    // Initialize index from current scroll position
    syncIndex(cachedTargets.current);

    const handleWheel = (e: WheelEvent) => {
      // Let horizontal scrolls pass
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      // Ignore tiny trackpad noise
      if (Math.abs(e.deltaY) < MIN_DELTA) return;

      e.preventDefault();

      // Still locked from previous snap
      if (snapLock.current) return;

      const freshTargets = cachedTargets.current;
      if (freshTargets.length === 0) return;

      const direction = e.deltaY > 0 ? 1 : -1;

      if (direction === -1) {
        // ── SCROLLING UP: detect rapid intent ──
        const now = Date.now();
        upTicks.current.push(now);
        // Prune old ticks outside the window
        upTicks.current = upTicks.current.filter(t => now - t < RAPID_WINDOW);

        if (upTicks.current.length >= RAPID_COUNT) {
          // User is frantically scrolling up → jump straight to top
          upTicks.current = [];
          if (currentIdx.current > 0) {
            snapTo(freshTargets, 0, UP_COOLDOWN);
          }
          return;
        }

        const current = freshTargets[currentIdx.current];
        if (current && pageInside(current, -1, UP_COOLDOWN)) return;
        const nextIdx = currentIdx.current - 1;
        if (nextIdx < 0) return;
        snapTo(freshTargets, nextIdx, UP_COOLDOWN);
      } else {
        upTicks.current = [];
        const current = freshTargets[currentIdx.current];
        if (current && pageInside(current, 1, COOLDOWN_MS)) return;
        const nextIdx = currentIdx.current + 1;
        if (nextIdx >= freshTargets.length) return;
        snapTo(freshTargets, nextIdx);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't intercept typing
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      const freshTargets = cachedTargets.current;
      if (freshTargets.length === 0) return;

      // Home / End → jump to first / last section
      if (e.key === 'Home') {
        e.preventDefault();
        if (!snapLock.current) snapTo(freshTargets, 0, UP_COOLDOWN);
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        if (!snapLock.current) snapTo(freshTargets, freshTargets.length - 1);
        return;
      }

      let direction = 0;
      if (e.key === 'PageDown' || e.key === 'ArrowDown') direction = 1;
      if (e.key === 'PageUp' || e.key === 'ArrowUp') direction = -1;
      if (direction === 0) return;

      e.preventDefault();

      if (snapLock.current) return;

      const cd = direction === -1 ? UP_COOLDOWN : COOLDOWN_MS;
      const current = freshTargets[currentIdx.current];
      if (current && pageInside(current, direction as 1 | -1, cd)) return;

      const nextIdx = currentIdx.current + direction;
      if (nextIdx < 0 || nextIdx >= freshTargets.length) return;
      snapTo(freshTargets, nextIdx, cd);
    };

    // Passive resync: when user scrolls normally (trackpad deltas under
    // MIN_DELTA, scrollbar drag), update the index after the snap lock
    // expires. Right here, not in a rAF: `scroll` already fires once per
    // frame, in the scroll steps, while layout is still clean. The old rAF
    // hop read scrollY after the scroll-driven timelines had dirtied style,
    // forcing a synchronous style + layout on every trackpad frame. The tops
    // are cached, so this is two property reads and a loop over eight numbers.
    const handleScroll = () => {
      if (!snapLock.current) syncIndex(cachedTargets.current);
    };

    // Viewport height feeds the hero spacer (100vh) and so every top below.
    const invalidate = () => { tops.current = null; };

    window.addEventListener('wheel', handleWheel, { passive: false });
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', invalidate, { passive: true });

    return () => {
      window.removeEventListener('wheel', handleWheel);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', invalidate);
      observer.disconnect();
      ro.current?.disconnect();
    };
  }, [getTargets, syncIndex, snapTo, pageInside]);
}
