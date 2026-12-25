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
import { parseImageHeaderDimensions } from '../src/images/url-safety.js';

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
  const relaySmallPng = buildSolidPngBuffer(360, 480, [100, 116, 139]);
  const relayFullPng = buildSolidPngBuffer(1200, 1600, [16, 185, 129]);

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
      // Served as application/octet-stream (common on CDNs) to exercise pass-through MIME normalization end-to-end
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bgPng.length });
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
    if (req.url?.startsWith('/img/octet-hero.png')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fhdPng.length });
      res.end(req.method === 'HEAD' ? undefined : fhdPng);
      return;
    }
    if (req.url?.startsWith('/v/s1080x1080/950477136_18399126436163499_n.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': relaySmallPng.length, 'Accept-Ranges': 'bytes' });
      res.end(req.method === 'HEAD' ? undefined : relaySmallPng);
      return;
    }
    if (req.url?.startsWith('/v/950477136_18399126436163499_n.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': relayFullPng.length, 'Accept-Ranges': 'bytes' });
      res.end(req.method === 'HEAD' ? undefined : relayFullPng);
      return;
    }
    if (req.url?.startsWith('/no-video')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>No Video Page</title></head><body><main><h1>Article</h1><p>Zero video initially.</p></main></body></html>');
      return;
    }
    if (req.url?.startsWith('/gallery-hover')) {
      const evilSvgB64 = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="160" viewBox="0 0 200 160">' +
        '<script>window.__svgPwn=true;</script>' +
        '<rect x="0" y="0" width="200" height="160" fill="#2563eb" onload="alert(1)"/>' +
        '</svg>',
        'utf8'
      ).toString('base64');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Hover Quick Download Fixture</title>
  <style>
    body { margin: 0; padding: 32px; background: #0f1115; color: #f3f4f6; font-family: system-ui, sans-serif; }
    .grid { display: flex; flex-wrap: wrap; gap: 24px; align-items: flex-start; }
    .ig-card { position: relative; width: 320px; height: 240px; overflow: hidden; border-radius: 8px; }
    .ig-card img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .ig-card ._aagw { position: absolute; inset: 0; z-index: 2; background: transparent; }
    .fb-link { display: block; width: 320px; height: 220px; border-radius: 8px; overflow: hidden; text-decoration: none; }
    .fb-link img { width: 100%; height: 100%; object-fit: cover; display: block; pointer-events: none; }
    .bg-card { width: 260px; height: 200px; border-radius: 8px; background-image: url("/img/bg-banner.png"); background-size: cover; }
    #bmp-photo { width: 180px; height: 180px; display: block; border-radius: 8px; }
    #svg-photo { width: 200px; height: 160px; display: block; border-radius: 8px; }
    #relay-photo { width: 180px; height: 240px; display: block; border-radius: 8px; object-fit: cover; }
    #tiny-avatar { width: 44px; height: 44px; border-radius: 999px; display: block; }
  </style>
</head>
<body>
  <script type="application/json" data-sjs>
    {"relay_photo":{"image_versions2":{"candidates":[{"width":360,"height":480,"url":"http:\/\/${req.headers.host}\/v\/s1080x1080\/950477136_18399126436163499_n.png"},{"width":1200,"height":1600,"url":"http:\/\/${req.headers.host}\/v\/950477136_18399126436163499_n.png"}]}}}
  </script>
  <div id="blank-corner" style="height:24px;margin-bottom:16px;">Blank Header</div>
  <div class="grid">
    <div id="ig-card" class="ig-card">
      <img id="ig-photo" src="/img/hero-fhd.png" alt="Instagram Shielded Photo" />
      <div class="_aagw"></div>
    </div>
    <a id="fb-link" class="fb-link" href="#should-not-navigate">
      <img id="fb-photo" src="/img/scene-hd.png" alt="Facebook Linked Photo" />
    </a>
    <div id="bg-card" class="bg-card" title="CSS Background Photo"></div>
    <img id="bmp-photo" src="/img/thumb-small.bmp" alt="Solid Green BMP" />
    <img id="svg-photo" src="data:image/svg+xml;base64,${evilSvgB64}" alt="Malicious SVG" />
    <img id="relay-photo" src="/v/s1080x1080/950477136_18399126436163499_n.png" alt="Relay Full-Res Upgraded Photo" />
    <img id="tiny-avatar" src="/img/hero-fhd.png" alt="Small Avatar" />
  </div>
</body>
</html>`);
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

function readFirstPngPixelRgb(buf) {
  assert.deepEqual(Array.from(buf.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const idatParts = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > buf.length) break;
    if (type === 'IDAT') idatParts.push(buf.subarray(dataStart, dataEnd));
    off = dataEnd + 4;
  }
  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  // Byte 0 is row-0 filter byte; for pixel (0,0) on row 0 all PNG filters have zero left/up predictors
  return [inflated[1], inflated[2], inflated[3]];
}

const UUID_FILENAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[^.]+)?$/i;
const RM_RETRY_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };

function isTempDownloadEntry(rel) {
  const leaf = rel.split(/[\\/]/).pop() || '';
  return (
    leaf.endsWith('.crdownload') ||
    leaf.endsWith('.tmp') ||
    leaf.startsWith('.com.google.Chrome.') ||
    leaf.startsWith('.org.chromium.Chromium.')
  );
}

async function listDiskFiles(dir) {
  const entries = await fs.readdir(dir, { recursive: true });
  const files = [];
  for (const rel of entries) {
    const full = path.join(dir, rel);
    const st = await fs.stat(full).catch(() => null);
    if (st?.isFile() && !isTempDownloadEntry(rel)) {
      files.push(rel.replace(/\\/g, '/'));
    }
  }
  return files.sort();
}

async function clearDirContentsSafe(dir, context = null, extId = '') {
  // Wait for Chromium's DownloadManager (including Windows NTFS QuarantineFile / Zone.Identifier ADS write)
  // to finish transitioning all in_progress downloads to complete BEFORE unlinking files from disk!
  if (context && extId) {
    const drainDeadline = Date.now() + 4000;
    while (Date.now() < drainDeadline) {
      const liveSw = context.serviceWorkers().find((w) => w.url().includes(extId));
      if (!liveSw) break;
      const inProgress = await liveSw
        .evaluate(async () => {
          const items = await chrome.downloads.search({ state: 'in_progress' });
          return items.length;
        })
        .catch(() => 0);
      if (inProgress === 0) break;
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  const entries = await fs.readdir(dir);
  await Promise.all(entries.map((entry) => fs.rm(path.join(dir, entry), RM_RETRY_OPTS)));
  // On Windows NTFS, a recently closed download handle can keep a file DELETE_PENDING briefly
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const remaining = await fs.readdir(dir).catch(() => []);
    if (remaining.length === 0) break;
    await new Promise((r) => setTimeout(r, 40));
  }
}

async function waitForDiskFiles(dir, expectedCount, { timeoutMs = 10000, page = null, label = '' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const files = await listDiskFiles(dir);
    if (files.length >= expectedCount) {
      const rawEntries = await fs.readdir(dir, { recursive: true });
      const hasInFlight = rawEntries.some((e) => isTempDownloadEntry(e));
      if (!hasInFlight) {
        const stats = await Promise.all(files.map((f) => fs.stat(path.join(dir, f)).catch(() => null)));
        if (stats.every((st) => st && st.size > 0)) return files;
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  const remaining = await fs.readdir(dir, { recursive: true }).catch(() => []);
  const details = await Promise.all(
    remaining.map(async (rel) => {
      try {
        const st = await fs.stat(path.join(dir, rel));
        return `${rel}(${st.isFile() ? st.size : 'dir'})`;
      } catch (err) {
        return `${rel}(ERR:${err?.code || 'unknown'})`;
      }
    })
  );
  const toast = page ? await page.evaluate(() => document.getElementById('toast')?.textContent?.trim() || '').catch(() => '') : '';
  throw new Error(
    `Timed out waiting for ${expectedCount} completed download(s)${label ? ` [${label}]` : ''}. ` +
      `Entries: ${JSON.stringify(details)}${toast ? `; toast="${toast}"` : ''}`
  );
}

function inspectZipArchiveEntries(buf) {
  // Locate End of Central Directory (0x06054b50) from end of buffer
  const minEocd = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP archive missing End of Central Directory (EOCD) record');
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  assert.ok(cdOffset + cdSize <= eocdOffset, 'ZIP Central Directory bounds exceed EOCD offset');

  const entries = [];
  let ptr = cdOffset;
  for (let idx = 0; idx < entryCount; idx++) {
    assert.ok(ptr + 46 <= buf.length, 'Truncated ZIP Central Directory entry');
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50, 'Invalid ZIP Central Directory header signature');
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const lfhOffset = buf.readUInt32LE(ptr + 42);
    assert.ok(ptr + 46 + nameLen <= buf.length, 'Truncated ZIP entry filename');
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');

    // Cross-check Local File Header & payload magic bytes
    assert.ok(lfhOffset + 30 <= buf.length, `Truncated LFH for ${name}`);
    assert.equal(buf.readUInt32LE(lfhOffset), 0x04034b50, `Invalid LFH signature for ${name}`);
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);
    const payloadStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    assert.ok(compSize > 0 && uncompSize > 0, `Empty ZIP payload for ${name}`);
    assert.ok(payloadStart + compSize <= buf.length, `Truncated ZIP payload for ${name}`);
    const payloadHead = Array.from(buf.subarray(payloadStart, payloadStart + 8));
    entries.push({ name, compSize, uncompSize, payloadHead });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function createRivalDownloadsExtensionDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsc-e2e-rival-'));
  try {
    await fs.writeFile(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'E2ERivalDownloadsListener',
        version: '1.0.0',
        permissions: ['downloads'],
        background: { service_worker: 'bg.js' },
      })
    );
    // Actively suggest item.filename (not empty suggest()) and log every intercepted download
    // so any regression back to chrome.downloads.download({ url: blobUrl, filename }) clobbers to a UUID and fails!
    await fs.writeFile(
      path.join(dir, 'bg.js'),
      `globalThis.__rivalIntercepts = [];
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  globalThis.__rivalIntercepts.push({ url: item.url || '', filename: item.filename || '' });
  suggest({ filename: item.filename, conflictAction: 'uniquify' });
});
`
    );
    return dir;
  } catch (err) {
    await fs.rm(dir, RM_RETRY_OPTS).catch(() => {});
    throw err;
  }
}

async function waitForExtensionServiceWorker(context, targetExtId, timeoutMs = 10000) {
  const existing = context.serviceWorkers().find((w) => {
    try { return new URL(w.url()).hostname === targetExtId; } catch { return false; }
  });
  if (existing) return existing;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(100, deadline - Date.now());
    const sw = await context.waitForEvent('serviceworker', { timeout: remaining });
    try {
      if (new URL(sw.url()).hostname === targetExtId) return sw;
    } catch { /* keep waiting */ }
  }
  throw new Error(`Timed out waiting for service worker of extension ${targetExtId}`);
}

async function seedIsolatedDownloadPreferences(profileDir, downloadDir) {
  await fs.mkdir(path.join(profileDir, 'Default'), { recursive: true });
  await fs.writeFile(
    path.join(profileDir, 'Default', 'Preferences'),
    JSON.stringify({
      download: {
        default_directory: downloadDir,
        prompt_for_download: false,
        directory_upgrade: true,
      },
      savefile: { default_directory: downloadDir },
      profile: {
        default_content_setting_values: {
          automatic_downloads: 1,
        },
      },
    })
  );
}

async function runBrowserSuite(browserSpec, baseUrl) {
  let profileDir = null;
  let downloadDir = null;
  let rivalExtDir = null;
  let rivalExtId = null;
  let bcdp = null;
  let context = null;
  const errors = [];

  try {
    profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsc-e2e-'));
    downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsc-e2e-dl-'));
    // Isolate native Chrome/Brave downloads to downloadDir so real filename determination runs safely
    await seedIsolatedDownloadPreferences(profileDir, downloadDir);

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

    bcdp =
      (await context.browser()?.newBrowserCDPSession?.()) ||
      (await context.newCDPSession(context.pages()[0] || (await context.newPage())));
    await bcdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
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

    // 0. Two-stage on-demand sentinel: video-less pages must NOT inject inject.js until a <video> appears
    await page.goto(`${baseUrl}/no-video`, { waitUntil: 'load' });
    await page.waitForTimeout(250);
    const idleCheck = await page.evaluate(() => {
      let replied = false;
      const onReply = () => { replied = true; };
      document.documentElement.addEventListener('VSC_STATE_REPLY', onReply, { once: true });
      document.documentElement.dispatchEvent(new CustomEvent('VSC_QUERY_STATE'));
      document.documentElement.removeEventListener('VSC_STATE_REPLY', onReply);
      return {
        replied,
        sheets: document.adoptedStyleSheets.length,
        controllers: document.querySelectorAll('vsc-controller').length,
      };
    });
    assert.equal(idleCheck.replied, false, 'inject.js must stay uninjected on pages with zero media elements');
    assert.equal(idleCheck.sheets, 0, 'Controller CSSStyleSheet must not be adopted on video-less pages');
    assert.equal(idleCheck.controllers, 0);

    // Dynamically inserting a ShadowRoot Web Component whose <video> arrives AFTER host mount must wake sentinel!
    await page.evaluate((url) => {
      const host = document.createElement('div');
      host.id = 'late-shadow-host';
      const sr = host.attachShadow({ mode: 'open' });
      document.body.appendChild(host);
      setTimeout(() => {
        const v = document.createElement('video');
        v.id = 'late-video';
        v.src = `${url}/test.wav?v=late`;
        v.controls = true;
        v.muted = true;
        v.playsInline = true;
        v.autoplay = true;
        v.style.width = '320px';
        v.style.height = '180px';
        sr.appendChild(v);
        v.play().catch(() => {});
      }, 40);
    }, baseUrl);
    await page.waitForFunction(
      () => {
        const sr = document.getElementById('late-shadow-host')?.shadowRoot;
        return Boolean(sr && sr.querySelectorAll('vsc-controller').length === 1 && document.adoptedStyleSheets.length === 1);
      },
      null,
      { timeout: 10000 }
    );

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

    const spLayout = await spPage.evaluate(() => {
      const vscBtn = document.getElementById('open-vsc-btn');
      const capBtn = document.getElementById('capture-area-btn');
      const vscRect = vscBtn?.getBoundingClientRect();
      const capRect = capBtn?.getBoundingClientRect();
      const firstCard = document.querySelector('#gallery-grid .img-card');
      const firstThumb = firstCard?.querySelector('.card-thumb-wrap');
      const cardRect = firstCard?.getBoundingClientRect();
      const thumbRect = firstThumb?.getBoundingClientRect();
      return {
        isSidePanel: document.body.classList.contains('mode-sidepanel'),
        foundText: document.getElementById('found-text')?.textContent?.trim() || '',
        captureVisible: getComputedStyle(capBtn).display !== 'none',
        colsHiddenBelow500: getComputedStyle(document.getElementById('cols-toggle-btn')).display === 'none',
        vscBtnVisible: getComputedStyle(vscBtn).display !== 'none',
        vscInHeaderRight: Boolean(vscBtn?.parentElement?.classList.contains('header-right')),
        vscBeforeCapture: vscBtn?.nextElementSibling?.id === 'capture-area-btn' && Boolean(vscRect && capRect && vscRect.right <= capRect.left + 1),
        cardUrlInputCount: document.querySelectorAll('#gallery-grid .img-card .card-url-input, #gallery-grid .img-card input[type="text"]').length,
        cardBottomGap: cardRect && thumbRect ? cardRect.bottom - thumbRect.bottom : 999,
        manifestDefaultPopup: chrome.runtime.getManifest()?.action?.default_popup ?? null,
      };
    });
    assert.equal(spLayout.isSidePanel, true);
    assert.equal(spLayout.foundText, 'Found 5 images');
    assert.equal(spLayout.captureVisible, true, 'Capture Area icon must be visible in Side Panel mode');
    assert.equal(spLayout.colsHiddenBelow500, true, 'Grid density toggle must hide below 500px in Side Panel');
    assert.equal(spLayout.vscBtnVisible, true, 'Header-right Video Speed Controller button must be visible in Side Panel');
    assert.equal(spLayout.vscInHeaderRight, true, 'Video Speed Controller button must sit inside .header-right');
    assert.equal(spLayout.vscBeforeCapture, true, 'Video Speed Controller button must sit immediately to the left of Capture Area');
    assert.equal(spLayout.cardUrlInputCount, 0, 'Image cards must not render URL link inputs underneath images');
    assert.ok(
      spLayout.cardBottomGap >= 0 && spLayout.cardBottomGap <= 8,
      `Image card bottom gap below thumbnail must be tight (<= 8px without URL bar), got ${spLayout.cardBottomGap.toFixed(1)}px`
    );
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

    // Embedded Video Speed Controller quick panel via header-right button -> set 2.0x live -> test canonical 'bottom' edge anchor & zero-offset -> Escape restores focus & preserves images!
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
    assert.equal(await spPage.evaluate(() => document.activeElement?.id), 'open-vsc-btn', 'Escape must restore focus to #open-vsc-btn');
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

    // Side Panel header geometry check across [320, 340, 380, 500]px with active 2x badge + Download .ZIP (5) + Deselect all: zero overlap or overflow!
    for (const hdrW of [320, 340, 380, 500]) {
      await spPage.setViewportSize({ width: hdrW, height: 800 });
      const hdrBounds = await spPage.evaluate(() => {
        const shell = document.getElementById('app-shell').getBoundingClientRect();
        const right = document.querySelector('.header-right').getBoundingClientRect();
        const selAll = document.getElementById('select-all-btn').getBoundingClientRect();
        const vsc = document.getElementById('open-vsc-btn').getBoundingClientRect();
        const cap = document.getElementById('capture-area-btn').getBoundingClientRect();
        const dlSplit = document.getElementById('download-split').getBoundingClientRect();
        return {
          shellRight: shell.right,
          selAllRight: selAll.right,
          rightLeft: right.left,
          rightRight: right.right,
          vscLeft: vsc.left,
          vscRight: vsc.right,
          capLeft: cap.left,
          dlWidth: dlSplit.width,
        };
      });
      assert.ok(
        hdrBounds.selAllRight <= hdrBounds.rightLeft + 1,
        `At ${hdrW}px Side Panel, Select All (${hdrBounds.selAllRight}) must not overlap header-right (${hdrBounds.rightLeft})`
      );
      assert.ok(
        hdrBounds.rightRight <= hdrBounds.shellRight + 1,
        `At ${hdrW}px Side Panel, header-right (${hdrBounds.rightRight}) must stay inside shell (${hdrBounds.shellRight})`
      );
      assert.ok(
        hdrBounds.vscLeft >= hdrBounds.rightLeft - 1 && hdrBounds.vscRight <= hdrBounds.capLeft + 1,
        `At ${hdrW}px Side Panel, #open-vsc-btn must sit cleanly inside .header-right before #capture-area-btn`
      );
      assert.ok(
        hdrBounds.dlWidth >= 60,
        `At ${hdrW}px Side Panel, #download-split width (${hdrBounds.dlWidth.toFixed(1)}px) must remain readable`
      );
    }
    await spPage.setViewportSize({ width: 380, height: 800 });

    // Clicking a card thumbnail toggles selection cleanly without a bottom URL bar
    const thumbCard = spPage.locator('#gallery-grid .img-card').first();
    await thumbCard.locator('.card-thumb-wrap').click();
    assert.equal(await thumbCard.evaluate((c) => c.classList.contains('is-selected')), false, 'Clicking selected card thumbnail must deselect it');
    await thumbCard.locator('.card-thumb-wrap').click();
    assert.equal(await thumbCard.evaluate((c) => c.classList.contains('is-selected')), true, 'Clicking deselected card thumbnail must re-select it');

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
      onPageDlBtn: document.getElementById('pref-onpage-dl-btn').checked,
      checkUpdates: document.getElementById('pref-check-updates').checked,
      updateStatus: document.getElementById('pref-update-status').textContent.trim(),
      checkUpdatesBtnPresent: Boolean(document.getElementById('pref-check-updates-now')),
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
    assert.equal(spPrefsState.onPageDlBtn, true, 'Show quick download button on webpage images must default to checked');
    assert.equal(spPrefsState.checkUpdates, true, 'Check for GitHub updates automatically must default to checked');
    assert.match(spPrefsState.updateStatus, /^v\d+\.\d+\.\d+/, 'Update status must display current extension version');
    assert.equal(spPrefsState.checkUpdatesBtnPresent, true, 'Manual Check now update button must be present');
    assert.ok(spPrefsState.hotkeyText.length > 0);

    // Narrow 340px AND 400px Side Panel Preferences Convert dropdown width checks:
    // "All images" and "PNG" must have room to display cleanly across the entire narrow range
    for (const vw of [340, 400]) {
      await spPage.setViewportSize({ width: vw, height: 800 });
      const convertSelectMetrics = await spPage.evaluate(() => {
        const src = document.getElementById('pref-convert-src').getBoundingClientRect();
        const dst = document.getElementById('pref-convert-dst').getBoundingClientRect();
        const sheet = document.querySelector('.prefs-sheet').getBoundingClientRect();
        return {
          srcWidth: src.width,
          dstWidth: dst.width,
          dstRight: dst.right,
          sheetRight: sheet.right,
        };
      });
      assert.ok(
        convertSelectMetrics.srcWidth >= 96,
        `#pref-convert-src width (${convertSelectMetrics.srcWidth.toFixed(1)}px) at ${vw}px Side Panel is too narrow for "All images"`
      );
      assert.ok(
        convertSelectMetrics.dstWidth >= 66,
        `#pref-convert-dst width (${convertSelectMetrics.dstWidth.toFixed(1)}px) at ${vw}px Side Panel is too narrow for "PNG"`
      );
      assert.ok(
        convertSelectMetrics.dstRight <= convertSelectMetrics.sheetRight,
        `Convert target select must not overflow .prefs-sheet at ${vw}px`
      );
    }
    await spPage.setViewportSize({ width: 380, height: 800 });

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
      const vscBtn = document.getElementById('open-vsc-btn');
      const colsBtn = document.getElementById('cols-toggle-btn');
      const vscRect = vscBtn?.getBoundingClientRect();
      const colsRect = colsBtn?.getBoundingClientRect();
      return {
        isPopup: document.body.classList.contains('mode-popup'),
        width: document.getElementById('app-shell').getBoundingClientRect().width,
        captureHidden: getComputedStyle(document.getElementById('capture-area-btn')).display === 'none',
        colsVisible: getComputedStyle(colsBtn).display !== 'none',
        vscBtnVisible: getComputedStyle(vscBtn).display !== 'none',
        vscInHeaderRight: Boolean(vscBtn?.parentElement?.classList.contains('header-right') && vscRect && colsRect && vscRect.right <= colsRect.left + 1),
        cardUrlInputCount: document.querySelectorAll('#gallery-grid .img-card .card-url-input, #gallery-grid .img-card input[type="text"]').length,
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
    assert.equal(popupModeMetrics.vscBtnVisible, true, 'Header-right Video Speed button must be visible in popup mode');
    assert.equal(popupModeMetrics.vscInHeaderRight, true, 'Popup Video Speed button must sit inside .header-right before grid toggle');
    assert.equal(popupModeMetrics.cardUrlInputCount, 0, 'Popup image cards must not render URL link inputs');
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
      const octetHero = await send({ type: 'VSC_IMAGE_FETCH_BYTES', url: `${origin}/img/octet-hero.png`, tabId });
      const exactProbe = await send({ type: 'VSC_IMAGE_PROBE_HEAD', url: `${origin}/img/hero-fhd.png`, tabId, needDims: true });
      const fakeHtmlPng = await send({ type: 'VSC_IMAGE_FETCH_BYTES', url: `${origin}/img/fake-html.png`, tabId });
      const crossPort = await send({ type: 'VSC_IMAGE_FETCH_BYTES', url: 'http://127.0.0.1:9/secret.png', tabId });
      const cloudMeta = await send({ type: 'VSC_IMAGE_FETCH_BYTES', url: 'http://169.254.169.254/latest/meta-data/', tabId });
      const badChromeUrl = await send({ type: 'VSC_IMAGE_OPEN_CHROME_URL', url: 'chrome://flags' });
      const directHttpDl = await send({ type: 'VSC_IMAGE_DOWNLOAD', url: `${origin}/img/hero-fhd.png`, filename: 'hero.png', tabId });
      return {
        sameOriginOk: Boolean(sameOrigin?.ok),
        sameOriginStartsPng: Boolean(sameOrigin?.base64?.startsWith('iVBORw0KGgo')),
        octetHeroOk: Boolean(octetHero?.ok),
        octetHeroMime: octetHero?.contentType || '',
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
    assert.equal(ssrfProbe.octetHeroOk, true);
    assert.equal(ssrfProbe.octetHeroMime, 'image/png', 'application/octet-stream PNG must normalize to image/png');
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

    const assertValidPngOnDisk = async (relPath) => {
      const leaf = relPath.split('/').pop();
      assert.equal(UUID_FILENAME_RE.test(leaf), false, `Downloaded filename must NEVER be a blob UUID: ${relPath}`);
      const buf = await fs.readFile(path.join(downloadDir, relPath));
      assert.ok(buf.length >= 8, `Expected non-empty PNG file: ${relPath}`);
      assert.deepEqual(
        Array.from(buf.subarray(0, 8)),
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        `Invalid PNG magic bytes in ${relPath}`
      );
    };

    // 11B. On-Page Hover Quick Download E2E (Side Panel CLOSED, Clean Browser -> Chrome & Brave!)
    await sw.evaluate(() => chrome.storage.local.remove('vscImageDownloaderPrefsV2'));
    const hoverPage = await context.newPage();
    await hoverPage.setViewportSize({ width: 1200, height: 820 });
    hoverPage.on('pageerror', (err) => errors.push(`hover pageerror: ${err.message}`));
    hoverPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`hover console.error: ${msg.text()}`);
    });
    await hoverPage.goto(`${baseUrl}/gallery-hover`, { waitUntil: 'load' });
    await hoverPage.bringToFront();

    // Zero idle DOM before any hover
    assert.equal(
      await hoverPage.evaluate(() => document.querySelector('[data-mm-quick-dl]') === null),
      true,
      'On-page quick download overlay must inject ZERO DOM nodes before first hover'
    );

    // Tiny 44x44 avatar must NOT trigger quick download button
    const tinyBox = await hoverPage.locator('#tiny-avatar').boundingBox();
    await hoverPage.mouse.move(tinyBox.x + tinyBox.width / 2, tinyBox.y + tinyBox.height / 2);
    await hoverPage.waitForTimeout(160);
    assert.equal(
      await hoverPage.evaluate(() => {
        const h = document.querySelector('[data-mm-quick-dl]');
        return !h || h.hidden;
      }),
      true,
      'Tiny 44x44 avatar must not show quick download button'
    );

    // Helper: hover target element, wait for visible closed-ShadowDOM host, return its button rect
    const hoverAndGetQuickBtn = async (selector) => {
      const box = await hoverPage.locator(selector).boundingBox();
      assert.ok(box, `Missing boundingBox for ${selector}`);
      await hoverPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
      await hoverPage.waitForFunction(
        () => {
          const h = document.querySelector('[data-mm-quick-dl]');
          return Boolean(h && !h.hidden && h.getBoundingClientRect().width >= 28);
        },
        null,
        { timeout: 4000 }
      );
      const info = await hoverPage.evaluate(() => {
        const h = document.querySelector('[data-mm-quick-dl]');
        const r = h.getBoundingClientRect();
        return {
          shadowRootIsNull: h.shadowRoot === null,
          parentIsDocEl: h.parentNode === document.documentElement,
          left: r.left,
          top: r.top,
          right: r.right,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      });
      return { box, info };
    };

    // Instagram _aagw transparent shield pierced + closed ShadowDOM + top-right placement
    const igHover = await hoverAndGetQuickBtn('#ig-card');
    assert.equal(igHover.info.shadowRootIsNull, true, 'Quick download overlay must use closed ShadowDOM');
    assert.equal(igHover.info.parentIsDocEl, true, 'Quick download host must mount on document.documentElement');
    assert.ok(
      Math.abs(igHover.info.right - (igHover.box.x + igHover.box.width - 8)) <= 2 &&
      Math.abs(igHover.info.top - (igHover.box.y + 8)) <= 2,
      `Round button must sit in top-right corner of photo, got (${igHover.info.left},${igHover.info.top}) for box (${igHover.box.x},${igHover.box.y},${igHover.box.width}x${igHover.box.height})`
    );

    // Anti-clickjacking: synthetic script click MUST be ignored
    await clearDirContentsSafe(downloadDir, context, extId);
    await hoverPage.waitForTimeout(300);
    await hoverPage.evaluate(() => {
      const h = document.querySelector('[data-mm-quick-dl]');
      h.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await hoverPage.waitForTimeout(300);
    assert.deepEqual(await listDiskFiles(downloadDir), [], 'Synthetic MouseEvent on quick-download host must never trigger download');

    // Anti-TOCTOU: mutating img.src after hover must block click
    await hoverPage.evaluate(() => {
      document.getElementById('ig-photo').src = '/img/scene-hd.png';
    });
    await hoverPage.mouse.click(igHover.info.left + 15, igHover.info.top + 15);
    await hoverPage.waitForTimeout(350);
    assert.deepEqual(await listDiskFiles(downloadDir), [], 'TOCTOU img.src swap after hover must block quick download');
    await hoverPage.evaluate(() => {
      document.getElementById('ig-photo').src = '/img/hero-fhd.png';
    });

    // Anti-clickjacking dwell gate + Facebook <a> link isolation (pointer-events:none img inside <a>)
    await clearDirContentsSafe(downloadDir, context, extId);
    const fbHover = await hoverAndGetQuickBtn('#fb-link');
    // Immediate click before 250ms dwell must be rejected!
    await hoverPage.mouse.click(fbHover.info.left + 15, fbHover.info.top + 15);
    await hoverPage.waitForTimeout(300);
    assert.deepEqual(await listDiskFiles(downloadDir), [], 'Click before 250ms dwell window must be blocked');
    assert.equal(await hoverPage.evaluate(() => location.hash), '', 'Blocked click on round button must not navigate Facebook <a> link');

    // Now after >= 250ms dwell, 1-click downloads MHS_001.png cleanly without navigating #should-not-navigate!
    await hoverPage.mouse.click(fbHover.info.left + 15, fbHover.info.top + 15);
    const fbFiles = await waitForDiskFiles(downloadDir, 1, { label: 'quick-dl:fb-1click' });
    assert.deepEqual(fbFiles, ['MHS_001.png'], `1-click on-page download must save MHS_001.png, got ${JSON.stringify(fbFiles)}`);
    await assertValidPngOnDisk('MHS_001.png');
    assert.equal(await hoverPage.evaluate(() => location.hash), '', 'Successful 1-click download must NEVER navigate parent <a> link');

    // BMP -> PNG conversion via Offscreen Document + exact RGB pixel proof (zero Brave canvas farbling!)
    await clearDirContentsSafe(downloadDir, context, extId);
    const bmpHover = await hoverAndGetQuickBtn('#bmp-photo');
    await hoverPage.waitForTimeout(300);
    await hoverPage.mouse.click(bmpHover.info.left + 15, bmpHover.info.top + 15);
    const bmpFiles = await waitForDiskFiles(downloadDir, 1, { label: 'quick-dl:bmp-to-png' });
    assert.deepEqual(bmpFiles, ['MHS_001.png']);
    const convertedPngBuf = await fs.readFile(path.join(downloadDir, 'MHS_001.png'));
    assert.deepEqual(
      readFirstPngPixelRgb(convertedPngBuf),
      [22, 163, 74],
      'Offscreen BMP->PNG conversion must preserve exact RGB [22,163,74] without Brave canvas farbling'
    );

    // Hover round button to open DOWNLOAD AS submenu -> click JPEG -> saves valid JPEG (FF D8 FF)!
    await clearDirContentsSafe(downloadDir, context, extId);
    const igHover2 = await hoverAndGetQuickBtn('#ig-card');
    await hoverPage.waitForTimeout(300);
    await hoverPage.mouse.move(igHover2.info.left + 15, igHover2.info.top + 15);
    await hoverPage.waitForTimeout(460); // 280ms hover open + >=140ms submenu dwell
    // Menu sits at top+36, padding+border=7, title=24, items 30px each -> JPEG (index 2) center at top + 142
    await hoverPage.mouse.click(igHover2.info.right - 76, igHover2.info.top + 142);
    const jpgFiles = await waitForDiskFiles(downloadDir, 1, { label: 'quick-dl:submenu-jpeg' });
    assert.deepEqual(jpgFiles, ['MHS_001.jpg'], `Submenu JPEG click must save MHS_001.jpg, got ${JSON.stringify(jpgFiles)}`);
    const jpgBuf = await fs.readFile(path.join(downloadDir, 'MHS_001.jpg'));
    assert.deepEqual(Array.from(jpgBuf.subarray(0, 3)), [0xff, 0xd8, 0xff], 'Saved JPEG must have valid FF D8 FF magic bytes');

    // Hover round button to open DOWNLOAD AS submenu -> click "Open in new tab" -> opens exact photo URL in a new active tab!
    const igHoverOpen = await hoverAndGetQuickBtn('#ig-card');
    await hoverPage.waitForTimeout(300);
    await hoverPage.mouse.move(igHoverOpen.info.left + 15, igHoverOpen.info.top + 15);
    await hoverPage.waitForTimeout(460); // 280ms hover open + >=140ms submenu dwell
    // Divider (11px total) + "Open in new tab" (30px) sits below WEBP (top+187) -> center at top + 213
    const [openedImgPage] = await Promise.all([
      context.waitForEvent('page', { timeout: 6000 }),
      hoverPage.mouse.click(igHoverOpen.info.right - 76, igHoverOpen.info.top + 213),
    ]);
    await openedImgPage.waitForLoadState('domcontentloaded');
    assert.equal(
      openedImgPage.url(),
      `${baseUrl}/img/hero-fhd.png`,
      `"Open in new tab" must open exact image URL in a new tab, got ${openedImgPage.url()}`
    );
    await openedImgPage.close();
    await hoverPage.bringToFront();

    // Right-click round button on malicious SVG (data: URL) -> "Open in new tab" must be hidden; submenu dwell gate + Original -> sanitized SVG on disk!
    await clearDirContentsSafe(downloadDir, context, extId);
    const svgHover = await hoverAndGetQuickBtn('#svg-photo');
    await hoverPage.waitForTimeout(300);
    await hoverPage.mouse.click(svgHover.info.left + 15, svgHover.info.top + 15, { button: 'right' });
    await hoverPage.waitForTimeout(30);
    // Original (index 0) center at top + 82 -> immediate click before 140ms submenu dwell must be blocked!
    await hoverPage.mouse.click(svgHover.info.right - 76, svgHover.info.top + 82);
    await hoverPage.waitForTimeout(160);
    assert.deepEqual(await listDiskFiles(downloadDir), [], 'Click before 140ms submenu dwell must be blocked');
    // Verify "Open in new tab" is genuinely absent from layout/hit-testing on data: SVG (y=+213 misses the host)
    const dataOpenSlotHitHost = await hoverPage.evaluate(({ x, y }) => {
      const h = document.querySelector('[data-mm-quick-dl]');
      return document.elementFromPoint(x, y) === h;
    }, { x: svgHover.info.right - 76, y: svgHover.info.top + 213 });
    assert.equal(dataOpenSlotHitHost, false, '"Open in new tab" row must be hidden from layout on data: SVG images');
    const pagesBeforeDataClick = context.pages().length;
    await hoverPage.mouse.click(svgHover.info.right - 76, svgHover.info.top + 213);
    await hoverPage.waitForTimeout(150);
    assert.equal(context.pages().length, pagesBeforeDataClick, 'Hidden "Open in new tab" on data: SVG must never open a tab');
    // Re-open menu and click Original cleanly after >= 140ms dwell -> downloads sanitized SVG!
    const svgHover2 = await hoverAndGetQuickBtn('#svg-photo');
    await hoverPage.waitForTimeout(300);
    await hoverPage.mouse.click(svgHover2.info.left + 15, svgHover2.info.top + 15, { button: 'right' });
    await hoverPage.waitForTimeout(180);
    await hoverPage.mouse.click(svgHover2.info.right - 76, svgHover2.info.top + 82);
    const svgFiles = await waitForDiskFiles(downloadDir, 1, { label: 'quick-dl:svg-original' });
    assert.deepEqual(svgFiles, ['MHS_001.svg'], `Submenu Original on SVG must save MHS_001.svg, got ${JSON.stringify(svgFiles)}`);
    const savedSvgText = await fs.readFile(path.join(downloadDir, 'MHS_001.svg'), 'utf8');
    assert.match(savedSvgText, /<rect\b/i);
    assert.doesNotMatch(savedSvgText, /<script/i, 'Downloaded SVG must strip <script> tags');
    assert.doesNotMatch(savedSvgText, /\bonload\s*=/i, 'Downloaded SVG must strip onload handlers');

    // CSS background-image served as application/octet-stream PNG -> 1-click saves MHS_001.png!
    await clearDirContentsSafe(downloadDir, context, extId);
    const bgHover = await hoverAndGetQuickBtn('#bg-card');
    await hoverPage.waitForTimeout(300);
    await hoverPage.mouse.click(bgHover.info.left + 15, bgHover.info.top + 15);
    const bgFiles = await waitForDiskFiles(downloadDir, 1, { label: 'quick-dl:css-bg' });
    assert.deepEqual(bgFiles, ['MHS_001.png']);
    await assertValidPngOnDisk('MHS_001.png');

    // Relay JSON max-resolution upgrade E2E: DOM <img> renders 360x480 (/v/s1080x1080/...),
    // but 1-click download AND New Tab BOTH upgrade to the 1200x1600 full-res original in <script type="application/json">!
    await clearDirContentsSafe(downloadDir, context, extId);
    const relayHover = await hoverAndGetQuickBtn('#relay-photo');
    await hoverPage.waitForTimeout(300);
    await hoverPage.mouse.click(relayHover.info.left + 15, relayHover.info.top + 15);
    const relayFiles = await waitForDiskFiles(downloadDir, 1, { label: 'quick-dl:relay-maxres' });
    assert.deepEqual(relayFiles, ['MHS_001.png']);
    const relayPngBuf = await fs.readFile(path.join(downloadDir, 'MHS_001.png'));
    const relayDims = parseImageHeaderDimensions(relayPngBuf);
    assert.deepEqual(
      relayDims,
      { width: 1200, height: 1600 },
      `1-click download on Relay JSON image must upgrade 360x480 -> 1200x1600, got ${JSON.stringify(relayDims)}`
    );

    // Wait 900ms past New Tab cooldown, hover button -> click "New Tab" -> opens upgraded 1200x1600 URL!
    await hoverPage.waitForTimeout(900);
    const relayHover2 = await hoverAndGetQuickBtn('#relay-photo');
    await hoverPage.waitForTimeout(300);
    await hoverPage.mouse.move(relayHover2.info.left + 15, relayHover2.info.top + 15);
    await hoverPage.waitForTimeout(460);
    const [relayNewTab] = await Promise.all([
      context.waitForEvent('page', { timeout: 6000 }),
      hoverPage.mouse.click(relayHover2.info.right - 76, relayHover2.info.top + 213),
    ]);
    await relayNewTab.waitForLoadState('domcontentloaded');
    assert.equal(
      relayNewTab.url(),
      `${baseUrl}/v/950477136_18399126436163499_n.png`,
      `New Tab on Relay JSON image must open upgraded full-res URL, got ${relayNewTab.url()}`
    );
    await relayNewTab.close();
    await hoverPage.bringToFront();

    // Disabling showOnPageDownloadButton in Preferences hides overlay live & suppresses new hovers!
    await sw.evaluate(() =>
      chrome.storage.local.set({ vscImageDownloaderPrefsV2: { showOnPageDownloadButton: false } })
    );
    await hoverPage.waitForFunction(
      () => {
        const h = document.querySelector('[data-mm-quick-dl]');
        return !h || h.hidden;
      },
      null,
      { timeout: 3000 }
    );
    await hoverPage.mouse.move(igHover2.box.x + 60, igHover2.box.y + 60);
    await hoverPage.waitForTimeout(160);
    assert.equal(
      await hoverPage.evaluate(() => {
        const h = document.querySelector('[data-mm-quick-dl]');
        return !h || h.hidden;
      }),
      true,
      'Disabled preference must suppress on-page quick download button'
    );
    await sw.evaluate(() => chrome.storage.local.remove('vscImageDownloaderPrefsV2'));

    // 11C. Excluded Sites E2E: 6 defaults, Preferences UI (+ Exclude current site, Cancel draft, Save),
    // live hide/restore WITHOUT reload, clean hover dropdown (no "Hide on ..." row), and live Options sync!
    const expectedDefaultExcluded = [
      'gemini.google.com',
      'chatgpt.com',
      'chat.openai.com',
      'canva.com',
      'photos.google.com',
      'meet.google.com',
    ];
    const readPrefExcludedList = (targetPage) =>
      targetPage.evaluate(() => ({
        count: document.getElementById('pref-excluded-count')?.textContent?.trim() || '',
        items: Array.from(document.querySelectorAll('#pref-excluded-list li.pref-excluded-item')).map(
          (li) => li.dataset.pattern || ''
        ),
        curBtnHidden: Boolean(document.getElementById('pref-exclude-current-btn')?.hidden),
        curBtnText: document.getElementById('pref-exclude-current-btn')?.textContent?.trim() || '',
      }));
    const readOptionsExcludedList = (targetPage) =>
      targetPage.evaluate(() => ({
        count: document.getElementById('img-excluded-count')?.textContent?.trim() || '',
        items: Array.from(document.querySelectorAll('#img-excluded-list .img-excluded-pattern')).map(
          (el) => el.textContent?.trim() || ''
        ),
      }));
    const assertHoverHiddenOnIgCard = async (label) => {
      await hoverPage.bringToFront();
      const blankBox = await hoverPage.locator('#blank-corner').boundingBox();
      await hoverPage.mouse.move(blankBox.x + 10, blankBox.y + 10);
      await hoverPage.waitForTimeout(180);
      const cardBox = await hoverPage.locator('#ig-card').boundingBox();
      await hoverPage.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2, { steps: 3 });
      await hoverPage.waitForTimeout(220);
      const isHidden = await hoverPage.evaluate(() => {
        const h = document.querySelector('[data-mm-quick-dl]');
        return !h || h.hidden;
      });
      assert.equal(isHidden, true, label);
    };

    // Confirm hovering shows [data-mm-quick-dl] before excluding 127.0.0.1
    await hoverPage.bringToFront();
    await hoverAndGetQuickBtn('#ig-card');

    const hoverTabId = await sw.evaluate(async (origin) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((t) => typeof t.url === 'string' && t.url.startsWith(`${origin}/gallery-hover`))?.id ?? -1;
    }, baseUrl);
    assert.ok(hoverTabId >= 0, `Expected valid hoverPage tabId, got ${hoverTabId}`);

    const exclPrefsPage = await context.newPage();
    await exclPrefsPage.setViewportSize({ width: 380, height: 800 });
    exclPrefsPage.on('pageerror', (err) => errors.push(`excl-prefs pageerror: ${err.message}`));
    exclPrefsPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`excl-prefs console.error: ${msg.text()}`);
    });
    await exclPrefsPage.goto(`chrome-extension://${extId}/ui/images/images.html?mode=sidePanel&tabId=${hoverTabId}`, {
      waitUntil: 'domcontentloaded',
    });
    await exclPrefsPage.click('#open-prefs-btn');
    await exclPrefsPage.waitForFunction(() => !document.getElementById('prefs-modal').hidden);

    // Verify the 6 default excluded sites + "+ Exclude 127.0.0.1" button
    const initialPrefsExcl = await readPrefExcludedList(exclPrefsPage);
    assert.equal(initialPrefsExcl.count, '6');
    assert.deepEqual(initialPrefsExcl.items, expectedDefaultExcluded);
    assert.equal(initialPrefsExcl.curBtnHidden, false, '+ Exclude current site button must be visible on HTTP tab');
    assert.match(initialPrefsExcl.curBtnText, /Exclude 127\.0\.0\.1/);

    // Click "+ Exclude 127.0.0.1", verify draft updates, then Cancel to prove draft is discarded
    await exclPrefsPage.click('#pref-exclude-current-btn');
    const draftAfterCur = await readPrefExcludedList(exclPrefsPage);
    assert.equal(draftAfterCur.count, '7');
    assert.equal(draftAfterCur.items.includes('127.0.0.1'), true);
    assert.match(draftAfterCur.curBtnText, /127\.0\.0\.1 excluded/);
    await exclPrefsPage.click('#prefs-cancel-btn');
    await exclPrefsPage.waitForFunction(() => document.getElementById('prefs-modal').hidden === true);

    // Hovering live tab STILL shows icon because Cancel discarded draft
    await hoverPage.bringToFront();
    await hoverAndGetQuickBtn('#ig-card');

    // Re-open Preferences -> verify draft was discarded -> add 127.0.0.1 via input + Add -> Save
    await exclPrefsPage.bringToFront();
    await exclPrefsPage.click('#open-prefs-btn');
    await exclPrefsPage.waitForFunction(() => !document.getElementById('prefs-modal').hidden);
    assert.deepEqual((await readPrefExcludedList(exclPrefsPage)).items, expectedDefaultExcluded);
    await exclPrefsPage.fill('#pref-excluded-input', 'http://127.0.0.1:8080/');
    await exclPrefsPage.click('#pref-excluded-add-btn');
    const draftAfterAdd = await readPrefExcludedList(exclPrefsPage);
    assert.equal(draftAfterAdd.count, '7');
    assert.equal(draftAfterAdd.items.includes('127.0.0.1'), true);
    await exclPrefsPage.click('#prefs-save-btn');
    await exclPrefsPage.waitForFunction(() => document.getElementById('prefs-modal').hidden === true);

    // Return to live hoverPage WITHOUT reloading -> icon must hide & hover must NOT display [data-mm-quick-dl]
    await assertHoverHiddenOnIgCard('Excluded host 127.0.0.1 must suppress [data-mm-quick-dl] live without reload');

    // Open Preferences -> remove 127.0.0.1 -> Save -> return to live tab WITHOUT reloading -> icon restores!
    await exclPrefsPage.bringToFront();
    await exclPrefsPage.click('#open-prefs-btn');
    await exclPrefsPage.waitForFunction(() => !document.getElementById('prefs-modal').hidden);
    await exclPrefsPage.click('#pref-excluded-list button.pref-excluded-rm[data-pattern="127.0.0.1"]');
    assert.equal((await readPrefExcludedList(exclPrefsPage)).count, '6');
    await exclPrefsPage.click('#prefs-save-btn');
    await exclPrefsPage.waitForFunction(() => document.getElementById('prefs-modal').hidden === true);

    await hoverPage.bringToFront();
    const blankAfterRestore = await hoverPage.locator('#blank-corner').boundingBox();
    await hoverPage.mouse.move(blankAfterRestore.x + 10, blankAfterRestore.y + 10);
    await hoverPage.waitForTimeout(160);
    const restoredHover = await hoverAndGetQuickBtn('#ig-card');
    assert.ok(restoredHover.info.width >= 28, 'Removing 127.0.0.1 must restore [data-mm-quick-dl] live without reload');

    // Open Extension Options (options.html) and Preferences modal simultaneously to verify real-time sync!
    const exclOptionsPage = await context.newPage();
    exclOptionsPage.on('pageerror', (err) => errors.push(`excl-options pageerror: ${err.message}`));
    exclOptionsPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`excl-options console.error: ${msg.text()}`);
    });
    await exclOptionsPage.goto(`chrome-extension://${extId}/ui/options/options.html`, { waitUntil: 'domcontentloaded' });
    await exclOptionsPage.waitForFunction(
      () => document.querySelectorAll('#img-excluded-list .img-excluded-pattern').length === 6,
      null,
      { timeout: 5000 }
    );
    assert.deepEqual((await readOptionsExcludedList(exclOptionsPage)).items, expectedDefaultExcluded);

    await exclPrefsPage.click('#open-prefs-btn');
    await exclPrefsPage.waitForFunction(() => !document.getElementById('prefs-modal').hidden);

    // Verify the floating icon's hover menu stops after "New Tab" (no "Hide on <domain>" row at y=+254)
    await hoverPage.bringToFront();
    const menuCheckHover = await hoverAndGetQuickBtn('#ig-card');
    await hoverPage.waitForTimeout(300);
    await hoverPage.mouse.move(menuCheckHover.info.left + 15, menuCheckHover.info.top + 15);
    await hoverPage.waitForTimeout(460);
    const extraHideRowHitHost = await hoverPage.evaluate(({ x, y }) => {
      const h = document.querySelector('[data-mm-quick-dl]');
      return document.elementFromPoint(x, y) === h;
    }, { x: menuCheckHover.info.right - 76, y: menuCheckHover.info.top + 254 });
    assert.equal(extraHideRowHitHost, false, 'Hover dropdown must not render a "Hide on <domain>" item below New Tab');

    // Add 127.0.0.1 from Extension Options (options.html) -> Save -> verify live sync into BOTH
    // open Preferences (images.html) AND live hoverPage (hides icon without reload)!
    await exclOptionsPage.bringToFront();
    await exclOptionsPage.fill('#img-excluded-input', '127.0.0.1');
    await exclOptionsPage.click('#img-excluded-add-btn');
    await exclOptionsPage.click('#save');
    await exclOptionsPage.waitForFunction(
      () => document.getElementById('status')?.textContent?.includes('Options saved'),
      null,
      { timeout: 5000 }
    );
    const optsAfterAdd = await readOptionsExcludedList(exclOptionsPage);
    assert.equal(optsAfterAdd.count, '7');
    assert.equal(optsAfterAdd.items.includes('127.0.0.1'), true);

    await exclPrefsPage.waitForFunction(
      () => Boolean(document.querySelector('#pref-excluded-list li[data-pattern="127.0.0.1"]')),
      null,
      { timeout: 4000 }
    );
    const prefsAfterOptAdd = await readPrefExcludedList(exclPrefsPage);
    assert.equal(prefsAfterOptAdd.count, '7');
    assert.equal(prefsAfterOptAdd.items.includes('127.0.0.1'), true);
    assert.match(prefsAfterOptAdd.curBtnText, /127\.0\.0\.1 excluded/);

    await assertHoverHiddenOnIgCard('Adding 127.0.0.1 in options.html must immediately suppress on-page icon');

    // Remove 127.0.0.1 in options.html -> Save -> verify live sync removes it in Preferences & restores hover icon!
    await exclOptionsPage.bringToFront();
    await exclOptionsPage.click('#img-excluded-list button.img-excluded-remove[data-remove-pattern="127.0.0.1"]');
    await exclOptionsPage.click('#save');
    await exclOptionsPage.waitForFunction(
      () => document.getElementById('status')?.textContent?.includes('Options saved'),
      null,
      { timeout: 5000 }
    );
    const optsAfterRemove = await readOptionsExcludedList(exclOptionsPage);
    assert.equal(optsAfterRemove.count, '6');
    assert.equal(optsAfterRemove.items.includes('127.0.0.1'), false);

    await exclPrefsPage.waitForFunction(
      () => !document.querySelector('#pref-excluded-list li[data-pattern="127.0.0.1"]'),
      null,
      { timeout: 4000 }
    );
    assert.equal((await readPrefExcludedList(exclPrefsPage)).count, '6');

    await hoverPage.bringToFront();
    const blankAfterOptRestore = await hoverPage.locator('#blank-corner').boundingBox();
    await hoverPage.mouse.move(blankAfterOptRestore.x + 10, blankAfterOptRestore.y + 10);
    await hoverPage.waitForTimeout(160);
    const optRestoredHover = await hoverAndGetQuickBtn('#ig-card');
    assert.ok(optRestoredHover.info.width >= 28, 'Removing 127.0.0.1 in options.html must restore [data-mm-quick-dl] live');

    await exclOptionsPage.close();
    await exclPrefsPage.close();
    await sw.evaluate(() => chrome.storage.local.remove('vscImageDownloaderPrefsV2'));

    // 12. Real Disk Download Filename E2E (Clean + Competing onDeterminingFilename Rival Installed AFTER MediaMan)
    // Clear persisted prefs via SW before navigating dlPage (avoids double-load race)
    await sw.evaluate(() => chrome.storage.local.remove('vscImageDownloaderPrefsV2'));
    const dlPage = await context.newPage();
    await dlPage.setViewportSize({ width: 380, height: 800 });
    dlPage.on('pageerror', (err) => errors.push(`dl-images pageerror: ${err.message}`));
    dlPage.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`dl-images console.error: ${msg.text()}`);
    });
    await dlPage.goto(`chrome-extension://${extId}/ui/images/images.html?mode=sidePanel&tabId=${fixtureTabId}`, {
      waitUntil: 'domcontentloaded',
    });
    await dlPage.waitForFunction(
      () => document.querySelectorAll('#gallery-grid .img-card').length === 3,
      null,
      { timeout: 10000 }
    );

    // Also verify .dl-options-popover Convert select widths at 340px (no shrink-wrap clipping)
    await dlPage.setViewportSize({ width: 340, height: 800 });
    await dlPage.click('#select-all-btn');
    await dlPage.click('#dl-options-toggle');
    const dlpopConvertMetrics = await dlPage.evaluate(() => ({
      srcWidth: document.getElementById('dlpop-convert-src').getBoundingClientRect().width,
      dstWidth: document.getElementById('dlpop-convert-dst').getBoundingClientRect().width,
    }));
    assert.ok(
      dlpopConvertMetrics.srcWidth >= 96,
      `#dlpop-convert-src width (${dlpopConvertMetrics.srcWidth.toFixed(1)}px) at 340px is too narrow`
    );
    assert.ok(
      dlpopConvertMetrics.dstWidth >= 66,
      `#dlpop-convert-dst width (${dlpopConvertMetrics.dstWidth.toFixed(1)}px) at 340px is too narrow`
    );
    await dlPage.click('#dlpop-save-btn');
    await dlPage.click('#select-all-btn');
    await dlPage.setViewportSize({ width: 380, height: 800 });

    const assertAllDownloadsInTargetDir = async (minIdExclusive) => {
      const deadline = Date.now() + 5000;
      let items = [];
      while (Date.now() < deadline) {
        items = await dlPage.evaluate(async (minId) => {
          const all = await chrome.downloads.search({});
          return all.filter((it) => it.id > minId).map((it) => ({
            id: it.id,
            state: it.state,
            error: it.error || '',
            filename: it.filename || '',
          }));
        }, minIdExclusive);
        if (items.length > 0 && items.every((it) => it.state !== 'in_progress')) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      const resolvedRoot = path.resolve(downloadDir) + path.sep;
      assert.ok(items.length > 0, 'Expected chrome.downloads.search to record completed downloads');
      for (const it of items) {
        assert.equal(it.state, 'complete', `Download ${it.id} (${it.filename}) did not complete: ${it.error}`);
        assert.ok(
          path.resolve(it.filename).startsWith(resolvedRoot),
          `Download escaped isolated downloadDir (${resolvedRoot}): ${it.filename}`
        );
      }
    };

    const getMaxDownloadId = () =>
      dlPage.evaluate(async () => {
        const all = await chrome.downloads.search({});
        return all.reduce((m, it) => Math.max(m, it.id || 0), 0);
      });

    const runDownloadChecks = async (phaseLabel, { expectSubfolderOnDisk, checkSubfolderBatchAndZip = false }) => {
      const phaseStartDlId = await getMaxDownloadId();

      // 12A. Single-card download (twice -> tests MHS_001.png AND uniquification MHS_001 (1).png!)
      // Includes card backed by /img/bg-banner.png served as application/octet-stream in batch below
      await clearDirContentsSafe(downloadDir, context, extId);
      const firstCard = dlPage.locator('#gallery-grid .img-card').first();
      await firstCard.hover();
      await firstCard.locator('.card-dl-wrap > button.card-act-btn').click();
      const single1 = await waitForDiskFiles(downloadDir, 1, { page: dlPage, label: `${phaseLabel}:single1` });
      assert.deepEqual(single1, ['MHS_001.png'], `[${phaseLabel}] Single download must save MHS_001.png, got ${JSON.stringify(single1)}`);
      await assertValidPngOnDisk('MHS_001.png');

      await firstCard.hover();
      await firstCard.locator('.card-dl-wrap > button.card-act-btn').click();
      const singleDup = await waitForDiskFiles(downloadDir, 2, { page: dlPage, label: `${phaseLabel}:singleDup` });
      assert.deepEqual(
        singleDup,
        ['MHS_001 (1).png', 'MHS_001.png'],
        `[${phaseLabel}] Duplicate flat download must uniquify cleanly, got ${JSON.stringify(singleDup)}`
      );
      await assertValidPngOnDisk('MHS_001 (1).png');

      // 12A2. Explicit lossless Original pass-through download of application/octet-stream PNG (/img/bg-banner.png)
      await clearDirContentsSafe(downloadDir, context, extId);
      const octetCard = dlPage.locator('#gallery-grid .img-card[data-src*="bg-banner"]').first();
      await octetCard.hover();
      await octetCard.locator('.card-dl-wrap > button.card-act-btn').focus();
      await dlPage.keyboard.press('ArrowDown');
      await octetCard.locator('.card-dl-opt', { hasText: /Original/i }).click();
      const octetFiles = await waitForDiskFiles(downloadDir, 1, { page: dlPage, label: `${phaseLabel}:octetOriginal` });
      assert.deepEqual(
        octetFiles,
        ['MHS_001.png'],
        `[${phaseLabel}] Pass-through octet-stream PNG must keep .png (never UUID/.txt), got ${JSON.stringify(octetFiles)}`
      );
      await assertValidPngOnDisk('MHS_001.png');

      // 12B. Subfolder download ("Gallery") + duplicate uniquification
      await clearDirContentsSafe(downloadDir, context, extId);
      await dlPage.click('#select-all-btn');
      await dlPage.click('#dl-options-toggle');
      await dlPage.fill('#dlpop-subfolder', 'Gallery');
      await dlPage.uncheck('#dlpop-zip');
      await dlPage.click('#dlpop-save-btn');
      await dlPage.click('#select-all-btn'); // deselect all
      await firstCard.hover();
      await firstCard.locator('.card-dl-wrap > button.card-act-btn').click();
      const subFiles = await waitForDiskFiles(downloadDir, 1, { page: dlPage, label: `${phaseLabel}:subfolder` });
      assert.equal(subFiles.length, 1, `[${phaseLabel}] Expected 1 subfolder download, got ${JSON.stringify(subFiles)}`);
      if (expectSubfolderOnDisk) {
        assert.deepEqual(subFiles, ['Gallery/MHS_001.png']);
        await firstCard.hover();
        await firstCard.locator('.card-dl-wrap > button.card-act-btn').click();
        const subDup = await waitForDiskFiles(downloadDir, 2, { page: dlPage, label: `${phaseLabel}:subfolderDup` });
        assert.deepEqual(subDup, ['Gallery/MHS_001 (1).png', 'Gallery/MHS_001.png']);
        await assertValidPngOnDisk('Gallery/MHS_001 (1).png');
      } else {
        assert.ok(
          subFiles[0] === 'Gallery/MHS_001.png' || subFiles[0] === 'MHS_001.png',
          `[${phaseLabel}] Subfolder download under later-installed rival must keep MHS_001.png (never UUID), got ${JSON.stringify(subFiles)}`
        );
      }
      await assertValidPngOnDisk(subFiles[0]);

      if (checkSubfolderBatchAndZip && expectSubfolderOnDisk) {
        // Concurrent batch subfolder download (Gallery/MHS_001..003.png)
        await clearDirContentsSafe(downloadDir, context, extId);
        await dlPage.click('#select-all-btn');
        await dlPage.click('#download-btn');
        await dlPage.waitForFunction(() => !document.getElementById('dl-modal').hidden, null, { timeout: 5000 });
        await dlPage.locator('#dl-modal-actions button', { hasText: /^Download$/ }).click();
        await dlPage.waitForFunction(() => document.getElementById('dl-modal').hidden, null, { timeout: 15000 });
        const subBatch = await waitForDiskFiles(downloadDir, 3, { page: dlPage, label: `${phaseLabel}:subBatch` });
        assert.deepEqual(subBatch, ['Gallery/MHS_001.png', 'Gallery/MHS_002.png', 'Gallery/MHS_003.png']);
        for (const f of subBatch) await assertValidPngOnDisk(f);

        // Subfolder .ZIP download (Gallery/VSC E2E Fixture.zip)
        await clearDirContentsSafe(downloadDir, context, extId);
        await dlPage.click('#dl-options-toggle');
        await dlPage.check('#dlpop-zip');
        await dlPage.click('#dlpop-save-btn');
        await dlPage.click('#download-btn');
        const subZipFiles = await waitForDiskFiles(downloadDir, 1, { page: dlPage, label: `${phaseLabel}:subZip` });
        assert.deepEqual(subZipFiles, ['Gallery/VSC E2E Fixture.zip']);
        await dlPage.waitForFunction(() => document.getElementById('dl-modal').hidden, null, { timeout: 15000 });
        const subZipToast = await dlPage.evaluate(() => document.getElementById('toast')?.textContent?.trim() || '');
        assert.doesNotMatch(subZipToast, /ZIP failed:/i);
        await dlPage.click('#select-all-btn');
      }

      // Reset subfolder to empty for flat batch + ZIP checks
      await dlPage.click('#select-all-btn');
      await dlPage.click('#dl-options-toggle');
      await dlPage.fill('#dlpop-subfolder', '');
      await dlPage.uncheck('#dlpop-zip');
      await dlPage.click('#dlpop-save-btn');

      // 12C. Batch individual download (3 selected images -> MHS_001.png, MHS_002.png, MHS_003.png)
      await clearDirContentsSafe(downloadDir, context, extId);
      await dlPage.click('#download-btn');
      await dlPage.waitForFunction(() => !document.getElementById('dl-modal').hidden, null, { timeout: 5000 });
      await dlPage.locator('#dl-modal-actions button', { hasText: /^Download$/ }).click();
      await dlPage.waitForFunction(() => document.getElementById('dl-modal').hidden, null, { timeout: 15000 });
      const batchFiles = await waitForDiskFiles(downloadDir, 3, { page: dlPage, label: `${phaseLabel}:batch` });
      assert.deepEqual(
        batchFiles,
        ['MHS_001.png', 'MHS_002.png', 'MHS_003.png'],
        `[${phaseLabel}] Batch download must save MHS_001..003.png, got ${JSON.stringify(batchFiles)}`
      );
      for (const f of batchFiles) await assertValidPngOnDisk(f);

      // 12D. Batch .ZIP download -> VSC E2E Fixture.zip with EOCD + Central Directory + PNG magic verification
      await clearDirContentsSafe(downloadDir, context, extId);
      await dlPage.click('#dl-options-toggle');
      await dlPage.check('#dlpop-zip');
      await dlPage.click('#dlpop-save-btn');
      await dlPage.click('#download-btn');
      const zipFiles = await waitForDiskFiles(downloadDir, 1, { page: dlPage, label: `${phaseLabel}:zip` });
      await dlPage.waitForFunction(() => document.getElementById('dl-modal').hidden, null, { timeout: 15000 });
      const zipToast = await dlPage.evaluate(() => document.getElementById('toast')?.textContent?.trim() || '');
      assert.doesNotMatch(zipToast, /ZIP failed:/i, `[${phaseLabel}] Unexpected ZIP error toast: ${zipToast}`);
      assert.deepEqual(zipFiles, ['VSC E2E Fixture.zip'], `[${phaseLabel}] Expected VSC E2E Fixture.zip, got ${JSON.stringify(zipFiles)}`);
      const zipBuf = await fs.readFile(path.join(downloadDir, zipFiles[0]));
      const zipEntries = inspectZipArchiveEntries(zipBuf);
      assert.deepEqual(zipEntries.map((e) => e.name).sort(), ['MHS_001.png', 'MHS_002.png', 'MHS_003.png']);
      for (const entry of zipEntries) {
        assert.deepEqual(
          entry.payloadHead,
          [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
          `[${phaseLabel}] ZIP entry ${entry.name} has invalid PNG magic bytes`
        );
      }

      // Verify via chrome.downloads.search that every download completed inside isolated downloadDir
      await assertAllDownloadsInTargetDir(phaseStartDlId);

      // Deselect all & uncheck ZIP before next phase
      await dlPage.click('#dl-options-toggle');
      await dlPage.uncheck('#dlpop-zip');
      await dlPage.click('#dlpop-save-btn');
      await dlPage.click('#select-all-btn');
    };

    // Phase 1: Clean browser (including concurrent subfolder batch & subfolder ZIP)
    await runDownloadChecks('clean', { expectSubfolderOnDisk: true, checkSubfolderBatchAndZip: true });

    // Phase 2: Competing extension actively echoing suggest({ filename: item.filename }) installed AFTER MediaMan (worst case!)
    rivalExtDir = await createRivalDownloadsExtensionDir();
    const rivalLoadRes = await bcdp.send('Extensions.loadUnpacked', { path: rivalExtDir });
    rivalExtId = rivalLoadRes?.id;
    assert.ok(rivalExtId && rivalExtId.length > 10, `Invalid rival extensionId: ${rivalExtId}`);
    const rivalSw = await waitForExtensionServiceWorker(context, rivalExtId);
    await rivalSw.evaluate(() => { globalThis.__rivalIntercepts = []; });

    await runDownloadChecks('rival-onDeterminingFilename-after', { expectSubfolderOnDisk: false });

    // Phase 2B: On-page hover quick download while competing onDeterminingFilename rival is active (Side Panel CLOSED!)
    await dlPage.close();
    await clearDirContentsSafe(downloadDir, context, extId);
    await hoverPage.bringToFront();
    const rivalHover = await hoverAndGetQuickBtn('#ig-card');
    await hoverPage.waitForTimeout(300);
    await hoverPage.mouse.click(rivalHover.info.left + 15, rivalHover.info.top + 15);
    const rivalHoverFiles = await waitForDiskFiles(downloadDir, 1, { label: 'rival:quick-dl' });
    assert.deepEqual(
      rivalHoverFiles,
      ['MHS_001.png'],
      `On-page quick download under competing onDeterminingFilename rival must save MHS_001.png (never UUID), got ${JSON.stringify(rivalHoverFiles)}`
    );
    await assertValidPngOnDisk('MHS_001.png');

    // Prove rival SW actually intercepted all Phase 2 downloads (including on-page quick download) AND never observed a blob UUID!
    const rivalIntercepts = await rivalSw.evaluate(() => globalThis.__rivalIntercepts || []);
    assert.ok(
      rivalIntercepts.length >= 9,
      `Expected rival onDeterminingFilename listener to intercept >= 9 Phase 2 downloads, got ${rivalIntercepts.length}`
    );
    for (const rec of rivalIntercepts) {
      const leaf = String(rec.filename || '').split(/[\\/]/).pop() || '';
      assert.equal(
        UUID_FILENAME_RE.test(leaf),
        false,
        `Rival extension observed a blob UUID filename (${rec.filename}) for ${rec.url}`
      );
    }

    await hoverPage.close();
    await page.close();

    assert.deepEqual(errors, [], `Unexpected console/page errors: ${errors.join('; ')}`);
  } finally {
    if (bcdp && rivalExtId) {
      await bcdp.send('Extensions.uninstall', { id: rivalExtId }).catch(() => {});
    }
    if (context) {
      await context.close().catch(() => {});
    }
    if (profileDir) await fs.rm(profileDir, RM_RETRY_OPTS).catch(() => {});
    if (downloadDir) await fs.rm(downloadDir, RM_RETRY_OPTS).catch(() => {});
    if (rivalExtDir) await fs.rm(rivalExtDir, RM_RETRY_OPTS).catch(() => {});
  }
}

