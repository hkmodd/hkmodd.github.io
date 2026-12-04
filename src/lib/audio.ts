import { useAppStore } from '@/store/useAppStore';

/**
 * One bus. One voice at a time per family.
 * Hover used to fire 2–4 times: CyberCursor mouseover + card mouseenter
 * + mouseout-on-child resetting the hover flag. That is gone.
 */

let audioCtx: AudioContext | null = null;
let master: GainNode | null = null;
let busBound = false;

const HOVER_GAP_MS = 70;
const TYPE_GAP_MS = 36;

let lastHoverAt = 0;
let lastTypeAt = 0;

const INTERACTIVE =
  'a, button, [role="button"], [data-sfx], .holo-card, .dossier-card, .arsenal-card, .btn-cyber, .mag-btn, .cert-tile, .cert-diploma__frame, .chip-3d';

/* White noise, generated once. Every burst used to allocate and fill a fresh
   AudioBuffer with Math.random on the main thread — at scramble speed that is
   a buffer per character. Now each burst plays a slice of this one at a
   random offset: statistically the same white noise, zero allocation. */
const NOISE_SECONDS = 1;
let noise: AudioBuffer | null = null;

function initAudio(): AudioContext | null {
  if (audioCtx) return audioCtx;
  // Before the first gesture the browser keeps any context suspended: nothing
  // would be heard, and constructing one costs a long task on the main thread.
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return null;
  try {
    audioCtx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    master = audioCtx.createGain();
    master.gain.value = 0.85;
    master.connect(audioCtx.destination);
    const frames = Math.floor(audioCtx.sampleRate * NOISE_SECONDS);
    noise = audioCtx.createBuffer(1, frames, audioCtx.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < frames; i++) data[i] = Math.random() * 2 - 1;
  } catch {
    return null;
  }
  return audioCtx;
}

/* ── Warm-up ──────────────────────────────────────────────────────────
   Constructing the context is a long main-thread task (measured 56 ms on a
   desktop, more on a phone). Left lazy, it landed on whatever first asked
   for a sound — typically a scrambled title entering view mid-scroll, so the
   hitch hit the scroll. Once the page has user activation the context is
   built in idle time instead; the first sound finds it ready. Nothing is
   played, nothing changes audibly. */
let warmQueued = false;

function warmAudio() {
  if (audioCtx || warmQueued) return;
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return;
  warmQueued = true;
  const run = () => {
    warmQueued = false;
    // Read here, never synchronously: this module and the store import each
    // other, and bindUiBus() runs while the store module is still evaluating.
    if (muted()) return;
    const ctx = initAudio();
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1500 });
  else setTimeout(run, 200);
}

function dest(): AudioNode | null {
  const ctx = initAudio();
  return ctx && master ? master : null;
}

function muted(): boolean {
  const { reducedMotion, reducedData } = useAppStore.getState();
  return reducedMotion || reducedData;
}

function envelope(gain: GainNode, t: number, peak: number, attack: number, hold: number, release: number) {
  gain.gain.cancelScheduledValues(t);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), t + attack);
  gain.gain.setValueAtTime(peak, t + attack + hold);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + attack + hold + release);
}

function tone(
  freq: number,
  type: OscillatorType,
  peak: number,
  attack: number,
  hold: number,
  release: number,
  opts?: { start?: number; slideTo?: number; filter?: number },
) {
  const ctx = initAudio();
  const out = dest();
  if (!ctx || !out) return;
  const t = opts?.start ?? ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (opts?.slideTo) osc.frequency.exponentialRampToValueAtTime(opts.slideTo, t + attack + hold + release);

  let node: AudioNode = osc;
  if (opts?.filter) {
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(opts.filter, t);
    osc.connect(lp);
    node = lp;
  }

  node.connect(gain);
  gain.connect(out);
  envelope(gain, t, peak, attack, hold, release);
  osc.start(t);
  osc.stop(t + attack + hold + release + 0.02);
}

function noiseBurst(peak: number, dur: number, hp: number) {
  const ctx = initAudio();
  const out = dest();
  if (!ctx || !out) return;
  if (!noise) return;
  const t = ctx.currentTime;
  const src = ctx.createBufferSource();
  src.buffer = noise;
  const filter = ctx.createBiquadFilter();
  filter.type = 'highpass';
  filter.frequency.value = hp;
  const gain = ctx.createGain();
  src.connect(filter);
  filter.connect(gain);
  gain.connect(out);
  envelope(gain, t, peak, 0.002, 0.004, dur);
  // The old per-burst buffer lasted exactly `dur`: the source fell silent at
  // t + dur. `start(when, offset, duration)` keeps that same length.
  src.start(t, Math.random() * (NOISE_SECONDS - dur), dur);
  src.stop(t + dur + 0.02);
}

const ACTIVATION_EVENTS = ['pointerdown', 'keydown', 'touchend'] as const;

