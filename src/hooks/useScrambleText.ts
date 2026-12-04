import { useEffect, type RefObject } from 'react';
import { useAppStore } from '@/store/useAppStore';
import { playTypeTick } from '@/lib/audio';

const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()_+-=[]{}|;:<>?';

/**
 * "Scramble text" decryption effect - characters cycle through random glyphs
 * before settling on the final string.
 *
 * Writes straight into the element's text node. Each glyph step used to be a
 * React state update — a render and commit of the title every 30 ms while it
 * scrolled into view. The text is the only thing that changes, so it is the
 * only thing touched: same glyphs, same cadence, same tick, zero commits.
 *
 * The element must render `target` as its only child. React keeps owning that
 * text node (its nodeValue is what is written here), so a later change of
 * `target` from React lands on the same node.
 */
export function useScrambleText(
  ref: RefObject<HTMLElement | null>,
  target: string,
  options?: {
    /** Trigger scramble when this changes */
    trigger?: unknown;
    /** Duration per character in ms (default: 40) */
    speed?: number;
    /** Delay before starting (ms) */
    delay?: number;
    /** Whether the effect should run (default: true) */
    enabled?: boolean;
  }
) {
  const { speed = 40, delay = 0, enabled = true, trigger } = options ?? {};
  const reducedMotion = useAppStore((s) => s.reducedMotion);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const write = (s: string) => {
      const node = el.firstChild;
      if (node && node.nodeType === Node.TEXT_NODE && !node.nextSibling) {
        if (node.nodeValue !== s) node.nodeValue = s;
      } else if (el.textContent !== s) {
        el.textContent = s;
      }
    };

    if (!enabled || reducedMotion) {
      write(target);
      return;
    }

    let cancelled = false;
    let resolved = 0;
    let tick = 0;

    const timeout = window.setTimeout(() => {
      const run = () => {
        if (cancelled) return;
        if (resolved >= target.length) {
          write(target);
          return;
        }

        let next = '';
        for (let i = 0; i < target.length; i++) {
          const char = target[i];
          next += i < resolved || char === ' ' ? char : CHARS[Math.floor(Math.random() * CHARS.length)];
        }

        write(next);
        playTypeTick();
        resolved++;
        tick = window.setTimeout(run, speed);
      };

      run();
    }, delay);

    return () => {
      cancelled = true;
      clearTimeout(timeout);
      clearTimeout(tick);
    };
  }, [ref, target, speed, delay, enabled, trigger, reducedMotion]);
}
