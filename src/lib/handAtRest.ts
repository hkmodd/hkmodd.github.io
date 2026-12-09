/* ═══════════════════════════════════════════════════════════════════
   HAND AT REST — the gate for the commits staged under the lock.

   A section's first style + layout is 40–170 ms of main thread, and on the
   lock the main thread draws what follows the hand: the custom cursor, the
   plate's tilt, the drag. A press always defers the commit; a moving
   pointer defers it until it rests, for a bounded time — the sections left
   unstaged would otherwise all mount on the strike.
   ═══════════════════════════════════════════════════════════════════ */

const REST_MS = 300;
const PATIENCE_MS = 2500;

let lastMove = -Infinity;
if (typeof window !== 'undefined') {
  window.addEventListener('pointermove', (e) => (lastMove = e.timeStamp), { passive: true, capture: true });
}

/** Whether a commit now would land under the user's hand. `since`: when the
    commit first asked (performance.now()), which bounds the wait on motion. */
export function handBusy(since: number): boolean {
  if (document.querySelector('.lock__plate[data-holding]')) return true;
  const now = performance.now();
  return now - lastMove < REST_MS && now - since < PATIENCE_MS;
}
