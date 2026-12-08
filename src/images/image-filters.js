/**
 * Pure image discovery parsing, linear-time CSS/image-set extraction, descriptor-aware srcset parsing,
 * 20+ platform high-res CDN URL upgraders (signature-safe), exact format detection,
 * Smart Filter canonical deduplication, and sorting utilities for MediaMan.
 */

import { sanitizeFileName, isSameOriginOrSite } from './url-safety.js';
import { isSafeRegexBody } from '../utils/site-pattern.js';

export const FORMAT_LIST = ['PNG', 'JPG', 'WEBP', 'AVIF', 'SVG', 'GIF', 'BMP', 'ICO', 'TIFF'];

export const IMG_EXT_RE = /\.(?:avif|bmp|gif|ico|jpe?g|jfif|pjpeg|pjp|png|apng|svg|tiff?|webp)(?:[?#]|$)/i;

const STRIP_QUERY_KEYS = new Set([
  'auto', 'crop', 'dpr', 'fit', 'fm', 'format', 'h', 'height', 'maxheight',
  'maxwidth', 'mh', 'mw', 'name', 'q', 'quality', 'resize', 's', 'size',
  'srcset', 'w', 'width', 'cs', 'lossless', 'ar', 'rect', 'fp-x', 'fp-y', 'fp-z',
  'stp', 'oh', 'oe', '_nc_ohc', '_nc_ht', '_nc_cat', '_nc_sid', '_nc_gid', 'ccb', 'efg',
  '_nc_oc', '_nc_zt', '_nc_ad', '_nc_cid', '_nc_pt', '_nc_vs', '_nc_eui2', '_nc_hash',
  'edm', 'se', 'tp', 'ig_cache_key',
]);

const SIGNED_QUERY_KEYS = new Set([
  'oh', 'oe', '_nc_ohc', 's', 'sig', 'signature', 'x-amz-signature',
  'x-goog-signature', 'policy', 'key-pair-id', 'token', 'hm', 'auth', 'hdnts',
]);

const KNOWN_IMAGE_HOSTS_RE =
  /(?:^|\.)(?:pbs\.twimg\.com|i\.pinimg\.com|upload\.wikimedia\.org|googleusercontent\.com|ggpht\.com|bp\.blogspot\.com|media-amazon\.com|ssl-images-amazon\.com|images\.unsplash\.com|images\.pexels\.com|i\.redd\.it|preview\.redd\.it|i\.imgur\.com|i\.ytimg\.com|res\.cloudinary\.com|imgix\.net|static\.wixstatic\.com|miro\.medium\.com|fbcdn\.net|cdninstagram\.com|ctfassets\.net|cdn\.sanity\.io|squarespace-cdn\.com|cdn\.discordapp\.com|media\.discordapp\.net)$/i;

export function isKnownImageCdnUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return KNOWN_IMAGE_HOSTS_RE.test(u.hostname);
  } catch {
    return false;
  }
}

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
    if (parsed.username || parsed.password) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Descriptor-aware RFC/HTML srcset parser preserving commas inside URLs
 * (e.g., Cloudinary /w_800,q_auto/ or data:image/...;base64,...).
 * Capped at 64 entries per attribute and sorted highest resolution (w / x) first.
 */
