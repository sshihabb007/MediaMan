/**
 * VSC Image Downloader & Studio — Dual-Mode Controller (Side Panel + Non-Side-Panel Popup + Full Tab)
 * Clean-room, zero-innerHTML, Incognito-isolated image discovery, compact dropdown filtering,
 * lossless Original & magic-byte verified PNG/JPG/WebP conversion, ZIP archiving,
 * Deep Scan, Region Capture, Preferences modal, and Image Studio with Color Palette extraction.
 */

import {
  createZipBuilder,
  sanitizeFileName,
  deduplicateEntryName,
} from '../../images/zip-builder.js';
import {
  isSafeHttpUrl,
  isDisallowedPrivateOrLocalUrl,
  hasValidImageMagicBytes,
  detectFormatFromBytes,
  parseImageHeaderDimensions,
  computeDataUrlByteSize,
  parseRelativeDownloadPath,
} from '../../images/url-safety.js';
import {
  FORMAT_LIST,
  formatBytes,
  detectImageFormat,
  formatToExtension,
  formatToMime,
  extractStemFromUrl,
  computeOrientation,
  computeSmartAllowedSet,
  matchesResolutionPreset,
  buildSearchMatcher,
  itemMatchesFilters,
  sortImages,
} from '../../images/image-filters.js';
import {
  sanitizeSvgText,
  sanitizeSvgDataUrl,
} from '../../images/svg-sanitizer.js';
import {
  PREFS_STORAGE_KEY,
  FILENAME_MODES,
  DEFAULT_ONPAGE_EXCLUDED_SITES,
  MAX_EXCLUDED_SITES,
  normalizeExcludedSitePattern,
  normalizeExcludedSitesList,
  isUrlExcludedForOnPageDownload,
  resolveEffectiveDownloadConfig,
  computeRegionCropBox,
  buildOutputFilename,
  buildSubfolderPrefix,
  escapeHtml,
  buildOfflineHtmlBoard,
} from '../../images/image-pipeline.js';
import {
  MAX_CANVAS_EDGE,
  base64ToUint8Array,
  decodeDataUrl,
  loadImageWithTimeout,
  prepareSvgForRasterization,
  canvasToUint8Array,
  convertImageBytes,
} from '../../images/image-converter.js';
import { createVscControlsController } from './vsc-controls.js';
import { normalizeGridPrefs, computeFloatingMenuPlacement } from './grid-layout.js';
import { parseReleaseTagFromUrl } from '../../utils/update-checker.js';

const PENDING_ACTION_KEY = 'vscImagePendingActionV1';
const TRANSFER_CACHE_NAME = 'mediaman-xfer-v1';
const MAX_PREVIEW_BLOBS = 60;
const MAX_PREVIEW_BYTES = 32 * 1024 * 1024;
const MAX_CONCURRENT_PREVIEW_FETCHES = 4;
const MAX_ZIP_BYTES = 250 * 1024 * 1024;
const MANY_FILES_THRESHOLD = 3; // Warn when downloading > 2 individual files unless suppressed
const SPECULATIVE_SOURCES = new Set(['network', 'html', 'meta', 'link', 'img+orig', 'deep-page+orig']);
const LENS_FORMATS = new Set(['JPG', 'PNG', 'WEBP', 'ICO', 'GIF', 'BMP']);
const SENSITIVE_QUERY_PARAM_RE = /^(?:access_?token|id_?token|auth(?:_?token)?|token|api_?key|secret|password|passwd|session(?:_?id)?|jwt|x-amz-security-token|x-amz-signature|x-amz-credential|x-goog-signature|sig|signature|policy|hdnts|hm|oh)$/i;

const DEFAULT_PREFS = {
  displayInSidePanel: true,
  biggerLayout: false,
  twoCols: true,
  denseGrid: false,
  saveSize: true,
  search: '',
  resPreset: 'large',
  smartFilter: false,
  minWidth: 0,
  maxWidth: 0,
  minHeight: 0,
  maxHeight: 0,
  orientation: 'any',
  sort: 'pixels_desc',
  formats: [],
  includeUnknown: true,
  allFrames: false,
  includeHighResUpgrades: true,
  highlightSelectedOnPage: true,
  specifyDownloadOptions: true,
  subfolder: '',
  fileNameMode: FILENAME_MODES.CUSTOM_NAME,
  customName: 'MHS',
  convertSource: 'ALL', // NONE | ALL | WEBP | AVIF | SVG | PNG | JPG | GIF | BMP | ICO | TIFF
  convertTarget: 'png', // png | jpg | webp
  downloadAsZip: false,
  quality: 92,
  svgScale: 2,
  maxEdge: 0,
  preferNonWebp: false,
  skipManyWarn: false,
  showOnPageDownloadButton: true,
  onPageDownloadExcludedSites: [...DEFAULT_ONPAGE_EXCLUDED_SITES],
  checkForUpdates: true,
  dismissedUpdateVersion: '',
};

const PRESET_KEYS = ['any', 'small', 'medium', 'large', 'hd', 'fhd', 'uhd'];
const PRESET_LABELS = {
  any: 'Size',
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
  hd: 'HD 720p+',
  fhd: 'FHD 1080p+',
  uhd: '2K / 4K',
};
const LAYOUT_KEYS = ['any', 'square', 'wide', 'tall'];
const LAYOUT_LABELS = { any: 'Layout', square: 'Square', wide: 'Wide', tall: 'Tall' };

const state = {
  viewMode: 'tab', // 'sidePanel' | 'popup' | 'window' | 'tab'
  sidePanelSupported: false,
  targetTabId: -1,
  targetWindowId: -1,
  selfWindowId: -1,
  focusSrc: '',
  quickPng: '',
  pageUrl: '',
  pageTitle: '',
  pageOrigin: '',
  pageDomain: 'page',
  sourceIncognito: false,
  prefs: {
    ...DEFAULT_PREFS,
    formats: [],
    onPageDownloadExcludedSites: [...DEFAULT_ONPAGE_EXCLUDED_SITES],
  },
  prefsDraftExcludedSites: [...DEFAULT_ONPAGE_EXCLUDED_SITES],
  prefsExcludedDirty: false,
  prefsOnPageToggleDirty: false,
  allItems: [],
  filteredItems: [],
  selectedSrcs: new Set(),
  smartSet: new Set(),
  smartSetDirty: true,
  countsDirty: true,
  scanRunId: 0,
  paletteRunId: 0,
  tabSyncSeq: 0,
  scanning: false,
  deepScanning: false,
  regionCapturing: false,
  downloading: false,
  downloadCancelRequested: false,
  openMenuId: null,
  openMenuTriggerId: null,
  prefsOpen: false,
  prefsActiveTab: 'images',
  studioOpen: false,
  studioIndex: 0,
  studioPalette: [],
  cleanupPort: null,
  lastFocusedEl: null,
  prefsInitialBigger: false,
  availableUpdate: null,
};

const previewBlobUrls = new Map(); // LRU Map<src, blobUrl> capped at MAX_PREVIEW_BLOBS & MAX_PREVIEW_BYTES
const previewBlobBytes = new Map(); // Map<src, number>
let previewBlobTotalBytes = 0;
const pendingPreviewFetches = new Map();
let activePreviewWorkers = 0;
const previewFetchQueue = [];
const activeDownloadBlobs = new Map();
const pendingAnchorBlobsByUrl = new Map();
const completedDownloadIds = new Set();
let downloadOnCreatedListenerActive = false;
const cardCache = new Map(); // Map<src, cardRefs> reused across renders within a scanRunId
const itemBySrc = new Map();
const itemById = new Map();
let nextItemId = 1;
let openCardDlWrap = null;
let cardHoverOpenTimer = null;
let cardHoverCloseTimer = null;
let lastHighlightedKey = '';
let paletteDebounceTimer = null;
let cleanupPortReconnectTimer = null;
let cleanupPortHealthyTimer = null;
let cleanupPortReconnectAttempt = 0;
let cleanupPortBoundTabId = -1;
let viewportObserver = null;
let probeQueue = [];
let probeQueuedSet = new Set();
let activeProbeRunId = 0;
let probeNeedsPrune = false;
let probeNeedsResort = false;
let probeFlushTimer = null;
let toastTimer = null;
let renderTimer = null;
let highlightTimer = null;
let tabSyncTimer = null;
let excludedHighlightTimer = null;
let vscControls = null;
let updateCheckSeq = 0;

// --- DOM refs ---
const el = {};

function cacheDom() {
  const ids = [
    'app-shell', 'open-vsc-btn', 'vsc-modal', 'status-slot', 'rescan-btn', 'found-text',
    'incog-pill', 'deep-pill', 'stop-scan-btn',
    'download-split', 'download-btn', 'download-btn-label', 'dl-options-toggle',
    'select-all-btn', 'capture-area-btn', 'cols-toggle-btn', 'open-prefs-btn',
    'tab-size', 'tab-size-label', 'menu-size',
    'min-width-input', 'min-height-input', 'max-width-input', 'max-height-input',
    'toggle-save-size', 'toggle-include-unknown',
    'tab-type', 'tab-type-label', 'menu-type',
    'tab-layout', 'tab-layout-label', 'menu-layout',
    'toggle-smart-filter', 'toggle-hires', 'toggle-highlight',
    'tab-url', 'tab-url-label', 'menu-url', 'search-input',
    'deep-scan-btn', 'open-studio-btn', 'export-board-btn', 'popout-tab-btn',
    'clear-filters-btn', 'tab-sort', 'menu-sort',
    'dl-options-backdrop', 'dl-options-popover', 'dlpop-subfolder',
    'dlpop-filename-mode', 'dlpop-custom-row', 'dlpop-custom-name', 'dlpop-sys-hint',
    'dlpop-convert-src', 'dlpop-to-lbl', 'dlpop-convert-dst', 'dlpop-zip', 'dlpop-save-btn',
    'update-banner', 'update-banner-text', 'update-banner-open', 'update-banner-dismiss',
    'status-banner', 'gallery-scroll', 'gallery-live-status', 'gallery-grid',
    'empty-state', 'empty-title', 'empty-subtitle',
    'prefs-modal', 'prefs-tab-images', 'prefs-tab-vsc', 'prefs-panel-images', 'prefs-panel-vsc',
    'pref-sidepanel-card', 'pref-sidepanel', 'pref-bigger-card', 'pref-bigger',
    'pref-specify-dl', 'pref-dl-fields', 'pref-subfolder', 'pref-filename-mode',
    'pref-custom-name-row', 'pref-custom-name', 'pref-convert-src', 'pref-to-lbl', 'pref-convert-dst',
    'open-dl-settings-btn', 'pref-quality', 'pref-quality-val', 'pref-svg-scale',
    'pref-max-edge', 'pref-prefer-non-webp', 'pref-onpage-dl-btn',
    'pref-excluded-sites-wrap', 'pref-excluded-count', 'pref-exclude-current-btn',
    'pref-excluded-reset-btn', 'pref-excluded-input', 'pref-excluded-add-btn',
    'pref-excluded-error', 'pref-excluded-list', 'pref-excluded-empty',
    'pref-skip-many-warn', 'pref-all-frames',
    'pref-check-updates', 'pref-update-status', 'pref-open-update', 'pref-check-updates-now',
    'pref-hotkey-btn', 'prefs-cancel-btn', 'prefs-save-btn',
    'studio-modal', 'studio-title', 'studio-counter', 'studio-dims-pill', 'studio-fmt-pill',
    'studio-select-btn', 'studio-prev-btn', 'studio-next-btn', 'studio-close-btn',
    'studio-preview-img', 'studio-filmstrip',
    'studio-dl-orig', 'studio-dl-png', 'studio-dl-jpg', 'studio-dl-webp',
    'studio-copy-png', 'studio-open-tab', 'studio-copy-palette', 'studio-palette',
    'studio-meta-list', 'studio-copy-url', 'studio-copy-html', 'studio-copy-md', 'studio-copy-css',
    'dl-modal', 'dl-modal-title', 'dl-modal-desc', 'dl-many-extra',
    'dl-modal-settings-btn', 'dl-modal-skip-check',
    'dl-progress-wrap', 'dl-progress-fill', 'dl-progress-text', 'dl-modal-actions', 'toast',
  ];
  for (const id of ids) {
    el[id] = document.getElementById(id);
  }
}

function sendBg(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message || 'Extension message failed' });
          return;
        }
        resolve(res || { ok: false });
      });
    } catch (err) {
      resolve({ ok: false, error: err?.message || 'Extension message failed' });
    }
  });
}

function showToast(message) {
  if (!el['toast']) return;
  el['toast'].textContent = String(message || '');
  el['toast'].classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el['toast']?.classList.remove('show');
  }, 2400);
}

function setBanner(message, tone = 'info') {
  const banner = el['status-banner'];
  if (!banner) return;
  if (!message) {
    banner.hidden = true;
    banner.textContent = '';
    banner.className = 'status-banner';
    return;
  }
  banner.hidden = false;
  banner.textContent = message;
  banner.className = `status-banner${tone === 'warn' ? ' is-warn' : tone === 'error' ? ' is-error' : ''}`;
}

