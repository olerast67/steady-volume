// Tabs open before an install or update work without a reload (Chromium).
// node test/e2e-inject.mjs [msedge|chrome]   (run `npm run lint` and `node test/make-movie.mjs` first)
// The extension is loaded into a running browser through CDP, the way a store install arrives,
// while the test page already plays. Then the extension reloads itself, as an update does.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const ext = join(root, 'build', 'chromium');
const PORT = 8767;
const channel = process.argv[2] || 'msedge';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, info = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${info}`); };

const server = spawn(process.execPath, [join(root, 'test/serve.mjs'), String(PORT)], { stdio: 'ignore' });
const profile = mkdtempSync(join(tmpdir(), 'sv-inject-'));
await sleep(500);

const context = await chromium.launchPersistentContext(profile, {
  channel, headless: false,
  ignoreDefaultArgs: ['--disable-extensions'],
  args: ['--enable-unsafe-extension-debugging', `--remote-debugging-port=${PORT + 1}`, '--mute-audio'],
});
// Extensions.loadUnpacked lives on the browser target, which a persistent context doesn't expose.
const cdpBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT + 1}`);

try {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  let world = null; // the newest isolated world of the extension in the top frame
  cdp.on('Runtime.executionContextCreated', ({ context: c }) => {
    if (c.auxData?.type === 'isolated' && c.auxData.isDefault === false && /Steady|Ровный/.test(c.name)) world = c.id;
  });
  await cdp.send('Runtime.enable');
  const inExt = async (expr) => {
    if (!world) throw new Error('content script world not found');
    const r = await cdp.send('Runtime.evaluate', { expression: expr, contextId: world, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };

  await page.goto(`http://127.0.0.1:${PORT}/test/player.html`);
  await page.mouse.click(5, 5);
  await page.evaluate(() => document.getElementById('same').play());
  await sleep(500);
  check('no extension yet', world === null);

  // Install: the page is already playing when the extension arrives.
  const browserCdp = await cdpBrowser.newBrowserCDPSession();
  const { id } = await browserCdp.send('Extensions.loadUnpacked', { path: ext });
  await sleep(5000);
  let s = await inExt('__steadyVolumeStatus()');
  check('injected into the open tab after install', s?.active === 1 && s?.playing === 1, JSON.stringify(s));
  check('its sound is processed', s?.loudness > -50 && s?.gainDb > 3, `loudness=${s?.loudness?.toFixed(1)} gainDb=${s?.gainDb?.toFixed(1)}`);

  // The page sees the copies' events. Without a handover nothing about settings reaches it.
  await page.evaluate(() => {
    window.seen = [];
    document.addEventListener('steady-volume-1:settings', (e) => window.seen.push(String(e.detail)));
  });
  const sw0 = context.serviceWorkers().find((w) => w.url().includes(id)) ?? await context.waitForEvent('serviceworker');
  await sw0.evaluate(() => chrome.storage.sync.set({ volume: 110 }));
  await sleep(500);
  check('no settings events without an old copy', (await page.evaluate(() => window.seen.length)) === 0);

  // Update: the extension reloads, the old copy loses its connection and hands the audio graph over.
  const firstWorld = world;
  const sw = context.serviceWorkers().find((w) => w.url().includes(id)) ?? await context.waitForEvent('serviceworker');
  await sw.evaluate(() => chrome.runtime.reload()).catch(() => {});
  await sleep(5000);
  s = await inExt('__steadyVolumeStatus()');
  check('injected again after update', world !== null, `world ${firstWorld} -> ${world}`);
  check('playing element kept, not reported busy', s?.active === 1 && s?.playing === 1 && !s.blocked.length, JSON.stringify(s));

  // Settings reach the new copy: switching the site off sends the engine to bypass without a reload.
  const sw2 = context.serviceWorkers().find((w) => w.url().includes(id)) ?? await context.waitForEvent('serviceworker');
  await sw2.evaluate(() => chrome.storage.sync.set({ disabledSites: ['127.0.0.1'] }));
  await sleep(1500);
  s = await inExt('__steadyVolumeStatus()');
  check('settings work after update', s?.gainDb === 0, JSON.stringify(s));
  const seen = await page.evaluate(() => window.seen);
  check('settings events carry no site list', seen.length > 0 && seen.every((d) => !d.includes('disabledSites') && !d.includes('127.0.0.1')), JSON.stringify(seen.slice(-1)));
  await page.evaluate(() => { document.getElementById('same').currentTime = 2; }); // quiet dialog again
  await sw2.evaluate(() => chrome.storage.sync.set({ disabledSites: [] }));
  await sleep(4000);
  s = await inExt('__steadyVolumeStatus()');
  check('site back on: adjusting again', s?.gainDb > 3, `gainDb=${s?.gainDb?.toFixed(1)}`);

  // A page loaded after the update works as usual.
  await page.reload();
  await page.mouse.click(5, 5);
  await page.evaluate(() => document.getElementById('same').play());
  await sleep(3000);
  s = await inExt('__steadyVolumeStatus()');
  check('reloaded page connected', s?.active === 1 && s?.playing === 1 && !s.blocked.length, JSON.stringify(s));
} catch (e) {
  check('run', false, e.message);
} finally {
  await cdpBrowser.close().catch(() => {});
  await context.close();
  server.kill();
  rmSync(profile, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
