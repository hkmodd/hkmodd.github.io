// Worker path vs forced main-thread fallback, for both neural backends:
// backend label, pointer glow, console cleanliness. Screenshots to tmp/.
//   node scripts/verify-offload.mjs [origin]
import { chromium } from 'playwright';

const chrome =
  process.env.CHROME
  ?? 'C:/Users/sebas/AppData/Local/ms-playwright/chromium-1228/chrome-win64/chrome.exe';
const origin = process.argv[2] ?? 'http://localhost:4173';
const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=d3d11', '--enable-unsafe-webgpu'],
});

let failed = false;
for (const engine of ['gpu', 'gl']) {
  for (const mode of ['worker', 'inline']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const logs = [];
    page.on('pageerror', (e) => logs.push(`pageerror: ${e.message}`));
    page.on('worker', (w) => w.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') logs.push(`worker ${m.type()}: ${m.text()}`);
    }));
    page.on('console', (m) => {
      if (m.type() === 'error' || m.type() === 'warning') logs.push(`${m.type()}: ${m.text()}`);
    });
    await page.addInitScript((m) => {
      try { localStorage.setItem('hkmodd-theme', 'default'); } catch {}
      if (m === 'inline') delete HTMLCanvasElement.prototype.transferControlToOffscreen;
    }, mode);
    await page.goto(`${origin}/?shot=1&neural=${engine}`, { waitUntil: 'load' });
    await page.waitForTimeout(4000);
    await page.mouse.move(1150, 250);
    await page.mouse.move(1160, 260, { steps: 5 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `tmp/offload-${engine}-${mode}.png` });
    await page.keyboard.press('Backquote');
    await page.waitForTimeout(600);
    const hud = await page.evaluate(() => {
      const t = document.body.innerText;
      return {
        backend: t.match(/(webgpu[\w:-]*|wasm-[\w:-]+)/i)?.[0] ?? 'n/a',
        links: t.match(/LINKS\s+([^\n]+)/)?.[1]?.trim() ?? 'n/a',
      };
    });
    const bad = logs.filter((l) => !/DevTools|favicon|THREE\.Clock|powerPreference/i.test(l));
    if (bad.length) failed = true;
    console.log(JSON.stringify({ engine, mode, ...hud, logs: bad }));
    await page.close();
  }
}
await browser.close();
process.exit(failed ? 1 : 0);