function getExtensionVersion() {
  try {
    return String(chrome.runtime?.getManifest?.()?.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

async function openUpdateReleasePage(rawUrl) {
  if (chrome.extension?.inIncognitoContext || state.sourceIncognito) {
    showToast('Updates are disabled in Incognito');
    return;
  }
  const parsed = parseReleaseTagFromUrl(rawUrl);
  if (!parsed) {
    showToast('Invalid GitHub release link');
    return;
  }
  try {
    if (state.targetWindowId >= 0) {
      await chrome.tabs.create({ url: parsed.releaseUrl, active: true, windowId: state.targetWindowId });
    } else {
      await chrome.tabs.create({ url: parsed.releaseUrl, active: true });
    }
  } catch {
    try {
      await chrome.tabs.create({ url: parsed.releaseUrl, active: true });
    } catch {
      showToast('Could not open GitHub Release page');
    }
  }
}

function renderUpdateBanner() {
  const banner = el['update-banner'];
  const upd = state.availableUpdate;
  const hasValidUpdate = Boolean(upd && upd.updateAvailable && parseReleaseTagFromUrl(upd.releaseUrl));

  if (el['pref-open-update']) {
    el['pref-open-update'].hidden = !hasValidUpdate;
    if (hasValidUpdate) {
      el['pref-open-update'].setAttribute('aria-label', `Open MediaMan v${upd.latestVersion} release on GitHub in new tab`);
    }
  }

  if (!banner) return;
  const allowBanner = state.prefs.checkForUpdates !== false || Boolean(upd?.manual);
  if (
    !hasValidUpdate ||
    !allowBanner ||
    state.prefs.dismissedUpdateVersion === upd.latestVersion
  ) {
    banner.hidden = true;
    return;
  }
  const wasHidden = banner.hidden;
  if (el['update-banner-text']) {
    el['update-banner-text'].textContent = `MediaMan v${upd.latestVersion} is available`;
  }
  if (el['update-banner-open']) {
    el['update-banner-open'].setAttribute('aria-label', `Open MediaMan v${upd.latestVersion} release on GitHub in new tab`);
  }
  banner.hidden = false;
  if (wasHidden && el['gallery-live-status']) {
    el['gallery-live-status'].textContent = `MediaMan v${upd.latestVersion} is available on GitHub.`;
  }
}

function updatePrefsUpdateStatusText(text) {
  if (el['pref-update-status']) {
    el['pref-update-status'].textContent = text;
  }
}

async function runExtensionUpdateCheck({ force = false } = {}) {
  const seq = ++updateCheckSeq;
  const currentVersion = getExtensionVersion();
  const isIncognito = Boolean(state.sourceIncognito || chrome.extension?.inIncognitoContext);
  if (isIncognito) {
    if (force) updatePrefsUpdateStatusText(`v${currentVersion} · Disabled in Incognito`);
    return;
  }
  if (!force && state.prefs.checkForUpdates === false) {
    renderUpdateBanner();
    return;
  }
  if (force) {
    if (el['pref-check-updates-now']) el['pref-check-updates-now'].disabled = true;
    updatePrefsUpdateStatusText(`v${currentVersion} · Checking…`);
  }
  try {
    const res = await sendBg({
      type: 'VSC_CHECK_FOR_UPDATE',
      enabled: state.prefs.checkForUpdates !== false,
      force,
      isIncognito,
      tabId: state.targetTabId,
    });
    if (seq !== updateCheckSeq) return;
    if (res?.ok && !res.skipped) {
      state.availableUpdate = { ...res, manual: force || Boolean(state.availableUpdate?.manual) };
      if (force && res.updateAvailable && state.prefs.dismissedUpdateVersion === res.latestVersion) {
        state.prefs.dismissedUpdateVersion = '';
        savePrefs();
      }
      renderUpdateBanner();
      if (res.updateAvailable) {
        updatePrefsUpdateStatusText(`v${currentVersion} → v${res.latestVersion} available`);
        if (force) showToast(`MediaMan v${res.latestVersion} is available`);
      } else {
        updatePrefsUpdateStatusText(`v${currentVersion} · Up to date`);
        if (force) showToast(`MediaMan v${currentVersion} is up to date`);
      }
    } else if (force) {
      const msg =
        res?.reason === 'incognito'
          ? 'Disabled in Incognito'
          : typeof res?.error === 'string' && res.error
            ? res.error
            : 'Unable to reach GitHub Releases';
      updatePrefsUpdateStatusText(`v${currentVersion} · ${msg}`);
      showToast(msg);
    }
  } finally {
    if (force && seq === updateCheckSeq && el['pref-check-updates-now']) {
      el['pref-check-updates-now'].disabled = false;
    }
  }
}

function setPreviewBlobLru(src, blobUrl, byteSize = 0) {
  if (previewBlobUrls.has(src)) {
    const old = previewBlobUrls.get(src);
    if (old && old !== blobUrl) {
      try { URL.revokeObjectURL(old); } catch { /* ignore */ }
    }
    previewBlobTotalBytes = Math.max(0, previewBlobTotalBytes - (previewBlobBytes.get(src) || 0));
    previewBlobBytes.delete(src);
    previewBlobUrls.delete(src);
  }
  const safeBytes = Math.max(0, Number(byteSize) || 0);
  previewBlobUrls.set(src, blobUrl);
  previewBlobBytes.set(src, safeBytes);
  previewBlobTotalBytes += safeBytes;

  const activeStudioSrc = state.studioOpen ? getStudioCurrentItem()?.src || '' : '';
  let evictGuard = previewBlobUrls.size;
  while ((previewBlobUrls.size > MAX_PREVIEW_BLOBS || previewBlobTotalBytes > MAX_PREVIEW_BYTES) && evictGuard-- > 0) {
    let victimKey = null;
    for (const k of previewBlobUrls.keys()) {
      if (k !== src && k !== activeStudioSrc) {
        victimKey = k;
        break;
      }
    }
    if (!victimKey) break;
    const oldestUrl = previewBlobUrls.get(victimKey);
    previewBlobUrls.delete(victimKey);
    previewBlobTotalBytes = Math.max(0, previewBlobTotalBytes - (previewBlobBytes.get(victimKey) || 0));
    previewBlobBytes.delete(victimKey);
    const refs = cardCache.get(victimKey);
    if (refs && refs.img.src === oldestUrl) {
      refs.img.removeAttribute('src');
    }
    try { URL.revokeObjectURL(oldestUrl); } catch { /* ignore */ }
  }
}

function touchPreviewBlobLru(src) {
  if (!previewBlobUrls.has(src)) return '';
  const url = previewBlobUrls.get(src);
  previewBlobUrls.delete(src);
  previewBlobUrls.set(src, url);
  return url;
}

function revokeAllPreviewBlobs() {
  pendingPreviewFetches.clear();
  const queued = previewFetchQueue.splice(0, previewFetchQueue.length);
  for (const entry of queued) {
    try { entry.cancel(); } catch { /* ignore */ }
  }
  for (const blobUrl of previewBlobUrls.values()) {
    try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
  }
  previewBlobUrls.clear();
  previewBlobBytes.clear();
  previewBlobTotalBytes = 0;
}

function resetProbeState() {
  probeQueue = [];
  probeQueuedSet = new Set();
  probeNeedsPrune = false;
  probeNeedsResort = false;
  if (probeFlushTimer) {
    clearTimeout(probeFlushTimer);
    probeFlushTimer = null;
  }
}

function registerDownloadBlob(downloadId, blobUrl) {
  if (!blobUrl) return;
  if (typeof downloadId !== 'number') {
    const timer = setTimeout(() => {
      try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
    }, 15000);
    if (typeof timer?.unref === 'function') timer.unref();
    return;
  }
  if (completedDownloadIds.delete(downloadId)) {
    try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
    return;
  }
  const existing = activeDownloadBlobs.get(downloadId);
  if (existing) {
    clearTimeout(existing.fallbackTimer);
    if (existing.blobUrl && existing.blobUrl !== blobUrl) {
      try { URL.revokeObjectURL(existing.blobUrl); } catch { /* ignore */ }
    }
    activeDownloadBlobs.delete(downloadId);
  }
  const fallbackTimer = setTimeout(() => {
    const entry = activeDownloadBlobs.get(downloadId);
    if (entry) {
      try { URL.revokeObjectURL(entry.blobUrl); } catch { /* ignore */ }
      activeDownloadBlobs.delete(downloadId);
    }
  }, 120000);
  activeDownloadBlobs.set(downloadId, { blobUrl, fallbackTimer });
}

function registerPendingAnchorBlob(blobUrl) {
  if (!blobUrl) return null;
  const existing = pendingAnchorBlobsByUrl.get(blobUrl);
  if (existing) {
    clearTimeout(existing.fallbackTimer);
    pendingAnchorBlobsByUrl.delete(blobUrl);
  }
  while (pendingAnchorBlobsByUrl.size >= 256) {
    const oldestKey = pendingAnchorBlobsByUrl.keys().next().value;
    const oldest = pendingAnchorBlobsByUrl.get(oldestKey);
    if (oldest) {
      clearTimeout(oldest.fallbackTimer);
      try { URL.revokeObjectURL(oldest.blobUrl); } catch { /* ignore */ }
    }
    pendingAnchorBlobsByUrl.delete(oldestKey);
  }
  let resolveCreated;
  const createdPromise = new Promise((resolve) => {
    resolveCreated = resolve;
  });
  const fallbackTimer = setTimeout(() => {
    const entry = pendingAnchorBlobsByUrl.get(blobUrl);
    if (entry) {
      pendingAnchorBlobsByUrl.delete(blobUrl);
      entry.resolveCreated({ ok: true, timedOut: true });
      try { URL.revokeObjectURL(entry.blobUrl); } catch { /* ignore */ }
    }
  }, 120000);
  const entry = { blobUrl, fallbackTimer, createdPromise, resolveCreated };
  pendingAnchorBlobsByUrl.set(blobUrl, entry);
  return entry;
}

function cancelPendingAnchorBlob(blobUrl, { revoke = true } = {}) {
  const entry = pendingAnchorBlobsByUrl.get(blobUrl);
  if (entry) {
    clearTimeout(entry.fallbackTimer);
    pendingAnchorBlobsByUrl.delete(blobUrl);
    entry.resolveCreated({ ok: false, canceled: true });
  }
  if (revoke) {
    try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
  }
}

function clearDownloadBlobTimersOnUnload() {
  // Do NOT eagerly revoke in-flight download blobs on beforeunload (e.g. Popup focus loss or
  // Save-As dialog opening): let Chromium release them on actual document teardown once claimed.
  for (const entry of pendingAnchorBlobsByUrl.values()) {
    clearTimeout(entry.fallbackTimer);
  }
  pendingAnchorBlobsByUrl.clear();
  for (const entry of activeDownloadBlobs.values()) {
    clearTimeout(entry.fallbackTimer);
  }
  activeDownloadBlobs.clear();
  completedDownloadIds.clear();
}

function initDownloadLifecycleListener() {
  try {
    if (typeof chrome.downloads?.onCreated?.addListener === 'function') {
      chrome.downloads.onCreated.addListener((item) => {
        if (!item || typeof item.id !== 'number') return;
        const matchedUrl =
          typeof item.url === 'string' && pendingAnchorBlobsByUrl.has(item.url)
            ? item.url
            : typeof item.finalUrl === 'string' && pendingAnchorBlobsByUrl.has(item.finalUrl)
              ? item.finalUrl
              : '';
        if (!matchedUrl) return;
        const pending = pendingAnchorBlobsByUrl.get(matchedUrl);
        if (!pending) return;
        clearTimeout(pending.fallbackTimer);
        pendingAnchorBlobsByUrl.delete(matchedUrl);
        if (item.state === 'complete' || item.state === 'interrupted') {
          completedDownloadIds.delete(item.id);
          try { URL.revokeObjectURL(pending.blobUrl); } catch { /* ignore */ }
          pending.resolveCreated({
            ok: item.state === 'complete',
            id: item.id,
            error: item.state === 'interrupted' ? item.error || 'Download interrupted' : '',
          });
        } else {
          registerDownloadBlob(item.id, pending.blobUrl);
          pending.resolveCreated({ ok: true, id: item.id });
        }
      });
      downloadOnCreatedListenerActive = true;
    }
  } catch (err) {
    console.warn('[MediaMan] Failed to register downloads.onCreated listener:', err);
  }

  try {
    chrome.downloads?.onChanged?.addListener((delta) => {
      if (!delta || typeof delta.id !== 'number') return;
      const st = delta.state?.current;
      if (st === 'complete' || st === 'interrupted') {
        const entry = activeDownloadBlobs.get(delta.id);
        if (entry) {
          clearTimeout(entry.fallbackTimer);
          try { URL.revokeObjectURL(entry.blobUrl); } catch { /* ignore */ }
          activeDownloadBlobs.delete(delta.id);
        } else if (pendingAnchorBlobsByUrl.size > 0 || activeDownloadBlobs.size > 0 || state.downloading) {
          completedDownloadIds.add(delta.id);
          if (completedDownloadIds.size > 256) {
            const oldest = completedDownloadIds.values().next().value;
            completedDownloadIds.delete(oldest);
          }
        }
      }
    });
  } catch (err) {
    console.warn('[MediaMan] Failed to register downloads.onChanged listener:', err);
  }
}

// --- View Mode & Preferences Persistence ---
function applyViewModeClasses() {
  document.body.classList.remove('mode-sidepanel', 'mode-popup', 'mode-window', 'mode-tab', 'bigger-layout');
  if (state.viewMode === 'sidePanel') {
    document.body.classList.add('mode-sidepanel');
  } else if (state.viewMode === 'popup') {
    document.body.classList.add('mode-popup');
    if (state.prefs.biggerLayout) {
      document.body.classList.add('bigger-layout');
    }
  } else if (state.viewMode === 'window') {
    document.body.classList.add('mode-window');
    if (state.prefs.biggerLayout) {
      document.body.classList.add('bigger-layout');
    }
  } else {
    document.body.classList.add('mode-tab');
  }
  const dense = Boolean(state.prefs.denseGrid);
  el['app-shell'].classList.add('twocols');
  el['app-shell'].classList.toggle('dense-grid', dense);
  el['cols-toggle-btn'].setAttribute('aria-pressed', dense ? 'true' : 'false');
  el['cols-toggle-btn'].title = dense
    ? 'Switch to standard multi-column grid'
    : 'Switch to compact multi-column grid (more columns)';
  el['popout-tab-btn'].hidden = state.viewMode === 'tab';
}

function resizeDetachedPopupWindow(bigger) {
  if (state.viewMode !== 'window' || !chrome.windows?.update) return;
  const apply = (winId) => {
    if (typeof winId === 'number' && winId >= 0) {
      chrome.windows.update(winId, { width: bigger ? 816 : 516, height: 638 }).catch(() => {});
    }
  };
  if (state.selfWindowId >= 0) {
    apply(state.selfWindowId);
  } else {
    chrome.windows.getCurrent?.((w) => {
      if (w && typeof w.id === 'number') {
        state.selfWindowId = w.id;
        apply(w.id);
      }
    });
  }
}

async function loadPrefs() {
  try {
    const stored = await chrome.storage.local.get(PREFS_STORAGE_KEY);
    const saved = stored?.[PREFS_STORAGE_KEY];
    if (saved && typeof saved === 'object') {
      const merged = {
        ...DEFAULT_PREFS,
        ...saved,
        ...normalizeGridPrefs(saved),
        formats: Array.isArray(saved.formats) ? saved.formats.filter((f) => FORMAT_LIST.includes(f)) : [],
        onPageDownloadExcludedSites: Array.isArray(saved.onPageDownloadExcludedSites)
          ? normalizeExcludedSitesList(saved.onPageDownloadExcludedSites)
          : [...DEFAULT_ONPAGE_EXCLUDED_SITES],
      };
      if (!merged.saveSize) {
        merged.resPreset = 'any';
        merged.minWidth = 0;
        merged.maxWidth = 0;
        merged.minHeight = 0;
        merged.maxHeight = 0;
      }
      state.prefs = merged;
    }
  } catch { /* defaults */ }
}

function savePrefs() {
  try {
    const p = state.prefs;
    const toStore = {
      ...p,
      search: '',
      formats: [],
      orientation: 'any',
      smartFilter: false,
      resPreset: p.saveSize ? p.resPreset : 'any',
      minWidth: p.saveSize ? p.minWidth : 0,
      maxWidth: p.saveSize ? p.maxWidth : 0,
      minHeight: p.saveSize ? p.minHeight : 0,
      maxHeight: p.saveSize ? p.maxHeight : 0,
      onPageDownloadExcludedSites: Array.isArray(p.onPageDownloadExcludedSites)
        ? normalizeExcludedSitesList(p.onPageDownloadExcludedSites)
        : [...DEFAULT_ONPAGE_EXCLUDED_SITES],
    };
    return chrome.storage.local.set({ [PREFS_STORAGE_KEY]: toStore }).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

function getEffectiveDownloadConfig() {
  return resolveEffectiveDownloadConfig(state.prefs);
}

function syncFilterControlsFromPrefs() {
  const p = state.prefs;

  // Size menu
  el['min-width-input'].value = String(p.minWidth || 0);
  el['min-height-input'].value = String(p.minHeight || 0);
  el['max-width-input'].value = p.maxWidth > 0 ? String(p.maxWidth) : '';
  el['max-height-input'].value = p.maxHeight > 0 ? String(p.maxHeight) : '';
  const hasCustomBounds = p.minWidth > 0 || p.minHeight > 0 || p.maxWidth > 0 || p.maxHeight > 0;
  for (const btn of el['menu-size'].querySelectorAll('[data-preset]')) {
    const active = !hasCustomBounds && btn.dataset.preset === p.resPreset;
    btn.classList.toggle('is-checked', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  }
  el['toggle-save-size'].classList.toggle('is-checked', Boolean(p.saveSize));
  el['toggle-save-size'].setAttribute('aria-checked', p.saveSize ? 'true' : 'false');
  el['toggle-include-unknown'].classList.toggle('is-checked', p.includeUnknown !== false);
  el['toggle-include-unknown'].setAttribute('aria-checked', p.includeUnknown !== false ? 'true' : 'false');

  // Size tab label & active accent
  let sizeLabel = PRESET_LABELS[p.resPreset] || 'Size';
  if (hasCustomBounds) {
    if (p.minWidth > 0 || p.minHeight > 0) sizeLabel = `≥${p.minWidth || 0}×${p.minHeight || 0}`;
    else sizeLabel = `≤${p.maxWidth || '∞'}×${p.maxHeight || '∞'}`;
  }
  el['tab-size-label'].textContent = sizeLabel;
  el['tab-size'].classList.toggle('is-active', p.resPreset !== 'any' || hasCustomBounds);

  // Type tab label
  const fmtActive = p.formats.length > 0;
  el['tab-type-label'].textContent = !fmtActive
    ? 'Type'
    : p.formats.length === 1
      ? p.formats[0]
      : `${p.formats[0]}+${p.formats.length - 1}`;
  el['tab-type'].classList.toggle('is-active', fmtActive);

  // Layout menu & tab label
  for (const btn of el['menu-layout'].querySelectorAll('[data-layout]')) {
    const active = btn.dataset.layout === p.orientation;
    btn.classList.toggle('is-checked', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  }
  el['toggle-smart-filter'].classList.toggle('is-checked', Boolean(p.smartFilter));
  el['toggle-smart-filter'].setAttribute('aria-checked', p.smartFilter ? 'true' : 'false');
  el['toggle-hires'].classList.toggle('is-checked', p.includeHighResUpgrades !== false);
  el['toggle-hires'].setAttribute('aria-checked', p.includeHighResUpgrades !== false ? 'true' : 'false');
  el['toggle-highlight'].classList.toggle('is-checked', p.highlightSelectedOnPage !== false);
  el['toggle-highlight'].setAttribute('aria-checked', p.highlightSelectedOnPage !== false ? 'true' : 'false');

  const layoutLabel = p.smartFilter
    ? (p.orientation !== 'any' ? `✦ ${LAYOUT_LABELS[p.orientation]}` : '✦ Smart')
    : (LAYOUT_LABELS[p.orientation] || 'Layout');
  el['tab-layout-label'].textContent = layoutLabel;
  el['tab-layout'].classList.toggle('is-active', p.orientation !== 'any' || Boolean(p.smartFilter));

  // URL search tab
  el['search-input'].value = p.search || '';
  const hasSearch = Boolean((p.search || '').trim());
  el['tab-url-label'].textContent = hasSearch ? p.search.trim().slice(0, 12) : 'URL';
  el['tab-url'].classList.toggle('is-active', hasSearch);

  // Sort menu
  for (const btn of el['menu-sort'].querySelectorAll('[data-sort]')) {
    const active = btn.dataset.sort === p.sort;
    btn.classList.toggle('is-checked', active);
    btn.setAttribute('aria-checked', active ? 'true' : 'false');
  }

  // Clear button visibility
  const anyFilterActive =
    p.resPreset !== 'any' ||
    hasCustomBounds ||
    fmtActive ||
    p.orientation !== 'any' ||
    Boolean(p.smartFilter) ||
    hasSearch;
  el['clear-filters-btn'].hidden = !anyFilterActive;
}

function resetFiltersState() {
  state.prefs = {
    ...state.prefs,
    search: '',
    resPreset: 'any',
    smartFilter: false,
    minWidth: 0,
    maxWidth: 0,
    minHeight: 0,
    maxHeight: 0,
    orientation: 'any',
    formats: [],
    includeUnknown: true,
  };
  syncFilterControlsFromPrefs();
}

// --- Popover & Card Submenu Management (Lazy DOM + Single Module Hover Timers) ---
function clearCardHoverTimers() {
  if (cardHoverOpenTimer) {
    clearTimeout(cardHoverOpenTimer);
    cardHoverOpenTimer = null;
  }
  if (cardHoverCloseTimer) {
    clearTimeout(cardHoverCloseTimer);
    cardHoverCloseTimer = null;
  }
}

function buildLazyCardDlMenu(item) {
  const menu = document.createElement('div');
  menu.id = `card-dl-menu-${item.id}`;
  menu.className = 'card-dl-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', `Download ${item.fileNameStem} as format`);

  const dlHead = document.createElement('div');
  dlHead.className = 'card-dl-head';
  dlHead.setAttribute('aria-hidden', 'true');
  dlHead.textContent = 'Download as:';
  menu.appendChild(dlHead);

  for (const [fmtVal, label] of [
    ['original', item.format ? `Original (${item.format})` : 'Original'],
    ['png', 'PNG'],
    ['jpg', 'JPEG'],
    ['webp', 'WEBP'],
  ]) {
    const optBtn = document.createElement('button');
    optBtn.type = 'button';
    optBtn.className = 'card-dl-opt';
    optBtn.dataset.fmt = fmtVal;
    optBtn.setAttribute('role', 'menuitem');
    optBtn.tabIndex = -1;
    optBtn.textContent = label;
    menu.appendChild(optBtn);
  }
  return menu;
}

function closeAllCardDlMenus({ restoreFocus = false } = {}) {
  clearCardHoverTimers();
  if (openCardDlWrap) {
    const wrap = openCardDlWrap;
    // Clear state BEFORE DOM mutation so synchronous focusout/blur fired by menu.remove() cannot re-enter!
    openCardDlWrap = null;
    const card = wrap.closest('.img-card');
    const itemId = Number(card?.dataset?.itemId);
    const item = Number.isInteger(itemId) ? itemById.get(itemId) : null;
    const refs = item ? cardCache.get(item.src) : null;
    if (refs) refs.origMenuOpt = null;
    const trigger = wrap.querySelector('button[aria-haspopup]');
    const menu = wrap.querySelector('.card-dl-menu');
    wrap.classList.remove('is-open');
    card?.classList.remove('has-open-menu');
    trigger?.setAttribute('aria-expanded', 'false');
    trigger?.removeAttribute('aria-controls');
    if (restoreFocus && trigger && trigger.isConnected) {
      try { trigger.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    if (menu && menu.parentNode) menu.remove();
  }
}

function openCardDlMenu(wrap) {
  if (!wrap || !wrap.isConnected) return null;
  if (openCardDlWrap && openCardDlWrap !== wrap) {
    closeAllCardDlMenus();
  }
  const card = wrap.closest('.img-card');
  const itemId = Number(card?.dataset?.itemId);
  const item = Number.isInteger(itemId) ? itemById.get(itemId) : null;
  if (!item) return null;

  const trigger = wrap.querySelector('button[aria-haspopup]');
  let menu = wrap.querySelector('.card-dl-menu');
  if (!menu) {
    menu = buildLazyCardDlMenu(item);
    wrap.appendChild(menu);
  }
  const refs = cardCache.get(item.src);
  if (refs) refs.origMenuOpt = menu.querySelector('.card-dl-opt[data-fmt="original"]');
  // Read already-laid-out ancestor rects before mutating classes to minimize forced layout work
  const anchorRect = wrap.getBoundingClientRect();
  const shellRect = el['app-shell']?.getBoundingClientRect();
  const scrollRect = el['gallery-scroll']?.getBoundingClientRect();

  menu.classList.remove('align-right', 'open-up');
  menu.style.transform = '';
  wrap.classList.add('is-open');
  card?.classList.add('has-open-menu');
  trigger?.setAttribute('aria-expanded', 'true');
  trigger?.setAttribute('aria-controls', menu.id);
  openCardDlWrap = wrap;

  if (shellRect && scrollRect) {
    const placement = computeFloatingMenuPlacement(
      menu.getBoundingClientRect(),
      anchorRect,
      shellRect,
      scrollRect
    );
    menu.classList.toggle('align-right', placement.alignRight);
    menu.classList.toggle('open-up', placement.openUp);
    if (placement.shiftX !== 0) {
      menu.style.transform = `translateX(${placement.shiftX}px)`;
    }
  }
  return menu;
}

function closeAllMenus({ restoreFocus = false } = {}) {
  const triggerToRestore = restoreFocus && state.openMenuTriggerId ? el[state.openMenuTriggerId] : null;
  const menus = [
    ['tab-size', 'menu-size'],
    ['tab-type', 'menu-type'],
    ['tab-layout', 'menu-layout'],
    ['tab-url', 'menu-url'],
    ['tab-sort', 'menu-sort'],
  ];
  for (const [tabId, menuId] of menus) {
    if (el[menuId]) {
      el[menuId].hidden = true;
      el[menuId].style.marginLeft = '';
    }
    el[tabId]?.setAttribute('aria-expanded', 'false');
  }
  state.openMenuId = null;
  state.openMenuTriggerId = null;
  if (triggerToRestore && triggerToRestore.isConnected) {
    try { triggerToRestore.focus(); } catch { /* ignore */ }
  }
}

function togglePopoverMenu(tabId, menuId) {
  const wasOpen = state.openMenuId === menuId;
  closeAllMenus();
  closeDlOptionsPopover();
  closeAllCardDlMenus();
  if (wasOpen) return;

  const menu = el[menuId];
  const tab = el[tabId];
  if (!menu || !tab) return;
  if (state.countsDirty && (menuId === 'menu-size' || menuId === 'menu-type' || menuId === 'menu-layout')) {
    updateFacetedCounts(buildSearchMatcher(state.prefs.search), true);
  }
  menu.hidden = false;
  tab.setAttribute('aria-expanded', 'true');
  state.openMenuId = menuId;
  state.openMenuTriggerId = tabId;

  // Clamp BOTH right and left edges inside #app-shell (safe in 340px Side Panel & 500px Popup)
  const shellRect = el['app-shell'].getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  let shift = 0;
  if (menuRect.right > shellRect.right - 6) {
    shift = -Math.ceil(menuRect.right - (shellRect.right - 6));
  }
  if (menuRect.left + shift < shellRect.left + 6) {
    shift += Math.ceil((shellRect.left + 6) - (menuRect.left + shift));
  }
  if (shift !== 0) {
    menu.style.marginLeft = `${shift}px`;
  }
  if (menuId === 'menu-url') {
    el['search-input']?.focus();
  }
}

function trapModalFocus(modalEl, ev) {
  if (ev.key !== 'Tab' || !modalEl || modalEl.hidden) return;
  const focusables = Array.from(
    modalEl.querySelectorAll(
      'button:not([disabled]):not([hidden]):not([tabindex="-1"]), input:not([disabled]):not([hidden]):not([tabindex="-1"]), select:not([disabled]):not([hidden]):not([tabindex="-1"]), summary:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((node) => node.offsetParent !== null);
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (!modalEl.contains(document.activeElement)) {
    ev.preventDefault();
    (ev.shiftKey ? last : first).focus();
    return;
  }
  if (ev.shiftKey && document.activeElement === first) {
    ev.preventDefault();
    last.focus();
  } else if (!ev.shiftKey && document.activeElement === last) {
    ev.preventDefault();
    first.focus();
  }
}

function isSafePublicLensUrl(rawUrl) {
  if (!isSafeHttpUrl(rawUrl) || isDisallowedPrivateOrLocalUrl(rawUrl)) return false;
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password) return false;
    for (const [key] of u.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// --- Data Normalization & Merging ---
function ensureSmartSetFresh() {
  if (state.prefs.smartFilter && state.smartSetDirty) {
    state.smartSet = computeSmartAllowedSet(state.allItems);
    state.smartSetDirty = false;
  }
}

function buildItem(raw, domIndex) {
  const src = String(raw.src || '');
  const alt = String(raw.alt || '').trim();
  const title = String(raw.title || '').trim();
  const width = Math.max(0, Number(raw.width) || 0);
  const height = Math.max(0, Number(raw.height) || 0);
  const format = raw.format || detectImageFormat(src, raw.mimeHint || raw.contentType || '') || '';
  const sourceType = String(raw.sourceType || raw.source || 'img');
  const stem = extractStemFromUrl(src, alt || title, domIndex);
  let fileSize = Math.max(0, Number(raw.fileSize) || 0);
  const isData = src.startsWith('data:');
  if (isData && fileSize === 0) {
    fileSize = computeDataUrlByteSize(src);
  }
  const haystackSrc = isData ? `data:${format.toLowerCase()}` : src;
  const haystack = `${haystackSrc} ${stem} ${alt} ${title} ${format} ${sourceType}`;
  return {
    id: nextItemId++,
    src,
    originalBlobUrl: String(raw.originalBlobUrl || ''),
    alt,
    title,
    width,
    height,
    dimsExact: Boolean(raw.dimsExact || (isData && width > 0 && height > 0)),
    orientation: computeOrientation(width, height),
    format,
    fileSize,
    sizeExact: Boolean(raw.sizeExact || (isData && fileSize > 0)),
    sourceType,
    upgradedOriginal: Boolean(raw.upgradedOriginal),
    deepScan: Boolean(raw.deepScan),
    areaCapture: Boolean(raw.areaCapture),
    domIndex,
    fileNameStem: stem,
    searchHaystack: haystack,
    searchHaystackLower: haystack.toLowerCase(),
    loadFailed: false,
    ssrfBlocked: false,
    isTinyPixel: false,
    probedHead: false,
    confirmedOk: false,
    needsBlobPreview: false,
  };
}

function rebuildItemIndexes() {
  itemBySrc.clear();
  itemById.clear();
  for (const it of state.allItems) {
    itemBySrc.set(it.src, it);
    itemById.set(it.id, it);
  }
}

function mergeIncomingImages(rawList, { replace = false, prepend = false } = {}) {
  if (replace) {
    cardCache.clear();
    itemBySrc.clear();
    itemById.clear();
    resetProbeState();
  }
  const added = [];
  let nextIdx = replace ? 0 : state.allItems.length;

  for (const raw of rawList || []) {
    if (!raw?.src) continue;
    let safeSrc = String(raw.src);
    if (/^data:image\/svg\+xml/i.test(safeSrc)) {
      safeSrc = sanitizeSvgDataUrl(safeSrc);
      if (!safeSrc) continue;
    }
    const normalizedRaw = safeSrc === raw.src ? raw : { ...raw, src: safeSrc };
    // Always discard 1x1 / 2x2 tracking pixels when dimensions are already known
    if ((normalizedRaw.width > 0 && normalizedRaw.width <= 2) && (normalizedRaw.height > 0 && normalizedRaw.height <= 2)) continue;
    const existing = itemBySrc.get(safeSrc);
    if (existing) {
      if ((normalizedRaw.width || 0) * (normalizedRaw.height || 0) > existing.width * existing.height) {
        existing.width = normalizedRaw.width;
        existing.height = normalizedRaw.height;
        if (normalizedRaw.dimsExact) existing.dimsExact = true;
        existing.orientation = computeOrientation(existing.width, existing.height);
      }
      if ((normalizedRaw.fileSize || 0) > existing.fileSize) {
        existing.fileSize = normalizedRaw.fileSize;
        if (normalizedRaw.sizeExact) existing.sizeExact = true;
      }
      if (!existing.alt && normalizedRaw.alt) existing.alt = normalizedRaw.alt;
      if (!existing.title && normalizedRaw.title) existing.title = normalizedRaw.title;
      if (!existing.format && normalizedRaw.format) existing.format = normalizedRaw.format;
      if (!existing.originalBlobUrl && normalizedRaw.originalBlobUrl) existing.originalBlobUrl = normalizedRaw.originalBlobUrl;
      if (normalizedRaw.deepScan) existing.deepScan = true;
      if (normalizedRaw.areaCapture) existing.areaCapture = true;
    } else {
      const item = buildItem(normalizedRaw, nextIdx++);
      itemBySrc.set(item.src, item);
      itemById.set(item.id, item);
      added.push(item);
    }
  }

  if (replace) {
    state.allItems = added;
  } else if (prepend && added.length > 0) {
    state.allItems = [...added, ...state.allItems];
  } else if (added.length > 0) {
    state.allItems.push(...added);
  }

  state.smartSetDirty = true;
  state.countsDirty = true;
  return added;
}

function isSpeculativeItem(item) {
  return Boolean(item.upgradedOriginal || SPECULATIVE_SOURCES.has(item.sourceType));
}

function activeFiltersOrSortDependOnDims() {
  const p = state.prefs;
  return (
    p.resPreset !== 'any' ||
    p.smartFilter ||
    p.minWidth > 0 ||
    p.maxWidth > 0 ||
    p.minHeight > 0 ||
    p.maxHeight > 0 ||
    p.orientation !== 'any' ||
    !p.includeUnknown ||
    p.sort === 'pixels_desc' ||
    p.sort === 'pixels_asc' ||
    p.sort === 'width_desc' ||
    p.sort === 'height_desc'
  );
}

// --- Faceted Counts & Rendering ---
function renderTypeMenu(countsByFormat, totalAcrossFormats) {
  const menu = el['menu-type'];
  if (!menu) return;
  const activeFormats = state.prefs.formats;
  const frag = document.createDocumentFragment();

  const makeRow = (fmt, label, count, checked) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `menu-item${checked ? ' is-checked' : ''}${count === 0 && !checked ? ' is-zero' : ''}`;
    btn.dataset.format = fmt;
    btn.setAttribute('role', 'menuitemcheckbox');
    btn.setAttribute('aria-checked', checked ? 'true' : 'false');

    const chk = document.createElement('span');
    chk.className = 'menu-check';
    chk.textContent = '✓';
    const lbl = document.createElement('span');
    lbl.className = 'menu-label';
    lbl.textContent = label;
    const cnt = document.createElement('span');
    cnt.className = 'menu-count';
    cnt.textContent = `(${count})`;

    btn.append(chk, lbl, cnt);
    return btn;
  };

  frag.appendChild(makeRow('ALL', 'Any', totalAcrossFormats, activeFormats.length === 0));
  for (const fmt of FORMAT_LIST) {
    const count = countsByFormat[fmt] || 0;
    frag.appendChild(makeRow(fmt, fmt, count, activeFormats.includes(fmt)));
  }
  menu.replaceChildren(frag);
}

function updateFacetedCounts(searchMatcher, force = false) {
  const isFilterMenuOpen =
    state.openMenuId === 'menu-size' ||
    state.openMenuId === 'menu-type' ||
    state.openMenuId === 'menu-layout';
  if (!force && !isFilterMenuOpen) {
    state.countsDirty = true;
    return;
  }
  ensureSmartSetFresh();
  state.countsDirty = false;

  const baseOpts = {
    smartSet: state.smartSet,
    selectedSrcs: state.selectedSrcs,
    searchMatcher,
  };
  const presetOpts = { ...baseOpts, preset: true, bounds: true };
  const formatOpts = { ...baseOpts, format: true };
  const layoutOpts = { ...baseOpts, orientation: true };

  const presetCounts = Object.fromEntries(PRESET_KEYS.map((k) => [k, 0]));
  const formatCounts = {};
  let totalForFormats = 0;
  const layoutCounts = Object.fromEntries(LAYOUT_KEYS.map((k) => [k, 0]));

  // Single pass over allItems for Size, Format, and Layout facets
  for (const item of state.allItems) {
    if (itemMatchesFilters(item, state.prefs, presetOpts)) {
      presetCounts.any++;
      if (item.width > 0 && item.height > 0) {
        for (const key of PRESET_KEYS) {
          if (key !== 'any' && matchesResolutionPreset(item, key)) presetCounts[key]++;
        }
      }
    }
    if (itemMatchesFilters(item, state.prefs, formatOpts)) {
      totalForFormats++;
      const f = item.format || 'OTHER';
      formatCounts[f] = (formatCounts[f] || 0) + 1;
    }
    if (itemMatchesFilters(item, state.prefs, layoutOpts)) {
      layoutCounts.any++;
      if (item.orientation && layoutCounts[item.orientation] !== undefined) {
        layoutCounts[item.orientation]++;
      }
    }
  }

  for (const key of PRESET_KEYS) {
    const span = el['menu-size']?.querySelector(`[data-preset-count="${key}"]`);
    const btn = el['menu-size']?.querySelector(`[data-preset="${key}"]`);
    if (span) span.textContent = `(${presetCounts[key]})`;
    if (btn) btn.classList.toggle('is-zero', presetCounts[key] === 0 && key !== 'any');
  }
  renderTypeMenu(formatCounts, totalForFormats);
  for (const key of LAYOUT_KEYS) {
    const span = el['menu-layout']?.querySelector(`[data-layout-count="${key}"]`);
    const btn = el['menu-layout']?.querySelector(`[data-layout="${key}"]`);
    if (span) span.textContent = `(${layoutCounts[key]})`;
    if (btn) btn.classList.toggle('is-zero', layoutCounts[key] === 0 && key !== 'any');
  }
}

function updateHeaderSelectionState() {
  const visibleCount = state.filteredItems.length;
  const selectedCount = state.selectedSrcs.size;
  const visibleSelected = state.filteredItems.filter((it) => state.selectedSrcs.has(it.src)).length;

  el['found-text'].textContent = state.scanning
    ? 'Searching images…'
    : `Found ${visibleCount} image${visibleCount === 1 ? '' : 's'}`;

  const showSplit = selectedCount > 0 && !state.scanning;
  el['status-slot'].hidden = showSplit;
  el['download-split'].hidden = !showSplit;

  const dlCfg = getEffectiveDownloadConfig();
  el['download-btn'].disabled = selectedCount === 0 || state.downloading;
  el['download-btn-label'].textContent = dlCfg.downloadAsZip
    ? `Download .ZIP (${selectedCount})`
    : `Download ${selectedCount} img`;

  const allVisibleSelected = visibleCount > 0 && visibleSelected === visibleCount;
  el['select-all-btn'].textContent = allVisibleSelected ? 'Deselect all' : 'Select all';
  el['select-all-btn'].disabled = visibleCount === 0;

  if (el['gallery-live-status']) {
    const liveSummary = state.scanning
      ? 'Searching images…'
      : selectedCount > 0
        ? `${visibleCount} image${visibleCount === 1 ? '' : 's'} shown, ${selectedCount} selected`
        : `${visibleCount} image${visibleCount === 1 ? '' : 's'} shown`;
    if (el['gallery-live-status'].textContent !== liveSummary) {
      el['gallery-live-status'].textContent = liveSummary;
    }
  }
}

function getPreviewDisplaySrc(item) {
  if (item.src.startsWith('data:')) return item.src;
  const cachedBlob = touchPreviewBlobLru(item.src);
  if (cachedBlob) return cachedBlob;
  if (state.sourceIncognito) {
    return '';
  }
  return item.src;
}

function formatItemSizeBadge(item) {
  const bytesLabel = formatBytes(item.fileSize);
  if (item.sourceType === 'svg') {
    return bytesLabel ? `Vector · ${bytesLabel}` : 'Vector';
  }
  return bytesLabel || '-';
}

function formatCardAccessibleLabel(item) {
  const parts = [item.fileNameStem || 'Image'];
  if (item.format) parts.push(item.format);
  if (item.width > 0 && item.height > 0) parts.push(`${item.width} by ${item.height}`);
  const sizeLabel = formatItemSizeBadge(item);
  if (sizeLabel && sizeLabel !== '-') parts.push(sizeLabel);
  return parts.join(', ');
}

function updateCardInPlace(item) {
  const refs = cardCache.get(item.src);
  if (!refs) return;
  refs.card.dataset.width = String(item.width || 0);
  refs.card.dataset.height = String(item.height || 0);
  refs.card.dataset.format = item.format || '';
  refs.card.setAttribute('aria-label', formatCardAccessibleLabel(item));
  refs.fmtPill.textContent = item.format || '-';
  refs.dimsPill.textContent = item.width > 0 && item.height > 0 ? `${item.width}x${item.height}` : '?x?';
  refs.sizePill.textContent = formatItemSizeBadge(item);
  refs.sizePill.title = refs.sizePill.textContent;
  if (refs.origMenuOpt) {
    refs.origMenuOpt.textContent = item.format ? `Original (${item.format})` : 'Original';
  }
  const blobUrl = previewBlobUrls.get(item.src);
  if (blobUrl && refs.img.src !== blobUrl) {
    refs.img.src = blobUrl;
  }
  if (state.studioOpen && getStudioCurrentItem()?.src === item.src) {
    el['studio-dims-pill'].textContent =
      item.width > 0 && item.height > 0 ? `${item.width}×${item.height}` : '?×?';
    el['studio-fmt-pill'].textContent = item.format || 'IMG';
    renderStudioMeta(item);
  }
}

async function readBytesFromBgResult(res) {
  if (res?.cacheKey && typeof caches !== 'undefined') {
    const cache = await caches.open(TRANSFER_CACHE_NAME);
    try {
      const matched = await cache.match(res.cacheKey);
      if (matched) {
        const buf = await matched.arrayBuffer();
        return new Uint8Array(buf);
      }
    } finally {
      cache.delete(res.cacheKey).catch(() => {});
    }
  }
  if (res?.base64) {
    return base64ToUint8Array(res.base64);
  }
  throw new Error(res?.error || 'Failed to read transferred image bytes');
}

function applyExactMetadataToItem(item, { width = 0, height = 0, fileSize = 0, format = '' } = {}) {
  let valueChanged = false;
  let metaPromoted = false;
  if (fileSize > 0) {
    if (item.fileSize !== fileSize) {
      item.fileSize = fileSize;
      valueChanged = true;
    }
    if (!item.sizeExact) {
      item.sizeExact = true;
      metaPromoted = true;
    }
  }
  if (format && format !== item.format) {
    item.format = format;
    valueChanged = true;
  }
  if (width > 0 && height > 0) {
    if (item.width !== width || item.height !== height) {
      item.width = width;
      item.height = height;
      item.orientation = computeOrientation(width, height);
      if (width <= 2 && height <= 2) {
        item.isTinyPixel = true;
      }
      state.smartSetDirty = true;
      valueChanged = true;
    }
    if (!item.dimsExact) {
      item.dimsExact = true;
      metaPromoted = true;
    }
  }
  if (valueChanged) {
    state.countsDirty = true;
    updateCardInPlace(item);
  } else if (metaPromoted) {
    updateCardInPlace(item);
  }
  return valueChanged;
}

function discardTransferCacheKey(cacheKey) {
  if (!cacheKey || typeof caches === 'undefined') return;
  caches.open(TRANSFER_CACHE_NAME).then((c) => c.delete(cacheKey)).catch(() => {});
}

function runPreviewFetchWithSlot(runId, fn) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const exec = async () => {
      if (settled || runId !== state.scanRunId) {
        finish('');
        return;
      }
      activePreviewWorkers++;
      try {
        finish(await fn());
      } catch {
        finish('');
      } finally {
        activePreviewWorkers--;
        while (activePreviewWorkers < MAX_CONCURRENT_PREVIEW_FETCHES && previewFetchQueue.length > 0) {
          const next = previewFetchQueue.shift();
          if (next) next.exec();
        }
      }
    };
    if (activePreviewWorkers < MAX_CONCURRENT_PREVIEW_FETCHES) {
      exec();
    } else {
      previewFetchQueue.push({ exec, cancel: () => finish('') });
    }
  });
}

async function ensureBlobPreview(item, runId) {
  if (!isSafeHttpUrl(item.src)) return '';
  const existing = touchPreviewBlobLru(item.src);
  if (existing) return existing;
  if (pendingPreviewFetches.has(item.src)) return pendingPreviewFetches.get(item.src);

  let task;
  task = runPreviewFetchWithSlot(runId, async () => {
    const res = await sendBg({
      type: 'VSC_IMAGE_FETCH_BYTES',
      url: item.src,
      tabId: state.targetTabId,
      preferNonWebp: Boolean(state.prefs.preferNonWebp),
      preferCache: true,
    });
    if (runId !== state.scanRunId) {
      discardTransferCacheKey(res?.cacheKey);
      return '';
    }
    if (!res?.ok) {
      if (res?.blocked) {
        item.ssrfBlocked = true;
        item.loadFailed = true;
        const refs = cardCache.get(item.src);
        if (refs?.img) refs.img.removeAttribute('src');
        probeNeedsPrune = true;
        scheduleProbeFlush(runId);
      } else if (isSpeculativeItem(item) && !item.confirmedOk) {
        item.loadFailed = true;
        probeNeedsPrune = true;
        scheduleProbeFlush(runId);
      }
      return '';
    }
    let bytes = await readBytesFromBgResult(res);
    if (runId !== state.scanRunId) return '';
    const detFmt = res.detectedFormat || detectFormatFromBytes(bytes, res.contentType) || item.format;
    const headerDims =
      res.width > 0 && res.height > 0
        ? { width: res.width, height: res.height }
        : parseImageHeaderDimensions(bytes);
    item.probedHead = true;
    item.confirmedOk = true;
    applyExactMetadataToItem(item, {
      width: headerDims?.width || 0,
      height: headerDims?.height || 0,
      fileSize: bytes.byteLength,
      format: detFmt,
    });

    let mime = res.contentType || formatToMime(detFmt || 'png');
    // Sanitize SVG bytes before creating a privileged blob:chrome-extension:// preview document
    if (detFmt === 'SVG' || mime.toLowerCase().includes('svg')) {
      const cleanSvg = sanitizeSvgText(new TextDecoder().decode(bytes));
      if (!cleanSvg) return '';
      bytes = new TextEncoder().encode(cleanSvg);
      mime = 'image/svg+xml;charset=utf-8';
    }
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    setPreviewBlobLru(item.src, blobUrl, bytes.byteLength);
    updateCardInPlace(item);
    return blobUrl;
  }).finally(() => {
    if (pendingPreviewFetches.get(item.src) === task) {
      pendingPreviewFetches.delete(item.src);
    }
  });

  pendingPreviewFetches.set(item.src, task);
  return task;
}

function resetViewportObserver() {
  if (viewportObserver) {
    viewportObserver.disconnect();
    viewportObserver = null;
  }
  if (typeof IntersectionObserver === 'undefined') return;
  const runId = state.scanRunId;
  viewportObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const itemId = Number(entry.target?.dataset?.itemId);
        if (!Number.isInteger(itemId)) continue;
        const item = itemById.get(itemId);
        if (!item) continue;
        if (!item.probedHead && isSafeHttpUrl(item.src)) {
          prioritizeProbeItem(item, runId);
        }
        if ((state.sourceIncognito || item.needsBlobPreview) && isSafeHttpUrl(item.src) && !previewBlobUrls.has(item.src)) {
          ensureBlobPreview(item, runId);
        }
      }
    },
    { root: el['gallery-scroll'], rootMargin: '280px' }
  );
}

function makeSvgIcon(pathD, size = 15) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('fill', 'currentColor');
  p.setAttribute('d', pathD);
  svg.appendChild(p);
  return svg;
}

function getOrCreateImageCard(item, visibleIndex) {
  const existing = cardCache.get(item.src);
  if (existing) {
    existing.visibleIndex = visibleIndex;
    const isSel = state.selectedSrcs.has(item.src);
    existing.card.classList.toggle('is-selected', isSel);
    existing.cb.checked = isSel;
    updateCardInPlace(item);
    if (viewportObserver && isSafeHttpUrl(item.src) && (!item.probedHead || ((state.sourceIncognito || item.needsBlobPreview) && !previewBlobUrls.has(item.src)))) {
      viewportObserver.observe(existing.card);
    }
    return existing.card;
  }

  const cardRunId = state.scanRunId;
  const card = document.createElement('article');
  card.className = `img-card${state.selectedSrcs.has(item.src) ? ' is-selected' : ''}`;
  card.dataset.itemId = String(item.id);
  // Omit huge base64 raster payloads from DOM attributes while keeping small inline SVGs/HTTP URLs inspectable
  if (!item.src.startsWith('data:') || item.src.length <= 16384) {
    card.dataset.src = item.src;
  }
  card.dataset.format = item.format || '';
  card.dataset.width = String(item.width || 0);
  card.dataset.height = String(item.height || 0);
  card.setAttribute('aria-label', formatCardAccessibleLabel(item));

  const refs = { card, img: null, fmtPill: null, dimsPill: null, sizePill: null, origMenuOpt: null, cb: null, visibleIndex };

  // --- Card Top Bar (Hover Actions Left + Format | WxH | KB Badges Right) ---
  const cardTop = document.createElement('div');
  cardTop.className = 'card-top';

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  // 1. Checkbox (wrapped in 24x24px label hit target for WCAG 2.2 SC 2.5.8; delegated on #gallery-grid)
  const checkWrap = document.createElement('label');
  checkWrap.className = 'card-check-wrap';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'card-checkbox';
  cb.checked = state.selectedSrcs.has(item.src);
  cb.setAttribute('aria-label', `Select ${item.fileNameStem}`);
  checkWrap.appendChild(cb);
  actions.appendChild(checkWrap);

  // 2. Open in new tab (delegated via data-act="open")
  if (isSafeHttpUrl(item.src)) {
    const btnOpen = document.createElement('button');
    btnOpen.type = 'button';
    btnOpen.className = 'card-act-btn';
    btnOpen.dataset.act = 'open';
    btnOpen.title = 'Open in new tab';
    btnOpen.setAttribute('aria-label', `Open ${item.fileNameStem} in new tab`);
    btnOpen.appendChild(makeSvgIcon('M14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7Zm5 16H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7h-2v7Z', 18));
    actions.appendChild(btnOpen);
  }

  // 3. Download icon + Lazy Hover/Keyboard Format Submenu (menu DOM created on demand when opened)
  const dlWrap = document.createElement('div');
  dlWrap.className = 'card-dl-wrap';
  const btnDl = document.createElement('button');
  btnDl.type = 'button';
  btnDl.className = 'card-act-btn';
  btnDl.dataset.act = 'dl';
  btnDl.title = 'Download image (hover or press Down Arrow for format options)';
  btnDl.setAttribute('aria-label', `Download ${item.fileNameStem}`);
  btnDl.setAttribute('aria-haspopup', 'menu');
  btnDl.setAttribute('aria-expanded', 'false');
  btnDl.appendChild(makeSvgIcon('M5 20h14v-2H5v2Zm7-18v11.17l3.59-3.58L17 11l-5 5-5-5 1.41-1.41L11 13.17V2h1Z', 18));
  dlWrap.appendChild(btnDl);
  actions.appendChild(dlWrap);

  // 4. Studio inspect icon (delegated via data-act="studio")
  const btnStudio = document.createElement('button');
  btnStudio.type = 'button';
  btnStudio.className = 'card-act-btn';
  btnStudio.dataset.act = 'studio';
  btnStudio.title = 'Inspect in Image Studio';
  btnStudio.setAttribute('aria-label', `Inspect ${item.fileNameStem} in Image Studio`);
  btnStudio.setAttribute('aria-haspopup', 'dialog');
  btnStudio.setAttribute('aria-controls', 'studio-modal');
  btnStudio.appendChild(makeSvgIcon('M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5Zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14Z', 18));
  actions.appendChild(btnStudio);

  // 5. Reverse Image Search (delegated via data-act="lens")
  if (!state.sourceIncognito && isSafePublicLensUrl(item.src) && LENS_FORMATS.has(item.format)) {
    const btnLens = document.createElement('button');
    btnLens.type = 'button';
    btnLens.className = 'card-act-btn';
    btnLens.dataset.act = 'lens';
    btnLens.title = 'Reverse Image Search (Google Lens)';
    btnLens.setAttribute('aria-label', `Reverse image search ${item.fileNameStem}`);
    btnLens.appendChild(makeSvgIcon('M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm9-3h-3.17L16 4H8L6.17 6H3a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h18a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2Zm-9 11a5 5 0 1 1 0-10 5 5 0 0 1 0 10Z', 18));
    actions.appendChild(btnLens);
  }

  // Right Badges: [PNG] [960x960] [189 KB] (status tags HI-RES/AREA move onto thumbnail corner to keep top bar overflow-free)
  const badges = document.createElement('div');
  badges.className = 'card-badges';

  const fmtPill = document.createElement('span');
  fmtPill.className = 'meta-pill meta-pill-fmt';
  fmtPill.textContent = item.format || '-';

  const dimsPill = document.createElement('span');
  dimsPill.className = 'meta-pill meta-pill-dims';
  dimsPill.textContent = item.width > 0 && item.height > 0 ? `${item.width}x${item.height}` : '?x?';

  const sizePill = document.createElement('span');
  sizePill.className = 'meta-pill meta-pill-size';
  sizePill.textContent = formatItemSizeBadge(item);
  sizePill.title = sizePill.textContent;

  badges.append(fmtPill, dimsPill, sizePill);
  cardTop.append(actions, badges);

  // --- Thumbnail Stage (checkerboard strictly on the image itself, not blank side margins) ---
  const thumbWrap = document.createElement('div');
  thumbWrap.className = 'card-thumb-wrap';

  if (item.upgradedOriginal || item.areaCapture) {
    const stageTags = document.createElement('div');
    stageTags.className = 'card-stage-tags';
    if (item.upgradedOriginal) {
      const b = document.createElement('span');
      b.className = 'meta-pill meta-pill-hires';
      b.textContent = 'HI-RES';
      stageTags.appendChild(b);
    }
    if (item.areaCapture) {
      const b = document.createElement('span');
      b.className = 'meta-pill meta-pill-area';
      b.textContent = 'AREA';
      stageTags.appendChild(b);
    }
    thumbWrap.appendChild(stageTags);
  }

  const img = document.createElement('img');
  img.className = 'card-thumb-img checkerboard';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = item.alt || item.fileNameStem;
  img.dataset.runId = String(cardRunId);
  const displaySrc = getPreviewDisplaySrc(item);
  if (displaySrc) img.src = displaySrc;
  thumbWrap.appendChild(img);

  card.append(cardTop, thumbWrap);
  refs.img = img;
  refs.fmtPill = fmtPill;
  refs.dimsPill = dimsPill;
  refs.sizePill = sizePill;
  refs.origMenuOpt = null;
  refs.cb = cb;
  cardCache.set(item.src, refs);
  if (viewportObserver && isSafeHttpUrl(item.src) && (!item.probedHead || ((state.sourceIncognito || item.needsBlobPreview) && !previewBlobUrls.has(item.src)))) {
    viewportObserver.observe(card);
  }
  return card;
}

function renderGallery() {
  const prevStudioSrc = state.studioOpen ? getStudioCurrentItem()?.src || '' : '';
  syncFilterControlsFromPrefs();
  ensureSmartSetFresh();
  const searchMatcher = buildSearchMatcher(state.prefs.search);
  updateFacetedCounts(searchMatcher);

  const matched = state.allItems.filter((item) =>
    itemMatchesFilters(item, state.prefs, {
      smartSet: state.smartSet,
      selectedSrcs: state.selectedSrcs,
      searchMatcher,
    })
  );
  state.filteredItems = sortImages(matched, state.prefs.sort);

  // Keep open Image Studio anchored to the same image across background probe re-sorts/prunes
  if (state.studioOpen && prevStudioSrc) {
    const nextIdx = state.filteredItems.findIndex((it) => it.src === prevStudioSrc);
    if (nextIdx >= 0) {
      state.studioIndex = nextIdx;
      el['studio-counter'].textContent = `${state.studioIndex + 1} / ${state.filteredItems.length}`;
    } else if (state.filteredItems.length === 0) {
      closeStudio();
    } else {
      state.studioIndex = Math.min(state.studioIndex, state.filteredItems.length - 1);
      renderStudio();
    }
  }

  const grid = el['gallery-grid'];
  const empty = el['empty-state'];

  if (state.filteredItems.length === 0) {
    closeAllCardDlMenus();
    resetViewportObserver();
    grid.replaceChildren();
    empty.hidden = false;
    if (state.scanning) {
      el['empty-title'].textContent = 'Searching images…';
      el['empty-subtitle'].textContent = 'Scanning DOM images, srcset, CSS backgrounds, SVGs, canvases, and high-res originals.';
    } else if (state.allItems.length === 0) {
      el['empty-title'].textContent = 'No images found on this page';
      el['empty-subtitle'].textContent = 'Try URL ⌄ → Deep Scan to scroll lazy sections, or use Capture Area.';
    } else {
      el['empty-title'].textContent = 'No images match your active filters';
      el['empty-subtitle'].textContent = `${state.allItems.length} images discovered — adjust Size, Type, Layout, or URL filters.`;
    }
  } else {
    empty.hidden = true;
    // Skip full replaceChildren DOM detach/reattach when rendered card order is already identical
    const existingChildren = grid.children;
    let sameOrder = existingChildren.length === state.filteredItems.length;
    if (sameOrder) {
      for (let i = 0; i < state.filteredItems.length; i++) {
        if (existingChildren[i].dataset.itemId !== String(state.filteredItems[i].id)) {
          sameOrder = false;
          break;
        }
      }
    }
    if (sameOrder) {
      for (let i = 0; i < state.filteredItems.length; i++) {
        const it = state.filteredItems[i];
        const refs = cardCache.get(it.src);
        if (refs) {
          refs.visibleIndex = i;
          const isSel = state.selectedSrcs.has(it.src);
          refs.card.classList.toggle('is-selected', isSel);
          refs.cb.checked = isSel;
          updateCardInPlace(it);
        }
      }
    } else {
      closeAllCardDlMenus();
      resetViewportObserver();
      const frag = document.createDocumentFragment();
      for (let i = 0; i < state.filteredItems.length; i++) {
        frag.appendChild(getOrCreateImageCard(state.filteredItems[i], i));
      }
      grid.replaceChildren(frag);
    }
  }

  updateHeaderSelectionState();
  syncPageHighlights();
}

function scheduleRender(delayMs = 55) {
  if (renderTimer) clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderGallery();
  }, delayMs);
}

function toggleSelection(src, checked) {
  if (checked) state.selectedSrcs.add(src);
  else state.selectedSrcs.delete(src);
  updateHeaderSelectionState();
  syncPageHighlights();
}

function clearSelectionOnFilterChange() {
  if (state.selectedSrcs.size > 0) {
    state.selectedSrcs.clear();
  }
}

function syncPageHighlights() {
  if (state.targetTabId < 0) return;
  const urls = state.prefs.highlightSelectedOnPage
    ? Array.from(state.selectedSrcs).filter((s) => isSafeHttpUrl(s)).slice(0, 250)
    : [];
  const sig = `${state.targetTabId}|${urls.join('\0')}`;
  if (sig === lastHighlightedKey) return;
  if (highlightTimer) clearTimeout(highlightTimer);
  highlightTimer = setTimeout(() => {
    highlightTimer = null;
    if (state.targetTabId < 0) return;
    const curUrls = state.prefs.highlightSelectedOnPage
      ? Array.from(state.selectedSrcs).filter((s) => isSafeHttpUrl(s)).slice(0, 250)
      : [];
    const curSig = `${state.targetTabId}|${curUrls.join('\0')}`;
    if (curSig === lastHighlightedKey) return;
    lastHighlightedKey = curSig;
    sendBg({ type: 'VSC_IMAGE_HIGHLIGHT_TAB', tabId: state.targetTabId, urls: curUrls }).catch(() => {});
  }, 120);
}

// --- Background Probing & Byte Decode ---
async function runPool(items, concurrency, worker) {
  let idx = 0;
  async function runner() {
    while (idx < items.length) {
      const cur = items[idx++];
      await worker(cur);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runner());
  await Promise.all(workers);
}

function scheduleProbeFlush(runId) {
  if (probeFlushTimer || runId !== state.scanRunId) return;
  probeFlushTimer = setTimeout(() => {
    probeFlushTimer = null;
    if (runId !== state.scanRunId) return;
    const doPrune = probeNeedsPrune;
    const doResort = probeNeedsResort;
    probeNeedsPrune = false;
    probeNeedsResort = false;
    if (doPrune) {
      const beforeLen = state.allItems.length;
      state.allItems = state.allItems.filter(
        (it) => !it.isTinyPixel && !it.ssrfBlocked && !(isSpeculativeItem(it) && it.loadFailed)
      );
      if (state.allItems.length !== beforeLen) {
        rebuildItemIndexes();
        // O(N) prune of cached cards, stale selections, and orphaned preview blobs
        for (const [src] of cardCache) {
          if (!itemBySrc.has(src)) cardCache.delete(src);
        }
        for (const src of Array.from(state.selectedSrcs)) {
          if (!itemBySrc.has(src)) state.selectedSrcs.delete(src);
        }
        for (const [src, blobUrl] of Array.from(previewBlobUrls.entries())) {
          if (!itemBySrc.has(src)) {
            previewBlobUrls.delete(src);
            try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
          }
        }
        state.smartSetDirty = true;
        state.countsDirty = true;
        renderGallery();
        return;
      }
    }
    if (doResort) {
      state.smartSetDirty = true;
      state.countsDirty = true;
      if (activeFiltersOrSortDependOnDims() || state.prefs.formats.length > 0 || state.prefs.sort === 'size_desc') {
        renderGallery();
      } else {
        updateFacetedCounts(buildSearchMatcher(state.prefs.search));
      }
    }
  }, 180);
}

function probePriorityScore(item) {
  let score = 0;
  if (item.upgradedOriginal) score += 1000;
  if (item.width === 0 || item.height === 0) score += 500;
  else if (!item.dimsExact) score += 250;
  if (item.fileSize === 0 || !item.sizeExact) score += 120;
  if (isSpeculativeItem(item)) score += 80;
  score += Math.min(200, Math.floor((item.width * item.height) / 50000));
  return score;
}

function prioritizeProbeItem(item, runId) {
  if (!item || item.probedHead || runId !== state.scanRunId) return;
  if (probeQueuedSet.has(item.src)) {
    const idx = probeQueue.indexOf(item);
    if (idx > 0) {
      probeQueue.splice(idx, 1);
      probeQueue.unshift(item);
    }
    return;
  }
  probeQueuedSet.add(item.src);
  probeQueue.unshift(item);
  if (activeProbeRunId !== runId) pumpProbeQueue(runId);
}

function enqueueProbeItems(items, runId) {
  if (runId !== state.scanRunId) return;
  const candidates = (items || []).filter((it) => {
    if (!it || it.probedHead || probeQueuedSet.has(it.src)) return false;
    if (it.src.startsWith('data:')) return it.width === 0 || it.height === 0;
    if (!isSafeHttpUrl(it.src)) return false;
    // Skip redundant 64 KB Range probes when scraped metadata already has exact dims, byte size, and format
    if (!isSpeculativeItem(it) && it.dimsExact && it.sizeExact && it.format) {
      it.probedHead = true;
      return false;
    }
    return true;
  });
  if (candidates.length === 0) return;
  candidates.sort((a, b) => probePriorityScore(b) - probePriorityScore(a));
  for (const it of candidates) {
    probeQueuedSet.add(it.src);
    probeQueue.push(it);
  }
  if (activeProbeRunId !== runId) pumpProbeQueue(runId);
}

async function probeSingleItem(item, runId) {
  if (!item || item.probedHead || runId !== state.scanRunId) return;
  item.probedHead = true;

  if (item.src.startsWith('data:')) {
    if (item.width === 0 || item.height === 0) {
      try {
        const decoded = await loadImageWithTimeout(item.src, 5000);
        if (runId === state.scanRunId && decoded.naturalWidth > 0 && decoded.naturalHeight > 0) {
          applyExactMetadataToItem(item, { width: decoded.naturalWidth, height: decoded.naturalHeight });
          if (item.isTinyPixel) probeNeedsPrune = true;
          else probeNeedsResort = true;
          scheduleProbeFlush(runId);
        }
      } catch { /* ignore */ }
    }
    return;
  }

  if (!isSafeHttpUrl(item.src)) return;

  const needDims = item.width === 0 || item.height === 0 || !item.dimsExact || isSpeculativeItem(item);
  const head = await sendBg({
    type: 'VSC_IMAGE_PROBE_HEAD',
    url: item.src,
    tabId: state.targetTabId,
    preferNonWebp: Boolean(state.prefs.preferNonWebp),
    needDims,
  });
  if (runId !== state.scanRunId) return;

  if (head?.ok) {
    const ct = String(head.contentType || '').split(';')[0].trim().toLowerCase();
    const isInvalidType = Boolean(head.invalidImage) || (ct && !ct.startsWith('image/') && ct !== 'application/octet-stream');
    if (isInvalidType && isSpeculativeItem(item)) {
      item.loadFailed = true;
      probeNeedsPrune = true;
      scheduleProbeFlush(runId);
      return;
    }

    item.confirmedOk = true;
    const detectedFmt = head.detectedFormat || (ct ? detectImageFormat('', ct) : '');
    const changed = applyExactMetadataToItem(item, {
      width: head.width || 0,
      height: head.height || 0,
      fileSize: head.contentLength || 0,
      format: detectedFmt,
    });
    if (item.isTinyPixel) {
      probeNeedsPrune = true;
      scheduleProbeFlush(runId);
      return;
    }
    if (changed) {
      probeNeedsResort = true;
      scheduleProbeFlush(runId);
    }

    // If header probe confirmed 200 OK but format needs full decode (e.g. AVIF / SVG without viewBox),
    // decode without EVER deleting a confirmed 200 OK high-res image on CORP/timeout!
    if ((item.width === 0 || item.height === 0) && !state.sourceIncognito) {
      try {
        const decoded = await loadImageWithTimeout(item.src, 8000);
        if (runId === state.scanRunId && decoded.naturalWidth > 0 && decoded.naturalHeight > 0) {
          applyExactMetadataToItem(item, { width: decoded.naturalWidth, height: decoded.naturalHeight });
          if (item.isTinyPixel) probeNeedsPrune = true;
          else probeNeedsResort = true;
          scheduleProbeFlush(runId);
        }
      } catch {
        // Direct <img> blocked by CORP/SameSite or slow network: keep confirmed 200 OK image alive!
        if (item.upgradedOriginal) {
          await ensureBlobPreview(item, runId);
          if (runId === state.scanRunId && (item.width > 0 || item.isTinyPixel)) {
            if (item.isTinyPixel) probeNeedsPrune = true;
            else probeNeedsResort = true;
            scheduleProbeFlush(runId);
          }
        }
      }
    }
  } else if (head?.blocked) {
    // Never bypass SW SSRF/private-redirect block via browser <img> fallback; prune unconditionally!
    item.ssrfBlocked = true;
    item.loadFailed = true;
    const refs = cardCache.get(item.src);
    if (refs?.img) refs.img.removeAttribute('src');
    probeNeedsPrune = true;
    scheduleProbeFlush(runId);
  } else if (
    isSpeculativeItem(item) &&
    (head?.invalidImage || (head && typeof head.status === 'number' && head.status >= 400))
  ) {
    item.loadFailed = true;
    probeNeedsPrune = true;
    scheduleProbeFlush(runId);
  } else if (!state.sourceIncognito && (item.width === 0 || item.height === 0)) {
    // HEAD/Range failed on network error (e.g., server blocks SW without Referer): try browser <img> fallback
    try {
      const decoded = await loadImageWithTimeout(item.src, 7000);
      if (runId === state.scanRunId && decoded.naturalWidth > 0 && decoded.naturalHeight > 0) {
        applyExactMetadataToItem(item, { width: decoded.naturalWidth, height: decoded.naturalHeight });
        if (item.isTinyPixel) probeNeedsPrune = true;
        else probeNeedsResort = true;
        scheduleProbeFlush(runId);
      }
    } catch {
      if (isSpeculativeItem(item)) {
        item.loadFailed = true;
        probeNeedsPrune = true;
        scheduleProbeFlush(runId);
      }
    }
  }
}

async function pumpProbeQueue(runId) {
  if (activeProbeRunId === runId || runId !== state.scanRunId) return;
  activeProbeRunId = runId;
  const CONCURRENCY = 6;
  try {
    const workers = Array.from({ length: CONCURRENCY }, async () => {
      while (runId === state.scanRunId && probeQueue.length > 0) {
        const nextItem = probeQueue.shift();
        if (!nextItem) continue;
        probeQueuedSet.delete(nextItem.src);
        await probeSingleItem(nextItem, runId);
      }
    });
    await Promise.all(workers);
  } finally {
    if (activeProbeRunId === runId) {
      activeProbeRunId = 0;
    }
    if (state.scanRunId === runId && probeQueue.length > 0) {
      pumpProbeQueue(runId);
    } else if (state.scanRunId === runId && (probeNeedsPrune || probeNeedsResort)) {
      scheduleProbeFlush(runId);
    }
  }
}

// --- Scanning, Deep Scan, Region Capture, Side Panel Tab Sync ---
function reconnectCleanupPort() {
  if (cleanupPortReconnectTimer) {
    clearTimeout(cleanupPortReconnectTimer);
    cleanupPortReconnectTimer = null;
  }
  if (cleanupPortHealthyTimer) {
    clearTimeout(cleanupPortHealthyTimer);
    cleanupPortHealthyTimer = null;
  }
  if (state.cleanupPort) {
    const prev = state.cleanupPort;
    state.cleanupPort = null;
    try { prev.disconnect(); } catch { /* ignore */ }
  }
  if (state.targetTabId !== cleanupPortBoundTabId) {
    cleanupPortBoundTabId = state.targetTabId;
    cleanupPortReconnectAttempt = 0;
  }
  if (state.targetTabId >= 0) {
    const boundTabId = state.targetTabId;
    try {
      const port = chrome.runtime.connect({ name: `vsc_images/${boundTabId}` });
      cleanupPortHealthyTimer = setTimeout(() => {
        cleanupPortHealthyTimer = null;
        if (state.cleanupPort === port) {
          cleanupPortReconnectAttempt = 0;
        }
      }, 3000);
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (cleanupPortHealthyTimer) {
          clearTimeout(cleanupPortHealthyTimer);
          cleanupPortHealthyTimer = null;
        }
        if (state.cleanupPort !== port) return;
        state.cleanupPort = null;
        // Reconnect with exponential backoff after MV3 30s SW idle suspension while visible
        if (state.targetTabId === boundTabId && boundTabId >= 0 && !document.hidden) {
          const delay = Math.min(8000, 500 * Math.pow(2, cleanupPortReconnectAttempt++));
          cleanupPortReconnectTimer = setTimeout(() => {
            cleanupPortReconnectTimer = null;
            if (!state.cleanupPort && state.targetTabId === boundTabId && !document.hidden) {
              reconnectCleanupPort();
            }
          }, delay);
        }
      });
      state.cleanupPort = port;
    } catch { /* ignore */ }
  }
}