async function runRivalBeforeMediaManSuite(browserSpec, baseUrl) {
  let profileDir = null;
  let downloadDir = null;
  let rivalExtDir = null;
  let context = null;

  try {
    profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsc-e2e-rb-'));
    downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vsc-e2e-rb-dl-'));
    rivalExtDir = await createRivalDownloadsExtensionDir();
    await seedIsolatedDownloadPreferences(profileDir, downloadDir);

    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: browserSpec.executablePath,
      headless: false,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--enable-unsafe-extension-debugging',
      ],
    });
    const bcdp =
      (await context.browser()?.newBrowserCDPSession?.()) ||
      (await context.newCDPSession(context.pages()[0] || (await context.newPage())));
    await bcdp.send('Browser.setDownloadBehavior', { behavior: 'default' });

    // Load rival extension FIRST (common real-world user setup: IDM/Chrono installed before MediaMan)
    const { id: rivalId } = await bcdp.send('Extensions.loadUnpacked', { path: rivalExtDir });
    const rivalSw = await waitForExtensionServiceWorker(context, rivalId);
    const { id: extId } = await bcdp.send('Extensions.loadUnpacked', { path: DIST_DIR });
    await waitForExtensionServiceWorker(context, extId);

    const fixPage = await context.newPage();
    await fixPage.goto(`${baseUrl}/watch`, { waitUntil: 'domcontentloaded' });
    const dlPage = await context.newPage();
    await dlPage.setViewportSize({ width: 380, height: 800 });
    await dlPage.goto(`chrome-extension://${extId}/ui/images/images.html?mode=sidePanel`, { waitUntil: 'domcontentloaded' });
    const fixtureTabId = await dlPage.evaluate(async (origin) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((t) => typeof t.url === 'string' && t.url.startsWith(origin))?.id ?? -1;
    }, baseUrl);
    await dlPage.goto(`chrome-extension://${extId}/ui/images/images.html?mode=sidePanel&tabId=${fixtureTabId}`, {
      waitUntil: 'domcontentloaded',
    });
    await dlPage.waitForFunction(() => document.querySelectorAll('#gallery-grid .img-card').length === 3, null, { timeout: 10000 });

    // Configure Subfolder "Gallery" and verify STRICT subfolder preservation for single, batch, and ZIP!
    await dlPage.click('#select-all-btn');
    await dlPage.click('#dl-options-toggle');
    await dlPage.fill('#dlpop-subfolder', 'Gallery');
    await dlPage.uncheck('#dlpop-zip');
    await dlPage.click('#dlpop-save-btn');

    await dlPage.click('#download-btn');
    await dlPage.waitForFunction(() => !document.getElementById('dl-modal').hidden, null, { timeout: 5000 });
    await dlPage.locator('#dl-modal-actions button', { hasText: /^Download$/ }).click();
    await dlPage.waitForFunction(() => document.getElementById('dl-modal').hidden, null, { timeout: 15000 });
    const subBatch = await waitForDiskFiles(downloadDir, 3, { page: dlPage, label: 'rival-before:subBatch' });
    assert.deepEqual(subBatch, ['Gallery/MHS_001.png', 'Gallery/MHS_002.png', 'Gallery/MHS_003.png']);

    await clearDirContentsSafe(downloadDir, context, extId);
    await dlPage.click('#dl-options-toggle');
    await dlPage.check('#dlpop-zip');
    await dlPage.click('#dlpop-save-btn');
    await dlPage.click('#download-btn');
    const subZip = await waitForDiskFiles(downloadDir, 1, { page: dlPage, label: 'rival-before:subZip' });
    assert.deepEqual(subZip, ['Gallery/VSC E2E Fixture.zip']);
    const intercepts = await rivalSw.evaluate(() => globalThis.__rivalIntercepts || []);
    assert.ok(intercepts.length >= 4, `Expected earlier-installed rival to intercept >= 4 downloads, got ${intercepts.length}`);

    await dlPage.close();
    await fixPage.close();
  } finally {
    if (context) await context.close().catch(() => {});
    if (profileDir) await fs.rm(profileDir, RM_RETRY_OPTS).catch(() => {});
    if (downloadDir) await fs.rm(downloadDir, RM_RETRY_OPTS).catch(() => {});
    if (rivalExtDir) await fs.rm(rivalExtDir, RM_RETRY_OPTS).catch(() => {});
  }
}

async function main() {
  const { server, baseUrl } = await startFixtureServer();
  try {
    for (const spec of BROWSERS) {
      const start = performance.now();
      process.stdout.write(`Running E2E suite on ${spec.name}... `);
      await runBrowserSuite(spec, baseUrl);
      await runRivalBeforeMediaManSuite(spec, baseUrl);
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
