/**
 * Pure, unit-testable image processing helpers for VSC Image Downloader:
 * Region capture physical-pixel crop clamping, per-format conversion decision logic,
 * System/Original/Resolution/Custom filename & single-segment basedonurl subfolder templating,
 * and CSP-hardened Offline HTML Visual Board generation.
 */

import { isSafeHttpUrl, sanitizeFileName, sanitizeFolderSegment } from './url-safety.js';
import { formatBytes } from './image-filters.js';
import {
  REG_ENDS_WITH_FLAGS,
  validateSitePattern,
  matchesSitePattern,
  isPlainDomainPattern,
} from '../utils/site-pattern.js';

export const PREFS_STORAGE_KEY = 'vscImageDownloaderPrefsV2';

export const DEFAULT_ONPAGE_EXCLUDED_SITES = Object.freeze([
  'gemini.google.com',
  'chatgpt.com',
  'chat.openai.com',
  'canva.com',
  'photos.google.com',
  'meet.google.com',
]);

export const MAX_EXCLUDED_SITES = 200;

const BUILTIN_HARD_EXCLUDED_HOSTS = new Set(['hangouts.google.com']);
const MAX_EXCLUDED_PATTERN_LENGTH = 212;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export const FILENAME_MODES = {
  SYSTEM_NAME: 'SYSTEM_NAME',
  ORIGINAL_FILE_NAME: 'ORIGINAL_FILE_NAME',
  RES_NAME: 'RES_NAME',
  CUSTOM_NAME: 'CUSTOM_NAME',
};

export const DEFAULT_DOWNLOAD_PREFS = Object.freeze({
  specifyDownloadOptions: true,
  subfolder: '',
  fileNameMode: FILENAME_MODES.CUSTOM_NAME,
  customName: 'MHS',
  convertSource: 'ALL',
  convertTarget: 'png',
  downloadAsZip: false,
  quality: 92,
  svgScale: 2,
  maxEdge: 0,
  preferNonWebp: false,
  includeHighResUpgrades: true,
  showOnPageDownloadButton: true,
  onPageDownloadExcludedSites: DEFAULT_ONPAGE_EXCLUDED_SITES,
});

function isValidExcludedHost(host) {
  if (!isPlainDomainPattern(host)) return false;
  const clean = host.replace(/\.+$/, '');
  const labels = clean.split('.');
  if (labels.length < 2) return false;
  for (let i = 0; i < labels.length; i++) {
    const lbl = labels[i];
    if (!lbl || lbl.length > 63 || lbl.startsWith('-') || lbl.endsWith('-')) return false;
  }
  return true;
}

function normalizeHostPart(rawHost) {
  let host = String(rawHost || '').toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('www.') && host.slice(4).includes('.')) {
    host = host.slice(4);
  }
  return host;
}