async function runScan({ preserveSelection = false } = {}) {
  if (renderTimer) {
    clearTimeout(renderTimer);
    renderTimer = null;
  }
  if (state.deepScanning) {
    state.deepScanning = false;
    el['stop-scan-btn'].hidden = true;
    sendBg({ type: 'VSC_IMAGE_CANCEL_DEEP_SCAN', tabId: state.targetTabId }).catch(() => {});
  }
  if (state.studioOpen) {
    closeStudio();
  }
  closeAllCardDlMenus();
  const runId = ++state.scanRunId;
  // Reset previous tab's probe queue and detached card cache immediately so stale probes cannot leak across scans
  resetProbeState();
  cardCache.clear();
  itemBySrc.clear();
  itemById.clear();
  lastHighlightedKey = '';
  state.scanning = true;
  setBanner('');
  el['deep-pill'].hidden = true;
  el['rescan-btn'].classList.add('is-spinning');
  if (!preserveSelection) state.selectedSrcs.clear();
  revokeAllPreviewBlobs();
  updateHeaderSelectionState();

  const res = await sendBg({
    type: 'VSC_IMAGE_SCRAPE_TAB',
    tabId: state.targetTabId,
    options: {
      allFrames: state.prefs.allFrames,
      includeHighResUpgrades: state.prefs.includeHighResUpgrades,
    },
  });

  if (runId !== state.scanRunId) return;
  state.scanning = false;
  el['rescan-btn'].classList.remove('is-spinning');

  if (!res?.ok) {
    resetProbeState();
    cardCache.clear();
    itemBySrc.clear();
    itemById.clear();
    state.allItems = [];
    renderGallery();
    setBanner(res?.error || 'Could not scan the source tab.', 'error');
    return;
  }

  state.pageUrl = res.pageUrl || '';
  state.pageTitle = res.pageTitle || '';
  state.pageOrigin = res.origin || '';
  state.sourceIncognito = Boolean(res.incognito);
  el['incog-pill'].hidden = !state.sourceIncognito;

  try {
    state.pageDomain = state.pageOrigin ? new URL(state.pageOrigin).hostname : 'page';
  } catch {
    state.pageDomain = 'page';
  }
  if (state.prefsOpen) {
    renderExcludedCurrentSiteButton();
  }

  if (!state.sourceIncognito && state.pageOrigin) {
    await sendBg({
      type: 'VSC_IMAGE_SET_REFERER_RULE',
      tabId: state.targetTabId,
      origin: state.pageOrigin,
      preferNonWebp: Boolean(state.prefs.preferNonWebp),
    });
    if (runId !== state.scanRunId) return;
  }

  mergeIncomingImages(res.images || [], { replace: true });
  renderGallery();

  if (state.quickPng) {
    const target = state.quickPng;
    state.quickPng = '';
    const match = findItemBySource(target);
    if (match) {
      state.selectedSrcs.add(match.src);
      renderGallery();
      await downloadSingleItem(match, 'png');
    } else if (isSafeHttpUrl(target)) {
      const synthetic = buildItem({ src: target, sourceType: 'context-menu' }, 0);
      await downloadSingleItem(synthetic, 'png');
    }
  } else if (state.focusSrc) {
    const target = state.focusSrc;
    state.focusSrc = '';
    const match = findItemBySource(target);
    if (match) {
      state.selectedSrcs.add(match.src);
      let idx = state.filteredItems.findIndex((it) => it.src === match.src);
      if (idx < 0) {
        resetFiltersState();
        renderGallery();
        idx = state.filteredItems.findIndex((it) => it.src === match.src);
      } else {
        renderGallery();
      }
      if (idx >= 0) openStudioAt(idx);
    }
  }

  enqueueProbeItems(state.allItems, runId);
  vscControls?.refreshActiveTabSpeed?.();
}

