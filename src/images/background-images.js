/**
 * VSC Image Downloader — Service Worker Coordinator
 * Handles window-scoped Chrome Side Panel + Non-Side-Panel launching, context menus,
 * Ctrl+Shift+Y command, multi-frame scraping, manual redirect-hop SSRF-safe byte/HEAD fetches
 * with exact-URL ephemeral SW Referer + Accept support, image-only tab/panel DNR rules,
 * fail-closed MV3 session-awaited Incognito isolation with port reference counting,
 * region capture, and redirect-verified downloads.
 */

import {
  isSafeHttpUrl,
  isDisallowedPrivateOrLocalUrl,
  isSameOriginOrSite,
  hasValidImageMagicBytes,
  detectFormatFromBytes,
  parseImageHeaderDimensions,
  sanitizeRelativeDownloadPath,
} from './url-safety.js';
import { formatToMime } from './image-filters.js';

const DNR_RULE_BASE = 2410000;
const DNR_RULE_SPAN = 90000;
const SW_DNR_RULE_BASE = 2500000;
const SW_DNR_RULE_SPAN = 9999;
const PANEL_POPUP_DNR_RULE_ID = 2515000;
const TRANSFER_CACHE_NAME = 'mediaman-xfer-v1';
const PROBE_RANGE_BYTES = 65536;
const PROBE_JPEG_EXTENDED_BYTES = 262144;
const MAX_FETCH_BYTES = 50 * 1024 * 1024;
const MAX_CONCURRENT_SW_FETCHES = 6;
const MAX_PENDING_DOWNLOAD_FILENAMES = 256;
const PENDING_FILENAME_TTL_MS = 30000;
const FILENAME_LISTENER_IDLE_DETACH_MS = 1500;

const SIDE_PANEL_PATH = 'ui/images/images.html?mode=sidePanel';
const POPUP_PATH = 'ui/images/images.html?mode=popup';
const PREFS_STORAGE_KEY = 'vscImageDownloaderPrefsV2';
const PENDING_ACTION_KEY = 'vscImagePendingActionV1';

const INCOG_SESSION_KEY = 'vscImageGalleryIncogTabIdsV1';
const INCOG_TARGET_SESSION_KEY = 'vscImageIncogTargetTabIdsV1';
const NORMAL_TARGET_SESSION_KEY = 'vscImageNormalTargetTabIdsV1';
const ORIGIN_SESSION_KEY = 'vscImageGalleryAllowedOriginsV1';
const TARGET_ORIGIN_SESSION_KEY = 'vscImageTargetAllowedOriginsV1';
const REFERER_SESSION_KEY = 'vscImageGalleryReferersV1';
const TARGET_REFERER_SESSION_KEY = 'vscImageTargetReferersV1';

const ALLOWED_CHROME_URLS = new Set([
  'chrome://settings/downloads',
  'chrome://extensions/shortcuts',
]);

