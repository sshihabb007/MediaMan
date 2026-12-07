/**
 * MediaMan — On-Demand Page Image Scraper, High-Res JSON/DOM/SVG Discovery,
 * Deep Scanner, Area Region Capture Overlay & O(highlighted) Live Page Highlighter.
 *
 * Injected strictly on demand via chrome.scripting.executeScript — zero idle overhead.
 */

import {
  IMG_EXT_RE,
  isKnownImageCdnUrl,
  resolveAbsUrl,
  parseSrcsetEntries,
  extractCssUrls,
  buildHighResUpgrades,
  detectImageFormat,
} from './image-filters.js';
import {
  isBannedSvgNode,
  sanitizeSvgElement,
  sanitizeSvgText,
  sanitizeSvgDataUrl,
  parseSvgPixelDimensions,
} from './svg-sanitizer.js';
import { detectFormatFromBytes } from './url-safety.js';

const DEEP_FRAME_ID = 'vsc-img-deep-scan-iframe';
const HIGHLIGHT_STYLE_ID = 'vsc-img-highlight-style';
const HIGHLIGHT_CLASS = 'vsc-img-selected-ring';
const REGION_HOST_ID = 'vsc-img-region-capture-host';

const MAX_SCRAPE_ITEMS = 2000;
const MAX_INLINE_DATA_BYTES = 24 * 1024 * 1024;
const MAX_SCRIPT_SCAN_CHARS = 1500000;

const LAZY_ATTRS = [
  'data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-image',
  'data-url', 'data-full-src', 'data-full-url', 'data-full', 'data-fullsize',
  'data-full-image', 'data-large-image', 'data-large_image', 'data-large-file',
  'data-orig-file', 'data-original-src', 'data-zoom-image', 'data-zoom',
  'data-zoom-src', 'data-magnify-src', 'data-hi-res-src', 'data-high-res-src',
  'data-highres', 'data-hires', 'data-src-retina', 'data-old-hires',
  'data-2x', 'data-src-2x', 'data-retina', 'data-actualsrc',
  'data-pswp-src', 'data-lg-src', 'data-download-url',
  'data-bg', 'data-background', 'data-bg-src', 'data-background-image',
];

const LIGHTBOX_CONTAINER_SELECTOR =
  '[data-large_image],[data-zoom-image],[data-full-src],[data-full-url],[data-pswp-src],[data-lg-src],[data-original],[data-hires],[data-highres],[data-download-url]';

const BG_ATTR_SELECTOR = '[data-bg],[data-background],[data-bg-src],[data-background-image]';

const SKIP_CSS_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'META', 'LINK', 'HEAD', 'TITLE', 'BASE',
  'IMG', 'PICTURE', 'SOURCE', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME',
  'BR', 'HR', 'WBR', 'OPTION', 'OPTGROUP', 'COL', 'COLGROUP', 'PARAM', 'TRACK', 'TEMPLATE',
]);

const NON_VISUAL_SVG_CHILDREN = new Set(['defs', 'title', 'desc', 'metadata', 'style', 'symbol']);

/**
 * Linear-time O(N) HTTP image URL scanner (supports JSON-escaped `https:\/\/` & `\u0026`).
 * Replaces quadratic regexes so hostile pages cannot cause ReDoS.
 */
function scanTextForImageUrls(rawText, baseHref, onFound, maxHits = 300) {
  if (!rawText || typeof rawText !== 'string') return 0;
  let hits = 0;
  let i = 0;
  const len = rawText.length;

  while (i < len && hits < maxHits) {
    const idx = rawText.indexOf('http', i);
    if (idx < 0) break;

    let schemeEnd = -1;
    if (rawText.startsWith('https://', idx)) schemeEnd = idx + 8;
    else if (rawText.startsWith('http://', idx)) schemeEnd = idx + 7;
    else if (rawText.startsWith('https:\\/\\/', idx)) schemeEnd = idx + 10;
    else if (rawText.startsWith('http:\\/\\/', idx)) schemeEnd = idx + 9;
    else {
      i = idx + 4;
      continue;
    }

    let end = schemeEnd;
    const maxEnd = Math.min(len, idx + 2048);
    while (end < maxEnd) {
      const ch = rawText[end];
      if (
        ch === '"' || ch === "'" || ch === '<' || ch === '>' ||
        ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' ||
        ch === '`' || ch === '}' || ch === ']'
      ) {
        break;
      }
      // Allow JSON escapes (`\/` and `\u0026`), stop on other backslashes (e.g. `\"`, `\n`)
      if (ch === '\\') {
        const next = rawText[end + 1];
        if (next === '/') {
          end += 2;
          continue;
        }
        if (next === 'u' && rawText.slice(end, end + 6).toLowerCase() === '\\u0026') {
          end += 6;
          continue;
        }
        break;
      }
      end++;
    }

    i = end;
    if (end <= schemeEnd + 3) continue;

    let token = rawText.slice(idx, end);
    if (token.includes('\\')) {
      token = token.replace(/\\\//g, '/').replace(/\\u0026/gi, '&');
    }
    token = token.replace(/&amp;/gi, '&').replace(/[),;.]+$/, '');

    if (!IMG_EXT_RE.test(token) && !isKnownImageCdnUrl(token) && !detectImageFormat(token)) {
      continue;
    }
    const abs = resolveAbsUrl(token, baseHref);
    if (abs && onFound(abs)) {
      hits++;
    }
  }
  return hits;
}

