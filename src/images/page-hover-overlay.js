/**
 * MediaMan On-Page Quick Download Hover Overlay
 *
 * Performance & Security Design:
 * - Zero idle DOM nodes, zero MutationObservers, zero storage reads at page load.
 * - Top-frame only (`window === window.top`), excluding Meet/Hangouts and non-HTTP(S).
 * - Attaches exactly 1 passive capture `pointermove` listener on `document`; hydrates
 *   `showOnPageDownloadButton` lazily from `chrome.storage.local` on first trusted hover.
 * - Single reused closed-ShadowDOM (`mode: 'closed'`) Top-Layer (`popover="manual"`) host
 *   mounted on `document.documentElement` (never mutates React/page trees).
 * - Anti-clickjacking & anti-TOCTOU gates: `ev.isTrusted`, `document.hasFocus()`,
 *   `>= 250ms` dwell/stability, host computed-style + parent + geometry + `elementFromPoint`
 *   occlusion check, and snapshotted `src` re-verification at click time.
 */

import {
  IMG_EXT_RE,
  isKnownImageCdnUrl,
  parseSrcsetEntries,
  extractCssUrls,
  isMetaImageCdnHost,
  extractMetaMediaIdentity,
  metaIdentitiesMatch,
  scoreMetaResolutionHint,
  isDisallowedUpgradeUrlHint,
  correlatesWithRawImage,
} from './image-filters.js';
import {
  PREFS_STORAGE_KEY,
  DEFAULT_ONPAGE_EXCLUDED_SITES,
  normalizeExcludedSitePattern,
  normalizeExcludedSitesList,
  isUrlExcludedForOnPageDownload,
  hasPathScopedExcludedSites,
} from './image-pipeline.js';

const EXCLUDED_HOSTS = new Set(['hangouts.google.com']);
const REGION_CAPTURE_HOST_ID = 'vsc-img-region-capture-host';

const BTN_SIZE = 30;
const BTN_INSET = 8;
const VIEWPORT_MARGIN = 6;
const MIN_SQUARE_EDGE = 120;
const MIN_WIDE_LONG_EDGE = 150;
const MIN_WIDE_SHORT_EDGE = 80;
const DWELL_MS = 250;
const MENU_DWELL_MS = 140;
const MOVE_RESET_PX = 8;
const MENU_OPEN_DELAY_MS = 280;
const MENU_CLOSE_DELAY_MS = 180;
const HIDE_LEAVE_DELAY_MS = 140;
const FEEDBACK_DURATION_MS = 1400;
const MAX_BLOB_RESCUE_BYTES = 16 * 1024 * 1024;
const MAX_HIT_ELEMENTS = 12;
const MAX_BG_HIT_ELEMENTS = 6;
const MAX_SHADOW_DEPTH = 4;

const SUPPORTED_PICTURE_TYPES = new Set([
  '',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

const HIGH_RES_LAZY_ATTRS = [
  'data-orig-file',
  'data-original',
  'data-full-src',
  'data-full-url',
  'data-full',
  'data-zoom-image',
  'data-large_image',
  'data-large-src',
  'data-old-hires',
  'data-hi-res-src',
  'data-highres',
  'data-pswp-src',
  'data-raw-src',
  'data-src',
  'data-lazy-src',
  'data-bg-hidpi',
  'data-bg',
  'data-bg-src',
  'data-background-image',
];

const LIGHTBOX_ANCESTOR_SELECTOR =
  '[data-pswp-src], [data-fancybox], [data-zoom-image], [data-large-src], [data-orig-file], [data-full-src], a[href]';

const MAX_SCRIPT_SCAN_CHARS = 2000000;
const MAX_HOVER_CANDIDATES = 8;

const SVG_NS = 'http://www.w3.org/2000/svg';

function isContextInvalidated(error) {
  return Boolean(error?.message?.includes('Extension context invalidated'));
}

export function isQualifyingImageRect(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 || h <= 0) return false;
  if (w >= MIN_SQUARE_EDGE && h >= MIN_SQUARE_EDGE) return true;
  return Math.max(w, h) >= MIN_WIDE_LONG_EDGE && Math.min(w, h) >= MIN_WIDE_SHORT_EDGE;
}

export function computeButtonPosition(rect, vw, vh) {
  if (!rect || vw <= 0 || vh <= 0) return null;
  const visLeft = Math.max(0, rect.left);
  const visRight = Math.min(vw, rect.right);
  const visTop = Math.max(0, rect.top);
  const visBottom = Math.min(vh, rect.bottom);
  if (visRight - visLeft < 60 || visBottom - visTop < 60) return null;

  const rawX = Math.min(visRight - BTN_SIZE - BTN_INSET, vw - BTN_SIZE - VIEWPORT_MARGIN);
  const maxY = Math.min(visBottom - BTN_SIZE - VIEWPORT_MARGIN, vh - BTN_SIZE - VIEWPORT_MARGIN);
  const x = Math.round(Math.max(visLeft + VIEWPORT_MARGIN, Math.max(VIEWPORT_MARGIN, rawX)));
  const y = Math.round(Math.max(VIEWPORT_MARGIN, Math.min(visTop + BTN_INSET, maxY)));
  return { x, y };
}

export function inferFormatLabelFromUrl(rawUrl) {
  const u = String(rawUrl || '').trim();
  if (!u) return '';
  if (/^data:image\//i.test(u)) {
    const m = u.match(/^data:image\/([a-z0-9+.-]+)/i);
    const sub = (m?.[1] || '').toLowerCase();
    if (sub === 'jpeg' || sub === 'jpg') return 'JPG';
    if (sub === 'png') return 'PNG';
    if (sub === 'webp') return 'WEBP';
    if (sub === 'gif') return 'GIF';
    if (sub.includes('svg')) return 'SVG';
    if (sub === 'avif') return 'AVIF';
    if (sub === 'bmp') return 'BMP';
    if (sub.includes('icon')) return 'ICO';
    return '';
  }
  try {
    const parsed = new URL(u);
    const extMatch = parsed.pathname.match(/\.([a-z0-9]{2,5})$/i);
    const ext = (extMatch?.[1] || '').toLowerCase();
    if (ext === 'jpg' || ext === 'jpeg' || ext === 'jfif') return 'JPG';
    if (ext === 'png') return 'PNG';
    if (ext === 'webp') return 'WEBP';
    if (ext === 'gif') return 'GIF';
    if (ext === 'svg') return 'SVG';
    if (ext === 'avif') return 'AVIF';
    if (ext === 'bmp') return 'BMP';
    if (ext === 'ico') return 'ICO';
    const fm = (parsed.searchParams.get('format') || parsed.searchParams.get('fm') || '').toLowerCase();
    if (fm === 'jpg' || fm === 'jpeg') return 'JPG';
    if (fm === 'png') return 'PNG';
    if (fm === 'webp') return 'WEBP';
    if (fm === 'avif') return 'AVIF';
  } catch { /* ignore */ }
  return '';
}

export function isOpenableHttpUrl(raw) {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f]/.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || !parsed.hostname) return false;
    return true;
  } catch {
    return false;
  }
}

function isSupportedCandidateUrl(url, pageOrigin) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return isOpenableHttpUrl(trimmed);
  if (/^data:image\//i.test(trimmed)) return trimmed.length <= 22 * 1024 * 1024;
  if (pageOrigin && trimmed.startsWith(`blob:${pageOrigin}/`)) return trimmed.length <= 512;
  return false;
}

function resolveAbsoluteUrl(raw, baseUri) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^(data:image\/|blob:)/i.test(s)) return s;
  try {
    return new URL(s, baseUri).href;
  } catch {
    return '';
  }
}

function isElementVisible(el) {
  try {
    const cs = window.getComputedStyle(el);
    if (!cs) return false;
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (parseFloat(cs.opacity) < 0.2) return false;
    return true;
  } catch {
    return false;
  }
}

function parseAndRankSrcsetEntries(rawSrcset, baseUri) {
  if (!rawSrcset) return [];
  const entries = parseSrcsetEntries(rawSrcset, baseUri);
  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e?.url || !isOpenableHttpUrl(e.url) || isDisallowedUpgradeUrlHint(e.url)) continue;
    const estWidth = e.descriptorWidth > 0 ? e.descriptorWidth : e.descriptorDensity > 0 ? e.descriptorDensity * 800 : 0;
    const metaBonus = scoreMetaResolutionHint(e.url);
    out.push({
      url: e.url,
      descriptorWidth: e.descriptorWidth,
      descriptorDensity: e.descriptorDensity,
      score: estWidth * estWidth + metaBonus,
    });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

function collectPictureSrcsetEntries(imgEl, baseUri = document.baseURI) {
  const rawParts = [];
  for (const attr of ['srcset', 'data-srcset', 'data-lazy-srcset']) {
    const v = imgEl.getAttribute?.(attr) || '';
    if (v) rawParts.push(v);
  }
  const parent = imgEl.parentElement;
  if (parent && parent.tagName === 'PICTURE') {
    const sources = parent.children;
    for (let i = 0; i < sources.length && i < 12; i++) {
      const ch = sources[i];
      if (ch.tagName !== 'SOURCE') continue;
      const type = String(ch.getAttribute('type') || '').split(';')[0].trim().toLowerCase();
      if (!SUPPORTED_PICTURE_TYPES.has(type)) continue;
      const media = String(ch.getAttribute('media') || '').trim();
      if (media) {
        try {
          if (typeof window.matchMedia !== 'function' || !window.matchMedia(media).matches) continue;
        } catch {
          continue;
        }
      }
      // Inspect ALL matching <source> elements (e.g. WebP + JPEG fallbacks) rather than breaking on the first
      for (const attr of ['srcset', 'data-srcset', 'data-lazy-srcset']) {
        const v = ch.getAttribute(attr) || '';
        if (v) rawParts.push(v);
      }
    }
  }
  const byUrl = new Map();
  for (let i = 0; i < rawParts.length; i++) {
    const parsed = parseAndRankSrcsetEntries(rawParts[i], baseUri);
    for (let j = 0; j < parsed.length; j++) {
      const cur = parsed[j];
      const prev = byUrl.get(cur.url);
      if (!prev || cur.score > prev.score) byUrl.set(cur.url, cur);
    }
  }
  const ranked = Array.from(byUrl.values());
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

function collectPictureSrcset(imgEl, baseUri = document.baseURI) {
  // Sort highest-resolution entries FIRST before capping length so trailing Meta URLs are never truncated mid-signature
  const ranked = collectPictureSrcsetEntries(imgEl, baseUri);
  const kept = [];
  let totalLen = 0;
  for (let i = 0; i < ranked.length && kept.length < 10; i++) {
    const e = ranked[i];
    const desc = e.descriptorWidth > 0 ? ` ${e.descriptorWidth}w` : e.descriptorDensity > 0 ? ` ${e.descriptorDensity}x` : '';
    const token = `${e.url}${desc}`;
    if (totalLen + token.length + 2 > 8192) continue;
    kept.push(token);
    totalLen += token.length + 2;
  }
  return kept.join(', ');
}

function extractCssBgUrls(el, baseUri = document.baseURI) {
  try {
    const cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.2) {
      return [];
    }
    const bg = cs.backgroundImage;
    if (!bg || bg === 'none') return [];
    return extractCssUrls(bg, baseUri);
  } catch {
    return [];
  }
}

function extractCssBgUrl(el) {
  const urls = extractCssBgUrls(el, document.baseURI);
  // In CSS image-set(url(1x) 1x, url(2x) 2x), higher-density candidates typically appear last
  return urls.length > 0 ? urls[urls.length - 1] : '';
}

function unescapeEmbeddedUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/\\\\\//g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/\\u003f/gi, '?')
    .replace(/\\u0025/gi, '%')
    .replace(/\\u002f/gi, '/')
    .replace(/&amp;/gi, '&')
    .trim();
}

function extractQuotedUrlAt(text, hitIdx) {
  const maxBack = Math.max(0, hitIdx - 2048);
  let start = hitIdx;
  while (start > maxBack) {
    const ch = text.charCodeAt(start - 1);
    if (ch === 34 || ch === 39 || ch === 60 || ch === 62 || ch === 32 || ch === 10 || ch === 13 || ch === 9) {
      break;
    }
    start--;
  }
  const maxFwd = Math.min(text.length, hitIdx + 2048);
  let end = hitIdx;
  while (end < maxFwd) {
    const ch = text.charCodeAt(end);
    if (ch === 34 || ch === 39 || ch === 60 || ch === 62 || ch === 32 || ch === 10 || ch === 13 || ch === 9) {
      break;
    }
    end++;
  }
  // Strip trailing backslashes left when stopping at an escaped quote (\"https://...\")
  let urlEnd = end;
  while (urlEnd > start && text.charCodeAt(urlEnd - 1) === 92) {
    urlEnd--;
  }
  const raw = unescapeEmbeddedUrl(text.slice(start, urlEnd));
  if (!/^https?:\/\//i.test(raw)) return null;
  return { url: raw, start, end: urlEnd };
}

function isUnescapedQuoteAt(text, idx, minBound) {
  if (idx < minBound || idx >= text.length || text.charCodeAt(idx) !== 34) return false;
  let bs = 0;
  for (let k = idx - 1; k >= minBound && text.charCodeAt(k) === 92; k--) bs++;
  return (bs & 1) === 0;
}

function findEnclosingJsonObjectBounds(text, urlStart, urlEnd) {
  const maxBack = Math.max(0, urlStart - 1024);
  let scanBackFrom = urlStart - 1;
  // Step outside the URL's own opening quote if caller passed inner URL offset
  if (isUnescapedQuoteAt(text, scanBackFrom, maxBack)) scanBackFrom--;
  let objStart = -1;
  let depth = 0;
  let inStr = false;
  for (let i = scanBackFrom; i >= maxBack; i--) {
    const ch = text.charCodeAt(i);
    if (ch === 34) {
      if (isUnescapedQuoteAt(text, i, maxBack)) inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === 125) {
      depth++;
    } else if (ch === 123) {
      if (depth === 0) {
        objStart = i;
        break;
      }
      depth--;
    }
  }
  const maxFwd = Math.min(text.length, urlEnd + 1024);
  let scanFwdFrom = urlEnd;
  // Step outside the URL's own closing quote if caller passed inner URL offset
  if (isUnescapedQuoteAt(text, scanFwdFrom, urlStart)) scanFwdFrom++;
  let objEnd = -1;
  depth = 0;
  inStr = false;
  for (let i = scanFwdFrom; i < maxFwd; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 34) {
      if (isUnescapedQuoteAt(text, i, scanFwdFrom)) inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === 123) {
      depth++;
    } else if (ch === 125) {
      if (depth === 0) {
        objEnd = i + 1;
        break;
      }
      depth--;
    }
  }
  if (objStart >= 0 && objEnd > objStart) {
    return { start: objStart, end: objEnd };
  }
  return {
    start: Math.max(0, urlStart - 120),
    end: Math.min(text.length, urlEnd + 120),
  };
}

function extractNearbyJsonDims(text, urlStart, urlEnd) {
  // Strictly bound to the single enclosing JSON object `{ ... }` so sibling candidates never bleed dimensions
  const bounds = findEnclosingJsonObjectBounds(text, urlStart, urlEnd);
  const slice = text.slice(bounds.start, bounds.end);
  const wm = slice.match(/\\?"width\\?"\s*:\s*(\d{2,5})\b/);
  const hm = slice.match(/\\?"height\\?"\s*:\s*(\d{2,5})\b/);
  if (!wm || !hm) return 0;
  const w = Number(wm[1]);
  const h = Number(hm[1]);
  return w > 0 && h > 0 && w <= 30000 && h <= 30000 ? w * h : 0;
}

function extractEnclosingMetaCandidates(text, hitIdx, rawUrl, addCandidate) {
  // Instagram/Facebook Relay JSON embeds sibling renditions in `"candidates":[{...,"width":3072,"height":4096,"url":"https:\/\/..."}]`
  // Supports nested arrays (e.g. `"estimated_scans_sizes":[...]`) via quote-aware bracket-depth tracking
  const lookBackStart = Math.max(0, hitIdx - 12000);
  let searchEnd = hitIdx;
  let arrStart = -1;
  let arrEnd = -1;

  for (let attempt = 0; attempt < 4; attempt++) {
    const candKeyIdx = text.lastIndexOf('"candidates"', searchEnd);
    if (candKeyIdx < lookBackStart) return;
    // Require only whitespace and ':' between "candidates" and '['
    let cur = candKeyIdx + 12;
    while (cur < text.length && (text.charCodeAt(cur) === 32 || text.charCodeAt(cur) === 9 || text.charCodeAt(cur) === 10 || text.charCodeAt(cur) === 13)) cur++;
    if (text.charCodeAt(cur) !== 58) {
      searchEnd = candKeyIdx - 1;
      continue;
    }
    cur++;
    while (cur < text.length && (text.charCodeAt(cur) === 32 || text.charCodeAt(cur) === 9 || text.charCodeAt(cur) === 10 || text.charCodeAt(cur) === 13)) cur++;
    if (text.charCodeAt(cur) !== 91 || cur > hitIdx) {
      searchEnd = candKeyIdx - 1;
      continue;
    }
    arrStart = cur;
    const scanLimit = Math.min(text.length, arrStart + 16000);
    let depth = 0;
    let inStr = false;
    arrEnd = -1;
    for (let i = arrStart; i < scanLimit; i++) {
      const ch = text.charCodeAt(i);
      if (ch === 34) {
        let bs = 0;
        for (let k = i - 1; k >= arrStart && text.charCodeAt(k) === 92; k--) bs++;
        if ((bs & 1) === 0) inStr = !inStr;
        continue;
      }
      if (inStr) continue;
      if (ch === 91) {
        depth++;
      } else if (ch === 93) {
        depth--;
        if (depth === 0) {
          arrEnd = i;
          break;
        }
      }
    }
    if (arrEnd > hitIdx) break;
    arrStart = -1;
    arrEnd = -1;
    searchEnd = candKeyIdx - 1;
  }
  if (arrStart < 0 || arrEnd < 0) return;

  const arrSlice = text.slice(arrStart, arrEnd + 1);
  // Bounded linear scan for `"url"\s*:\s*"https:\/\/..."` entries inside this single-media candidates array
  let pos = 0;
  let count = 0;
  while (count < 24) {
    const uKey = arrSlice.indexOf('"url"', pos);
    if (uKey < 0) break;
    let cur = uKey + 5;
    while (cur < arrSlice.length && (arrSlice.charCodeAt(cur) === 32 || arrSlice.charCodeAt(cur) === 9 || arrSlice.charCodeAt(cur) === 10 || arrSlice.charCodeAt(cur) === 13)) cur++;
    if (arrSlice.charCodeAt(cur) !== 58) {
      pos = uKey + 5;
      continue;
    }
    cur++;
    while (cur < arrSlice.length && (arrSlice.charCodeAt(cur) === 32 || arrSlice.charCodeAt(cur) === 9 || arrSlice.charCodeAt(cur) === 10 || arrSlice.charCodeAt(cur) === 13)) cur++;
    if (arrSlice.charCodeAt(cur) !== 34) {
      // Skip non-string values such as "url": null cleanly without desyncing
      pos = cur;
      continue;
    }
    const q1 = cur;
    let q2 = -1;
    const qLimit = Math.min(arrSlice.length, q1 + 4096);
    for (let i = q1 + 1; i < qLimit; i++) {
      if (arrSlice.charCodeAt(i) === 34) {
        let bs = 0;
        for (let k = i - 1; k > q1 && arrSlice.charCodeAt(k) === 92; k--) bs++;
        if ((bs & 1) === 0) {
          q2 = i;
          break;
        }
      }
    }
    if (q2 < 0) break;
    pos = q2 + 1;
    count++;
    const candUrl = unescapeEmbeddedUrl(arrSlice.slice(q1 + 1, q2));
    if (!candUrl || candUrl === rawUrl || !isOpenableHttpUrl(candUrl)) continue;
    if (!metaIdentitiesMatch(candUrl, rawUrl)) continue;
    const area = extractNearbyJsonDims(arrSlice, q1, q2 + 1);
    const metaHint = scoreMetaResolutionHint(candUrl);
    addCandidate(candUrl, area > 0 ? 500000000 + area : 200000000 + metaHint, 'hint');
  }
}

/**
 * Click-time-only bounded max-resolution discovery for the exact hovered image.
 * Zero idle or hover overhead; runs strictly after verifyActionIntegrity succeeds.
 */