export function parseSrcsetEntries(rawSrcset, baseHref, maxEntries = 64) {
  if (!rawSrcset || typeof rawSrcset !== 'string') return [];
  const results = [];
  const s = rawSrcset.trim();
  if (!s) return results;

  let i = 0;
  const len = s.length;
  while (i < len && results.length < maxEntries) {
    while (i < len && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r' || s[i] === ',')) {
      i++;
    }
    if (i >= len) break;

    const urlStart = i;
    let urlEnd = i;
    if (s.slice(i, i + 5).toLowerCase() === 'data:') {
      while (i < len && !/\s/.test(s[i])) {
        if (s[i] === ',' && (!s[i + 1] || /\s/.test(s[i + 1]))) break;
        i++;
      }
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

    let descStart = i;
    let descEnd = i;
    if (i < len && s[i] !== ',') {
      let inParen = false;
      while (i < len) {
        if (s[i] === '(') inParen = true;
        else if (s[i] === ')') inParen = false;
        else if (s[i] === ',' && !inParen) {
          descEnd = i;
          i++;
          break;
        }
        i++;
        descEnd = i;
      }
    } else if (i < len && s[i] === ',') {
      i++;
    }

    const abs = resolveAbsUrl(candidateUrl, baseHref);
    if (!abs) continue;

    const descriptor = s.slice(descStart, descEnd).trim().toLowerCase();
    let descriptorWidth = 0;
    let descriptorDensity = 0;
    const wMatch = descriptor.match(/^(\d+)w$/);
    const xMatch = descriptor.match(/^(\d+(?:\.\d+)?)x$/);
    if (wMatch) descriptorWidth = parseInt(wMatch[1], 10) || 0;
    else if (xMatch) descriptorDensity = parseFloat(xMatch[1]) || 0;

    results.push({ url: abs, descriptorWidth, descriptorDensity, order: results.length });
  }

  return results;
}

export function parseSrcset(rawSrcset, baseHref) {
  return parseSrcsetEntries(rawSrcset, baseHref).map((e) => e.url);
}

/**
 * Linear-time O(N) CSS url(...) and image-set(...) extractor (zero regex backtracking).
 */
export function extractCssUrls(cssValue, baseHref) {
  if (!cssValue || typeof cssValue !== 'string' || cssValue === 'none') return [];
  const bounded = cssValue.length > 32768 ? cssValue.slice(0, 32768) : cssValue;
  // Strictly length-preserving ASCII lowercase (immune to U+0130 expansion index desync)
  const lower = bounded.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
  const hasUrl = lower.includes('url(');
  const hasImgSet = lower.includes('image-set(');
  if (!hasUrl && !hasImgSet) return [];

  const found = [];
  const seen = new Set();
  const pushUrl = (raw) => {
    const abs = resolveAbsUrl(raw, baseHref);
    if (abs && !seen.has(abs)) {
      seen.add(abs);
      found.push(abs);
    }
  };

  // 1. Linear url(...) scan
  let i = 0;
  while (hasUrl && i < bounded.length && found.length < 64) {
    const idx = lower.indexOf('url(', i);
    if (idx < 0) break;
    let pos = idx + 4;
    while (pos < bounded.length && /\s/.test(bounded[pos])) pos++;
    let raw = '';
    if (pos < bounded.length && (bounded[pos] === '"' || bounded[pos] === "'")) {
      const q = bounded[pos++];
      const endQ = bounded.indexOf(q, pos);
      if (endQ < 0) {
        i = pos;
        continue;
      }
      raw = bounded.slice(pos, endQ).trim();
      const closeIdx = bounded.indexOf(')', endQ + 1);
      i = closeIdx >= 0 ? closeIdx + 1 : endQ + 1;
    } else {
      const closeIdx = bounded.indexOf(')', pos);
      if (closeIdx < 0) break;
      raw = bounded.slice(pos, closeIdx).trim();
      i = closeIdx + 1;
    }
    if (raw) pushUrl(raw);
  }

  // 2. Linear image-set("a.jpg" 1x, "b@2x.jpg" 2x) quoted-string scan
  if (hasImgSet) {
    let pos = 0;
    while (pos < bounded.length && found.length < 64) {
      const start = lower.indexOf('image-set(', pos);
      if (start < 0) break;
      let p = start + 10;
      let depth = 1;
      while (p < bounded.length && depth > 0 && found.length < 64) {
        const ch = bounded[p];
        if (ch === '(') {
          depth++;
          p++;
        } else if (ch === ')') {
          depth--;
          p++;
        } else if (ch === '"' || ch === "'") {
          const endQ = bounded.indexOf(ch, p + 1);
          if (endQ < 0) break;
          const candidate = bounded.slice(p + 1, endQ).trim();
          if (candidate && !candidate.startsWith('image/')) pushUrl(candidate);
          p = endQ + 1;
        } else {
          p++;
        }
      }
      pos = p;
    }
  }

  return found;
}

function hasAnySignedParam(searchParams, extraAllowed = null) {
  for (const key of searchParams.keys()) {
    const kl = key.toLowerCase();
    if (extraAllowed && extraAllowed.has(kl)) continue;
    if (SIGNED_QUERY_KEYS.has(kl)) return true;
  }
  return false;
}

/**
 * Non-destructive, signature-safe High-Resolution Original URL upgrader (20+ platforms & CDNs).
 * Emits original-resolution candidates ALONGSIDE thumbnails so 404s never drop images,
 * and NEVER mutates cryptographically signed URLs (e.g. Facebook/Instagram oh/oe, S3/Imgix sigs).
 */
export function buildHighResUpgrades(absUrl, _depth = 0) {
  if (!absUrl || !/^https?:\/\//i.test(absUrl) || _depth > 1) return [];
  const upgrades = [];
  const pushUnique = (href) => {
    if (href && href !== absUrl && !upgrades.includes(href)) upgrades.push(href);
  };

  try {
    const u = new URL(absUrl);
    const host = u.hostname.toLowerCase();
    const path = u.pathname;

    // 1. Next.js / Vercel image optimization proxy unwrap (/_next/image?url=... or /_vercel/image?url=...)
    if ((path === '/_next/image' || path === '/_vercel/image') && u.searchParams.has('url')) {
      const inner = resolveAbsUrl(u.searchParams.get('url') || '', u.origin);
      if (inner && /^https?:\/\//i.test(inner)) {
        pushUnique(inner);
        for (const sub of buildHighResUpgrades(inner, _depth + 1)) pushUnique(sub);
      }
      return upgrades;
    }

    // 2. Cloudflare Image Resizing proxy unwrap (/cdn-cgi/image/<opts>/<src>)
    const cfMatch = path.match(/^\/cdn-cgi\/image\/[^/]+\/(.+)$/i);
    if (cfMatch && cfMatch[1]) {
      const targetRaw = /^https?:\/\//i.test(cfMatch[1]) ? cfMatch[1] : `/${cfMatch[1]}`;
      const inner = resolveAbsUrl(targetRaw, u.origin);
      if (inner && /^https?:\/\//i.test(inner)) {
        pushUnique(inner);
        for (const sub of buildHighResUpgrades(inner, _depth + 1)) pushUnique(sub);
      }
    }

    // 3. Substack image proxy unwrap (substackcdn.com/image/fetch/.../https%3A%2F%2F...)
    if (host.endsWith('substackcdn.com') && path.includes('/image/fetch/')) {
      const httpIdx = path.lastIndexOf('/https%3A%2F%2F');
      const httpIdxLower = httpIdx >= 0 ? httpIdx : path.lastIndexOf('/https%3a%2f%2f');
      if (httpIdxLower >= 0) {
        try {
          const decoded = decodeURIComponent(path.slice(httpIdxLower + 1));
          const inner = resolveAbsUrl(decoded, u.origin);
          if (inner) pushUnique(inner);
        } catch { /* ignore */ }
      }
    }

    // 4. Twitter / X (pbs.twimg.com)
    if (host === 'pbs.twimg.com') {
      if (/\/(?:media|card_img|ext_tw_video_thumb)\//i.test(path)) {
        const up = new URL(absUrl);
        const cleanPath = path.replace(/:(?:thumb|small|medium|large|orig|\d+x\d+)$/i, '');
        const changedPath = cleanPath !== path;
        if (changedPath) up.pathname = cleanPath;
        const fmt = (up.searchParams.get('format') || '').toLowerCase();
        if (up.searchParams.get('name') !== 'orig' || changedPath || fmt === 'webp') {
          up.searchParams.set('name', 'orig');
          if (fmt === 'webp') {
            up.searchParams.set('format', 'jpg');
          } else if (!fmt && !/\.[a-z0-9]{2,5}$/i.test(cleanPath)) {
            up.searchParams.set('format', 'png');
          }
          pushUnique(up.href);
        }
      } else if (/\/profile_images\//i.test(path)) {
        const origProfile = path.replace(/_(?:normal|bigger|mini|200x200|400x400)(?=\.[a-z0-9]{2,5}$)/i, '');
        if (origProfile !== path) {
          const up = new URL(absUrl);
          up.pathname = origProfile;
          pushUnique(up.href);
        }
      } else if (/\/profile_banners\//i.test(path) && /\/\d+x\d+$/.test(path)) {
        const up = new URL(absUrl);
        up.pathname = path.replace(/\/\d+x\d+$/, '/1500x500');
        pushUnique(up.href);
      }
    }

    // 5. YouTube thumbnails (i.ytimg.com / img.youtube.com)
    if (/^(?:i\d?\.ytimg\.com|img\.youtube\.com)$/i.test(host)) {
      const ytMatch = path.match(/^\/vi(?:_webp)?\/([a-zA-Z0-9_-]{11})\/(default|mqdefault|hqdefault|sddefault|hq720|0|1|2|3)(?:_live)?\.(?:jpg|webp)$/i);
      if (ytMatch) {
        const vidId = ytMatch[1];
        const kind = ytMatch[2].toLowerCase();
        pushUnique(`https://i.ytimg.com/vi/${vidId}/maxresdefault.jpg`);
        if (kind !== 'sddefault' && kind !== 'hq720') {
          pushUnique(`https://i.ytimg.com/vi/${vidId}/sddefault.jpg`);
        }
      }
    }

    // 6. Pinterest (i.pinimg.com — any Wx / WxH / WxH_RS prefix -> /originals/)
    if (host === 'i.pinimg.com' && /^\/\d+x(?:\d+)?(?:_[A-Za-z0-9]+)?\//i.test(path)) {
      const origPath = path.replace(/^\/\d+x(?:\d+)?(?:_[A-Za-z0-9]+)?\//i, '/originals/');
      const up = new URL(absUrl);
      up.pathname = origPath;
      pushUnique(up.href);
      if (/\.webp$/i.test(origPath)) {
        const upJpg = new URL(up.href);
        upJpg.pathname = origPath.replace(/\.webp$/i, '.jpg');
        pushUnique(upJpg.href);
      }
    }

    // 7. Wikimedia / Wikipedia
    if (host === 'upload.wikimedia.org' && /\/thumb\//i.test(path)) {
      const idx = path.lastIndexOf('/');
      if (idx > 0) {
        const origPath = path.slice(0, idx).replace(/\/thumb\//i, '/');
        if (origPath !== path && IMG_EXT_RE.test(origPath)) {
          const up = new URL(absUrl);
          up.pathname = origPath;
          up.search = '';
          pushUnique(up.href);
        }
      }
    }

    // 8. Google Photos / Blogger / YouTube Avatars (googleusercontent.com, ggpht.com, bp.blogspot.com)
    if (
      /(?:^|\.)(?:googleusercontent\.com|ggpht\.com|bp\.blogspot\.com)$/i.test(host) &&
      !hasAnySignedParam(u.searchParams)
    ) {
      const eqIdx = path.lastIndexOf('=');
      if (eqIdx > 0 && /^=(?:[a-z0-9-]+-)?[swh]\d+/i.test(path.slice(eqIdx))) {
        const up = new URL(absUrl);
        up.pathname = `${path.slice(0, eqIdx)}=s0`;
        pushUnique(up.href);
      } else if (/\/(?:s\d+|w\d+-h\d+)(?:-[a-z0-9-]+)?\//i.test(path)) {
        const up = new URL(absUrl);
        up.pathname = path.replace(/\/(?:s\d+|w\d+-h\d+)(?:-[a-z0-9-]+)?\//i, '/s0/');
        pushUnique(up.href);
      }
    }

    // 9. Amazon (all regional CDNs + hyphenated modifiers)
    if (
      /(?:^|\.)(?:media-amazon|ssl-images-amazon|images-amazon)\.com$/i.test(host) &&
      /\._[A-Z0-9_,-]+_\.(jpe?g|png|webp)$/i.test(path)
    ) {
      const rawPath = path.replace(/\._[A-Z0-9_,-]+_\.(jpe?g|png|webp)$/i, '.$1');
      if (rawPath !== path) {
        const up = new URL(absUrl);
        up.pathname = rawPath;
        pushUnique(up.href);
      }
    }

    // 10. WordPress & Jetpack Photon (i0..3.wp.com)
    if (/\/wp-content\/uploads\//i.test(path) || /^i[0-3]\.wp\.com$/i.test(host)) {
      const stripped = path
        .replace(/-\d{2,5}x\d{2,5}(?=\.(?:jpe?g|png|webp|avif|gif)(?:\.(?:webp|avif))?$)/i, '')
        .replace(/-scaled(?=\.(?:jpe?g|png|webp|avif)(?:\.(?:webp|avif))?$)/i, '')
        .replace(/\.(jpe?g|png)\.(?:webp|avif)$/i, '.$1');
      const up = new URL(absUrl);
      let changed = false;
      if (stripped !== path) {
        up.pathname = stripped;
        changed = true;
      }
      for (const qk of ['resize', 'w', 'h', 'fit', 'crop', 'zoom', 'quality']) {
        if (up.searchParams.has(qk)) {
          up.searchParams.delete(qk);
          changed = true;
        }
      }
      if (changed) pushUnique(up.href);
    }

    // 11. Shopify (width + height + crop + @2x/@3x + .progressive)
    if (
      /(?:^|\.)cdn\.shopify\.com$/i.test(host) ||
      /\/cdn\/shop\/(?:files|products|articles|collections|t)\//i.test(path)
    ) {
      const stripped = path
        .replace(/\.progressive(?=\.(?:jpe?g|png|webp|avif)$)/i, '')
        .replace(
          /_(?:\d+x\d*|\d*x\d+|pico|icon|thumb|small|compact|medium|large|grande|master)(?:_crop_[a-z]+)?(?:@\d+x)?(?=\.(?:jpe?g|png|webp|avif|gif)$)/i,
          ''
        );
      const up = new URL(absUrl);
      let changed = false;
      if (stripped !== path) {
        up.pathname = stripped;
        changed = true;
      }
      for (const qk of ['width', 'height', 'crop']) {
        if (up.searchParams.has(qk)) {
          up.searchParams.delete(qk);
          changed = true;
        }
      }
      if (changed) pushUnique(up.href);
    }

    // 12. Imgur (5-char and 7-char case-sensitive suffix + _d mobile thumbs)
    if (host === 'i.imgur.com') {
      const m = path.match(/^\/([a-zA-Z0-9]{5}|[a-zA-Z0-9]{7})([sbtmlh])\.(jpe?g|png|webp|gif)$/);
      if (m) {
        const up = new URL(absUrl);
        up.pathname = `/${m[1]}.${m[3]}`;
        up.search = '';
        pushUnique(up.href);
      } else {
        const dMatch = path.match(/^\/([a-zA-Z0-9]{5,7})_d\.(webp|jpe?g|png)$/i);
        if (dMatch) {
          pushUnique(`https://i.imgur.com/${dMatch[1]}.${dMatch[2].toLowerCase() === 'webp' ? 'jpg' : dMatch[2]}`);
        }
      }
    }

    // 13. Reddit (preview.redd.it -> i.redd.it without mutating preview signed params)
    if (host === 'preview.redd.it' && /^\/[a-zA-Z0-9_-]+\.(?:jpe?g|png|gif|webp)$/i.test(path)) {
      pushUnique(`https://i.redd.it${path}`);
    }

    // 14. Unsplash & Pexels
    if (host === 'images.unsplash.com' && !hasAnySignedParam(u.searchParams)) {
      const up = new URL(absUrl);
      let changed = false;
      for (const qk of ['w', 'h', 'max-w', 'max-h', 'fit', 'crop', 'dpr', 'q', 'auto', 'fm', 'cs', 'rect', 'ar', 'fp-x', 'fp-y', 'fp-z']) {
        if (up.searchParams.has(qk)) {
          up.searchParams.delete(qk);
          changed = true;
        }
      }
      if (changed) pushUnique(up.href);
    }
    if (host === 'images.pexels.com' && !hasAnySignedParam(u.searchParams)) {
      const up = new URL(absUrl);
      let changed = false;
      for (const qk of ['auto', 'cs', 'w', 'h', 'fit', 'dpr']) {
        if (up.searchParams.has(qk)) {
          up.searchParams.delete(qk);
          changed = true;
        }
      }
      if (changed) pushUnique(up.href);
    }

    // 15. Cloudinary (unsigned /image/upload/ transforms only)
    if ((host === 'res.cloudinary.com' || path.includes('/image/upload/')) && !path.includes('/s--')) {
      const marker = '/image/upload/';
      const idx = path.indexOf(marker);
      if (idx >= 0) {
        const tail = path.slice(idx + marker.length);
        const segs = tail.split('/');
        const kept = [];
        let strippedAny = false;
        let pastTransforms = false;
        for (const seg of segs) {
          if (!pastTransforms && !/^v\d+$/.test(seg) && /(?:^|,)(?:w|h|c|q|f|dpr|ar|g|b|e|t)_[^,]+/i.test(seg)) {
            strippedAny = true;
            continue;
          }
          pastTransforms = true;
          kept.push(seg);
        }
        if (strippedAny && kept.length > 0) {
          const up = new URL(absUrl);
          up.pathname = `${path.slice(0, idx + marker.length)}${kept.join('/')}`;
          pushUnique(up.href);
        }
      }
    }

    // 16. Imgix / Contentful / Sanity (unsigned only)
    if (
      (/(?:^|\.)imgix\.net$/i.test(host) || host === 'images.ctfassets.net' || host === 'cdn.sanity.io') &&
      !hasAnySignedParam(u.searchParams)
    ) {
      const up = new URL(absUrl);
      let changed = false;
      for (const qk of ['w', 'h', 'max-w', 'max-h', 'fit', 'crop', 'dpr', 'q', 'auto', 'fm', 'rect', 'ar', 'lossless', 'fl']) {
        if (up.searchParams.has(qk)) {
          up.searchParams.delete(qk);
          changed = true;
        }
      }
      if (changed) pushUnique(up.href);
    }

    // 17. Wix (static.wixstatic.com/media/.../v1/fill/...)
    if (host === 'static.wixstatic.com' && path.includes('/media/')) {
      const v1Idx = path.indexOf('/v1/');
      if (v1Idx > 0) {
        const up = new URL(absUrl);
        up.pathname = path.slice(0, v1Idx);
        up.search = '';
        pushUnique(up.href);
      }
    }

    // 18. Medium (miro.medium.com)
    if (host === 'miro.medium.com') {
      const v2Match = path.match(/^\/v2\/(?:(?:resize|format|da|fit):[^/]+\/)+(.+)$/i);
      if (v2Match && v2Match[1]) {
        const up = new URL(absUrl);
        up.pathname = `/v2/${v2Match[1]}`;
        pushUnique(up.href);
      } else {
        const maxMatch = path.match(/^\/max\/\d+\/(.+)$/i);
        if (maxMatch && maxMatch[1]) {
          const up = new URL(absUrl);
          up.pathname = `/v2/${maxMatch[1]}`;
          pushUnique(up.href);
        }
      }
    }

    // 19. Fandom / Wikia
    if (/(?:^|\.)(?:static|vignette)\.wikia\.nocookie\.net$/i.test(host) && path.includes('/revision/latest/')) {
      const idx = path.indexOf('/revision/latest/');
      if (idx > 0) {
        const up = new URL(absUrl);
        up.pathname = path.slice(0, idx + '/revision/latest'.length);
        up.searchParams.set('format', 'original');
        pushUnique(up.href);
      }
    }

    // 20. Squarespace
    if (host === 'images.squarespace-cdn.com' && /^\d+w$/i.test(u.searchParams.get('format') || '')) {
      const up = new URL(absUrl);
      up.searchParams.set('format', 'original');
      pushUnique(up.href);
    }

    // 21. Discord media proxy -> CDN original (preserves required signed ex/is/hm tokens!)
    if (host === 'media.discordapp.net' && path.startsWith('/attachments/')) {
      const up = new URL(absUrl);
      up.hostname = 'cdn.discordapp.com';
      for (const qk of ['width', 'height', 'format', 'quality']) {
        up.searchParams.delete(qk);
      }
      pushUnique(up.href);
    }
  } catch {
    // invalid URL
  }
  return upgrades;
}

export function formatBytes(val) {
  if (!val || val <= 0) return '';
  if (val < 1024) return `${val} B`;
  if (val < 1048576) return `${(val / 1024).toFixed(val < 10240 ? 1 : 0)} KB`;
  return `${(val / 1048576).toFixed(2)} MB`;
}

function normalizeFormatToken(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'png' || s === 'apng' || s === 'image/png') return 'PNG';
  if (s === 'jpg' || s === 'jpeg' || s === 'jfif' || s === 'pjpeg' || s === 'pjp' || s === 'image/jpeg' || s === 'image/jpg') return 'JPG';
  if (s === 'webp' || s === 'image/webp') return 'WEBP';
  if (s === 'avif' || s === 'image/avif') return 'AVIF';
  if (s === 'svg' || s === 'svg+xml' || s === 'image/svg+xml' || s === 'image/svg') return 'SVG';
  if (s === 'gif' || s === 'image/gif') return 'GIF';
  if (s === 'bmp' || s === 'image/bmp') return 'BMP';
  if (s === 'ico' || s === 'image/x-icon' || s === 'image/vnd.microsoft.icon') return 'ICO';
  if (s === 'tif' || s === 'tiff' || s === 'image/tiff') return 'TIFF';
  return '';
}

export function detectFormatFromText(urlOrMime) {
  const s = String(urlOrMime || '').toLowerCase();
  if (!s) return '';
  const direct = normalizeFormatToken(s.split(';')[0]);
  if (direct) return direct;
  // Explicit format query tokens take priority over embedded source filenames
  const qFmt = s.match(/(?:^|[?&])(?:format|fm|f)=(png|jpe?g|webp|avif|gif|bmp|ico|tiff?|svg)\b/i);
  if (qFmt) return normalizeFormatToken(qFmt[1]);
  if (s.includes('image/webp') || s.includes('.webp')) return 'WEBP';
  if (s.includes('image/avif') || s.includes('.avif')) return 'AVIF';
  if (s.includes('image/png') || s.includes('.png')) return 'PNG';
  if (s.includes('image/jpeg') || s.includes('image/jpg') || s.includes('.jpeg') || s.includes('.jpg') || s.includes('.jfif')) return 'JPG';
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
      // 1. Explicit CDN output format query parameters override path extension (e.g. photo.jpg?format=webp)
      for (const qk of ['format', 'fm', 'f']) {
        const qv = u.searchParams.get(qk);
        const qFmt = normalizeFormatToken(qv);
        if (qFmt) return qFmt;
      }
      // 2. Path leaf extension (handles double extensions like photo.jpg.webp -> WEBP)
      const leaf = u.pathname.split('/').pop() || '';
      const cleanLeaf = leaf.replace(/:(?:thumb|small|medium|large|orig|\d+x\d+)$/i, '');
      const extMatch = cleanLeaf.match(/\.([a-z0-9]{2,5})$/i);
      if (extMatch) {
        const fromExt = normalizeFormatToken(extMatch[1]);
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
  const f = String(fmt || '').trim().toLowerCase();
  if (f === 'jpg' || f === 'jpeg' || f === 'jfif') return 'image/jpeg';
  if (f === 'webp') return 'image/webp';
  if (f === 'avif') return 'image/avif';
  if (f === 'svg' || f === 'svg+xml') return 'image/svg+xml';
  if (f === 'gif') return 'image/gif';
  if (f === 'bmp') return 'image/bmp';
  if (f === 'ico') return 'image/x-icon';
  if (f === 'tiff' || f === 'tif') return 'image/tiff';
  if (f === 'apng' || f === 'png') return 'image/png';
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
    const host = u.hostname.toLowerCase();
    const parts = u.pathname.split('/').filter(Boolean);
    // YouTube /vi/<id>/maxresdefault.jpg -> <id>_maxresdefault
    if (/^(?:i\d?\.ytimg\.com|img\.youtube\.com)$/i.test(host) && parts.length >= 3 && /^vi(?:_webp)?$/i.test(parts[0])) {
      const leafNoExt = parts[2].replace(/\.[a-z0-9]{2,5}$/i, '');
      const cleanYt = sanitizeFileName(`${parts[1]}_${leafNoExt}`, '', 90);
      if (cleanYt) return cleanYt;
    }
    // Fandom /<name>/revision/latest -> <name>
    const revIdx = parts.findIndex((seg) => seg.toLowerCase() === 'revision');
    let rawLeaf = revIdx > 0 ? parts[revIdx - 1] : (parts[parts.length - 1] || '');
    rawLeaf = decodeURIComponent(rawLeaf)
      .replace(/:(?:thumb|small|medium|large|orig|\d+x\d+)$/i, '')
      .replace(/\.[a-z0-9]{2,5}$/i, '');
    const clean = sanitizeFileName(rawLeaf, '', 90);
    if (clean && clean !== 'image' && clean !== 'latest') return clean;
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

/**
 * Linear-time O(N) canonical URL normalizer for Smart Filter deduplication across 20+ CDNs.
 */
export function canonicalImageKey(url) {
  if (!url || url.startsWith('data:')) return url;
  try {
    let target = url;
    let u = new URL(target);
    // Unwrap Next.js / Vercel / Cloudflare proxies
    if ((u.pathname === '/_next/image' || u.pathname === '/_vercel/image') && u.searchParams.has('url')) {
      const inner = resolveAbsUrl(u.searchParams.get('url') || '', u.origin);
      if (inner && /^https?:\/\//i.test(inner)) {
        target = inner;
        u = new URL(target);
      }
    } else if (/^\/cdn-cgi\/image\/[^/]+\//i.test(u.pathname)) {
      const rest = u.pathname.replace(/^\/cdn-cgi\/image\/[^/]+\//i, '');
      const inner = resolveAbsUrl(/^https?:\/\//i.test(rest) ? rest : `/${rest}`, u.origin);
      if (inner && /^https?:\/\//i.test(inner)) {
        target = inner;
        u = new URL(target);
      }
    }

    let host = u.hostname.toLowerCase();
    // Collapse CDN sibling hosts (including multi-label Meta edge shards like instagram.fdac99-1.fna.fbcdn.net)
    if (host === 'preview.redd.it') host = 'i.redd.it';
    else if (host === 'media.discordapp.net') host = 'cdn.discordapp.com';
    else if (isMetaImageCdnHost(host)) host = 'scontent.meta';
    else if (/^i\d?\.ytimg\.com$|^img\.youtube\.com$/i.test(host)) host = 'i.ytimg.com';

    let p = u.pathname;
    try { p = decodeURIComponent(p); } catch { /* keep raw */ }
    p = p.toLowerCase();

    // Strip Meta path transform segments (/s1080x1080/, /p1080x1080/, /e35/, /c0.0.1080.1080a/, /dst-jpg_.../)
    if (host === 'scontent.meta') {
      p = p
        .replace(/\/(?:[sp]\d{2,5}x\d{2,5}|e\d{1,3}|c\d+(?:\.\d+){1,4}[a-z]?|dst-[a-z0-9_.-]+)(?=\/)/gi, '')
        .replace(/\/{2,}/g, '/');
    }

    // Wikimedia /thumb/.../NNNpx-File.jpg -> /.../File.jpg
    if (host === 'upload.wikimedia.org' && p.includes('/thumb/')) {
      const lastSlash = p.lastIndexOf('/');
      if (lastSlash > 0) p = p.slice(0, lastSlash).replace('/thumb/', '/');
    }
    // YouTube /vi_webp/<id>/hqdefault.webp -> /vi/<id>
    if (host === 'i.ytimg.com') {
      const yt = p.match(/^\/vi(?:_webp)?\/([a-z0-9_-]{11})\//i);
      if (yt) p = `/vi/${yt[1]}`;
    }
    // Wix /media/.../v1/... -> /media/...
    if (host === 'static.wixstatic.com' && p.includes('/v1/')) {
      p = p.slice(0, p.indexOf('/v1/'));
    }
    // Fandom /revision/latest/... -> /revision/latest
    if (p.includes('/revision/latest/')) {
      p = p.slice(0, p.indexOf('/revision/latest/') + '/revision/latest'.length);
    }
    // Medium /v2/resize:.../<id> or /max/800/<id> -> /v2/<id>
    if (host === 'miro.medium.com') {
      p = p.replace(/^\/v2\/(?:(?:resize|format|da|fit):[^/]+\/)+/, '/v2/').replace(/^\/max\/\d+\//, '/v2/');
    }
    // Imgur 5/7-char thumbnail suffix
    if (host === 'i.imgur.com') {
      const origPath = u.pathname;
      const im = origPath.match(/^\/([a-zA-Z0-9]{5}|[a-zA-Z0-9]{7})[sbtmlh]\.([a-z0-9]+)$/);
      if (im) p = `/${im[1].toLowerCase()}.${im[2].toLowerCase()}`;
    }
    // Linear O(1) Google =sNNN / =wNNN strip (zero quadratic regex!)
    const eqIdx = p.lastIndexOf('=');
    if (eqIdx > 0 && /^=(?:[a-z0-9-]+-)?[swh]\d+/i.test(p.slice(eqIdx))) {
      p = p.slice(0, eqIdx);
    }

    p = p
      .replace(/:(?:thumb|small|medium|large|orig|\d+x\d+)$/i, '')
      .replace(/\.progressive(?=\.[a-z0-9]+$)/i, '')
      .replace(/\.(jpe?g|png)\.(?:webp|avif)$/i, '.$1')
      .replace(/([_-])(?:\d{2,5}x\d{0,5}|\d{0,5}x\d{2,5})(?:_crop_[a-z]+)?(?:@\d+x)?(?=\.[a-z0-9]+$)/gi, '')
      .replace(/([_-])(?:\d{2,5}w|\d{2,5}h|w\d{2,5}|h\d{2,5})(?=\.[a-z0-9]+$)/gi, '')
      .replace(/([_-])(?:pico|icon|thumb|thumbnail|small|medium|large|preview|scaled|retina|grande|compact|master|normal|bigger|mini)(?:_crop_[a-z]+)?(?:@\d+x)?(?=\.[a-z0-9]+$)/gi, '')
      .replace(/@\d+x(?=\.[a-z0-9]+$)/gi, '')
      .replace(/^\/\d+x(?:\d+)?(?:_[a-z0-9]+)?\//i, '/__pin__/')
      .replace(/^\/originals\//i, '/__pin__/')
      .replace(/\._[a-z0-9_,-]+_(?=\.(?:jpe?g|png|webp)$)/i, '');

    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const kl = k.toLowerCase();
      if (STRIP_QUERY_KEYS.has(kl)) continue;
      if (kl === 'c' && /^\d{1,4}x\d{1,4}$/i.test(v)) continue;
      kept.push(`${kl}=${v}`);
    }
    kept.sort();
    return `${u.protocol}//${host}${p}${kept.length ? `?${kept.join('&')}` : ''}`;
  } catch {
    return url;
  }
}

export function computeSmartScore(item) {
  const w = item.width || 0;
  const h = item.height || 0;
  const px = w * h;
  const bytes = item.fileSize || 0;
  // Never scan multi-MB base64 data: URL bodies with regexes
  const srcText = item.src && !item.src.startsWith('data:') ? item.src : '';
  const hay = `${srcText} ${item.alt || ''} ${item.title || ''} ${item.format || ''}`.toLowerCase();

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
  // Only penalize social/UI chrome buttons on small assets (never penalize real Instagram/Facebook/YouTube photos!)
  const maxDim = Math.max(w, h);
  if (maxDim < 280 && /facebook|twitter|instagram|linkedin|youtube|whatsapp|share|social|header|footer|nav|menu|button/i.test(hay)) {
    score -= 30;
  } else if (/(?:^|[/_.-])(?:share[-_]?btn|social[-_]?icon|nav[-_]?bar|menu[-_]?btn)(?:[/_.-]|$)/i.test(hay)) {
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
    const key = item.canonicalKey || canonicalImageKey(item.src);
    const prev = winners.get(key);
    const px = (item.width || 0) * (item.height || 0);
    const bytes = item.fileSize || 0;
    if (
      !prev ||
      px > prev.px ||
      (px === prev.px && bytes > prev.bytes) ||
      (px === prev.px && bytes === prev.bytes && res.score > prev.score) ||
      (px === prev.px && bytes === prev.bytes && res.score === prev.score && item.domIndex < prev.item.domIndex)
    ) {
      winners.set(key, { item, score: res.score, px, bytes });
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
    if (isSafeRegexBody(pattern)) {
      try {
        const re = new RegExp(pattern, flags.replace(/[^imsu]/g, '') || 'i');
        return (item) => {
          const hay = item.searchHaystack || '';
          return re.test(hay.length > 2048 ? hay.slice(0, 2048) : hay);
        };
      } catch {
        // fall through to substring
      }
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
    if (mode === 'pixels_desc') return pxB - pxA || (b.fileSize || 0) - (a.fileSize || 0) || a.domIndex - b.domIndex;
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

// --- Shared Max-Resolution Identity & Host-Equivalence Helpers (Overlay + Service Worker) ---

const META_CDN_HOST_RE = /(?:^|\.)(?:fbcdn\.net|cdninstagram\.com)$/i;
const INSTAGRAM_CDN_HOST_RE = /(?:^|\.)cdninstagram\.com$|^instagram\.[^.]+\.fna\.fbcdn\.net$/i;
const META_LEAF_ID_RE = /^(\d{6,}(?:_\d{6,})+?)_[a-z]\.(?:jpe?g|png|webp|avif|heic|heif)$/i;
const META_BLOCKED_PATH_RE = /\/(?:safe_image|rsrc)\.php(?:[\/;?#]|$)/i;
const DISALLOWED_UPGRADE_EXT_RE = /\.(?:svgz?|html?|xhtml|xml|m?js|css|json|txt|pdf)(?:[?#]|$)/i;

const SHARED_MULTI_TENANT_HOST_SEGMENTS = new Map([
  ['res.cloudinary.com', 1],
  ['images.ctfassets.net', 1],
  ['cdn.sanity.io', 2],
  ['cdn.shopify.com', 4],
  ['static.wixstatic.com', 2],
  ['storage.googleapis.com', 1],
  ['s3.amazonaws.com', 1],
  ['firebasestorage.googleapis.com', 3],
  ['raw.githubusercontent.com', 2],
]);

function getSharedTenantSegCount(host) {
  const h = String(host || '').toLowerCase().replace(/\.+$/, '');
  if (!h) return 0;
  const exact = SHARED_MULTI_TENANT_HOST_SEGMENTS.get(h);
  if (exact) return exact;
  if (/^res-\d+\.cloudinary\.com$/i.test(h)) return 1;
  if (/^s3[.-][a-z0-9-]+\.amazonaws\.com$/i.test(h)) return 1;
  return 0;
}

function isBlockedMetaPath(pathname) {
  const raw = String(pathname || '');
  if (META_BLOCKED_PATH_RE.test(raw)) return true;
  // Fail closed on double-encoded percent sequences or malformed percent-encoding
  if (/%25/i.test(raw)) return true;
  try {
    const decoded = decodeURIComponent(raw);
    if (META_BLOCKED_PATH_RE.test(decoded)) return true;
  } catch {
    return true;
  }
  return false;
}

const GENERIC_IMAGE_STEMS = new Set([
  'image', 'photo', 'picture', 'thumb', 'thumbnail', 'default', 'index',
  'logo', 'icon', 'avatar', 'placeholder', 'banner', 'cover', 'media',
  'img', 'pic', 'preview', 'poster', 'asset', 'original', 'full', 'large',
]);

export function isMetaImageCdnHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  if (!h || h.startsWith('static.')) return false;
  return META_CDN_HOST_RE.test(h);
}

export function extractMetaMediaIdentity(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (!isMetaImageCdnHost(u.hostname)) return null;
    if (isBlockedMetaPath(u.pathname)) return null;
    const leaf = u.pathname.slice(u.pathname.lastIndexOf('/') + 1);
    const m = leaf.match(META_LEAF_ID_RE);
    if (!m) return null;
    const fullId = m[1];
    const groups = fullId.split('_');
    const digitCount = groups.reduce((acc, g) => acc + g.length, 0);
    if (groups.length < 2 || digitCount < 16) return null;
    const tailPair =
      groups.length >= 3 && groups[1].length >= 10 && groups[2].length >= 10
        ? `${groups[1]}_${groups[2]}`
        : '';
    // Restrict ig_cache_key matching strictly to Instagram CDN hosts with a valid Meta version suffix (blocks unsigned fbcdn query spoofing)
    const hostLower = u.hostname.toLowerCase().replace(/\.+$/, '');
    let igPk = '';
    if (INSTAGRAM_CDN_HOST_RE.test(hostLower)) {
      const rawCacheKey = u.searchParams.get('ig_cache_key') || '';
      const ckMatch = rawCacheKey.match(/^([A-Za-z0-9+/=_-]{12,64})\.\d+-[A-Za-z0-9._-]{2,32}$/);
      if (ckMatch) igPk = ckMatch[1];
    }
    return { fullId, tailPair, igPk };
  } catch {
    return null;
  }
}

export function metaIdentitiesMatch(urlA, urlB) {
  const a = extractMetaMediaIdentity(urlA);
  const b = extractMetaMediaIdentity(urlB);
  if (!a || !b) return false;
  if (a.fullId === b.fullId) return true;
  if (a.tailPair && b.tailPair && a.tailPair === b.tailPair) return true;
  if (a.igPk && b.igPk && a.igPk === b.igPk) return true;
  return false;
}

export function scoreMetaResolutionHint(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return 0;
  try {
    const u = new URL(rawUrl);
    if (!isMetaImageCdnHost(u.hostname)) return 0;
    const stp = (u.searchParams.get('stp') || '').toLowerCase();
    const path = u.pathname.toLowerCase();
    const hasPathResize = /\/[sp]\d{2,5}x\d{2,5}\//.test(path);
    const hasPathCrop = /\/c\d+(?:\.\d+){1,4}[a-z]?\//.test(path);
    const stpDimMatch = stp.match(/(?:^|_)[sp](\d{2,5})x(\d{2,5})(?:_|$)/);
    const pathDimMatch = path.match(/\/[sp](\d{2,5})x(\d{2,5})\//);
    const hasStpCrop = /(?:^|_)c\d+(?:\.\d+){1,4}/.test(stp);
    const hasStpResize = Boolean(stpDimMatch) || /(?:^|_)dst-[a-z0-9]+_e\d+_[sp]\d+/.test(stp);

    if (!hasPathResize && !hasPathCrop && !hasStpResize && !hasStpCrop) {
      // Unresized original signed Meta URL (e.g., 3072x4096) — strongest preference
      return 100000000;
    }
    const dm = stpDimMatch || pathDimMatch;
    if (dm) {
      const area = Number(dm[1]) * Number(dm[2]);
      return hasPathCrop || hasStpCrop ? Math.floor(area * 0.85) : area;
    }
    return hasPathCrop || hasStpCrop ? 10000 : 500000;
  } catch {
    return 0;
  }
}

export function isDisallowedUpgradeUrlHint(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  try {
    const u = new URL(rawUrl);
    if (DISALLOWED_UPGRADE_EXT_RE.test(u.pathname)) return true;
    for (const key of ['format', 'fm', 'f', 'ext', 'output']) {
      const v = (u.searchParams.get(key) || '').trim().toLowerCase();
      if (v === 'svg' || v === 'svgz' || v === 'html' || v === 'htm' || v === 'xml' || v === 'js') {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function getTenantPathPrefix(pathname, segCount) {
  const raw = String(pathname || '');
  // Reject encoded slashes, backslashes, encoded dots, double-encoding, or literal dot-segments that could traverse tenants
  if (/%(?:2f|5c|2e|25)/i.test(raw) || raw.includes('\\') || /\/\.{1,2}(?:\/|$)/.test(raw)) {
    return '';
  }
  const segs = raw.split('/').filter(Boolean);
  if (segs.length < segCount) return '';
  const decodedSegs = [];
  for (let i = 0; i < segCount; i++) {
    try {
      const dec = decodeURIComponent(segs[i]);
      if (!dec || dec === '.' || dec === '..' || dec.includes('/') || dec.includes('\\')) return '';
      decodedSegs.push(dec.toLowerCase());
    } catch {
      return '';
    }
  }
  return decodedSegs.join('/');
}

function extractNormalizedStem(rawUrl) {
  try {
    const u = new URL(rawUrl);
    let leaf = u.pathname.slice(u.pathname.lastIndexOf('/') + 1);
    try { leaf = decodeURIComponent(leaf); } catch { /* keep */ }
    leaf = leaf.toLowerCase().replace(/\.[a-z0-9]{2,5}$/, '');
    leaf = leaf
      .replace(/([_-])(?:\d{2,5}x\d{0,5}|\d{0,5}x\d{2,5})(?:_crop_[a-z]+)?(?:@\d+x)?$/i, '')
      .replace(/([_-])(?:\d{2,5}w|\d{2,5}h|w\d{2,5}|h\d{2,5})$/i, '')
      .replace(/([_-])(?:pico|icon|thumb|thumbnail|small|medium|large|preview|scaled|retina|grande|compact|master|normal|bigger|mini)(?:_crop_[a-z]+)?(?:@\d+x)?$/i, '')
      .replace(/@\d+x$/i, '')
      .replace(/\._[a-z0-9_,-]+_$/i, '');
    return leaf;
  } catch {
    return '';
  }
}

/**
 * Gate 2: Verifies that `candUrl` is on a trusted equivalent host relative to `rawUrl`.
 * Enforces schemeful parity, default-port lock on cross-origin, shared-host tenant path prefix,
 * Meta CDN cluster (`*.fbcdn.net` <-> `*.cdninstagram.com`), SW-only deterministic CDN pairs,
 * and non-multi-tenant same-site eTLD+1 equivalence.
 */
export function isAllowedUpgradeHost(candUrl, rawUrl, { isSwDerived = false } = {}) {
  if (!candUrl || !rawUrl || typeof candUrl !== 'string' || typeof rawUrl !== 'string') return false;
  try {
    const cand = new URL(candUrl);
    const raw = new URL(rawUrl);
    if ((cand.protocol !== 'http:' && cand.protocol !== 'https:') || cand.protocol !== raw.protocol) {
      return false;
    }
    if (cand.username || cand.password || raw.username || raw.password) return false;
    // Reject trailing-dot FQDN hostnames so they cannot bypass same-origin / shared-tenant locks
    if (cand.hostname.endsWith('.') || raw.hostname.endsWith('.')) return false;

    const candHost = cand.hostname.toLowerCase();
    const rawHost = raw.hostname.toLowerCase();
    if (!candHost || !rawHost) return false;

    // 1. Authoritative shared multi-tenant host lock (exact origin + strict tenant path prefix; never falls through)
    const rawTenantSegs = getSharedTenantSegCount(rawHost);
    const candTenantSegs = getSharedTenantSegCount(candHost);
    if (rawTenantSegs > 0 || candTenantSegs > 0) {
      if (cand.origin !== raw.origin || rawTenantSegs !== candTenantSegs) return false;
      const pCand = getTenantPathPrefix(cand.pathname, rawTenantSegs);
      const pRaw = getTenantPathPrefix(raw.pathname, rawTenantSegs);
      return Boolean(pCand && pRaw && pCand === pRaw);
    }

    // 2. Authoritative Meta CDN cluster lock (HTTPS, default port, excludes static.*, safe_image.php, rsrc.php; never falls through)
    if (META_CDN_HOST_RE.test(rawHost) || META_CDN_HOST_RE.test(candHost)) {
      if (cand.protocol !== 'https:' || cand.port !== '' || raw.port !== '') return false;
      if (!isMetaImageCdnHost(rawHost) || !isMetaImageCdnHost(candHost)) return false;
      if (isBlockedMetaPath(cand.pathname) || isBlockedMetaPath(raw.pathname)) return false;
      return true;
    }

    // 3. Exact same-origin on non-shared, non-Meta hosts
    if (cand.origin === raw.origin) {
      return true;
    }

    // Cross-origin candidates require matching default port (80/443 only)
    if (cand.port !== raw.port || cand.port !== '') return false;

    // 4. Explicit SW-only deterministic Tier 1 CDN upgrade pairs
    if (isSwDerived && cand.protocol === 'https:') {
      if (rawHost === 'preview.redd.it' && candHost === 'i.redd.it' && cand.pathname === raw.pathname) {
        return true;
      }
      if (
        rawHost === 'media.discordapp.net' &&
        candHost === 'cdn.discordapp.com' &&
        cand.pathname === raw.pathname &&
        cand.pathname.startsWith('/attachments/')
      ) {
        return true;
      }
      if ((rawHost === 'img.youtube.com' || /^i\d?\.ytimg\.com$/.test(rawHost)) && candHost === 'i.ytimg.com') {
        const rawYt = raw.pathname.match(/^\/vi(?:_webp)?\/([a-zA-Z0-9_-]{11})\//);
        const candYt = cand.pathname.match(/^\/vi(?:_webp)?\/([a-zA-Z0-9_-]{11})\//);
        if (rawYt && candYt && rawYt[1] === candYt[1]) return true;
      }
      if (rawHost === 'substackcdn.com' && candHost === 'substack-post-media.s3.amazonaws.com') {
        try {
          const decodedRawPath = decodeURIComponent(raw.pathname);
          const embeddedMarker = `${cand.origin}${cand.pathname}`;
          if (decodedRawPath.endsWith(embeddedMarker) || decodedRawPath.includes(`${embeddedMarker}?`)) {
            return true;
          }
        } catch {
          return false;
        }
      }
    }

    // 5. Non-multi-tenant same-site eTLD+1 CDN sharding (e.g. cdn1.example.com <-> cdn2.example.com)
    return isSameOriginOrSite(candUrl, rawUrl);
  } catch {
    return false;
  }
}

/**
 * Gate 3: Verifies asset identity correlation between an upgrade candidate and the rendered `rawUrl`.
 * Prevents cross-photo swapping on Meta CDNs and arbitrary bait-and-switch via DOM/JSON hints.
 */
export function correlatesWithRawImage(candUrl, rawUrl, { source = 'hint' } = {}) {
  if (!candUrl || !rawUrl || candUrl === rawUrl) return false;
  if (isDisallowedUpgradeUrlHint(candUrl)) return false;
  try {
    const cand = new URL(candUrl);
    const raw = new URL(rawUrl);
    const rawHost = raw.hostname.toLowerCase().replace(/\.+$/, '');

    // Meta CDN cluster ALWAYS requires exact pathname-leaf media-ID correlation
    if (isMetaImageCdnHost(rawHost) || isMetaImageCdnHost(cand.hostname)) {
      return metaIdentitiesMatch(candUrl, rawUrl);
    }

    // SW-derived deterministic upgrades (buildHighResUpgrades) already passed Gate 2
    if (source === 'sw-upgrade') {
      return true;
    }

    // Canonical URL key match (covers 20+ CDN transform patterns)
    if (canonicalImageKey(candUrl) === canonicalImageKey(rawUrl)) {
      return true;
    }

    // Exact same-origin srcset on non-shared hosts supports content-hashed responsive variants
    if (source === 'srcset' && cand.origin === raw.origin && getSharedTenantSegCount(rawHost) === 0) {
      return true;
    }

    // Non-Meta DOM/JSON/same-site hints require matching non-generic normalized filename stem
    const stemA = extractNormalizedStem(rawUrl);
    const stemB = extractNormalizedStem(candUrl);
    if (stemA.length >= 8 && stemA === stemB && !GENERIC_IMAGE_STEMS.has(stemA)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