function findItemBySource(url) {
  if (!url) return null;
  const direct = itemBySrc.get(url);
  if (direct) return direct;
  return state.allItems.find((it) => it.originalBlobUrl === url) || null;
}

async function runDeepScan() {
  if (state.deepScanning || state.targetTabId < 0) return;
  closeAllMenus();
  const runId = state.scanRunId;
  state.deepScanning = true;
  el['deep-pill'].hidden = false;
  el['deep-pill'].textContent = 'Deep scanning…';
  el['stop-scan-btn'].hidden = false;

  const res = await sendBg({
    type: 'VSC_IMAGE_DEEP_SCAN_TAB',
    tabId: state.targetTabId,
    options: { includeHighResUpgrades: state.prefs.includeHighResUpgrades },
  });

  if (runId !== state.scanRunId) return;
  state.deepScanning = false;
  el['stop-scan-btn'].hidden = true;

  if (!res?.ok) {
    el['deep-pill'].hidden = true;
    showToast(res?.error || 'Deep Scan did not complete');
    return;
  }

  const newlyAdded = mergeIncomingImages(res.images || [], { replace: false });
  renderGallery();
  const pages = Math.max(1, Number(res.pagesVisited) || 1);
  if (newlyAdded.length > 0) {
    el['deep-pill'].hidden = false;
    el['deep-pill'].textContent = `+${newlyAdded.length} more`;
  } else {
    el['deep-pill'].hidden = true;
  }
  showToast(
    res.canceled
      ? `Deep Scan stopped (+${newlyAdded.length} images)`
      : `Deep Scan (${pages}p): +${newlyAdded.length} new image${newlyAdded.length === 1 ? '' : 's'}`
  );
  enqueueProbeItems(newlyAdded, runId);
}