export function discoverHighResCandidatesForTarget(target, { doc = document, perf = globalThis.performance } = {}) {
  if (!target || !isOpenableHttpUrl(target.url)) return [];
  const rawUrl = target.url;
  const baseUri = doc?.baseURI || document.baseURI;
  const isMeta = (() => {
    try { return isMetaImageCdnHost(new URL(rawUrl).hostname); } catch { return false; }
  })();
  const metaId = isMeta ? extractMetaMediaIdentity(rawUrl) : null;

  const byUrl = new Map();
  const addCandidate = (rawCand, score, source = 'hint') => {
    const abs = resolveAbsoluteUrl(rawCand, baseUri);
    if (!abs || abs === rawUrl || !isOpenableHttpUrl(abs) || isDisallowedUpgradeUrlHint(abs)) return;
    if (isMeta && !metaIdentitiesMatch(abs, rawUrl)) return;
    const prev = byUrl.get(abs);
    if (!prev || score > prev.score) {
      byUrl.set(abs, { url: abs, score, source: prev?.source === 'srcset' ? 'srcset' : source });
    }
  };

  // 1. Element-bound attributes, Amazon JSON map, srcset/<picture>, and CSS image-set()
  const el = target.el;
  const targetNatW = target.kind === 'img' ? Number(el?.naturalWidth) || Number(target.naturalWidth) || 0 : 0;
  const targetNatH = target.kind === 'img' ? Number(el?.naturalHeight) || Number(target.naturalHeight) || 0 : 0;
  const targetArea = targetNatW > 0 && targetNatH > 0 ? targetNatW * targetNatH : 0;

  if (el && el.nodeType === 1) {
    for (let i = 0; i < HIGH_RES_LAZY_ATTRS.length; i++) {
      const val = el.getAttribute?.(HIGH_RES_LAZY_ATTRS[i]);
      if (!val || val.length > 4096) continue;
      // Explicit full-res attributes (data-orig-file, data-original, data-old-hires) outrank generic srcset entries
      addCandidate(val, 25000000 + (HIGH_RES_LAZY_ATTRS.length - i) * 100000, 'hint');
    }

    const dynJson = el.getAttribute?.('data-a-dynamic-image');
    if (dynJson && dynJson.length <= 16384 && dynJson.startsWith('{')) {
      try {
        const parsed = JSON.parse(dynJson);
        if (parsed && typeof parsed === 'object') {
          for (const [k, dims] of Object.entries(parsed)) {
            const area = Array.isArray(dims) ? (Number(dims[0]) || 0) * (Number(dims[1]) || 0) : 0;
            addCandidate(k, 400000000 + area, 'hint');
          }
        }
      } catch { /* ignore */ }
    }

    if (target.kind === 'img') {
      const ssEntries = collectPictureSrcsetEntries(el, baseUri);
      for (let i = 0; i < ssEntries.length; i++) {
        // Skip srcset variants explicitly declared smaller than or equal to the already-rendered image width
        if (ssEntries[i].descriptorWidth > 0 && targetNatW > 0 && ssEntries[i].descriptorWidth <= targetNatW) {
          continue;
        }
        addCandidate(ssEntries[i].url, 5000000 + ssEntries[i].score, 'srcset');
      }
    } else if (target.kind === 'bg') {
      const bgUrls = extractCssBgUrls(el, baseUri);
      for (let i = 0; i < bgUrls.length; i++) {
        addCandidate(bgUrls[i], 2000000 + i * 50000, 'hint');
      }
    }

    // Single-image lightbox or <a href="...jpg"> wrapper
    try {
      const wrap = el.closest?.(LIGHTBOX_ANCESTOR_SELECTOR);
      if (wrap && wrap !== doc.body && wrap !== doc.documentElement) {
        const imgCount = wrap.querySelectorAll ? wrap.querySelectorAll('img').length : 0;
        if (imgCount <= 1) {
          for (const attr of ['data-pswp-src', 'data-zoom-image', 'data-large-src', 'data-orig-file', 'data-full-src', 'href']) {
            const v = wrap.getAttribute?.(attr) || '';
            if (!v || v.startsWith('#') || v.length > 4096) continue;
            const abs = resolveAbsoluteUrl(v, baseUri);
            if (abs && (IMG_EXT_RE.test(abs) || isKnownImageCdnUrl(abs))) {
              addCandidate(abs, 20000000, 'hint');
            }
          }
        }
      }
    } catch { /* ignore */ }
  }

  // 2. Performance Resource Timing (zero-network decodedBodySize + already-fetched high-res URLs)
  const perfSizeByUrl = new Map();
  try {
    const entries = perf?.getEntriesByType?.('resource') || [];
    for (let i = 0; i < entries.length && i < 1000; i++) {
      const ent = entries[i];
      const u = typeof ent?.name === 'string' ? ent.name : '';
      if (!u || !isOpenableHttpUrl(u) || isDisallowedUpgradeUrlHint(u)) continue;
      const sz = Number(ent.decodedBodySize) || Number(ent.transferSize) || 0;
      if (sz > 0) perfSizeByUrl.set(u, Math.max(perfSizeByUrl.get(u) || 0, sz));
      if (u === rawUrl) continue;
      if (isMeta) {
        if (metaIdentitiesMatch(u, rawUrl)) {
          addCandidate(u, 250000000 + scoreMetaResolutionHint(u) + Math.min(sz, 50000000), 'hint');
        }
      } else if (correlatesWithRawImage(u, rawUrl, { source: 'hint' })) {
        addCandidate(u, 20000000 + Math.min(sz, 50000000), 'hint');
      }
    }
  } catch { /* ignore */ }

  // 3. <link rel="preload" as="image">, <meta> OG/Twitter, and sibling <img> elements matching this exact asset
  if (doc?.querySelectorAll) {
    try {
      const metaLinks = doc.querySelectorAll('link[rel="preload"][as="image"], link[rel="image_src"], meta[property="og:image"], meta[property="og:image:secure_url"], meta[name="twitter:image"]');
      for (let i = 0; i < metaLinks.length && i < 32; i++) {
        const node = metaLinks[i];
        const urls = [];
        const href = node.getAttribute?.('href') || node.getAttribute?.('content') || '';
        if (href) urls.push(href);
        const imgSs = node.getAttribute?.('imagesrcset') || '';
        if (imgSs) {
          for (const e of parseSrcsetEntries(imgSs, baseUri)) urls.push(e.url);
        }
        for (const u of urls) {
          const abs = resolveAbsoluteUrl(u, baseUri);
          if (!abs || abs === rawUrl || !isOpenableHttpUrl(abs)) continue;
          if (isMeta ? metaIdentitiesMatch(abs, rawUrl) : correlatesWithRawImage(abs, rawUrl, { source: 'hint' })) {
            addCandidate(abs, 150000000 + (isMeta ? scoreMetaResolutionHint(abs) : 0), 'hint');
          }
        }
      }

      const imgs = doc.querySelectorAll('img');
      for (let i = 0; i < imgs.length && i < 400; i++) {
        const other = imgs[i];
        if (!other || other === el) continue;
        const oUrl = resolveAbsoluteUrl(other.currentSrc || other.getAttribute?.('src') || '', baseUri);
        if (!oUrl || oUrl === rawUrl || !isOpenableHttpUrl(oUrl)) continue;
        const area = (Number(other.naturalWidth) || 0) * (Number(other.naturalHeight) || 0);
        if (area <= 0 || (targetArea > 0 && area <= targetArea)) continue;
        if (isMeta ? metaIdentitiesMatch(oUrl, rawUrl) : correlatesWithRawImage(oUrl, rawUrl, { source: 'hint' })) {
          addCandidate(oUrl, 300000000 + area, 'hint');
        }
      }
    } catch { /* ignore */ }

    // 4. Two-pass bounded linear indexOf scan: Pass 1 prioritizes JSON data scripts (Relay / LD+JSON / __NEXT_DATA__)
    //    so large inline <head> JS bundles never starve bottom-of-body Meta payloads; strict global caps prevent main-thread DoS.
    const needles = [];
    if (isMeta && metaId) {
      if (metaId.fullId) needles.push(metaId.fullId);
      if (metaId.tailPair && metaId.tailPair !== metaId.fullId) needles.push(metaId.tailPair);
      if (metaId.igPk) {
        // Strip trailing '=' so indexOf matches raw '==', percent-encoded '%3D%3D', and '\u00253D\u00253D'
        const igNeedle = metaId.igPk.replace(/=+$/, '');
        if (igNeedle.length >= 12) needles.push(igNeedle);
      }
    } else {
      try {
        const u = new URL(rawUrl);
        let leaf = u.pathname.slice(u.pathname.lastIndexOf('/') + 1).replace(/\.[a-z0-9]{2,5}$/i, '');
        if (leaf.length >= 8 && !/^(?:image|photo|thumb|default|index|avatar|banner|media)\d*$/i.test(leaf)) {
          needles.push(leaf);
        }
      } catch { /* ignore */ }
    }

    if (needles.length > 0) {
      try {
        let scannedChars = 0;
        let totalHits = 0;
        const scanNodeList = (nodes, maxNodes, charBudget) => {
          let passChars = 0;
          const seenNodes = Math.min(nodes.length, maxNodes);
          for (let i = 0; i < seenNodes && passChars < charBudget && scannedChars < MAX_SCRIPT_SCAN_CHARS && totalHits < 48 && byUrl.size < 64; i++) {
            const rawText = nodes[i]?.textContent || '';
            if (rawText.length < 24) continue;
            const remaining = Math.min(charBudget - passChars, MAX_SCRIPT_SCAN_CHARS - scannedChars);
            const text = rawText.length > remaining ? rawText.slice(0, remaining) : rawText;
            passChars += text.length;
            scannedChars += text.length;

            for (let n = 0; n < needles.length && totalHits < 48 && byUrl.size < 64; n++) {
              const needle = needles[n];
              let pos = 0;
              let perNodeHits = 0;
              while (perNodeHits < 16 && totalHits < 48 && byUrl.size < 64) {
                const hitIdx = text.indexOf(needle, pos);
                if (hitIdx < 0) break;
                pos = hitIdx + needle.length;
                perNodeHits++;
                totalHits++;

                const extracted = extractQuotedUrlAt(text, hitIdx);
                if (extracted && extracted.url !== rawUrl && isOpenableHttpUrl(extracted.url)) {
                  const candUrl = extracted.url;
                  if (isMeta) {
                    if (metaIdentitiesMatch(candUrl, rawUrl)) {
                      const area = extractNearbyJsonDims(text, extracted.start, extracted.end);
                      const metaHint = scoreMetaResolutionHint(candUrl);
                      addCandidate(candUrl, area > 0 ? 500000000 + area : 200000000 + metaHint, 'hint');
                    }
                  } else if (correlatesWithRawImage(candUrl, rawUrl, { source: 'hint' })) {
                    const area = extractNearbyJsonDims(text, extracted.start, extracted.end);
                    addCandidate(candUrl, area > 0 ? 450000000 + area : 30000000, 'hint');
                  }
                }
                if (isMeta) {
                  extractEnclosingMetaCandidates(text, hitIdx, rawUrl, addCandidate);
                }
              }
            }
          }
        };

        const jsonScripts = doc.querySelectorAll(
          'script[type="application/json"], script[type="application/ld+json"], script#__NEXT_DATA__'
        );
        scanNodeList(jsonScripts, 256, MAX_SCRIPT_SCAN_CHARS);

        if (totalHits < 48 && byUrl.size < 64 && scannedChars < MAX_SCRIPT_SCAN_CHARS) {
          const fallbackScripts = doc.querySelectorAll(
            'script:not([src]):not([type="application/json"]):not([type="application/ld+json"]), noscript'
          );
          scanNodeList(fallbackScripts, 128, Math.min(500000, MAX_SCRIPT_SCAN_CHARS - scannedChars));
        }
      } catch { /* ignore */ }
    }
  }

  // Boost any candidate whose URL also appeared in Performance Resource Timing with a large decodedBodySize
  const ranked = Array.from(byUrl.values()).map((c) => {
    const perfSz = perfSizeByUrl.get(c.url) || 0;
    const metaBoost = isMeta ? scoreMetaResolutionHint(c.url) : 0;
    return {
      url: c.url,
      source: c.source,
      score: c.score + Math.min(perfSz, 50000000) + (c.score < 200000000 ? metaBoost : 0),
    };
  });
  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, MAX_HOVER_CANDIDATES).map((c) => ({ url: c.url, source: c.source }));
}

function sniffImageMimeFromHeader(bytes) {
  if (!bytes || bytes.length < 4) return '';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && (bytes[2] === 0x01 || bytes[2] === 0x02) && bytes[3] === 0x00) return 'image/x-icon';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp';
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1') return 'image/avif';
  }
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 64)).trimStart();
  if (/^(?:<\?xml[\s\S]*?)?<svg\b/i.test(head)) return 'image/svg+xml';
  return '';
}