const NON_WEBP_ACCEPT = 'image/png,image/jpeg,image/gif,image/svg+xml,image/*;q=0.8,*/*;q=0.5';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function createImageDownloaderCoordinator(chromeApi = globalThis.chrome, fetchImpl = globalThis.fetch) {
  const galleryIncogTabIds = new Set();
  const incogTargetTabIds = new Set();
  const knownNormalTabIds = new Set();
  const galleryAllowedOriginByTabId = new Map();
  const targetAllowedOriginByTabId = new Map();
  const galleryRefererByTabId = new Map();
  const targetRefererByTabId = new Map();

  const activePanelPorts = new Set();
  const panelPortCountByTargetTab = new Map();
  const inFlightSwRuleIds = new Set();
  const activeGalleryRuleTabIds = new Set();

  let cachedDisplayInSidePanel = true;
  let cachedBiggerLayout = false;
  let swRuleCounter = Math.floor(Math.random() * SW_DNR_RULE_SPAN);
  let sessionReadyPromise = null;
  let desiredSidePanelState = null;
  let sidePanelSyncPromise = null;
  const pendingDownloadFilenames = new Map(); // Map<blobUrl, { filename, timer }>
  let filenameListenerAttached = false;
  let filenameDetachTimer = null;
  let activeSwFetches = 0;
  const swFetchWaiters = [];

  async function withSwFetchSlot(fn) {
    while (activeSwFetches >= MAX_CONCURRENT_SW_FETCHES) {
      await new Promise((resolve) => swFetchWaiters.push(resolve));
    }
    activeSwFetches++;
    try {
      return await fn();
    } finally {
      activeSwFetches--;
      const next = swFetchWaiters.shift();
      if (next) next();
    }
  }

  function isAllowedExtensionBlobUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl || !chromeApi?.runtime?.getURL) return false;
    const extOrigin = chromeApi.runtime.getURL('').replace(/\/+$/, '');
    if (!/^chrome-extension:\/\/[a-z0-9_-]+$/i.test(extOrigin)) return false;
    const prefix = `blob:${extOrigin}/`;
    if (!rawUrl.startsWith(prefix)) return false;
    const blobId = rawUrl.slice(prefix.length);
    return /^[a-z0-9_-]+$/i.test(blobId);
  }

  function scheduleDetachFilenameListener() {
    if (pendingDownloadFilenames.size > 0 || !filenameListenerAttached) return;
    if (filenameDetachTimer) clearTimeout(filenameDetachTimer);
    filenameDetachTimer = setTimeout(() => {
      filenameDetachTimer = null;
      if (pendingDownloadFilenames.size === 0 && filenameListenerAttached) {
        try {
          const ev = chromeApi?.downloads?.onDeterminingFilename;
          if (!ev?.hasListener || ev.hasListener(handleDeterminingFilename)) {
            ev?.removeListener?.(handleDeterminingFilename);
          }
          filenameListenerAttached = false;
        } catch (err) {
          console.warn('[MediaMan] Failed to detach onDeterminingFilename listener:', err);
        }
      }
    }, FILENAME_LISTENER_IDLE_DETACH_MS);
    if (typeof filenameDetachTimer?.unref === 'function') filenameDetachTimer.unref();
  }

  function handleDeterminingFilename(item, suggest) {
    if (typeof suggest !== 'function') return;
    if (
      typeof item?.incognito === 'boolean' &&
      typeof chromeApi?.extension?.inIncognitoContext === 'boolean' &&
      item.incognito !== chromeApi.extension.inIncognitoContext
    ) {
      suggest();
      return;
    }
    const candidateUrl =
      typeof item?.url === 'string' && pendingDownloadFilenames.has(item.url)
        ? item.url
        : typeof item?.finalUrl === 'string' && pendingDownloadFilenames.has(item.finalUrl)
          ? item.finalUrl
          : '';
    const entry = candidateUrl ? pendingDownloadFilenames.get(candidateUrl) : null;
    if (entry) {
      clearTimeout(entry.timer);
      pendingDownloadFilenames.delete(candidateUrl);
      scheduleDetachFilenameListener();
      try {
        suggest({ filename: entry.filename, conflictAction: 'uniquify' });
      } catch (err) {
        console.warn('[MediaMan] Failed to suggest download filename:', entry.filename, err);
        try { suggest(); } catch { /* ignore */ }
      }
      return;
    }
    suggest();
  }

  function clearPendingDownloadFilename(blobUrl) {
    const existing = pendingDownloadFilenames.get(blobUrl);
    if (!existing) return;
    clearTimeout(existing.timer);
    pendingDownloadFilenames.delete(blobUrl);
    scheduleDetachFilenameListener();
  }

  function registerPendingDownloadFilename(blobUrl, safeFilename) {
    const ev = chromeApi?.downloads?.onDeterminingFilename;
    if (typeof ev?.addListener !== 'function') {
      return { ok: false, error: 'downloads.onDeterminingFilename API unavailable.' };
    }

    if (filenameDetachTimer) {
      clearTimeout(filenameDetachTimer);
      filenameDetachTimer = null;
    }

    if (!filenameListenerAttached || (typeof ev.hasListener === 'function' && !ev.hasListener(handleDeterminingFilename))) {
      try {
        ev.addListener(handleDeterminingFilename);
        filenameListenerAttached = true;
      } catch (err) {
        console.warn('[MediaMan] Failed to attach onDeterminingFilename listener:', err);
        return { ok: false, error: err?.message || 'Failed to attach filename listener.' };
      }
    }

    const existing = pendingDownloadFilenames.get(blobUrl);
    if (existing) {
      clearTimeout(existing.timer);
      pendingDownloadFilenames.delete(blobUrl);
    }

    while (pendingDownloadFilenames.size >= MAX_PENDING_DOWNLOAD_FILENAMES) {
      const oldestKey = pendingDownloadFilenames.keys().next().value;
      const oldestEntry = pendingDownloadFilenames.get(oldestKey);
      if (oldestEntry) clearTimeout(oldestEntry.timer);
      pendingDownloadFilenames.delete(oldestKey);
    }

    const timer = setTimeout(() => {
      pendingDownloadFilenames.delete(blobUrl);
      scheduleDetachFilenameListener();
    }, PENDING_FILENAME_TTL_MS);
    if (typeof timer?.unref === 'function') timer.unref();

    pendingDownloadFilenames.set(blobUrl, { filename: safeFilename, timer });
    return { ok: true, filename: safeFilename };
  }

  function isAllowedScrapedImageUrl(src, sourceOrigin = '') {
    if (typeof src !== 'string' || !src) return false;
    if (/^data:image\//i.test(src)) return true;
    if (/^blob:/i.test(src)) return true;
    return isSafeHttpUrl(src) && !isDisallowedPrivateOrLocalUrl(src, sourceOrigin);
  }

  async function clearStaleTransferCache() {
    try {
      if (globalThis.caches && typeof globalThis.caches.delete === 'function') {
        await globalThis.caches.delete(TRANSFER_CACHE_NAME);
      }
    } catch { /* ignore */ }
  }

  async function pruneExpiredTransferCache(maxAgeMs = 60000) {
    try {
      if (!globalThis.caches || typeof globalThis.caches.open !== 'function') return;
      const cache = await globalThis.caches.open(TRANSFER_CACHE_NAME);
      const keys = await cache.keys();
      const now = Date.now();
      for (const req of keys) {
        const resp = await cache.match(req);
        const created = parseInt(resp?.headers?.get('X-MM-Created') || '0', 10) || 0;
        if (!created || now - created > maxAgeMs) {
          await cache.delete(req).catch(() => {});
        }
      }
    } catch { /* ignore */ }
  }

  async function storeBytesInTransferCache(bytes, contentType) {
    if (!globalThis.caches || typeof globalThis.caches.open !== 'function' || !chromeApi?.runtime?.getURL) {
      return '';
    }
    const extOrigin = chromeApi.runtime.getURL('').replace(/\/+$/, '');
    const token =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    const cacheKey = `${extOrigin}/__mm_xfer/${token}`;
    const cache = await globalThis.caches.open(TRANSFER_CACHE_NAME);
    await cache.put(
      cacheKey,
      new Response(bytes, {
        status: 200,
        headers: {
          'Content-Type': contentType || 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-MM-Created': String(Date.now()),
        },
      })
    );
    // Safety auto-eviction in case the gallery tab/panel closes before consuming
    const evictTimer = setTimeout(() => {
      globalThis.caches?.open?.(TRANSFER_CACHE_NAME)
        ?.then?.((c) => c.delete(cacheKey))
        ?.catch?.(() => {});
    }, 30000);
    if (typeof evictTimer?.unref === 'function') evictTimer.unref();
    return cacheKey;
  }

  function persistSessionState() {
    try {
      if (chromeApi?.storage?.session) {
        chromeApi.storage.session.set({
          [INCOG_SESSION_KEY]: Array.from(galleryIncogTabIds).slice(-64),
          [INCOG_TARGET_SESSION_KEY]: Array.from(incogTargetTabIds).slice(-64),
          [NORMAL_TARGET_SESSION_KEY]: Array.from(knownNormalTabIds).slice(-128),
          [ORIGIN_SESSION_KEY]: Array.from(galleryAllowedOriginByTabId.entries()).slice(-64),
          [TARGET_ORIGIN_SESSION_KEY]: Array.from(targetAllowedOriginByTabId.entries()).slice(-64),
          [REFERER_SESSION_KEY]: Array.from(galleryRefererByTabId.entries()).slice(-64),
          [TARGET_REFERER_SESSION_KEY]: Array.from(targetRefererByTabId.entries()).slice(-64),
        }).catch(() => {});
      }
    } catch { /* ignore */ }
  }

  async function hydratePrefsCache() {
    try {
      const stored = await chromeApi?.storage?.local?.get?.(PREFS_STORAGE_KEY);
      const saved = stored?.[PREFS_STORAGE_KEY];
      if (saved && typeof saved === 'object') {
        if (typeof saved.displayInSidePanel === 'boolean') {
          cachedDisplayInSidePanel = saved.displayInSidePanel;
        }
        if (typeof saved.biggerLayout === 'boolean') {
          cachedBiggerLayout = saved.biggerLayout;
        }
      }
    } catch { /* defaults */ }
  }

  async function hydrateSessionState() {
    await hydratePrefsCache();
    try {
      if (chromeApi?.storage?.session) {
        const st = await chromeApi.storage.session.get([
          INCOG_SESSION_KEY,
          INCOG_TARGET_SESSION_KEY,
          NORMAL_TARGET_SESSION_KEY,
          ORIGIN_SESSION_KEY,
          TARGET_ORIGIN_SESSION_KEY,
          REFERER_SESSION_KEY,
          TARGET_REFERER_SESSION_KEY,
        ]);
        for (const tid of st?.[INCOG_SESSION_KEY] || []) {
          if (Number.isInteger(tid) && tid > 0) galleryIncogTabIds.add(tid);
        }
        for (const tid of st?.[INCOG_TARGET_SESSION_KEY] || []) {
          if (Number.isInteger(tid) && tid > 0) incogTargetTabIds.add(tid);
        }
        for (const tid of st?.[NORMAL_TARGET_SESSION_KEY] || []) {
          if (Number.isInteger(tid) && tid > 0) knownNormalTabIds.add(tid);
        }
        for (const pair of st?.[ORIGIN_SESSION_KEY] || []) {
          if (Array.isArray(pair) && Number.isInteger(pair[0]) && typeof pair[1] === 'string') {
            galleryAllowedOriginByTabId.set(pair[0], pair[1]);
          }
        }
        for (const pair of st?.[TARGET_ORIGIN_SESSION_KEY] || []) {
          if (Array.isArray(pair) && Number.isInteger(pair[0]) && typeof pair[1] === 'string') {
            targetAllowedOriginByTabId.set(pair[0], pair[1]);
          }
        }
        for (const pair of st?.[REFERER_SESSION_KEY] || []) {
          if (Array.isArray(pair) && Number.isInteger(pair[0]) && typeof pair[1] === 'string') {
            galleryRefererByTabId.set(pair[0], pair[1]);
          }
        }
        for (const pair of st?.[TARGET_REFERER_SESSION_KEY] || []) {
          if (Array.isArray(pair) && Number.isInteger(pair[0]) && typeof pair[1] === 'string') {
            targetRefererByTabId.set(pair[0], pair[1]);
          }
        }
      }
    } catch { /* ignore */ }
    // Run non-destructive stale cleanup BEFORE any message handler writes new rules or cache entries
    await Promise.all([
      sweepOrphanedDnrRules({ preservePanelRule: true }),
      pruneExpiredTransferCache(),
    ]);
  }

  function ensureSessionReady() {
    if (!sessionReadyPromise) {
      sessionReadyPromise = hydrateSessionState();
    }
    return sessionReadyPromise;
  }

  async function applyGlobalSidePanelState(enabled) {
    const canSidePanel = Boolean(chromeApi?.sidePanel?.setOptions && chromeApi?.sidePanel?.setPanelBehavior);
    cachedDisplayInSidePanel = Boolean(enabled && canSidePanel);
    try {
      if (cachedDisplayInSidePanel) {
        if (chromeApi?.action?.setPopup) {
          await Promise.resolve(chromeApi.action.setPopup({ popup: '' })).catch(() => {});
        }
        await Promise.resolve(
          chromeApi.sidePanel.setOptions({ path: SIDE_PANEL_PATH, enabled: true })
        ).catch(() => {});
        await Promise.resolve(
          chromeApi.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
        ).catch(() => {});
      } else {
        if (chromeApi?.sidePanel?.setPanelBehavior) {
          await Promise.resolve(
            chromeApi.sidePanel.setPanelBehavior({ openPanelOnActionClick: false })
          ).catch(() => {});
        }
        if (chromeApi?.sidePanel?.setOptions) {
          await Promise.resolve(chromeApi.sidePanel.setOptions({ enabled: false })).catch(() => {});
        }
        if (chromeApi?.action?.setPopup) {
          await Promise.resolve(chromeApi.action.setPopup({ popup: POPUP_PATH })).catch(() => {});
        }
      }
    } catch { /* ignore */ }
  }

  function syncGlobalSidePanelEnabled(enabled) {
    desiredSidePanelState = Boolean(enabled);
    if (!sidePanelSyncPromise) {
      sidePanelSyncPromise = (async () => {
        while (desiredSidePanelState !== null) {
          const next = desiredSidePanelState;
          desiredSidePanelState = null;
          await applyGlobalSidePanelState(next);
        }
      })().finally(() => {
        sidePanelSyncPromise = null;
      });
    }
    return sidePanelSyncPromise;
  }

  /**
   * Sweeps only truly orphaned DNR rules (called on install/startup).
   * Preserves open gallery tab rules, active Side Panel/Popup rules, and in-flight SW fetch rules.
   */
  async function sweepOrphanedDnrRules({ preservePanelRule = false } = {}) {
    if (!chromeApi?.declarativeNetRequest?.getSessionRules) return;
    try {
      const rules = await chromeApi.declarativeNetRequest.getSessionRules();
      let tabsQueryOk = false;
      let openTabs = [];
      if (chromeApi.tabs?.query) {
        try {
          openTabs = (await chromeApi.tabs.query({})) || [];
          tabsQueryOk = true;
        } catch (err) {
          console.warn('[MediaMan] tabs.query failed during DNR sweep; preserving gallery-tab rules:', err);
          tabsQueryOk = false;
        }
      }
      // Authoritatively detect live SIDE_PANEL / POPUP contexts in Chrome 116+ even after MV3 30s SW termination
      let hasLivePanelContext = activePanelPorts.size > 0;
      let checkedLiveContexts = false;
      if (typeof chromeApi?.runtime?.getContexts === 'function') {
        try {
          const ctxs = await chromeApi.runtime.getContexts({ contextTypes: ['SIDE_PANEL', 'POPUP'] });
          checkedLiveContexts = true;
          hasLivePanelContext = hasLivePanelContext || (Array.isArray(ctxs) && ctxs.length > 0);
        } catch { /* fall back to port count + preservePanelRule */ }
      }
      const openTabIds = new Set(openTabs.map((t) => t.id).filter((id) => Number.isInteger(id) && id > 0));
      const stale = [];
      for (const r of rules || []) {
        if (!r || typeof r.id !== 'number') continue;
        if (r.id === PANEL_POPUP_DNR_RULE_ID) {
          const shouldRemovePanel = checkedLiveContexts
            ? !hasLivePanelContext
            : !preservePanelRule && !hasLivePanelContext;
          if (shouldRemovePanel) stale.push(r.id);
          continue;
        }
        if (r.id >= SW_DNR_RULE_BASE && r.id < SW_DNR_RULE_BASE + SW_DNR_RULE_SPAN) {
          if (!inFlightSwRuleIds.has(r.id)) stale.push(r.id);
          continue;
        }
        if (tabsQueryOk && r.id >= DNR_RULE_BASE && r.id < DNR_RULE_BASE + DNR_RULE_SPAN) {
          const ruleTabIds = r.condition?.tabIds || [];
          const stillOpen = ruleTabIds.some((tid) => openTabIds.has(tid));
          if (!stillOpen) stale.push(r.id);
        }
      }
      if (stale.length > 0) {
        await chromeApi.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
      }
    } catch (err) {
      console.warn('[MediaMan] DNR sweep failed:', err);
    }
  }

  function ruleIdForGalleryTab(galleryTabId) {
    if (!Number.isInteger(galleryTabId) || galleryTabId <= 0) return -1;
    return DNR_RULE_BASE + (galleryTabId % DNR_RULE_SPAN);
  }

  function getExtensionHostname() {
    try {
      if (chromeApi?.runtime?.getURL) {
        return new URL(chromeApi.runtime.getURL('')).hostname;
      }
    } catch { /* ignore */ }
    return '';
  }

  function isExtensionPageSender(sender, requiredPathPrefix = '') {
    if (!sender || sender.id !== chromeApi?.runtime?.id) return false;
    const extBase = chromeApi?.runtime?.getURL ? chromeApi.runtime.getURL('') : '';
    if (!extBase || typeof sender.url !== 'string' || !sender.url.startsWith(extBase)) {
      return false;
    }
    if (requiredPathPrefix && !sender.url.startsWith(chromeApi.runtime.getURL(requiredPathPrefix))) {
      return false;
    }
    if (!sender.tab) return true; // Side Panel & Toolbar Popup have no sender.tab
    return Boolean(
      (typeof sender.frameId !== 'number' || sender.frameId === 0) &&
      typeof sender.tab.url === 'string' &&
      sender.tab.url.startsWith(extBase)
    );
  }

  /**
   * Fail-closed Incognito resolution across Tab, Side Panel, and Popup contexts.
   * If a target tab was closed and was never confirmed as a normal tab, or if neither tab ID
   * is known, fails closed (returns true).
   */
  async function resolveGalleryIncognito(galleryTabId, targetTabId) {
    await ensureSessionReady();
    const hasGalleryTab = Number.isInteger(galleryTabId) && galleryTabId > 0;
    const hasTargetTab = Number.isInteger(targetTabId) && targetTabId >= 0;
    if (hasGalleryTab && galleryIncogTabIds.has(galleryTabId)) {
      return true;
    }
    if (Number.isInteger(targetTabId) && targetTabId > 0 && incogTargetTabIds.has(targetTabId)) {
      return true;
    }
    if (hasTargetTab) {
      try {
        const t = await chromeApi.tabs.get(targetTabId);
        if (t) return Boolean(t.incognito);
      } catch {
        // Tab closed or inaccessible: fail closed unless explicitly verified as normal earlier
        if (!knownNormalTabIds.has(targetTabId)) {
          return true;
        }
      }
      return false;
    }
    if (hasGalleryTab) {
      try {
        const gt = await chromeApi.tabs.get(galleryTabId);
        if (gt) return Boolean(gt.incognito);
      } catch { /* fail closed below */ }
    }
    // Fail closed when neither galleryTabId nor targetTabId can be verified as non-incognito
    return true;
  }

  async function resolveAllowedSameOrigin(galleryTabId, targetTabId) {
    await ensureSessionReady();
    if (Number.isInteger(galleryTabId) && galleryTabId > 0 && galleryAllowedOriginByTabId.has(galleryTabId)) {
      return galleryAllowedOriginByTabId.get(galleryTabId) || '';
    }
    if (Number.isInteger(targetTabId) && targetTabId > 0 && targetAllowedOriginByTabId.has(targetTabId)) {
      return targetAllowedOriginByTabId.get(targetTabId) || '';
    }
    if (Number.isInteger(targetTabId) && targetTabId >= 0) {
      try {
        const t = await chromeApi.tabs.get(targetTabId);
        if (t?.url && /^https?:\/\//i.test(t.url)) {
          return new URL(t.url).origin;
        }
      } catch { /* ignore */ }
    }
    return '';
  }

  async function resolveGalleryReferer(galleryTabId, targetTabId) {
    await ensureSessionReady();
    if (Number.isInteger(galleryTabId) && galleryTabId > 0) {
      if (galleryIncogTabIds.has(galleryTabId)) return '';
      return galleryRefererByTabId.get(galleryTabId) || '';
    }
    if (Number.isInteger(targetTabId) && targetTabId > 0) {
      if (incogTargetTabIds.has(targetTabId)) return '';
      return targetRefererByTabId.get(targetTabId) || '';
    }
    return '';
  }

  function normalizeSafeRefererOrigin(origin) {
    try {
      const parsed = new URL(String(origin || ''));
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const candidate = `${parsed.origin}/`;
        if (!isDisallowedPrivateOrLocalUrl(candidate)) return candidate;
      }
    } catch { /* ignore */ }
    return '';
  }

  /**
   * Installs an image-only (`resourceTypes: ['image']`) DNR Referer/Accept rule for gallery thumbnails.
   * Strictly excludes `xmlhttprequest` / `other` so `PANEL_POPUP_DNR_RULE_ID` (`tabIds: [-1]`)
   * can NEVER leak Normal-mode headers into Incognito Service Worker fetches!
   */
  async function setRefererSessionRule(galleryTabId, targetTabId, origin, preferNonWebp) {
    await ensureSessionReady();
    if (!chromeApi?.declarativeNetRequest?.updateSessionRules) return false;
    const isTabContext = Number.isInteger(galleryTabId) && galleryTabId > 0;
    const ruleId = isTabContext ? ruleIdForGalleryTab(galleryTabId) : PANEL_POPUP_DNR_RULE_ID;
    const isIncog = await resolveGalleryIncognito(galleryTabId, targetTabId);
    const safeOrigin = isIncog ? '' : normalizeSafeRefererOrigin(origin);

    if (isIncog || !safeOrigin) {
      let dirty = false;
      if (isTabContext && galleryRefererByTabId.delete(galleryTabId)) dirty = true;
      if (targetTabId > 0 && targetRefererByTabId.delete(targetTabId)) dirty = true;
      if (isTabContext) activeGalleryRuleTabIds.delete(galleryTabId);
      if (dirty) persistSessionState();
      await chromeApi.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
      return false;
    }

    let dirty = false;
    if (isTabContext && galleryRefererByTabId.get(galleryTabId) !== safeOrigin) {
      galleryRefererByTabId.set(galleryTabId, safeOrigin);
      dirty = true;
    }
    if (targetTabId > 0 && targetRefererByTabId.get(targetTabId) !== safeOrigin) {
      targetRefererByTabId.set(targetTabId, safeOrigin);
      dirty = true;
    }
    if (dirty) persistSessionState();

    const reqHeaders = [{ header: 'Referer', operation: 'set', value: safeOrigin }];
    if (preferNonWebp) {
      reqHeaders.push({ header: 'Accept', operation: 'set', value: NON_WEBP_ACCEPT });
    }

    const extHost = getExtensionHostname();
    // Never downgrade an HTTPS origin Referer onto plaintext HTTP requests
    const urlFilter = safeOrigin.startsWith('https://') ? '|https://*' : '|http*';
    const condition = {
      urlFilter,
      tabIds: [isTabContext ? galleryTabId : -1],
      excludedRequestDomains: ['127.0.0.1', 'localhost'],
      resourceTypes: ['image'],
    };
    if (extHost) condition.initiatorDomains = [extHost];

    try {
      await chromeApi.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [{
          id: ruleId,
          priority: 2,
          action: { type: 'modifyHeaders', requestHeaders: reqHeaders },
          condition,
        }],
      });
      if (isTabContext) activeGalleryRuleTabIds.add(galleryTabId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Installs an ephemeral SW-scoped (`tabIds: [-1]`) DNR Referer rule narrowed strictly to the
   * exact target URL (never widening to origin-wide `tabIds: [-1]`), and awaits rule removal in
   * `finally` so concurrent or subsequent requests cannot cross-contaminate Referer headers.
   */
  async function withSwRefererRule(refererOrigin, targetUrl, fn) {
    if (
      !refererOrigin ||
      !chromeApi?.declarativeNetRequest?.updateSessionRules ||
      isDisallowedPrivateOrLocalUrl(targetUrl)
    ) {
      return fn();
    }
    const extHost = getExtensionHostname();
    let urlFilter = '';
    try {
      const parsed = new URL(targetUrl);
      // Never downgrade an HTTPS page Referer onto a plaintext HTTP image request
      if (refererOrigin.startsWith('https://') && parsed.protocol === 'http:') {
        return fn();
      }
      const exactCandidate = parsed.href;
      if (exactCandidate.length <= 512 && !/[*|^]/.test(exactCandidate)) {
        urlFilter = `|${exactCandidate}|`;
      } else {
        // Never widen a shared `tabIds: [-1]` SW rule to an entire origin
        return fn();
      }
    } catch {
      return fn();
    }

    let ruleId = SW_DNR_RULE_BASE + (swRuleCounter++ % SW_DNR_RULE_SPAN);
    let guard = 0;
    while (inFlightSwRuleIds.has(ruleId) && guard < 32) {
      ruleId = SW_DNR_RULE_BASE + (swRuleCounter++ % SW_DNR_RULE_SPAN);
      guard++;
    }
    if (inFlightSwRuleIds.has(ruleId)) {
      // Avoid colliding with or removing an active in-flight rule under heavy concurrency
      return fn();
    }
    const condition = {
      urlFilter,
      tabIds: [-1],
      excludedRequestDomains: ['127.0.0.1', 'localhost'],
      resourceTypes: ['xmlhttprequest', 'other'],
    };
    if (extHost) condition.initiatorDomains = [extHost];

    let installed = false;
    inFlightSwRuleIds.add(ruleId);
    try {
      await chromeApi.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [{
          id: ruleId,
          priority: 3,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'Referer', operation: 'set', value: refererOrigin }],
          },
          condition,
        }],
      });
      installed = true;
    } catch {
      installed = false;
    }

    try {
      return await fn();
    } finally {
      inFlightSwRuleIds.delete(ruleId);
      if (installed) {
        await chromeApi.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
      }
    }
  }

  async function cleanupClosedTabResources(closedTabId) {
    await ensureSessionReady();
    let dirty = false;
    const hadGalleryReferer = galleryRefererByTabId.delete(closedTabId);
    if (hadGalleryReferer) dirty = true;
    const hadGalleryRule = activeGalleryRuleTabIds.delete(closedTabId) || hadGalleryReferer;
    if (galleryIncogTabIds.delete(closedTabId)) dirty = true;
    if (galleryAllowedOriginByTabId.delete(closedTabId)) dirty = true;

    // Also prune target-tab maps once zero panel/popup ports still reference this closed tab
    const refs = panelPortCountByTargetTab.get(closedTabId) || 0;
    if (refs === 0) {
      if (incogTargetTabIds.delete(closedTabId)) dirty = true;
      if (knownNormalTabIds.delete(closedTabId)) dirty = true;
      if (targetAllowedOriginByTabId.delete(closedTabId)) dirty = true;
      if (targetRefererByTabId.delete(closedTabId)) dirty = true;
    }
    if (dirty) persistSessionState();

    // Only issue a DNR IPC call if this closed tab actually owned a gallery rule
    if (hadGalleryRule) {
      const ruleId = ruleIdForGalleryTab(closedTabId);
      if (ruleId >= 0 && chromeApi?.declarativeNetRequest?.updateSessionRules) {
        chromeApi.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
      }
    }
  }

  async function onPanelOrPopupPortDisconnect(port, targetTabId) {
    activePanelPorts.delete(port);
    if (Number.isInteger(targetTabId) && targetTabId > 0) {
      const nextCount = Math.max(0, (panelPortCountByTargetTab.get(targetTabId) || 1) - 1);
      if (nextCount === 0) {
        panelPortCountByTargetTab.delete(targetTabId);
        // Only prune targetTabId session maps if the source tab is already closed
        let tabStillOpen = false;
        try {
          const t = await chromeApi.tabs.get(targetTabId);
          tabStillOpen = Boolean(t);
        } catch {
          tabStillOpen = false;
        }
        if (!tabStillOpen) {
          let dirty = false;
          if (incogTargetTabIds.delete(targetTabId)) dirty = true;
          if (knownNormalTabIds.delete(targetTabId)) dirty = true;
          if (targetAllowedOriginByTabId.delete(targetTabId)) dirty = true;
          if (targetRefererByTabId.delete(targetTabId)) dirty = true;
          if (dirty) persistSessionState();
        }
      } else {
        panelPortCountByTargetTab.set(targetTabId, nextCount);
      }
    }

    // Only remove PANEL_POPUP_DNR_RULE_ID when ZERO panel/popup ports remain active
    if (activePanelPorts.size === 0) {
      chromeApi?.declarativeNetRequest?.updateSessionRules?.({ removeRuleIds: [PANEL_POPUP_DNR_RULE_ID] }).catch(() => {});
    }
  }

  async function fetchSafeUrl(initialUrl, init, allowedSameOrigin = '', maxHops = 5) {
    let currentUrl = String(initialUrl || '');
    let currentOrigin = '';
    try { currentOrigin = new URL(currentUrl).origin; } catch { /* ignore */ }
    let effectiveAllowedOrigin =
      allowedSameOrigin && currentOrigin && currentOrigin === allowedSameOrigin ? allowedSameOrigin : '';
    let currentCreds = (init && init.credentials) || 'omit';
    let redirected = false;

    const makeBlockedError = (message) => {
      const err = new Error(message);
      err.ssrfBlocked = true;
      return err;
    };

    for (let hop = 0; hop <= maxHops; hop++) {
      if (!isSafeHttpUrl(currentUrl) || isDisallowedPrivateOrLocalUrl(currentUrl, effectiveAllowedOrigin)) {
        throw makeBlockedError('Blocked private or local network URL');
      }
      const resp = await fetchImpl(currentUrl, {
        ...init,
        credentials: currentCreds,
        redirect: 'manual',
      });
      if (REDIRECT_STATUSES.has(resp.status)) {
        const loc = resp.headers.get('location');
        if (resp.body && typeof resp.body.cancel === 'function') {
          resp.body.cancel().catch(() => {});
        }
        if (!loc || hop === maxHops) {
          throw makeBlockedError('Too many redirects or invalid redirect');
        }
        let nextUrl = '';
        let nextOrigin = '';
        try {
          const parsedNext = new URL(loc, currentUrl);
          nextUrl = parsedNext.href;
          nextOrigin = parsedNext.origin;
        } catch {
          throw makeBlockedError('Invalid redirect Location URL');
        }
        if (nextOrigin !== currentOrigin) {
          currentCreds = 'omit';
          effectiveAllowedOrigin = '';
          currentOrigin = nextOrigin;
        }
        currentUrl = nextUrl;
        redirected = true;
        continue;
      }
      return { resp, finalUrl: currentUrl, redirected };
    }
    throw makeBlockedError('Redirect limit exceeded');
  }

  function uint8ToBase64(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  async function ensureScraperInjected(tabId, allFrames) {
    await chromeApi.scripting.executeScript({
      target: { tabId, allFrames: Boolean(allFrames) },
      files: ['image-scraper.js'],
    });
  }

  function buildGalleryPath(resolvedTabId, opts = {}) {
    const qs = new URLSearchParams();
    if (opts.mode) qs.set('mode', String(opts.mode));
    if (resolvedTabId >= 0) qs.set('tabId', String(resolvedTabId));
    const quickPng = String(opts.quickPng || '');
    const focusSrc = String(opts.focusSrc || '');
    if (quickPng && quickPng.length <= 4096) {
      qs.set('quickPng', quickPng);
    } else if (focusSrc && focusSrc.length <= 4096) {
      qs.set('focusSrc', focusSrc);
    }
    return `ui/images/images.html${qs.toString() ? `?${qs.toString()}` : ''}`;
  }

  function clearPendingPanelAction() {
    try {
      chromeApi?.storage?.session?.remove?.(PENDING_ACTION_KEY).catch?.(() => {});
    } catch { /* ignore */ }
  }

  function storeAndNotifyPendingPanelAction(tab, opts = {}) {
    if (!tab || typeof tab.id !== 'number') return;
    const quickPng = String(opts.quickPng || '').slice(0, 4096);
    const focusSrc = quickPng ? '' : String(opts.focusSrc || '').slice(0, 4096);
    if (!quickPng && !focusSrc) return;
    const payload = {
      tabId: tab.id,
      windowId: typeof tab.windowId === 'number' ? tab.windowId : -1,
      focusSrc,
      quickPng,
      ts: Date.now(),
    };
    try {
      chromeApi?.storage?.session?.set?.({ [PENDING_ACTION_KEY]: payload }).catch(() => {});
    } catch { /* ignore */ }
    try {
      chromeApi?.runtime?.sendMessage?.({ type: 'VSC_IMAGE_PANEL_ACTION', ...payload }).catch?.(() => {});
    } catch { /* ignore */ }
  }

  /**
   * Synchronously attempts to open the window-scoped Side Panel inside a user gesture turn
   * WITHOUT calling setOptions first, so Chrome's persisted browser-process `enabled` flag
   * controls whether Side Panel opens even after MV3 Service Worker cold-start!
   */
  function tryOpenWindowSidePanelSync(tab, opts = {}) {
    if (!chromeApi?.sidePanel?.open || !tab || typeof tab.windowId !== 'number') return null;
    storeAndNotifyPendingPanelAction(tab, opts);
    try {
      return chromeApi.sidePanel.open({ windowId: tab.windowId });
    } catch {
      clearPendingPanelAction();
      return null;
    }
  }

  async function openImageGalleryTab(targetTabId, opts = {}) {
    await ensureSessionReady();
    let resolvedTabId = Number.isInteger(targetTabId) && targetTabId >= 0 ? targetTabId : -1;
    let sourceTab = null;
    try {
      if (resolvedTabId >= 0) {
        sourceTab = await chromeApi.tabs.get(resolvedTabId);
      } else {
        const active = await chromeApi.tabs.query({ active: true, currentWindow: true });
        if (active?.[0]) {
          sourceTab = active[0];
          resolvedTabId = sourceTab.id;
        }
      }
    } catch { /* ignore */ }

    const mode = opts.mode || (cachedDisplayInSidePanel ? 'tab' : 'window');
    const sourceIsIncog = Boolean(sourceTab && sourceTab.incognito);
    // Never leak Incognito image URLs in tab/window query strings (browser history/session logs)
    if (sourceIsIncog && (opts.quickPng || opts.focusSrc) && sourceTab) {
      storeAndNotifyPendingPanelAction(sourceTab, { quickPng: opts.quickPng, focusSrc: opts.focusSrc });
    }
    // Detached windows explicitly pass mode=window (never mode=popup) so layout & resize behave accurately
    const pathOpts = sourceIsIncog
      ? { mode }
      : { ...opts, mode };
    const relPath = buildGalleryPath(resolvedTabId, pathOpts);
    const galleryUrl = chromeApi.runtime.getURL(relPath);

    let createdTabId = -1;
    if (mode === 'window' && chromeApi.windows?.create) {
      const isBigger = opts.biggerLayout ?? cachedBiggerLayout;
      const winOpts = {
        url: galleryUrl,
        type: 'popup',
        width: isBigger ? 816 : 516,
        height: 638,
        focused: true,
      };
      if (sourceIsIncog) winOpts.incognito = true;
      const win = await chromeApi.windows.create(winOpts);
      createdTabId = win?.tabs?.[0]?.id ?? -1;
    } else {
      const createProps = { url: galleryUrl, active: true };
      if (sourceTab && typeof sourceTab.windowId === 'number') {
        createProps.windowId = sourceTab.windowId;
        if (typeof sourceTab.index === 'number') createProps.index = sourceTab.index + 1;
      }
      const created = await chromeApi.tabs.create(createProps);
      createdTabId = created?.id ?? -1;
    }

    let dirty = false;
    if (createdTabId > 0) {
      if (sourceIsIncog) {
        galleryIncogTabIds.add(createdTabId);
        dirty = true;
      }
      if (sourceTab?.url && /^https?:\/\//i.test(sourceTab.url)) {
        try {
          galleryAllowedOriginByTabId.set(createdTabId, new URL(sourceTab.url).origin);
          dirty = true;
        } catch { /* ignore */ }
      }
    }
    if (resolvedTabId > 0) {
      if (sourceIsIncog) {
        incogTargetTabIds.add(resolvedTabId);
        knownNormalTabIds.delete(resolvedTabId);
        dirty = true;
      } else if (sourceTab) {
        knownNormalTabIds.add(resolvedTabId);
        dirty = true;
      }
      if (sourceTab?.url && /^https?:\/\//i.test(sourceTab.url)) {
        try {
          targetAllowedOriginByTabId.set(resolvedTabId, new URL(sourceTab.url).origin);
          dirty = true;
        } catch { /* ignore */ }
      }
    }
    if (dirty) persistSessionState();
    return { ok: true, tabId: createdTabId };
  }

  function handleConnect(port) {
    if (!port || typeof port.name !== 'string' || !port.name.startsWith('vsc_images/')) return;
    if (!isExtensionPageSender(port.sender, 'ui/images/images.html')) {
      try { port.disconnect(); } catch { /* ignore */ }
      return;
    }
    const targetTabId = parseInt(port.name.slice('vsc_images/'.length), 10);
    const galleryTabId = port.sender?.tab ? port.sender.tab.id : -1;

    if (galleryTabId <= 0) {
      activePanelPorts.add(port);
      if (Number.isInteger(targetTabId) && targetTabId > 0) {
        panelPortCountByTargetTab.set(targetTabId, (panelPortCountByTargetTab.get(targetTabId) || 0) + 1);
      }
    }

    port.onDisconnect.addListener(() => {
      if (Number.isInteger(targetTabId) && targetTabId >= 0) {
        chromeApi.tabs.sendMessage(targetTabId, { type: 'VSC_SCRAPER_CLEAR_HIGHLIGHT' }, { frameId: 0 }).catch(() => {});
        chromeApi.tabs.sendMessage(targetTabId, { type: 'VSC_SCRAPER_CANCEL_REGION' }, { frameId: 0 }).catch(() => {});
        chromeApi.tabs.sendMessage(targetTabId, { type: 'VSC_SCRAPER_CANCEL_DEEP_SCAN' }, { frameId: 0 }).catch(() => {});
      }
      if (Number.isInteger(galleryTabId) && galleryTabId > 0) {
        cleanupClosedTabResources(galleryTabId);
      } else {
        onPanelOrPopupPortDisconnect(port, targetTabId);
      }
    });
  }

  function handleMessage(msg, sender, sendResponse) {
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string' || !msg.type.startsWith('VSC_IMAGE_')) {
      return false;
    }
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'Forbidden' });
      return false;
    }

    const galleryTabId = sender.tab ? sender.tab.id : -1;
    const galleryWindowId = sender.tab ? sender.tab.windowId : -1;

    if (msg.type === 'VSC_IMAGE_OPEN_GALLERY') {
      const reqTabId = typeof msg.tabId === 'number' ? msg.tabId : -1;
      openImageGalleryTab(reqTabId, {
        mode: msg.mode || 'tab',
        focusSrc: msg.focusSrc || '',
        quickPng: msg.quickPng || '',
        biggerLayout: typeof msg.biggerLayout === 'boolean' ? msg.biggerLayout : undefined,
      }).then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Failed to open gallery' }));
      return true;
    }

    if (msg.type === 'VSC_IMAGE_SET_DISPLAY_MODE') {
      (async () => {
        try {
          const nextEnabled = Boolean(msg.displayInSidePanel);
          await syncGlobalSidePanelEnabled(nextEnabled);
          const tabId = Number(msg.tabId);
          if (!nextEnabled && msg.reopenCompact) {
            await openImageGalleryTab(Number.isInteger(tabId) ? tabId : -1, {
              mode: 'window',
              biggerLayout: Boolean(msg.biggerLayout),
            });
          }
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || 'Could not update display mode' });
        }
      })();
      return true;
    }

    if (msg.type === 'VSC_IMAGE_OPEN_CHROME_URL') {
      const reqUrl = String(msg.url || '');
      if (!ALLOWED_CHROME_URLS.has(reqUrl)) {
        sendResponse({ ok: false, error: 'Disallowed browser settings URL.' });
        return false;
      }
      chromeApi.tabs.create({ url: reqUrl, active: true })
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || 'Failed to open settings' }));
      return true;
    }

    if (msg.type === 'VSC_IMAGE_OPEN_EXTERNAL_TAB') {
      (async () => {
        try {
          const url = String(msg.url || '');
          const targetTabId = typeof msg.tabId === 'number' ? msg.tabId : -1;
          const active = msg.active !== false;
          if (!isSafeHttpUrl(url)) {
            sendResponse({ ok: false, error: 'Only http/https URLs can be opened.' });
            return;
          }
          const isIncog = await resolveGalleryIncognito(galleryTabId, targetTabId);
          if (isIncog) {
            const allWins = await chromeApi.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
            const incogWin = (allWins || []).find((w) => w.incognito);
            if (incogWin && typeof incogWin.id === 'number') {
              await chromeApi.tabs.create({ url, windowId: incogWin.id, active });
              if (active) await chromeApi.windows.update(incogWin.id, { focused: true }).catch(() => {});
            } else {
              await chromeApi.windows.create({ url, incognito: true, focused: active });
            }
          } else {
            await chromeApi.tabs.create({ url, active });
          }
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || 'Failed to open tab' });
        }
      })();
      return true;
    }

    if (msg.type === 'VSC_IMAGE_SET_REFERER_RULE') {
      const targetTabId = typeof msg.tabId === 'number' ? msg.tabId : -1;
      setRefererSessionRule(galleryTabId, targetTabId, String(msg.origin || ''), Boolean(msg.preferNonWebp))
        .then((ok) => sendResponse({ ok }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    if (msg.type === 'VSC_IMAGE_SCRAPE_TAB') {
      (async () => {
        try {
          await ensureSessionReady();
          const targetTabId = Number(msg.tabId);
          if (!Number.isInteger(targetTabId) || targetTabId < 0) {
            sendResponse({ ok: false, error: 'Invalid target tab.' });
            return;
          }
          const tab = await chromeApi.tabs.get(targetTabId);
          if (!tab?.url || !/^https?:\/\//i.test(tab.url)) {
            if (galleryTabId <= 0) {
              chromeApi.declarativeNetRequest?.updateSessionRules?.({ removeRuleIds: [PANEL_POPUP_DNR_RULE_ID] }).catch(() => {});
            }
            sendResponse({ ok: false, error: 'Images can only be scanned on standard http:// or https:// webpages.' });
            return;
          }

          let sourceOrigin = '';
          try { sourceOrigin = new URL(tab.url).origin; } catch { /* ignore */ }
          let dirty = false;
          if (galleryTabId > 0) {
            if (tab.incognito && !galleryIncogTabIds.has(galleryTabId)) {
              galleryIncogTabIds.add(galleryTabId);
              dirty = true;
            }
            if (sourceOrigin && galleryAllowedOriginByTabId.get(galleryTabId) !== sourceOrigin) {
              galleryAllowedOriginByTabId.set(galleryTabId, sourceOrigin);
              dirty = true;
            }
          } else if (tab.incognito || !normalizeSafeRefererOrigin(sourceOrigin)) {
            // Immediately clear shared Panel/Popup DNR image rule when switching to Incognito or non-public origin
            chromeApi.declarativeNetRequest?.updateSessionRules?.({ removeRuleIds: [PANEL_POPUP_DNR_RULE_ID] }).catch(() => {});
          }

          if (targetTabId > 0) {
            if (tab.incognito) {
              if (!incogTargetTabIds.has(targetTabId)) {
                incogTargetTabIds.add(targetTabId);
                dirty = true;
              }
              if (knownNormalTabIds.delete(targetTabId)) dirty = true;
            } else {
              if (!knownNormalTabIds.has(targetTabId)) {
                knownNormalTabIds.add(targetTabId);
                dirty = true;
              }
            }
            if (sourceOrigin && targetAllowedOriginByTabId.get(targetTabId) !== sourceOrigin) {
              targetAllowedOriginByTabId.set(targetTabId, sourceOrigin);
              dirty = true;
            }
          }
          if (dirty) persistSessionState();

          const opts = msg.options && typeof msg.options === 'object' ? msg.options : {};
          const allFrames = Boolean(opts.allFrames);

          await ensureScraperInjected(targetTabId, allFrames);
          const execResults = await chromeApi.scripting.executeScript({
            target: { tabId: targetTabId, allFrames },
            func: (scrapeOpts) => (typeof globalThis.__vscScrapeFrameNow === 'function' ? globalThis.__vscScrapeFrameNow(scrapeOpts) : null),
            args: [{ includeHighResUpgrades: opts.includeHighResUpgrades !== false }],
          });

          const merged = new Map();
          let pageTitle = tab.title || '';
          let pageUrl = tab.url || '';
          let origin = sourceOrigin;

          for (const frameRes of execResults || []) {
            const r = frameRes?.result;
            if (!r || !r.ok) continue;
            if (r.isTop) {
              if (r.title) pageTitle = r.title;
              if (r.href) pageUrl = r.href;
              if (r.origin) origin = r.origin;
            }
            for (const img of r.images || []) {
              if (!img?.src || !isAllowedScrapedImageUrl(img.src, sourceOrigin)) continue;
              const prev = merged.get(img.src);
              if (prev) {
                if (!prev.alt && img.alt) prev.alt = img.alt;
                if (!prev.title && img.title) prev.title = img.title;
                if ((img.width || 0) * (img.height || 0) > (prev.width || 0) * (prev.height || 0)) {
                  prev.width = img.width;
                  prev.height = img.height;
                  if (img.dimsExact) prev.dimsExact = true;
                }
                if ((img.fileSize || 0) > (prev.fileSize || 0)) {
                  prev.fileSize = img.fileSize;
                  if (img.sizeExact) prev.sizeExact = true;
                }
                if (!prev.mimeHint && img.mimeHint) prev.mimeHint = img.mimeHint;
                if (!prev.contentType && img.contentType) prev.contentType = img.contentType;
                if (!prev.originalBlobUrl && img.originalBlobUrl) prev.originalBlobUrl = img.originalBlobUrl;
                const prevSpec = prev.upgradedOriginal || prev.sourceType === 'html' || prev.sourceType === 'link' || prev.sourceType === 'meta' || prev.sourceType === 'network';
                const imgReal = !img.upgradedOriginal && (img.sourceType === 'img' || img.sourceType === 'picture' || img.sourceType === 'css-bg');
                if (prevSpec && imgReal) {
                  prev.sourceType = img.sourceType;
                  prev.source = img.source || img.sourceType;
                  prev.upgradedOriginal = false;
                }
              } else {
                merged.set(img.src, img);
              }
            }
          }

          sendResponse({
            ok: true,
            pageUrl,
            pageTitle,
            origin,
            incognito: Boolean(tab.incognito),
            images: Array.from(merged.values()),
          });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || 'Cannot scan this page.' });
        }
      })();
      return true;
    }

    if (msg.type === 'VSC_IMAGE_DEEP_SCAN_TAB') {
      (async () => {
        try {
          const targetTabId = Number(msg.tabId);
          if (!Number.isInteger(targetTabId) || targetTabId < 0) {
            sendResponse({ ok: false, error: 'Invalid target tab.' });
            return;
          }
          const tab = await chromeApi.tabs.get(targetTabId);
          if (!tab?.url || !/^https?:\/\//i.test(tab.url)) {
            sendResponse({ ok: false, error: 'Deep Scan requires an http:// or https:// webpage.' });
            return;
          }
          let sourceOrigin = '';
          try { sourceOrigin = new URL(tab.url).origin; } catch { /* ignore */ }
          await ensureScraperInjected(targetTabId, false);
          const res = await chromeApi.tabs.sendMessage(
            targetTabId,
            { type: 'VSC_SCRAPER_DEEP_SCAN', options: msg.options || {} },
            { frameId: 0 }
          );
          if (res && Array.isArray(res.images)) {
            res.images = res.images.filter((img) => isAllowedScrapedImageUrl(img?.src, sourceOrigin));
          }
          sendResponse(res || { ok: false, images: [] });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || 'Deep Scan failed.' });
        }
      })();
      return true;
    }

    if (msg.type === 'VSC_IMAGE_CANCEL_DEEP_SCAN') {
      const targetTabId = Number(msg.tabId);
      if (Number.isInteger(targetTabId) && targetTabId >= 0) {
        chromeApi.tabs.sendMessage(targetTabId, { type: 'VSC_SCRAPER_CANCEL_DEEP_SCAN' }, { frameId: 0 }).catch(() => {});
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'VSC_IMAGE_HIGHLIGHT_TAB') {
      const targetTabId = Number(msg.tabId);
      if (Number.isInteger(targetTabId) && targetTabId >= 0) {
        const urls = Array.isArray(msg.urls) ? msg.urls.slice(0, 300) : [];
        chromeApi.tabs.sendMessage(
          targetTabId,
          urls.length > 0 ? { type: 'VSC_SCRAPER_HIGHLIGHT', urls } : { type: 'VSC_SCRAPER_CLEAR_HIGHLIGHT' },
          { frameId: 0 }
        ).catch(() => {});
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'VSC_IMAGE_CANCEL_REGION') {
      const targetTabId = Number(msg.tabId);
      if (Number.isInteger(targetTabId) && targetTabId >= 0) {
        chromeApi.tabs.sendMessage(targetTabId, { type: 'VSC_SCRAPER_CANCEL_REGION' }, { frameId: 0 }).catch(() => {});
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'VSC_IMAGE_START_REGION_CAPTURE') {
      (async () => {
        const restoreFocus = async () => {
          if (galleryWindowId >= 0 && chromeApi.windows?.update) {
            await chromeApi.windows.update(galleryWindowId, { focused: true }).catch(() => {});
          }
          if (galleryTabId >= 0) {
            await chromeApi.tabs.update(galleryTabId, { active: true }).catch(() => {});
          }
        };
        try {
          const targetTabId = Number(msg.tabId);
          if (!Number.isInteger(targetTabId) || targetTabId < 0) {
            sendResponse({ ok: false, error: 'Invalid target tab.' });
            return;
          }
          const tab = await chromeApi.tabs.get(targetTabId);
          if (!tab?.url || !/^https?:\/\//i.test(tab.url)) {
            sendResponse({ ok: false, error: 'Region capture requires a standard webpage.' });
            return;
          }
          let sourceOrigin = '';
          try { sourceOrigin = new URL(tab.url).origin; } catch { /* ignore */ }

          if (typeof tab.windowId === 'number' && chromeApi.windows?.update) {
            await chromeApi.windows.update(tab.windowId, { focused: true }).catch(() => {});
          }
          await chromeApi.tabs.update(targetTabId, { active: true });
          await ensureScraperInjected(targetTabId, false);
          const selRes = await chromeApi.tabs.sendMessage(
            targetTabId,
            { type: 'VSC_SCRAPER_REGION_CAPTURE' },
            { frameId: 0 }
          );

          let screenshotDataUrl = '';
          let captureError = '';
          if (selRes?.ok && selRes.rect) {
            await new Promise((r) => setTimeout(r, 220));
            try {
              const activeInWin = await chromeApi.tabs.query({ active: true, windowId: tab.windowId });
              if (activeInWin?.[0]?.id === targetTabId) {
                screenshotDataUrl = await chromeApi.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
              } else {
                captureError = 'Target tab lost focus before screenshot capture.';
              }
            } catch (capErr) {
              captureError = capErr?.message || 'Could not capture visible tab screenshot.';
            }
          }

          await restoreFocus();
          if (!selRes?.ok) {
            sendResponse({ ok: false, canceled: true });
            return;
          }
          const safeHits = Array.isArray(selRes.domHits)
            ? selRes.domHits.filter((h) => isAllowedScrapedImageUrl(h?.src, sourceOrigin))
            : [];
          if (!screenshotDataUrl && safeHits.length === 0) {
            sendResponse({ ok: false, error: captureError || 'Region screenshot capture failed.' });
            return;
          }
          sendResponse({
            ok: true,
            rect: selRes.rect,
            screenshotDataUrl,
            captureError,
            domHits: safeHits,
          });
        } catch (err) {
          await restoreFocus();
          sendResponse({ ok: false, error: err?.message || 'Region capture failed.' });
        }
      })();
      return true;
    }

    if (msg.type === 'VSC_IMAGE_PROBE_HEAD') {
      (async () => {
        const targetUrl = String(msg.url || '');
        const targetTabId = typeof msg.tabId === 'number' ? msg.tabId : -1;
        const allowedOrigin = await resolveAllowedSameOrigin(galleryTabId, targetTabId);
        if (!isSafeHttpUrl(targetUrl) || isDisallowedPrivateOrLocalUrl(targetUrl, allowedOrigin)) {
          sendResponse({ ok: false, blocked: true, error: 'Blocked URL' });
          return;
        }
        const isIncog = await resolveGalleryIncognito(galleryTabId, targetTabId);
        const refererOrigin = isIncog ? '' : await resolveGalleryReferer(galleryTabId, targetTabId);
        const creds = !isIncog && isSameOriginOrSite(targetUrl, allowedOrigin) ? 'include' : 'omit';
        const cacheOpt = isIncog ? { cache: 'no-store' } : {};
        const headers = {};
        if (msg.preferNonWebp) headers.Accept = NON_WEBP_ACCEPT;
        const needDims = Boolean(msg.needDims);

        const readBoundedProbeBytes = async (resp, maxBytes) => {
          if (resp.body && typeof resp.body.getReader === 'function') {
            const reader = resp.body.getReader();
            const chunks = [];
            let total = 0;
            let complete = false;
            try {
              while (total < maxBytes) {
                const step = await reader.read();
                if (step.done) {
                  complete = true;
                  break;
                }
                if (step.value?.byteLength > 0) {
                  const remain = maxBytes - total;
                  const piece = step.value.byteLength > remain ? step.value.subarray(0, remain) : step.value;
                  chunks.push(piece);
                  total += piece.byteLength;
                  if (step.value.byteLength > remain) break;
                }
              }
            } finally {
              if (!complete) {
                reader.cancel().catch(() => {});
              }
              try { reader.releaseLock(); } catch { /* ignore */ }
            }
            const out = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              out.set(c, off);
              off += c.byteLength;
            }
            return { bytes: out, complete };
          }
          if (typeof resp.arrayBuffer === 'function') {
            const buf = await resp.arrayBuffer();
            const full = new Uint8Array(buf);
            if (full.byteLength > maxBytes) {
              return { bytes: full.subarray(0, maxBytes), complete: false };
            }
            return { bytes: full, complete: true };
          }
          return { bytes: new Uint8Array(0), complete: false };
        };

        const computeExactLength = (resp, bytesRead, streamComplete) => {
          const ce = String(resp.headers.get('content-encoding') || '').trim().toLowerCase();
          const isCompressed = Boolean(ce && ce !== 'identity');
          const crHeader = String(resp.headers.get('content-range') || '');
          const crMatch = crHeader.match(/^bytes\s+\d+-\d+\/(\d+)$/i);
          if (resp.status === 206) {
            // On 206 Partial Content, NEVER trust Content-Length (it is the slice length, e.g. 1 B or 64 KB!)
            return crMatch ? (parseInt(crMatch[1], 10) || 0) : 0;
          }
          if (crMatch) {
            const total = parseInt(crMatch[1], 10) || 0;
            if (total > 0) return total;
          }
          if (!isCompressed) {
            const cl = parseInt(resp.headers.get('content-length') || '0', 10) || 0;
            if (cl > 0) return cl;
          }
          if (streamComplete && bytesRead > 0) {
            return bytesRead;
          }
          return 0;
        };

        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 8000);
        try {
          let result = null;
          let probeBytes = new Uint8Array(0);
          let streamComplete = false;

          await withSwRefererRule(refererOrigin, targetUrl, async () => {
            const doRangeGet = async (url, maxBytes, useCreds) => {
              let rObj = await fetchSafeUrl(url, {
                method: 'GET',
                headers: { ...headers, Range: `bytes=0-${maxBytes - 1}` },
                credentials: useCreds,
                signal: ctl.signal,
                ...cacheOpt,
              }, allowedOrigin, 5);
              if (rObj.resp.status === 416) {
                if (rObj.resp.body?.cancel) rObj.resp.body.cancel().catch(() => {});
                rObj = await fetchSafeUrl(rObj.finalUrl, {
                  method: 'GET',
                  headers,
                  credentials: isIncog || rObj.redirected ? 'omit' : useCreds,
                  signal: ctl.signal,
                  ...cacheOpt,
                }, allowedOrigin, 5);
              }
              return rObj;
            };

            if (needDims) {
              result = await doRangeGet(targetUrl, PROBE_RANGE_BYTES, creds);
              if (result.resp.ok || result.resp.status === 206) {
                const readRes = await readBoundedProbeBytes(result.resp, PROBE_RANGE_BYTES);
                probeBytes = readRes.bytes;
                streamComplete = readRes.complete;

                // DSLR JPEGs occasionally carry >64 KB ICC/XMP profiles before the SOF marker
                if (
                  probeBytes.byteLength >= PROBE_RANGE_BYTES &&
                  !streamComplete &&
                  detectFormatFromBytes(probeBytes) === 'JPG' &&
                  !parseImageHeaderDimensions(probeBytes)
                ) {
                  try {
                    const extObj = await doRangeGet(
                      result.finalUrl,
                      PROBE_JPEG_EXTENDED_BYTES,
                      isIncog || result.redirected ? 'omit' : creds
                    );
                    if (extObj.resp.ok || extObj.resp.status === 206) {
                      const extRead = await readBoundedProbeBytes(extObj.resp, PROBE_JPEG_EXTENDED_BYTES);
                      if (extRead.bytes.byteLength > probeBytes.byteLength) {
                        result = extObj;
                        probeBytes = extRead.bytes;
                        streamComplete = extRead.complete;
                      }
                    } else if (extObj.resp.body?.cancel) {
                      extObj.resp.body.cancel().catch(() => {});
                    }
                  } catch { /* keep initial 64 KB probe */ }
                }
              } else if (result.resp.body?.cancel) {
                result.resp.body.cancel().catch(() => {});
              }
            } else {
              result = await fetchSafeUrl(targetUrl, {
                method: 'HEAD',
                headers,
                credentials: creds,
                signal: ctl.signal,
                ...cacheOpt,
              }, allowedOrigin, 5);

              const headStatus = result.resp.status;
              const headCe = String(result.resp.headers.get('content-encoding') || '').trim().toLowerCase();
              const headCompressed = Boolean(headCe && headCe !== 'identity');
              const headCl = parseInt(result.resp.headers.get('content-length') || '0', 10) || 0;
              const needRangeFallback =
                headStatus === 400 ||
                headStatus === 403 ||
                headStatus === 405 ||
                headStatus === 501 ||
                (result.resp.ok && (headCl === 0 || headCompressed));

              if (needRangeFallback) {
                if (result.resp.body?.cancel) result.resp.body.cancel().catch(() => {});
                const rangeObj = await doRangeGet(
                  result.finalUrl,
                  PROBE_RANGE_BYTES,
                  isIncog || result.redirected ? 'omit' : creds
                );
                if (rangeObj.resp.ok || rangeObj.resp.status === 206) {
                  result = rangeObj;
                  const readRes = await readBoundedProbeBytes(result.resp, PROBE_RANGE_BYTES);
                  probeBytes = readRes.bytes;
                  streamComplete = readRes.complete;
                } else {
                  if (rangeObj.resp.body?.cancel) rangeObj.resp.body.cancel().catch(() => {});
                  if (!result.resp.ok) result = rangeObj;
                }
              } else if (result.resp.body?.cancel) {
                result.resp.body.cancel().catch(() => {});
              }
            }
          });

          const resp = result.resp;
          const okStatus = resp.ok || resp.status === 206;
          const ct = String(resp.headers.get('content-type') || '');
          let detectedFormat = '';
          let dims = null;

          if (okStatus && probeBytes.byteLength > 0) {
            if (!hasValidImageMagicBytes(probeBytes)) {
              sendResponse({ ok: false, status: resp.status, invalidImage: true, contentType: ct });
              return;
            }
            detectedFormat = detectFormatFromBytes(probeBytes) || '';
            dims = parseImageHeaderDimensions(probeBytes);
          }

          let exactLength = okStatus ? computeExactLength(resp, probeBytes.byteLength, streamComplete) : 0;
          // Rare fallback: 206 Partial Content without Content-Range total — try quick HEAD inside Referer rule
          if (okStatus && resp.status === 206 && exactLength === 0) {
            try {
              const headObj = await withSwRefererRule(refererOrigin, result.finalUrl, () =>
                fetchSafeUrl(result.finalUrl, {
                  method: 'HEAD',
                  headers,
                  credentials: isIncog || result.redirected ? 'omit' : creds,
                  signal: ctl.signal,
                  ...cacheOpt,
                }, allowedOrigin, 3)
              );
              const hce = String(headObj.resp.headers.get('content-encoding') || '').trim().toLowerCase();
              if (headObj.resp.ok && (!hce || hce === 'identity')) {
                exactLength = parseInt(headObj.resp.headers.get('content-length') || '0', 10) || 0;
              }
              if (headObj.resp.body?.cancel) headObj.resp.body.cancel().catch(() => {});
            } catch { /* leave exactLength 0 */ }
          }

          sendResponse({
            ok: okStatus,
            status: resp.status,
            contentType: ct,
            contentLength: exactLength,
            sizeExact: exactLength > 0,
            width: dims?.width || 0,
            height: dims?.height || 0,
            dimsExact: Boolean(dims && dims.width > 0 && dims.height > 0),
            detectedFormat,
            finalUrl: result.finalUrl,
          });
        } catch (err) {
          const msgText = String(err?.message || '');
          const isBlocked =
            Boolean(err?.ssrfBlocked) ||
            /Blocked private|local network|Unsafe|Invalid redirect|Unsupported redirect|Too many redirects/i.test(msgText);
          sendResponse({
            ok: false,
            blocked: isBlocked,
            aborted: err?.name === 'AbortError',
            error: msgText || 'Probe failed',
          });
        } finally {
          clearTimeout(timer);
        }
      })();
      return true;
    }

    if (msg.type === 'VSC_IMAGE_FETCH_BYTES') {
      (async () => {
        const targetUrl = String(msg.url || '');
        const targetTabId = typeof msg.tabId === 'number' ? msg.tabId : -1;
        const allowedOrigin = await resolveAllowedSameOrigin(galleryTabId, targetTabId);
        if (!isSafeHttpUrl(targetUrl) || isDisallowedPrivateOrLocalUrl(targetUrl, allowedOrigin)) {
          sendResponse({ ok: false, blocked: true, error: 'Blocked local/private URL' });
          return;
        }
        const isIncog = await resolveGalleryIncognito(galleryTabId, targetTabId);
        const refererOrigin = isIncog ? '' : await resolveGalleryReferer(galleryTabId, targetTabId);
        const initialCreds = !isIncog && isSameOriginOrSite(targetUrl, allowedOrigin) ? 'include' : 'omit';
        const cacheOpt = isIncog ? { cache: 'no-store' } : {};
        const headers = {};
        if (msg.preferNonWebp) headers.Accept = NON_WEBP_ACCEPT;

        await withSwFetchSlot(async () => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 35000);
        try {
          const fetched = await withSwRefererRule(refererOrigin, targetUrl, async () => {
            let resObj = await fetchSafeUrl(targetUrl, {
              method: 'GET',
              headers,
              credentials: initialCreds,
              signal: ctl.signal,
              ...cacheOpt,
            }, allowedOrigin, 5);
            // Only retry with cookies on explicit user-triggered downloads when a cross-site CDN demands auth
            if (
              !isIncog &&
              initialCreds === 'omit' &&
              Boolean(msg.allowAuthRetry) &&
              (resObj.resp.status === 401 || resObj.resp.status === 403)
            ) {
              if (resObj.resp.body?.cancel) resObj.resp.body.cancel().catch(() => {});
              resObj = await fetchSafeUrl(targetUrl, {
                method: 'GET',
                headers,
                credentials: 'include',
                signal: ctl.signal,
              }, allowedOrigin, 5);
            }
            return resObj;
          });
          const resp = fetched.resp;
          if (!resp.ok) {
            if (resp.body?.cancel) resp.body.cancel().catch(() => {});
            sendResponse({ ok: false, error: `HTTP ${resp.status}` });
            return;
          }
          const ct = String(resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
          const cl = parseInt(resp.headers.get('content-length') || '0', 10) || 0;
          if (cl > MAX_FETCH_BYTES) {
            if (resp.body?.cancel) resp.body.cancel().catch(() => {});
            sendResponse({ ok: false, error: 'Image exceeds 50 MB download limit.' });
            return;
          }

          let bytes;
          if (resp.body && typeof resp.body.getReader === 'function') {
            const reader = resp.body.getReader();
            const chunks = [];
            let total = 0;
            try {
              while (true) {
                const step = await reader.read();
                if (step.done) break;
                if (step.value?.byteLength > 0) {
                  total += step.value.byteLength;
                  if (total > MAX_FETCH_BYTES) {
                    reader.cancel().catch(() => {});
                    sendResponse({ ok: false, error: 'Image exceeds 50 MB download limit.' });
                    return;
                  }
                  chunks.push(step.value);
                }
              }
            } finally {
              try { reader.releaseLock(); } catch { /* ignore */ }
            }
            bytes = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) {
              bytes.set(c, off);
              off += c.byteLength;
            }
          } else {
            const buf = await resp.arrayBuffer();
            if (buf.byteLength > MAX_FETCH_BYTES) {
              sendResponse({ ok: false, error: 'Image exceeds 50 MB download limit.' });
              return;
            }
            bytes = new Uint8Array(buf);
          }

          if (!hasValidImageMagicBytes(bytes)) {
            sendResponse({ ok: false, error: 'Response payload does not match a valid image signature.' });
            return;
          }

          const detectedFormat = detectFormatFromBytes(bytes) || '';
          const dims = parseImageHeaderDimensions(bytes);
          const safeContentType = detectedFormat
            ? formatToMime(detectedFormat)
            : ct.startsWith('image/')
              ? ct
              : 'application/octet-stream';

          if (msg.preferCache === true) {
            try {
              const cacheKey = await storeBytesInTransferCache(bytes, safeContentType);
              if (cacheKey) {
                sendResponse({
                  ok: true,
                  cacheKey,
                  contentType: safeContentType,
                  byteLength: bytes.byteLength,
                  detectedFormat,
                  width: dims?.width || 0,
                  height: dims?.height || 0,
                });
                return;
              }
            } catch { /* fall through to base64 */ }
          }

          sendResponse({
            ok: true,
            base64: uint8ToBase64(bytes),
            contentType: safeContentType,
            byteLength: bytes.byteLength,
            detectedFormat,
            width: dims?.width || 0,
            height: dims?.height || 0,
          });
        } catch (err) {
          const msgText = String(err?.message || '');
          const isBlocked =
            Boolean(err?.ssrfBlocked) ||
            /Blocked private|local network|Unsafe|Invalid redirect|Unsupported redirect|Too many redirects/i.test(msgText);
          sendResponse({ ok: false, blocked: isBlocked, error: msgText || 'Fetch failed' });
        } finally {
          clearTimeout(timer);
        }
        });
      })();
      return true;
    }

    if (msg.type === 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME') {
      const rawUrl = String(msg.url || '');
      if (!isAllowedExtensionBlobUrl(rawUrl)) {
        sendResponse({
          ok: false,
          requireBlobFetch: true,
          error: 'Verified extension blob download required.',
        });
        return false;
      }
      const safeFilename = sanitizeRelativeDownloadPath(msg.filename);
      const regRes = registerPendingDownloadFilename(rawUrl, safeFilename);
      sendResponse(regRes);
      return false;
    }

    if (msg.type === 'VSC_IMAGE_UNREGISTER_DOWNLOAD_FILENAME') {
      const rawUrl = String(msg.url || '');
      if (!isAllowedExtensionBlobUrl(rawUrl)) {
        sendResponse({ ok: false, error: 'Verified extension blob download required.' });
        return false;
      }
      clearPendingDownloadFilename(rawUrl);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'VSC_IMAGE_DOWNLOAD') {
      (async () => {
        const rawUrl = String(msg.url || '');
        let registeredPending = false;
        try {
          // Strictly require verified extension-origin blob: URLs (no TOCTOU http/https or unsanitized data: fallback)
          if (!isAllowedExtensionBlobUrl(rawUrl)) {
            sendResponse({
              ok: false,
              requireBlobFetch: true,
              error: 'Verified extension blob download required.',
            });
            return;
          }

          const safeFilename = sanitizeRelativeDownloadPath(msg.filename);
          if (typeof chromeApi?.downloads?.onDeterminingFilename?.addListener === 'function') {
            registeredPending = registerPendingDownloadFilename(rawUrl, safeFilename).ok;
          }
          const dlId = await chromeApi.downloads.download({
            url: rawUrl,
            filename: safeFilename,
            conflictAction: 'uniquify',
            saveAs: false,
          });
          if (typeof dlId !== 'number') {
            if (registeredPending) clearPendingDownloadFilename(rawUrl);
            sendResponse({
              ok: false,
              downloadId: dlId,
              error: chromeApi?.runtime?.lastError?.message || 'Browser rejected download',
            });
            return;
          }
          sendResponse({ ok: true, downloadId: dlId });
        } catch (err) {
          if (registeredPending) clearPendingDownloadFilename(rawUrl);
          sendResponse({ ok: false, error: err?.message || 'Browser download failed' });
        }
      })();
      return true;
    }

    return false;
  }

  async function onStartupOrInstalled() {
    await ensureSessionReady();
    await syncGlobalSidePanelEnabled(cachedDisplayInSidePanel);
    await Promise.all([sweepOrphanedDnrRules({ preservePanelRule: false }), clearStaleTransferCache()]);
  }

  function registerListeners() {
    // Reconcile action/sidePanel behavior once on cold SW boot (stale cache/DNR cleanup runs awaited inside ensureSessionReady)
    ensureSessionReady()
      .then(() => syncGlobalSidePanelEnabled(cachedDisplayInSidePanel))
      .catch(() => {});

    chromeApi?.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes?.[PREFS_STORAGE_KEY]?.newValue) {
        const next = changes[PREFS_STORAGE_KEY].newValue;
        if (typeof next.biggerLayout === 'boolean') cachedBiggerLayout = next.biggerLayout;
        if (typeof next.displayInSidePanel === 'boolean' && next.displayInSidePanel !== cachedDisplayInSidePanel) {
          syncGlobalSidePanelEnabled(next.displayInSidePanel);
        }
      }
    });

    chromeApi?.contextMenus?.onClicked.addListener((info, tab) => {
      if (!tab || tab.id < 0) return;
      const opts =
        info.menuItemId === 'vsc_save_image_as_png'
          ? { quickPng: info.srcUrl || '' }
          : info.menuItemId === 'vsc_scan_page_images'
            ? { focusSrc: info.srcUrl || '' }
            : null;
      if (!opts) return;

      const p = tryOpenWindowSidePanelSync(tab, opts);
      if (p) {
        p.catch(() => {
          clearPendingPanelAction();
          openImageGalleryTab(tab.id, { ...opts, mode: 'window' });
        });
        return;
      }
      openImageGalleryTab(tab.id, { ...opts, mode: 'window' });
    });

    chromeApi?.commands?.onCommand.addListener((command, tab) => {
      if (command !== 'open-image-downloader') return;
      const p = tryOpenWindowSidePanelSync(tab);
      if (p) {
        p.catch(() => {
          clearPendingPanelAction();
          openImageGalleryTab(tab?.id ?? -1, { mode: 'window' });
        });
        return;
      }
      openImageGalleryTab(tab?.id ?? -1, { mode: 'window' });
    });

    // Fallback when toolbar click fires without popup (e.g. if openPanelOnActionClick is unsupported or popup state reset)
    chromeApi?.action?.onClicked?.addListener((tab) => {
      if (!cachedDisplayInSidePanel) {
        syncGlobalSidePanelEnabled(false);
        openImageGalleryTab(tab?.id ?? -1, { mode: 'window' });
        return;
      }
      const p = tryOpenWindowSidePanelSync(tab);
      if (p) {
        p.catch(() => openImageGalleryTab(tab?.id ?? -1, { mode: 'window' }));
        return;
      }
      openImageGalleryTab(tab?.id ?? -1, { mode: 'window' });
    });

    chromeApi?.tabs?.onRemoved.addListener((closedTabId) => {
      cleanupClosedTabResources(closedTabId);
    });

    chromeApi?.runtime?.onConnect.addListener(handleConnect);
    chromeApi?.runtime?.onMessage.addListener(handleMessage);
  }

  return {
    registerListeners,
    onStartupOrInstalled,
    openImageGalleryTab,
    handleConnect,
    handleMessage,
    resolveGalleryIncognito,
    setRefererSessionRule,
    sweepOrphanedDnrRules,
    syncGlobalSidePanelEnabled,
    PANEL_POPUP_DNR_RULE_ID,
  };
}

let defaultCoordinator = null;

function getDefaultCoordinator() {
  if (!defaultCoordinator) {
    defaultCoordinator = createImageDownloaderCoordinator();
  }
  return defaultCoordinator;
}

export function installImageContextMenus() {
  if (!chrome.contextMenus) return;
  try {
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError;
      try {
        chrome.contextMenus.create({
          id: 'vsc_scan_page_images',
          title: 'Scan & Download Page Images',
          contexts: ['page', 'frame', 'image'],
        }, () => { void chrome.runtime.lastError; });
        chrome.contextMenus.create({
          id: 'vsc_save_image_as_png',
          title: 'Save Image as PNG',
          contexts: ['image'],
        }, () => { void chrome.runtime.lastError; });
      } catch { /* ignore */ }
    });
  } catch { /* ignore */ }
}

export async function onImageDownloaderLifecycleInit() {
  return getDefaultCoordinator().onStartupOrInstalled();
}

export function initImageDownloaderBackground() {
  getDefaultCoordinator().registerListeners();
}
