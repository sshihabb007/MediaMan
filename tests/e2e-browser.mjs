import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { computeCrc32 } from '../src/images/zip-builder.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');

function loadPlaywrightChromium() {
  for (const base of [PROJECT_ROOT, path.resolve(PROJECT_ROOT, '..')]) {
    try {
      return require(require.resolve('playwright-core', { paths: [base] })).chromium;
    } catch {
      // try next search root
    }
  }
  throw new Error('playwright-core could not be resolved; run npm install first');
}

const chromium = loadPlaywrightChromium();

function detectExecutable(candidates) {
  return candidates.find((p) => p && existsSync(p)) || null;
}

const CHROME_PATH = detectExecutable([
  process.env.VSC_CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]);

const BRAVE_PATH = detectExecutable([
  process.env.VSC_BRAVE_PATH,
  'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  'C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/usr/bin/brave-browser',
]);

const BROWSERS = [
  CHROME_PATH ? { name: 'Google Chrome', executablePath: CHROME_PATH } : null,
  BRAVE_PATH ? { name: 'Brave Browser', executablePath: BRAVE_PATH } : null,
].filter(Boolean);

if (BROWSERS.length === 0) {
  throw new Error('No Chromium-based browser executable found for E2E tests (set VSC_CHROME_PATH or VSC_BRAVE_PATH)');
}

