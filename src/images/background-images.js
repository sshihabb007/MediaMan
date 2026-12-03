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
  hasValidImageMagicBytes,
  sanitizeRelativeDownloadPath,
} from './url-safety.js';

const DNR_RULE_BASE = 2410000;
const DNR_RULE_SPAN = 90000;
const SW_DNR_RULE_BASE = 2500000;
const SW_DNR_RULE_SPAN = 9999;
const PANEL_POPUP_DNR_RULE_ID = 2515000;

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

  let cachedDisplayInSidePanel = true;
  let cachedBiggerLayout = false;
  let swRuleCounter = 0;
  let sessionReadyPromise = null;
  let desiredSidePanelState = null;
  let sidePanelSyncPromise = null;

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
  async function sweepOrphanedDnrRules() {
    if (!chromeApi?.declarativeNetRequest?.getSessionRules) return;
    try {
      const [rules, openTabs] = await Promise.all([
        chromeApi.declarativeNetRequest.getSessionRules(),
        chromeApi.tabs?.query ? chromeApi.tabs.query({}).catch(() => []) : Promise.resolve([]),
      ]);
      const openTabIds = new Set((openTabs || []).map((t) => t.id).filter((id) => Number.isInteger(id) && id > 0));
      const stale = [];
      for (const r of rules || []) {
        if (!r || typeof r.id !== 'number') continue;
        if (r.id === PANEL_POPUP_DNR_RULE_ID) {
          if (activePanelPorts.size === 0) stale.push(r.id);
          continue;
        }
        if (r.id >= SW_DNR_RULE_BASE && r.id < SW_DNR_RULE_BASE + SW_DNR_RULE_SPAN) {
          if (!inFlightSwRuleIds.has(r.id)) stale.push(r.id);
          continue;
        }
        if (r.id >= DNR_RULE_BASE && r.id < DNR_RULE_BASE + DNR_RULE_SPAN) {
          const ruleTabIds = r.condition?.tabIds || [];
          const stillOpen = ruleTabIds.some((tid) => openTabIds.has(tid));
          if (!stillOpen) stale.push(r.id);
        }
      }
      if (stale.length > 0) {
        await chromeApi.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
      }
    } catch { /* ignore */ }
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
   * If a target tab was closed and was never confirmed as a normal tab, fails closed (returns true).
   */
  async function resolveGalleryIncognito(galleryTabId, targetTabId) {
    await ensureSessionReady();
    if (Number.isInteger(galleryTabId) && galleryTabId > 0 && galleryIncogTabIds.has(galleryTabId)) {
      return true;
    }
    if (Number.isInteger(targetTabId) && targetTabId > 0 && incogTargetTabIds.has(targetTabId)) {
      return true;
    }
    if (Number.isInteger(targetTabId) && targetTabId >= 0) {
      try {
        const t = await chromeApi.tabs.get(targetTabId);
        if (t) return Boolean(t.incognito);
      } catch {
        // Tab closed or inaccessible: fail closed unless explicitly verified as normal earlier
        if (!knownNormalTabIds.has(targetTabId)) {
          return true;
        }
      }
    }
    return false;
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
    const condition = {
      urlFilter: '|http*',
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
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Installs an ephemeral SW-scoped (`tabIds: [-1]`) DNR Referer rule narrowed to the exact
   * target URL (when free of DNR wildcard characters) to prevent concurrent Normal + Incognito
   * SW fetches to shared CDNs from cross-contaminating Referer headers.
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
      const exactCandidate = parsed.href;
      if (exactCandidate.length <= 512 && !/[*|^]/.test(exactCandidate)) {
        urlFilter = `|${exactCandidate}|`;
      } else {
        urlFilter = `|${parsed.origin}/`;
      }
    } catch {
      return fn();
    }

    const ruleId = SW_DNR_RULE_BASE + (swRuleCounter++ % SW_DNR_RULE_SPAN);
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
        chromeApi.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
      }
    }
  }

  async function cleanupClosedTabResources(closedTabId) {
    await ensureSessionReady();
    let dirty = false;
    if (galleryIncogTabIds.delete(closedTabId)) dirty = true;
    if (galleryAllowedOriginByTabId.delete(closedTabId)) dirty = true;
    if (galleryRefererByTabId.delete(closedTabId)) dirty = true;

    // Also prune target-tab maps once zero panel/popup ports still reference this closed tab
    const refs = panelPortCountByTargetTab.get(closedTabId) || 0;
    if (refs === 0) {
      if (incogTargetTabIds.delete(closedTabId)) dirty = true;
      if (knownNormalTabIds.delete(closedTabId)) dirty = true;
      if (targetAllowedOriginByTabId.delete(closedTabId)) dirty = true;
      if (targetRefererByTabId.delete(closedTabId)) dirty = true;
    }
    if (dirty) persistSessionState();

    const ruleId = ruleIdForGalleryTab(closedTabId);
    if (ruleId >= 0 && chromeApi?.declarativeNetRequest?.updateSessionRules) {
      chromeApi.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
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

    for (let hop = 0; hop <= maxHops; hop++) {
      if (!isSafeHttpUrl(currentUrl) || isDisallowedPrivateOrLocalUrl(currentUrl, effectiveAllowedOrigin)) {
        throw new Error('Blocked private or local network URL');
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
          throw new Error('Too many redirects or invalid redirect');
        }
        const nextUrl = new URL(loc, currentUrl).href;
        const nextOrigin = new URL(nextUrl).origin;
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
    throw new Error('Redirect limit exceeded');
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
    // Detached windows explicitly pass mode=window (never mode=popup) so layout & resize behave accurately
    const relPath = buildGalleryPath(resolvedTabId, { ...opts, mode });
    const galleryUrl = chromeApi.runtime.getURL(relPath);
    const sourceIsIncog = Boolean(sourceTab && sourceTab.incognito);

    let createdTabId = -1;
    if (mode === 'window' && chromeApi.windows?.create) {
      const isBigger = opts.biggerLayout ?? cachedBiggerLayout;
      const win = await chromeApi.windows.create({
        url: galleryUrl,
        type: 'popup',
        width: isBigger ? 816 : 516,
        height: 638,
        focused: true,
      });
      createdTabId = win?.tabs?.[0]?.id ?? -1;
    } else {
      const createProps = { url: galleryUrl, active: true };
      if (sourceTab && !sourceIsIncog && typeof sourceTab.windowId === 'number') {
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
              if (!img?.src) continue;
              if (/^https?:\/\//i.test(img.src) && isDisallowedPrivateOrLocalUrl(img.src, sourceOrigin)) continue;
              const prev = merged.get(img.src);
              if (prev) {
                if (!prev.alt && img.alt) prev.alt = img.alt;
                if (!prev.title && img.title) prev.title = img.title;
                if ((img.width || 0) > (prev.width || 0)) prev.width = img.width;
                if ((img.height || 0) > (prev.height || 0)) prev.height = img.height;
                if (!prev.originalBlobUrl && img.originalBlobUrl) prev.originalBlobUrl = img.originalBlobUrl;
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
            res.images = res.images.filter(
              (img) => img?.src && (!/^https?:\/\//i.test(img.src) || !isDisallowedPrivateOrLocalUrl(img.src, sourceOrigin))
            );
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
            ? selRes.domHits.filter((h) => h?.src && (!/^https?:\/\//i.test(h.src) || !isDisallowedPrivateOrLocalUrl(h.src, sourceOrigin)))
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
          sendResponse({ ok: false, error: 'Blocked URL' });
          return;
        }
        const isIncog = await resolveGalleryIncognito(galleryTabId, targetTabId);
        const refererOrigin = isIncog ? '' : await resolveGalleryReferer(galleryTabId, targetTabId);
        const headers = {};
        if (msg.preferNonWebp) headers.Accept = NON_WEBP_ACCEPT;

        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 5000);
        try {
          const result = await withSwRefererRule(refererOrigin, targetUrl, async () => {
            let resObj = await fetchSafeUrl(targetUrl, {
              method: 'HEAD',
              headers,
              credentials: isIncog ? 'omit' : 'include',
              signal: ctl.signal,
            }, allowedOrigin, 5);
            if (resObj.resp.status === 405 || resObj.resp.status === 501) {
              if (resObj.resp.body?.cancel) resObj.resp.body.cancel().catch(() => {});
              resObj = await fetchSafeUrl(resObj.finalUrl, {
                method: 'GET',
                headers: { ...headers, Range: 'bytes=0-0' },
                credentials: isIncog || resObj.redirected ? 'omit' : 'include',
                signal: ctl.signal,
              }, allowedOrigin, 5);
            }
            return resObj;
          });
          const resp = result.resp;
          const ct = String(resp.headers.get('content-type') || '');
          let cl = parseInt(resp.headers.get('content-length') || '0', 10) || 0;
          const crMatch = String(resp.headers.get('content-range') || '').match(/\/(\d+)$/);
          if (crMatch) cl = parseInt(crMatch[1], 10) || cl;
          if (resp.body?.cancel) resp.body.cancel().catch(() => {});
          sendResponse({ ok: resp.ok || resp.status === 206, status: resp.status, contentType: ct, contentLength: cl });
        } catch {
          sendResponse({ ok: false });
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
          sendResponse({ ok: false, error: 'Blocked local/private URL' });
          return;
        }
        const isIncog = await resolveGalleryIncognito(galleryTabId, targetTabId);
        const refererOrigin = isIncog ? '' : await resolveGalleryReferer(galleryTabId, targetTabId);
        const headers = {};
        if (msg.preferNonWebp) headers.Accept = NON_WEBP_ACCEPT;

        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 22000);
        try {
          const { resp } = await withSwRefererRule(refererOrigin, targetUrl, () =>
            fetchSafeUrl(targetUrl, {
              method: 'GET',
              headers,
              credentials: isIncog ? 'omit' : 'include',
              signal: ctl.signal,
            }, allowedOrigin, 5)
          );
          if (!resp.ok) {
            if (resp.body?.cancel) resp.body.cancel().catch(() => {});
            sendResponse({ ok: false, error: `HTTP ${resp.status}` });
            return;
          }
          const ct = String(resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
          const cl = parseInt(resp.headers.get('content-length') || '0', 10) || 0;
          const MAX_BYTES = 25 * 1024 * 1024;
          if (cl > MAX_BYTES) {
            if (resp.body?.cancel) resp.body.cancel().catch(() => {});
            sendResponse({ ok: false, error: 'Image exceeds 25 MB in-browser conversion limit.' });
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
                  if (total > MAX_BYTES) {
                    reader.cancel().catch(() => {});
                    sendResponse({ ok: false, error: 'Image exceeds 25 MB in-browser conversion limit.' });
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
            if (buf.byteLength > MAX_BYTES) {
              sendResponse({ ok: false, error: 'Image exceeds 25 MB in-browser conversion limit.' });
              return;
            }
            bytes = new Uint8Array(buf);
          }

          if (!hasValidImageMagicBytes(bytes)) {
            sendResponse({ ok: false, error: 'Response payload does not match a valid image signature.' });
            return;
          }
          sendResponse({
            ok: true,
            base64: uint8ToBase64(bytes),
            contentType: ct.startsWith('image/') ? ct : 'application/octet-stream',
            byteLength: bytes.byteLength,
          });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || 'Fetch failed' });
        } finally {
          clearTimeout(timer);
        }
      })();
      return true;
    }

    if (msg.type === 'VSC_IMAGE_DOWNLOAD') {
      (async () => {
        try {
          const targetTabId = typeof msg.tabId === 'number' ? msg.tabId : -1;
          const isIncog = await resolveGalleryIncognito(galleryTabId, targetTabId);
          const allowedOrigin = await resolveAllowedSameOrigin(galleryTabId, targetTabId);

          const rawUrl = String(msg.url || '');
          const extOrigin = new URL(chromeApi.runtime.getURL('')).origin;
          const isAllowedBlob = rawUrl.startsWith(`blob:${extOrigin}/`);
          const isAllowedData = /^data:image\//i.test(rawUrl);
          const isAllowedHttp = isSafeHttpUrl(rawUrl) && !isDisallowedPrivateOrLocalUrl(rawUrl, allowedOrigin);
          if (!isAllowedBlob && !isAllowedData && !isAllowedHttp) {
            sendResponse({ ok: false, error: 'Disallowed download URL' });
            return;
          }

          let downloadUrl = rawUrl;
          if (isAllowedHttp) {
            if (isIncog) {
              sendResponse({ ok: false, requireBlobFetch: true, error: 'Incognito isolation requires blob download.' });
              return;
            }
            const ctl = new AbortController();
            const timer = setTimeout(() => ctl.abort(), 8000);
            try {
              const refererOrigin = await resolveGalleryReferer(galleryTabId, targetTabId);
              const { resp, finalUrl } = await withSwRefererRule(refererOrigin, rawUrl, () =>
                fetchSafeUrl(rawUrl, { method: 'HEAD', credentials: 'include', signal: ctl.signal }, allowedOrigin, 5)
              );
              if (resp.body?.cancel) resp.body.cancel().catch(() => {});
              const ct = String(resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
              if (!resp.ok || (ct && !ct.startsWith('image/') && ct !== 'application/octet-stream')) {
                sendResponse({ ok: false, requireBlobFetch: true, error: 'Requires verified blob fetch.' });
                return;
              }
              downloadUrl = finalUrl;
            } catch {
              sendResponse({ ok: false, requireBlobFetch: true, error: 'Requires verified blob fetch.' });
              return;
            } finally {
              clearTimeout(timer);
            }
          }

          const safeFilename = sanitizeRelativeDownloadPath(msg.filename);
          const dlId = await chromeApi.downloads.download({
            url: downloadUrl,
            filename: safeFilename,
            conflictAction: 'uniquify',
            saveAs: false,
          });
          sendResponse({ ok: typeof dlId === 'number', downloadId: dlId });
        } catch (err) {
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
    await sweepOrphanedDnrRules();
  }

  function registerListeners() {
    // Reconcile action/sidePanel behavior once on cold SW boot (covers disable/re-enable in chrome://extensions)
    ensureSessionReady().then(() => syncGlobalSidePanelEnabled(cachedDisplayInSidePanel)).catch(() => {});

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
