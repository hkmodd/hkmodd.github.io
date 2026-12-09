/* ═══════════════════════════════════════════════════════════════════
   GPU DEVICE — requested the moment the neural GPU worker starts.

   Bringing WebGPU up costs the GPU process's main thread in one piece: a
   new client's adapter (~90–110 ms) and its device (~45–90 ms), during
   which no compositor frame is drawn — every animation on the page holds.
   Asked for at renderer init, those holds landed on the lock screen
   (twice: the probe worker was a second client). Here the worker is
   spawned from the entry chunk, asks before three has even evaluated, and
   doubles as the probe: one client, brought up before the lock animates.

   The descriptor is three's own (WebGPUBackend.init) so the renderer that
   receives the device is the renderer it would have built itself.
   ═══════════════════════════════════════════════════════════════════ */

import { GPUFeatureName } from 'three/src/renderers/webgpu/utils/WebGPUConstants.js';

type GPUish = {
  requestAdapter(o?: object): Promise<{
    features: { has(n: string): boolean };
    requestDevice(d: object): Promise<unknown>;
  } | null>;
};

const gpu = (self.navigator as { gpu?: GPUish }).gpu;
// Firefox renders this worker through three's WebGL2 backend (forceWebGL).
const gecko = /Gecko\/|Firefox\//.test(self.navigator.userAgent);

/** The device three would request, or null where WebGPU cannot come up. */
export const devicePromise: Promise<unknown | null> =
  gpu && !gecko
    ? gpu
        .requestAdapter({ powerPreference: 'high-performance', featureLevel: 'compatibility', xrCompatible: false })
        .then((adapter) =>
          adapter
            ? adapter.requestDevice({
                requiredFeatures: Object.values(GPUFeatureName).filter((n) => adapter.features.has(n)),
                requiredLimits: {},
              })
            : null,
        )
        .catch(() => null)
    : Promise.resolve(null);

// The probe answer for the page; neuralHost ignores it.
devicePromise.then((d) => self.postMessage({ type: 'gpu', ok: !!d }));