export function extractImageCandidateFromElement(el, { baseUri = document.baseURI, pageOrigin = location.origin, vw = window.innerWidth, vh = window.innerHeight, allowBackground = false } = {}) {
  if (!el || el.nodeType !== 1) return null;
  const tag = (el.tagName || '').toUpperCase();

  if (tag === 'IMG') {
    if (el.complete) {
      if ((el.naturalWidth || 0) <= 2 || (el.naturalHeight || 0) <= 2) return null;
    } else if ((el.naturalWidth || 0) <= 2) {
      return null;
    }
    const rect = el.getBoundingClientRect();
    if (!isQualifyingImageRect(rect.width, rect.height)) return null;
    if (!isElementVisible(el)) return null;

    const raw = el.currentSrc || el.getAttribute('src') || el.src || '';
    const url = resolveAbsoluteUrl(raw, baseUri);
    if (!isSupportedCandidateUrl(url, pageOrigin)) return null;

    return {
      el,
      kind: 'img',
      url,
      srcset: collectPictureSrcset(el, baseUri),
      altHint: String(el.getAttribute('alt') || el.getAttribute('title') || '').trim().slice(0, 120),
      naturalWidth: Number(el.naturalWidth) || Math.round(rect.width),
      naturalHeight: Number(el.naturalHeight) || Math.round(rect.height),
      rect,
    };
  }

  if (el.localName === 'image' && el.namespaceURI === SVG_NS) {
    const rect = el.getBoundingClientRect();
    if (!isQualifyingImageRect(rect.width, rect.height)) return null;
    if (!isElementVisible(el)) return null;
    const raw = el.getAttribute('href') || el.getAttribute('xlink:href') || '';
    const url = resolveAbsoluteUrl(raw, baseUri);
    if (!isSupportedCandidateUrl(url, pageOrigin)) return null;

    return {
      el,
      kind: 'svg-image',
      url,
      srcset: '',
      altHint: String(el.getAttribute('aria-label') || '').trim().slice(0, 120),
      naturalWidth: Math.round(rect.width),
      naturalHeight: Math.round(rect.height),
      rect,
    };
  }

  if (allowBackground && tag !== 'HTML' && tag !== 'BODY' && tag !== 'VIDEO' && tag !== 'CANVAS') {
    const rect = el.getBoundingClientRect();
    if (!isQualifyingImageRect(rect.width, rect.height)) return null;
    // Skip full-viewport page wallpapers
    if (vw > 0 && vh > 0 && rect.width >= vw * 0.92 && rect.height >= vh * 0.92) return null;
    const rawBg = extractCssBgUrl(el);
    if (!rawBg) return null;
    const url = resolveAbsoluteUrl(rawBg, baseUri);
    if (!isSupportedCandidateUrl(url, pageOrigin)) return null;

    return {
      el,
      kind: 'bg',
      url,
      srcset: '',
      altHint: String(el.getAttribute('aria-label') || el.getAttribute('title') || '').trim().slice(0, 120),
      naturalWidth: Math.round(rect.width),
      naturalHeight: Math.round(rect.height),
      rect,
    };
  }

  return null;
}

function pointInsideRect(x, y, rect) {
  return Boolean(rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
}

function createSvgIcon(kind) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.25');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  if (kind === 'download') {
    const p1 = document.createElementNS(SVG_NS, 'path');
    p1.setAttribute('d', 'M12 4v11');
    const p2 = document.createElementNS(SVG_NS, 'polyline');
    p2.setAttribute('points', '7.5 10.5 12 15 16.5 10.5');
    const p3 = document.createElementNS(SVG_NS, 'path');
    p3.setAttribute('d', 'M5 19h14');
    svg.append(p1, p2, p3);
  } else if (kind === 'check') {
    const p = document.createElementNS(SVG_NS, 'polyline');
    p.setAttribute('points', '5 12.5 10 17.5 19 7.5');
    svg.appendChild(p);
  } else if (kind === 'error') {
    const p1 = document.createElementNS(SVG_NS, 'line');
    p1.setAttribute('x1', '7');
    p1.setAttribute('y1', '7');
    p1.setAttribute('x2', '17');
    p1.setAttribute('y2', '17');
    const p2 = document.createElementNS(SVG_NS, 'line');
    p2.setAttribute('x1', '17');
    p2.setAttribute('y1', '7');
    p2.setAttribute('x2', '7');
    p2.setAttribute('y2', '17');
    svg.append(p1, p2);
  } else if (kind === 'open-tab') {
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'currentColor');
    svg.removeAttribute('stroke');
    svg.removeAttribute('stroke-width');
    svg.removeAttribute('stroke-linecap');
    svg.removeAttribute('stroke-linejoin');
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute(
      'd',
      'M14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7Zm5 16H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7h-2v7Z'
    );
    svg.appendChild(p);
  } else if (kind === 'hide-site') {
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('stroke-width', '2');
    const c = document.createElementNS(SVG_NS, 'circle');
    c.setAttribute('cx', '12');
    c.setAttribute('cy', '12');
    c.setAttribute('r', '9');
    const l = document.createElementNS(SVG_NS, 'line');
    l.setAttribute('x1', '5.6');
    l.setAttribute('y1', '5.6');
    l.setAttribute('x2', '18.4');
    l.setAttribute('y2', '18.4');
    svg.append(c, l);
  }
  return svg;
}

const SHADOW_CSS = `
:host {
  all: initial !important;
  display: block !important;
  position: fixed !important;
  top: 0 !important;
  left: 0 !important;
  right: auto !important;
  bottom: auto !important;
  width: ${BTN_SIZE}px !important;
  height: ${BTN_SIZE}px !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
  overflow: visible !important;
  z-index: 2147483647 !important;
  pointer-events: auto !important;
  contain: style !important;
  box-sizing: border-box !important;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif !important;
  -webkit-font-smoothing: antialiased !important;
}
:host([hidden]) {
  display: none !important;
}
.mm-wrap {
  position: relative;
  width: ${BTN_SIZE}px;
  height: ${BTN_SIZE}px;
  box-sizing: border-box;
}
.mm-btn {
  all: unset;
  box-sizing: border-box;
  width: ${BTN_SIZE}px;
  height: ${BTN_SIZE}px;
  border-radius: 9999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: #ffffff;
  background: rgba(17, 17, 21, 0.84);
  border: 1px solid rgba(255, 255, 255, 0.24);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.45), 0 1px 2px rgba(0, 0, 0, 0.35);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  transition: background-color 140ms ease, border-color 140ms ease, transform 140ms ease, box-shadow 140ms ease;
  user-select: none;
  -webkit-user-select: none;
}
.mm-btn:hover,
.mm-btn[aria-expanded="true"] {
  background: #e11d48;
  border-color: rgba(255, 255, 255, 0.4);
  transform: scale(1.06);
  box-shadow: 0 6px 16px rgba(225, 29, 72, 0.42), 0 2px 6px rgba(0, 0, 0, 0.4);
}
.mm-btn:active {
  transform: scale(0.96);
}
.mm-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px #f43f5e, 0 0 0 4px rgba(17, 17, 21, 0.9);
}
.mm-btn[data-state="loading"] {
  background: rgba(17, 17, 21, 0.92);
  border-color: rgba(244, 63, 94, 0.7);
  cursor: progress;
}
.mm-btn[data-state="success"] {
  background: #10b981;
  border-color: rgba(255, 255, 255, 0.4);
}
.mm-btn[data-state="error"] {
  background: #ef4444;
  border-color: rgba(255, 255, 255, 0.4);
}
.mm-spinner {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.28);
  border-top-color: #ffffff;
  animation: mm-spin 650ms linear infinite;
  box-sizing: border-box;
}
@keyframes mm-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .mm-btn {
    transition: none;
  }
  .mm-btn:hover,
  .mm-btn:active {
    transform: none;
  }
  .mm-spinner {
    animation: none;
    border-color: #ffffff;
    opacity: 0.85;
  }
}
.mm-menu {
  position: absolute;
  top: 36px;
  right: 0;
  min-width: 152px;
  max-width: 240px;
  padding: 6px;
  border-radius: 10px;
  background: #1f2026;
  border: 1px solid rgba(255, 255, 255, 0.13);
  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.56), 0 2px 8px rgba(0, 0, 0, 0.35);
  color: #f3f4f6;
  box-sizing: border-box;
  z-index: 2;
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
}
.mm-menu[hidden] {
  display: none;
}
.mm-menu::before {
  content: "";
  position: absolute;
  left: -8px;
  right: -8px;
  top: -10px;
  height: 12px;
  background: transparent;
}
.mm-menu[data-placement="top"]::before {
  top: auto;
  bottom: -10px;
}
.mm-menu-title {
  display: flex;
  align-items: center;
  height: 24px;
  padding: 0 10px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #9ca3af;
  line-height: 1;
}
.mm-menu-item {
  all: unset;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  height: 30px;
  padding: 0 10px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 600;
  line-height: 1;
  color: #f3f4f6;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 110ms ease, color 110ms ease;
}
.mm-menu-item[hidden] {
  display: none;
}
.mm-menu-item:hover,
.mm-menu-item:focus-visible {
  background: rgba(225, 29, 72, 0.22);
  color: #ffffff;
  outline: none;
}
.mm-menu-item:focus-visible {
  box-shadow: inset 0 0 0 1.5px #f43f5e;
}
.mm-menu-sep {
  height: 1px;
  margin: 5px 4px;
  background: rgba(255, 255, 255, 0.12);
}
.mm-menu-sep[hidden] {
  display: none;
}
.mm-menu-item-open svg {
  flex: 0 0 auto;
  opacity: 0.9;
}
.mm-menu-item-exclude {
  color: #d1d5db;
  font-size: 12px;
  font-weight: 500;
}
.mm-menu-item-exclude:hover,
.mm-menu-item-exclude:focus-visible {
  background: rgba(239, 68, 68, 0.22);
  color: #fecaca;
}
.mm-menu-item-exclude svg {
  flex: 0 0 auto;
  opacity: 0.85;
}
.mm-menu-item-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`;