async function cancelDeepScan() {
  if (!state.deepScanning || state.targetTabId < 0) return;
  await sendBg({ type: 'VSC_IMAGE_CANCEL_DEEP_SCAN', tabId: state.targetTabId });
  showToast('Stopping Deep Scan…');
}

async function cropScreenshotToPng(screenshotDataUrl, rect) {
  const img = await loadImageWithTimeout(screenshotDataUrl, 10000);
  const { sx, sy, sw, sh } = computeRegionCropBox(rect, img.naturalWidth, img.naturalHeight);
  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  try {
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
    return {
      dataUrl: canvas.toDataURL('image/png'),
      width: sw,
      height: sh,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function runRegionCapture() {
  if (state.regionCapturing || state.targetTabId < 0) return;
  closeAllMenus();
  const runId = state.scanRunId;
  state.regionCapturing = true;
  el['capture-area-btn'].disabled = true;
  setBanner('Drag a rectangle on the webpage to capture an area (press Esc to cancel)…');

  let timeoutId = null;
  const timeoutPromise = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve({ ok: false, timedOut: true }), 120000);
  });

  let res;
  try {
    res = await Promise.race([
      sendBg({ type: 'VSC_IMAGE_START_REGION_CAPTURE', tabId: state.targetTabId }),
      timeoutPromise,
    ]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
    state.regionCapturing = false;
    el['capture-area-btn'].disabled = false;
  }

  if (res?.timedOut) {
    await sendBg({ type: 'VSC_IMAGE_CANCEL_REGION', tabId: state.targetTabId });
    setBanner('Area capture timed out.', 'warn');
    return;
  }
  if (runId !== state.scanRunId) return;

  if (!res?.ok) {
    setBanner('');
    if (res?.canceled) showToast('Area capture canceled');
    else setBanner(res?.error || 'Area capture failed.', 'error');
    return;
  }

  const additions = [];
  if (res.screenshotDataUrl && res.rect) {
    try {
      const cropped = await cropScreenshotToPng(res.screenshotDataUrl, res.rect);
      additions.push({
        src: cropped.dataUrl,
        alt: `Captured Region ${cropped.width}x${cropped.height}`,
        width: cropped.width,
        height: cropped.height,
        format: 'PNG',
        sourceType: 'region-capture',
        areaCapture: true,
      });
    } catch (err) {
      setBanner(`Could not crop screenshot: ${err?.message || 'Error'}`, 'warn');
    }
  } else if (res.captureError) {
    setBanner(`Screenshot warning: ${res.captureError}`, 'warn');
  }

  if (Array.isArray(res.domHits)) {
    for (const hit of res.domHits) additions.push(hit);
  }

  if (additions.length > 0) {
    const added = mergeIncomingImages(additions, { prepend: true });
    for (const item of added) state.selectedSrcs.add(item.src);
    renderGallery();
    el['gallery-scroll'].scrollTop = 0;
    if (!res.captureError) setBanner('');
    showToast(`Captured ${added.length} region image${added.length === 1 ? '' : 's'}`);
    enqueueProbeItems(added, runId);
  }
}

function clearForNonHttpTab() {
  if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
  if (highlightTimer) { clearTimeout(highlightTimer); highlightTimer = null; }
  closeAllCardDlMenus();
  state.scanRunId++;
  resetProbeState();
  cardCache.clear();
  itemBySrc.clear();
  itemById.clear();
  lastHighlightedKey = '';
  state.scanning = false;
  state.deepScanning = false;
  el['rescan-btn'].classList.remove('is-spinning');
  el['stop-scan-btn'].hidden = true;
  el['deep-pill'].hidden = true;
  if (state.studioOpen) closeStudio();
  state.targetTabId = -1;
  state.pageUrl = '';
  state.pageTitle = '';
  state.pageOrigin = '';
  state.pageDomain = 'page';
  if (state.prefsOpen) renderExcludedCurrentSiteButton();
  reconnectCleanupPort();
  revokeAllPreviewBlobs();
  state.selectedSrcs.clear();
  state.allItems = [];
  state.filteredItems = [];
  setBanner('');
  renderGallery();
  el['found-text'].textContent = 'Found 0 images';
  el['empty-state'].hidden = false;
  el['empty-title'].textContent = 'No webpage selected';
  el['empty-subtitle'].textContent = 'Switch to a standard http:// or https:// webpage to scan images.';
  vscControls?.refreshActiveTabSpeed?.();
}

function setupSidePanelAutoSync() {
  if (state.viewMode !== 'sidePanel' || !chrome.tabs) return;
  const scheduleSync = (nextTabId, isHttp) => {
    if (tabSyncTimer) clearTimeout(tabSyncTimer);
    tabSyncTimer = setTimeout(async () => {
      tabSyncTimer = null;
      if (state.downloading || state.regionCapturing) return;
      if (!isHttp) {
        clearForNonHttpTab();
        return;
      }
      if (Number.isInteger(nextTabId) && nextTabId >= 0 && nextTabId !== state.targetTabId) {
        state.targetTabId = nextTabId;
        reconnectCleanupPort();
      }
      await runScan({ preserveSelection: false });
    }, 300);
  };

  chrome.tabs.onUpdated?.addListener((tabId, changeInfo, tab) => {
    const isTrackedTab =
      tabId === state.targetTabId ||
      (state.targetTabId < 0 && tab?.active && (state.targetWindowId < 0 || tab.windowId === state.targetWindowId));
    if (!isTrackedTab) return;
    if (changeInfo.status === 'complete') {
      const isHttp = Boolean(tab?.url && /^https?:\/\//i.test(tab.url));
      scheduleSync(tabId, isHttp);
    }
  });

  chrome.tabs.onActivated?.addListener(async (activeInfo) => {
    if (state.targetWindowId >= 0 && activeInfo.windowId !== state.targetWindowId) return;
    const seq = ++state.tabSyncSeq;
    try {
      const tab = await chrome.tabs.get(activeInfo.tabId);
      if (seq !== state.tabSyncSeq) return;
      const isHttp = Boolean(tab?.url && /^https?:\/\//i.test(tab.url));
      scheduleSync(tab.id, isHttp);
    } catch {
      if (seq !== state.tabSyncSeq) return;
      scheduleSync(-1, false);
    }
  });

  // Handle window-scoped context-menu focusSrc/quickPng actions when Side Panel is already open
  chrome.runtime?.onMessage?.addListener((msg, sender) => {
    if (!msg || msg.type !== 'VSC_IMAGE_PANEL_ACTION') return false;
    const expectedSwUrl = chrome.runtime.getURL('background.js');
    if (!sender || sender.id !== chrome.runtime.id || sender.tab || (sender.url && sender.url !== expectedSwUrl)) {
      return false;
    }
    if (state.targetWindowId >= 0 && typeof msg.windowId === 'number' && msg.windowId >= 0 && msg.windowId !== state.targetWindowId) {
      return false;
    }
    try {
      chrome.storage?.session?.remove?.(PENDING_ACTION_KEY).catch?.(() => {});
    } catch { /* ignore */ }
    if (Number.isInteger(msg.tabId) && msg.tabId >= 0) {
      state.focusSrc = msg.focusSrc || '';
      state.quickPng = msg.quickPng || '';
      if (msg.tabId !== state.targetTabId) {
        state.targetTabId = msg.tabId;
        reconnectCleanupPort();
      }
      runScan({ preserveSelection: false });
    }
    return false;
  });
}

// --- Lossless & Converted Image Byte Pipeline ---
async function fetchItemRawBytes(item, { allowAuthRetry = false } = {}) {
  if (item.src.startsWith('data:')) {
    const decoded = decodeDataUrl(item.src);
    if (!hasValidImageMagicBytes(decoded.bytes)) {
      throw new Error('Data URL does not contain a valid image payload');
    }
    const detectedFormat = detectFormatFromBytes(decoded.bytes, decoded.contentType) || item.format || 'PNG';
    const headerDims = parseImageHeaderDimensions(decoded.bytes);
    applyExactMetadataToItem(item, {
      width: headerDims?.width || 0,
      height: headerDims?.height || 0,
      fileSize: decoded.bytes.byteLength,
      format: detectedFormat,
    });
    return {
      bytes: decoded.bytes,
      contentType: decoded.contentType,
      detectedFormat,
    };
  }
  const res = await sendBg({
    type: 'VSC_IMAGE_FETCH_BYTES',
    url: item.src,
    tabId: state.targetTabId,
    preferNonWebp: Boolean(state.prefs.preferNonWebp),
    preferCache: true,
    allowAuthRetry,
  });
  if (!res?.ok) {
    throw new Error(res?.error || 'Failed to fetch image bytes');
  }
  const bytes = await readBytesFromBgResult(res);
  const detectedFormat = res.detectedFormat || detectFormatFromBytes(bytes, res.contentType) || item.format || 'PNG';
  const headerDims =
    res.width > 0 && res.height > 0
      ? { width: res.width, height: res.height }
      : parseImageHeaderDimensions(bytes);
  applyExactMetadataToItem(item, {
    width: headerDims?.width || 0,
    height: headerDims?.height || 0,
    fileSize: bytes.byteLength,
    format: detectedFormat,
  });
  return {
    bytes,
    contentType: res.contentType || formatToMime(detectedFormat),
    detectedFormat,
  };
}

async function prepareImagePayload(item, targetFormat, opts = {}) {
  const dlCfg = getEffectiveDownloadConfig();
  const raw = await fetchItemRawBytes(item, { allowAuthRetry: Boolean(opts.allowAuthRetry) });
  return convertImageBytes(raw, item, {
    targetFormat,
    convertSource: opts.convertSource ?? dlCfg.convertSource,
    maxEdge: opts.maxEdge ?? dlCfg.maxEdge,
    quality: opts.quality ?? dlCfg.quality,
    svgScale: opts.svgScale ?? dlCfg.svgScale,
    onDecodedDims: (w, h) => {
      if (!item.dimsExact) {
        applyExactMetadataToItem(item, { width: w, height: h });
      }
    },
  });
}

function getNamingOpts() {
  const dlCfg = getEffectiveDownloadConfig();
  return {
    fileNameMode: dlCfg.fileNameMode,
    customName: dlCfg.customName,
    pageDomain: state.pageDomain || 'page',
  };
}

async function triggerBlobObjectDownload(blob, filename, fallbackName = 'image.png') {
  const { safePath, leafName, hasSubfolder } = parseRelativeDownloadPath(filename, fallbackName);
  const blobUrl = URL.createObjectURL(blob);

  // Prefer native <a download="leafName"> so Blink sets the exact suggested filename BEFORE
  // chrome.downloads.onDeterminingFilename runs (prevents competing extensions from dropping
  // chrome.downloads.download({ filename }) and saving blob UUIDs like 505e2ba6-...).
  let useAnchor = Boolean(document.body);
  let registeredInSw = false;

  if (useAnchor && hasSubfolder) {
    // Subfolders require dynamic SW onDeterminingFilename (attached only while active).
    // If registration fails, fall back to VSC_IMAGE_DOWNLOAD rather than silently dropping the subfolder.
    const regRes = await sendBg({
      type: 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME',
      url: blobUrl,
      filename: safePath,
    });
    if (regRes?.ok) {
      registeredInSw = true;
    } else {
      useAnchor = false;
    }
  }

  if (useAnchor) {
    const pending = registerPendingAnchorBlob(blobUrl);
    try {
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = leafName;
      link.rel = 'noopener';
      link.style.display = 'none';
      // Stop bubbling so synthetic download clicks never trigger document menu-dismissal handlers
      link.addEventListener('click', (ev) => ev.stopPropagation(), { once: true });
      document.body.appendChild(link);
      link.click();
      link.remove();

      if (downloadOnCreatedListenerActive && pending) {
        let waitTimer;
        const created = await Promise.race([
          pending.createdPromise,
          new Promise((resolve) => {
            waitTimer = setTimeout(() => resolve({ ok: true, timedOut: true }), 1500);
          }),
        ]);
        clearTimeout(waitTimer);
        if (created && created.ok === false && !created.canceled) {
          throw new Error(created.error || 'Download interrupted');
        }
      }
      return true;
    } catch (err) {
      cancelPendingAnchorBlob(blobUrl, { revoke: true });
      if (registeredInSw) {
        sendBg({ type: 'VSC_IMAGE_UNREGISTER_DOWNLOAD_FILENAME', url: blobUrl }).catch?.(() => {});
      }
      throw err;
    }
  }

  const res = await sendBg({
    type: 'VSC_IMAGE_DOWNLOAD',
    url: blobUrl,
    filename: safePath,
    tabId: state.targetTabId,
  });
  if (res?.ok) {
    registerDownloadBlob(res.downloadId, blobUrl);
    return true;
  }
  try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
  throw new Error(res?.error || 'Download failed');
}

async function triggerBlobDownload(bytes, mime, filename, fallbackName = 'image.png') {
  return triggerBlobObjectDownload(new Blob([bytes], { type: mime }), filename, fallbackName);
}

async function downloadVerifiedItem(
  item,
  targetFmt,
  index1Based,
  { subfolder = '', usedNames = null, convertSource = null, maxEdge = undefined } = {}
) {
  const dlCfg = getEffectiveDownloadConfig();
  const effectiveSrc = convertSource ?? dlCfg.convertSource;
  const payload = await prepareImagePayload(item, targetFmt, {
    convertSource: effectiveSrc,
    maxEdge,
    allowAuthRetry: true,
  });
  const desired = buildOutputFilename(item, payload.ext, index1Based, getNamingOpts());
  const finalName = usedNames ? deduplicateEntryName(usedNames, desired) : desired;
  const fullPath = subfolder ? `${subfolder}/${finalName}` : finalName;
  await triggerBlobDownload(payload.bytes, payload.mime, fullPath);
  return finalName;
}

async function downloadSingleItem(item, formatOverride = null) {
  const dlCfg = getEffectiveDownloadConfig();
  const targetFmt = formatOverride || dlCfg.convertTarget || 'original';
  const convertSource = formatOverride ? (formatOverride === 'original' ? 'NONE' : 'ALL') : dlCfg.convertSource;
  // Explicit "Original" downloads MUST stay 100% lossless at native resolution regardless of maxEdge
  const maxEdge = formatOverride === 'original' ? 0 : undefined;
  const subfolder = buildSubfolderPrefix(dlCfg.subfolder, {
    pageDomain: state.pageDomain,
    pageTitle: state.pageTitle,
  });
  try {
    const savedName = await downloadVerifiedItem(item, targetFmt, 1, { subfolder, convertSource, maxEdge });
    showToast(`Saved ${savedName}`);
  } catch (err) {
    showToast(`Download error: ${err?.message || 'Failed'}`);
  }
}

// --- Batch Download Modal & ZIP Export ---
function openDownloadModal({ title, desc, showManyExtra = false, showProgress = false, buttons = [] }) {
  state.lastFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  el['dl-modal-title'].textContent = title;
  el['dl-modal-desc'].textContent = desc;
  el['dl-many-extra'].hidden = !showManyExtra;
  el['dl-modal-skip-check'].checked = false;
  el['dl-progress-wrap'].hidden = !showProgress;
  el['dl-progress-fill'].style.width = '0%';
  el['dl-progress-text'].textContent = '';

  const actions = el['dl-modal-actions'];
  actions.replaceChildren();
  let firstBtn = null;
  for (const cfg of buttons) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = cfg.className || 'pill-btn pill-btn-outline';
    btn.textContent = cfg.label;
    btn.addEventListener('click', cfg.onClick);
    actions.appendChild(btn);
    if (!firstBtn) firstBtn = btn;
  }
  el['dl-modal'].hidden = false;
  firstBtn?.focus();
}

function closeDownloadModal() {
  el['dl-modal'].hidden = true;
  if (state.lastFocusedEl && state.lastFocusedEl.isConnected) {
    try { state.lastFocusedEl.focus(); } catch { /* ignore */ }
  }
  state.lastFocusedEl = null;
}

function getSelectedItemsInOrder() {
  const visibleSelected = state.filteredItems.filter((it) => state.selectedSrcs.has(it.src));
  const seen = new Set(visibleSelected.map((it) => it.src));
  const hiddenSelected = state.allItems.filter((it) => state.selectedSrcs.has(it.src) && !seen.has(it.src));
  return [...visibleSelected, ...hiddenSelected];
}

function startBatchDownloadFlow() {
  const items = getSelectedItemsInOrder();
  if (items.length === 0 || state.downloading) return;
  closeAllMenus();
  closeDlOptionsPopover();

  const dlCfg = getEffectiveDownloadConfig();
  if (!dlCfg.downloadAsZip && items.length >= MANY_FILES_THRESHOLD && !state.prefs.skipManyWarn) {
    openDownloadModal({
      title: `Download ${items.length} images`,
      desc: `Saving ${items.length} separate files will trigger multiple downloads. You can also bundle them into a single .ZIP archive.`,
      showManyExtra: true,
      showProgress: false,
      buttons: [
        { label: 'Cancel', className: 'pill-btn pill-btn-outline', onClick: closeDownloadModal },
        {
          label: 'Save as .ZIP',
          className: 'pill-btn pill-btn-outline',
          onClick: () => {
            if (el['dl-modal-skip-check'].checked) {
              state.prefs.skipManyWarn = true;
              savePrefs();
            }
            closeDownloadModal();
            executeBatchDownload(items, true);
          },
        },
        {
          label: 'Download',
          className: 'pill-btn pill-btn-dark',
          onClick: () => {
            if (el['dl-modal-skip-check'].checked) {
              state.prefs.skipManyWarn = true;
              savePrefs();
            }
            closeDownloadModal();
            executeBatchDownload(items, false);
          },
        },
      ],
    });
    return;
  }

  executeBatchDownload(items, dlCfg.downloadAsZip);
}

async function executeBatchDownload(items, asZip) {
  state.downloading = true;
  state.downloadCancelRequested = false;
  updateHeaderSelectionState();

  const dlCfg = getEffectiveDownloadConfig();
  const subfolder = buildSubfolderPrefix(dlCfg.subfolder, {
    pageDomain: state.pageDomain,
    pageTitle: state.pageTitle,
  });
  const usedNames = new Set();
  const zip = asZip ? createZipBuilder({ blobBacked: true }) : null;

  openDownloadModal({
    title: asZip ? `Building .ZIP (${items.length} images)` : `Downloading ${items.length} images`,
    desc: 'Preparing images…',
    showManyExtra: false,
    showProgress: true,
    buttons: [
      {
        label: 'Cancel',
        className: 'pill-btn pill-btn-outline',
        onClick: () => {
          state.downloadCancelRequested = true;
          el['dl-modal-desc'].textContent = 'Canceling remaining downloads…';
        },
      },
    ],
  });

  let completed = 0;
  let failed = 0;
  let processed = 0;
  let zipErrorMsg = '';
  let zipLimitHit = false;

  const indexed = items.map((item, idx) => ({ item, idx }));
  await runPool(indexed, 3, async ({ item, idx }) => {
    if (state.downloadCancelRequested || zipLimitHit) return;
    try {
      if (asZip) {
        const payload = await prepareImagePayload(item, dlCfg.convertTarget, { allowAuthRetry: true });
        if (state.downloadCancelRequested) return;
        if (zip.getTotalBytes() + payload.bytes.byteLength > MAX_ZIP_BYTES) {
          zipLimitHit = true;
          failed++;
        } else {
          const desired = buildOutputFilename(item, payload.ext, idx + 1, getNamingOpts());
          zip.addFile(desired, payload.bytes);
          completed++;
        }
      } else {
        await downloadVerifiedItem(item, dlCfg.convertTarget, idx + 1, { subfolder, usedNames });
        completed++;
      }
    } catch {
      failed++;
    } finally {
      processed++;
      el['dl-modal-desc'].textContent = `Processed ${processed} of ${items.length} (${item.fileNameStem})…`;
      el['dl-progress-text'].textContent = `${processed} / ${items.length}`;
      el['dl-progress-fill'].style.width = `${Math.round((processed / items.length) * 100)}%`;
    }
  });
  if (zipLimitHit && completed + failed < items.length) {
    failed += items.length - (completed + failed);
  }

  if (asZip && state.downloadCancelRequested) {
    zip?.clear?.();
  } else if (asZip) {
    if (zip.getCount() === 0) {
      zip?.clear?.();
      zipErrorMsg = 'No valid images could be added to the ZIP archive.';
    } else {
      try {
        el['dl-modal-desc'].textContent = 'Finalizing .ZIP archive…';
        const zipBlob = zip.buildBlob();
        const baseZip = sanitizeFileName(state.pageTitle || `${state.pageDomain}_images`, 'images', 100);
        const zipName = `${baseZip}.zip`;
        const fullPath = subfolder ? `${subfolder}/${zipName}` : zipName;
        await triggerBlobObjectDownload(zipBlob, fullPath, 'images.zip');
      } catch (err) {
        zip?.clear?.();
        zipErrorMsg = err?.message || 'ZIP archive assembly failed.';
      }
    }
  }

  state.downloading = false;
  closeDownloadModal();
  updateHeaderSelectionState();

  if (state.downloadCancelRequested) {
    showToast(`Canceled after ${completed} image${completed === 1 ? '' : 's'}`);
  } else if (zipErrorMsg) {
    showToast(`ZIP failed: ${zipErrorMsg}`);
  } else if (asZip) {
    showToast(
      zipLimitHit
        ? `Downloaded .ZIP with ${completed} image${completed === 1 ? '' : 's'} (${failed} skipped: 250 MB archive limit)`
        : failed > 0
          ? `Downloaded .ZIP with ${completed} image${completed === 1 ? '' : 's'} (${failed} skipped)`
          : `Downloaded .ZIP with ${completed} image${completed === 1 ? '' : 's'}`
    );
  } else if (failed > 0) {
    showToast(`Saved ${completed} image${completed === 1 ? '' : 's'} (${failed} failed)`);
  } else {
    showToast(`Downloaded ${completed} image${completed === 1 ? '' : 's'}`);
  }
}

// --- Download Options Popover (Split Button Chevron) ---
function syncDlOptionsPopoverFields() {
  const p = state.prefs;
  el['dlpop-subfolder'].value = p.subfolder || '';
  el['dlpop-filename-mode'].value = p.fileNameMode || DEFAULT_PREFS.fileNameMode;
  el['dlpop-custom-name'].value = p.customName ?? DEFAULT_PREFS.customName;
  el['dlpop-custom-row'].hidden = el['dlpop-filename-mode'].value !== FILENAME_MODES.CUSTOM_NAME;
  el['dlpop-sys-hint'].hidden = el['dlpop-filename-mode'].value !== FILENAME_MODES.SYSTEM_NAME;
  el['dlpop-convert-src'].value = p.convertSource || DEFAULT_PREFS.convertSource;
  el['dlpop-convert-dst'].value = p.convertTarget || DEFAULT_PREFS.convertTarget;
  const showTarget = el['dlpop-convert-src'].value !== 'NONE';
  el['dlpop-to-lbl'].hidden = !showTarget;
  el['dlpop-convert-dst'].hidden = !showTarget;
  el['dlpop-zip'].checked = Boolean(p.downloadAsZip);
}

function openDlOptionsPopover() {
  closeAllMenus();
  syncDlOptionsPopoverFields();
  el['dl-options-backdrop'].hidden = false;
  el['dl-options-toggle'].setAttribute('aria-expanded', 'true');
  el['dlpop-subfolder']?.focus();
}

function closeDlOptionsPopover() {
  el['dl-options-backdrop'].hidden = true;
  el['dl-options-toggle'].setAttribute('aria-expanded', 'false');
}

// --- Preferences Modal (Side Panel & Non-Side-Panel Screenshots 2 & 4) ---
async function refreshHotkeyButton() {
  try {
    const cmds = await chrome.commands?.getAll?.();
    const cmd = (cmds || []).find((c) => c.name === 'open-image-downloader');
    el['pref-hotkey-btn'].textContent = cmd?.shortcut || 'Not set';
  } catch {
    el['pref-hotkey-btn'].textContent = 'Ctrl+Shift+Y';
  }
}

function setExcludedSitesError(message) {
  const errEl = el['pref-excluded-error'];
  const inputEl = el['pref-excluded-input'];
  if (errEl) {
    if (!message) {
      errEl.hidden = true;
      errEl.textContent = '';
    } else {
      errEl.hidden = false;
      errEl.textContent = String(message);
    }
  }
  if (inputEl) {
    if (message) inputEl.setAttribute('aria-invalid', 'true');
    else inputEl.removeAttribute('aria-invalid');
  }
}

function getCurrentExcludableSite() {
  if (state.sourceIncognito || chrome.extension?.inIncognitoContext) return null;
  const rawUrl = state.pageUrl || state.pageOrigin || '';
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const norm = normalizeExcludedSitePattern(parsed.hostname);
    if (!norm.ok) return null;
    return { url: parsed.href, domain: norm.pattern };
  } catch {
    return null;
  }
}

async function refreshTargetTabUrlForPrefs() {
  if (state.targetTabId < 0 || !chrome.tabs?.get) return;
  try {
    const tab = await chrome.tabs.get(state.targetTabId);
    if (!tab) return;
    if (tab.incognito) {
      state.sourceIncognito = true;
    }
    if (tab.url && /^https?:\/\//i.test(tab.url)) {
      state.pageUrl = tab.url;
      try {
        const u = new URL(tab.url);
        state.pageOrigin = u.origin;
        state.pageDomain = u.hostname || 'page';
      } catch { /* ignore */ }
    } else if (typeof tab.url === 'string') {
      state.pageUrl = '';
      state.pageOrigin = '';
      state.pageDomain = 'page';
    }
  } catch { /* ignore */ }
}

function syncExcludedSitesDisabledState() {
  const wrap = el['pref-excluded-sites-wrap'];
  const enabled = !el['pref-onpage-dl-btn'] || el['pref-onpage-dl-btn'].checked;
  if (wrap) {
    wrap.classList.toggle('is-disabled', !enabled);
    wrap.setAttribute('aria-disabled', enabled ? 'false' : 'true');
  }
  if (el['pref-excluded-input']) el['pref-excluded-input'].disabled = !enabled;
  if (el['pref-excluded-add-btn']) el['pref-excluded-add-btn'].disabled = !enabled;
  if (el['pref-exclude-current-btn']) el['pref-exclude-current-btn'].disabled = !enabled;
  if (el['pref-excluded-reset-btn']) el['pref-excluded-reset-btn'].disabled = !enabled;
  const listEl = el['pref-excluded-list'];
  if (listEl) {
    for (const btn of listEl.querySelectorAll('.pref-excluded-rm')) {
      btn.disabled = !enabled;
    }
  }
}

function renderExcludedCurrentSiteButton() {
  const btn = el['pref-exclude-current-btn'];
  if (!btn) return;
  const current = getCurrentExcludableSite();
  if (!current) {
    btn.hidden = true;
    btn.textContent = '';
    btn.title = '';
    btn.classList.remove('is-excluded');
    btn.removeAttribute('aria-pressed');
    return;
  }
  const covered = isUrlExcludedForOnPageDownload(current.url, state.prefsDraftExcludedSites);
  btn.hidden = false;
  btn.classList.toggle('is-excluded', covered);
  btn.setAttribute('aria-pressed', covered ? 'true' : 'false');
  btn.textContent = covered ? `✓ ${current.domain} excluded` : `+ Exclude ${current.domain}`;
  btn.title = covered
    ? `${current.domain} is already excluded`
    : `Exclude ${current.domain} from quick download button`;
  btn.disabled = Boolean(el['pref-onpage-dl-btn'] && !el['pref-onpage-dl-btn'].checked);
}

function highlightExcludedRow(index) {
  const listEl = el['pref-excluded-list'];
  if (!listEl || index < 0 || index >= listEl.children.length) return;
  if (excludedHighlightTimer) {
    clearTimeout(excludedHighlightTimer);
    excludedHighlightTimer = null;
  }
  for (const child of listEl.children) {
    child.classList.remove('is-highlighted');
  }
  const row = listEl.children[index];
  row.classList.add('is-highlighted');
  row.scrollIntoView?.({ block: 'nearest' });
  row.querySelector('.pref-excluded-rm')?.focus?.({ preventScroll: true });
  excludedHighlightTimer = setTimeout(() => {
    excludedHighlightTimer = null;
    row.classList.remove('is-highlighted');
  }, 1500);
}

function renderExcludedSitesPrefs() {
  const list = Array.isArray(state.prefsDraftExcludedSites) ? state.prefsDraftExcludedSites : [];
  const enabled = !el['pref-onpage-dl-btn'] || el['pref-onpage-dl-btn'].checked;

  if (el['pref-excluded-count']) {
    el['pref-excluded-count'].textContent = String(list.length);
    el['pref-excluded-count'].title = `${list.length} excluded site${list.length === 1 ? '' : 's'}`;
  }

  const listEl = el['pref-excluded-list'];
  if (listEl) {
    const frag = document.createDocumentFragment();
    for (const pattern of list) {
      const li = document.createElement('li');
      li.className = 'pref-excluded-item';
      li.dataset.pattern = pattern;

      const label = document.createElement('span');
      label.className = 'pref-excluded-pattern';
      label.textContent = pattern;
      label.title = pattern;

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'pref-excluded-rm';
      rmBtn.dataset.pattern = pattern;
      rmBtn.setAttribute('aria-label', `Remove ${pattern}`);
      rmBtn.title = `Remove ${pattern}`;
      rmBtn.textContent = '×';
      rmBtn.disabled = !enabled;

      li.append(label, rmBtn);
      frag.appendChild(li);
    }
    listEl.replaceChildren(frag);
    listEl.hidden = list.length === 0;
  }

  if (el['pref-excluded-empty']) {
    el['pref-excluded-empty'].hidden = list.length > 0;
  }

  renderExcludedCurrentSiteButton();
  syncExcludedSitesDisabledState();
}

function addExcludedSiteToDraft(rawValue, { fromSave = false } = {}) {
  const trimmed = String(rawValue ?? '').trim();
  if (!trimmed) {
    if (fromSave) return { ok: true, added: false };
    setExcludedSitesError('Enter a website domain, path, or /regex/.');
    el['pref-excluded-input']?.focus();
    return { ok: false };
  }

  const normalized = normalizeExcludedSitePattern(trimmed);
  if (!normalized.ok) {
    setExcludedSitesError(normalized.error || 'Invalid website or regex pattern.');
    return { ok: false, error: normalized.error };
  }

  const lower = normalized.pattern.toLowerCase();
  const existingIdx = state.prefsDraftExcludedSites.findIndex((p) => p.toLowerCase() === lower);
  if (existingIdx >= 0) {
    setExcludedSitesError('');
    if (el['pref-excluded-input']) el['pref-excluded-input'].value = '';
    if (!fromSave) {
      highlightExcludedRow(existingIdx);
      showToast(`${state.prefsDraftExcludedSites[existingIdx]} is already excluded`);
    }
    return { ok: true, duplicate: true, pattern: state.prefsDraftExcludedSites[existingIdx] };
  }

  if (state.prefsDraftExcludedSites.length >= MAX_EXCLUDED_SITES) {
    setExcludedSitesError(`Maximum of ${MAX_EXCLUDED_SITES} excluded sites reached.`);
    return { ok: false, error: 'limit_reached' };
  }

  state.prefsDraftExcludedSites = [...state.prefsDraftExcludedSites, normalized.pattern];
  state.prefsExcludedDirty = true;
  setExcludedSitesError('');
  if (el['pref-excluded-input']) el['pref-excluded-input'].value = '';
  renderExcludedSitesPrefs();
  if (el['pref-excluded-list']) {
    el['pref-excluded-list'].scrollTop = el['pref-excluded-list'].scrollHeight;
  }
  return { ok: true, added: true, pattern: normalized.pattern };
}

function syncPrefsModalVisibility() {
  const showSidePanelToggle = state.sidePanelSupported;
  el['pref-sidepanel-card'].hidden = !showSidePanelToggle;
  // Bigger layout is ONLY shown when Display in Side Panel is UNCHECKED (Non-Side-Panel mode)
  const inNonSidePanel = !showSidePanelToggle || !el['pref-sidepanel'].checked;
  el['pref-bigger-card'].hidden = !inNonSidePanel;

  el['pref-dl-fields'].hidden = !el['pref-specify-dl'].checked;
  el['pref-custom-name-row'].hidden = el['pref-filename-mode'].value !== FILENAME_MODES.CUSTOM_NAME;

  const showTarget = el['pref-convert-src'].value !== 'NONE';
  el['pref-to-lbl'].hidden = !showTarget;
  el['pref-convert-dst'].hidden = !showTarget;

  syncExcludedSitesDisabledState();
}

function setPrefsTab(tabName, { focusTab = false } = {}) {
  const isVsc = tabName === 'vsc';
  state.prefsActiveTab = isVsc ? 'vsc' : 'images';
  el['prefs-tab-images'].classList.toggle('is-active', !isVsc);
  el['prefs-tab-images'].setAttribute('aria-selected', !isVsc ? 'true' : 'false');
  el['prefs-tab-images'].tabIndex = !isVsc ? 0 : -1;
  el['prefs-tab-vsc'].classList.toggle('is-active', isVsc);
  el['prefs-tab-vsc'].setAttribute('aria-selected', isVsc ? 'true' : 'false');
  el['prefs-tab-vsc'].tabIndex = isVsc ? 0 : -1;
  el['prefs-panel-images'].hidden = isVsc;
  el['prefs-panel-vsc'].hidden = !isVsc;
  const bodyEl = el['prefs-modal']?.querySelector('.prefs-body');
  if (bodyEl) bodyEl.scrollTop = 0;
  if (focusTab) {
    (isVsc ? el['prefs-tab-vsc'] : el['prefs-tab-images'])?.focus();
  }
}

async function openPrefsModal(initialTab = 'images') {
  closeAllMenus();
  closeDlOptionsPopover();
  if (vscControls?.isQuickPanelOpen?.()) vscControls.closeQuickPanel();
  state.lastFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  state.prefsInitialBigger = Boolean(state.prefs.biggerLayout);
  state.prefsOpen = true;

  const p = state.prefs;
  el['pref-sidepanel'].checked = state.sidePanelSupported && Boolean(p.displayInSidePanel);
  el['pref-bigger'].checked = Boolean(p.biggerLayout);
  el['pref-specify-dl'].checked = p.specifyDownloadOptions !== false;
  el['pref-subfolder'].value = p.subfolder || '';
  el['pref-filename-mode'].value = p.fileNameMode || DEFAULT_PREFS.fileNameMode;
  el['pref-custom-name'].value = p.customName ?? DEFAULT_PREFS.customName;
  el['pref-convert-src'].value = p.convertSource || DEFAULT_PREFS.convertSource;
  el['pref-convert-dst'].value = p.convertTarget || DEFAULT_PREFS.convertTarget;
  el['pref-quality'].value = String(p.quality || 92);
  el['pref-quality-val'].textContent = `${p.quality || 92}%`;
  el['pref-svg-scale'].value = String(p.svgScale || 2);
  el['pref-max-edge'].value = String(p.maxEdge || 0);
  el['pref-prefer-non-webp'].checked = Boolean(p.preferNonWebp);
  if (el['pref-onpage-dl-btn']) el['pref-onpage-dl-btn'].checked = p.showOnPageDownloadButton !== false;
  state.prefsDraftExcludedSites = Array.isArray(p.onPageDownloadExcludedSites)
    ? [...p.onPageDownloadExcludedSites]
    : [...DEFAULT_ONPAGE_EXCLUDED_SITES];
  state.prefsExcludedDirty = false;
  state.prefsOnPageToggleDirty = false;
  if (el['pref-excluded-input']) el['pref-excluded-input'].value = '';
  setExcludedSitesError('');
  renderExcludedSitesPrefs();
  el['pref-skip-many-warn'].checked = Boolean(p.skipManyWarn);
  el['pref-all-frames'].checked = Boolean(p.allFrames);
  if (el['pref-check-updates']) el['pref-check-updates'].checked = p.checkForUpdates !== false;
  const ver = getExtensionVersion();
  const incogCtx = Boolean(state.sourceIncognito || chrome.extension?.inIncognitoContext);
  if (incogCtx) {
    updatePrefsUpdateStatusText(`v${ver} · Disabled in Incognito`);
  } else if (state.availableUpdate?.updateAvailable) {
    updatePrefsUpdateStatusText(`v${ver} → v${state.availableUpdate.latestVersion} available`);
  } else {
    updatePrefsUpdateStatusText(`v${ver}`);
  }
  renderUpdateBanner();

  syncPrefsModalVisibility();
  setPrefsTab(initialTab === 'vsc' ? 'vsc' : 'images');
  await Promise.all([
    refreshHotkeyButton(),
    refreshTargetTabUrlForPrefs(),
    vscControls?.loadVideoSettingsIntoPrefsModal?.().catch(() => {}),
  ]);
  if (!state.prefsOpen) return;
  renderExcludedCurrentSiteButton();
  el['prefs-modal'].hidden = false;
  el['prefs-save-btn']?.focus();
}

function closePrefsModal({ revertBigger = true } = {}) {
  state.prefsOpen = false;
  if (excludedHighlightTimer) {
    clearTimeout(excludedHighlightTimer);
    excludedHighlightTimer = null;
  }
  state.prefsDraftExcludedSites = Array.isArray(state.prefs.onPageDownloadExcludedSites)
    ? [...state.prefs.onPageDownloadExcludedSites]
    : [...DEFAULT_ONPAGE_EXCLUDED_SITES];
  state.prefsExcludedDirty = false;
  state.prefsOnPageToggleDirty = false;
  if (el['pref-excluded-input']) el['pref-excluded-input'].value = '';
  setExcludedSitesError('');
  el['prefs-modal'].hidden = true;
  if (revertBigger && (state.viewMode === 'popup' || state.viewMode === 'window')) {
    state.prefs.biggerLayout = state.prefsInitialBigger;
    applyViewModeClasses();
    resizeDetachedPopupWindow(state.prefs.biggerLayout);
  }
  if (state.lastFocusedEl && state.lastFocusedEl.isConnected) {
    try { state.lastFocusedEl.focus(); } catch { /* ignore */ }
  }
  state.lastFocusedEl = null;
}

async function savePreferencesAndApply() {
  // Synchronously validate pending Excluded Site input first (fail-closed, preserves Side Panel user gesture)
  const onPageEnabled = !el['pref-onpage-dl-btn'] || el['pref-onpage-dl-btn'].checked;
  const pendingExcluded = el['pref-excluded-input'] ? el['pref-excluded-input'].value.trim() : '';
  if (onPageEnabled && pendingExcluded) {
    const addRes = addExcludedSiteToDraft(pendingExcluded, { fromSave: true });
    if (!addRes.ok) {
      setPrefsTab('images');
      el['pref-excluded-input']?.focus();
      el['pref-excluded-input']?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
  }

  // Synchronously validate Video Speed settings first (fail-closed, preserves Side Panel user gesture)
  const vscValidation = vscControls
    ? vscControls.validateVideoSettingsFromPrefsModal()
    : { ok: true, payload: null };
  if (!vscValidation.ok) {
    setPrefsTab('vsc');
    showToast(vscValidation.error || 'Invalid Video Speed setting');
    return;
  }

  const prevDisplayMode = Boolean(state.prefs.displayInSidePanel);
  const prevAllFrames = Boolean(state.prefs.allFrames);
  const prevPreferNonWebp = Boolean(state.prefs.preferNonWebp);
  const prevCheckUpdates = state.prefs.checkForUpdates !== false;

  const nextSidePanel = state.sidePanelSupported && el['pref-sidepanel'].checked;
  const specifyDl = el['pref-specify-dl'].checked;

  state.prefs.displayInSidePanel = nextSidePanel;
  state.prefs.biggerLayout = el['pref-bigger'].checked;
  state.prefs.specifyDownloadOptions = specifyDl;
  if (specifyDl) {
    state.prefs.subfolder = el['pref-subfolder'].value.trim();
    state.prefs.fileNameMode = el['pref-filename-mode'].value;
    state.prefs.customName = el['pref-custom-name'].value.trim();
    state.prefs.convertSource = el['pref-convert-src'].value;
    state.prefs.convertTarget = el['pref-convert-dst'].value;
    state.prefs.quality = parseInt(el['pref-quality'].value, 10) || 92;
    state.prefs.svgScale = parseInt(el['pref-svg-scale'].value, 10) || 2;
    state.prefs.maxEdge = parseInt(el['pref-max-edge'].value, 10) || 0;
    state.prefs.preferNonWebp = el['pref-prefer-non-webp'].checked;
  } else {
    state.prefs.subfolder = '';
    state.prefs.fileNameMode = FILENAME_MODES.ORIGINAL_FILE_NAME;
    state.prefs.customName = '';
    state.prefs.convertSource = 'NONE';
    state.prefs.downloadAsZip = false;
    state.prefs.preferNonWebp = false;
  }
  if (el['pref-onpage-dl-btn']) state.prefs.showOnPageDownloadButton = el['pref-onpage-dl-btn'].checked;
  state.prefs.onPageDownloadExcludedSites = normalizeExcludedSitesList(state.prefsDraftExcludedSites);
  state.prefsExcludedDirty = false;
  state.prefsOnPageToggleDirty = false;
  state.prefs.skipManyWarn = el['pref-skip-many-warn'].checked;
  state.prefs.allFrames = el['pref-all-frames'].checked;
  if (el['pref-check-updates']) {
    state.prefs.checkForUpdates = el['pref-check-updates'].checked;
  }
  renderUpdateBanner();
  if (!prevCheckUpdates && state.prefs.checkForUpdates) {
    runExtensionUpdateCheck({ force: false }).catch(() => {});
  }

  const persistPromise = savePrefs();
  const vscPersistPromise =
    vscControls && vscValidation.payload
      ? vscControls.commitVideoSettingsPayload(vscValidation.payload)
      : Promise.resolve({ ok: true });

  applyViewModeClasses();
  resizeDetachedPopupWindow(state.prefs.biggerLayout);
  updateHeaderSelectionState();

  const modeChanged = prevDisplayMode !== nextSidePanel;

  // Switching Popup/Window -> Side Panel: invoke action/sidePanel APIs synchronously BEFORE awaiting storage!
  // Never auto-close Full Tab mode (preserves Deep Scan / captured regions / active session).
  if (
    modeChanged &&
    nextSidePanel &&
    state.sidePanelSupported &&
    state.targetWindowId >= 0 &&
    (state.viewMode === 'popup' || state.viewMode === 'window')
  ) {
    try {
      chrome.action?.setPopup?.({ popup: '' })?.catch?.(() => {});
      chrome.sidePanel?.setOptions?.({ path: 'ui/images/images.html?mode=sidePanel', enabled: true })?.catch?.(() => {});
      chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true })?.catch?.(() => {});
      const openPromise = chrome.sidePanel?.open?.({ windowId: state.targetWindowId });
      const [, vscSaved] = await Promise.all([persistPromise, vscPersistPromise, openPromise]);
      if (vscSaved && !vscSaved.ok) {
        setPrefsTab('vsc');
        showToast(vscSaved.error || 'Failed to save video speed settings');
        return;
      }
      window.close();
      return;
    } catch { /* fall back below */ }
  }

  const [, vscSaved] = await Promise.all([persistPromise, vscPersistPromise]);
  if (vscSaved && !vscSaved.ok) {
    setPrefsTab('vsc');
    showToast(vscSaved.error || 'Failed to save video speed settings');
    return;
  }

  closePrefsModal({ revertBigger: false });

  if (modeChanged && !nextSidePanel && state.viewMode === 'sidePanel') {
    await sendBg({
      type: 'VSC_IMAGE_SET_DISPLAY_MODE',
      displayInSidePanel: false,
      tabId: state.targetTabId,
      reopenCompact: true,
      biggerLayout: Boolean(state.prefs.biggerLayout),
    });
    window.close();
    return;
  }

  if (modeChanged) {
    await sendBg({
      type: 'VSC_IMAGE_SET_DISPLAY_MODE',
      displayInSidePanel: nextSidePanel,
      tabId: state.targetTabId,
      reopenCompact: false,
    });
  }

  if (prevPreferNonWebp !== state.prefs.preferNonWebp && !state.sourceIncognito && state.pageOrigin) {
    await sendBg({
      type: 'VSC_IMAGE_SET_REFERER_RULE',
      tabId: state.targetTabId,
      origin: state.pageOrigin,
      preferNonWebp: Boolean(state.prefs.preferNonWebp),
    });
  }

  if (prevAllFrames !== state.prefs.allFrames || prevPreferNonWebp !== state.prefs.preferNonWebp) {
    await runScan({ preserveSelection: true });
  }
  showToast('Preferences saved');
}

