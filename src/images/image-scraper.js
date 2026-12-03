/**
 * VSC Image Downloader — On-Demand Page Image Scraper, Deep Scanner,
 * Area Region Capture Overlay & Live Page Highlighter.
 *
 * Injected strictly on demand via chrome.scripting.executeScript — zero idle overhead.
 */

import {
  IMG_EXT_RE,
  resolveAbsUrl,
  parseSrcset,
  extractCssUrls,
  buildHighResUpgrades,
} from './image-filters.js';
import {
  isBannedSvgNode,
  sanitizeSvgElement,
  parseSvgPixelDimensions,
} from './svg-sanitizer.js';

const DEEP_FRAME_ID = 'vsc-img-deep-scan-iframe';
const HIGHLIGHT_STYLE_ID = 'vsc-img-highlight-style';
const HIGHLIGHT_CLASS = 'vsc-img-selected-ring';
const REGION_HOST_ID = 'vsc-img-region-capture-host';

const LAZY_ATTRS = [
  'data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-image',
  'data-url', 'data-full-src', 'data-large-image', 'data-zoom-image',
  'data-hi-res-src', 'data-src-retina', 'data-old-hires', 'data-bg',
  'data-background', 'data-bg-src',
];

const HTML_URL_RE = /https?:\/\/[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=%-]+\.(?:avif|bmp|gif|ico|jpe?g|jfif|png|apng|svg|tiff?|webp)(?:[?#][^"'<>\\\s]*)?/gi;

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

  /**
   * Serializes an inline <svg> element safely:
   * - Reads getComputedStyle on LIVE elements BEFORE cloning
   * - Strips <script>, <foreignObject>, <iframe>, <object>, <embed>, on* handlers & non-# hrefs
   * - Inlines external referenced SVG-namespace <defs>
   * - Resolves numeric pixel width/height cleanly from viewBox / getBoundingClientRect
   */
  function serializeInlineSvg(svgEl) {
    try {
      const rect = svgEl.getBoundingClientRect ? svgEl.getBoundingClientRect() : null;
      const liveW = Math.round((rect && rect.width) || 0);
      const liveH = Math.round((rect && rect.height) || 0);

      const refIds = new Set();
      const collectFromLive = (node) => {
        if (!node || node.nodeType !== 1) return;
        const href = node.getAttribute('href') || node.getAttribute('xlink:href') || '';
        if (href.startsWith('#') && href.length > 1) refIds.add(href.slice(1));
        const styleAttr = node.getAttribute('style') || '';
        if (styleAttr.includes('#')) {
          for (const match of styleAttr.matchAll(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/g)) {
            if (match[1]) refIds.add(match[1]);
          }
        }
        try {
          const cs = window.getComputedStyle(node);
          for (const prop of ['clipPath', 'mask', 'filter', 'fill', 'stroke']) {
            const val = cs[prop];
            if (val && val.includes('#')) {
              const m = val.match(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/);
              if (m && m[1]) refIds.add(m[1]);
            }
          }
        } catch {
          // ignore
        }
        for (let c = node.firstElementChild; c; c = c.nextElementSibling) {
          collectFromLive(c);
        }
      };
      collectFromLive(svgEl);

      const clone = svgEl.cloneNode(true);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');

      if (!sanitizeSvgElement(clone)) return null;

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
      let width = parsedDims.width;
      let height = parsedDims.height;
      // Skip empty or zero-size hidden <svg> sprite containers (e.g., <defs>-only sheets)
      if ((width <= 0 && height <= 0) || clone.children.length === 0) return null;
      if (width > 0 && height > 0 && !clone.getAttribute('viewBox')) {
        clone.setAttribute('viewBox', `0 0 ${width} ${height}`);
      }
      if (width > 0) clone.setAttribute('width', String(Math.round(width)));
      if (height > 0) clone.setAttribute('height', String(Math.round(height)));

      const markup = new XMLSerializer().serializeToString(clone);
      if (!markup || markup.length > 1024 * 1024) return null;
      const encodedBytes = new TextEncoder().encode(markup);
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < encodedBytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, encodedBytes.subarray(i, i + chunk));
      }
      return {
        src: `data:image/svg+xml;base64,${btoa(bin)}`,
        width: Math.round(width || liveW || 0),
        height: Math.round(height || liveH || 0),
        alt: (svgEl.getAttribute('aria-label') || (svgEl.querySelector('title')?.textContent) || '').trim(),
      };
    } catch {
      return null;
    }
  }

  async function rescueBlobUrl(blobUrl) {
    if (!blobUrl || !/^blob:/i.test(blobUrl)) return '';
    try {
      const resp = await fetch(blobUrl);
      if (!resp.ok) return '';
      const blob = await resp.blob();
      if (!blob || blob.size === 0 || blob.size > 12 * 1024 * 1024) return '';
      if (!blob.type || !blob.type.toLowerCase().startsWith('image/')) return '';
      return await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        reader.readAsDataURL(blob);
      });
    } catch {
      return '';
    }
  }

  async function scrapeCurrentFrame(options = {}) {
    const includeUpgrades = options.includeHighResUpgrades !== false;
    const baseHref = document.baseURI || window.location.href;
    const map = new Map();
    const pendingBlobs = [];

    const addItem = (rawSrc, meta = {}) => {
      const src = resolveAbsUrl(rawSrc, baseHref);
      if (!src) return;
      const existing = map.get(src);
      if (existing) {
        if (!existing.alt && meta.alt) existing.alt = meta.alt;
        if (!existing.title && meta.title) existing.title = meta.title;
        if ((meta.width || 0) > (existing.width || 0)) existing.width = meta.width;
        if ((meta.height || 0) > (existing.height || 0)) existing.height = meta.height;
        if (meta.upgradedOriginal) existing.upgradedOriginal = true;
        return;
      }
      const srcType = meta.source || 'img';
      const entry = {
        src,
        source: srcType,
        sourceType: srcType,
        alt: String(meta.alt || '').trim().slice(0, 260),
        title: String(meta.title || '').trim().slice(0, 260),
        width: Number(meta.width || 0) || 0,
        height: Number(meta.height || 0) || 0,
        upgradedOriginal: Boolean(meta.upgradedOriginal),
        deepScan: Boolean(meta.deepScan),
      };
      map.set(src, entry);
      if (/^blob:/i.test(src) && pendingBlobs.length < 25) {
        pendingBlobs.push(entry);
      }

      if (includeUpgrades && !meta.upgradedOriginal && /^https?:\/\//i.test(src)) {
        for (const upUrl of buildHighResUpgrades(src)) {
          if (!map.has(upUrl)) {
            const upSource = `${srcType}+orig`;
            map.set(upUrl, {
              src: upUrl,
              source: upSource,
              sourceType: upSource,
              alt: entry.alt,
              title: entry.title,
              width: 0,
              height: 0,
              upgradedOriginal: true,
              deepScan: Boolean(meta.deepScan),
            });
          }
        }
      }
    };

    const roots = collectRootNodes(document);

    // 1. Metadata tags in <head>
    try {
      const metaTags = document.querySelectorAll(
        'meta[property="og:image"], meta[property="og:image:secure_url"], meta[name="twitter:image"], meta[name="twitter:image:src"], meta[itemprop="image"]'
      );
      for (const mt of metaTags) {
        const content = mt.getAttribute('content');
        if (content) addItem(content, { source: 'meta', title: document.title });
      }
      const linkTags = document.querySelectorAll(
        'link[rel="image_src"], link[rel="apple-touch-icon"], link[rel="apple-touch-icon-precomposed"], link[rel~="icon"]'
      );
      for (const lk of linkTags) {
        const href = lk.getAttribute('href');
        if (href) addItem(href, { source: 'meta', title: lk.getAttribute('rel') || 'icon' });
      }
    } catch {
      // ignore
    }

    // 2. Document + all open Shadow DOM roots
    let cssInspected = 0;
    const MAX_CSS_INSPECT = 6000;

    for (const root of roots) {
      for (const img of root.querySelectorAll('img')) {
        const alt = img.getAttribute('alt') || '';
        const title = img.getAttribute('title') || '';
        const w = img.naturalWidth || 0;
        const h = img.naturalHeight || 0;
        if (img.currentSrc) addItem(img.currentSrc, { source: 'img', alt, title, width: w, height: h });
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
          });
        }
        for (const attr of LAZY_ATTRS) {
          const val = img.getAttribute(attr);
          if (val) addItem(val, { source: 'lazy', alt, title });
        }
        for (const ssAttr of ['srcset', 'data-srcset']) {
          const ss = img.getAttribute(ssAttr);
          if (ss) {
            for (const u of parseSrcset(ss, baseHref)) addItem(u, { source: 'srcset', alt, title });
          }
        }
      }

      for (const source of root.querySelectorAll('source[srcset], source[data-srcset]')) {
        const fallbackImg = source.parentElement?.querySelector('img') || null;
        const alt = fallbackImg?.getAttribute('alt') || '';
        const title = fallbackImg?.getAttribute('title') || '';
        for (const attr of ['srcset', 'data-srcset']) {
          const ss = source.getAttribute(attr);
          if (ss) {
            for (const u of parseSrcset(ss, baseHref)) addItem(u, { source: 'picture', alt, title });
          }
        }
      }

      for (const inp of root.querySelectorAll('input[type="image" i]')) {
        if (inp.src) addItem(inp.src, { source: 'input', alt: inp.alt || '', title: inp.title || '' });
      }

      for (const v of root.querySelectorAll('video[poster]')) {
        const poster = v.getAttribute('poster');
        if (poster) addItem(poster, { source: 'video-poster', title: v.getAttribute('title') || '' });
      }

      for (const a of root.querySelectorAll('a[href]')) {
        const href = a.href || a.getAttribute('href') || '';
        if (IMG_EXT_RE.test(href)) {
          addItem(href, {
            source: 'link',
            title: (a.getAttribute('title') || a.textContent || '').trim().slice(0, 120),
          });
        }
      }

      let svgCount = 0;
      for (const svg of root.querySelectorAll('svg')) {
        if (svgCount >= 180) break;
        const ser = serializeInlineSvg(svg);
        if (ser && ser.src) {
          svgCount++;
          addItem(ser.src, { source: 'svg', alt: ser.alt, width: ser.width, height: ser.height });
        }
      }

      let canvasCount = 0;
      for (const cv of root.querySelectorAll('canvas')) {
        if (canvasCount >= 25) break;
        if ((cv.width || 0) < 32 || (cv.height || 0) < 32) continue;
        try {
          const dataUrl = cv.toDataURL('image/png');
          if (dataUrl && dataUrl.length > 200) {
            canvasCount++;
            addItem(dataUrl, {
              source: 'canvas',
              width: cv.width,
              height: cv.height,
              title: cv.getAttribute('aria-label') || 'Canvas Snapshot',
            });
          }
        } catch {
          // tainted canvas
        }
      }

      const allEls = root.querySelectorAll('*');
      for (let i = 0; i < allEls.length && cssInspected < MAX_CSS_INSPECT; i++) {
        const el = allEls[i];
        const tag = el.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'META' || tag === 'LINK' || tag === 'HEAD') {
          continue;
        }
        cssInspected++;

        for (const bgAttr of ['data-bg', 'data-background', 'data-bg-src', 'data-background-image']) {
          const val = el.getAttribute(bgAttr);
          if (val) {
            const urls = val.includes('url(') ? extractCssUrls(val, baseHref) : [val];
            for (const u of urls) addItem(u, { source: 'css-bg', title: el.getAttribute('aria-label') || '' });
          }
        }

        const inlineStyle = el.getAttribute('style');
        if (inlineStyle && inlineStyle.includes('url(')) {
          for (const u of extractCssUrls(inlineStyle, baseHref)) {
            addItem(u, { source: 'css-bg', title: el.getAttribute('aria-label') || '' });
          }
        }

        try {
          const cs = window.getComputedStyle(el);
          for (const prop of ['backgroundImage', 'maskImage', 'webkitMaskImage', 'listStyleImage']) {
            const val = cs[prop];
            if (val && val !== 'none' && val.includes('url(')) {
              for (const u of extractCssUrls(val, baseHref)) {
                addItem(u, { source: 'css-bg', title: el.getAttribute('aria-label') || '' });
              }
            }
          }
          if (cssInspected <= 2500) {
            for (const pseudo of ['::before', '::after']) {
              const pcs = window.getComputedStyle(el, pseudo);
              if (pcs.backgroundImage && pcs.backgroundImage !== 'none' && pcs.backgroundImage.includes('url(')) {
                for (const u of extractCssUrls(pcs.backgroundImage, baseHref)) addItem(u, { source: 'css-bg' });
              }
              if (pcs.content && pcs.content !== 'none' && pcs.content.includes('url(')) {
                for (const u of extractCssUrls(pcs.content, baseHref)) addItem(u, { source: 'css-bg' });
              }
            }
          }
        } catch {
          // ignore
        }
      }
    }

    // 3. Performance Resource Timing
    try {
      const perfEntries = performance.getEntriesByType('resource') || [];
      for (const pe of perfEntries) {
        if (!pe || typeof pe.name !== 'string') continue;
        if (typeof pe.responseStatus === 'number' && pe.responseStatus >= 400) continue;
        const ct = String(pe.contentType || '').split(';')[0].trim().toLowerCase();
        if (ct && !ct.startsWith('image/') && ct !== 'application/octet-stream') continue;
        const init = String(pe.initiatorType || '').toLowerCase();
        if (init === 'img' || init === 'image' || IMG_EXT_RE.test(pe.name)) {
          addItem(pe.name, { source: 'network' });
        }
      }
    } catch {
      // ignore
    }

    // 4. Bounded raw HTML sweep
    try {
      if (document.body) {
        const html = document.body.innerHTML;
        if (html && html.length <= 2 * 1024 * 1024) {
          HTML_URL_RE.lastIndex = 0;
          let m;
          let hits = 0;
          while ((m = HTML_URL_RE.exec(html)) !== null && hits < 400) {
            hits++;
            const cleaned = m[0].replace(/&amp;/gi, '&').replace(/[),;]+$/, '');
            addItem(cleaned, { source: 'html' });
          }
        }
      }
    } catch {
      // ignore
    }

    // 5. Rescue same-origin blob: URLs inside page context
    if (pendingBlobs.length > 0) {
      await Promise.all(
        pendingBlobs.map(async (entry) => {
          const rescued = await rescueBlobUrl(entry.src);
          if (rescued) {
            entry.originalBlobUrl = entry.src;
            entry.src = rescued;
            entry.source = 'blob';
            entry.sourceType = 'blob';
          }
        })
      );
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

  // ==================== DEEP SCAN (Cancellable Hidden Iframe Scroll + Pagination) ====================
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
    if (existing) try { existing.remove(); } catch { /* ignore */ }
  }

  function extractFromParsedDoc(doc, baseHref, outMap, includeUpgrades) {
    if (!doc) return;
    const put = (raw, meta = {}) => {
      const abs = resolveAbsUrl(raw, baseHref);
      if (!abs || outMap.has(abs)) return;
      outMap.set(abs, {
        src: abs,
        source: meta.source || 'deep',
        alt: String(meta.alt || '').trim().slice(0, 260),
        title: String(meta.title || '').trim().slice(0, 260),
        width: Number(meta.width || 0) || 0,
        height: Number(meta.height || 0) || 0,
        upgradedOriginal: Boolean(meta.upgradedOriginal),
        deepScan: true,
      });
      if (includeUpgrades && /^https?:\/\//i.test(abs)) {
        for (const up of buildHighResUpgrades(abs)) {
          if (!outMap.has(up)) {
            outMap.set(up, {
              src: up,
              source: 'deep+orig',
              alt: String(meta.alt || '').trim().slice(0, 260),
              title: String(meta.title || '').trim().slice(0, 260),
              width: 0,
              height: 0,
              upgradedOriginal: true,
              deepScan: true,
            });
          }
        }
      }
    };

    try {
      for (const root of collectRootNodes(doc)) {
        for (const img of root.querySelectorAll('img')) {
          const alt = img.getAttribute('alt') || '';
          const title = img.getAttribute('title') || '';
          if (img.currentSrc) put(img.currentSrc, { source: 'deep', alt, title, width: img.naturalWidth || 0, height: img.naturalHeight || 0 });
          const s = img.getAttribute('src');
          if (s) put(s, { source: 'deep', alt, title });
          for (const attr of LAZY_ATTRS) {
            const val = img.getAttribute(attr);
            if (val) put(val, { source: 'deep-lazy', alt, title });
          }
          for (const ssAttr of ['srcset', 'data-srcset']) {
            const ss = img.getAttribute(ssAttr);
            if (ss) for (const u of parseSrcset(ss, baseHref)) put(u, { source: 'deep-srcset', alt, title });
          }
        }
        for (const source of root.querySelectorAll('source[srcset], source[data-srcset]')) {
          for (const ssAttr of ['srcset', 'data-srcset']) {
            const ss = source.getAttribute(ssAttr);
            if (ss) for (const u of parseSrcset(ss, baseHref)) put(u, { source: 'deep-picture' });
          }
        }
        for (const el of root.querySelectorAll('[style*="background"]')) {
          for (const u of extractCssUrls(el.getAttribute('style') || '', baseHref)) put(u, { source: 'deep-bg' });
        }
      }
    } catch {
      // ignore
    }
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

  async function crawlPagination(outMap, maxPages, maxImages, includeUpgrades, signal, deadlineMs) {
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
        const resp = await fetch(nextUrl, { credentials: 'same-origin', signal: ctl.signal });
        if (!resp.ok) break;
        const ct = String(resp.headers.get('content-type') || '').toLowerCase();
        if (ct && !ct.includes('html')) break;
        const html = await resp.text();
        if (!html || html.length > 4 * 1024 * 1024) break;
        const parsed = new DOMParser().parseFromString(html, 'text/html');
        extractFromParsedDoc(parsed, nextUrl, outMap, includeUpgrades);

        HTML_URL_RE.lastIndex = 0;
        let m;
        let hits = 0;
        while ((m = HTML_URL_RE.exec(html)) !== null && hits < 200 && outMap.size < maxImages) {
          hits++;
          const cleaned = m[0].replace(/&amp;/gi, '&').replace(/[),;]+$/, '');
          const abs = resolveAbsUrl(cleaned, nextUrl);
          if (abs && !outMap.has(abs)) {
            outMap.set(abs, { src: abs, source: 'deep-page', alt: '', title: '', width: 0, height: 0, upgradedOriginal: false, deepScan: true });
            if (includeUpgrades && /^https?:\/\//i.test(abs)) {
              for (const up of buildHighResUpgrades(abs)) {
                if (!outMap.has(up)) {
                  outMap.set(up, { src: up, source: 'deep-page+orig', alt: '', title: '', width: 0, height: 0, upgradedOriginal: true, deepScan: true });
                }
              }
            }
          }
        }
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
          obs.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset', 'style'] });
        }
      } catch { /* ignore */ }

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
        if (done) {
          clearInterval(timer);
          if (obs) try { obs.disconnect(); } catch { /* ignore */ }
          resolve();
        }
      }, 35);
    });
  }

  async function runHiddenIframeScroll(outMap, maxImages, includeUpgrades, signal, deadlineMs) {
    if (window !== window.top || !/^https?:$/i.test(window.location.protocol)) {
      return { iframeUsed: false, reason: 'unsupported-context' };
    }
    const existing = document.getElementById(DEEP_FRAME_ID);
    if (existing) try { existing.remove(); } catch { /* ignore */ }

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

      await new Promise((r) => setTimeout(r, 260));
      const iWin = iframe.contentWindow;
      const iDoc = iframe.contentDocument;
      if (!iWin || !iDoc || signal?.aborted) {
        cleanup();
        return { iframeUsed: false, reason: 'no-doc' };
      }

      const origX = iWin.scrollX || 0;
      const origY = iWin.scrollY || 0;
      extractFromParsedDoc(iDoc, iWin.location.href, outMap, includeUpgrades);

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

        for (let q = 1; q <= 4; q++) {
          const y = Math.round(curY + ((targetY - curY) * q) / 4);
          try {
            if (iDoc.scrollingElement) iDoc.scrollingElement.scrollTop = y;
            iWin.scrollTo({ left: origX, top: y, behavior: 'auto' });
            const wEv = new iWin.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaMode: 0, deltaY: Math.round(delta / 4) });
            const sEv = new iWin.Event('scroll', { bubbles: true });
            iWin.dispatchEvent(wEv);
            iWin.dispatchEvent(sEv);
            iDoc.dispatchEvent(sEv);
          } catch { /* ignore */ }
        }

        const nearBottom = maxScrollY - targetY <= Math.max(400, viewH);
        await waitForDomSettle(
          iDoc,
          nearBottom
            ? { maxWaitMs: 1100, minWaitMs: 160, noChangeWaitMs: 420, quietWaitMs: 90 }
            : { maxWaitMs: 220, minWaitMs: 45, noChangeWaitMs: 90, quietWaitMs: 80 },
          signal
        );

        const beforeCount = outMap.size;
        extractFromParsedDoc(iDoc, iWin.location.href, outMap, includeUpgrades);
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
      extractFromParsedDoc(document, document.baseURI || window.location.href, outMap, includeUpgrades);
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

  // ==================== LIVE PAGE HIGHLIGHTING (VSC Rose Accent) ====================
  function clearHighlights() {
    try {
      for (const root of collectRootNodes(document)) {
        for (const el of root.querySelectorAll(`.${HIGHLIGHT_CLASS}`)) {
          el.classList.remove(HIGHLIGHT_CLASS);
        }
      }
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
                const u = resolveAbsUrl(img.currentSrc || img.src, document.baseURI);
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