export function initPageImageHoverOverlay() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (window !== window.top) return null;
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return null;
  // Bail out on CSP-sandboxed opaque origins (`location.origin === 'null'`)
  if (!location.origin || location.origin === 'null') return null;
  const hostName = location.hostname.toLowerCase().replace(/\.+$/, '');
  if (EXCLUDED_HOSTS.has(hostName)) return null;

  const isIncognitoContext = Boolean(typeof chrome !== 'undefined' && chrome?.extension?.inIncognitoContext);
  const currentSiteNorm = normalizeExcludedSitePattern(hostName);
  const excludeHostLabel = currentSiteNorm.ok ? currentSiteNorm.pattern : '';
  const canExcludeCurrentHost = !isIncognitoContext && Boolean(excludeHostLabel);

  let destroyed = false;
  let prefHydrated = false;
  let prefHydrating = false;
  let featureEnabled = true;
  let excludedSites = [...DEFAULT_ONPAGE_EXCLUDED_SITES];
  let pathScopedExcluded = false;
  let siteExcluded = false;
  let lastEvaluatedHref = location.href;
  let storageListenerAttached = false;

  // Active overlay state (lazily created on first qualifying hover)
  let host = null;
  let shadowRootRef = null;
  let posStyleEl = null;
  let posSheet = null;
  let posRule = null;
  let wrapEl = null;
  let mainBtn = null;
  let menuEl = null;
  let menuItems = [];
  let origMenuItem = null;
  let menuSepEl = null;
  let openTabMenuItem = null;
  let excludeSepEl = null;
  let excludeSiteMenuItem = null;
  let usesPopover = false;

  let visible = false;
  let activeTarget = null;
  let shownOrMovedAt = 0;
  let menuOpenedAt = 0;
  let lastMenuPlacement = '';
  let lastMenuLeft = -9999;
  let lastMenuTop = -9999;
  let dwellAnchorX = -9999;
  let dwellAnchorY = -9999;
  let lastBtnX = -9999;
  let lastBtnY = -9999;
  let lastPointerX = 0;
  let lastPointerY = 0;
  let lastPointerTarget = null;
  let hitTestRaf = 0;
  let repositionRaf = 0;
  let pointerInsideHost = false;
  let menuOpen = false;
  let menuOpenTimer = 0;
  let menuCloseTimer = 0;
  let hideLeaveTimer = 0;
  let feedbackTimer = 0;
  let downloadBusy = false;
  let activeSyncAttached = false;
  let resizeObserver = null;

  function clearTimer(id) {
    if (id) clearTimeout(id);
    return 0;
  }

  function setButtonVisual(state) {
    if (!mainBtn) return;
    mainBtn.dataset.state = state;
    mainBtn.setAttribute('aria-busy', state === 'loading' ? 'true' : 'false');
    mainBtn.replaceChildren();
    if (state === 'loading') {
      const spin = document.createElement('span');
      spin.className = 'mm-spinner';
      spin.setAttribute('aria-hidden', 'true');
      mainBtn.appendChild(spin);
    } else if (state === 'success') {
      mainBtn.appendChild(createSvgIcon('check'));
    } else if (state === 'error') {
      mainBtn.appendChild(createSvgIcon('error'));
    } else {
      mainBtn.appendChild(createSvgIcon('download'));
    }
  }

  function closeMenu({ restoreFocus = false } = {}) {
    menuOpenTimer = clearTimer(menuOpenTimer);
    menuCloseTimer = clearTimer(menuCloseTimer);
    if (!menuOpen) return;
    menuOpen = false;
    if (menuEl) menuEl.hidden = true;
    if (mainBtn) {
      mainBtn.setAttribute('aria-expanded', 'false');
      if (restoreFocus) {
        try { mainBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    }
  }

  function getVisibleMenuItems() {
    return menuItems.filter((item) => item && !item.hidden && !item.disabled);
  }

  function positionMenu({ isInitialOpen = false } = {}) {
    if (!menuEl || !visible) return;
    menuEl.style.left = '';
    menuEl.style.right = '0';
    menuEl.style.top = `${BTN_SIZE + 6}px`;
    menuEl.style.bottom = '';
    let placement = 'bottom';
    let relTop = BTN_SIZE + 6;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const menuW = menuEl.offsetWidth || 164;
    const menuH = menuEl.offsetHeight || 212;

    // Vertical: flip above circular button if clipping bottom; clamp inside viewport on short windows
    if (lastBtnY + BTN_SIZE + 6 + menuH > vh - VIEWPORT_MARGIN) {
      if (lastBtnY - 6 - menuH >= VIEWPORT_MARGIN) {
        relTop = -(menuH + 6);
        placement = 'top';
      } else {
        const minRelTop = VIEWPORT_MARGIN - lastBtnY;
        const maxRelTop = Math.max(minRelTop, vh - VIEWPORT_MARGIN - menuH - lastBtnY);
        relTop = Math.round(Math.max(minRelTop, Math.min(relTop, maxRelTop)));
      }
    }
    menuEl.style.top = `${relTop}px`;
    menuEl.dataset.placement = placement;

    // Horizontal: default right-aligned to button (`left = BTN_SIZE - menuW`), clamp inside viewport
    let relLeft = BTN_SIZE - menuW;
    if (lastBtnX + relLeft < VIEWPORT_MARGIN) {
      relLeft = VIEWPORT_MARGIN - lastBtnX;
    }
    if (lastBtnX + relLeft + menuW > vw - VIEWPORT_MARGIN) {
      relLeft = vw - VIEWPORT_MARGIN - menuW - lastBtnX;
    }
    relLeft = Math.round(relLeft);
    menuEl.style.right = 'auto';
    menuEl.style.left = `${relLeft}px`;

    // Anchor menu position and reset dwell timer on placement flip or cumulative shift > MOVE_RESET_PX
    const absLeft = lastBtnX + relLeft;
    const absTop = lastBtnY + relTop;
    const shifted =
      placement !== lastMenuPlacement ||
      Math.abs(absLeft - lastMenuLeft) > MOVE_RESET_PX ||
      Math.abs(absTop - lastMenuTop) > MOVE_RESET_PX;
    if (isInitialOpen || shifted) {
      if (!isInitialOpen) menuOpenedAt = performance.now();
      lastMenuPlacement = placement;
      lastMenuLeft = absLeft;
      lastMenuTop = absTop;
    }
  }

  function openMenu({ focusIndex = -1 } = {}) {
    menuOpenTimer = clearTimer(menuOpenTimer);
    menuCloseTimer = clearTimer(menuCloseTimer);
    if (!visible || !menuEl || !activeTarget || downloadBusy) return;
    const fmtLabel = inferFormatLabelFromUrl(activeTarget.url);
    if (origMenuItem) {
      origMenuItem.textContent = fmtLabel ? `Original (${fmtLabel})` : 'Original';
    }
    const canOpenTab = isOpenableHttpUrl(activeTarget.url);
    if (menuSepEl) menuSepEl.hidden = !canOpenTab;
    if (openTabMenuItem) openTabMenuItem.hidden = !canOpenTab;
    if (excludeSepEl) excludeSepEl.hidden = !canExcludeCurrentHost;
    if (excludeSiteMenuItem) excludeSiteMenuItem.hidden = !canExcludeCurrentHost;

    menuOpen = true;
    menuOpenedAt = performance.now();
    menuEl.hidden = false;
    if (mainBtn) mainBtn.setAttribute('aria-expanded', 'true');
    positionMenu({ isInitialOpen: true });
    if (focusIndex >= 0) {
      const visItems = getVisibleMenuItems();
      const targetItem = focusIndex >= visItems.length ? visItems[visItems.length - 1] : visItems[focusIndex];
      try { targetItem?.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  function handleDocPointerDown(ev) {
    if (!visible || !host) return;
    if (ev.target === host) return;
    if (menuOpen) closeMenu();
    if (!downloadBusy && (!activeTarget || !pointInsideRect(ev.clientX, ev.clientY, activeTarget.rect))) {
      hideOverlay();
    }
  }

  function detachActiveSyncListeners() {
    if (resizeObserver) {
      try { resizeObserver.disconnect(); } catch { /* ignore */ }
      resizeObserver = null;
    }
    if (!activeSyncAttached) return;
    activeSyncAttached = false;
    window.removeEventListener('scroll', scheduleReposition, true);
    window.removeEventListener('resize', scheduleReposition, false);
    window.removeEventListener('blur', handleWindowBlur, false);
    document.removeEventListener('visibilitychange', handleVisibilityChange, false);
    document.removeEventListener('pointerleave', handleDocPointerLeave, false);
    document.removeEventListener('pointerdown', handleDocPointerDown, true);
  }

  function attachActiveSyncListeners(targetEl) {
    if (!activeSyncAttached) {
      activeSyncAttached = true;
      window.addEventListener('scroll', scheduleReposition, { capture: true, passive: true });
      window.addEventListener('resize', scheduleReposition, { passive: true });
      window.addEventListener('blur', handleWindowBlur, { passive: true });
      document.addEventListener('visibilitychange', handleVisibilityChange, { passive: true });
      document.addEventListener('pointerleave', handleDocPointerLeave, { passive: true });
      document.addEventListener('pointerdown', handleDocPointerDown, { capture: true, passive: true });
    }
    if (typeof ResizeObserver === 'function' && targetEl) {
      if (resizeObserver) {
        try { resizeObserver.disconnect(); } catch { /* ignore */ }
      }
      try {
        resizeObserver = new ResizeObserver(scheduleReposition);
        resizeObserver.observe(targetEl);
      } catch {
        resizeObserver = null;
      }
    }
  }

  function hideOverlay() {
    hideLeaveTimer = clearTimer(hideLeaveTimer);
    menuOpenTimer = clearTimer(menuOpenTimer);
    menuCloseTimer = clearTimer(menuCloseTimer);
    if (repositionRaf) {
      cancelAnimationFrame(repositionRaf);
      repositionRaf = 0;
    }
    closeMenu();
    detachActiveSyncListeners();
    activeTarget = null;
    pointerInsideHost = false;
    lastPointerTarget = null;
    visible = false;
    lastBtnX = -9999;
    lastBtnY = -9999;
    dwellAnchorX = -9999;
    dwellAnchorY = -9999;
    menuOpenedAt = 0;
    lastMenuPlacement = '';
    lastMenuLeft = -9999;
    lastMenuTop = -9999;
    if (host) {
      if (usesPopover) {
        try { host.hidePopover(); } catch { /* ignore */ }
      }
      host.hidden = true;
    }
  }

  function handleWindowBlur() {
    if (!downloadBusy) hideOverlay();
  }

  function handleVisibilityChange() {
    if (document.visibilityState !== 'visible') hideOverlay();
  }

  function handleDocPointerLeave() {
    if (!downloadBusy && !pointerInsideHost) hideOverlay();
  }

  function applyHostCoordinates(x, y, { forceResetDwell = false } = {}) {
    if (!host) return;
    // Track cumulative displacement from dwellAnchor to defeat sub-8px/rAF creep clickjacking
    const movedBig =
      forceResetDwell ||
      Math.abs(x - dwellAnchorX) > MOVE_RESET_PX ||
      Math.abs(y - dwellAnchorY) > MOVE_RESET_PX;
    lastBtnX = x;
    lastBtnY = y;
    const tx = `translate3d(${x}px, ${y}px, 0)`;
    if (posSheet && posRule) {
      posRule.style.setProperty('transform', tx, 'important');
    } else if (posRule && posStyleEl && posRule.parentStyleSheet === posStyleEl.sheet) {
      posRule.style.setProperty('transform', tx, 'important');
    } else if (posStyleEl) {
      posStyleEl.textContent = `:host { transform: ${tx} !important; }`;
      try { posRule = posStyleEl.sheet?.cssRules?.[0] || null; } catch { posRule = null; }
    }
    if (movedBig) {
      shownOrMovedAt = performance.now();
      dwellAnchorX = x;
      dwellAnchorY = y;
    }
    if (menuOpen) positionMenu();
  }

  function scheduleReposition() {
    if (!visible || !activeTarget || repositionRaf) return;
    repositionRaf = requestAnimationFrame(() => {
      repositionRaf = 0;
      if (destroyed || !visible || !activeTarget || !featureEnabled || refreshSiteExclusionIfNeeded()) return;
      if (
        !activeTarget.el.isConnected ||
        document.getElementById(REGION_CAPTURE_HOST_ID) ||
        !isElementVisible(activeTarget.el)
      ) {
        hideOverlay();
        return;
      }
      const rect = activeTarget.el.getBoundingClientRect();
      if (!isQualifyingImageRect(rect.width, rect.height)) {
        hideOverlay();
        return;
      }
      activeTarget.rect = rect;
      if (!pointerInsideHost && !downloadBusy && !pointInsideRect(lastPointerX, lastPointerY, rect)) {
        hideOverlay();
        return;
      }
      const pos = computeButtonPosition(rect, window.innerWidth, window.innerHeight);
      if (!pos) {
        hideOverlay();
        return;
      }
      applyHostCoordinates(pos.x, pos.y);
    });
  }

  function resolveCurrentTargetUrl(target) {
    if (!target || !target.el || !target.el.isConnected) return '';
    if (target.kind === 'img') {
      const raw = target.el.currentSrc || target.el.getAttribute('src') || target.el.src || '';
      return resolveAbsoluteUrl(raw, document.baseURI);
    }
    if (target.kind === 'svg-image') {
      const raw = target.el.getAttribute('href') || target.el.getAttribute('xlink:href') || '';
      return resolveAbsoluteUrl(raw, document.baseURI);
    }
    if (target.kind === 'bg') {
      const raw = extractCssBgUrl(target.el);
      return resolveAbsoluteUrl(raw, document.baseURI);
    }
    return '';
  }

  function isOccludedByOtherTopLayer(btnRect) {
    try {
      const topEls = document.querySelectorAll(':popover-open, :modal');
      for (let i = 0; i < topEls.length && i < 16; i++) {
        const el = topEls[i];
        if (!el || el === host) continue;
        // A modal/popover containing our target image sits beneath our later-opened Top-Layer host
        if (activeTarget?.el && el.contains(activeTarget.el)) continue;
        const cs = window.getComputedStyle(el);
        if (!cs || cs.display === 'none' || cs.visibility !== 'visible' || parseFloat(cs.opacity) <= 0.02) continue;
        const r = el.getBoundingClientRect();
        if (r.right > btnRect.left && r.left < btnRect.right && r.bottom > btnRect.top && r.top < btnRect.bottom) {
          return true;
        }
      }
    } catch { /* selector unsupported */ }
    return false;
  }

  function verifyActionIntegrity(ev, actionEl, { isKeyboard = false } = {}) {
    if (destroyed || !visible || !activeTarget || !host || !actionEl) return false;
    if (!ev || ev.isTrusted !== true) return false;
    if (!isKeyboard && typeof ev.button === 'number' && ev.button !== 0) return false;
    if (document.visibilityState !== 'visible') return false;
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
    if (document.getElementById(REGION_CAPTURE_HOST_ID)) return false;

    // Dwell / layout-stability gates block teleported-button & instant-submenu clickjacking
    const now = performance.now();
    if (now - shownOrMovedAt < DWELL_MS) return false;
    if (actionEl !== mainBtn && (!menuOpen || now - menuOpenedAt < MENU_DWELL_MS)) return false;

    // Host DOM, Top-Layer popover, root-element, and computed-style integrity gates
    if (!host.isConnected || host.parentNode !== document.documentElement) return false;
    if (usesPopover) {
      try {
        if (host.getAttribute('popover') !== 'manual' || !host.matches(':popover-open')) return false;
      } catch { /* ignore */ }
    }
    let cs;
    let docCs;
    try {
      cs = window.getComputedStyle(host);
      docCs = window.getComputedStyle(document.documentElement);
    } catch {
      return false;
    }
    if (!cs || !docCs) return false;
    if (cs.display === 'none' || cs.visibility !== 'visible' || cs.pointerEvents === 'none') return false;
    if (parseFloat(cs.opacity) < 0.85 || parseFloat(docCs.opacity) < 0.85) return false;
    if ((cs.clipPath && cs.clipPath !== 'none') || (cs.filter && cs.filter !== 'none') || (cs.maskImage && cs.maskImage !== 'none')) {
      return false;
    }
    if (docCs.filter && docCs.filter !== 'none') return false;

    // Geometry check on the rendered button/menuitem (must stay inside visible viewport)
    const btnRect = actionEl.getBoundingClientRect();
    if (!btnRect || btnRect.width < 20 || btnRect.height < 20) return false;
    if (btnRect.left < 0 || btnRect.top < 0 || btnRect.right > window.innerWidth + 1 || btnRect.bottom > window.innerHeight + 1) {
      return false;
    }
    if (actionEl === mainBtn) {
      if (Math.abs(btnRect.left - lastBtnX) > 6 || Math.abs(btnRect.top - lastBtnY) > 6) {
        return false;
      }
    }

    // Occlusion check for BOTH pointer and keyboard activations + competing Top-Layer popovers
    const probeX =
      !isKeyboard && typeof ev.clientX === 'number' && typeof ev.clientY === 'number' && (ev.clientX !== 0 || ev.clientY !== 0)
        ? ev.clientX
        : btnRect.left + btnRect.width / 2;
    const probeY =
      !isKeyboard && typeof ev.clientX === 'number' && typeof ev.clientY === 'number' && (ev.clientX !== 0 || ev.clientY !== 0)
        ? ev.clientY
        : btnRect.top + btnRect.height / 2;
    if (document.elementFromPoint(probeX, probeY) !== host) return false;
    if (isOccludedByOtherTopLayer(btnRect)) return false;

    // Target visibility & alignment check at click time
    if (!activeTarget.el.isConnected || !isElementVisible(activeTarget.el)) {
      hideOverlay();
      return false;
    }
    const curTargetRect = activeTarget.el.getBoundingClientRect();
    const expectedPos = computeButtonPosition(curTargetRect, window.innerWidth, window.innerHeight);
    if (!expectedPos || Math.abs(expectedPos.x - lastBtnX) > 12 || Math.abs(expectedPos.y - lastBtnY) > 12) {
      if (expectedPos) applyHostCoordinates(expectedPos.x, expectedPos.y, { forceResetDwell: true });
      else hideOverlay();
      return false;
    }

    // Anti-TOCTOU: verify element URL & srcset did not swap since hover (re-sync w/ dwell reset to avoid carousel deadlock)
    const liveUrl = resolveCurrentTargetUrl(activeTarget);
    if (!liveUrl || !isSupportedCandidateUrl(liveUrl, location.origin)) {
      hideOverlay();
      return false;
    }
    const liveSrcset = activeTarget.kind === 'img' ? collectPictureSrcset(activeTarget.el, document.baseURI) : '';
    if (liveUrl !== activeTarget.url || liveSrcset !== activeTarget.srcset) {
      if (menuOpen) closeMenu();
      activeTarget.url = liveUrl;
      activeTarget.srcset = liveSrcset;
      if (activeTarget.kind === 'img') {
        activeTarget.naturalWidth = Number(activeTarget.el?.naturalWidth) || 0;
        activeTarget.naturalHeight = Number(activeTarget.el?.naturalHeight) || 0;
      }
      shownOrMovedAt = performance.now();
      return false;
    }

    return true;
  }

  async function rescueSameOriginBlob(blobUrl) {
    const expectedPrefix = `blob:${location.origin}/`;
    if (!blobUrl.startsWith(expectedPrefix)) return '';
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10000);
    try {
      const resp = await fetch(blobUrl, { signal: ctl.signal });
      if (!resp.ok) return '';
      let blob = await resp.blob();
      if (!blob || blob.size <= 0 || blob.size > MAX_BLOB_RESCUE_BYTES) return '';
      if (!blob.type || !/^image\//i.test(blob.type)) {
        const headBuf = await blob.slice(0, 64).arrayBuffer();
        const sniffed = sniffImageMimeFromHeader(new Uint8Array(headBuf));
        if (!sniffed) return '';
        blob = new Blob([blob], { type: sniffed });
      }
      const dataUrl = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        reader.readAsDataURL(blob);
      });
      return /^data:image\//i.test(dataUrl) ? dataUrl : '';
    } catch {
      return '';
    } finally {
      clearTimeout(timer);
    }
  }

  async function executeQuickDownload(ev, actionEl, format, { isKeyboard = false } = {}) {
    if (downloadBusy) return;
    if (!verifyActionIntegrity(ev, actionEl, { isKeyboard })) return;

    const liveNw = activeTarget.kind === 'img' ? Number(activeTarget.el?.naturalWidth) || 0 : 0;
    const liveNh = activeTarget.kind === 'img' ? Number(activeTarget.el?.naturalHeight) || 0 : 0;
    const snapshot = {
      url: activeTarget.url,
      srcset: activeTarget.srcset,
      altHint: activeTarget.altHint,
      naturalWidth: liveNw > 0 ? liveNw : activeTarget.naturalWidth,
      naturalHeight: liveNh > 0 ? liveNh : activeTarget.naturalHeight,
      dimsExact: activeTarget.kind === 'img' && liveNw > 0 && liveNh > 0,
    };
    const discoveredCandidates = isOpenableHttpUrl(snapshot.url)
      ? discoverHighResCandidatesForTarget(activeTarget)
      : [];

    closeMenu();
    downloadBusy = true;
    feedbackTimer = clearTimer(feedbackTimer);
    setButtonVisual('loading');

    try {
      let effectiveUrl = snapshot.url;
      let effectiveSrcset = snapshot.srcset;
      let effectiveCandidates = discoveredCandidates;
      if (effectiveUrl.startsWith('blob:')) {
        effectiveUrl = await rescueSameOriginBlob(effectiveUrl);
        if (!effectiveUrl) {
          showFeedback('error');
          return;
        }
        effectiveSrcset = '';
        effectiveCandidates = [];
      } else if (effectiveUrl.startsWith('data:')) {
        effectiveSrcset = '';
        effectiveCandidates = [];
      }

      const reply = await new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage(
            {
              type: 'VSC_IMAGE_QUICK_DOWNLOAD',
              url: effectiveUrl,
              srcset: effectiveSrcset,
              candidates: effectiveCandidates,
              format: format || '',
              altHint: snapshot.altHint,
              naturalWidth: snapshot.naturalWidth,
              naturalHeight: snapshot.naturalHeight,
              dimsExact: snapshot.dimsExact,
            },
            (res) => {
              const err = chrome.runtime.lastError;
              if (err) {
                resolve({ ok: false, invalidated: isContextInvalidated(err) });
                return;
              }
              resolve(res || { ok: false });
            }
          );
        } catch (err) {
          resolve({ ok: false, invalidated: isContextInvalidated(err) });
        }
      });

      if (reply?.invalidated) {
        teardown();
        return;
      }
      if (reply?.code === 'disabled') {
        hideOverlay();
        if (isUrlExcludedForOnPageDownload(location.href, excludedSites)) {
          siteExcluded = true;
        } else {
          featureEnabled = false;
        }
        return;
      }
      showFeedback(reply?.ok ? 'success' : 'error');
    } catch (err) {
      if (isContextInvalidated(err)) {
        teardown();
      } else {
        showFeedback('error');
      }
    } finally {
      downloadBusy = false;
    }
  }

  async function executeQuickOpenTab(ev, actionEl, { isKeyboard = false } = {}) {
    if (downloadBusy) return;
    if (!actionEl || actionEl.hidden || actionEl.disabled) return;
    if (!verifyActionIntegrity(ev, actionEl, { isKeyboard })) return;

    const targetUrl = activeTarget?.url || '';
    if (!isOpenableHttpUrl(targetUrl)) return;

    const liveNw = activeTarget.kind === 'img' ? Number(activeTarget.el?.naturalWidth) || 0 : 0;
    const liveNh = activeTarget.kind === 'img' ? Number(activeTarget.el?.naturalHeight) || 0 : 0;
    const snapshot = {
      url: targetUrl,
      srcset: activeTarget.srcset,
      naturalWidth: liveNw > 0 ? liveNw : activeTarget.naturalWidth,
      naturalHeight: liveNh > 0 ? liveNh : activeTarget.naturalHeight,
      dimsExact: activeTarget.kind === 'img' && liveNw > 0 && liveNh > 0,
    };
    const discoveredCandidates = discoverHighResCandidatesForTarget(activeTarget);

    closeMenu({ restoreFocus: isKeyboard });
    downloadBusy = true;
    feedbackTimer = clearTimer(feedbackTimer);
    setButtonVisual('loading');
    try {
      const reply = await new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage(
            {
              type: 'VSC_IMAGE_QUICK_OPEN_TAB',
              url: snapshot.url,
              srcset: snapshot.srcset,
              candidates: discoveredCandidates,
              naturalWidth: snapshot.naturalWidth,
              naturalHeight: snapshot.naturalHeight,
              dimsExact: snapshot.dimsExact,
            },
            (res) => {
              const err = chrome.runtime.lastError;
              if (err) {
                resolve({ ok: false, invalidated: isContextInvalidated(err) });
                return;
              }
              resolve(res || { ok: false });
            }
          );
        } catch (err) {
          resolve({ ok: false, invalidated: isContextInvalidated(err) });
        }
      });

      if (reply?.invalidated) {
        teardown();
        return;
      }
      if (reply?.code === 'disabled') {
        hideOverlay();
        if (isUrlExcludedForOnPageDownload(location.href, excludedSites)) {
          siteExcluded = true;
        } else {
          featureEnabled = false;
        }
        return;
      }
      if (reply?.ok) {
        hideOverlay();
      } else {
        showFeedback('error');
      }
    } catch (err) {
      if (isContextInvalidated(err)) teardown();
      else showFeedback('error');
    } finally {
      downloadBusy = false;
    }
  }

  async function executeQuickExcludeSite(ev, actionEl, { isKeyboard = false } = {}) {
    if (downloadBusy || !canExcludeCurrentHost) return;
    if (!actionEl || actionEl.hidden || actionEl.disabled) return;
    if (!verifyActionIntegrity(ev, actionEl, { isKeyboard })) return;

    closeMenu();
    downloadBusy = true;
    feedbackTimer = clearTimer(feedbackTimer);
    setButtonVisual('loading');
    try {
      const reply = await new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage(
            { type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE' },
            (res) => {
              const err = chrome.runtime.lastError;
              if (err) {
                resolve({ ok: false, invalidated: isContextInvalidated(err) });
                return;
              }
              resolve(res || { ok: false });
            }
          );
        } catch (err) {
          resolve({ ok: false, invalidated: isContextInvalidated(err) });
        }
      });

      if (reply?.invalidated) {
        teardown();
        return;
      }
      if (reply?.ok) {
        if (Array.isArray(reply.excludedSites)) {
          excludedSites = normalizeExcludedSitesList(reply.excludedSites);
          pathScopedExcluded = hasPathScopedExcludedSites(excludedSites);
        }
        siteExcluded = true;
        hideOverlay();
      } else {
        showFeedback('error');
      }
    } catch (err) {
      if (isContextInvalidated(err)) teardown();
      else showFeedback('error');
    } finally {
      downloadBusy = false;
    }
  }

  function showFeedback(kind) {
    if (destroyed) return;
    setButtonVisual(kind);
    feedbackTimer = clearTimer(feedbackTimer);
    feedbackTimer = setTimeout(() => {
      feedbackTimer = 0;
      if (destroyed) return;
      setButtonVisual('idle');
      if (!pointerInsideHost && activeTarget && !pointInsideRect(lastPointerX, lastPointerY, activeTarget.rect)) {
        hideOverlay();
      }
    }, FEEDBACK_DURATION_MS);
  }

  function ensureHostCreated() {
    if (host && host.isConnected && host.parentNode === document.documentElement) return;
    if (host) {
      try { host.remove(); } catch { /* ignore */ }
    }

    host = document.createElement('div');
    host.hidden = true;
    host.setAttribute('data-mm-quick-dl', '');
    try {
      if (typeof host.showPopover === 'function') {
        host.setAttribute('popover', 'manual');
        usesPopover = true;
      }
    } catch {
      usesPopover = false;
    }

    const shadow = host.attachShadow({ mode: 'closed' });
    shadowRootRef = shadow;
    posStyleEl = null;
    posSheet = null;
    posRule = null;

    let styleEl = null;
    try {
      if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
        const baseSheet = new CSSStyleSheet();
        baseSheet.replaceSync(SHADOW_CSS);
        posSheet = new CSSStyleSheet();
        posSheet.replaceSync(':host { transform: translate3d(-9999px, -9999px, 0) !important; }');
        posRule = posSheet.cssRules?.[0] || null;
        shadow.adoptedStyleSheets = [baseSheet, posSheet];
      }
    } catch {
      posSheet = null;
      posRule = null;
    }
    if (!posSheet) {
      styleEl = document.createElement('style');
      styleEl.textContent = SHADOW_CSS;
      posStyleEl = document.createElement('style');
      posStyleEl.textContent = ':host { transform: translate3d(-9999px, -9999px, 0) !important; }';
    }

    wrapEl = document.createElement('div');
    wrapEl.className = 'mm-wrap';

    mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'mm-btn';
    mainBtn.setAttribute('aria-label', 'Download image with MediaMan');
    mainBtn.setAttribute('title', 'Click to download (hover or right-click for formats)');
    mainBtn.setAttribute('aria-haspopup', 'menu');
    mainBtn.setAttribute('aria-expanded', 'false');
    mainBtn.dataset.state = 'idle';
    mainBtn.appendChild(createSvgIcon('download'));

    menuEl = document.createElement('div');
    menuEl.className = 'mm-menu';
    menuEl.setAttribute('role', 'menu');
    menuEl.setAttribute('aria-label', 'Image download and open options');
    menuEl.hidden = true;

    const titleEl = document.createElement('div');
    titleEl.className = 'mm-menu-title';
    titleEl.textContent = 'DOWNLOAD AS:';
    menuEl.appendChild(titleEl);

    const defs = [
      { fmt: 'original', label: 'Original' },
      { fmt: 'png', label: 'PNG' },
      { fmt: 'jpg', label: 'JPEG' },
      { fmt: 'webp', label: 'WEBP' },
    ];
    menuItems = defs.map((def, idx) => {
      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.tabIndex = -1;
      itemBtn.className = 'mm-menu-item';
      itemBtn.setAttribute('role', 'menuitem');
      itemBtn.dataset.fmt = def.fmt;
      itemBtn.textContent = def.label;
      if (idx === 0) origMenuItem = itemBtn;
      menuEl.appendChild(itemBtn);
      return itemBtn;
    });

    menuSepEl = document.createElement('div');
    menuSepEl.className = 'mm-menu-sep';
    menuSepEl.setAttribute('role', 'separator');
    menuEl.appendChild(menuSepEl);

    openTabMenuItem = document.createElement('button');
    openTabMenuItem.type = 'button';
    openTabMenuItem.tabIndex = -1;
    openTabMenuItem.className = 'mm-menu-item mm-menu-item-open';
    openTabMenuItem.setAttribute('role', 'menuitem');
    openTabMenuItem.dataset.act = 'open';
    openTabMenuItem.append(createSvgIcon('open-tab'), document.createTextNode('New Tab'));
    menuEl.appendChild(openTabMenuItem);
    menuItems.push(openTabMenuItem);

    excludeSepEl = null;
    excludeSiteMenuItem = null;
    if (canExcludeCurrentHost) {
      excludeSepEl = document.createElement('div');
      excludeSepEl.className = 'mm-menu-sep';
      excludeSepEl.setAttribute('role', 'separator');
      menuEl.appendChild(excludeSepEl);

      excludeSiteMenuItem = document.createElement('button');
      excludeSiteMenuItem.type = 'button';
      excludeSiteMenuItem.tabIndex = -1;
      excludeSiteMenuItem.className = 'mm-menu-item mm-menu-item-exclude';
      excludeSiteMenuItem.setAttribute('role', 'menuitem');
      excludeSiteMenuItem.dataset.act = 'exclude-site';
      excludeSiteMenuItem.setAttribute('title', `Hide quick download button on ${excludeHostLabel}`);
      const excludeLabel = document.createElement('span');
      excludeLabel.className = 'mm-menu-item-label';
      excludeLabel.textContent = `Hide on ${excludeHostLabel}`;
      excludeSiteMenuItem.append(createSvgIcon('hide-site'), excludeLabel);
      menuEl.appendChild(excludeSiteMenuItem);
      menuItems.push(excludeSiteMenuItem);
    }

    wrapEl.append(mainBtn, menuEl);
    if (styleEl && posStyleEl) {
      shadow.append(styleEl, posStyleEl, wrapEl);
    } else {
      shadow.append(wrapEl);
    }

    // Stop page link navigation / modal dismissal without breaking ShadowDOM button activation
    const swallowPointer = (ev) => {
      ev.stopPropagation();
      if (ev.type === 'pointerdown' || ev.type === 'mousedown' || ev.type === 'dblclick') {
        ev.preventDefault();
      }
    };
    for (const evtName of ['pointerdown', 'mousedown', 'mouseup', 'dblclick', 'auxclick']) {
      wrapEl.addEventListener(evtName, swallowPointer);
    }

    wrapEl.addEventListener('pointerenter', (ev) => {
      if (!ev.isTrusted) return;
      pointerInsideHost = true;
      hideLeaveTimer = clearTimer(hideLeaveTimer);
      menuCloseTimer = clearTimer(menuCloseTimer);
    });

    wrapEl.addEventListener('pointerleave', (ev) => {
      if (!ev.isTrusted) return;
      pointerInsideHost = false;
      menuOpenTimer = clearTimer(menuOpenTimer);
      if (menuOpen) {
        menuCloseTimer = clearTimer(menuCloseTimer);
        menuCloseTimer = setTimeout(() => {
          menuCloseTimer = 0;
          if (!pointerInsideHost) {
            closeMenu();
            if (!downloadBusy && (!activeTarget || !pointInsideRect(lastPointerX, lastPointerY, activeTarget.rect))) {
              hideOverlay();
            }
          }
        }, MENU_CLOSE_DELAY_MS);
      }
      if (!downloadBusy) {
        hideLeaveTimer = clearTimer(hideLeaveTimer);
        hideLeaveTimer = setTimeout(() => {
          hideLeaveTimer = 0;
          if (!pointerInsideHost && !menuOpen && !downloadBusy) {
            if (!activeTarget || !pointInsideRect(lastPointerX, lastPointerY, activeTarget.rect)) {
              hideOverlay();
            }
          }
        }, HIDE_LEAVE_DELAY_MS);
      }
    });

    mainBtn.addEventListener('pointerenter', (ev) => {
      if (!ev.isTrusted || ev.pointerType === 'touch') return;
      menuCloseTimer = clearTimer(menuCloseTimer);
      if (!menuOpen && !downloadBusy) {
        menuOpenTimer = clearTimer(menuOpenTimer);
        menuOpenTimer = setTimeout(() => {
          menuOpenTimer = 0;
          if (pointerInsideHost && visible && !downloadBusy) openMenu();
        }, MENU_OPEN_DELAY_MS);
      }
    });

    mainBtn.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (!ev.isTrusted || downloadBusy) return;
      openMenu();
    });

    mainBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      executeQuickDownload(ev, mainBtn, '', { isKeyboard: ev.detail === 0 });
    });

    mainBtn.addEventListener('keydown', (ev) => {
      if (!ev.isTrusted) return;
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        ev.stopPropagation();
        openMenu({ focusIndex: 0 });
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        ev.stopPropagation();
        openMenu({ focusIndex: menuItems.length - 1 });
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        if (menuOpen) closeMenu({ restoreFocus: true });
        else hideOverlay();
      } else if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.repeat) return;
        executeQuickDownload(ev, mainBtn, '', { isKeyboard: true });
      }
    });

    menuEl.addEventListener('pointerenter', (ev) => {
      if (!ev.isTrusted) return;
      pointerInsideHost = true;
      menuCloseTimer = clearTimer(menuCloseTimer);
      hideLeaveTimer = clearTimer(hideLeaveTimer);
    });

    menuEl.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const itemBtn = ev.target?.closest?.('.mm-menu-item');
      if (!itemBtn) return;
      if (itemBtn.dataset.act === 'open') {
        executeQuickOpenTab(ev, itemBtn, { isKeyboard: ev.detail === 0 });
        return;
      }
      if (itemBtn.dataset.act === 'exclude-site') {
        executeQuickExcludeSite(ev, itemBtn, { isKeyboard: ev.detail === 0 });
        return;
      }
      const fmt = itemBtn.dataset.fmt || 'original';
      executeQuickDownload(ev, itemBtn, fmt, { isKeyboard: ev.detail === 0 });
    });

    menuEl.addEventListener('keydown', (ev) => {
      if (!ev.isTrusted) return;
      const visItems = getVisibleMenuItems();
      const idx = visItems.indexOf(ev.target);
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeMenu({ restoreFocus: true });
      } else if (ev.key === 'ArrowDown' && visItems.length > 0) {
        ev.preventDefault();
        ev.stopPropagation();
        const next = visItems[(idx + 1 + visItems.length) % visItems.length];
        next?.focus({ preventScroll: true });
      } else if (ev.key === 'ArrowUp' && visItems.length > 0) {
        ev.preventDefault();
        ev.stopPropagation();
        const prev = visItems[(idx - 1 + visItems.length) % visItems.length];
        prev?.focus({ preventScroll: true });
      } else if (ev.key === 'Home' && visItems.length > 0) {
        ev.preventDefault();
        ev.stopPropagation();
        visItems[0]?.focus({ preventScroll: true });
      } else if (ev.key === 'End' && visItems.length > 0) {
        ev.preventDefault();
        ev.stopPropagation();
        visItems[visItems.length - 1]?.focus({ preventScroll: true });
      } else if (ev.key === 'Tab') {
        closeMenu({ restoreFocus: true });
      } else if ((ev.key === 'Enter' || ev.key === ' ') && idx >= 0) {
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.repeat) return;
        const itemBtn = visItems[idx];
        if (itemBtn.dataset.act === 'open') {
          executeQuickOpenTab(ev, itemBtn, { isKeyboard: true });
        } else if (itemBtn.dataset.act === 'exclude-site') {
          executeQuickExcludeSite(ev, itemBtn, { isKeyboard: true });
        } else {
          executeQuickDownload(ev, itemBtn, itemBtn.dataset.fmt || 'original', { isKeyboard: true });
        }
      }
    });

    document.documentElement.appendChild(host);
    if (!posSheet && posStyleEl) {
      try {
        posRule = posStyleEl.sheet?.cssRules?.[0] || null;
      } catch {
        posRule = null;
      }
    }
  }

  function showForCandidate(cand) {
    const pos = computeButtonPosition(cand.rect, window.innerWidth, window.innerHeight);
    if (!pos) {
      hideOverlay();
      return;
    }
    ensureHostCreated();
    const switchedTarget = !activeTarget || activeTarget.el !== cand.el || activeTarget.url !== cand.url;
    activeTarget = cand;
    hideLeaveTimer = clearTimer(hideLeaveTimer);

    if (switchedTarget) {
      closeMenu();
      if (!downloadBusy) {
        feedbackTimer = clearTimer(feedbackTimer);
        setButtonVisual('idle');
      }
      attachActiveSyncListeners(cand.el);
    }

    if (!visible) {
      host.hidden = false;
      if (usesPopover) {
        try { host.showPopover(); } catch { /* fallback to fixed z-index */ }
      }
      visible = true;
    }
    applyHostCoordinates(pos.x, pos.y, { forceResetDwell: switchedTarget });
  }

  function collectHitElements(root, x, y, depth, out, seen) {
    if (!root || typeof root.elementsFromPoint !== 'function' || out.length >= MAX_HIT_ELEMENTS) return;
    let list;
    try {
      list = root.elementsFromPoint(x, y);
    } catch {
      return;
    }
    for (let i = 0; i < list.length && out.length < MAX_HIT_ELEMENTS; i++) {
      const el = list[i];
      if (!el || el === host || el.tagName === 'VSC-CONTROLLER' || seen.has(el)) continue;
      seen.add(el);
      out.push(el);
      if (depth < MAX_SHADOW_DEPTH && el.shadowRoot) {
        collectHitElements(el.shadowRoot, x, y, depth + 1, out, seen);
      }
    }
  }

  function findQualifyingImageAtPoint(x, y) {
    const hits = [];
    collectHitElements(document, x, y, 0, hits, new Set());
    if (hits.length === 0) return null;

    const opts = {
      baseUri: document.baseURI,
      pageOrigin: location.origin,
      vw: window.innerWidth,
      vh: window.innerHeight,
    };

    // Pass 1: Direct <img> or <svg><image> hit; bail out if a visible <video> sits above any poster <img>
    for (let i = 0; i < hits.length; i++) {
      const el = hits[i];
      if (el.tagName === 'VIDEO' && isElementVisible(el)) return null;
      const cand = extractImageCandidateFromElement(el, opts);
      if (cand) return cand;
    }

    // Pass 2: Handle images styled with `pointer-events: none` beneath a clickable shield/link (strictly bounded)
    const checkedImgs = new Set();
    for (let i = 0; i < hits.length && i < 3; i++) {
      const el = hits[i];
      const containers = [el, el.previousElementSibling, el.parentElement];
      for (let c = 0; c < containers.length; c++) {
        const box = containers[c];
        if (!box || box.nodeType !== 1 || box === document.body || box === document.documentElement) continue;
        // Skip large container wrappers to keep hover hit-testing strictly O(1) on giant feeds
        if (box.childElementCount > 8) continue;
        const boxRect = box.getBoundingClientRect();
        if (opts.vw > 0 && opts.vh > 0 && boxRect.width >= opts.vw * 0.9 && boxRect.height >= opts.vh * 0.9) continue;

        const candidates = [];
        if (box.tagName === 'IMG') {
          candidates.push(box);
        } else {
          const ch = box.children;
          for (let k = 0; k < ch.length && candidates.length < 4; k++) {
            const node = ch[k];
            if (node.tagName === 'IMG') {
              candidates.push(node);
            } else if (node.tagName === 'PICTURE') {
              const pImg = node.querySelector('img');
              if (pImg) candidates.push(pImg);
            }
          }
        }
        for (let k = 0; k < candidates.length; k++) {
          const img = candidates[k];
          if (!img || checkedImgs.has(img)) continue;
          checkedImgs.add(img);
          const r = img.getBoundingClientRect();
          if (!pointInsideRect(x, y, r)) continue;
          const cand = extractImageCandidateFromElement(img, opts);
          if (cand) return cand;
        }
      }
    }

    // Pass 3: CSS background-image containers (bounded to top 6 hits, non-wallpaper)
    const bgOpts = { ...opts, allowBackground: true };
    for (let i = 0; i < hits.length && i < MAX_BG_HIT_ELEMENTS; i++) {
      const cand = extractImageCandidateFromElement(hits[i], bgOpts);
      if (cand) return cand;
    }

    return null;
  }

  function applyPrefsSnapshot(saved) {
    const hasObj = Boolean(saved && typeof saved === 'object');
    featureEnabled = hasObj ? saved.showOnPageDownloadButton !== false : true;
    excludedSites = hasObj && Array.isArray(saved.onPageDownloadExcludedSites)
      ? normalizeExcludedSitesList(saved.onPageDownloadExcludedSites)
      : [...DEFAULT_ONPAGE_EXCLUDED_SITES];
    pathScopedExcluded = hasPathScopedExcludedSites(excludedSites);
    lastEvaluatedHref = location.href;
    siteExcluded = isUrlExcludedForOnPageDownload(lastEvaluatedHref, excludedSites);
    if (!featureEnabled || siteExcluded) {
      hideOverlay();
    }
  }

  function refreshSiteExclusionIfNeeded() {
    if (pathScopedExcluded && location.href !== lastEvaluatedHref) {
      lastEvaluatedHref = location.href;
      siteExcluded = isUrlExcludedForOnPageDownload(lastEvaluatedHref, excludedSites);
      if (siteExcluded) hideOverlay();
    }
    return siteExcluded;
  }

  function runHitTest() {
    hitTestRaf = 0;
    if (destroyed || !featureEnabled || refreshSiteExclusionIfNeeded()) return;
    // Check Region Capture FIRST so Top-Layer quick button hides immediately even while hovered
    if (document.getElementById(REGION_CAPTURE_HOST_ID)) {
      if (visible) hideOverlay();
      return;
    }
    if (pointerInsideHost || downloadBusy) return;

    const cand = findQualifyingImageAtPoint(lastPointerX, lastPointerY);
    if (cand) {
      showForCandidate(cand);
    } else if (visible) {
      const focusInsideOverlay = Boolean(shadowRootRef && shadowRootRef.activeElement);
      if (menuOpen && !focusInsideOverlay) {
        closeMenu();
      }
      if (!menuOpen && !hideLeaveTimer) {
        hideLeaveTimer = setTimeout(() => {
          hideLeaveTimer = 0;
          if (!pointerInsideHost && !menuOpen && !downloadBusy) {
            hideOverlay();
          }
        }, HIDE_LEAVE_DELAY_MS);
      }
    }
  }

  function handleStorageChanged(changes, areaName) {
    if (destroyed || areaName !== 'local') return;
    if (!changes || !Object.prototype.hasOwnProperty.call(changes, PREFS_STORAGE_KEY)) return;
    applyPrefsSnapshot(changes[PREFS_STORAGE_KEY]?.newValue);
  }

  function hydratePrefsOnce() {
    if (prefHydrated || prefHydrating || destroyed) return;
    prefHydrating = true;
    try {
      const p = chrome.storage?.local?.get?.(PREFS_STORAGE_KEY);
      Promise.resolve(p)
        .then((res) => {
          if (destroyed) return;
          prefHydrated = true;
          prefHydrating = false;
          applyPrefsSnapshot(res?.[PREFS_STORAGE_KEY]);
          if (!storageListenerAttached) {
            storageListenerAttached = true;
            try { chrome.storage?.onChanged?.addListener?.(handleStorageChanged); } catch { /* ignore */ }
          }
          if (featureEnabled && !siteExcluded && !hitTestRaf && !pointerInsideHost) {
            hitTestRaf = requestAnimationFrame(runHitTest);
          }
        })
        .catch((err) => {
          prefHydrating = false;
          if (isContextInvalidated(err)) teardown();
        });
    } catch (err) {
      prefHydrating = false;
      if (isContextInvalidated(err)) teardown();
    }
  }

  function onPointerMove(ev) {
    if (destroyed || !ev.isTrusted || ev.pointerType === 'touch') return;
    if (ev.buttons !== 0) {
      if (visible && !pointerInsideHost && !downloadBusy) hideOverlay();
      return;
    }

    lastPointerX = ev.clientX;
    lastPointerY = ev.clientY;

    if (!prefHydrated) {
      hydratePrefsOnce();
      return;
    }
    if (!featureEnabled || refreshSiteExclusionIfNeeded()) return;

    if (host && ev.target === host) {
      pointerInsideHost = true;
      hideLeaveTimer = clearTimer(hideLeaveTimer);
      menuCloseTimer = clearTimer(menuCloseTimer);
      return;
    }
    if (pointerInsideHost) {
      pointerInsideHost = false;
    }
    if (downloadBusy) return;

    // Fast O(1) bailout while moving smoothly inside the same already-attached image (re-verify live src for carousels/lazy-load)
    if (
      visible &&
      activeTarget &&
      ev.target === lastPointerTarget &&
      pointInsideRect(ev.clientX, ev.clientY, activeTarget.rect) &&
      resolveCurrentTargetUrl(activeTarget) === activeTarget.url
    ) {
      hideLeaveTimer = clearTimer(hideLeaveTimer);
      return;
    }
    lastPointerTarget = ev.target;

    if (!hitTestRaf) {
      hitTestRaf = requestAnimationFrame(runHitTest);
    }
  }

  function teardown() {
    if (destroyed) return;
    destroyed = true;
    if (hitTestRaf) {
      cancelAnimationFrame(hitTestRaf);
      hitTestRaf = 0;
    }
    feedbackTimer = clearTimer(feedbackTimer);
    hideOverlay();
    document.removeEventListener('pointermove', onPointerMove, true);
    if (storageListenerAttached) {
      storageListenerAttached = false;
      try { chrome.storage?.onChanged?.removeListener?.(handleStorageChanged); } catch { /* ignore */ }
    }
    if (host) {
      try { host.remove(); } catch { /* ignore */ }
      host = null;
      shadowRootRef = null;
      posStyleEl = null;
      posSheet = null;
      posRule = null;
      wrapEl = null;
      mainBtn = null;
      menuEl = null;
      menuItems = [];
      origMenuItem = null;
      menuSepEl = null;
      openTabMenuItem = null;
      excludeSepEl = null;
      excludeSiteMenuItem = null;
    }
  }

  document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  return { teardown };
}
