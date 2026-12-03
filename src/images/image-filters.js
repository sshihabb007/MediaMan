/**
 * Pure image discovery parsing, high-res CDN URL upgrading, resolution/format/layout
 * filtering, Smart Filter canonical deduplication, and sorting utilities.
 */

import { sanitizeFileName } from './zip-builder.js';

export const FORMAT_LIST = ['PNG', 'JPG', 'WEBP', 'AVIF', 'SVG', 'GIF', 'BMP', 'ICO', 'TIFF'];

export const IMG_EXT_RE = /\.(?:avif|bmp|gif|ico|jpe?g|jfif|pjpeg|pjp|png|apng|svg|tiff?|webp)(?:[?#]|$)/i;
const CSS_URL_RE = /url\(\s*(?:(['"])(.*?)\1|([^)"'\s]+))\s*\)/gi;

const STRIP_QUERY_KEYS = new Set([
  'auto', 'crop', 'dpr', 'fit', 'fm', 'format', 'h', 'height', 'maxheight',
  'maxwidth', 'mh', 'mw', 'name', 'q', 'quality', 'resize', 's', 'size',
  'srcset', 'w', 'width',
]);

export function resolveAbsUrl(rawUrl, baseHref) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (/^data:image\//i.test(trimmed)) return trimmed;
  if (/^blob:/i.test(trimmed)) return trimmed;
  if (/^(?:javascript|mailto|tel|about|data):/i.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed, baseHref);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * RFC/HTML-aware srcset parser that preserves commas inside URLs (e.g., Cloudinary /w_800,q_auto/
 * or data:image/...;base64,...) while splitting candidates cleanly.
 */
export function parseSrcset(rawSrcset, baseHref) {
  if (!rawSrcset || typeof rawSrcset !== 'string') return [];
  const results = [];
  const s = rawSrcset.trim();
  if (!s) return results;

  let i = 0;
  const len = s.length;
  while (i < len) {
    while (i < len && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r' || s[i] === ',')) {
      i++;
    }
    if (i >= len) break;

    const urlStart = i;
    let urlEnd = i;
    if (s.slice(i, i + 5).toLowerCase() === 'data:') {
      while (i < len && !/\s/.test(s[i])) i++;
      urlEnd = i;
    } else {
      while (i < len && !/\s/.test(s[i])) {
        if (s[i] === ',') {
          const nextCh = s[i + 1];
          if (!nextCh || /\s/.test(nextCh)) break;
        }
        i++;
      }
      urlEnd = i;
    }

    const candidateUrl = s.slice(urlStart, urlEnd).replace(/,+$/, '');
    while (i < len && /\s/.test(s[i])) i++;
    if (i < len && s[i] !== ',') {
      let inParen = false;
      while (i < len) {
        if (s[i] === '(') inParen = true;
        else if (s[i] === ')') inParen = false;
        else if (s[i] === ',' && !inParen) {
          i++;
          break;
        }
        i++;
      }
    } else if (i < len && s[i] === ',') {
      i++;
    }

    const abs = resolveAbsUrl(candidateUrl, baseHref);
    if (abs) results.push(abs);
  }
  return results;
}

export function extractCssUrls(cssValue, baseHref) {
  if (!cssValue || typeof cssValue !== 'string' || cssValue === 'none' || !cssValue.includes('url(')) {
    return [];
  }
  const found = [];
  CSS_URL_RE.lastIndex = 0;
  let m;
  while ((m = CSS_URL_RE.exec(cssValue)) !== null) {
    const raw = (m[2] !== undefined ? m[2] : m[3] || '').trim();
    const abs = resolveAbsUrl(raw, baseHref);
    if (abs) found.push(abs);
  }
  return found;
}

/**
 * Non-destructive High-Resolution Original URL upgrader.
 * Emits original-resolution candidates ALONGSIDE thumbnails so 404s never drop images.
 */
export function buildHighResUpgrades(absUrl) {
  if (!absUrl || !/^https?:\/\//i.test(absUrl)) return [];
  const upgrades = [];
  try {
    const u = new URL(absUrl);
    const host = u.hostname.toLowerCase();
    const path = u.pathname;

    if (host === 'pbs.twimg.com' && /\/media\//i.test(path)) {
      const up = new URL(absUrl);
      if (up.searchParams.get('name') !== 'orig') {
        up.searchParams.set('name', 'orig');
        if (!up.searchParams.get('format') && !/\.[a-z0-9]{2,5}$/i.test(path)) {
          up.searchParams.set('format', 'png');
        }
        upgrades.push(up.href);
      }
    }

    if (host === 'i.pinimg.com' && /^\/(?:236x|474x|564x|736x|1200x)\//i.test(path)) {
      const up = new URL(absUrl);
      up.pathname = path.replace(/^\/(?:236x|474x|564x|736x|1200x)\//i, '/originals/');
      upgrades.push(up.href);
    }

    if (host === 'upload.wikimedia.org' && /\/thumb\//i.test(path)) {
      const idx = path.lastIndexOf('/');
      if (idx > 0) {
        const origPath = path.slice(0, idx).replace(/\/thumb\//i, '/');
        if (origPath !== path && IMG_EXT_RE.test(origPath)) {
          const up = new URL(absUrl);
          up.pathname = origPath;
          up.search = '';
          upgrades.push(up.href);
        }
      }
    }

    if (/(?:^|\.)googleusercontent\.com$/i.test(host) && /=[swh]\d+[^/?#]*$/i.test(path)) {
      const up = new URL(absUrl);
      up.pathname = path.replace(/=[swh]\d+[^/?#]*$/i, '=s0');
      upgrades.push(up.href);
    }

    if (
      /(?:^|\.)media-amazon\.com$|images-na\.ssl-images-amazon\.com$/i.test(host) &&
      /\._[A-Z0-9_,]+_\.(jpe?g|png|webp)$/i.test(path)
    ) {
      const rawPath = path.replace(/\._[A-Z0-9_,]+_\.(jpe?g|png|webp)$/i, '.$1');
      if (rawPath !== path) {
        const up = new URL(absUrl);
        up.pathname = rawPath;
        upgrades.push(up.href);
      }
    }

    if (/\/wp-content\/uploads\//i.test(path)) {
      const stripped = path
        .replace(/-\d{2,5}x\d{2,5}(?=\.(?:jpe?g|png|webp|avif|gif)$)/i, '')
        .replace(/-scaled(?=\.(?:jpe?g|png|webp|avif)$)/i, '');
      if (stripped !== path) {
        const up = new URL(absUrl);
        up.pathname = stripped;
        upgrades.push(up.href);
      }
    }

    if (/(?:^|\.)cdn\.shopify\.com$/i.test(host) || /\/cdn\/shop\/(?:files|products)\//i.test(path)) {
      const stripped = path.replace(
        /_(?:\d+x\d*|\d*x\d+|pico|icon|thumb|small|compact|medium|large|grande)(?:_crop_[a-z]+)?(?=\.(?:jpe?g|png|webp|avif|gif)$)/i,
        ''
      );
      const up = new URL(absUrl);
      let changed = false;
      if (stripped !== path) {
        up.pathname = stripped;
        changed = true;
      }
      if (up.searchParams.has('width')) {
        up.searchParams.delete('width');
        changed = true;
      }
      if (changed) upgrades.push(up.href);
    }

    if (host === 'i.imgur.com') {
      const m = path.match(/^\/([a-zA-Z0-9]{7})[sbtmlh]\.(jpe?g|png|webp|gif)$/i);
      if (m) {
        const up = new URL(absUrl);
        up.pathname = `/${m[1]}.${m[2]}`;
        upgrades.push(up.href);
      }
    }
  } catch {
    // invalid URL
  }
  return upgrades.filter((cand) => cand && cand !== absUrl);
}

export function formatBytes(val) {
  if (!val || val <= 0) return '';
  if (val < 1024) return `${val} B`;
  if (val < 1048576) return `${(val / 1024).toFixed(val < 10240 ? 1 : 0)} KB`;
  return `${(val / 1048576).toFixed(2)} MB`;
}

export function detectFormatFromText(urlOrMime) {
  const s = String(urlOrMime || '').toLowerCase();
  if (!s) return '';
  if (s.includes('image/png') || s.includes('.png') || s.includes('format=png') || s.includes('fm=png')) return 'PNG';
  if (
    s.includes('image/jpeg') || s.includes('image/jpg') || s.includes('.jpeg') ||
    s.includes('.jpg') || s.includes('.jfif') || s.includes('format=jpg') ||
    s.includes('format=jpeg') || s.includes('fm=jpg')
  ) return 'JPG';
  if (s.includes('image/webp') || s.includes('.webp') || s.includes('format=webp') || s.includes('fm=webp')) return 'WEBP';
  if (s.includes('image/avif') || s.includes('.avif') || s.includes('format=avif') || s.includes('fm=avif')) return 'AVIF';
  if (s.includes('image/svg') || s.includes('.svg')) return 'SVG';
  if (s.includes('image/gif') || s.includes('.gif')) return 'GIF';
  if (s.includes('image/bmp') || s.includes('.bmp')) return 'BMP';
  if (s.includes('image/x-icon') || s.includes('image/vnd.microsoft.icon') || s.includes('.ico')) return 'ICO';
  if (s.includes('image/tiff') || s.includes('.tiff') || s.includes('.tif')) return 'TIFF';
  return '';
}

export function detectImageFormat(src, mimeHint = '') {
  if (src && src.startsWith('data:image/')) {
    const semi = src.indexOf(';');
    const comma = src.indexOf(',');
    const end = semi > 0 && semi < comma ? semi : comma;
    const mime = end > 5 ? src.slice(5, end) : '';
    return detectFormatFromText(mime) || 'PNG';
  }
  if (mimeHint) {
    const m = detectFormatFromText(mimeHint);
    if (m) return m;
  }
  if (src) {
    try {
      const u = new URL(src);
      const leaf = u.pathname.split('/').pop() || '';
      const extMatch = leaf.match(/\.([a-z0-9]{2,5})$/i);
      if (extMatch) {
        const fromExt = detectFormatFromText(`.${extMatch[1]}`);
        if (fromExt) return fromExt;
      }
      const fromQuery = detectFormatFromText(u.search);
      if (fromQuery) return fromQuery;
    } catch {
      // ignore
    }
  }
  return '';
}

export function formatToExtension(fmt) {
  const f = String(fmt || '').toUpperCase();
  if (f === 'JPG' || f === 'JPEG') return 'jpg';
  if (f === 'PNG') return 'png';
  if (f === 'WEBP') return 'webp';
  if (f === 'AVIF') return 'avif';
  if (f === 'SVG') return 'svg';
  if (f === 'GIF') return 'gif';
  if (f === 'BMP') return 'bmp';
  if (f === 'ICO') return 'ico';
  if (f === 'TIFF') return 'tiff';
  return 'png';
}

export function formatToMime(fmt) {
  const f = String(fmt || '').toLowerCase();
  if (f === 'jpg' || f === 'jpeg') return 'image/jpeg';
  if (f === 'webp') return 'image/webp';
  return 'image/png';
}

export function extractStemFromUrl(src, alt, fallbackIndex = 0) {
  if (!src) return `image_${fallbackIndex + 1}`;
  if (src.startsWith('data:')) {
    const cleanAlt = alt ? sanitizeFileName(alt, '', 60) : '';
    return cleanAlt || `captured_image_${fallbackIndex + 1}`;
  }
  try {
    const u = new URL(src);
    let leaf = decodeURIComponent(u.pathname.split('/').pop() || '');
    leaf = leaf.replace(/\.[a-z0-9]{2,5}$/i, '');
    const clean = sanitizeFileName(leaf, '', 90);
    if (clean && clean !== 'image') return clean;
  } catch {
    // fallback
  }
  const cleanAlt = alt ? sanitizeFileName(alt, '', 60) : '';
  return cleanAlt || `image_${fallbackIndex + 1}`;
}

export function computeOrientation(w, h) {
  if (!w || !h) return 'unknown';
  if (w >= h * 1.2) return 'wide';
  if (h >= w * 1.2) return 'tall';
  return 'square';
}

export function canonicalImageKey(url) {
  if (!url || url.startsWith('data:')) return url;
  try {
    const u = new URL(url);
    let p = decodeURIComponent(u.pathname).toLowerCase();
    p = p
      .replace(/([_-])(?:\d{2,5}x\d{2,5})(?=\.[a-z0-9]+$)/gi, '')
      .replace(/([_-])(?:\d{2,5}w|\d{2,5}h|w\d{2,5}|h\d{2,5})(?=\.[a-z0-9]+$)/gi, '')
      .replace(/([_-])(?:thumb|thumbnail|small|medium|large|preview|scaled|retina|grande|compact)(?=\.[a-z0-9]+$)/gi, '')
      .replace(/@\d+x(?=\.[a-z0-9]+$)/gi, '')
      .replace(/\/(?:236x|474x|564x|736x|1200x|originals)\//i, '/__pin__/')
      .replace(/\._[a-z0-9_,]+_(?=\.(?:jpe?g|png|webp)$)/i, '')
      .replace(/=[swh]\d+[^/?#]*$/i, '');
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const kl = k.toLowerCase();
      if (STRIP_QUERY_KEYS.has(kl)) continue;
      if (kl === 'c' && /^\d{1,4}x\d{1,4}$/i.test(v)) continue;
      kept.push(`${kl}=${v}`);
    }
    kept.sort();
    return u.origin + p + (kept.length ? `?${kept.join('&')}` : '');
  } catch {
    return url;
  }
}

export function computeSmartScore(item) {
  const w = item.width || 0;
  const h = item.height || 0;
  const px = w * h;
  const bytes = item.fileSize || 0;
  const hay = `${item.src} ${item.alt || ''} ${item.title || ''} ${item.format || ''}`.toLowerCase();

  const isHardClutter = /qr[-_]?code|google[-_]?play|app[-_]?store|download[-_]?app|pixel\.gif|spacer\.gif|1x1/i.test(hay);
  const isTinyByDims = px < 90000 || w < 120 || h < 120;
  const isTinyByBytes = bytes > 0 && px >= 100000 && bytes < 6144;
  if (isHardClutter || isTinyByDims || isTinyByBytes) {
    return { score: -100, excluded: true };
  }

  let score = 0;
  if (px >= 2000000) score += 45;
  else if (px >= 1000000) score += 32;
  else if (px >= 500000) score += 22;
  else if (px >= 200000) score += 12;

  if (w >= 1200) score += 18;
  else if (w >= 800) score += 12;
  else if (w >= 500) score += 6;

  if (h >= 800) score += 18;
  else if (h >= 500) score += 12;
  else if (h >= 300) score += 6;

  if (item.upgradedOriginal) score += 14;
  if (item.deepScan && w >= 300 && h >= 240) score += 12;
  if (/photo|picture|gallery|product|media|upload|original|large|hero|main|article|post|content|full|zoom|model|wallpaper|hd|4k/i.test(hay)) {
    score += 14;
  }
  if ((item.alt || '').length >= 8) score += 8;
  if (item.domIndex <= 5) score += 10;
  if (item.format === 'PNG' || item.format === 'JPG') score += 6;
  else if (item.format === 'WEBP' || item.format === 'AVIF') score += 4;

  if (/logo|icon|sprite|avatar|favicon|badge|emoji|tracking|loader|spinner|placeholder|skeleton/i.test(hay)) {
    score -= 55;
  }
  if (/facebook|twitter|instagram|linkedin|youtube|whatsapp|share|social|header|footer|nav|menu|button/i.test(hay)) {
    score -= 30;
  }
  if (/(?:^|[/_.-])(ad|ads|advert|doubleclick|googlesyndication|sponsor|promo)(?:[/_.-]|$)/i.test(hay)) {
    score -= 42;
  }
  if (item.format === 'SVG' || item.format === 'ICO') {
    score -= 38;
  }
  const ratio = w / Math.max(1, h);
  if (ratio > 5 || ratio < 0.2) score -= 35;
  else if (ratio > 4 || ratio < 0.25) score -= 22;

  return { score, excluded: score <= 0 };
}

export function computeSmartAllowedSet(items) {
  const winners = new Map();
  for (const item of items) {
    const res = computeSmartScore(item);
    if (res.excluded) continue;
    const key = canonicalImageKey(item.src);
    const prev = winners.get(key);
    const px = (item.width || 0) * (item.height || 0);
    if (
      !prev ||
      res.score > prev.score ||
      (res.score === prev.score && px > prev.px) ||
      (res.score === prev.score && px === prev.px && item.domIndex < prev.item.domIndex)
    ) {
      winners.set(key, { item, score: res.score, px });
    }
  }
  const allowed = new Set();
  for (const w of winners.values()) allowed.add(w.item.src);
  return allowed;
}

export function matchesResolutionPreset(item, preset) {
  if (!preset || preset === 'any') return true;
  const w = item.width || 0;
  const h = item.height || 0;
  if (w === 0 || h === 0) return false;
  const minD = Math.min(w, h);
  const maxD = Math.max(w, h);
  if (preset === 'small') return minD < 200;
  if (preset === 'medium') return minD >= 200 && !(minD >= 600 && maxD >= 800);
  if (preset === 'large') return minD >= 600 && maxD >= 800;
  if (preset === 'hd') return maxD >= 1280 && minD >= 720;
  if (preset === 'fhd') return maxD >= 1920 && minD >= 1080;
  if (preset === 'uhd') return maxD >= 2560 && minD >= 1440;
  return true;
}

export function buildSearchMatcher(rawQuery) {
  const q = String(rawQuery || '').trim();
  if (!q) return null;
  if (q.length >= 2 && q.startsWith('/') && q.lastIndexOf('/') > 0) {
    const lastSlash = q.lastIndexOf('/');
    const pattern = q.slice(1, lastSlash);
    const flags = q.slice(lastSlash + 1) || 'i';
    try {
      const re = new RegExp(pattern, flags.replace(/[^imsu]/g, '') || 'i');
      return (item) => re.test(item.searchHaystack);
    } catch {
      // fall through to substring
    }
  }
  const lower = q.toLowerCase();
  return (item) => item.searchHaystackLower.includes(lower);
}

export function itemMatchesFilters(item, prefs, opts = {}) {
  if (!opts.smart && prefs.smartFilter && opts.smartSet && !opts.smartSet.has(item.src)) {
    return false;
  }
  if (!opts.search && opts.searchMatcher && !opts.searchMatcher(item)) {
    return false;
  }

  const w = item.width || 0;
  const h = item.height || 0;
  const isUnknownDims = w === 0 || h === 0;
  const hasExplicitPreset = !opts.preset && prefs.resPreset !== 'any';
  const hasExplicitBounds =
    !opts.bounds &&
    (prefs.minWidth > 0 || prefs.maxWidth > 0 || prefs.minHeight > 0 || prefs.maxHeight > 0);

  if (isUnknownDims) {
    if (!prefs.includeUnknown || hasExplicitPreset || hasExplicitBounds) {
      return false;
    }
  } else {
    if (hasExplicitPreset && !matchesResolutionPreset(item, prefs.resPreset)) {
      return false;
    }
    if (!opts.bounds) {
      if (prefs.minWidth > 0 && w < prefs.minWidth) return false;
      if (prefs.maxWidth > 0 && w > prefs.maxWidth) return false;
      if (prefs.minHeight > 0 && h < prefs.minHeight) return false;
      if (prefs.maxHeight > 0 && h > prefs.maxHeight) return false;
    }
  }

  if (!opts.orientation && prefs.orientation !== 'any') {
    if (item.orientation !== prefs.orientation) return false;
  }

  if (!opts.format && Array.isArray(prefs.formats) && prefs.formats.length > 0) {
    if (!prefs.formats.includes(item.format)) return false;
  }

  return true;
}

export function sortImages(items, mode) {
  const arr = items.slice();
  arr.sort((a, b) => {
    const pxA = (a.width || 0) * (a.height || 0);
    const pxB = (b.width || 0) * (b.height || 0);
    if (mode === 'pixels_desc') return pxB - pxA || a.domIndex - b.domIndex;
    if (mode === 'pixels_asc') return pxA - pxB || a.domIndex - b.domIndex;
    if (mode === 'index_asc') return a.domIndex - b.domIndex;
    if (mode === 'width_desc') return (b.width || 0) - (a.width || 0) || pxB - pxA;
    if (mode === 'height_desc') return (b.height || 0) - (a.height || 0) || pxB - pxA;
    if (mode === 'size_desc') return (b.fileSize || 0) - (a.fileSize || 0) || pxB - pxA;
    if (mode === 'name_asc') return a.fileNameStem.localeCompare(b.fileNameStem);
    if (mode === 'type_asc') return (a.format || 'ZZZ').localeCompare(b.format || 'ZZZ') || pxB - pxA;
    return pxB - pxA;
  });
  return arr;
}