/** Generate a valid silent 10-second 8kHz mono 16-bit PCM WAV buffer in memory. */
function buildSilentWavBuffer(durationSeconds = 10, sampleRate = 8000) {
  const numSamples = durationSeconds * sampleRate;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

/** Generate a valid solid-color PNG buffer of exact width x height in memory. */
function buildSolidPngBuffer(width, height, [r, g, b]) {
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const off = y * rowBytes;
    raw[off] = 0; // filter None
    for (let x = 0; x < width; x++) {
      raw[off + 1 + x * 3] = r;
      raw[off + 2 + x * 3] = g;
      raw[off + 3 + x * 3] = b;
    }
  }
  const makeChunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(computeCrc32(crcInput), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Generate a valid 24-bit BMP buffer of exact width x height in memory. */
function buildSolidBmpBuffer(width, height, [r, g, b]) {
  const rowStride = (width * 3 + 3) & ~3;
  const pixelSize = rowStride * height;
  const buf = Buffer.alloc(54 + pixelSize);
  buf.write('BM', 0);
  buf.writeUInt32LE(54 + pixelSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(pixelSize, 34);
  for (let y = 0; y < height; y++) {
    const off = 54 + y * rowStride;
    for (let x = 0; x < width; x++) {
      buf[off + x * 3] = b;
      buf[off + x * 3 + 1] = g;
      buf[off + x * 3 + 2] = r;
    }
  }
  return buf;
}

function createFixtureHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>VSC E2E Fixture</title>
  <style>
    body { margin: 0; padding: 24px; font-family: sans-serif; background: #111; color: #eee; min-height: 220vh; }
    .player-wrap { position: relative; display: inline-block; margin-right: 16px; border: 1px solid #333; }
    video { width: 320px; height: 180px; display: block; background: #000; }
    .img-stage { margin-top: 24px; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
    .img-stage img { width: 96px; height: 54px; object-fit: cover; border: 1px solid #444; }
    .css-bg-tile { width: 96px; height: 54px; background-image: url("/img/bg-banner.png"); background-size: cover; }
  </style>
</head>
<body>
  <div class="player-wrap"><video id="video1" src="/test.wav?v=1" controls muted playsinline autoplay></video></div>
  <div class="player-wrap"><video id="video2" src="/test.wav?v=2" controls muted playsinline autoplay></video></div>
  <div id="shadow-host" class="player-wrap"></div>
  <div id="spa-stage"></div>
  <button id="spa-push" type="button">Push SPA Route</button>

  <section class="img-stage" aria-label="Fixture Images">
    <img id="img-fhd" src="/img/hero-fhd.png" alt="Full HD Hero Banner" />
    <img id="img-hd" src="/img/scene-hd.png" alt="HD Landscape Scene" />
    <img id="img-small-bmp" src="/img/thumb-small.bmp" alt="Small Bitmap Icon" />
    <div class="css-bg-tile" title="CSS Background Banner"></div>
    <svg id="inline-vector" width="320" height="200" viewBox="0 0 320 200" xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink">
      <script>window.__vscSvgXssProbe = false;</script>
      <rect x="0" y="0" width="320" height="200" fill="#e11d48" onload="void 0" />
      <circle cx="160" cy="100" r="60" fill="#ffffff" />
      <use href="#evil-ext-script" x:href="javascript:alert(1)" />
    </svg>
    <svg width="0" height="0" style="display:none" xmlns="http://www.w3.org/2000/svg">
      <script id="evil-ext-script">window.__vscDefXss = true;</script>
    </svg>
  </section>

  <script>
    // Shadow DOM with nested video + shadow input
    const shadowHost = document.getElementById('shadow-host');
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    const shadowStyle = document.createElement('style');
    shadowStyle.textContent = 'video { width: 320px; height: 180px; display: block; background: #000; } .box { position: relative; }';
    const box = document.createElement('div');
    box.className = 'box';
    const sv = document.createElement('video');
    sv.id = 'shadow-video';
    sv.src = '/test.wav?v=shadow';
    sv.controls = true;
    sv.muted = true;
    sv.playsInline = true;
    sv.autoplay = true;
    const sInput = document.createElement('input');
    sInput.id = 'shadow-input';
    sInput.type = 'text';
    box.appendChild(sv);
    box.appendChild(sInput);
    shadow.appendChild(shadowStyle);
    shadow.appendChild(box);
    sv.play().catch(() => {});

    document.getElementById('spa-push').addEventListener('click', () => {
      history.pushState({ page: 2 }, '', '/spa-next');
      const wrap = document.createElement('div');
      wrap.className = 'player-wrap';
      const vSpa = document.createElement('video');
      vSpa.id = 'video-spa';
      vSpa.src = '/test.wav?v=spa';
      vSpa.controls = true;
      vSpa.muted = true;
      vSpa.playsInline = true;
      vSpa.autoplay = true;
      wrap.appendChild(vSpa);
      document.getElementById('spa-stage').appendChild(wrap);
      vSpa.play().catch(() => {});
    });
  </script>
</body>
</html>`;
}

function startFixtureServer() {
  const html = createFixtureHtml();
  const wav = buildSilentWavBuffer(10);
  const fhdPng = buildSolidPngBuffer(1920, 1080, [225, 29, 72]);
  const hdPng = buildSolidPngBuffer(1280, 720, [14, 165, 233]);
  const bgPng = buildSolidPngBuffer(840, 620, [245, 158, 11]);
  const smallBmp = buildSolidBmpBuffer(120, 120, [22, 163, 74]);

  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/test.wav')) {
      const range = req.headers.range;
      if (range && /^bytes=\d+-\d*$/.test(range)) {
        const [startStr, endStr] = range.slice(6).split('-');
        const start = Math.min(wav.length - 1, parseInt(startStr, 10) || 0);
        const end = endStr ? Math.min(wav.length - 1, parseInt(endStr, 10)) : wav.length - 1;
        const slice = wav.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'audio/wav',
          'Content-Length': slice.length,
          'Content-Range': `bytes ${start}-${end}/${wav.length}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'audio/wav',
        'Content-Length': wav.length,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
      });
      res.end(wav);
      return;
    }
    if (req.url?.startsWith('/img/hero-fhd.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': fhdPng.length });
      res.end(req.method === 'HEAD' ? undefined : fhdPng);
      return;
    }
    if (req.url?.startsWith('/img/scene-hd.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': hdPng.length });
      res.end(req.method === 'HEAD' ? undefined : hdPng);
      return;
    }
    if (req.url?.startsWith('/img/bg-banner.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bgPng.length });
      res.end(req.method === 'HEAD' ? undefined : bgPng);
      return;
    }
    if (req.url?.startsWith('/img/thumb-small.bmp')) {
      res.writeHead(200, { 'Content-Type': 'image/bmp', 'Content-Length': smallBmp.length });
      res.end(req.method === 'HEAD' ? undefined : smallBmp);
      return;
    }
    if (req.url?.startsWith('/img/fake-html.png')) {
      const fakeBody = Buffer.from('<!doctype html><html><body>Not an image</body></html>');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': fakeBody.length });
      res.end(req.method === 'HEAD' ? undefined : fakeBody);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

async function runBrowserSuite(browserSpec, baseUrl) {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsc-e2e-'));
  let context = null;
  const errors = [];

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: browserSpec.executablePath,
      headless: false,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--autoplay-policy=no-user-gesture-required',
        '--enable-unsafe-extension-debugging',
      ],
    });

    const bcdp =
      (await context.browser()?.newBrowserCDPSession?.()) ||
      (await context.newCDPSession(context.pages()[0] || (await context.newPage())));
    const loadRes = await bcdp.send('Extensions.loadUnpacked', { path: DIST_DIR });
    const extId = loadRes?.id;
    assert.ok(extId && extId.length > 10, `Invalid extensionId: ${extId}`);

    let [sw] = context.serviceWorkers();
    if (!sw) {
      sw = await context.waitForEvent('serviceworker', { timeout: 10000 });
    }
    assert.equal(new URL(sw.url()).hostname, extId);

    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`console.error: ${msg.text()}`);
      } else if (msg.type() === 'warning' && msg.text().includes('[VSC]')) {
        errors.push(`console.warn: ${msg.text()}`);
      }
    });

    await page.goto(`${baseUrl}/watch`, { waitUntil: 'domcontentloaded' });

    // 1. Wait for controllers on video1, video2, and Shadow DOM shadow-video
    await page.waitForFunction(
      () => {
        const lightCount = document.querySelectorAll('vsc-controller').length;
        const shadowRoot = document.getElementById('shadow-host')?.shadowRoot;
        const shadowCount = shadowRoot?.querySelectorAll('vsc-controller').length || 0;
        const v1 = document.getElementById('video1');
        return lightCount === 2 && shadowCount === 1 && v1?.readyState >= 1;
      },
      null,
      { timeout: 10000 }
    );

    // 2. Verify shared adoptedStyleSheets across shadow controllers
    const sheetShared = await page.evaluate(() => {
      const hosts = Array.from(document.querySelectorAll('vsc-controller'));
      const sh = document.getElementById('shadow-host').shadowRoot.querySelector('vsc-controller');
      hosts.push(sh);
      const s0 = hosts[0].shadowRoot.adoptedStyleSheets?.[0];
      return Boolean(s0 && hosts.every((h) => h.shadowRoot.adoptedStyleSheets?.[0] === s0));
    });
    assert.equal(sheetShared, true, 'All controllers should share one compiled CSSStyleSheet');

    // 3. Keyboard shortcuts parity: c (+0.1), x (-0.1), s (-5s), d (+5s), g (fast 1.6 / toggle), z (reset), v (display)
    await page.keyboard.press('c');
    await page.waitForFunction(
      () => Math.abs(document.getElementById('video1').playbackRate - 1.1) < 0.01,
      null,
      { timeout: 5000 }
    );
    const badgeAfterC = await page.evaluate(() => {
      const host = document.querySelector('vsc-controller');
      return {
        lightText: host.shadowRoot.querySelector('.draggable').textContent,
        shadowRate: document.getElementById('shadow-host').shadowRoot.getElementById('shadow-video').playbackRate,
      };
    });
    assert.equal(badgeAfterC.lightText, '1.10');
    assert.ok(Math.abs(badgeAfterC.shadowRate - 1.1) < 0.01);

    await page.keyboard.press('x');
    await page.waitForFunction(
      () => Math.abs(document.getElementById('video1').playbackRate - 1.0) < 0.01,
      null,
      { timeout: 5000 }
    );

    await page.evaluate(() => {
      const v1 = document.getElementById('video1');
      v1.pause();
      v1.currentTime = 1.0;
    });
    await page.keyboard.press('d');
    await page.waitForFunction(
      () => Math.abs(document.getElementById('video1').currentTime - 6.0) < 0.25,
      null,
      { timeout: 5000 }
    );
    await page.keyboard.press('s');
    await page.waitForFunction(
      () => Math.abs(document.getElementById('video1').currentTime - 1.0) < 0.25,
      null,
      { timeout: 5000 }
    );

    await page.keyboard.press('g');
    await page.waitForFunction(
      () => Math.abs(document.getElementById('video1').playbackRate - 1.6) < 0.01,
      null,
      { timeout: 5000 }
    );

    await page.keyboard.press('z');
    await page.waitForFunction(
      () => Math.abs(document.getElementById('video1').playbackRate - 1.0) < 0.01,
      null,
      { timeout: 5000 }
    );

    await page.keyboard.press('v');
    const visAttrHide = await page.evaluate(() => document.querySelector('vsc-controller').getAttribute('data-vsc-visibility'));
    assert.equal(visAttrHide, 'hide');
    await page.keyboard.press('v');
    const visAttrShow = await page.evaluate(() => document.querySelector('vsc-controller').getAttribute('data-vsc-visibility'));
    assert.equal(visAttrShow, 'show');

    // 4. Shadow DOM <input> typing guard: typing 'c' must NOT change playbackRate
    await page.evaluate(() => {
      const inp = document.getElementById('shadow-host').shadowRoot.getElementById('shadow-input');
      inp.focus();
    });
    await page.keyboard.press('c');
    const afterShadowType = await page.evaluate(() => ({
      rate: document.getElementById('video1').playbackRate,
      val: document.getElementById('shadow-host').shadowRoot.getElementById('shadow-input').value,
    }));
    assert.equal(afterShadowType.val, 'c');
    assert.equal(afterShadowType.rate, 1.0);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.locator('body').click({ position: { x: 10, y: 10 } });

    // 5. Hover dwell (>300ms) + mouse wheel speed change (must not scroll page!)
    const dragBox = await page.evaluate(() => {
      const host = document.querySelector('vsc-controller');
      const r = host.shadowRoot.querySelector('.draggable').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.mouse.move(dragBox.x, dragBox.y);
    await page.waitForTimeout(360);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await page.mouse.wheel(0, -100);
    await page.waitForFunction(
      () => Math.abs(document.getElementById('video1').playbackRate - 1.1) < 0.01,
      null,
      { timeout: 5000 }
    );
    const scrollAfter = await page.evaluate(() => window.scrollY);
    assert.equal(scrollAfter, scrollBefore, 'Wheel over controller must not scroll document');

    // 6. GPU Pointer Drag with rAF + CSS vars (--vsc-tx, --vsc-ty)
    await page.mouse.down();
    await page.mouse.move(dragBox.x + 80, dragBox.y + 45, { steps: 5 });
    await page.mouse.up();
    const dragVars = await page.evaluate(() => {
      const ctrl = document.querySelector('vsc-controller').shadowRoot.querySelector('#controller');
      return {
        tx: ctrl.style.getPropertyValue('--vsc-tx'),
        ty: ctrl.style.getPropertyValue('--vsc-ty'),
      };
    });
    assert.ok(parseFloat(dragVars.tx) > 50, `Expected --vsc-tx > 50, got ${dragVars.tx}`);
    assert.ok(parseFloat(dragVars.ty) > 25, `Expected --vsc-ty > 25, got ${dragVars.ty}`);

    // Return video1 from 1.1 -> 1.0 via wheel so all videos share a synchronized 1.0 baseline
    await page.mouse.move(dragBox.x + 80, dragBox.y + 45);
    await page.waitForTimeout(360);
    await page.mouse.wheel(0, 100);
    await page.waitForFunction(
      () => Math.abs(document.getElementById('video1').playbackRate - 1.0) < 0.01,
      null,
      { timeout: 5000 }
    );

    // 7. Dual-video conflict surrender: video2 fights back asynchronously (setTimeout) -> surrenders after budget; video1 keeps 1.6
    await page.evaluate(() => {
      const v2 = document.getElementById('video2');
      window.__v2Resets = 0;
      let timerScheduled = false;
      v2.addEventListener('ratechange', () => {
        if (Math.abs(v2.playbackRate - 1.0) > 0.01 && !timerScheduled && window.__v2Resets < 20) {
          timerScheduled = true;
          setTimeout(() => {
            timerScheduled = false;
            window.__v2Resets++;
            v2.playbackRate = 1.0;
          }, 15);
        }
      });
    });
    await page.keyboard.press('g'); // jumps all videos to 1.60
    await page.waitForFunction(
      () =>
        Math.abs(document.getElementById('video1').playbackRate - 1.6) < 0.01 &&
        Math.abs(document.getElementById('video2').playbackRate - 1.0) < 0.01 &&
        window.__v2Resets >= 5,
      null,
      { timeout: 5000 }
    );
    await page.waitForTimeout(120);
    const conflictOutcome = await page.evaluate(() => ({
      v1Rate: document.getElementById('video1').playbackRate,
      v2Rate: document.getElementById('video2').playbackRate,
      v2Resets: window.__v2Resets,
    }));
    assert.ok(Math.abs(conflictOutcome.v1Rate - 1.6) < 0.01, `v1 should stay 1.60, got ${conflictOutcome.v1Rate}`);
    assert.ok(Math.abs(conflictOutcome.v2Rate - 1.0) < 0.01, `v2 should surrender to 1.0, got ${conflictOutcome.v2Rate}`);
    assert.equal(conflictOutcome.v2Resets, 5, `Expected 1 initial + 4 fight retries (5 total resets), got ${conflictOutcome.v2Resets}`);

    // 8. SPA history.pushState + dynamically injected video
    await page.click('#spa-push');
    await page.waitForFunction(
      () => document.querySelectorAll('vsc-controller').length === 3,
      null,
      { timeout: 10000 }
    );

    // 9. Options page verification (UI render, tab switch, Controller Positioning Studio replaces Custom CSS)
    const optionsPage = await context.newPage();
    optionsPage.on('pageerror', (err) => errors.push(`options pageerror: ${err.message}`));
    await optionsPage.goto(`chrome-extension://${extId}/ui/options/options.html`, { waitUntil: 'domcontentloaded' });
    await optionsPage.waitForSelector('#shortcuts-container .row');

    const shortcutCount = await optionsPage.locator('#shortcuts-container .row').count();
    assert.equal(shortcutCount, 9, `Expected 9 default shortcuts, got ${shortcutCount}`);
    const defaultShortcutRows = await optionsPage.evaluate(() =>
      Array.from(document.querySelectorAll('#shortcuts-container .row')).map((row) => ({
        action: row.querySelector('.customDo').value,
        key: row.querySelector('.customKey').value,
        value: row.querySelector('.customValue').value,
      }))
    );
    assert.deepEqual(defaultShortcutRows, [
      { action: 'slower', key: 'X', value: '0.1' },
      { action: 'faster', key: 'C', value: '0.1' },
      { action: 'rewind', key: 'S', value: '5' },
      { action: 'advance', key: 'D', value: '5' },
      { action: 'reset', key: 'Z', value: '1' },
      { action: 'fast', key: 'G', value: '1.6' },
      { action: 'display', key: 'V', value: '0' },
      { action: 'mark', key: 'M', value: '0' },
      { action: 'jump', key: 'J', value: '0' },
    ]);
    assert.equal(await optionsPage.locator('#controllerCSS').count(), 0, 'Custom CSS textarea should be removed');

    // Switch to Advanced tab -> verify default Appearance/Positioning & invalid site rule fail-closed
    await optionsPage.click('#tab-advanced');
    assert.equal(await optionsPage.inputValue('#controllerOpacity'), '0.3');
    assert.equal(await optionsPage.inputValue('#controllerButtonSize'), '8');
    assert.equal(await optionsPage.inputValue('#logLevel'), '3');
    assert.match(await optionsPage.locator('#pos-readout').textContent(), /Top Left · X: 0px · Y: \+50px/);

    const platformPills = await optionsPage.locator('#pos-platform-tabs .pos-site-pill').allTextContents();
    assert.ok(platformPills.some((t) => t.includes('Global Default')), 'Expected Global Default tab');
    assert.ok(platformPills.some((t) => t.includes('YouTube')), 'Expected YouTube tab');
    assert.ok(platformPills.some((t) => t.includes('Facebook')), 'Expected Facebook tab');
    assert.ok(platformPills.some((t) => t.includes('Instagram')), 'Expected Instagram tab');
    assert.ok(platformPills.some((t) => t.includes('X (Twitter)')), 'Expected X (Twitter) tab');

    await optionsPage.fill('#site-rules-container .rulePattern >> nth=0', '/[bad-regex/');
    await optionsPage.click('#save');
    const errStatus = await optionsPage.locator('#status').textContent();
    assert.match(errStatus, /Invalid pattern/);

    // Fix invalid site rule, set independent YouTube & Facebook positions, add 127.0.0.1 custom site position
    await optionsPage.fill('#site-rules-container .rulePattern >> nth=0', 'imgur.com');
    await optionsPage.fill('#controllerOpacity', '0.55');

    // Configure YouTube (starts at 0, +50) -> Top-Right + Left (10px) + Down (10px) => (-10, 60)
    await optionsPage.click('#pos-platform-tabs [data-site-key="youtube"]');
    assert.match(await optionsPage.locator('#pos-readout').textContent(), /Top Left · X: 0px · Y: \+50px/);
    await optionsPage.click('.pos-hotspot[data-anchor="top-right"]');
    assert.equal(await optionsPage.locator('.pos-anchor-btn[data-anchor="top-right"].active').count(), 1);
    await optionsPage.click('.pos-nudge-btn[data-nudge="left"]');
    await optionsPage.click('.pos-nudge-btn[data-nudge="down"]');

    // Configure Facebook (starts at 0, +60) -> Bottom-Left + zero offsets (independent from YouTube)
    await optionsPage.click('#pos-platform-tabs [data-site-key="facebook"]');
    assert.match(await optionsPage.locator('#pos-readout').textContent(), /Top Left · X: 0px · Y: \+60px/);
    await optionsPage.click('.pos-anchor-btn[data-anchor="bottom-left"]');
    await optionsPage.click('#pos-reset-offsets');

    // Add site-wise override for active fixture host (127.0.0.1) -> Bottom-Right + Up 20px + Left 10px
    await optionsPage.fill('#pos-site-pattern', '127.0.0.1');
    await optionsPage.click('#pos-add-site');
    await optionsPage.click('.pos-anchor-btn[data-anchor="bottom-right"]');
    await optionsPage.click('.pos-nudge-btn[data-nudge="up"]');
    await optionsPage.click('.pos-nudge-btn[data-nudge="up"]');
    await optionsPage.click('.pos-nudge-btn[data-nudge="left"]');
    const studioReadout = await optionsPage.locator('#pos-readout').textContent();
    assert.match(studioReadout, /Bottom Right · X: -10px · Y: -20px/);

    await optionsPage.click('#save');
    await optionsPage.waitForFunction(
      () => document.getElementById('status')?.textContent?.includes('Options saved'),
      null,
      { timeout: 5000 }
    );
    const savedSettings = await optionsPage.evaluate(
      () => new Promise((r) => chrome.storage.sync.get(['controllerOpacity', 'sitePositions'], r))
    );
    assert.equal(savedSettings.controllerOpacity, 0.55);
    const ytRule = savedSettings.sitePositions.find((s) => s.id === 'youtube');
    const fbRule = savedSettings.sitePositions.find((s) => s.id === 'facebook');
    assert.deepEqual(
      { anchor: ytRule.anchor, offsetX: ytRule.offsetX, offsetY: ytRule.offsetY },
      { anchor: 'top-right', offsetX: -10, offsetY: 60 }
    );
    assert.deepEqual(
      { anchor: fbRule.anchor, offsetX: fbRule.offsetX, offsetY: fbRule.offsetY },
      { anchor: 'bottom-left', offsetX: 0, offsetY: 0 }
    );

    // Verify live settings propagation & bottom-right bounding rect on open content tab!
    await page.waitForFunction(() => {
      const ctrl = document.querySelector('vsc-controller')?.shadowRoot?.querySelector('#controller');
      return (
        ctrl?.style.getPropertyValue('--vsc-opacity') === '0.55' &&
        ctrl?.style.getPropertyValue('--vsc-align-x') === '-100%' &&
        ctrl?.style.getPropertyValue('--vsc-align-y') === '-100%'
      );
    });
    const positionedLayout = await page.evaluate(() => {
      const videoRect = document.getElementById('video1').getBoundingClientRect();
      const ctrl = document.querySelector('vsc-controller').shadowRoot.querySelector('#controller');
      const ctrlRect = ctrl.getBoundingClientRect();
      return {
        videoRect: { left: videoRect.left, top: videoRect.top, right: videoRect.right, bottom: videoRect.bottom, width: videoRect.width, height: videoRect.height },
        ctrlRect: { left: ctrlRect.left, top: ctrlRect.top, right: ctrlRect.right, bottom: ctrlRect.bottom },
        tx: ctrl.style.getPropertyValue('--vsc-tx'),
        ty: ctrl.style.getPropertyValue('--vsc-ty'),
      };
    });
    assert.equal(positionedLayout.tx, '0px');
    assert.equal(positionedLayout.ty, '0px');
    assert.ok(
      positionedLayout.ctrlRect.left > positionedLayout.videoRect.left + positionedLayout.videoRect.width / 2,
      'Bottom-Right anchored controller should sit in right half of video'
    );
    assert.ok(
      positionedLayout.ctrlRect.top > positionedLayout.videoRect.top + positionedLayout.videoRect.height / 2,
      'Bottom-Right anchored controller should sit in bottom half of video'
    );
    assert.ok(
      positionedLayout.ctrlRect.right < positionedLayout.videoRect.right,
      'Bottom-Right anchored controller must stay inside right video edge'
    );
    assert.ok(
      positionedLayout.ctrlRect.bottom < positionedLayout.videoRect.bottom,
      'Bottom-Right anchored controller must stay inside bottom video edge'
    );

    // Verify About tab replaces FAQ tab, contains usage guides + author info, and places FAQs at the bottom
    assert.equal(await optionsPage.locator('#tab-faq').count(), 0, 'Standalone FAQ tab should be removed');
    assert.equal(await optionsPage.locator('#tab-about').count(), 1, 'Expected About tab button');
    assert.equal((await optionsPage.locator('#tab-about').textContent()).trim(), 'About');

    await optionsPage.click('#tab-about');
    await optionsPage.waitForFunction(() => {
      const hdr = document.querySelector('.header-icon');
      const hero = document.querySelector('.about-hero-icon');
      return hdr?.complete && hdr.naturalWidth > 0 && hero?.complete && hero.naturalWidth > 0;
    });
    const aboutLayout = await optionsPage.evaluate(() => {
      const panel = document.getElementById('panel-about');
      const guideRect = document.getElementById('about-guide').getBoundingClientRect();
      const authorRect = document.getElementById('about-author').getBoundingClientRect();
      const faqRect = document.getElementById('about-faq').getBoundingClientRect();
      const hdrLogo = document.querySelector('.header-icon');
      const heroLogo = document.querySelector('.about-hero-icon');
      const favicon = document.querySelector('link[rel="icon"]');
      return {
        panelVisible: panel && getComputedStyle(panel).display !== 'none',
        shortcutsRows: document.querySelectorAll('.about-shortcuts-table tbody tr').length,
        authorText: document.getElementById('about-author')?.textContent || '',
        guideTop: guideRect.top,
        authorTop: authorRect.top,
        faqTop: faqRect.top,
        headerLogoWidth: hdrLogo?.naturalWidth || 0,
        headerLogoSrc: hdrLogo?.getAttribute('src') || '',
        heroLogoWidth: heroLogo?.naturalWidth || 0,
        heroLogoSrc: heroLogo?.getAttribute('src') || '',
        faviconHref: favicon?.getAttribute('href') || '',
      };
    });
    assert.equal(aboutLayout.panelVisible, true, 'About panel should be visible');
    assert.equal(aboutLayout.shortcutsRows, 9, 'About shortcuts guide should document all 9 default bindings');
    assert.match(aboutLayout.authorText, /Mehedi Hasan Shihab/);
    assert.ok(aboutLayout.faqTop > aboutLayout.guideTop, 'FAQ section should appear below Usage Guide');
    assert.ok(aboutLayout.faqTop > aboutLayout.authorTop, 'FAQ section should appear at the bottom below Author');
    assert.equal(aboutLayout.headerLogoWidth, 48, 'Options header icon should load 48x48 main icon');
    assert.match(aboutLayout.headerLogoSrc, /assets\/icons\/icon48\.png$/);
    assert.equal(aboutLayout.heroLogoWidth, 128, 'About hero should load crisp 128x128 Retina icon (no 350 KB master logo bloat)');
    assert.match(aboutLayout.heroLogoSrc, /assets\/icons\/icon128\.png$/);
    assert.match(aboutLayout.faviconHref, /assets\/icons\/icon48\.png$/);

    await optionsPage.close();

    // 10. Popup quick position controls + Power-off VSC_TEARDOWN propagation
    const popupPage = await context.newPage();
    popupPage.on('pageerror', (err) => errors.push(`popup pageerror: ${err.message}`));
    await popupPage.goto(`chrome-extension://${extId}/ui/popup/popup.html`, { waitUntil: 'domcontentloaded' });
    await popupPage.waitForSelector('#pos-scope-select option[value="youtube"]', { state: 'attached' });
    await popupPage.waitForFunction(() => {
      const icon = document.querySelector('.brand-icon');
      return icon?.complete && icon.naturalWidth > 0;
    });
    const popupLogo = await popupPage.evaluate(() => ({
      naturalWidth: document.querySelector('.brand-icon')?.naturalWidth || 0,
      src: document.querySelector('.brand-icon')?.getAttribute('src') || '',
      faviconHref: document.querySelector('link[rel="icon"]')?.getAttribute('href') || '',
      preferredText: document.getElementById('speed-reset')?.textContent?.trim() || '',
    }));
    assert.equal(popupLogo.naturalWidth, 48, 'Popup brand icon should load 48x48 main icon');
    assert.match(popupLogo.src, /assets\/icons\/icon48\.png$/);
    assert.match(popupLogo.faviconHref, /assets\/icons\/icon48\.png$/);
    assert.equal(popupLogo.preferredText, '1.6');

    await popupPage.selectOption('#pos-scope-select', 'youtube');
    const ytPopupReadout = await popupPage.locator('#popup-pos-readout').textContent();
    assert.match(ytPopupReadout, /Top Right · -10,60px/);

    const localSiteVal = await popupPage.evaluate(() => {
      const opt = Array.from(document.querySelectorAll('#pos-scope-select option')).find((o) =>
        o.textContent.includes('127.0.0.1')
      );
      return opt?.value || '';
    });
    assert.ok(localSiteVal, 'Expected 127.0.0.1 rule in Popup scope selector');
    await popupPage.selectOption('#pos-scope-select', localSiteVal);
    await popupPage.click('.mini-pos-btn[data-anchor="top-right"]');
    await popupPage.click('.mini-nudge-btn[data-nudge="down"]');
    const popupNudgedReadout = await popupPage.locator('#popup-pos-readout').textContent();
    assert.match(popupNudgedReadout, /Top Right · -10,-10px/);

    // Verify open video tab updates live to top-right (--vsc-align-x: -100%, --vsc-align-y: 0%)
    await page.waitForFunction(() => {
      const ctrl = document.querySelector('vsc-controller')?.shadowRoot?.querySelector('#controller');
      return (
        ctrl?.style.getPropertyValue('--vsc-align-x') === '-100%' &&
        ctrl?.style.getPropertyValue('--vsc-align-y') === '0%'
      );
    });

    await popupPage.waitForSelector('#disable');
    await popupPage.click('#disable');
    await popupPage.waitForFunction(
      () => document.getElementById('status')?.textContent?.includes('Disabled'),
      null,
      { timeout: 5000 }
    );

    // Original tab should tear down all vsc-controller elements!
    await page.waitForFunction(
      () => document.querySelectorAll('vsc-controller').length === 0,
      null,
      { timeout: 5000 }
    );

    // Verify Popup Image Downloader button fits cleanly at 256px without horizontal overflow
    const popupImageBtn = await popupPage.evaluate(() => {
      const btn = document.getElementById('open-image-downloader');
      return {
        exists: Boolean(btn),
        text: btn?.textContent?.trim() || '',
        overflows: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    assert.equal(popupImageBtn.exists, true, 'Expected #open-image-downloader button in popup');
    assert.match(popupImageBtn.text, /Image Downloader/);
    assert.equal(popupImageBtn.overflows, false, 'Popup must not overflow horizontally at 256px');

    // Re-enable extension cleanly and reload fixture tab so controllers re-attach after VSC_TEARDOWN
    await popupPage.click('#disable');
    await popupPage.waitForFunction(
      () => document.getElementById('status')?.textContent?.includes('Enabled'),
      null,
      { timeout: 5000 }
    );
    await page.bringToFront();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => document.querySelectorAll('vsc-controller').length === 2,
      null,
      { timeout: 10000 }
    );
    // Spy on MAIN-world VSC_MESSAGE events before opening Image Downloader to confirm VSC_SCRAPER_* never leaks
    await page.evaluate(() => {
      window.__leakedScraperMsgs = [];
      document.documentElement.addEventListener('VSC_MESSAGE', (ev) => {
        if (String(ev?.detail?.type || '').startsWith('VSC_SCRAPER_')) {
          window.__leakedScraperMsgs.push(ev.detail.type);
        }
      });
    });

    // 11. Image Downloader Dual-Mode E2E: Side Panel View (380x800) + Non-Side-Panel Popup View (500x600 / 800x600)
    const fixtureTabId = await popupPage.evaluate(async (origin) => {
      const tabs = await chrome.tabs.query({});
      const match = tabs.find((t) => typeof t.url === 'string' && t.url.startsWith(origin));
      return match ? match.id : -1;
    }, baseUrl);
    assert.ok(fixtureTabId >= 0, `Expected valid fixture tabId, got ${fixtureTabId}`);
    await popupPage.close();

    // 11A. Side Panel View (narrow 320-380px -> >= 2 cols; expanding 600-1200px -> 3..6 cols; Capture Area visible)
    const spPage = await context.newPage();
    await spPage.setViewportSize({ width: 380, height: 800 });
    spPage.on('pageerror', (err) => errors.push(`sidepanel pageerror: ${err.message}`));
    spPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`sidepanel console.error: ${msg.text()}`);
    });
    await spPage.goto(`chrome-extension://${extId}/ui/images/images.html?mode=sidePanel&tabId=${fixtureTabId}`, {
      waitUntil: 'domcontentloaded',
    });

    // Default Size filter is Large (800+) + Save size selection + Include unknown (?x?) -> shows the 3 large fixture images first
    await spPage.waitForFunction(
      () => {
        const cards = Array.from(document.querySelectorAll('#gallery-grid .img-card'));
        const hasFhd = cards.some((c) => c.dataset.width === '1920' && c.dataset.height === '1080');
        const hasHd = cards.some((c) => c.dataset.width === '1280' && c.dataset.height === '720');
        const hasBg = cards.some((c) => c.dataset.width === '840' && c.dataset.height === '620');
        return cards.length === 3 && hasFhd && hasHd && hasBg;
      },
      null,
      { timeout: 10000 }
    );
    const defaultSizeState = await spPage.evaluate(() => ({
      tabLabel: document.getElementById('tab-size-label')?.textContent?.trim() || '',
      tabActive: document.getElementById('tab-size')?.classList.contains('is-active') || false,
      largeChecked: document.querySelector('#menu-size [data-preset="large"]')?.getAttribute('aria-checked'),
      saveSizeChecked: document.getElementById('toggle-save-size')?.getAttribute('aria-checked'),
      includeUnknownChecked: document.getElementById('toggle-include-unknown')?.getAttribute('aria-checked'),
      minW: document.getElementById('min-width-input')?.value,
      minH: document.getElementById('min-height-input')?.value,
      maxW: document.getElementById('max-width-input')?.value,
      maxH: document.getElementById('max-height-input')?.value,
      foundText: document.getElementById('found-text')?.textContent?.trim() || '',
    }));
    assert.equal(defaultSizeState.tabLabel, 'Large', 'Default size tab label must be Large');
    assert.equal(defaultSizeState.tabActive, true, 'Default size tab must be active');
    assert.equal(defaultSizeState.largeChecked, 'true', 'Large (800+) preset must be checked by default');
    assert.equal(defaultSizeState.saveSizeChecked, 'true', 'Save size selection must be checked by default');
    assert.equal(defaultSizeState.includeUnknownChecked, 'true', 'Include unknown (?x?) must be checked by default');
    assert.equal(defaultSizeState.minW, '0');
    assert.equal(defaultSizeState.minH, '0');
    assert.equal(defaultSizeState.maxW, '');
    assert.equal(defaultSizeState.maxH, '');
    assert.equal(defaultSizeState.foundText, 'Found 3 images');

    // Clear active default filter -> reveals all 5 fixture images (implicit HTML /favicon.ico MUST be excluded/pruned!)
    await spPage.click('#clear-filters-btn');
    await spPage.waitForFunction(
      () => {
        const cards = Array.from(document.querySelectorAll('#gallery-grid .img-card'));
        const hasFhd = cards.some((c) => c.dataset.width === '1920' && c.dataset.height === '1080');
        const hasHd = cards.some((c) => c.dataset.width === '1280' && c.dataset.height === '720');
        const hasBg = cards.some((c) => c.dataset.width === '840' && c.dataset.height === '620');
        const hasBmp = cards.some((c) => c.dataset.format === 'BMP' && c.dataset.width === '120');
        const hasSvg = cards.some((c) => c.dataset.format === 'SVG' && c.textContent.includes('Vector'));
        return cards.length === 5 && hasFhd && hasHd && hasBg && hasBmp && hasSvg;
      },
      null,
      { timeout: 10000 }
    );

    const measureGrid = async (targetPage) =>
      targetPage.evaluate(() => {
        const shell = document.getElementById('app-shell').getBoundingClientRect();
        const scroll = document.getElementById('gallery-scroll');
        const grid = document.getElementById('gallery-grid');
        const tracks = getComputedStyle(grid)
          .gridTemplateColumns.trim()
          .split(/\s+/)
          .map((t) => parseFloat(t))
          .filter((n) => Number.isFinite(n) && n > 0);
        const cards = Array.from(grid.querySelectorAll('.img-card'));
        const row1Top = cards[0] ? Math.round(cards[0].getBoundingClientRect().top) : 0;
        const row1Cards = cards.filter((c) => Math.abs(c.getBoundingClientRect().top - row1Top) <= 4);
        const row1UniqueLefts = new Set(row1Cards.map((c) => Math.round(c.getBoundingClientRect().left))).size;
        const maxTrackDelta =
          tracks.length >= 2 ? Math.max(...tracks) - Math.min(...tracks) : 0;
        const badgeOverflow = cards.some((card) => {
          const cr = card.getBoundingClientRect();
          const br = card.querySelector('.card-badges')?.getBoundingClientRect();
          return br && br.right > cr.right + 1;
        });
        const firstThumbHeight = cards[0]?.querySelector('.card-thumb-wrap')?.getBoundingClientRect().height || 0;
        const firstImgHeight = cards[0]?.querySelector('.card-thumb-img')?.getBoundingClientRect().height || 0;
        const firstPillFontSize = cards[0]?.querySelector('.meta-pill')
          ? parseFloat(getComputedStyle(cards[0].querySelector('.meta-pill')).fontSize)
          : 0;
        return {
          trackCount: tracks.length,
          row1UniqueLefts,
          maxTrackDelta,
          badgeOverflow,
          firstThumbHeight,
          firstImgHeight,
          firstPillFontSize,
          docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          scrollOverflow: scroll.scrollWidth > scroll.clientWidth + 1,
          shellWidth: Math.round(shell.width),
        };
      });

    const spLayout = await spPage.evaluate(() => ({
      isSidePanel: document.body.classList.contains('mode-sidepanel'),
      foundText: document.getElementById('found-text')?.textContent?.trim() || '',
      captureVisible: getComputedStyle(document.getElementById('capture-area-btn')).display !== 'none',
      colsHiddenBelow500: getComputedStyle(document.getElementById('cols-toggle-btn')).display === 'none',
      vscBtnVisible: getComputedStyle(document.getElementById('open-vsc-btn')).display !== 'none',
      manifestDefaultPopup: chrome.runtime.getManifest()?.action?.default_popup ?? null,
    }));
    assert.equal(spLayout.isSidePanel, true);
    assert.equal(spLayout.foundText, 'Found 5 images');
    assert.equal(spLayout.captureVisible, true, 'Capture Area icon must be visible in Side Panel mode');
    assert.equal(spLayout.colsHiddenBelow500, true, 'Grid density toggle must hide below 500px in Side Panel');
    assert.equal(spLayout.vscBtnVisible, true, 'Top-left Video Speed Controller button must be visible in Side Panel');
    assert.equal(spLayout.manifestDefaultPopup, null, 'Manifest action must omit static default_popup for first-click Side Panel / Image UI');

    // Verify Side Panel renders >= 2 columns even at narrow 320px/340px/380px widths with zero overflow & proportional stage height
    for (const narrowW of [320, 340, 380]) {
      await spPage.setViewportSize({ width: narrowW, height: 800 });
      const m = await measureGrid(spPage);
      assert.equal(m.trackCount, 2, `Side Panel at ${narrowW}px must render 2 grid columns, got ${m.trackCount}`);
      assert.equal(m.row1UniqueLefts, 2, `Side Panel at ${narrowW}px must place 2 cards side-by-side in row 1`);
      assert.ok(m.maxTrackDelta <= 1.5, `Side Panel at ${narrowW}px columns must have equal widths (delta=${m.maxTrackDelta})`);
      assert.equal(m.badgeOverflow, false, `Side Panel at ${narrowW}px card badges must never overflow card bounds`);
      assert.equal(m.docOverflow, false, `Side Panel at ${narrowW}px must not overflow document width`);
      assert.equal(m.scrollOverflow, false, `Side Panel at ${narrowW}px must not overflow gallery scroll width`);
      assert.ok(
        m.firstThumbHeight >= 100 && m.firstThumbHeight <= 185,
        `Side Panel at ${narrowW}px thumbnail height should scale proportionally (not bloated 248px), got ${m.firstThumbHeight}`
      );
      assert.ok(
        m.firstImgHeight > 0 && m.firstImgHeight <= m.firstThumbHeight + 1,
        `Side Panel at ${narrowW}px image (${m.firstImgHeight}px) must stay contained within .card-thumb-wrap (${m.firstThumbHeight}px)`
      );
      assert.ok(
        m.firstPillFontSize <= 9.6,
        `Side Panel at ${narrowW}px compact cards must apply 9.5px .meta-pill typography, got ${m.firstPillFontSize}px`
      );
    }

    // Verify rightmost-column (2nd card) download format submenu clamps strictly inside 340px Side Panel, stacks above focused lower row, and handles Shift+Tab/Escape
    await spPage.setViewportSize({ width: 340, height: 800 });
    const rightColCard = spPage.locator('#gallery-grid .img-card').nth(1);
    const rightDlBtn = rightColCard.locator('.card-dl-wrap > button.card-act-btn');
    await rightDlBtn.focus();
    await spPage.keyboard.press('ArrowDown');
    const dlMenuCheck = await spPage.evaluate(() => {
      const shell = document.getElementById('app-shell').getBoundingClientRect();
      const cards = document.querySelectorAll('#gallery-grid .img-card');
      const card = cards[1];
      const lowerCard = cards[3];
      const trigger = card?.querySelector('.card-dl-wrap > button.card-act-btn');
      const menu = card?.querySelector('.card-dl-menu');
      const mr = menu?.getBoundingClientRect();
      const openCardZ = parseInt(getComputedStyle(card).zIndex || '0', 10);
      const lowerCardZ = lowerCard ? parseInt(getComputedStyle(lowerCard).zIndex || '0', 10) : 0;
      return {
        isOpen: card?.querySelector('.card-dl-wrap')?.classList.contains('is-open'),
        ariaExpanded: trigger?.getAttribute('aria-expanded'),
        activeRole: document.activeElement?.getAttribute('role'),
        insideShell: Boolean(mr && mr.left >= shell.left - 1 && mr.right <= shell.right + 1),
        openCardZ,
        lowerCardZ,
      };
    });
    assert.equal(dlMenuCheck.isOpen, true, 'ArrowDown on download button must open card format menu');
    assert.equal(dlMenuCheck.ariaExpanded, 'true', 'Open card format menu must set aria-expanded="true"');
    assert.equal(dlMenuCheck.activeRole, 'menuitem', 'Opening format menu must focus first menuitem');
    assert.equal(dlMenuCheck.insideShell, true, 'Right-column card format menu must clamp inside 340px Side Panel');
    assert.ok(dlMenuCheck.openCardZ >= 20, `Open-menu card z-index (${dlMenuCheck.openCardZ}) must sit strictly above sibling hover/focus cards`);

    // Shift+Tab out of role="menu" must collapse menu cleanly and land back on trigger with aria-expanded="false"
    await spPage.keyboard.press('Shift+Tab');
    const afterShiftTab = await spPage.evaluate(() => {
      const card = document.querySelectorAll('#gallery-grid .img-card')[1];
      const trigger = card?.querySelector('.card-dl-wrap > button.card-act-btn');
      return {
        anyOpen: Boolean(document.querySelector('.card-dl-wrap.is-open')),
        ariaExpanded: trigger?.getAttribute('aria-expanded'),
        focusedTrigger: document.activeElement === trigger,
      };
    });
    assert.equal(afterShiftTab.anyOpen, false, 'Shift+Tab out of card download menu must close it');
    assert.equal(afterShiftTab.ariaExpanded, 'false', 'Closed card download menu must reset aria-expanded="false"');
    assert.equal(afterShiftTab.focusedTrigger, true, 'Shift+Tab from first menuitem must return focus to download button');

    // Re-open and confirm Escape closes cleanly & restores focus to trigger
    await spPage.keyboard.press('ArrowDown');
    await spPage.waitForFunction(() => Boolean(document.querySelector('.card-dl-wrap.is-open')));
    await spPage.keyboard.press('Escape');
    await spPage.waitForFunction(() => !document.querySelector('.card-dl-wrap.is-open'));

    // Verify expanding Side Panel monotonically increases column count: 380(2) -> 600(3) -> 800(4) -> 1000(5) -> 1200(6)
    const spExpandChecks = [
      [380, 2],
      [600, 3],
      [800, 4],
      [1000, 5],
      [1200, 6],
    ];
    let prevSpCols = 0;
    for (const [w, expectedCols] of spExpandChecks) {
      await spPage.setViewportSize({ width: w, height: 800 });
      const m = await measureGrid(spPage);
      assert.equal(m.trackCount, expectedCols, `Expanded Side Panel at ${w}px should render ${expectedCols} columns, got ${m.trackCount}`);
      assert.ok(m.trackCount > prevSpCols, `Column count must strictly increase as Side Panel expands (${prevSpCols} -> ${m.trackCount} at ${w}px)`);
      assert.equal(m.badgeOverflow, false, `Expanded Side Panel at ${w}px must have zero badge overflow`);
      assert.equal(m.scrollOverflow, false, `Expanded Side Panel at ${w}px must have zero horizontal scroll`);
      prevSpCols = m.trackCount;
    }
    await spPage.setViewportSize({ width: 380, height: 800 });

    // Verify first-click action popup toggles cleanly between Side Panel ("") and Image Downloader Popup ("ui/images/images.html?mode=popup")
    const firstClickCheck = await spPage.evaluate(async (tabId) => {
      const send = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
      await send({ type: 'VSC_IMAGE_SET_DISPLAY_MODE', displayInSidePanel: false, tabId, reopenCompact: false });
      const popupWhenOff = await chrome.action.getPopup({});
      await send({ type: 'VSC_IMAGE_SET_DISPLAY_MODE', displayInSidePanel: true, tabId, reopenCompact: false });
      const popupWhenOn = await chrome.action.getPopup({});
      return { popupWhenOff, popupWhenOn };
    }, fixtureTabId);
    assert.match(firstClickCheck.popupWhenOff, /ui\/images\/images\.html\?mode=popup$/);
    assert.equal(firstClickCheck.popupWhenOn, '');

    // Embedded Video Speed Controller quick panel via top-left button -> set 2.0x live -> test canonical 'bottom' edge anchor & zero-offset -> Escape preserves images!
    await spPage.click('#open-vsc-btn');
    await spPage.waitForFunction(() => !document.getElementById('vsc-modal').hidden);
    await spPage.click('#vsc-modal .vsc-preset-btn[data-speed="2"]');
    await page.waitForFunction(
      () => Math.abs(document.getElementById('video1').playbackRate - 2.0) < 0.01,
      null,
      { timeout: 5000 }
    );
    await spPage.waitForFunction(
      () => document.getElementById('vsc-header-speed')?.textContent?.trim() === '2×',
      null,
      { timeout: 5000 }
    );
    // Test canonical edge anchor ('bottom') + zero-offset dot ('#vsc-pos-zero')
    await spPage.click('#vsc-modal .vsc-anchor-btn[data-anchor="bottom"]');
    await spPage.click('#vsc-pos-zero');
    await spPage.waitForFunction(
      () => document.getElementById('vsc-pos-readout')?.textContent?.includes('Bottom · 0,0px'),
      null,
      { timeout: 5000 }
    );
    await spPage.keyboard.press('Escape');
    await spPage.waitForFunction(() => document.getElementById('vsc-modal').hidden === true);
    assert.equal(await spPage.locator('#gallery-grid .img-card').count(), 5, 'Closing Video Speed panel must keep scanned images intact');

    // Verify genuinely Base64-decoded inline SVG was sanitized (including external <defs> <script>)
    const svgSrc = await spPage.evaluate(() => {
      const svgCard = document.querySelector('#gallery-grid .img-card[data-format="SVG"]');
      return svgCard?.dataset.src || '';
    });
    assert.match(svgSrc, /^data:image\/svg\+xml;base64,/i);
    const decodedSvg = Buffer.from(svgSrc.slice(svgSrc.indexOf(',') + 1), 'base64').toString('utf8');
    assert.match(decodedSvg, /<rect\b/i);
    assert.match(decodedSvg, /<circle\b/i);
    assert.doesNotMatch(decodedSvg, /<script/i);
    assert.doesNotMatch(decodedSvg, /\bonload\s*=/i);
    assert.doesNotMatch(decodedSvg, /javascript:/i);

    // Popover Resolution Filtering: Size -> Full HD (1080p+) -> 1 card; HD (720p+) -> 2 cards; At least W=1000 -> 2 cards
    await spPage.click('#tab-size');
    await spPage.click('#menu-size [data-preset="fhd"]');
    assert.equal(await spPage.locator('#gallery-grid .img-card').count(), 1, 'Full HD preset should leave 1 card');

    // Geometry check at 380px Side Panel with active filter labels + Clear button: Sort icon must NEVER overflow shell right edge!
    await spPage.click('#tab-type');
    await spPage.click('#menu-type [data-format="PNG"]');
    await spPage.keyboard.press('Escape');
    await spPage.click('#tab-layout');
    await spPage.click('#menu-layout [data-layout="wide"]');
    const spFilterBounds = await spPage.evaluate(() => {
      const shell = document.getElementById('app-shell').getBoundingClientRect();
      const sortBtn = document.getElementById('tab-sort').getBoundingClientRect();
      return { shellRight: shell.right, sortRight: sortBtn.right };
    });
    assert.ok(
      spFilterBounds.sortRight <= spFilterBounds.shellRight + 1,
      `Sort button (${spFilterBounds.sortRight}) must stay within 380px Side Panel (${spFilterBounds.shellRight})`
    );
    await spPage.click('#clear-filters-btn');

    await spPage.click('#tab-size');
    await spPage.click('#menu-size [data-preset="hd"]');
    assert.equal(await spPage.locator('#gallery-grid .img-card').count(), 2, 'HD preset should leave 2 cards');

    await spPage.click('#tab-size');
    await spPage.fill('#min-width-input', '1000');
    await spPage.waitForFunction(() => document.querySelectorAll('#gallery-grid .img-card').length === 2, null, { timeout: 5000 });
    await spPage.keyboard.press('Escape');

    // Clear filters -> Type -> BMP -> 1 card -> Clear
    await spPage.click('#clear-filters-btn');
    await spPage.click('#tab-type');
    await spPage.click('#menu-type [data-format="BMP"]');
    assert.equal(await spPage.locator('#gallery-grid .img-card').count(), 1, 'BMP type filter should leave 1 card');
    await spPage.click('#clear-filters-btn');

    // Select all -> Top header swaps Found 5 images to Split Download button + .ZIP popover toggle
    await spPage.click('#select-all-btn');
    assert.equal(await spPage.locator('#status-slot').isHidden(), true);
    assert.equal(await spPage.locator('#download-split').isVisible(), true);
    assert.match(await spPage.locator('#download-btn-label').textContent(), /Download 5 img/);

    await spPage.click('#dl-options-toggle');
    await spPage.check('#dlpop-zip');
    await spPage.click('#dlpop-save-btn');
    assert.match(await spPage.locator('#download-btn-label').textContent(), /Download \.ZIP \(5\)/);

    // Narrow 340px Side Panel header geometry check with active 2x badge + Download .ZIP (5) + Deselect all: zero overlap or overflow!
    await spPage.setViewportSize({ width: 340, height: 800 });
    const narrowHeaderBounds = await spPage.evaluate(() => {
      const shell = document.getElementById('app-shell').getBoundingClientRect();
      const left = document.querySelector('.header-left').getBoundingClientRect();
      const right = document.querySelector('.header-right').getBoundingClientRect();
      const selAll = document.getElementById('select-all-btn').getBoundingClientRect();
      return {
        shellRight: shell.right,
        leftRight: left.right,
        selAllRight: selAll.right,
        rightLeft: right.left,
        rightRight: right.right,
      };
    });
    assert.ok(
      narrowHeaderBounds.selAllRight <= narrowHeaderBounds.rightLeft + 1,
      `At 340px Side Panel, Select All (${narrowHeaderBounds.selAllRight}) must not overlap right icons (${narrowHeaderBounds.rightLeft})`
    );
    assert.ok(
      narrowHeaderBounds.rightRight <= narrowHeaderBounds.shellRight + 1,
      `At 340px Side Panel, header-right (${narrowHeaderBounds.rightRight}) must stay inside shell (${narrowHeaderBounds.shellRight})`
    );
    await spPage.setViewportSize({ width: 380, height: 800 });

    // Preferences in Side Panel mode: Images tab + ARIA tablist keyboard nav + Video Speed Settings tab
    await spPage.click('#open-prefs-btn');
    await spPage.waitForFunction(() => !document.getElementById('prefs-modal').hidden);
    const spPrefsState = await spPage.evaluate(() => ({
      sidePanelChecked: document.getElementById('pref-sidepanel').checked,
      biggerHidden: document.getElementById('pref-bigger-card').hidden,
      specifyDlChecked: document.getElementById('pref-specify-dl').checked,
      subfolder: document.getElementById('pref-subfolder').value,
      fileNameMode: document.getElementById('pref-filename-mode').value,
      customRowHidden: document.getElementById('pref-custom-name-row').hidden,
      customName: document.getElementById('pref-custom-name').value,
      convertSrc: document.getElementById('pref-convert-src').value,
      convertDst: document.getElementById('pref-convert-dst').value,
      convertDstHidden: document.getElementById('pref-convert-dst').hidden,
      skipManyWarn: document.getElementById('pref-skip-many-warn').checked,
      allFrames: document.getElementById('pref-all-frames').checked,
      hotkeyText: document.getElementById('pref-hotkey-btn').textContent.trim(),
    }));
    assert.equal(spPrefsState.sidePanelChecked, true);
    assert.equal(spPrefsState.biggerHidden, true, 'Bigger layout must be hidden when Display in Side Panel is checked');
    assert.equal(spPrefsState.specifyDlChecked, true, 'Specify Download Options must be checked by default');
    assert.equal(spPrefsState.subfolder, '', 'Subfolder Name must be empty by default');
    assert.equal(spPrefsState.fileNameMode, 'CUSTOM_NAME', 'File name mode must default to Custom Name');
    assert.equal(spPrefsState.customRowHidden, false, 'Custom Name input row must be visible by default');
    assert.equal(spPrefsState.customName, 'MHS', 'Custom Name must default to MHS');
    assert.equal(spPrefsState.convertSrc, 'ALL', 'Convert source must default to All images');
    assert.equal(spPrefsState.convertDst, 'png', 'Convert target must default to PNG');
    assert.equal(spPrefsState.convertDstHidden, false, 'Convert target dropdown must be visible by default');
    assert.equal(spPrefsState.skipManyWarn, false, 'Do not show many files warning must default to unchecked');
    assert.equal(spPrefsState.allFrames, false, 'Search in all frames must default to unchecked');
    assert.ok(spPrefsState.hotkeyText.length > 0);

    // Verify ARIA tablist ArrowRight switches & focuses Video Speed tab
    await spPage.locator('#prefs-tab-images').focus();
    await spPage.keyboard.press('ArrowRight');
    await spPage.waitForFunction(
      () =>
        !document.getElementById('prefs-panel-vsc').hidden &&
        document.getElementById('prefs-panel-images').hidden &&
        document.activeElement?.id === 'prefs-tab-vsc'
    );

    // Verify .vsc-sc-key does NOT trap Tab (WCAG 2.1.2)
    const firstKeyInput = spPage.locator('#vsc-pref-shortcuts-list .vsc-sc-key').first();
    await firstKeyInput.focus();
    await spPage.keyboard.press('Tab');
    const escapedShortcutInput = await spPage.evaluate(
      () => !document.activeElement?.classList?.contains('vsc-sc-key')
    );
    assert.equal(escapedShortcutInput, true, 'Tab inside shortcut input must move focus cleanly out of the input');

    // Test fail-closed empty opacity & malformed speed ("2abc") & invalid regex
    await spPage.fill('#vsc-pref-opacity', '');
    await spPage.click('#prefs-save-btn');
    await spPage.waitForFunction(
      () => !document.getElementById('vsc-pref-rules-error').hidden && !document.getElementById('prefs-modal').hidden
    );
    await spPage.fill('#vsc-pref-opacity', '0.65');

    await spPage.fill('#vsc-pref-rules-list .vsc-rule-pattern >> nth=0', '/[bad-regex/');
    await spPage.click('#prefs-save-btn');
    await spPage.waitForFunction(
      () => !document.getElementById('vsc-pref-rules-error').hidden && !document.getElementById('prefs-modal').hidden
    );

    // Fix rule, save controllerOpacity = 0.65, and verify live propagation to video tab
    await spPage.fill('#vsc-pref-rules-list .vsc-rule-pattern >> nth=0', 'imgur.com');
    await spPage.click('#prefs-save-btn');
    await spPage.waitForFunction(() => document.getElementById('prefs-modal').hidden === true);
    await page.waitForFunction(() => {
      const ctrl = document.querySelector('vsc-controller')?.shadowRoot?.querySelector('#controller');
      return ctrl?.style.getPropertyValue('--vsc-opacity') === '0.65';
    });

    // Verify staged Restore Video Defaults + Cancel does NOT wipe saved controllerOpacity (0.65)!
    await spPage.click('#open-prefs-btn');
    await spPage.waitForFunction(() => !document.getElementById('prefs-modal').hidden);
    await spPage.click('#prefs-tab-vsc');
    await spPage.click('#vsc-pref-restore-defaults');
    assert.equal(await spPage.inputValue('#vsc-pref-opacity'), '0.3', 'Restore should stage 0.3 in form');
    await spPage.click('#prefs-cancel-btn');
    const afterCancelOpacity = await spPage.evaluate(
      () => new Promise((r) => chrome.storage.sync.get({ controllerOpacity: 0 }, (s) => r(s.controllerOpacity)))
    );
    assert.equal(afterCancelOpacity, 0.65, 'Canceling staged Restore Video Defaults must NOT mutate chrome.storage.sync');

    // Verify crisp card action icons & WCAG >=24px checkbox hit target in 380px 2-col Side Panel (no UA button squash!)
    const spCardIconSizes = await spPage.evaluate(() => {
      const card = document.querySelector('#gallery-grid .img-card');
      const cardRect = card?.getBoundingClientRect();
      const actionsRect = card?.querySelector('.card-actions')?.getBoundingClientRect();
      const checkWrap = card?.querySelector('.card-check-wrap')?.getBoundingClientRect();
      const cb = card?.querySelector('.card-checkbox')?.getBoundingClientRect();
      const btn = card?.querySelector('.card-act-btn')?.getBoundingClientRect();
      const svg = card?.querySelector('.card-act-btn svg')?.getBoundingClientRect();
      return {
        checkWrapW: checkWrap?.width || 0,
        checkWrapH: checkWrap?.height || 0,
        cbW: cb?.width || 0,
        btnW: btn?.width || 0,
        svgW: svg?.width || 0,
        svgH: svg?.height || 0,
        actionsInsideCard: Boolean(cardRect && actionsRect && actionsRect.right <= cardRect.right + 1),
      };
    });
    assert.ok(spCardIconSizes.checkWrapW >= 23.5 && spCardIconSizes.checkWrapH >= 23.5, `Checkbox hit target must be >= 24x24px, got ${spCardIconSizes.checkWrapW}x${spCardIconSizes.checkWrapH}`);
    assert.ok(spCardIconSizes.cbW >= 16.5, `Side Panel 2-col card checkbox should be >= 17px, got ${spCardIconSizes.cbW}`);
    assert.ok(spCardIconSizes.btnW >= 25.5, `Side Panel 2-col card action button should be >= 26px, got ${spCardIconSizes.btnW}`);
    assert.ok(spCardIconSizes.svgW >= 16.5 && spCardIconSizes.svgH >= 16.5, `Side Panel 2-col card SVG icon must not be squashed, got ${spCardIconSizes.svgW}x${spCardIconSizes.svgH}`);
    assert.equal(spCardIconSizes.actionsInsideCard, true, 'Side Panel 2-col card actions must fit strictly inside card bounds');

    // Open Image Studio from URL popover -> verify preview image, Quick Download buttons & Color Palette fit strictly inside modal!
    await spPage.click('#tab-url');
    await spPage.click('#open-studio-btn');
    await spPage.waitForFunction(
      () => {
        const img = document.getElementById('studio-preview-img');
        return (
          !document.getElementById('studio-modal').hidden &&
          img?.complete &&
          img.naturalWidth > 0 &&
          document.querySelectorAll('#studio-palette .swatch-btn').length >= 1
        );
      },
      null,
      { timeout: 8000 }
    );
    const spStudioBounds = await spPage.evaluate(() => {
      // Simulate wide 20-thumb filmstrip to confirm grid-template-columns: minmax(0, 1fr) never blows out width!
      const strip = document.getElementById('studio-filmstrip');
      const sampleThumb = strip.firstElementChild;
      if (sampleThumb) {
        for (let i = 0; i < 16; i++) strip.appendChild(sampleThumb.cloneNode(true));
      }
      const shell = document.querySelector('.studio-shell').getBoundingClientRect();
      const body = document.querySelector('.studio-body').getBoundingClientRect();
      const stage = document.querySelector('.studio-stage').getBoundingClientRect();
      const img = document.getElementById('studio-preview-img').getBoundingClientRect();
      const dlIds = ['studio-dl-orig', 'studio-dl-png', 'studio-dl-jpg', 'studio-dl-webp', 'studio-copy-png', 'studio-open-tab'];
      const dlOutside = dlIds.some((id) => {
        const r = document.getElementById(id).getBoundingClientRect();
        return r.left < shell.left - 1 || r.right > shell.right + 1 || r.width < 40;
      });
      const swatchOutside = Array.from(document.querySelectorAll('#studio-palette .swatch-btn')).some((s) => {
        const r = s.getBoundingClientRect();
        return r.left < shell.left - 1 || r.right > shell.right + 1;
      });
      return {
        shellWidth: shell.width,
        bodyWidth: body.width,
        filmstripScrollW: strip.scrollWidth,
        imgW: img.width,
        imgH: img.height,
        imgInsideStage:
          img.left >= stage.left - 1 &&
          img.right <= stage.right + 1 &&
          img.top >= stage.top - 1 &&
          img.bottom <= stage.bottom + 1,
        imgInsideShell: img.left >= shell.left - 1 && img.right <= shell.right + 1,
        dlOutside,
        swatchOutside,
      };
    });
    assert.ok(spStudioBounds.filmstripScrollW > spStudioBounds.shellWidth, 'Test should exercise overflowing filmstrip');
    assert.ok(spStudioBounds.bodyWidth <= spStudioBounds.shellWidth + 1, `Studio body (${spStudioBounds.bodyWidth}) must not overflow shell (${spStudioBounds.shellWidth})`);
    assert.ok(spStudioBounds.imgW >= 40 && spStudioBounds.imgH >= 40, `Studio preview image must render visibly, got ${spStudioBounds.imgW}x${spStudioBounds.imgH}`);
    assert.equal(spStudioBounds.imgInsideStage, true, 'Studio preview image must sit inside .studio-stage');
    assert.equal(spStudioBounds.imgInsideShell, true, 'Studio preview image must sit inside .studio-shell');
    assert.equal(spStudioBounds.dlOutside, false, 'All 6 Quick Download buttons (Original/PNG/JPG/WebP/Copy/Open) must stay inside Studio modal');
    assert.equal(spStudioBounds.swatchOutside, false, 'All Color Palette swatches must stay inside Studio modal');
    await spPage.keyboard.press('Escape');
    await spPage.waitForFunction(() => document.getElementById('studio-modal').hidden === true);
    await spPage.close();

    // 11B. Non-Side-Panel Popup View (500x600 normal <-> 800x600 Bigger layout live resize + SSRF / allowlist checks)
    const popImgPage = await context.newPage();
    await popImgPage.setViewportSize({ width: 900, height: 700 });
    popImgPage.on('pageerror', (err) => errors.push(`popup-images pageerror: ${err.message}`));
    popImgPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`popup-images console.error: ${msg.text()}`);
    });
    await popImgPage.goto(`chrome-extension://${extId}/ui/images/images.html?mode=popup&tabId=${fixtureTabId}`, {
      waitUntil: 'domcontentloaded',
    });
    await popImgPage.waitForFunction(
      () => document.querySelectorAll('#gallery-grid .img-card').length === 5,
      null,
      { timeout: 10000 }
    );

    const popupModeMetrics = await popImgPage.evaluate(() => {
      const grid = document.getElementById('gallery-grid');
      const scroll = document.getElementById('gallery-scroll');
      const cards = Array.from(document.querySelectorAll('#gallery-grid .img-card'));
      const firstWrap = cards[0]?.querySelector('.card-thumb-wrap');
      const firstImg = cards[0]?.querySelector('.card-thumb-img');
      const badgeOverflow = cards.some((card) => {
        const cr = card.getBoundingClientRect();
        const br = card.querySelector('.card-badges')?.getBoundingClientRect();
        return br && br.right > cr.right + 1;
      });
      return {
        isPopup: document.body.classList.contains('mode-popup'),
        width: document.getElementById('app-shell').getBoundingClientRect().width,
        captureHidden: getComputedStyle(document.getElementById('capture-area-btn')).display === 'none',
        colsVisible: getComputedStyle(document.getElementById('cols-toggle-btn')).display !== 'none',
        vscBtnVisible: getComputedStyle(document.getElementById('open-vsc-btn')).display !== 'none',
        backBtnExists: Boolean(document.getElementById('back-to-vsc-btn')),
        gridGap: getComputedStyle(grid).gap,
        scrollPad: getComputedStyle(scroll).paddingTop,
        wrapMarginLeft: firstWrap ? getComputedStyle(firstWrap).marginLeft : '',
        wrapHasChecker: Boolean(firstWrap?.classList.contains('checkerboard')),
        imgHasChecker: Boolean(firstImg?.classList.contains('checkerboard')),
        badgeOverflow,
      };
    });
    assert.equal(popupModeMetrics.isPopup, true);
    assert.equal(popupModeMetrics.width, 500, 'Non-Side-Panel normal popup should be 500px wide');
    assert.equal(popupModeMetrics.captureHidden, true, 'Capture Area should be hidden in popup mode');
    assert.equal(popupModeMetrics.colsVisible, true, '1/2-col toggle should be visible in popup mode');
    assert.equal(popupModeMetrics.vscBtnVisible, true, 'Top-left Video Speed button must be visible in popup mode');
    assert.equal(popupModeMetrics.backBtnExists, false, 'Old #back-to-vsc-btn should be replaced by #open-vsc-btn');
    assert.equal(popupModeMetrics.gridGap, '4px', 'Image grid gap should be tight 4px');
    assert.equal(popupModeMetrics.scrollPad, '4px', 'Gallery outer padding should be compact 4px');
    assert.equal(popupModeMetrics.wrapMarginLeft, '3px', 'Thumbnail horizontal padding/margin should be minimal 3px');
    assert.equal(popupModeMetrics.wrapHasChecker, false, 'Checkerboard must NOT fill empty margins of .card-thumb-wrap');
    assert.equal(popupModeMetrics.imgHasChecker, true, 'Checkerboard should apply strictly behind .card-thumb-img');
    assert.equal(popupModeMetrics.badgeOverflow, false, 'Card top-right badges must not overflow 500px 2-column cards');

    // Hovering a compact 2-col card fades top-right badges cleanly and renders enlarged crisp action icons
    await popImgPage.locator('#gallery-grid .img-card').first().hover();
    await popImgPage.waitForFunction(() => {
      const badges = document.querySelector('#gallery-grid .img-card .card-badges');
      return badges && parseFloat(getComputedStyle(badges).opacity) <= 0.15;
    });
    const popupIconSizes = await popImgPage.evaluate(() => {
      const card = document.querySelector('#gallery-grid .img-card');
      const cb = card?.querySelector('.card-checkbox')?.getBoundingClientRect();
      const btn = card?.querySelector('.card-act-btn')?.getBoundingClientRect();
      const svg = card?.querySelector('.card-act-btn svg')?.getBoundingClientRect();
      return { cbW: cb?.width || 0, btnW: btn?.width || 0, svgW: svg?.width || 0 };
    });
    assert.ok(popupIconSizes.cbW >= 16.5, `Popup 2-col checkbox should be >= 17px, got ${popupIconSizes.cbW}`);
    assert.ok(popupIconSizes.btnW >= 25.5, `Popup 2-col card button should be >= 26px, got ${popupIconSizes.btnW}`);
    assert.ok(popupIconSizes.svgW >= 16.5, `Popup 2-col card SVG icon should be >= 17px, got ${popupIconSizes.svgW}`);

    // Open Image Studio inside 500x600 Popup mode and verify preview image + Quick Download + Palette fit strictly inside modal!
    await popImgPage.locator('#gallery-grid .img-card').first().locator('button[title="Inspect in Image Studio"]').click();
    await popImgPage.waitForFunction(
      () => {
        const img = document.getElementById('studio-preview-img');
        return !document.getElementById('studio-modal').hidden && img?.complete && img.naturalWidth > 0;
      },
      null,
      { timeout: 8000 }
    );
    const popupStudioBounds = await popImgPage.evaluate(() => {
      const shell = document.querySelector('.studio-shell').getBoundingClientRect();
      const img = document.getElementById('studio-preview-img').getBoundingClientRect();
      const pngBtn = document.getElementById('studio-dl-png').getBoundingClientRect();
      const webpBtn = document.getElementById('studio-dl-webp').getBoundingClientRect();
      return {
        imgVisible: img.width >= 40 && img.height >= 40 && img.left >= shell.left && img.right <= shell.right,
        rightColInside: pngBtn.right <= shell.right + 1 && webpBtn.right <= shell.right + 1,
      };
    });
    assert.equal(popupStudioBounds.imgVisible, true, 'Studio preview image must be visible and centered in 500x600 Popup');
    assert.equal(popupStudioBounds.rightColInside, true, 'Quick Download right column (PNG/WebP) must fit inside 500x600 Popup Studio');
    await popImgPage.keyboard.press('Escape');
    await popImgPage.waitForFunction(() => document.getElementById('studio-modal').hidden === true);

    // Verify 500px Popup starts at 2 columns, Compact density toggle expands to 3 cols & compacts thumbnail height (never 1 col), and resets cleanly
    const popupColsDefault = await measureGrid(popImgPage);
    assert.equal(popupColsDefault.trackCount, 2, `500px Popup default should be 2 columns, got ${popupColsDefault.trackCount}`);
    await popImgPage.click('#cols-toggle-btn');
    const popupColsDense = await measureGrid(popImgPage);
    assert.equal(popupColsDense.trackCount, 3, `500px Popup compact density should expand to 3 columns, got ${popupColsDense.trackCount}`);
    assert.ok(
      popupColsDense.firstThumbHeight < popupColsDefault.firstThumbHeight,
      `Compact density in 500px Popup must compact thumbnail height (${popupColsDense.firstThumbHeight} < ${popupColsDefault.firstThumbHeight})`
    );
    assert.equal(popupColsDense.badgeOverflow, false, '500px Popup 3-col compact cards must have zero badge overflow');
    await popImgPage.click('#cols-toggle-btn');
    assert.equal((await measureGrid(popImgPage)).trackCount, 2, 'Toggling density off returns 500px Popup to 2 columns');

    // Open Preferences -> uncheck Display in Side Panel -> Bigger layout appears & live-resizes 500px (2 cols) -> 800px (4 cols) -> Cancel reverts to 500px (2 cols)
    await popImgPage.click('#open-prefs-btn');
    await popImgPage.uncheck('#pref-sidepanel');
    assert.equal(await popImgPage.locator('#pref-bigger-card').isVisible(), true);
    await popImgPage.check('#pref-bigger');
    const biggerMetrics = await measureGrid(popImgPage);
    assert.equal(biggerMetrics.shellWidth, 800, 'Bigger layout should live-resize popup shell to 800px');
    assert.equal(biggerMetrics.trackCount, 4, `800px Bigger layout should automatically expand to 4 columns, got ${biggerMetrics.trackCount}`);
    assert.equal(biggerMetrics.badgeOverflow, false, '800px 4-col cards must have zero badge overflow');
    await popImgPage.click('#prefs-cancel-btn');
    const revertedMetrics = await measureGrid(popImgPage);
    assert.equal(revertedMetrics.shellWidth, 500, 'Canceling Preferences must revert Bigger layout preview back to 500px');
    assert.equal(revertedMetrics.trackCount, 2, 'Reverted 500px popup must restore 2 columns');

    // Legacy twoCols: false persisted in storage MUST STILL render >= 2 columns on reload (never 1 column)
    await popImgPage.evaluate(async () => {
      const cur = await chrome.storage.local.get('vscImageDownloaderPrefsV2');
      await chrome.storage.local.set({
        vscImageDownloaderPrefsV2: { ...(cur.vscImageDownloaderPrefsV2 || {}), twoCols: false, denseGrid: false },
      });
    });
    await popImgPage.reload({ waitUntil: 'domcontentloaded' });
    await popImgPage.waitForFunction(() => document.querySelectorAll('#gallery-grid .img-card').length === 5, null, { timeout: 10000 });
    assert.equal((await measureGrid(popImgPage)).trackCount, 2, 'Legacy twoCols:false must never collapse gallery to 1 column');

    // Full Tab mode (mode=tab) monotonic scaling across wide desktop viewports (900 -> 1280 -> 1600px)
    const tabImgPage = await context.newPage();
    tabImgPage.on('pageerror', (err) => errors.push(`tab-images pageerror: ${err.message}`));
    tabImgPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`tab-images console.error: ${msg.text()}`);
    });
    await tabImgPage.setViewportSize({ width: 900, height: 800 });
    await tabImgPage.goto(`chrome-extension://${extId}/ui/images/images.html?mode=tab&tabId=${fixtureTabId}`, {
      waitUntil: 'domcontentloaded',
    });
    await tabImgPage.waitForFunction(() => document.querySelectorAll('#gallery-grid .img-card').length === 5, null, { timeout: 10000 });
    const tab900 = await measureGrid(tabImgPage);
    await tabImgPage.setViewportSize({ width: 1280, height: 800 });
    const tab1280 = await measureGrid(tabImgPage);
    await tabImgPage.setViewportSize({ width: 1600, height: 900 });
    const tab1600 = await measureGrid(tabImgPage);
    assert.ok(tab900.trackCount >= 4, `Full Tab 900px should have >= 4 columns, got ${tab900.trackCount}`);
    assert.ok(tab1280.trackCount > tab900.trackCount, `Full Tab 1280px (${tab1280.trackCount}) must have more columns than 900px (${tab900.trackCount})`);
    assert.ok(tab1600.trackCount > tab1280.trackCount, `Full Tab 1600px (${tab1600.trackCount}) must have more columns than 1280px (${tab1280.trackCount})`);
    assert.equal(tab1600.scrollOverflow, false, 'Full Tab 1600px must have zero horizontal overflow');
    await tabImgPage.close();

    // Verify SSRF blocking, fake Content-Type rejection, exact binary header probing, blob-only downloads,
    // and cross-world MAIN privacy isolation
    const ssrfProbe = await popImgPage.evaluate(async ({ origin, tabId }) => {
      const send = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
      const sameOrigin = await send({ type: 'VSC_IMAGE_FETCH_BYTES', url: `${origin}/img/hero-fhd.png`, tabId });
      const exactProbe = await send({ type: 'VSC_IMAGE_PROBE_HEAD', url: `${origin}/img/hero-fhd.png`, tabId, needDims: true });
      const fakeHtmlPng = await send({ type: 'VSC_IMAGE_FETCH_BYTES', url: `${origin}/img/fake-html.png`, tabId });
      const crossPort = await send({ type: 'VSC_IMAGE_FETCH_BYTES', url: 'http://127.0.0.1:9/secret.png', tabId });
      const cloudMeta = await send({ type: 'VSC_IMAGE_FETCH_BYTES', url: 'http://169.254.169.254/latest/meta-data/', tabId });
      const badChromeUrl = await send({ type: 'VSC_IMAGE_OPEN_CHROME_URL', url: 'chrome://flags' });
      const directHttpDl = await send({ type: 'VSC_IMAGE_DOWNLOAD', url: `${origin}/img/hero-fhd.png`, filename: 'hero.png', tabId });
      return {
        sameOriginOk: Boolean(sameOrigin?.ok),
        sameOriginStartsPng: Boolean(sameOrigin?.base64?.startsWith('iVBORw0KGgo')),
        exactProbeOk: Boolean(exactProbe?.ok),
        exactProbeWidth: exactProbe?.width || 0,
        exactProbeHeight: exactProbe?.height || 0,
        exactProbeDimsExact: Boolean(exactProbe?.dimsExact),
        exactProbeSizeExact: Boolean(exactProbe?.sizeExact),
        exactProbeFormat: exactProbe?.detectedFormat || '',
        fakeHtmlPngOk: Boolean(fakeHtmlPng?.ok),
        crossPortOk: Boolean(crossPort?.ok),
        cloudMetaOk: Boolean(cloudMeta?.ok),
        badChromeUrlOk: Boolean(badChromeUrl?.ok),
        directHttpDlOk: Boolean(directHttpDl?.ok),
        directHttpDlRequireBlob: Boolean(directHttpDl?.requireBlobFetch),
      };
    }, { origin: baseUrl, tabId: fixtureTabId });
    assert.equal(ssrfProbe.sameOriginOk, true);
    assert.equal(ssrfProbe.sameOriginStartsPng, true);
    assert.equal(ssrfProbe.exactProbeOk, true);
    assert.equal(ssrfProbe.exactProbeWidth, 1920, 'Single-request header probe must return exact 1920px width');
    assert.equal(ssrfProbe.exactProbeHeight, 1080, 'Single-request header probe must return exact 1080px height');
    assert.equal(ssrfProbe.exactProbeDimsExact, true);
    assert.equal(ssrfProbe.exactProbeSizeExact, true);
    assert.equal(ssrfProbe.exactProbeFormat, 'PNG');
    assert.equal(ssrfProbe.fakeHtmlPngOk, false);
    assert.equal(ssrfProbe.crossPortOk, false);
    assert.equal(ssrfProbe.cloudMetaOk, false);
    assert.equal(ssrfProbe.badChromeUrlOk, false, 'Arbitrary chrome:// URLs must be rejected by allowlist');
    assert.equal(ssrfProbe.directHttpDlOk, false, 'VSC_IMAGE_DOWNLOAD must reject raw http(s) URLs');
    assert.equal(ssrfProbe.directHttpDlRequireBlob, true);

    // Verify MAIN-world privacy isolation on the webpage (no Symbol.for handle exposure AND zero VSC_SCRAPER_* leak!)
    const mainWorldPrivacy = await page.evaluate(() => ({
      hasGlobalSymbol: Boolean(window[Symbol.for('vsc.extension.instance')]),
      leakedScraperMsgs: window.__leakedScraperMsgs || [],
    }));
    assert.equal(mainWorldPrivacy.hasGlobalSymbol, false, 'MAIN world must never expose extension instance via Symbol.for');
    assert.deepEqual(mainWorldPrivacy.leakedScraperMsgs, [], 'VSC_SCRAPER_* messages must NEVER leak into MAIN world');

    await popImgPage.close();
    await page.close();

    assert.deepEqual(errors, [], `Unexpected console/page errors: ${errors.join('; ')}`);
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const { server, baseUrl } = await startFixtureServer();
  try {
    for (const spec of BROWSERS) {
      const start = performance.now();
      process.stdout.write(`Running E2E suite on ${spec.name}... `);
      await runBrowserSuite(spec, baseUrl);
      const ms = (performance.now() - start).toFixed(0);
      console.log(`PASS (${ms}ms)`);
    }
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
