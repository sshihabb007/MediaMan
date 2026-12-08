/**
 * MediaMan — Ephemeral MV3 Offscreen Conversion & Rival-Safe Blob Download Worker.
 * Runs exclusively in `chrome-extension://<id>` (immune to webpage CSP and Brave canvas farbling),
 * created lazily on demand by the Service Worker and closed once idle.
 */

import { base64ToUint8Array, convertImageBytes } from '../../images/image-converter.js';

const TRANSFER_CACHE_NAME = 'mediaman-xfer-v1';
const BLOB_SAFETY_TTL_MS = 5 * 60 * 1000;

const activeBlobs = new Map(); // Map<blobUrl, number(timerId)>

function trackBlobUrl(blobUrl) {
  const timer = setTimeout(() => {
    revokeTrackedBlob(blobUrl);
  }, BLOB_SAFETY_TTL_MS);
  activeBlobs.set(blobUrl, timer);
}

function revokeTrackedBlob(blobUrl) {
  if (!blobUrl || typeof blobUrl !== 'string') return;
  const timer = activeBlobs.get(blobUrl);
  if (timer !== undefined) {
    clearTimeout(timer);
    activeBlobs.delete(blobUrl);
  }
  try {
    URL.revokeObjectURL(blobUrl);
  } catch { /* ignore */ }
}

async function readAndDeleteTransferBytes(cacheKey, base64Fallback) {
  if (
    typeof cacheKey === 'string' &&
    cacheKey.startsWith('https://mediaman.invalid/__mm_xfer/') &&
    typeof caches !== 'undefined'
  ) {
    let cache = null;
    try {
      cache = await caches.open(TRANSFER_CACHE_NAME);
      const cachedResp = await cache.match(cacheKey);
      if (cachedResp) {
        const buf = await cachedResp.arrayBuffer();
        return new Uint8Array(buf);
      }
    } finally {
      if (cache) {
        try { await cache.delete(cacheKey); } catch { /* ignore */ }
      }
    }
  }
  if (typeof base64Fallback === 'string' && base64Fallback.length > 0) {
    return base64ToUint8Array(base64Fallback);
  }
  throw new Error('Missing image byte payload');
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string' || !msg.type.startsWith('VSC_OFFSCREEN_')) {
    return false;
  }
  // Strictly accept internal messages from our own Service Worker (never webpage tabs or other contexts)
  const expectedSwUrl = chrome.runtime.getURL('background.js');
  if (!sender || sender.id !== chrome.runtime.id || sender.tab || sender.url !== expectedSwUrl) {
    sendResponse({ ok: false, error: 'Forbidden' });
    return false;
  }

  if (msg.type === 'VSC_OFFSCREEN_PREPARE_BLOB') {
    (async () => {
      try {
        const rawBytes = await readAndDeleteTransferBytes(msg.cacheKey, msg.base64);
        const converted = await convertImageBytes(
          {
            bytes: rawBytes,
            contentType: msg.contentType || '',
            detectedFormat: msg.detectedFormat || 'PNG',
          },
          {
            width: Number(msg.width) || 0,
            height: Number(msg.height) || 0,
          },
          {
            targetFormat: msg.targetFormat || 'original',
            convertSource: msg.convertSource ?? 'ALL',
            maxEdge: Number(msg.maxEdge) || 0,
            quality: Number(msg.quality) || 92,
            svgScale: Number(msg.svgScale) || 2,
          }
        );

        const outBlob = new Blob([converted.bytes], { type: converted.mime || 'image/png' });
        const blobUrl = URL.createObjectURL(outBlob);
        trackBlobUrl(blobUrl);

        sendResponse({
          ok: true,
          blobUrl,
          ext: converted.ext,
          mime: converted.mime,
          format: converted.format,
          width: converted.width || Number(msg.width) || 0,
          height: converted.height || Number(msg.height) || 0,
        });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || 'Conversion failed' });
      }
    })();
    return true;
  }

  if (msg.type === 'VSC_OFFSCREEN_TRIGGER_ANCHOR') {
    try {
      const blobUrl = typeof msg.blobUrl === 'string' ? msg.blobUrl : '';
      const leafName = typeof msg.leafName === 'string' ? msg.leafName : 'image.png';
      if (!blobUrl || !activeBlobs.has(blobUrl) || !document.body) {
        sendResponse({ ok: false, error: 'Unknown blob URL' });
        return false;
      }
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = leafName;
      link.rel = 'noopener';
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      link.remove();
      sendResponse({ ok: true });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || 'Anchor trigger failed' });
    }
    return false;
  }

  if (msg.type === 'VSC_OFFSCREEN_REVOKE_BLOB') {
    revokeTrackedBlob(msg.blobUrl);
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