// --- Offline HTML Visual Board & External Tabs ---
async function exportOfflineHtmlBoard() {
  closeAllMenus();
  const sourceItems = getSelectedItemsInOrder();
  const list = sourceItems.length > 0 ? sourceItems : state.filteredItems;
  const { html, count } = buildOfflineHtmlBoard(list, {
    pageDomain: state.pageDomain,
    pageUrl: state.pageUrl,
    incognito: state.sourceIncognito,
  });
  if (count === 0) {
    showToast('No exportable images available');
    return;
  }
  const bytes = new TextEncoder().encode(html);
  const stamp = new Date().toISOString().slice(0, 10);
  const domainPrefix = state.sourceIncognito ? 'incognito' : (state.pageDomain || 'page');
  const name = sanitizeFileName(`${domainPrefix}_board_${stamp}.html`, 'image_board.html', 120);
  try {
    await triggerBlobDownload(bytes, 'text/html;charset=utf-8', name, 'image_board.html');
    showToast(`Exported ${name} (${count} images)`);
  } catch (err) {
    showToast(`Board export failed: ${err?.message || 'Error'}`);
  }
}

async function openExternalUrl(url, forceActive = null) {
  if (!isSafeHttpUrl(url)) {
    showToast('Only http/https URLs can be opened in a new tab.');
    return;
  }
  // In Popup mode open in background (active: false) so the popup stays open; foreground in Side Panel / Tab
  const active = forceActive !== null ? Boolean(forceActive) : state.viewMode !== 'popup';
  const res = await sendBg({
    type: 'VSC_IMAGE_OPEN_EXTERNAL_TAB',
    url,
    tabId: state.targetTabId,
    active,
  });
  if (!res?.ok) {
    showToast(res?.error || 'Could not open image tab');
  }
}