export function normalizeExcludedSitePattern(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Enter a website domain, path, or /regex/.' };
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: 'Website pattern contains invalid characters.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter a website domain, path, or /regex/.' };
  }
  if (trimmed.length > MAX_EXCLUDED_PATTERN_LENGTH) {
    return { ok: false, error: `Pattern must be ${MAX_EXCLUDED_PATTERN_LENGTH} characters or fewer.` };
  }

  if (trimmed.startsWith('/')) {
    const flagMatch = trimmed.match(REG_ENDS_WITH_FLAGS);
    if (!flagMatch || flagMatch.index <= 1) {
      return { ok: false, error: 'Invalid regular expression pattern.' };
    }
    const check = validateSitePattern(trimmed);
    if (!check.valid) {
      return { ok: false, error: 'Invalid or unsafe regular expression pattern.' };
    }
    return { ok: true, pattern: trimmed };
  }

  if (/\s/.test(trimmed)) {
    return { ok: false, error: 'Website pattern cannot contain spaces.' };
  }

  let host = '';
  let pathPart = '';

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, error: 'Invalid website URL.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Only http:// and https:// websites are supported.' };
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return { ok: false, error: 'Invalid website host.' };
    }
    host = normalizeHostPart(parsed.hostname);
    pathPart = (parsed.pathname || '').replace(/\/+$/, '');
  } else {
    if (trimmed.includes('://')) {
      return { ok: false, error: 'Only http:// and https:// websites are supported.' };
    }
    const work = trimmed.replace(/^\*\./, '');
    const sepIdx = work.search(/[/?#]/);
    let authority = sepIdx >= 0 ? work.slice(0, sepIdx) : work;
    const rest = sepIdx >= 0 ? work.slice(sepIdx) : '';

    if (!authority || authority.includes('@')) {
      return { ok: false, error: 'Invalid website host.' };
    }
    if (authority.includes(':')) {
      const portMatch = authority.match(/^([^:]+):(\d{1,5})$/);
      if (!portMatch) {
        return { ok: false, error: 'Invalid website host or unsupported protocol.' };
      }
      const portNum = Number(portMatch[2]);
      if (portNum < 1 || portNum > 65535 || !portMatch[1].includes('.')) {
        return { ok: false, error: 'Invalid website host or port.' };
      }
      authority = portMatch[1];
    }

    host = normalizeHostPart(authority);
    pathPart = rest.split(/[?#]/)[0].replace(/\/+$/, '');
  }

  if (!isValidExcludedHost(host)) {
    return { ok: false, error: 'Enter a valid domain (e.g. example.com or example.com/app).' };
  }

  const pattern = pathPart ? `${host}${pathPart}` : host;
  if (pattern.length > MAX_EXCLUDED_PATTERN_LENGTH) {
    return { ok: false, error: `Pattern must be ${MAX_EXCLUDED_PATTERN_LENGTH} characters or fewer.` };
  }
  const check = validateSitePattern(pattern);
  if (!check.valid) {
    return { ok: false, error: check.error || 'Invalid website pattern.' };
  }
  return { ok: true, pattern };
}

export function normalizeExcludedSitesList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (let i = 0; i < list.length && out.length < MAX_EXCLUDED_SITES; i++) {
    const res = normalizeExcludedSitePattern(list[i]);
    if (!res.ok) continue;
    const key = res.pattern.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(res.pattern);
  }
  return out;
}

export function isUrlExcludedForOnPageDownload(url, excludedSites = DEFAULT_ONPAGE_EXCLUDED_SITES) {
  if (!url || typeof url !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return false;
  if (BUILTIN_HARD_EXCLUDED_HOSTS.has(host)) return true;

  const list = Array.isArray(excludedSites) ? excludedSites : DEFAULT_ONPAGE_EXCLUDED_SITES;
  for (let i = 0; i < list.length; i++) {
    const pat = list[i];
    if (typeof pat !== 'string' || !pat) continue;
    if (matchesSitePattern(pat, url)) return true;
  }
  return false;
}

export function hasPathScopedExcludedSites(excludedSites = []) {
  if (!Array.isArray(excludedSites)) return false;
  for (let i = 0; i < excludedSites.length; i++) {
    const pat = typeof excludedSites[i] === 'string' ? excludedSites[i].trim() : '';
    if (pat && !isPlainDomainPattern(pat)) return true;
  }
  return false;
}

/**
 * Resolves effective download options from saved prefs (shared by Gallery UI, SW, and Offscreen).
 */
export function resolveEffectiveDownloadConfig(savedPrefs = {}) {
  const hasSavedObj = Boolean(savedPrefs && typeof savedPrefs === 'object');
  const p = hasSavedObj ? { ...DEFAULT_DOWNLOAD_PREFS, ...savedPrefs } : DEFAULT_DOWNLOAD_PREFS;
  const onPageDownloadExcludedSites = hasSavedObj && Array.isArray(savedPrefs.onPageDownloadExcludedSites)
    ? normalizeExcludedSitesList(savedPrefs.onPageDownloadExcludedSites)
    : [...DEFAULT_ONPAGE_EXCLUDED_SITES];
  if (!p.specifyDownloadOptions) {
    return {
      subfolder: '',
      fileNameMode: FILENAME_MODES.ORIGINAL_FILE_NAME,
      customName: '',
      convertSource: 'NONE',
      convertTarget: 'original',
      downloadAsZip: Boolean(p.downloadAsZip),
      quality: 92,
      svgScale: 2,
      maxEdge: 0,
      preferNonWebp: false,
      includeHighResUpgrades: p.includeHighResUpgrades !== false,
      showOnPageDownloadButton: p.showOnPageDownloadButton !== false,
      onPageDownloadExcludedSites,
    };
  }
  const convertSource = p.convertSource || DEFAULT_DOWNLOAD_PREFS.convertSource;
  return {
    subfolder: p.subfolder || '',
    fileNameMode: p.fileNameMode || DEFAULT_DOWNLOAD_PREFS.fileNameMode,
    customName: p.customName ?? DEFAULT_DOWNLOAD_PREFS.customName,
    convertSource,
    convertTarget: convertSource === 'NONE' ? 'original' : (p.convertTarget || DEFAULT_DOWNLOAD_PREFS.convertTarget),
    downloadAsZip: Boolean(p.downloadAsZip),
    quality: p.quality || 92,
    svgScale: p.svgScale || 2,
    maxEdge: p.maxEdge || 0,
    preferNonWebp: Boolean(p.preferNonWebp),
    includeHighResUpgrades: p.includeHighResUpgrades !== false,
    showOnPageDownloadButton: p.showOnPageDownloadButton !== false,
    onPageDownloadExcludedSites,
  };
}

/**
 * Computes a clamped physical-pixel crop rectangle from a region capture rect
 * and the natural dimensions of the captured tab screenshot.
 */
export function computeRegionCropBox(rect, imageWidth, imageHeight) {
  if (!rect || typeof rect !== 'object') {
    throw new Error('Missing capture rectangle');
  }
  const natW = Math.floor(Number(imageWidth) || 0);
  const natH = Math.floor(Number(imageHeight) || 0);
  if (natW < 1 || natH < 1) {
    throw new Error('Screenshot image has invalid dimensions');
  }

  const hasPhysical = Number.isFinite(Number(rect.width)) && Number.isFinite(Number(rect.height));
  const scale = hasPhysical ? 1 : Math.max(0.5, Math.min(4, Number(rect.dpr) || 1));
  const rawX = Number(rect.x);
  const rawY = Number(rect.y);
  const rawW = hasPhysical ? Number(rect.width) : Number(rect.w);
  const rawH = hasPhysical ? Number(rect.height) : Number(rect.h);

  if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || !Number.isFinite(rawW) || !Number.isFinite(rawH)) {
    throw new Error('Capture rectangle contains non-finite coordinates');
  }
  if (rawW <= 0 || rawH <= 0) {
    throw new Error('Capture rectangle has zero area');
  }

  const sx = Math.min(natW - 1, Math.max(0, Math.round(rawX * scale)));
  const sy = Math.min(natH - 1, Math.max(0, Math.round(rawY * scale)));
  const sw = Math.max(1, Math.min(natW - sx, Math.round(rawW * scale)));
  const sh = Math.max(1, Math.min(natH - sy, Math.round(rawH * scale)));
  return { sx, sy, sw, sh };
}

/**
 * Determines whether an image of `detectedFormat` should be converted to `targetFormat`
 * under `convertSource` (`NONE`, `ALL`, or a specific format like `WEBP`, `SVG`, `PNG`).
 */
export function shouldConvertItem(detectedFormat, targetFormat, convertSource = 'ALL') {
  const dst = String(targetFormat || '').toLowerCase();
  if (!dst || dst === 'original') return false;
  const srcRule = String(convertSource || 'ALL').trim().toUpperCase();
  if (!srcRule || srcRule === 'NONE') return false;
  const srcFmt = String(detectedFormat || '').toUpperCase();
  if (srcRule === 'ALL') return true;
  if (srcRule === 'JPEG') return srcFmt === 'JPG' || srcFmt === 'JPEG';
  return srcFmt === srcRule;
}

/**
 * Determines whether raw bytes can be passed through losslessly without canvas re-encoding.
 */
export function canPassThroughLosslessly(actualFormat, targetFormat, convertSource, maxEdge, width, height) {
  const actualUpper = String(actualFormat || '').toUpperCase();
  const targetUpper = String(targetFormat || '').toUpperCase();
  const normTarget = targetUpper === 'JPEG' ? 'JPG' : targetUpper;
  const wantConvert = shouldConvertItem(actualUpper, targetFormat, convertSource);
  const formatMatches = !wantConvert || actualUpper === normTarget;
  if (!formatMatches) return false;

  const limit = Math.max(0, Number(maxEdge) || 0);
  if (limit === 0) return true;
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  return w > 0 && h > 0 && Math.max(w, h) <= limit;
}

export function buildOutputFilename(
  item,
  ext,
  index1Based,
  {
    fileNameMode = FILENAME_MODES.ORIGINAL_FILE_NAME,
    customName = '',
    pageDomain = 'page',
    date = new Date(),
  } = {}
) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const stem = item?.fileNameStem || `image_${index1Based}`;
  const cleanExt = String(ext || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';

  let pattern;
  if (fileNameMode === FILENAME_MODES.SYSTEM_NAME) {
    pattern = `imgi_${index1Based}_{name}`;
  } else if (fileNameMode === FILENAME_MODES.RES_NAME) {
    pattern = '{width}x{height}_{name}';
  } else if (fileNameMode === FILENAME_MODES.CUSTOM_NAME) {
    const trimmedCustom = String(customName || '').trim();
    pattern = trimmedCustom ? (trimmedCustom.includes('{') ? trimmedCustom : `${trimmedCustom}_{index}`) : 'image_{index}';
  } else {
    pattern = '{name}';
  }

  // Single-pass callback replacement avoids `$&` / `$$` corruption and recursive token expansion
  const tokens = {
    name: String(stem),
    index: String(index1Based).padStart(3, '0'),
    width: String(item?.width || 0),
    height: String(item?.height || 0),
    domain: String(pageDomain || 'page'),
    date: dateStr,
  };
  const rendered = pattern.replace(/\{(name|index|width|height|domain|date)\}/gi, (_, key) => tokens[key.toLowerCase()]);
  const safeStem = sanitizeFileName(rendered, `image_${index1Based}`, 160);
  return `${safeStem}.${cleanExt}`;
}

export function buildSubfolderPrefix(rawSubfolder, { pageDomain = 'page', pageTitle = '', date = new Date() } = {}) {
  const raw = String(rawSubfolder || '').trim();
  if (!raw) return '';
  // Sanitize pageTitle as a single folder segment so slashes in titles (e.g. "r/wallpapers") don't create nested dirs
  const safeSingleTitle = sanitizeFileName(pageTitle || '', '', 80);
  const safeSingleDomain = sanitizeFileName(pageDomain || 'page', 'page', 80);
  if (raw.toLowerCase() === 'basedonurl') {
    return safeSingleTitle || safeSingleDomain || 'images';
  }
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const dateStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const tokens = {
    domain: safeSingleDomain,
    title: safeSingleTitle || safeSingleDomain,
    date: dateStr,
  };
  const expanded = raw.replace(/\{(domain|title|date)\}/gi, (_, key) => tokens[key.toLowerCase()]);
  return sanitizeFolderSegment(expanded);
}

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildOfflineHtmlBoard(items, { pageDomain = 'page', pageUrl = '', incognito = false } = {}) {
  const safeItems = (items || []).filter((it) => it && (isSafeHttpUrl(it.src) || /^data:image\//i.test(it.src)));
  const cardsHtml = safeItems
    .map((it) => {
      const safeSrc = escapeHtml(it.src);
      const safeTitle = escapeHtml(it.fileNameStem || it.alt || 'Image');
      const dims = it.width > 0 && it.height > 0 ? `${it.width} × ${it.height}` : '? × ?';
      const meta = escapeHtml([dims, it.format, formatBytes(it.fileSize)].filter(Boolean).join(' · '));
      return `<figure class="tile"><div class="stage"><img src="${safeSrc}" alt="${safeTitle}" loading="lazy" referrerpolicy="no-referrer"></div><figcaption><strong>${safeTitle}</strong><span>${meta}</span></figcaption></figure>`;
    })
    .join('\n');

  const safeDomainLabel = incognito ? 'Incognito Session' : pageDomain;
  const sourceLine = incognito
    ? `${safeItems.length} image${safeItems.length === 1 ? '' : 's'} · Exported from Incognito (external URLs load from network when opened)`
    : `${safeItems.length} image${safeItems.length === 1 ? '' : 's'} · Source: ${escapeHtml(pageUrl)}`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; img-src https: http: data:; style-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(safeDomainLabel)} — MediaMan Visual Image Board</title>
<style>
  :root { color-scheme: light dark; --bg: #f8fafc; --surface: #ffffff; --stage: #f1f5f9; --border: #e2e8f0; --text: #0f172a; --muted: #64748b; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0e1116; --surface: #161b22; --stage: #21262d; --border: #30363d; --text: #f0f6fc; --muted: #8b949e; }
  }
  body { margin: 0; padding: 24px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); }
  h1 { margin: 0 0 6px; font-size: 20px; }
  p { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  @media (min-width: 720px) {
    .grid { grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); }
  }
  .tile { margin: 0; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; }
  .stage { aspect-ratio: 4/3; display: flex; align-items: center; justify-content: center; background: var(--stage); overflow: hidden; }
  .stage img { max-width: 100%; max-height: 100%; object-fit: contain; }
  figcaption { padding: 10px; display: flex; flex-direction: column; gap: 3px; font-size: 12px; }
  figcaption strong { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  figcaption span { color: var(--muted); font-size: 11px; }
</style>
</head>
<body>
<h1>${escapeHtml(safeDomainLabel)} — MediaMan Visual Image Board</h1>
<p>${sourceLine}</p>
<div class="grid">
${cardsHtml}
</div>
</body>
</html>`;

  return { html, count: safeItems.length };
}