/* WebKit (Safari, every iOS browser) starts a context built outside a gesture
   handler suspended, sticky activation or not: there it is still built inside
   the first gesture, exactly as before. Chromium and Gecko only ask for sticky
   activation, so the idle build is heard the same. */
const STRICT_AUTOPLAY = typeof window !== 'undefined' && 'GestureEvent' in window;

/** Any activating gesture: build the context (in idle where allowed), or resume it. */
const unlockAudio = () => {
  if (!audioCtx) {
    if (!STRICT_AUTOPLAY) {
      warmAudio();
      return;
    }
    if (!initAudio()) return;
  }
  if (!audioCtx) return;
  if (audioCtx.state === 'suspended') {
    // Inside the gesture: the one place every engine allows a resume.
    audioCtx.resume().catch(() => {});
    return;
  }
  for (const type of ACTIVATION_EVENTS) document.removeEventListener(type, unlockAudio, true);
};

function interactiveRoot(el: EventTarget | null): HTMLElement | null {
  if (!(el instanceof Element)) return null;
  return el.closest(INTERACTIVE);
}

/** Entering an interactive from outside that same root — never from a child. */
function bindUiBus() {
  if (busBound || typeof document === 'undefined') return;
  busBound = true;

  for (const type of ACTIVATION_EVENTS) {
    document.addEventListener(type, unlockAudio, { capture: true, passive: true });
  }
  // Activation can predate this module (a gesture during load).
  warmAudio();

  document.addEventListener(
    'pointerover',
    (e) => {
      const next = interactiveRoot(e.target);
      if (!next) return;
      const prev = interactiveRoot(e.relatedTarget);
      if (prev === next) return;
      sfx.hover();
    },
    { passive: true },
  );

  document.addEventListener(
    'pointerdown',
    (e) => {
      if (e.button !== 0) return;
      if (!interactiveRoot(e.target)) return;
      sfx.confirm();
    },
    { passive: true },
  );
}

export const sfx = {
  hover() {
    if (muted()) return;
    const t = performance.now();
    if (t - lastHoverAt < HOVER_GAP_MS) return;
    lastHoverAt = t;
    // PS2 XMB highlight: dry click + a short rising triangle.
    noiseBurst(0.028, 0.012, 1800);
    tone(880, 'triangle', 0.045, 0.004, 0.012, 0.055, { slideTo: 1320, filter: 3200 });
  },

  confirm() {
    if (muted()) return;
    const ctx = initAudio();
    if (!ctx) return;
    const t = ctx.currentTime;
    // Two-note select, same family as the hover, just fuller.
    noiseBurst(0.02, 0.01, 1200);
    tone(392, 'triangle', 0.055, 0.006, 0.03, 0.08, { start: t, filter: 2400 });
    tone(523.25, 'triangle', 0.05, 0.006, 0.04, 0.1, { start: t + 0.045, filter: 2800 });
  },

  open() {
    if (muted()) return;
    const ctx = initAudio();
    if (!ctx) return;
    const t = ctx.currentTime;
    tone(220, 'triangle', 0.04, 0.01, 0.04, 0.14, { start: t, slideTo: 440, filter: 2000 });
    tone(330, 'sine', 0.03, 0.02, 0.05, 0.16, { start: t + 0.04, filter: 1800 });
  },

  close() {
    if (muted()) return;
    const ctx = initAudio();
    if (!ctx) return;
    tone(520, 'triangle', 0.035, 0.006, 0.02, 0.1, { slideTo: 196, filter: 1600 });
  },

  type() {
    if (muted()) return;
    const t = performance.now();
    if (t - lastTypeAt < TYPE_GAP_MS) return;
    lastTypeAt = t;
    noiseBurst(0.012, 0.008, 2400);
  },

  boot() {
    if (muted()) return;
    const ctx = initAudio();
    if (!ctx) return;
    const t = ctx.currentTime;
    [196, 247, 330, 392].forEach((freq, i) => {
      tone(freq, 'triangle', 0.035, 0.02, 0.06, 0.22, {
        start: t + i * 0.11,
        filter: 1800,
      });
    });
  },

  glitch() {
    if (muted()) return;
    const ctx = initAudio();
    const out = dest();
    if (!ctx || !out) return;
    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const x = (i / 128) - 1;
      curve[i] = Math.tanh(x * 6);
    }
    shaper.curve = curve;
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(140, t);
    osc.frequency.exponentialRampToValueAtTime(28, t + 0.42);
    osc.connect(shaper);
    shaper.connect(gain);
    gain.connect(out);
    envelope(gain, t, 0.07, 0.008, 0.08, 0.34);
    osc.start(t);
    osc.stop(t + 0.45);
  },
};

export const playHoverTick = () => sfx.hover();
export const playTypeTick = () => sfx.type();
export const playBootSequence = () => sfx.boot();
export const playGlitchDistortion = () => sfx.glitch();

if (typeof document !== 'undefined') bindUiBus();