async function openAllowedChromeUrl(chromeUrl) {
  await sendBg({ type: 'VSC_IMAGE_OPEN_CHROME_URL', url: chromeUrl });
}

// --- Image Studio Lightbox & Color Palette ---
function getStudioCurrentItem() {
  if (!state.filteredItems.length) return null;
  const idx = Math.max(0, Math.min(state.filteredItems.length - 1, state.studioIndex));
  state.studioIndex = idx;
  return state.filteredItems[idx];
}

function openStudioAt(index = 0, triggerEl = null) {
  closeAllMenus();
  if (state.filteredItems.length === 0) {
    showToast('No visible images to open in Studio');
    return;
  }
  state.lastFocusedEl = triggerEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  state.studioOpen = true;
  state.studioIndex = Math.max(0, Math.min(state.filteredItems.length - 1, index));
  el['studio-modal'].hidden = false;
  renderStudio();
  el['studio-close-btn']?.focus();
}

function closeStudio() {
  state.paletteRunId++;
  if (paletteDebounceTimer) {
    clearTimeout(paletteDebounceTimer);
    paletteDebounceTimer = null;
  }
  state.studioOpen = false;
  el['studio-modal'].hidden = true;
  // Release decoded full-res preview and filmstrip GPU/RAM textures immediately on close
  el['studio-preview-img']?.removeAttribute('src');
  el['studio-filmstrip']?.replaceChildren();
  if (state.lastFocusedEl && state.lastFocusedEl.isConnected) {
    try { state.lastFocusedEl.focus(); } catch { /* ignore */ }
  }
  state.lastFocusedEl = null;
}

function renderStudioFilmstrip() {
  const strip = el['studio-filmstrip'];
  const items = state.filteredItems;
  const start = Math.max(0, state.studioIndex - 15);
  const end = Math.min(items.length, start + 31);
  const frag = document.createDocumentFragment();

  for (let i = start; i < end; i++) {
    const it = items[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `film-thumb${i === state.studioIndex ? ' is-active' : ''}`;
    btn.title = it.fileNameStem;
    btn.setAttribute('aria-label', `Preview ${it.fileNameStem} (${i + 1} of ${items.length})`);
    if (i === state.studioIndex) btn.setAttribute('aria-current', 'true');
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    const dispSrc = getPreviewDisplaySrc(it);
    if (dispSrc) img.src = dispSrc;
    img.alt = '';
    btn.appendChild(img);
    btn.addEventListener('click', () => {
      state.studioIndex = i;
      renderStudio();
    });
    frag.appendChild(btn);
  }
  strip.replaceChildren(frag);
  strip.querySelector('.film-thumb.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function renderStudioMeta(item) {
  const dl = el['studio-meta-list'];
  const aspect =
    item.width > 0 && item.height > 0 ? `${(item.width / item.height).toFixed(2)}:1 (${item.orientation})` : 'Unknown';
  const rows = [
    ['Resolution', item.width > 0 && item.height > 0 ? `${item.width} × ${item.height} px` : 'Unknown'],
    ['Aspect', aspect],
    ['Format', item.format || 'Unknown'],
    ['File Size', formatBytes(item.fileSize) || '—'],
    ['Source', item.sourceType || 'img'],
    ['Alt Text', item.alt || '—'],
    ['URL', item.src.startsWith('data:') ? `data: (${formatBytes(item.src.length)})` : item.src],
  ];
  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    frag.append(dt, dd);
  }
  dl.replaceChildren(frag);
}

function renderPaletteSwatches(paletteEl, sorted) {
  state.studioPalette = sorted;
  const frag = document.createDocumentFragment();
  for (const hex of sorted) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch-btn';
    btn.title = `Copy ${hex}`;
    const dot = document.createElement('span');
    dot.className = 'swatch-dot';
    dot.style.backgroundColor = hex;
    btn.append(dot, document.createTextNode(hex));
    btn.addEventListener('click', () => copyText(hex, `Copied ${hex}`));
    frag.appendChild(btn);
  }
  paletteEl.replaceChildren(frag);
}

async function extractDominantPalette(item, runId) {
  const paletteEl = el['studio-palette'];
  paletteEl.replaceChildren();
  state.studioPalette = [];

  if (Array.isArray(item._palette) && item._palette.length > 0) {
    renderPaletteSwatches(paletteEl, item._palette);
    return;
  }

  let tempUrl = '';
  let canvas = null;
  try {
    // Reuse already-fetched preview blob URL when available; never auto-enable cross-site allowAuthRetry on passive Studio open
    let decodeUrl = previewBlobUrls.get(item.src) || '';
    if (!decodeUrl) {
      const raw = await fetchItemRawBytes(item, { allowAuthRetry: false });
      if (runId !== state.paletteRunId) return;
      let sourceBlob;
      if (raw.detectedFormat === 'SVG') {
        const prep = prepareSvgForRasterization(raw.bytes, item.width, item.height, 1);
        sourceBlob = prep.svgBlob;
      } else {
        sourceBlob = new Blob([raw.bytes], { type: raw.contentType || 'application/octet-stream' });
      }
      tempUrl = URL.createObjectURL(sourceBlob);
      decodeUrl = tempUrl;
    }
    const img = await loadImageWithTimeout(decodeUrl, 6000);
    if (runId !== state.paletteRunId) return;
    if (img.naturalWidth > 0 && img.naturalHeight > 0 && !item.dimsExact) {
      applyExactMetadataToItem(item, { width: img.naturalWidth, height: img.naturalHeight });
    }
    const w = Math.max(1, Math.min(96, img.naturalWidth || 64));
    const h = Math.max(1, Math.min(96, img.naturalHeight || 64));
    canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;

    const buckets = new Map();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 140) continue;
      const r = Math.min(255, Math.round(data[i] / 24) * 24);
      const g = Math.min(255, Math.round(data[i + 1] / 24) * 24);
      const b = Math.min(255, Math.round(data[i + 2] / 24) * 24);
      const key = (r << 16) | (g << 8) | b;
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }
    const sorted = Array.from(buckets.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 9)
      .map(([rgb]) => {
        const hex = `#${((rgb >>> 16) & 0xff).toString(16).padStart(2, '0')}${((rgb >>> 8) & 0xff)
          .toString(16)
          .padStart(2, '0')}${(rgb & 0xff).toString(16).padStart(2, '0')}`;
        return hex.toUpperCase();
      });

    if (runId !== state.paletteRunId) return;
    item._palette = sorted;
    renderPaletteSwatches(paletteEl, sorted);
  } catch {
    if (runId !== state.paletteRunId) return;
    const msg = document.createElement('span');
    msg.className = 'pref-note';
    msg.textContent = 'Palette unavailable';
    paletteEl.replaceChildren(msg);
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    if (tempUrl) {
      try { URL.revokeObjectURL(tempUrl); } catch { /* ignore */ }
    }
  }
}

function renderStudio() {
  const item = getStudioCurrentItem();
  if (!item) {
    closeStudio();
    return;
  }
  const pRun = ++state.paletteRunId;
  el['studio-title'].textContent = item.fileNameStem;
  el['studio-counter'].textContent = `${state.studioIndex + 1} / ${state.filteredItems.length}`;
  el['studio-dims-pill'].textContent =
    item.width > 0 && item.height > 0 ? `${item.width}×${item.height}` : '?×?';
  el['studio-fmt-pill'].textContent = item.format || 'IMG';
  const isStudioSel = state.selectedSrcs.has(item.src);
  el['studio-select-btn'].textContent = isStudioSel ? '✓ Selected' : 'Select';
  el['studio-select-btn'].setAttribute('aria-pressed', isStudioSel ? 'true' : 'false');
  el['studio-open-tab'].disabled = !isSafeHttpUrl(item.src);

  const studioSrc = getPreviewDisplaySrc(item);
  if (studioSrc) {
    el['studio-preview-img'].src = studioSrc;
  } else {
    el['studio-preview-img'].removeAttribute('src');
    if (state.sourceIncognito && isSafeHttpUrl(item.src)) {
      ensureBlobPreview(item, state.scanRunId).then((blobUrl) => {
        if (state.studioOpen && getStudioCurrentItem()?.src === item.src && blobUrl && state.paletteRunId === pRun) {
          el['studio-preview-img'].src = blobUrl;
        }
      });
    }
  }
  el['studio-preview-img'].alt = item.alt || item.fileNameStem;

  renderStudioFilmstrip();
  renderStudioMeta(item);
  if (paletteDebounceTimer) {
    clearTimeout(paletteDebounceTimer);
    paletteDebounceTimer = null;
  }
  if (Array.isArray(item._palette) && item._palette.length > 0) {
    renderPaletteSwatches(el['studio-palette'], item._palette);
  } else {
    el['studio-palette'].replaceChildren();
    state.studioPalette = [];
    paletteDebounceTimer = setTimeout(() => {
      paletteDebounceTimer = null;
      if (state.studioOpen && state.paletteRunId === pRun) {
        extractDominantPalette(item, pRun);
      }
    }, 120);
  }
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg || 'Copied to clipboard');
  } catch {
    showToast('Clipboard permission denied');
  }
}

