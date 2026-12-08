/**
 * Shared trusted-DOM image conversion & SVG sanitization engine.
 * Used identically by `ui/images/images.js` and `ui/offscreen/offscreen.js`
 * inside `chrome-extension://<id>` (immune to page CSP and Brave canvas farbling).
 */

import { formatToExtension, formatToMime } from './image-filters.js';
import {
  sanitizeSvgElement,
  sanitizeSvgText,
  parseSvgPixelDimensions,
} from './svg-sanitizer.js';
import {
  shouldConvertItem,
  canPassThroughLosslessly,
} from './image-pipeline.js';

export const MAX_CANVAS_EDGE = 8192;

const RECOGNIZED_IMAGE_FORMATS = new Set([
  'PNG', 'JPG', 'JPEG', 'WEBP', 'AVIF', 'SVG', 'GIF', 'BMP', 'ICO', 'TIFF', 'TIF',
]);

export function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function decodeDataUrl(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error('Malformed data URL');
  const meta = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const mime = (meta.split(';')[0] || 'image/png').toLowerCase();
  const isBase64 = /;base64/i.test(meta);
  if (isBase64) {
    return { bytes: base64ToUint8Array(payload), contentType: mime };
  }
  return { bytes: new TextEncoder().encode(decodeURIComponent(payload)), contentType: mime };
}

export function loadImageWithTimeout(src, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    let settled = false;
    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      img.src = '';
      reject(new Error('Image decode timeout'));
    }, timeoutMs);

    img.onload = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(img);
    };
    img.onerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      img.src = '';
      reject(new Error('Image load error'));
    };
    img.src = src;
  });
}

export function prepareSvgForRasterization(svgBytes, fallbackW, fallbackH, scale) {
  const svgText = new TextDecoder().decode(svgBytes);
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const parserErr = doc.querySelector('parsererror');
  const root = doc.documentElement;
  if (parserErr || !root || (root.localName || root.nodeName || '').toLowerCase() !== 'svg') {
    throw new Error('Malformed or invalid SVG payload');
  }
  if (!sanitizeSvgElement(root)) {
    throw new Error('Blocked unsafe SVG root element');
  }

  const parsed = parseSvgPixelDimensions(root, fallbackW || 512, fallbackH || 512);
  const baseW = parsed.width || 512;
  const baseH = parsed.height || 512;

  const mult = Math.max(1, Math.min(4, Number(scale) || 2));
  let targetW = Math.round(baseW * mult);
  let targetH = Math.round(baseH * mult);
  const maxDim = Math.max(targetW, targetH);
  if (maxDim > MAX_CANVAS_EDGE) {
    const ratio = MAX_CANVAS_EDGE / maxDim;
    targetW = Math.max(1, Math.round(targetW * ratio));
    targetH = Math.max(1, Math.round(targetH * ratio));
  }

  if (!root.getAttribute('viewBox')) {
    root.setAttribute('viewBox', `0 0 ${baseW} ${baseH}`);
  }
  root.setAttribute('width', `${targetW}px`);
  root.setAttribute('height', `${targetH}px`);
  const serialized = new XMLSerializer().serializeToString(root);
  return {
    svgBlob: new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' }),
    width: targetW,
    height: targetH,
  };
}

export function canvasToUint8Array(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) {
          reject(new Error('Canvas encoding returned empty blob'));
          return;
        }
        try {
          const buf = await blob.arrayBuffer();
          resolve(new Uint8Array(buf));
        } catch (err) {
          reject(err);
        }
      },
      mime,
      mime === 'image/png' ? undefined : quality
    );
  });
}

export function finalizePassThroughBytes(actualFmt, rawBytes, rawContentType) {
  let outBytes = rawBytes;
  const normFmt = String(actualFmt || '').trim().toUpperCase();
  const fallbackMime = rawContentType && /^image\//i.test(rawContentType) ? rawContentType : 'image/png';
  let outMime = RECOGNIZED_IMAGE_FORMATS.has(normFmt) ? formatToMime(normFmt) : fallbackMime;
  if (normFmt === 'SVG') {
    const rawSvgText = new TextDecoder().decode(rawBytes);
    const cleanSvg = sanitizeSvgText(rawSvgText);
    if (!cleanSvg) {
      throw new Error('Blocked unsafe or malformed SVG payload');
    }
    outBytes = new TextEncoder().encode(cleanSvg);
    outMime = 'image/svg+xml;charset=utf-8';
  }
  return {
    bytes: outBytes,
    ext: formatToExtension(normFmt || actualFmt),
    mime: outMime,
    format: normFmt || actualFmt,
  };
}