(function initVscImageScraper() {
  try {
    if (window !== window.top && window.frameElement && window.frameElement.id === DEEP_FRAME_ID) {
      return;
    }
  } catch {
    // cross-origin frameElement access
  }

  if (globalThis.__vscImageScraperReady) return;
  globalThis.__vscImageScraperReady = true;

  const xmlSerializer = new XMLSerializer();
  const textEncoder = new TextEncoder();
  const highlightedEls = new Set();

  function collectRootNodes(rootDoc) {
    const roots = [rootDoc];
    const visited = new Set([rootDoc]);
    const queue = [rootDoc];
    let scanned = 0;
    const MAX_ELEMENTS = 18000;

    while (queue.length > 0 && scanned < MAX_ELEMENTS) {
      const curr = queue.shift();
      let all;
      try {
        all = curr.querySelectorAll('*');
      } catch {
        continue;
      }
      for (let i = 0; i < all.length && scanned < MAX_ELEMENTS; i++) {
        scanned++;
        const el = all[i];
        if (el.tagName === 'VSC-CONTROLLER') continue;
        if (el.shadowRoot && !visited.has(el.shadowRoot)) {
          visited.add(el.shadowRoot);
          roots.push(el.shadowRoot);
          queue.push(el.shadowRoot);
        }
      }
    }
    return roots;
  }

  function hasVisibleSvgContent(svgEl) {
    for (let c = svgEl.firstElementChild; c; c = c.nextElementSibling) {
      const local = String(c.localName || c.tagName || '').toLowerCase();
      if (!NON_VISUAL_SVG_CHILDREN.has(local)) return true;
    }
    return false;
  }

  /**
   * Serializes an inline <svg> element safely with early exit on hidden/empty sprite sheets,
   * preserving `currentColor`, inlining referenced SVG-namespace <defs>, and reporting exact byte size.
   */
  function serializeInlineSvg(svgEl) {
    try {
      if (!svgEl || svgEl.children.length === 0 || !hasVisibleSvgContent(svgEl)) return null;

      const rect = svgEl.getBoundingClientRect ? svgEl.getBoundingClientRect() : null;
      const liveW = Math.round((rect && rect.width) || 0);
      const liveH = Math.round((rect && rect.height) || 0);
      const earlyDims = parseSvgPixelDimensions(svgEl, liveW, liveH);
      if (earlyDims.width <= 0 && earlyDims.height <= 0) return null;

      const refIds = new Set();
      let computedInspections = 0;
      const MAX_SVG_STYLE_INSPECT = 160;
      const collectFromLive = (node) => {
        if (!node || node.nodeType !== 1) return;
        const local = String(node.localName || node.tagName || '').toLowerCase();
        if (local === 'defs' || local === 'symbol') return;

        const href = node.getAttribute('href') || node.getAttribute('xlink:href') || '';
        if (href.startsWith('#') && href.length > 1) refIds.add(href.slice(1));
        for (const aName of ['style', 'fill', 'stroke', 'clip-path', 'mask', 'filter']) {
          const av = node.getAttribute(aName);
          if (av && av.includes('#')) {
            for (const match of av.matchAll(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/g)) {
              if (match[1]) refIds.add(match[1]);
            }
          }
        }
        if (computedInspections < MAX_SVG_STYLE_INSPECT && (node.hasAttribute('class') || node.hasAttribute('id'))) {
          computedInspections++;
          try {
            const cs = window.getComputedStyle(node);
            for (const prop of ['clipPath', 'mask', 'filter', 'fill', 'stroke']) {
              const val = cs[prop];
              if (val && val.includes('#')) {
                const m = val.match(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/);
                if (m && m[1]) refIds.add(m[1]);
              }
            }
          } catch { /* ignore */ }
        }
        for (let c = node.firstElementChild; c; c = c.nextElementSibling) {
          collectFromLive(c);
        }
      };
      collectFromLive(svgEl);

      let inheritedColor = '';
      try {
        inheritedColor = window.getComputedStyle(svgEl).color || '';
      } catch { /* ignore */ }

      const clone = svgEl.cloneNode(true);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');

      if (!sanitizeSvgElement(clone)) return null;
      if (!hasVisibleSvgContent(clone)) return null;

      if (refIds.size > 0) {
        let defs = clone.querySelector('defs');
        for (const id of refIds) {
          const escId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '');
          if (clone.querySelector(`[id="${escId}"]`)) continue;
          const extNode = document.getElementById(id);
          if (
            extNode &&
            extNode.namespaceURI === 'http://www.w3.org/2000/svg' &&
            !svgEl.contains(extNode) &&
            !isBannedSvgNode(extNode)
          ) {
            const defClone = extNode.cloneNode(true);
            defClone.setAttribute('id', id);
            if (!sanitizeSvgElement(defClone)) continue;
            if (!defs) {
              defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
              clone.insertBefore(defs, clone.firstChild);
            }
            defs.appendChild(defClone);
          }
        }
      }

      const parsedDims = parseSvgPixelDimensions(clone, liveW, liveH);
      const width = parsedDims.width;
      const height = parsedDims.height;
      if ((width <= 0 && height <= 0) || clone.children.length === 0) return null;
      if (width > 0 && height > 0 && !clone.getAttribute('viewBox')) {
        clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
      }
      if (width > 0) clone.setAttribute('width', String(Math.round(width)));
      if (height > 0) clone.setAttribute('height', String(Math.round(height)));

      let markup = xmlSerializer.serializeToString(clone);
      if (inheritedColor && /currentColor/i.test(markup) && !clone.getAttribute('color')) {
        clone.setAttribute('color', inheritedColor);
        markup = xmlSerializer.serializeToString(clone);
      }
      if (!markup || markup.length > 1024 * 1024) return null;

      const encodedBytes = textEncoder.encode(markup);
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < encodedBytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, encodedBytes.subarray(i, i + chunk));
      }
      return {
        src: `data:image/svg+xml;base64,${btoa(bin)}`,
        width: Math.round(width || liveW || 0),
        height: Math.round(height || liveH || 0),
        fileSize: encodedBytes.length,
        alt: (svgEl.getAttribute('aria-label') || (svgEl.querySelector('title')?.textContent) || '').trim(),
      };
    } catch {
      return null;
    }
  }

  async function rescueBlobUrl(blobUrl, maxBytes = 12 * 1024 * 1024) {
    if (!blobUrl || !/^blob:/i.test(blobUrl)) return null;
    try {
      const resp = await fetch(blobUrl);
      if (!resp.ok) return null;
      const blob = await resp.blob();
      if (!blob || blob.size === 0 || blob.size > maxBytes) return null;
      let mime = (blob.type || '').split(';')[0].trim().toLowerCase();
      // Support untyped or application/octet-stream blobs via magic-byte inspection!
      if (!mime || !mime.startsWith('image/')) {
        const headBuf = await blob.slice(0, 4096).arrayBuffer();
        const detFmt = detectFormatFromBytes(new Uint8Array(headBuf), '');
        if (!detFmt) return null;
        const mimeMap = {
          PNG: 'image/png', JPG: 'image/jpeg', WEBP: 'image/webp', AVIF: 'image/avif',
          SVG: 'image/svg+xml', GIF: 'image/gif', BMP: 'image/bmp', ICO: 'image/x-icon', TIFF: 'image/tiff',
        };
        mime = mimeMap[detFmt] || 'image/png';
      }
      if (mime === 'image/svg+xml') {
        const rawText = await blob.text();
        const cleanSvg = sanitizeSvgText(rawText);
        if (!cleanSvg) return null;
        const encoded = new TextEncoder().encode(cleanSvg);
        if (encoded.byteLength === 0 || encoded.byteLength > maxBytes) return null;
        let bin = '';
        for (let i = 0; i < encoded.length; i += 8192) {
          bin += String.fromCharCode(...encoded.subarray(i, i + 8192));
        }
        return { dataUrl: `data:image/svg+xml;base64,${btoa(bin)}`, fileSize: encoded.byteLength, mime };
      }
      const typedBlob = blob.type === mime ? blob : new Blob([blob], { type: mime });
      const dataUrl = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        reader.readAsDataURL(typedBlob);
      });
      if (!dataUrl || !dataUrl.startsWith('data:image/')) return null;
      return { dataUrl, fileSize: blob.size, mime };
    } catch {
      return null;
    }
  }

  async function canvasToSafeDataUrl(cv, maxBytes = 6 * 1024 * 1024) {
    try {
      const blob = await new Promise((resolve) => {
        if (typeof cv.toBlob === 'function') {
          cv.toBlob((b) => resolve(b || null), 'image/png');
        } else {
          resolve(null);
        }
      });
      if (blob && blob.size > 0 && blob.size <= maxBytes) {
        const dataUrl = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
          reader.onerror = () => resolve('');
          reader.readAsDataURL(blob);
        });
        if (dataUrl && dataUrl.length > 200) return { dataUrl, fileSize: blob.size };
      }
      return null;
    } catch {
      return null;
    }
  }

  async function scrapeCurrentFrame(options = {}) {
    const includeUpgrades = options.includeHighResUpgrades !== false;
    const baseHref = document.baseURI || window.location.href;
    const map = new Map();
    const pendingBlobs = [];
    let inlineBytesUsed = 0;

    // Build zero-network PerformanceResourceTiming size/MIME lookup upfront!
    const perfMetaByUrl = new Map();
    try {
      const perfEntries = performance.getEntriesByType('resource') || [];
      for (const pe of perfEntries) {
        if (!pe || typeof pe.name !== 'string') continue;
        if (typeof pe.responseStatus === 'number' && pe.responseStatus >= 400) continue;
        const ct = String(pe.contentType || '').split(';')[0].trim().toLowerCase();
        const decodedSize = Number(pe.decodedBodySize) || 0;
        if (decodedSize > 0 || (ct && ct.startsWith('image/'))) {
          const prev = perfMetaByUrl.get(pe.name);
          if (!prev || decodedSize > prev.fileSize) {
            perfMetaByUrl.set(pe.name, { fileSize: decodedSize, mimeHint: ct });
          }
        }
      }
    } catch { /* ignore */ }

    const addItem = (rawSrc, meta = {}) => {
      let src = resolveAbsUrl(rawSrc, baseHref);
      if (!src) return false;
      const perf = perfMetaByUrl.get(src);
      const mergedSize = Math.max(Number(meta.fileSize || 0) || 0, perf?.fileSize || 0);
      const mergedMime = meta.mimeHint || perf?.mimeHint || '';

      const existing = map.get(src);
      if (existing) {
        if (!existing.alt && meta.alt) existing.alt = meta.alt;
        if (!existing.title && meta.title) existing.title = meta.title;
        if (mergedSize > (existing.fileSize || 0)) existing.fileSize = mergedSize;
        if (!existing.mimeHint && mergedMime) existing.mimeHint = mergedMime;
        if ((meta.hintWidth || 0) > (existing.hintWidth || 0)) existing.hintWidth = meta.hintWidth;
        // Atomic (width, height) update by pixel area so aspect ratios never mix!
        const newW = Number(meta.width || 0) || 0;
        const newH = Number(meta.height || 0) || 0;
        if (newW > 0 && newH > 0 && newW * newH > (existing.width || 0) * (existing.height || 0)) {
          existing.width = newW;
          existing.height = newH;
        }
        if (meta.upgradedOriginal) existing.upgradedOriginal = true;
        return false;
      }

      if (map.size >= MAX_SCRAPE_ITEMS) return false;

      // Sanitize scraped data:image/svg+xml strings (bounded) before returning them to extension UI
      if (/^data:image\/svg\+xml/i.test(src)) {
        const remaining = Math.max(0, MAX_INLINE_DATA_BYTES - inlineBytesUsed);
        if (remaining < 128) return false;
        const cleanDataUrl = sanitizeSvgDataUrl(src, Math.min(2 * 1024 * 1024, remaining));
        if (!cleanDataUrl) return false;
        inlineBytesUsed += cleanDataUrl.length;
        src = cleanDataUrl;
        if (map.has(src)) return false;
      }

      const srcType = meta.source || 'img';
      const entryW = Number(meta.width || 0) || 0;
      const entryH = Number(meta.height || 0) || 0;
      const entry = {
        src,
        source: srcType,
        sourceType: srcType,
        alt: String(meta.alt || '').trim().slice(0, 260),
        title: String(meta.title || '').trim().slice(0, 260),
        width: entryW,
        height: entryH,
        dimsExact: Boolean(meta.dimsExact && entryW > 0 && entryH > 0),
        hintWidth: Number(meta.hintWidth || 0) || 0,
        fileSize: mergedSize,
        sizeExact: mergedSize > 0,
        mimeHint: mergedMime,
        upgradedOriginal: Boolean(meta.upgradedOriginal),
        upgradedFrom: meta.upgradedFrom || '',
        deepScan: Boolean(meta.deepScan),
      };
      map.set(src, entry);
      if (/^blob:/i.test(src) && pendingBlobs.length < 40) {
        pendingBlobs.push(entry);
      }

      if (includeUpgrades && !meta.upgradedOriginal && /^https?:\/\//i.test(src)) {
        for (const upUrl of buildHighResUpgrades(src)) {
          if (!map.has(upUrl) && map.size < MAX_SCRAPE_ITEMS) {
            const upPerf = perfMetaByUrl.get(upUrl);
            const upSource = `${srcType}+orig`;
            map.set(upUrl, {
              src: upUrl,
              source: upSource,
              sourceType: upSource,
              alt: entry.alt,
              title: entry.title,
              width: 0,
              height: 0,
              hintWidth: Math.max(entry.width || 0, entry.hintWidth || 0, 2000),
              fileSize: upPerf?.fileSize || 0,
              mimeHint: upPerf?.mimeHint || '',
              upgradedOriginal: true,
              upgradedFrom: src,
              deepScan: Boolean(meta.deepScan),
            });
          }
        }
      }
      return true;
    };

    const addSrcset = (rawSrcset, sourceName, alt = '', title = '') => {
      const entries = parseSrcsetEntries(rawSrcset, baseHref);
      // Prioritize highest-resolution candidates first!
      entries.sort((a, b) => (b.descriptorWidth - a.descriptorWidth) || (b.descriptorDensity - a.descriptorDensity));
      for (const e of entries) {
        addItem(e.url, { source: sourceName, alt, title, hintWidth: e.descriptorWidth || Math.round(e.descriptorDensity * 800) });
      }
    };

    const roots = collectRootNodes(document);

    // 1. Metadata & Preload tags in <head>
    try {
      const metaTags = document.querySelectorAll(
        'meta[property="og:image"], meta[property="og:image:url"], meta[property="og:image:secure_url"], meta[name="twitter:image"], meta[property="twitter:image"], meta[name="twitter:image:src"], meta[itemprop="image"]'
      );
      for (const mt of metaTags) {
        const content = mt.getAttribute('content');
        if (content) addItem(content, { source: 'meta', title: document.title });
      }
      const linkTags = document.querySelectorAll(
        'link[rel="image_src"], link[rel="apple-touch-icon"], link[rel="apple-touch-icon-precomposed"], link[rel~="icon"], link[rel="preload"][as="image" i]'
      );
      for (const lk of linkTags) {
        const href = lk.getAttribute('href');
        if (href) addItem(href, { source: 'meta', title: lk.getAttribute('rel') || 'icon' });
        const imgSrcset = lk.getAttribute('imagesrcset');
        if (imgSrcset) addSrcset(imgSrcset, 'meta', '', lk.getAttribute('rel') || 'preload');
      }
    } catch { /* ignore */ }

    // 2. Document + all open Shadow DOM roots (global caps enforced across all shadow roots)
    let cssInspected = 0;
    let svgCount = 0;
    let canvasCount = 0;
    let pseudoChecked = 0;
    const MAX_CSS_INSPECT = 4500;
    let sliceStart = performance.now();

    for (const root of roots) {
      // 2a. <img> elements (including srcset, data-lazy-srcset, Amazon data-a-dynamic-image, and lazy attrs)
      for (const img of root.querySelectorAll('img')) {
        const alt = img.getAttribute('alt') || '';
        const title = img.getAttribute('title') || '';
        const w = img.naturalWidth || 0;
        const h = img.naturalHeight || 0;
        const hasNaturalDims = w > 0 && h > 0;
        if (img.currentSrc) {
          addItem(img.currentSrc, { source: 'img', alt, title, width: w, height: h, dimsExact: hasNaturalDims });
        }
        const attrSrc = img.getAttribute('src');
        if (attrSrc) {
          const absAttr = resolveAbsUrl(attrSrc, baseHref);
          const sameAsCurrent = !img.currentSrc || absAttr === img.currentSrc;
          addItem(attrSrc, {
            source: 'img',
            alt,
            title,
            width: sameAsCurrent ? w : 0,
            height: sameAsCurrent ? h : 0,
            dimsExact: sameAsCurrent && hasNaturalDims,
          });
        }
        for (const attr of LAZY_ATTRS) {
          const val = img.getAttribute(attr);
          if (val) addItem(val, { source: 'lazy', alt, title });
        }
        for (const ssAttr of ['srcset', 'data-srcset', 'data-lazy-srcset']) {
          const ss = img.getAttribute(ssAttr);
          if (ss) addSrcset(ss, 'srcset', alt, title);
        }
        // Amazon full-res dynamic image map: {"https://...": [w, h], ...}
        const dynJson = img.getAttribute('data-a-dynamic-image');
        if (dynJson && dynJson.startsWith('{') && dynJson.length < 32768) {
          try {
            const parsed = JSON.parse(dynJson);
            for (const [k, dims] of Object.entries(parsed)) {
              const dw = Array.isArray(dims) ? Number(dims[0]) || 0 : 0;
              const dh = Array.isArray(dims) ? Number(dims[1]) || 0 : 0;
              addItem(k, { source: 'lazy', alt, title, width: dw, height: dh });
            }
          } catch { /* ignore */ }
        }
      }

      // 2b. <picture><source>
      for (const source of root.querySelectorAll('source[srcset], source[data-srcset], source[data-lazy-srcset]')) {
        const fallbackImg = source.parentElement?.querySelector('img') || null;
        const alt = fallbackImg?.getAttribute('alt') || '';
        const title = fallbackImg?.getAttribute('title') || '';
        for (const attr of ['srcset', 'data-srcset', 'data-lazy-srcset']) {
          const ss = source.getAttribute(attr);
          if (ss) addSrcset(ss, 'picture', alt, title);
        }
      }

      // 2c. Lightbox / zoom container attributes on <a>, <div>, <figure>, <li> (PhotoSwipe, WooCommerce, Fancybox, lightGallery)
      for (const node of root.querySelectorAll(LIGHTBOX_CONTAINER_SELECTOR)) {
        if (node.tagName === 'IMG') continue;
        const title = node.getAttribute('title') || node.getAttribute('aria-label') || '';
        for (const attr of LAZY_ATTRS) {
          const val = node.getAttribute(attr);
          if (val) addItem(val, { source: 'lazy', title });
        }
      }

      // 2d. <input type="image">, <video poster/data-poster>, <a href> (including extensionless CDN links wrapping <img>)
      for (const inp of root.querySelectorAll('input[type="image" i]')) {
        if (inp.src) addItem(inp.src, { source: 'input', alt: inp.alt || '', title: inp.title || '' });
      }
      for (const v of root.querySelectorAll('video[poster], video[data-poster]')) {
        const poster = v.getAttribute('poster') || v.getAttribute('data-poster');
        if (poster) addItem(poster, { source: 'video-poster', title: v.getAttribute('title') || '' });
      }
      for (const a of root.querySelectorAll('a[href]')) {
        const href = a.href || a.getAttribute('href') || '';
        if (
          IMG_EXT_RE.test(href) ||
          (a.querySelector('img') && (isKnownImageCdnUrl(href) || detectImageFormat(href) !== ''))
        ) {
          addItem(href, {
            source: 'link',
            title: (a.getAttribute('title') || a.textContent || '').trim().slice(0, 120),
          });
        }
      }

      // 2e. Raster <image href/xlink:href> inside <svg> BEFORE sanitizeSvgElement strips external refs!
      for (const svgImg of root.querySelectorAll('svg image')) {
        const href = svgImg.getAttribute('href') || svgImg.getAttribute('xlink:href') || '';
        if (href && !href.startsWith('#')) {
          addItem(href, {
            source: 'img',
            alt: svgImg.getAttribute('aria-label') || '',
          });
        }
      }

      // 2f. Inline <svg> elements (global cap + time-sliced + skip nested <svg>)
      for (const svg of root.querySelectorAll('svg')) {
        if (svgCount >= 160 || inlineBytesUsed >= MAX_INLINE_DATA_BYTES) break;
        if (svg.parentElement?.closest?.('svg')) continue;
        if ((svgCount & 15) === 15 && performance.now() - sliceStart > 12) {
          await new Promise((r) => setTimeout(r, 0));
          sliceStart = performance.now();
        }
        const ser = serializeInlineSvg(svg);
        if (ser && ser.src) {
          svgCount++;
          inlineBytesUsed += ser.fileSize || 0;
          addItem(ser.src, {
            source: 'svg',
            alt: ser.alt,
            width: ser.width,
            height: ser.height,
            dimsExact: ser.width > 0 && ser.height > 0,
            fileSize: ser.fileSize || 0,
          });
        }
      }

      // 2g. <canvas> snapshots (async toBlob — off-main-thread PNG encoding!)
      for (const cv of root.querySelectorAll('canvas')) {
        if (canvasCount >= 20 || inlineBytesUsed >= MAX_INLINE_DATA_BYTES) break;
        if ((cv.width || 0) < 32 || (cv.height || 0) < 32) continue;
        const snap = await canvasToSafeDataUrl(cv, Math.min(6 * 1024 * 1024, MAX_INLINE_DATA_BYTES - inlineBytesUsed));
        if (snap) {
          canvasCount++;
          inlineBytesUsed += snap.fileSize;
          addItem(snap.dataUrl, {
            source: 'canvas',
            width: cv.width,
            height: cv.height,
            dimsExact: true,
            fileSize: snap.fileSize,
            title: cv.getAttribute('aria-label') || 'Canvas Snapshot',
          });
        }
      }

      // 2h. Targeted CSS data-bg* & inline style*="url(" / image-set sweeps (never truncated by MAX_CSS_INSPECT!)
      for (const el of root.querySelectorAll(BG_ATTR_SELECTOR)) {
        const lbl = el.getAttribute('aria-label') || '';
        for (const bgAttr of ['data-bg', 'data-background', 'data-bg-src', 'data-background-image']) {
          const val = el.getAttribute(bgAttr);
          if (!val) continue;
          const urls = val.includes('url(') || val.includes('image-set(') ? extractCssUrls(val, baseHref) : [val];
          for (const u of urls) addItem(u, { source: 'css-bg', title: lbl });
        }
      }
      for (const el of root.querySelectorAll('[style*="url("], [style*="image-set("]')) {
        const inlineStyle = el.getAttribute('style') || '';
        for (const u of extractCssUrls(inlineStyle, baseHref)) {
          addItem(u, { source: 'css-bg', title: el.getAttribute('aria-label') || '' });
        }
      }

      // 2i. Computed CSS background / mask / list-style / pseudo-elements (filtered & time-sliced!)
      const allEls = root.querySelectorAll('*');
      for (let i = 0; i < allEls.length && cssInspected < MAX_CSS_INSPECT; i++) {
        const el = allEls[i];
        if (el.namespaceURI === 'http://www.w3.org/2000/svg') continue;
        const tag = el.tagName;
        if (SKIP_CSS_TAGS.has(tag)) continue;
        cssInspected++;

        // Yield periodically (~12ms chunks) so large SPAs never suffer long-task freezes
        if ((cssInspected & 127) === 0 && performance.now() - sliceStart > 12) {
          await new Promise((r) => setTimeout(r, 0));
          sliceStart = performance.now();
        }

        try {
          const cs = window.getComputedStyle(el);
          const bg = cs.backgroundImage;
          if (bg && bg !== 'none' && (bg.includes('url(') || bg.includes('image-set('))) {
            for (const u of extractCssUrls(bg, baseHref)) {
              addItem(u, { source: 'css-bg', title: el.getAttribute('aria-label') || '' });
            }
          }
          const mask = cs.maskImage || cs.webkitMaskImage;
          if (mask && mask !== 'none' && (mask.includes('url(') || mask.includes('image-set('))) {
            for (const u of extractCssUrls(mask, baseHref)) {
              addItem(u, { source: 'css-bg', title: el.getAttribute('aria-label') || '' });
            }
          }
          if (tag === 'LI' || tag === 'UL' || tag === 'OL') {
            const lsi = cs.listStyleImage;
            if (lsi && lsi !== 'none' && lsi.includes('url(')) {
              for (const u of extractCssUrls(lsi, baseHref)) addItem(u, { source: 'css-bg' });
            }
          }
          if (pseudoChecked < 800 && (el.className || el.id)) {
            pseudoChecked++;
            for (const pseudo of ['::before', '::after']) {
              const pcs = window.getComputedStyle(el, pseudo);
              const content = pcs.content;
              if (!content || content === 'none' || content === 'normal') continue;
              if (content.includes('url(') || content.includes('image-set(')) {
                for (const u of extractCssUrls(content, baseHref)) addItem(u, { source: 'css-bg' });
              }
              const pbg = pcs.backgroundImage;
              if (pbg && pbg !== 'none' && (pbg.includes('url(') || pbg.includes('image-set('))) {
                for (const u of extractCssUrls(pbg, baseHref)) addItem(u, { source: 'css-bg' });
              }
            }
          }
        } catch { /* ignore */ }
      }
    }

    // 3. Performance Resource Timing (adds missed network images + exact decodedBodySize)
    try {
      const perfEntries = performance.getEntriesByType('resource') || [];
      for (const pe of perfEntries) {
        if (!pe || typeof pe.name !== 'string') continue;
        if (typeof pe.responseStatus === 'number' && pe.responseStatus >= 400) continue;
        const ct = String(pe.contentType || '').split(';')[0].trim().toLowerCase();
        if (ct && !ct.startsWith('image/') && ct !== 'application/octet-stream') continue;
        const init = String(pe.initiatorType || '').toLowerCase();
        if (init === 'img' || init === 'image' || ct.startsWith('image/') || IMG_EXT_RE.test(pe.name)) {
          addItem(pe.name, {
            source: 'network',
            fileSize: Number(pe.decodedBodySize) || 0,
            mimeHint: ct,
          });
        }
      }
    } catch { /* ignore */ }

    // 4. Bounded linear scan of embedded JSON/hydration/noscript/template payloads (FB/IG Relay, __NEXT_DATA__, JSON-LD)
    // Replaces unconditional document.body.innerHTML (saves 30-120ms & kills ReDoS!)
    try {
      let charsRead = 0;
      let scriptHits = 0;
      const nodes = document.querySelectorAll(
        'script[type="application/json"], script[type="application/ld+json"], script#__NEXT_DATA__, script:not([src]), noscript, template'
      );
      for (const node of nodes) {
        if (charsRead >= MAX_SCRIPT_SCAN_CHARS || scriptHits >= 350 || map.size >= MAX_SCRAPE_ITEMS) break;
        const text = node.tagName === 'TEMPLATE' ? (node.innerHTML || '') : (node.textContent || '');
        if (!text || text.length < 16) continue;
        const sliceLen = Math.min(text.length, MAX_SCRIPT_SCAN_CHARS - charsRead);
        const chunkText = sliceLen < text.length ? text.slice(0, sliceLen) : text;
        charsRead += chunkText.length;
        scriptHits += scanTextForImageUrls(
          chunkText,
          baseHref,
          (abs) => addItem(abs, { source: 'html' }),
          350 - scriptHits
        );
      }
    } catch { /* ignore */ }

    // 5. Rescue same-origin blob: URLs inside page context (bounded concurrency 4 + 24 MB inline budget)
    if (pendingBlobs.length > 0 && inlineBytesUsed < MAX_INLINE_DATA_BYTES) {
      // Prioritize larger rendered blobs first
      pendingBlobs.sort((a, b) => (b.width * b.height) - (a.width * a.height));
      let idx = 0;
      const worker = async () => {
        while (idx < pendingBlobs.length && inlineBytesUsed < MAX_INLINE_DATA_BYTES) {
          const entry = pendingBlobs[idx++];
          const remain = Math.min(12 * 1024 * 1024, MAX_INLINE_DATA_BYTES - inlineBytesUsed);
          if (remain <= 0) break;
          const rescued = await rescueBlobUrl(entry.src, remain);
          if (rescued && inlineBytesUsed + rescued.fileSize <= MAX_INLINE_DATA_BYTES) {
            inlineBytesUsed += rescued.fileSize;
            entry.originalBlobUrl = entry.src;
            entry.src = rescued.dataUrl;
            entry.fileSize = rescued.fileSize;
            entry.sizeExact = rescued.fileSize > 0;
            entry.mimeHint = rescued.mime;
            entry.source = 'blob';
            entry.sourceType = 'blob';
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, pendingBlobs.length) }, () => worker()));
    }

    return {
      ok: true,
      isTop: window === window.top,
      title: document.title || '',
      href: window.location.href || '',
      origin: window.location.origin || '',
      images: Array.from(map.values()),
    };
  }

  // ==================== DEEP SCAN (Cancellable Hidden Iframe Scroll + Streaming Pagination) ====================
  let deepScanAbortCtl = null;
  let deepScanIframeCleanup = null;

  function cancelDeepScan() {
    if (deepScanAbortCtl) {
      try { deepScanAbortCtl.abort(); } catch { /* ignore */ }
      deepScanAbortCtl = null;
    }
    if (typeof deepScanIframeCleanup === 'function') {
      try { deepScanIframeCleanup(); } catch { /* ignore */ }
      deepScanIframeCleanup = null;
    }
    const existing = document.getElementById(DEEP_FRAME_ID);
    if (existing) {
      try { existing.src = 'about:blank'; } catch { /* ignore */ }
      try { existing.remove(); } catch { /* ignore */ }
    }
  }

  function extractFromParsedDoc(doc, baseHref, outMap, includeUpgrades, visitedEls = null, maxImages = 800) {
    if (!doc || outMap.size >= maxImages) return;
    const put = (raw, meta = {}) => {
      if (outMap.size >= maxImages) return false;
      let abs = resolveAbsUrl(raw, baseHref);
      if (!abs) return false;
      if (/^data:image\/svg\+xml/i.test(abs)) {
        abs = sanitizeSvgDataUrl(abs);
        if (!abs) return false;
      }
      if (outMap.has(abs)) return false;
      const srcType = meta.source || 'deep';
      outMap.set(abs, {
        src: abs,
        source: srcType,
        sourceType: srcType,
        alt: String(meta.alt || '').trim().slice(0, 260),
        title: String(meta.title || '').trim().slice(0, 260),
        width: Number(meta.width || 0) || 0,
        height: Number(meta.height || 0) || 0,
        hintWidth: Number(meta.hintWidth || 0) || 0,
        upgradedOriginal: Boolean(meta.upgradedOriginal),
        upgradedFrom: meta.upgradedFrom || '',
        deepScan: true,
      });
      if (includeUpgrades && !meta.upgradedOriginal && /^https?:\/\//i.test(abs)) {
        for (const up of buildHighResUpgrades(abs)) {
          if (outMap.size >= maxImages) break;
          if (!outMap.has(up)) {
            outMap.set(up, {
              src: up,
              source: 'deep+orig',
              sourceType: 'deep+orig',
              alt: String(meta.alt || '').trim().slice(0, 260),
              title: String(meta.title || '').trim().slice(0, 260),
              width: 0,
              height: 0,
              hintWidth: Math.max(Number(meta.width || 0) || 0, 2000),
              upgradedOriginal: true,
              upgradedFrom: abs,
              deepScan: true,
            });
          }
        }
      }
      return true;
    };

    try {
      for (const root of collectRootNodes(doc)) {
        for (const img of root.querySelectorAll('img')) {
          if (visitedEls) {
            if (visitedEls.has(img) && img.naturalWidth > 0) continue;
            if (img.naturalWidth > 0) visitedEls.add(img);
          }
          const alt = img.getAttribute('alt') || '';
          const title = img.getAttribute('title') || '';
          if (img.currentSrc) put(img.currentSrc, { source: 'deep', alt, title, width: img.naturalWidth || 0, height: img.naturalHeight || 0 });
          const s = img.getAttribute('src');
          if (s) put(s, { source: 'deep', alt, title });
          for (const attr of LAZY_ATTRS) {
            const val = img.getAttribute(attr);
            if (val) put(val, { source: 'deep-lazy', alt, title });
          }
          for (const ssAttr of ['srcset', 'data-srcset', 'data-lazy-srcset']) {
            const ss = img.getAttribute(ssAttr);
            if (ss) {
              const entries = parseSrcsetEntries(ss, baseHref);
              entries.sort((a, b) => b.descriptorWidth - a.descriptorWidth);
              for (const e of entries) put(e.url, { source: 'deep-srcset', alt, title, hintWidth: e.descriptorWidth });
            }
          }
        }
        for (const source of root.querySelectorAll('source[srcset], source[data-srcset], source[data-lazy-srcset]')) {
          for (const ssAttr of ['srcset', 'data-srcset', 'data-lazy-srcset']) {
            const ss = source.getAttribute(ssAttr);
            if (ss) {
              const entries = parseSrcsetEntries(ss, baseHref);
              entries.sort((a, b) => b.descriptorWidth - a.descriptorWidth);
              for (const e of entries) put(e.url, { source: 'deep-picture', hintWidth: e.descriptorWidth });
            }
          }
        }
        for (const v of root.querySelectorAll('video[poster], video[data-poster]')) {
          const p = v.getAttribute('poster') || v.getAttribute('data-poster');
          if (p) put(p, { source: 'deep-poster' });
        }
        for (const a of root.querySelectorAll('a[href]')) {
          const href = a.getAttribute('href') || '';
          if (IMG_EXT_RE.test(href)) put(href, { source: 'deep-link' });
        }
        for (const svgImg of root.querySelectorAll('svg image')) {
          const href = svgImg.getAttribute('href') || svgImg.getAttribute('xlink:href') || '';
          if (href && !href.startsWith('#')) put(href, { source: 'deep' });
        }
        for (const el of root.querySelectorAll('[style*="url("], [style*="image-set("]')) {
          for (const u of extractCssUrls(el.getAttribute('style') || '', baseHref)) put(u, { source: 'deep-bg' });
        }
        for (const el of root.querySelectorAll(BG_ATTR_SELECTOR)) {
          for (const attr of ['data-bg', 'data-background', 'data-bg-src', 'data-background-image']) {
            const val = el.getAttribute(attr);
            if (val) put(val, { source: 'deep-bg' });
          }
        }
      }
    } catch { /* ignore */ }
  }

  function findNextPageUrl(doc, baseHref, visitedSet) {
    if (!doc) return '';
    const selectors = [
      'a.pagination__next[href]', 'a[rel="next"][href]', 'link[rel="next"][href]',
      'a.next[href]', '.next a[href]', 'a[aria-label*="Next" i][href]',
      'a[class*="next" i][href]', 'a[id*="next" i][href]',
    ];
    let baseOrigin = '';
    try { baseOrigin = new URL(baseHref).origin; } catch { /* ignore */ }

    const tryCandidate = (rawHref) => {
      const abs = resolveAbsUrl(rawHref, baseHref);
      if (!abs || visitedSet.has(abs)) return '';
      try {
        if (baseOrigin && new URL(abs).origin !== baseOrigin) return '';
      } catch {
        return '';
      }
      return abs;
    };

    for (const sel of selectors) {
      try {
        const el = doc.querySelector(sel);
        if (el) {
          const ok = tryCandidate(el.getAttribute('href'));
          if (ok) return ok;
        }
      } catch { /* ignore */ }
    }

    try {
      const inf = doc.querySelector('[data-infinite-scroll]');
      if (inf) {
        const cfg = JSON.parse(inf.getAttribute('data-infinite-scroll') || '{}');
        if (cfg && typeof cfg.path === 'string' && cfg.path.length < 120) {
          const el = doc.querySelector(cfg.path);
          if (el) {
            const ok = tryCandidate(el.getAttribute('href'));
            if (ok) return ok;
          }
        }
      }
    } catch { /* ignore */ }
    return '';
  }

  async function readBoundedText(resp, maxBytes = 4 * 1024 * 1024) {
    if (!resp.body || typeof resp.body.getReader !== 'function') {
      const txt = await resp.text();
      return txt.length <= maxBytes ? txt : '';
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let total = 0;
    let out = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return '';
          }
          out += decoder.decode(value, { stream: true });
        }
      }
      out += decoder.decode();
      return out;
    } catch {
      return '';
    }
  }

  async function crawlPagination(outMap, maxPages, maxImages, includeUpgrades, signal, deadlineMs) {
    const baseOrigin = window.location.origin;
    const visited = new Set([window.location.href]);
    let nextUrl = findNextPageUrl(document, document.baseURI || window.location.href, visited);
    let pages = 0;

    while (nextUrl && pages < maxPages && outMap.size < maxImages) {
      if ((signal && signal.aborted) || Date.now() >= deadlineMs) break;
      visited.add(nextUrl);
      pages++;
      const remainingMs = Math.max(1000, Math.min(6000, deadlineMs - Date.now()));
      const ctl = new AbortController();
      const onOuterAbort = () => ctl.abort();
      if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
      const timer = setTimeout(() => ctl.abort(), remainingMs);
      try {
        const resp = await fetch(nextUrl, { credentials: 'same-origin', redirect: 'follow', signal: ctl.signal });
        if (!resp.ok) break;
        // Guard against cross-origin redirects out of the active site
        try {
          if (resp.url && new URL(resp.url).origin !== baseOrigin) break;
        } catch { break; }
        const ct = String(resp.headers.get('content-type') || '').toLowerCase();
        if (ct && !ct.includes('html')) break;
        const html = await readBoundedText(resp, 4 * 1024 * 1024);
        if (!html) break;
        const parsed = new DOMParser().parseFromString(html, 'text/html');
        extractFromParsedDoc(parsed, nextUrl, outMap, includeUpgrades, null, maxImages);

        scanTextForImageUrls(
          html,
          nextUrl,
          (abs) => {
            if (outMap.size >= maxImages || outMap.has(abs)) return false;
            outMap.set(abs, {
              src: abs,
              source: 'deep-page',
              sourceType: 'deep-page',
              alt: '',
              title: '',
              width: 0,
              height: 0,
              upgradedOriginal: false,
              deepScan: true,
            });
            if (includeUpgrades && /^https?:\/\//i.test(abs)) {
              for (const up of buildHighResUpgrades(abs)) {
                if (!outMap.has(up) && outMap.size < maxImages) {
                  outMap.set(up, {
                    src: up,
                    source: 'deep-page+orig',
                    sourceType: 'deep-page+orig',
                    alt: '',
                    title: '',
                    width: 0,
                    height: 0,
                    upgradedOriginal: true,
                    upgradedFrom: abs,
                    deepScan: true,
                  });
                }
              }
            }
            return true;
          },
          200
        );
        nextUrl = findNextPageUrl(parsed, nextUrl, visited);
      } catch {
        break;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onOuterAbort);
      }
    }
    return { pagesVisited: 1 + pages };
  }

  function waitForDomSettle(doc, opts, signal) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) {
        resolve();
        return;
      }
      const start = Date.now();
      let lastMut = 0;
      let sawMut = false;
      const fingerprint = () => {
        try {
          const sh = Math.max(doc.body?.scrollHeight || 0, doc.documentElement?.scrollHeight || 0);
          return `${sh}|${doc.images ? doc.images.length : 0}`;
        } catch {
          return '0|0';
        }
      };
      let lastFp = fingerprint();

      let obs = null;
      try {
        obs = new MutationObserver(() => {
          sawMut = true;
          lastMut = Date.now();
        });
        const target = doc.documentElement || doc.body;
        if (target) {
          obs.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset'] });
        }
      } catch { /* ignore */ }

      const finish = () => {
        clearInterval(timer);
        if (signal) signal.removeEventListener('abort', finish);
        if (obs) try { obs.disconnect(); } catch { /* ignore */ }
        resolve();
      };
      if (signal) signal.addEventListener('abort', finish, { once: true });

      const timer = setInterval(() => {
        const now = Date.now();
        const elapsed = now - start;
        const fp = fingerprint();
        if (fp !== lastFp) {
          lastFp = fp;
          sawMut = true;
          lastMut = now;
        }
        const done =
          (signal && signal.aborted) ||
          elapsed >= opts.maxWaitMs ||
          (!sawMut && elapsed >= opts.noChangeWaitMs) ||
          (sawMut && elapsed >= opts.minWaitMs && now - lastMut >= opts.quietWaitMs);
        if (done) finish();
      }, 100);
    });
  }

  async function runHiddenIframeScroll(outMap, maxImages, includeUpgrades, signal, deadlineMs) {
    if (window !== window.top || !/^https?:$/i.test(window.location.protocol)) {
      return { iframeUsed: false, reason: 'unsupported-context' };
    }
    const existing = document.getElementById(DEEP_FRAME_ID);
    if (existing) {
      try { existing.src = 'about:blank'; } catch { /* ignore */ }
      try { existing.remove(); } catch { /* ignore */ }
    }

    const iframe = document.createElement('iframe');
    iframe.id = DEEP_FRAME_ID;
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('tabindex', '-1');
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    iframe.referrerPolicy = 'no-referrer-when-downgrade';
    iframe.style.cssText =
      'position:fixed!important;left:0!important;top:0!important;width:100vw!important;height:100vh!important;' +
      'opacity:0!important;pointer-events:none!important;border:0!important;z-index:-1!important;visibility:visible!important;';

    const cleanup = () => {
      try { iframe.onload = null; iframe.onerror = null; } catch { /* ignore */ }
      try { iframe.src = 'about:blank'; } catch { /* ignore */ }
      try { iframe.remove(); } catch { /* ignore */ }
      if (deepScanIframeCleanup === cleanup) deepScanIframeCleanup = null;
    };
    deepScanIframeCleanup = cleanup;

    try {
      const loaded = await new Promise((resolve) => {
        if (signal && signal.aborted) { resolve(false); return; }
        let settled = false;
        const finish = (ok) => {
          if (!settled) {
            settled = true;
            clearTimeout(loadTimeout);
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve(ok);
          }
        };
        const onAbort = () => finish(false);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        const loadTimeout = setTimeout(() => finish(false), Math.min(11000, Math.max(2000, deadlineMs - Date.now())));
        iframe.onload = () => {
          try {
            if (!iframe.contentWindow || !iframe.contentDocument || iframe.contentWindow.location.href === 'about:blank') return;
            finish(true);
          } catch {
            finish(false);
          }
        };
        iframe.onerror = () => finish(false);
        (document.body || document.documentElement).appendChild(iframe);
        setTimeout(() => {
          if (settled) return;
          try { iframe.src = window.location.href; } catch { finish(false); }
        }, 0);
      });

      if (!loaded || (signal && signal.aborted) || Date.now() >= deadlineMs) {
        cleanup();
        return { iframeUsed: false, reason: signal?.aborted ? 'canceled' : 'blocked-or-timeout' };
      }

      await new Promise((r) => setTimeout(r, 240));
      const iWin = iframe.contentWindow;
      const iDoc = iframe.contentDocument;
      if (!iWin || !iDoc || signal?.aborted) {
        cleanup();
        return { iframeUsed: false, reason: 'no-doc' };
      }

      const visitedEls = new WeakSet();
      const origX = iWin.scrollX || 0;
      const origY = iWin.scrollY || 0;
      extractFromParsedDoc(iDoc, iWin.location.href, outMap, includeUpgrades, visitedEls, maxImages);

      const getScrollHeight = () => Math.max(
        iDoc.body?.scrollHeight || 0,
        iDoc.documentElement?.scrollHeight || 0,
        iDoc.scrollingElement?.scrollHeight || 0
      );

      let stagnant = 0;
      for (let step = 0; step < 10 && outMap.size < maxImages; step++) {
        if (signal?.aborted || Date.now() >= deadlineMs) break;
        const prevHeight = getScrollHeight();
        const viewH = Math.max(400, iWin.innerHeight || 800);
        const maxScrollY = Math.max(0, prevHeight - viewH);
        if (maxScrollY <= 100) break;

        const curY = iWin.scrollY || 0;
        const delta = Math.max(3200, Math.min(9000, Math.round(viewH * 4.5)));
        const targetY = Math.min(maxScrollY, curY + delta);

        // Two-step scroll yielding a frame with abort & background-tab timeout safety (never hangs rAF!)
        for (const y of [Math.round((curY + targetY) / 2), targetY]) {
          if (signal?.aborted || Date.now() >= deadlineMs) break;
          try {
            iWin.scrollTo({ left: origX, top: y, behavior: 'auto' });
            iWin.dispatchEvent(new iWin.Event('scroll'));
          } catch { /* ignore */ }
          await new Promise((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              clearTimeout(t);
              signal?.removeEventListener?.('abort', finish);
              resolve();
            };
            const t = setTimeout(finish, 50);
            signal?.addEventListener?.('abort', finish, { once: true });
            requestAnimationFrame(finish);
          });
        }

        const nearBottom = maxScrollY - targetY <= Math.max(400, viewH);
        await waitForDomSettle(
          iDoc,
          nearBottom
            ? { maxWaitMs: 1100, minWaitMs: 160, noChangeWaitMs: 420, quietWaitMs: 90 }
            : { maxWaitMs: 220, minWaitMs: 60, noChangeWaitMs: 110, quietWaitMs: 90 },
          signal
        );

        const beforeCount = outMap.size;
        extractFromParsedDoc(iDoc, iWin.location.href, outMap, includeUpgrades, visitedEls, maxImages);
        const newHeight = getScrollHeight();
        const atBottom = Math.max(0, newHeight - viewH) - (iWin.scrollY || 0) <= 120;
        if (atBottom && newHeight <= prevHeight + 100 && outMap.size === beforeCount) {
          stagnant++;
          if (stagnant >= 2) break;
        } else {
          stagnant = 0;
        }
      }

      try { iWin.scrollTo({ left: origX, top: origY, behavior: 'auto' }); } catch { /* ignore */ }
      cleanup();
      return { iframeUsed: true, reason: 'ok' };
    } catch {
      cleanup();
      return { iframeUsed: false, reason: 'error' };
    }
  }

  async function runDeepScan(options = {}) {
    cancelDeepScan();
    const maxImages = Math.min(800, Math.max(50, Number(options.maxImages || 500)));
    const includeUpgrades = options.includeHighResUpgrades !== false;
    const outMap = new Map();
    const ctl = new AbortController();
    deepScanAbortCtl = ctl;
    const deadlineMs = Date.now() + 28000;

    try {
      extractFromParsedDoc(document, document.baseURI || window.location.href, outMap, includeUpgrades, null, maxImages);
      const [iframeRes, pageRes] = await Promise.all([
        runHiddenIframeScroll(outMap, maxImages, includeUpgrades, ctl.signal, deadlineMs),
        crawlPagination(outMap, 6, maxImages, includeUpgrades, ctl.signal, deadlineMs),
      ]);
      return {
        ok: true,
        canceled: ctl.signal.aborted,
        iframeUsed: Boolean(iframeRes && iframeRes.iframeUsed),
        pagesVisited: Math.max(1, Number(pageRes?.pagesVisited) || 1),
        reason: (iframeRes && iframeRes.reason) || 'ok',
        images: Array.from(outMap.values()),
      };
    } finally {
      if (deepScanAbortCtl === ctl) deepScanAbortCtl = null;
    }
  }

  // ==================== LIVE PAGE HIGHLIGHTING (O(highlighted) Clear) ====================
  function clearHighlights() {
    try {
      for (const el of highlightedEls) {
        if (el && el.isConnected && el.classList) el.classList.remove(HIGHLIGHT_CLASS);
      }
      highlightedEls.clear();
    } catch { /* ignore */ }
  }

  function applyHighlights(urls) {
    clearHighlights();
    if (!Array.isArray(urls) || urls.length === 0) return;
    try {
      const cssText =
        `.${HIGHLIGHT_CLASS}{outline:3px solid #f43f5e!important;outline-offset:2px!important;` +
        `box-shadow:0 0 0 4px rgba(244,63,94,0.32),0 0 18px rgba(244,63,94,0.5)!important;}`;
      const urlSet = new Set(urls);
      for (const root of collectRootNodes(document)) {
        let matched = false;
        for (const img of root.querySelectorAll('img')) {
          if (urlSet.has(img.currentSrc) || urlSet.has(img.src)) {
            img.classList.add(HIGHLIGHT_CLASS);
            highlightedEls.add(img);
            matched = true;
          }
        }
        if (matched) {
          const hasStyle = root === document
            ? document.getElementById(HIGHLIGHT_STYLE_ID)
            : root.querySelector(`#${HIGHLIGHT_STYLE_ID}`);
          if (!hasStyle) {
            const st = document.createElement('style');
            st.id = HIGHLIGHT_STYLE_ID;
            st.textContent = cssText;
            const host = root === document ? (document.head || document.documentElement) : root;
            if (host) host.appendChild(st);
          }
        }
      }
    } catch { /* ignore */ }
  }

  // ==================== REGION CAPTURE OVERLAY ====================
  let activeRegionCleanup = null;

  function cancelRegionCapture() {
    if (typeof activeRegionCleanup === 'function') {
      try { activeRegionCleanup(); } catch { /* ignore */ }
      activeRegionCleanup = null;
    }
    const existing = document.getElementById(REGION_HOST_ID);
    if (existing) try { existing.remove(); } catch { /* ignore */ }
  }

  function startRegionCapture() {
    cancelRegionCapture();
    if (window !== window.top) return Promise.resolve({ ok: false, canceled: true });

    return new Promise((resolve) => {
      try { window.focus(); } catch { /* ignore */ }
      const host = document.createElement('div');
      host.id = REGION_HOST_ID;
      host.style.cssText = 'position:fixed!important;inset:0!important;z-index:2147483647!important;margin:0!important;padding:0!important;';
      const shadow = host.attachShadow({ mode: 'closed' });

      const style = document.createElement('style');
      style.textContent =
        `:host{all:initial}` +
        `canvas{position:fixed;inset:0;width:100vw;height:100vh;cursor:crosshair;display:block;}` +
        `.hint{position:fixed;top:24px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:12px;` +
        `background:rgba(14,17,22,0.95);color:#f0f6fc;border:1px solid rgba(244,63,94,0.8);border-radius:10px;` +
        `padding:9px 14px;font:600 13px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,0.45);}` +
        `.cancel-btn{background:#21262d;color:#f0f6fc;border:1px solid #30363d;border-radius:6px;padding:4px 10px;` +
        `font:600 12px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;cursor:pointer;}` +
        `.cancel-btn:hover{background:#e11d48;border-color:#f43f5e;color:#fff;}` +
        `.dim{position:fixed;display:none;background:rgba(14,17,22,0.94);color:#fda4af;border:1px solid #f43f5e;` +
        `border-radius:6px;padding:3px 8px;font:700 11.5px ui-monospace,SFMono-Regular,Consolas,monospace;pointer-events:none;}`;

      const canvas = document.createElement('canvas');
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      canvas.width = vw;
      canvas.height = vh;
      const ctx = canvas.getContext('2d');

      const hint = document.createElement('div');
      hint.className = 'hint';
      const hintText = document.createElement('span');
      hintText.textContent = 'MediaMan Area Capture — Drag to select area (or press Esc)';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'cancel-btn';
      cancelBtn.textContent = 'Cancel';
      hint.appendChild(hintText);
      hint.appendChild(cancelBtn);

      const dimBadge = document.createElement('div');
      dimBadge.className = 'dim';

      shadow.appendChild(style);
      shadow.appendChild(canvas);
      shadow.appendChild(hint);
      shadow.appendChild(dimBadge);
      (document.documentElement || document.body).appendChild(host);

      const paintScrim = (rx, ry, rw, rh) => {
        ctx.clearRect(0, 0, vw, vh);
        ctx.fillStyle = 'rgba(14, 17, 22, 0.65)';
        ctx.fillRect(0, 0, vw, vh);
        if (rw > 1 && rh > 1) {
          ctx.globalCompositeOperation = 'destination-out';
          ctx.fillRect(rx, ry, rw, rh);
          ctx.globalCompositeOperation = 'source-over';
          ctx.strokeStyle = '#f43f5e';
          ctx.lineWidth = 2;
          ctx.strokeRect(rx + 1, ry + 1, Math.max(0, rw - 2), Math.max(0, rh - 2));
        }
      };
      paintScrim(0, 0, 0, 0);

      let dragging = false;
      let startX = 0;
      let startY = 0;
      let done = false;

      const finish = (result) => {
        if (done) return;
        done = true;
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('mousemove', onMouseMove, true);
        window.removeEventListener('mouseup', onMouseUp, true);
        window.removeEventListener('pagehide', onPageHide, true);
        try { canvas.width = 0; canvas.height = 0; } catch { /* ignore */ }
        try { host.remove(); } catch { /* ignore */ }
        activeRegionCleanup = null;
        resolve(result);
      };

      const onPageHide = () => finish({ ok: false, canceled: true });
      const onKeyDown = (ev) => {
        if (!ev || ev.isTrusted !== true) return;
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          finish({ ok: false, canceled: true });
        }
      };
      cancelBtn.addEventListener('click', (ev) => {
        if (!ev || ev.isTrusted !== true) return;
        ev.stopPropagation();
        finish({ ok: false, canceled: true });
      });

      const onMouseMove = (ev) => {
        if (!dragging || !ev || ev.isTrusted !== true) return;
        const cx = Math.max(0, Math.min(vw, ev.clientX));
        const cy = Math.max(0, Math.min(vh, ev.clientY));
        const rx = Math.min(startX, cx);
        const ry = Math.min(startY, cy);
        const rw = Math.abs(cx - startX);
        const rh = Math.abs(cy - startY);
        paintScrim(rx, ry, rw, rh);
        const dpr = window.devicePixelRatio || 1;
        dimBadge.style.display = 'block';
        dimBadge.textContent = `${Math.round(rw * dpr)} × ${Math.round(rh * dpr)} px`;
        dimBadge.style.left = `${Math.min(vw - 120, Math.max(8, rx + 6))}px`;
        dimBadge.style.top = `${Math.max(8, ry > 34 ? ry - 28 : ry + 8)}px`;
      };

      const onMouseUp = (ev) => {
        if (!dragging || !ev || ev.isTrusted !== true) return;
        dragging = false;
        const cx = Math.max(0, Math.min(vw, ev.clientX));
        const cy = Math.max(0, Math.min(vh, ev.clientY));
        const minX = Math.min(startX, cx);
        const minY = Math.min(startY, cy);
        const maxX = Math.max(startX, cx);
        const maxY = Math.max(startY, cy);
        const cssW = maxX - minX;
        const cssH = maxY - minY;
        if (cssW < 8 || cssH < 8) {
          finish({ ok: false, canceled: true });
          return;
        }

        const domHits = [];
        const seen = new Set();
        try {
          for (const root of collectRootNodes(document)) {
            for (const img of root.querySelectorAll('img')) {
              const r = img.getBoundingClientRect();
              if (r.width <= 2 || r.height <= 2) continue;
              if (r.left < maxX && r.right > minX && r.top < maxY && r.bottom > minY) {
                let u = resolveAbsUrl(img.currentSrc || img.src, document.baseURI);
                if (u && /^data:image\/svg\+xml/i.test(u)) {
                  u = sanitizeSvgDataUrl(u);
                }
                if (u && !seen.has(u)) {
                  seen.add(u);
                  domHits.push({
                    src: u,
                    source: 'region-dom',
                    alt: img.getAttribute('alt') || '',
                    title: img.getAttribute('title') || '',
                    width: img.naturalWidth || 0,
                    height: img.naturalHeight || 0,
                  });
                }
              }
            }
          }
        } catch { /* ignore */ }

        const dpr = window.devicePixelRatio || 1;
        const vv = window.visualViewport;
        const offX = vv ? vv.offsetLeft : 0;
        const offY = vv ? vv.offsetTop : 0;
        const scale = vv ? vv.scale : 1;
        const rect = {
          x: Math.max(0, Math.round((minX - offX) * dpr * scale)),
          y: Math.max(0, Math.round((minY - offY) * dpr * scale)),
          width: Math.max(1, Math.round(cssW * dpr * scale)),
          height: Math.max(1, Math.round(cssH * dpr * scale)),
        };
        finish({ ok: true, rect, domHits });
      };

      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('mousemove', onMouseMove, true);
      window.addEventListener('mouseup', onMouseUp, true);
      window.addEventListener('pagehide', onPageHide, true);

      canvas.addEventListener('mousedown', (ev) => {
        if (!ev || ev.button !== 0 || ev.isTrusted !== true) return;
        dragging = true;
        startX = Math.max(0, Math.min(vw, ev.clientX));
        startY = Math.max(0, Math.min(vh, ev.clientY));
        hint.style.display = 'none';
      });

      activeRegionCleanup = () => finish({ ok: false, canceled: true });
    });
  }

  globalThis.__vscScrapeFrameNow = scrapeCurrentFrame;

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!sender || sender.id !== chrome.runtime.id) return false;
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === 'VSC_SCRAPER_DEEP_SCAN') {
      runDeepScan(msg.options)
        .then((res) => sendResponse(res))
        .catch(() => sendResponse({ ok: false, images: [] }));
      return true;
    }
    if (msg.type === 'VSC_SCRAPER_CANCEL_DEEP_SCAN') {
      cancelDeepScan();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'VSC_SCRAPER_HIGHLIGHT') {
      applyHighlights(msg.urls);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'VSC_SCRAPER_CLEAR_HIGHLIGHT') {
      clearHighlights();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'VSC_SCRAPER_REGION_CAPTURE') {
      startRegionCapture()
        .then((res) => sendResponse(res))
        .catch(() => sendResponse({ ok: false, canceled: true }));
      return true;
    }
    if (msg.type === 'VSC_SCRAPER_CANCEL_REGION') {
      cancelRegionCapture();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})();