async function copyCurrentStudioPng() {
  const item = getStudioCurrentItem();
  if (!item) return;
  try {
    const payload = await prepareImagePayload(item, 'png', { convertSource: 'ALL', maxEdge: 0, allowAuthRetry: true });
    const blob = new Blob([payload.bytes], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    showToast('Copied PNG image to clipboard');
  } catch (err) {
    showToast(`Copy PNG failed: ${err?.message || 'Clipboard unavailable'}`);
  }
}

// --- Event Wiring ---
function bindEvents() {
  el['rescan-btn'].addEventListener('click', async () => {
    if (state.viewMode === 'sidePanel' && state.targetTabId < 0 && chrome.tabs?.query) {
      try {
        const queryOpts = state.targetWindowId >= 0 ? { active: true, windowId: state.targetWindowId } : { active: true, currentWindow: true };
        const tabs = await chrome.tabs.query(queryOpts);
        const activeTab = (tabs || []).find((t) => t.url && /^https?:\/\//i.test(t.url));
        if (activeTab?.id >= 0) {
          state.targetTabId = activeTab.id;
          reconnectCleanupPort();
        }
      } catch { /* ignore */ }
    }
    runScan({ preserveSelection: false });
  });
  el['stop-scan-btn'].addEventListener('click', cancelDeepScan);
  el['capture-area-btn'].addEventListener('click', runRegionCapture);
  el['open-prefs-btn'].addEventListener('click', () => openPrefsModal('images'));
  el['update-banner-open']?.addEventListener('click', () => {
    openUpdateReleasePage(state.availableUpdate?.releaseUrl);
  });
  el['pref-open-update']?.addEventListener('click', () => {
    openUpdateReleasePage(state.availableUpdate?.releaseUrl);
  });
  el['update-banner-dismiss']?.addEventListener('click', () => {
    const hadFocusInside = Boolean(el['update-banner']?.contains(document.activeElement));
    if (state.availableUpdate?.latestVersion) {
      state.prefs.dismissedUpdateVersion = state.availableUpdate.latestVersion;
      savePrefs();
    }
    renderUpdateBanner();
    if (hadFocusInside) {
      (el['rescan-btn'] || el['open-prefs-btn'])?.focus();
    }
  });
  el['pref-check-updates-now']?.addEventListener('click', () => {
    runExtensionUpdateCheck({ force: true }).catch(() => {});
  });
  el['prefs-tab-images'].addEventListener('click', () => setPrefsTab('images'));
  el['prefs-tab-vsc'].addEventListener('click', () => setPrefsTab('vsc'));
  el['prefs-modal']?.querySelector('.prefs-tabs')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
      ev.preventDefault();
      setPrefsTab(state.prefsActiveTab === 'images' ? 'vsc' : 'images', { focusTab: true });
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      setPrefsTab('images', { focusTab: true });
    } else if (ev.key === 'End') {
      ev.preventDefault();
      setPrefsTab('vsc', { focusTab: true });
    }
  });

  el['cols-toggle-btn'].addEventListener('click', () => {
    state.prefs.twoCols = true;
    state.prefs.denseGrid = !state.prefs.denseGrid;
    applyViewModeClasses();
    savePrefs();
  });

  el['select-all-btn'].addEventListener('click', () => {
    const visibleCount = state.filteredItems.length;
    const visibleSelected = state.filteredItems.filter((it) => state.selectedSrcs.has(it.src)).length;
    const shouldSelect = visibleSelected < visibleCount;
    for (const it of state.filteredItems) {
      if (shouldSelect) state.selectedSrcs.add(it.src);
      else state.selectedSrcs.delete(it.src);
      const refs = cardCache.get(it.src);
      if (refs) {
        refs.card.classList.toggle('is-selected', shouldSelect);
        refs.cb.checked = shouldSelect;
      }
    }
    updateHeaderSelectionState();
    syncPageHighlights();
  });

  el['download-btn'].addEventListener('click', startBatchDownloadFlow);
  el['dl-options-toggle'].addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (el['dl-options-backdrop'].hidden) openDlOptionsPopover();
    else closeDlOptionsPopover();
  });

  // Download options popover events
  el['dl-options-backdrop'].addEventListener('click', (ev) => {
    if (ev.target === el['dl-options-backdrop']) closeDlOptionsPopover();
  });
  el['dlpop-filename-mode'].addEventListener('change', () => {
    el['dlpop-custom-row'].hidden = el['dlpop-filename-mode'].value !== FILENAME_MODES.CUSTOM_NAME;
    el['dlpop-sys-hint'].hidden = el['dlpop-filename-mode'].value !== FILENAME_MODES.SYSTEM_NAME;
  });
  el['dlpop-convert-src'].addEventListener('change', () => {
    const show = el['dlpop-convert-src'].value !== 'NONE';
    el['dlpop-to-lbl'].hidden = !show;
    el['dlpop-convert-dst'].hidden = !show;
  });
  el['dlpop-save-btn'].addEventListener('click', () => {
    state.prefs.specifyDownloadOptions = true;
    state.prefs.subfolder = el['dlpop-subfolder'].value.trim();
    state.prefs.fileNameMode = el['dlpop-filename-mode'].value;
    state.prefs.customName = el['dlpop-custom-name'].value.trim();
    state.prefs.convertSource = el['dlpop-convert-src'].value;
    state.prefs.convertTarget = el['dlpop-convert-dst'].value;
    state.prefs.downloadAsZip = el['dlpop-zip'].checked;
    savePrefs();
    updateHeaderSelectionState();
    closeDlOptionsPopover();
    showToast('Download options saved');
  });

  // Filter bar dropdown triggers
  for (const [tabId, menuId] of [
    ['tab-size', 'menu-size'],
    ['tab-type', 'menu-type'],
    ['tab-layout', 'menu-layout'],
    ['tab-url', 'menu-url'],
    ['tab-sort', 'menu-sort'],
  ]) {
    el[tabId].addEventListener('click', (ev) => {
      ev.stopPropagation();
      togglePopoverMenu(tabId, menuId);
    });
  }

  document.addEventListener('click', (ev) => {
    if (state.openMenuId && !ev.target.closest('.filter-tab-wrap')) {
      closeAllMenus();
    }
    if (!ev.target.closest('.card-dl-wrap')) {
      closeAllCardDlMenus();
    }
  });
  el['gallery-scroll'].addEventListener(
    'scroll',
    () => {
      if (!openCardDlWrap) return;
      const focusedInside = Boolean(openCardDlWrap.querySelector('.card-dl-menu')?.contains(document.activeElement));
      closeAllCardDlMenus({ restoreFocus: focusedInside });
    },
    { passive: true }
  );

  // Size popover interactions
  el['menu-size'].addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-preset]');
    if (!btn) return;
    state.prefs.resPreset = btn.dataset.preset;
    state.prefs.minWidth = 0;
    state.prefs.maxWidth = 0;
    state.prefs.minHeight = 0;
    state.prefs.maxHeight = 0;
    clearSelectionOnFilterChange();
    if (state.prefs.saveSize) savePrefs();
    closeAllMenus();
    renderGallery();
  });

  for (const [inputId, prop] of [
    ['min-width-input', 'minWidth'],
    ['min-height-input', 'minHeight'],
    ['max-width-input', 'maxWidth'],
    ['max-height-input', 'maxHeight'],
  ]) {
    el[inputId].addEventListener('input', () => {
      const val = Math.max(0, parseInt(el[inputId].value, 10) || 0);
      state.prefs[prop] = val;
      if (val > 0) state.prefs.resPreset = 'any';
      clearSelectionOnFilterChange();
      if (state.prefs.saveSize) savePrefs();
      scheduleRender(80);
    });
  }

  el['toggle-save-size'].addEventListener('click', () => {
    state.prefs.saveSize = !state.prefs.saveSize;
    savePrefs();
    syncFilterControlsFromPrefs();
  });
  el['toggle-include-unknown'].addEventListener('click', () => {
    state.prefs.includeUnknown = !state.prefs.includeUnknown;
    savePrefs();
    renderGallery();
  });

  // Type popover interactions
  el['menu-type'].addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-format]');
    if (!btn) return;
    const fmt = btn.dataset.format;
    if (fmt === 'ALL') {
      state.prefs.formats = [];
    } else {
      const set = new Set(state.prefs.formats);
      if (set.has(fmt)) set.delete(fmt);
      else set.add(fmt);
      state.prefs.formats = Array.from(set);
    }
    clearSelectionOnFilterChange();
    renderGallery();
  });

  // Layout popover interactions
  el['menu-layout'].addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-layout]');
    if (!btn) return;
    state.prefs.orientation = btn.dataset.layout;
    clearSelectionOnFilterChange();
    closeAllMenus();
    renderGallery();
  });
  el['toggle-smart-filter'].addEventListener('click', () => {
    state.prefs.smartFilter = !state.prefs.smartFilter;
    clearSelectionOnFilterChange();
    renderGallery();
  });
  el['toggle-hires'].addEventListener('click', () => {
    state.prefs.includeHighResUpgrades = !state.prefs.includeHighResUpgrades;
    savePrefs();
    closeAllMenus();
    runScan({ preserveSelection: false });
  });
  el['toggle-highlight'].addEventListener('click', () => {
    state.prefs.highlightSelectedOnPage = !state.prefs.highlightSelectedOnPage;
    savePrefs();
    syncFilterControlsFromPrefs();
    syncPageHighlights();
  });

  // URL search & tools popover
  el['search-input'].addEventListener('input', () => {
    state.prefs.search = el['search-input'].value;
    clearSelectionOnFilterChange();
    scheduleRender(120);
  });
  el['deep-scan-btn'].addEventListener('click', runDeepScan);
  el['open-studio-btn'].addEventListener('click', () => openStudioAt(0, el['tab-url']));
  el['export-board-btn'].addEventListener('click', exportOfflineHtmlBoard);
  el['popout-tab-btn'].addEventListener('click', async () => {
    closeAllMenus();
    await sendBg({ type: 'VSC_IMAGE_OPEN_GALLERY', tabId: state.targetTabId, mode: 'tab' });
    if (state.viewMode === 'popup') window.close();
  });

  el['clear-filters-btn'].addEventListener('click', () => {
    resetFiltersState();
    clearSelectionOnFilterChange();
    renderGallery();
  });

  // Sort popover
  el['menu-sort'].addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-sort]');
    if (!btn) return;
    state.prefs.sort = btn.dataset.sort;
    savePrefs();
    closeAllMenus();
    renderGallery();
  });

  // Preferences Modal events
  el['prefs-modal'].addEventListener('click', (ev) => {
    if (ev.target === el['prefs-modal']) closePrefsModal({ revertBigger: true });
  });
  el['pref-sidepanel'].addEventListener('change', syncPrefsModalVisibility);
  el['pref-bigger'].addEventListener('change', () => {
    if (state.viewMode === 'popup' || state.viewMode === 'window') {
      state.prefs.biggerLayout = el['pref-bigger'].checked;
      applyViewModeClasses();
      resizeDetachedPopupWindow(state.prefs.biggerLayout);
    }
  });
  el['pref-specify-dl'].addEventListener('change', syncPrefsModalVisibility);
  el['pref-filename-mode'].addEventListener('change', syncPrefsModalVisibility);
  el['pref-convert-src'].addEventListener('change', syncPrefsModalVisibility);
  el['pref-quality'].addEventListener('input', () => {
    el['pref-quality-val'].textContent = `${el['pref-quality'].value}%`;
  });
  el['pref-onpage-dl-btn']?.addEventListener('change', () => {
    state.prefsOnPageToggleDirty = true;
    syncPrefsModalVisibility();
  });
  el['pref-excluded-input']?.addEventListener('input', () => {
    setExcludedSitesError('');
  });
  el['pref-excluded-input']?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      addExcludedSiteToDraft(el['pref-excluded-input'].value);
    }
  });
  el['pref-excluded-add-btn']?.addEventListener('click', () => {
    addExcludedSiteToDraft(el['pref-excluded-input']?.value || '');
  });
  el['pref-exclude-current-btn']?.addEventListener('click', () => {
    const current = getCurrentExcludableSite();
    if (!current) return;
    if (isUrlExcludedForOnPageDownload(current.url, state.prefsDraftExcludedSites)) {
      setExcludedSitesError('');
      let matchIdx = state.prefsDraftExcludedSites.findIndex(
        (p) => p.toLowerCase() === current.domain.toLowerCase()
      );
      if (matchIdx < 0) {
        matchIdx = state.prefsDraftExcludedSites.findIndex((p) =>
          isUrlExcludedForOnPageDownload(current.url, [p])
        );
      }
      if (matchIdx >= 0) highlightExcludedRow(matchIdx);
      showToast(`${current.domain} is already excluded`);
      return;
    }
    addExcludedSiteToDraft(current.domain);
  });
  el['pref-excluded-reset-btn']?.addEventListener('click', () => {
    state.prefsDraftExcludedSites = [...DEFAULT_ONPAGE_EXCLUDED_SITES];
    state.prefsExcludedDirty = true;
    setExcludedSitesError('');
    renderExcludedSitesPrefs();
    showToast('Restored default excluded sites');
  });
  el['pref-excluded-list']?.addEventListener('click', (ev) => {
    const rmBtn = ev.target instanceof Element ? ev.target.closest('.pref-excluded-rm') : null;
    if (!rmBtn || rmBtn.disabled) return;
    const pattern = rmBtn.dataset.pattern;
    if (!pattern) return;
    const idx = state.prefsDraftExcludedSites.indexOf(pattern);
    if (idx < 0) return;
    const hadFocus = document.activeElement === rmBtn;
    state.prefsDraftExcludedSites = state.prefsDraftExcludedSites.filter((_, i) => i !== idx);
    state.prefsExcludedDirty = true;
    setExcludedSitesError('');
    renderExcludedSitesPrefs();
    if (hadFocus) {
      const nextBtns = el['pref-excluded-list']?.querySelectorAll('.pref-excluded-rm');
      if (nextBtns && nextBtns.length > 0) {
        const nextIdx = Math.min(idx, nextBtns.length - 1);
        nextBtns[nextIdx]?.focus?.({ preventScroll: true });
      } else {
        el['pref-excluded-input']?.focus?.({ preventScroll: true });
      }
    }
  });
  el['open-dl-settings-btn'].addEventListener('click', () => openAllowedChromeUrl('chrome://settings/downloads'));
  el['dl-modal-settings-btn'].addEventListener('click', () => openAllowedChromeUrl('chrome://settings/downloads'));
  el['pref-hotkey-btn'].addEventListener('click', () => {
    openAllowedChromeUrl('chrome://extensions/shortcuts');
  });
  el['prefs-cancel-btn'].addEventListener('click', () => closePrefsModal({ revertBigger: true }));
  el['prefs-save-btn'].addEventListener('click', savePreferencesAndApply);

  // Studio controls
  el['studio-close-btn'].addEventListener('click', closeStudio);
  el['studio-modal'].addEventListener('click', (ev) => {
    if (ev.target === el['studio-modal']) closeStudio();
  });
  el['studio-prev-btn'].addEventListener('click', () => {
    if (!state.filteredItems.length) return;
    state.studioIndex = (state.studioIndex - 1 + state.filteredItems.length) % state.filteredItems.length;
    renderStudio();
  });
  el['studio-next-btn'].addEventListener('click', () => {
    if (!state.filteredItems.length) return;
    state.studioIndex = (state.studioIndex + 1) % state.filteredItems.length;
    renderStudio();
  });
  el['studio-select-btn'].addEventListener('click', () => {
    const it = getStudioCurrentItem();
    if (!it) return;
    const nextSel = !state.selectedSrcs.has(it.src);
    toggleSelection(it.src, nextSel);
    el['studio-select-btn'].textContent = nextSel ? '✓ Selected' : 'Select';
    el['studio-select-btn'].setAttribute('aria-pressed', nextSel ? 'true' : 'false');
    const cardRef = cardCache.get(it.src);
    if (cardRef) {
      cardRef.card.classList.toggle('is-selected', nextSel);
      cardRef.cb.checked = nextSel;
    }
  });
  el['studio-dl-orig'].addEventListener('click', () => {
    const it = getStudioCurrentItem();
    if (it) downloadSingleItem(it, 'original');
  });
  el['studio-dl-png'].addEventListener('click', () => {
    const it = getStudioCurrentItem();
    if (it) downloadSingleItem(it, 'png');
  });
  el['studio-dl-jpg'].addEventListener('click', () => {
    const it = getStudioCurrentItem();
    if (it) downloadSingleItem(it, 'jpg');
  });
  el['studio-dl-webp'].addEventListener('click', () => {
    const it = getStudioCurrentItem();
    if (it) downloadSingleItem(it, 'webp');
  });
  el['studio-copy-png'].addEventListener('click', copyCurrentStudioPng);
  el['studio-open-tab'].addEventListener('click', () => {
    const it = getStudioCurrentItem();
    if (it) openExternalUrl(it.src);
  });
  el['studio-copy-palette'].addEventListener('click', () => {
    if (!state.studioPalette.length) return;
    const css = `:root {\n${state.studioPalette.map((hex, i) => `  --palette-${i + 1}: ${hex};`).join('\n')}\n}`;
    copyText(css, 'Copied CSS :root palette');
  });
  el['studio-copy-url'].addEventListener('click', () => {
    const it = getStudioCurrentItem();
    if (it) copyText(it.src, 'Copied image URL');
  });
  el['studio-copy-html'].addEventListener('click', () => {
    const it = getStudioCurrentItem();
    if (!it) return;
    const html = `<img src="${escapeHtml(it.src)}" alt="${escapeHtml(it.alt || it.fileNameStem)}"${it.width ? ` width="${it.width}"` : ''}${it.height ? ` height="${it.height}"` : ''}>`;
    copyText(html, 'Copied <img> HTML');
  });
  el['studio-copy-md'].addEventListener('click', () => {
    const it = getStudioCurrentItem();
    if (!it) return;
    const alt = String(it.alt || it.fileNameStem).replace(/[\[\]]/g, '');
    copyText(`![${alt}](${it.src})`, 'Copied Markdown');
  });
  el['studio-copy-css'].addEventListener('click', () => {
    const it = getStudioCurrentItem();
    if (!it) return;
    const safeCssUrl = it.src.replace(/["\\\n\r]/g, encodeURIComponent);
    copyText(`background-image: url("${safeCssUrl}");`, 'Copied CSS background');
  });

  // Global keyboard shortcuts & modal focus trapping
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Tab') {
      if (state.prefsOpen) trapModalFocus(el['prefs-modal'], ev);
      else if (vscControls?.isQuickPanelOpen?.()) trapModalFocus(el['vsc-modal'], ev);
      else if (state.studioOpen) trapModalFocus(el['studio-modal'], ev);
      else if (!el['dl-modal'].hidden) trapModalFocus(el['dl-modal'], ev);
      return;
    }

    if (ev.key === 'Escape') {
      if (openCardDlWrap) {
        ev.preventDefault();
        closeAllCardDlMenus({ restoreFocus: openCardDlWrap.contains(document.activeElement) });
        return;
      }
      if (state.openMenuId) {
        ev.preventDefault();
        closeAllMenus({ restoreFocus: true });
        return;
      }
      if (!el['dl-options-backdrop'].hidden) {
        ev.preventDefault();
        closeDlOptionsPopover();
        el['dl-options-toggle']?.focus();
        return;
      }
      if (state.prefsOpen) {
        ev.preventDefault();
        closePrefsModal({ revertBigger: true });
        return;
      }
      if (vscControls?.isQuickPanelOpen?.()) {
        ev.preventDefault();
        vscControls.closeQuickPanel();
        return;
      }
      if (!el['dl-modal'].hidden && !state.downloading) {
        ev.preventDefault();
        closeDownloadModal();
        return;
      }
      if (state.studioOpen) {
        ev.preventDefault();
        closeStudio();
        return;
      }
    }

    if (!state.studioOpen) return;
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      el['studio-prev-btn'].click();
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      el['studio-next-btn'].click();
    } else if (ev.key === ' ') {
      const tag = ev.target?.tagName || '';
      if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'A') {
        return;
      }
      ev.preventDefault();
      el['studio-select-btn'].click();
    }
  });

  // Delegated gallery card interactions (replaces per-card listeners with 6 container listeners)
  const grid = el['gallery-grid'];
  const getCardContext = (target) => {
    const card = target instanceof Element ? target.closest('.img-card') : null;
    if (!card) return null;
    const id = Number(card.dataset.itemId);
    const item = Number.isInteger(id) ? itemById.get(id) : null;
    if (!item) return null;
    return { card, item, refs: cardCache.get(item.src) || null };
  };

  grid.addEventListener('click', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;
    const ctx = getCardContext(target);
    if (!ctx) return;

    const optBtn = target.closest('.card-dl-opt');
    if (optBtn) {
      ev.stopPropagation();
      const chosenFmt = optBtn.dataset.fmt || 'original';
      closeAllCardDlMenus({ restoreFocus: true });
      downloadSingleItem(ctx.item, chosenFmt);
      return;
    }

    const actBtn = target.closest('.card-act-btn');
    if (actBtn) {
      ev.stopPropagation();
      const act = actBtn.dataset.act;
      if (act === 'open') {
        openExternalUrl(ctx.item.src);
      } else if (act === 'dl') {
        closeAllCardDlMenus();
        downloadSingleItem(ctx.item);
      } else if (act === 'studio') {
        openStudioAt(ctx.refs?.visibleIndex ?? 0, actBtn);
      } else if (act === 'lens') {
        openExternalUrl(`https://lens.google.com/uploadbyurl?url=${encodeURIComponent(ctx.item.src)}`, true);
      }
      return;
    }

    if (target.closest('.card-actions')) {
      ev.stopPropagation();
      return;
    }

    const next = !state.selectedSrcs.has(ctx.item.src);
    toggleSelection(ctx.item.src, next);
    if (ctx.refs?.cb) ctx.refs.cb.checked = next;
    ctx.card.classList.toggle('is-selected', next);
  });

  grid.addEventListener('change', (ev) => {
    const target = ev.target instanceof HTMLInputElement && target.classList.contains('card-checkbox') ? ev.target : null;
    if (!target) return;
    const ctx = getCardContext(target);
    if (!ctx) return;
    toggleSelection(ctx.item.src, target.checked);
    ctx.card.classList.toggle('is-selected', target.checked);
  });

  grid.addEventListener('keydown', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;

    const dlBtn = target.closest('.card-dl-wrap > button[data-act="dl"]');
    if (dlBtn && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp')) {
      ev.preventDefault();
      clearCardHoverTimers();
      const wrap = dlBtn.closest('.card-dl-wrap');
      const menu = openCardDlMenu(wrap);
      const opts = menu ? Array.from(menu.querySelectorAll('.card-dl-opt')) : [];
      (ev.key === 'ArrowUp' ? opts[opts.length - 1] : opts[0])?.focus({ preventScroll: true });
      return;
    }

    const optBtn = target.closest('.card-dl-opt');
    if (optBtn) {
      const menu = optBtn.closest('.card-dl-menu');
      const opts = menu ? Array.from(menu.querySelectorAll('.card-dl-opt')) : [];
      const idx = opts.indexOf(optBtn);
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        opts[(idx + 1) % opts.length]?.focus({ preventScroll: true });
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        opts[(idx - 1 + opts.length) % opts.length]?.focus({ preventScroll: true });
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        opts[0]?.focus({ preventScroll: true });
      } else if (ev.key === 'End') {
        ev.preventDefault();
        opts[opts.length - 1]?.focus({ preventScroll: true });
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeAllCardDlMenus({ restoreFocus: true });
      }
    }
  });

  grid.addEventListener('pointerover', (ev) => {
    const wrap = ev.target instanceof Element ? ev.target.closest('.card-dl-wrap') : null;
    if (!wrap) return;
    if (ev.relatedTarget instanceof Node && wrap.contains(ev.relatedTarget)) return;
    clearCardHoverTimers();
    cardHoverOpenTimer = setTimeout(() => {
      cardHoverOpenTimer = null;
      openCardDlMenu(wrap);
    }, 350);
  });

  grid.addEventListener('pointerout', (ev) => {
    const wrap = ev.target instanceof Element ? ev.target.closest('.card-dl-wrap') : null;
    if (!wrap) return;
    if (ev.relatedTarget instanceof Node && wrap.contains(ev.relatedTarget)) return;
    clearCardHoverTimers();
    cardHoverCloseTimer = setTimeout(() => {
      cardHoverCloseTimer = null;
      if (!openCardDlWrap) return;
      const openMenu = openCardDlWrap.querySelector('.card-dl-menu');
      if (openMenu && openMenu.contains(document.activeElement)) return;
      if (openCardDlWrap.matches(':hover')) return;
      closeAllCardDlMenus();
    }, 150);
  });

  grid.addEventListener('focusout', (ev) => {
    if (!openCardDlWrap) return;
    const menu = openCardDlWrap.querySelector('.card-dl-menu');
    if (menu && ev.target instanceof Node && menu.contains(ev.target) && !menu.contains(ev.relatedTarget)) {
      closeAllCardDlMenus({ restoreFocus: false });
    }
  });

  // Delegated capture-phase image load & CORP/hotlink error fallback (zero per-card img listeners!)
  grid.addEventListener(
    'load',
    (ev) => {
      const img = ev.target instanceof HTMLImageElement && ev.target.classList.contains('card-thumb-img') ? ev.target : null;
      if (!img) return;
      const cardRunId = Number(img.dataset.runId);
      if (cardRunId !== state.scanRunId) return;
      const ctx = getCardContext(img);
      if (!ctx || img.naturalWidth <= 0 || img.naturalHeight <= 0) return;
      const changed = applyExactMetadataToItem(ctx.item, { width: img.naturalWidth, height: img.naturalHeight });
      if (changed) {
        if (ctx.item.isTinyPixel) {
          probeNeedsPrune = true;
          scheduleProbeFlush(cardRunId);
        } else {
          updateFacetedCounts(buildSearchMatcher(state.prefs.search));
          if (activeFiltersOrSortDependOnDims()) {
            scheduleRender(220);
          }
        }
      }
    },
    true
  );

  grid.addEventListener(
    'error',
    (ev) => {
      const img = ev.target instanceof HTMLImageElement && ev.target.classList.contains('card-thumb-img') ? ev.target : null;
      if (!img || img.dataset.blobFallbackTried === '1') return;
      const cardRunId = Number(img.dataset.runId);
      if (cardRunId !== state.scanRunId) return;
      const ctx = getCardContext(img);
      if (!ctx) return;
      if (ctx.item.ssrfBlocked) return;
      if (!state.sourceIncognito && isSafeHttpUrl(ctx.item.src) && !img.src.startsWith('blob:')) {
        img.dataset.blobFallbackTried = '1';
        ctx.item.needsBlobPreview = true;
        if (viewportObserver) viewportObserver.observe(ctx.card);
        ensureBlobPreview(ctx.item, cardRunId);
      }
    },
    true
  );

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !state.cleanupPort && state.targetTabId >= 0) {
      cleanupPortReconnectAttempt = 0;
      reconnectCleanupPort();
    }
  });

  const handlePrefsStorageChanged = (changes, areaName) => {
    if (areaName !== 'local' || !changes?.[PREFS_STORAGE_KEY]) return;
    const nextRaw = changes[PREFS_STORAGE_KEY].newValue;
    const nextSaved = nextRaw && typeof nextRaw === 'object' ? nextRaw : {};
    const nextShow = nextSaved.showOnPageDownloadButton !== false;
    const nextExcluded = Array.isArray(nextSaved.onPageDownloadExcludedSites)
      ? normalizeExcludedSitesList(nextSaved.onPageDownloadExcludedSites)
      : [...DEFAULT_ONPAGE_EXCLUDED_SITES];

    state.prefs.showOnPageDownloadButton = nextShow;
    state.prefs.onPageDownloadExcludedSites = nextExcluded;

    if (state.prefsOpen) {
      if (!state.prefsOnPageToggleDirty && el['pref-onpage-dl-btn']) {
        el['pref-onpage-dl-btn'].checked = nextShow;
        syncPrefsModalVisibility();
      }
      if (!state.prefsExcludedDirty) {
        state.prefsDraftExcludedSites = [...nextExcluded];
        renderExcludedSitesPrefs();
      } else {
        renderExcludedCurrentSiteButton();
      }
    }
  };
  chrome.storage?.onChanged?.addListener?.(handlePrefsStorageChanged);

  window.addEventListener('beforeunload', () => {
    chrome.storage?.onChanged?.removeListener?.(handlePrefsStorageChanged);
    if (excludedHighlightTimer) { clearTimeout(excludedHighlightTimer); excludedHighlightTimer = null; }
    if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
    if (highlightTimer) { clearTimeout(highlightTimer); highlightTimer = null; }
    if (tabSyncTimer) { clearTimeout(tabSyncTimer); tabSyncTimer = null; }
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    if (paletteDebounceTimer) { clearTimeout(paletteDebounceTimer); paletteDebounceTimer = null; }
    if (cleanupPortReconnectTimer) { clearTimeout(cleanupPortReconnectTimer); cleanupPortReconnectTimer = null; }
    if (cleanupPortHealthyTimer) { clearTimeout(cleanupPortHealthyTimer); cleanupPortHealthyTimer = null; }
    clearCardHoverTimers();
    openCardDlWrap = null;
    if (state.cleanupPort) {
      try { state.cleanupPort.disconnect(); } catch { /* ignore */ }
      state.cleanupPort = null;
    }
    vscControls?.destroy?.();
    if (viewportObserver) viewportObserver.disconnect();
    resetProbeState();
    cardCache.clear();
    revokeAllPreviewBlobs();
    clearDownloadBlobTimersOnUnload();
  });
}

// --- Bootstrap ---
async function init() {
  cacheDom();
  initDownloadLifecycleListener();
  state.sidePanelSupported = Boolean(chrome.sidePanel && typeof chrome.sidePanel.open === 'function');
  await loadPrefs();

  const qs = new URLSearchParams(window.location.search);
  const modeParam = (qs.get('mode') || '').toLowerCase();
  if (modeParam === 'sidepanel') state.viewMode = 'sidePanel';
  else if (modeParam === 'popup') state.viewMode = 'popup';
  else if (modeParam === 'window') state.viewMode = 'window';
  else state.viewMode = 'tab';

  if (state.viewMode === 'window' && chrome.windows?.getCurrent) {
    try {
      const curWin = await chrome.windows.getCurrent();
      if (curWin && typeof curWin.id === 'number') state.selfWindowId = curWin.id;
    } catch { /* ignore */ }
  }

  applyViewModeClasses();
  syncFilterControlsFromPrefs();
  vscControls = createVscControlsController({
    getTargetTabId: () => state.targetTabId,
    showToast,
    onBeforeOpen: () => {
      closeAllMenus();
      closeDlOptionsPopover();
      closeAllCardDlMenus();
    },
    onOpenVideoSettingsTab: () => openPrefsModal('vsc'),
    onRestoreFocus: () => el['open-vsc-btn']?.focus(),
  });
  bindEvents();

  const tabParam = parseInt(qs.get('tabId') || '', 10);
  state.focusSrc = qs.get('focusSrc') || '';
  state.quickPng = qs.get('quickPng') || '';

  if (Number.isInteger(tabParam) && tabParam >= 0) {
    state.targetTabId = tabParam;
    try {
      const t = await chrome.tabs.get(tabParam);
      if (t && typeof t.windowId === 'number') state.targetWindowId = t.windowId;
      if (t?.incognito) state.sourceIncognito = true;
      if (t?.url && /^https?:\/\//i.test(t.url)) {
        state.pageUrl = t.url;
        try {
          const u = new URL(t.url);
          state.pageOrigin = u.origin;
          state.pageDomain = u.hostname || 'page';
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  } else {
    try {
      const curWin = await chrome.windows?.getCurrent?.();
      if (curWin && typeof curWin.id === 'number') state.targetWindowId = curWin.id;
      if (curWin?.incognito) state.sourceIncognito = true;
      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const selfUrl = chrome.runtime.getURL('ui/images/images.html');
      let webTab = (activeTabs || []).find((t) => t.url && /^https?:\/\//i.test(t.url) && !t.url.startsWith(selfUrl));
      if (!webTab && state.viewMode !== 'sidePanel') {
        const allTabs = await chrome.tabs.query({ currentWindow: true });
        webTab = (allTabs || []).find((t) => t.url && /^https?:\/\//i.test(t.url) && !t.url.startsWith(selfUrl));
      }
      if (webTab?.id >= 0) {
        state.targetTabId = webTab.id;
        state.targetWindowId = webTab.windowId;
        if (webTab.incognito) state.sourceIncognito = true;
        if (webTab.url && /^https?:\/\//i.test(webTab.url)) {
          state.pageUrl = webTab.url;
          try {
            const u = new URL(webTab.url);
            state.pageOrigin = u.origin;
            state.pageDomain = u.hostname || 'page';
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }
  if (chrome.extension?.inIncognitoContext) state.sourceIncognito = true;

  // Consume any recent window-scoped context-menu or Incognito handoff action AFTER targetWindowId is resolved
  if (!state.focusSrc && !state.quickPng && chrome.storage?.session) {
    try {
      const st = await chrome.storage.session.get(PENDING_ACTION_KEY);
      const pending = st?.[PENDING_ACTION_KEY];
      const matchesWindow =
        pending &&
        (pending.windowId == null || pending.windowId < 0 || state.targetWindowId < 0 || pending.windowId === state.targetWindowId);
      const matchesTab =
        pending &&
        (state.targetTabId < 0 || pending.tabId == null || pending.tabId === state.targetTabId);
      if (matchesWindow && matchesTab && Date.now() - (pending.ts || 0) < 10000) {
        state.focusSrc = pending.focusSrc || '';
        state.quickPng = pending.quickPng || '';
        chrome.storage.session.remove(PENDING_ACTION_KEY).catch(() => {});
      }
    } catch { /* ignore */ }
  }

  // Always wire Side Panel auto tab sync even if initially opened on a non-HTTP tab!
  setupSidePanelAutoSync();

  // Non-blocking 24h-cached GitHub release update check (skipped automatically in Incognito or when disabled)
  if (state.prefs.checkForUpdates !== false && !state.sourceIncognito && !chrome.extension?.inIncognitoContext) {
    runExtensionUpdateCheck({ force: false }).catch(() => {});
  }

  if (state.targetTabId >= 0) {
    reconnectCleanupPort();
    await runScan();
  } else {
    el['found-text'].textContent = 'Found 0 images';
    el['empty-state'].hidden = false;
    el['empty-title'].textContent = 'No webpage selected';
    el['empty-subtitle'].textContent = 'Switch to a standard http:// or https:// webpage or press Ctrl+Shift+Y.';
  }
}

document.addEventListener('DOMContentLoaded', init);
