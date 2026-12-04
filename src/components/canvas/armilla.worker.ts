/* The armilla's frame loop, off the main thread. The page transfers its
   canvas once (`init`), then only forwards state: size, hover, pointer,
   theme, and whether the instrument is on screen. */
import { createArmilla, type ArmillaMsg } from './armilla';

let armilla: ReturnType<typeof createArmilla> = null;

self.onmessage = (e: MessageEvent<ArmillaMsg | { type: 'init'; canvas: OffscreenCanvas }>) => {
  const m = e.data;
  if (m.type === 'init') {
    armilla = createArmilla(m.canvas);
    return;
  }
  armilla?.handle(m);
};
