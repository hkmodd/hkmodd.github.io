import { useEffect, useRef } from 'react';
import { haptic } from '@/lib/haptic';

/**
 * Creates a "mechanical wheel" feeling on mobile devices.
 * Accumulates scroll delta and triggers a micro-vibration every X pixels.
 */
export function useMobileHapticScroll() {
  const accumulatedDelta = useRef(0);
  const lastScrollY = useRef(0);

  useEffect(() => {
    // Only run on mobile touch devices
    const isTouchPrimary = matchMedia('(pointer: coarse)').matches;
    // Vibration API check
    if (!isTouchPrimary || typeof navigator === 'undefined' || !('vibrate' in navigator)) return;

    // Threshold in pixels before a "click" is felt. 
    // 60px feels like a standard mechanical mouse wheel notch.
    const NOTCH_THRESHOLD = 60; 

    // `scroll` is already dispatched once per frame, in the frame's scroll
    // steps — before animations are serviced. Reading scrollY there finds
    // layout clean. The old rAF hop read it AFTER the scroll-driven timelines
    // had dirtied style, so every scroll frame paid a forced synchronous
    // style + layout (measured: 259 ms of main thread per page pass on a 4×
    // throttled phone). Same cadence, same deltas, no forced layout.
    lastScrollY.current = window.scrollY;
    const handleScroll = () => {
      const currentY = window.scrollY;
      accumulatedDelta.current += Math.abs(currentY - lastScrollY.current);
      lastScrollY.current = currentY;

      if (accumulatedDelta.current >= NOTCH_THRESHOLD) {
        // Trigger a very light micro-vibration
        haptic('light');
        // Keep the remainder for perfect precision
        accumulatedDelta.current = accumulatedDelta.current % NOTCH_THRESHOLD;
      }
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);
}