/**
 * Converts or losslessly passes through verified raw image bytes according to `opts`.
 * Always sanitizes SVG payloads (even on lossless Original pass-through).
 */
export async function convertImageBytes(raw, meta = {}, opts = {}) {
  const actualFmt = raw.detectedFormat;
  const targetFormat = opts.targetFormat || 'original';
  const convertSource = opts.convertSource ?? 'ALL';
  const maxEdge = Math.max(0, Number(opts.maxEdge) || 0);
  const quality = Math.max(0.5, Math.min(1, (Number(opts.quality) || 92) / 100));
  const svgScale = Math.max(1, Math.min(4, Number(opts.svgScale) || 2));
  const knownW = Number(meta.width) || 0;
  const knownH = Number(meta.height) || 0;

  if (canPassThroughLosslessly(actualFmt, targetFormat, convertSource, maxEdge, knownW, knownH)) {
    const pass = finalizePassThroughBytes(actualFmt, raw.bytes, raw.contentType);
    return { ...pass, width: knownW, height: knownH };
  }

  const wantConvert = shouldConvertItem(actualFmt, targetFormat, convertSource);
  const outFormat = wantConvert ? targetFormat : actualFmt === 'JPG' ? 'jpg' : actualFmt === 'WEBP' ? 'webp' : 'png';
  const outMime = formatToMime(outFormat);
  const outExt = formatToExtension(outFormat);

  let sourceBlob;
  let explicitW = 0;
  let explicitH = 0;
  if (actualFmt === 'SVG') {
    const prep = prepareSvgForRasterization(raw.bytes, knownW, knownH, svgScale);
    sourceBlob = prep.svgBlob;
    explicitW = prep.width;
    explicitH = prep.height;
  } else {
    sourceBlob = new Blob([raw.bytes], { type: raw.contentType || 'application/octet-stream' });
  }

  const tempUrl = URL.createObjectURL(sourceBlob);
  let canvas = null;
  try {
    const decoded = await loadImageWithTimeout(tempUrl, 12000);
    const natW = decoded.naturalWidth || 0;
    const natH = decoded.naturalHeight || 0;
    if (natW > 0 && natH > 0 && typeof opts.onDecodedDims === 'function') {
      opts.onDecodedDims(natW, natH);
    }
    let drawW = explicitW || natW || knownW || 1;
    let drawH = explicitH || natH || knownH || 1;

    if (canPassThroughLosslessly(actualFmt, targetFormat, convertSource, maxEdge, drawW, drawH)) {
      const pass = finalizePassThroughBytes(actualFmt, raw.bytes, raw.contentType);
      return { ...pass, width: drawW, height: drawH };
    }

    if (maxEdge > 0 && Math.max(drawW, drawH) > maxEdge) {
      const ratio = maxEdge / Math.max(drawW, drawH);
      drawW = Math.max(1, Math.round(drawW * ratio));
      drawH = Math.max(1, Math.round(drawH * ratio));
    }
    if (Math.max(drawW, drawH) > MAX_CANVAS_EDGE) {
      const ratio = MAX_CANVAS_EDGE / Math.max(drawW, drawH);
      drawW = Math.max(1, Math.round(drawW * ratio));
      drawH = Math.max(1, Math.round(drawH * ratio));
    }

    canvas = document.createElement('canvas');
    canvas.width = drawW;
    canvas.height = drawH;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (outMime === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, drawW, drawH);
    }
    ctx.drawImage(decoded, 0, 0, drawW, drawH);
    const outBytes = await canvasToUint8Array(canvas, outMime, quality);
    return {
      bytes: outBytes,
      ext: outExt,
      mime: outMime,
      format: outExt.toUpperCase(),
      width: drawW,
      height: drawH,
    };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    try { URL.revokeObjectURL(tempUrl); } catch { /* ignore */ }
  }
}
