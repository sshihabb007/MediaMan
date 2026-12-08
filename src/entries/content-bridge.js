import { isBlacklisted } from '../utils/blacklist.js';
import { matchSiteRule, hasPathScopedSitePatterns } from '../utils/site-pattern.js';
import {
  createDefaultSitePositions,
  normalizePosition,
  normalizeSitePositions,
  resolveSitePosition,
} from '../core/position.js';
import { initPageImageHoverOverlay } from '../images/page-hover-overlay.js';

const SPEED_MIN = 0.07;
const SPEED_MAX = 16;
const WRITE_MIN_INTERVAL_MS = 1500;
const MAX_WRITES_PER_DOC = 20;
const RE_EVAL_MIN_INTERVAL_MS = 120;

const SAFE_PUBLIC_KEYS = [
  'schemaVersion',
  'rememberSpeed',
  'exclusiveKeys',
  'audioBoolean',
  'startHidden',
  'controllerOpacity',
  'controllerButtonSize',
  'keyBindings',
  'defaultLogLevel',
  'logLevel',
];

const ALLOWED_MAIN_MESSAGES = new Set([
  'VSC_SET_SPEED',
  'VSC_ADJUST_SPEED',
  'VSC_RESET_SPEED',
  'VSC_TOGGLE_DISPLAY',
  'VSC_TEARDOWN',
]);

function positionKey(pos) {
  if (!pos) return '';
  return `${pos.anchor}|${pos.offsetX}|${pos.offsetY}`;
}

const docEl = document.documentElement;
let bridgeInitialized = false;

function isContextInvalidated(error) {
  return Boolean(error?.message?.includes('Extension context invalidated'));
}

function dispatchAbort() {
  docEl.dispatchEvent(new CustomEvent('VSC_SETTINGS_READY', { detail: { abort: true } }));
}

function isDeepScanHiddenIframe() {
  try {
    return window.frameElement?.id === 'vsc-img-deep-scan-iframe';
  } catch {
    return false;
  }
}

function subtreeHasMedia(root, maxDepth = 4, onShadowRoot = null) {
  if (!root) return false;
  if (root.nodeType === 1) {
    if (root.tagName === 'VIDEO' || root.tagName === 'AUDIO') return true;
    if (!root.firstElementChild && !root.shadowRoot) return false;
    if (typeof root.getElementsByTagName === 'function') {
      if (root.getElementsByTagName('video').length > 0 || root.getElementsByTagName('audio').length > 0) {
        return true;
      }
    }
    if (root.shadowRoot && root.tagName !== 'VSC-CONTROLLER') {
      if (onShadowRoot) onShadowRoot(root.shadowRoot);
      if (maxDepth > 0 && subtreeHasMedia(root.shadowRoot, maxDepth - 1, onShadowRoot)) {
        return true;
      }
    }
    if (!root.firstElementChild || maxDepth <= 0) return false;
  } else if (root.nodeType === 11 || root.nodeType === 9) {
    if (typeof root.querySelector === 'function' && root.querySelector('video,audio')) {
      return true;
    }
  }
  if (maxDepth <= 0) return false;
  const doc = root.ownerDocument || (root.nodeType === 9 ? root : document);
  const walker = doc.createTreeWalker(root, 1 /* SHOW_ELEMENT */);
  let cur = walker.nextNode();
  let steps = 0;
  while (cur && steps < 4000) {
    steps++;
    if (cur.shadowRoot && cur.tagName !== 'VSC-CONTROLLER') {
      if (onShadowRoot) onShadowRoot(cur.shadowRoot);
      if (subtreeHasMedia(cur.shadowRoot, maxDepth - 1, onShadowRoot)) return true;
    }
    cur = walker.nextNode();
  }
  return false;
}

function computeResolvedSpeed(settings, href) {
  const match = matchSiteRule(settings?.siteRules, href);
  if (match && match.enabled === false) {
    return { disabled: true, speed: null };
  }
  if (match && typeof match.speed === 'number' && Number.isFinite(match.speed)) {
    return {
      disabled: false,
      speed: Math.min(Math.max(Math.round(match.speed * 100) / 100, SPEED_MIN), SPEED_MAX),
    };
  }
  return { disabled: false, speed: null };
}

function computeResolvedPosition(settings, href) {
  const defaultPos = normalizePosition(settings?.defaultPosition);
  const sitePositions = Array.isArray(settings?.sitePositions)
    ? normalizeSitePositions(settings.sitePositions)
    : createDefaultSitePositions();
  return resolveSitePosition(sitePositions, defaultPos, href);
}

/**
 * Projects strictly per-page public settings into the untrusted MAIN world.
 * Never exposes siteRules, sitePositions, blacklist, enabled, or Incognito lastSpeed.
 */
function projectPublicSettings(settings, href, isIncognito, precomputedSpeed) {
  const projected = {};
  for (const key of SAFE_PUBLIC_KEYS) {
    if (key in settings) projected[key] = settings[key];
  }
  if (settings.rememberSpeed === true && !isIncognito && typeof settings.lastSpeed === 'number') {
    projected.lastSpeed = settings.lastSpeed;
  }
  const speed = precomputedSpeed !== undefined ? precomputedSpeed : computeResolvedSpeed(settings, href).speed;
  projected.siteDefaultSpeed = speed;
  projected.resolvedPosition = computeResolvedPosition(settings, href);
  projected.hasPathScopedRules =
    hasPathScopedSitePatterns(settings?.siteRules) ||
    hasPathScopedSitePatterns(settings?.sitePositions);
  projected.siteRules = [];
  projected.sitePositions = [];
  return projected;
}

function init() {
  try {
    if (bridgeInitialized || !docEl) return;
    bridgeInitialized = true;

    // Inherited about: frames and hidden Deep Scan helper iframes fail closed with zero listeners.
    if (location.protocol === 'about:' || isDeepScanHiddenIframe()) {
      return;
    }

    // Lazily attach the single passive pointermove listener for on-page quick image download (top-frame only).
    if (window === window.top) {
      initPageImageHoverOverlay();
    }

    const isIncognito = Boolean(chrome.extension?.inIncognitoContext);
    let disabledForDocument = false;
    let bridgeActive = false;
    let runtimeRequested = false;
    let sentinelObserver = null;
    const sentinelShadowObservers = new Map();
    let cachedRawSettings = null;
    let lastRelayedSpeed = null;
    let lastRelayedPosKey = '';
    let lastEvaluatedPathKey = `${location.origin}${location.pathname}${location.search}`;
    let lastReEvalAt = 0;
    let reEvalTrailingTimer = 0;
    let writeCount = 0;
    let lastWrittenSpeed = null;
    let pendingWriteSpeed = null;
    let writeTimer = 0;
    let lastWriteAt = 0;
    let activeListenersAttached = false;

    function isDisabledForHref(raw, href) {
      if (!raw || disabledForDocument || raw.enabled === false) {
        return { disabled: true, speed: null };
      }
      const blacklisted = !raw.siteRules && isBlacklisted(raw.blacklist, href);
      if (blacklisted) return { disabled: true, speed: null };
      return computeResolvedSpeed(raw, href);
    }

    function stopSentinel() {
      if (sentinelObserver) {
        sentinelObserver.disconnect();
        sentinelObserver = null;
      }
      for (const obs of sentinelShadowObservers.values()) {
        try { obs.disconnect(); } catch { /* ignore */ }
      }
      sentinelShadowObservers.clear();
    }

    function teardownBridge({ keepTopHostListener = false } = {}) {
      stopSentinel();
      bridgeActive = false;
      if (writeTimer) {
        clearTimeout(writeTimer);
        writeTimer = 0;
      }
      if (reEvalTrailingTimer) {
        clearTimeout(reEvalTrailingTimer);
        reEvalTrailingTimer = 0;
      }
      pendingWriteSpeed = null;
      cachedRawSettings = null;
      if (activeListenersAttached) {
        activeListenersAttached = false;
        docEl.removeEventListener('VSC_REQUEST_SETTINGS', handleRequestSettings);
        docEl.removeEventListener('VSC_RE_EVALUATE_URL', handleReEvaluateUrl);
        docEl.removeEventListener('VSC_WRITE_STORAGE', handleWriteStorage);
        try { chrome.storage?.onChanged?.removeListener(handleStorageChanged); } catch { /* ignore */ }
      }
      if (!keepTopHostListener) {
        try { chrome.runtime?.onMessage?.removeListener(handleRuntimeMessage); } catch { /* ignore */ }
      }
    }

    const handleRequestSettings = () => {
      if (!cachedRawSettings || disabledForDocument) {
        dispatchAbort();
        return;
      }
      const evalRes = isDisabledForHref(cachedRawSettings, location.href);
      if (evalRes.disabled) {
        disabledForDocument = true;
        dispatchAbort();
        teardownBridge({ keepTopHostListener: window === window.top });
        return;
      }

      const publicSettings = projectPublicSettings(cachedRawSettings, location.href, isIncognito, evalRes.speed);
      lastRelayedSpeed = publicSettings.siteDefaultSpeed;
      lastRelayedPosKey = positionKey(publicSettings.resolvedPosition);
      lastEvaluatedPathKey = `${location.origin}${location.pathname}${location.search}`;
      bridgeActive = true;
      docEl.dispatchEvent(
        new CustomEvent('VSC_SETTINGS_READY', {
          detail: {
            settings: publicSettings,
            hostname: location.hostname.replace(/^www\./, ''),
          },
        })
      );
    };

    const handleReEvaluateUrl = () => {
      if (!bridgeActive || !cachedRawSettings) return;
      // Ignore hash-only mutations; coalesce rapid SPA pushState/replaceState bursts via a single trailing timer
      const pathKey = `${location.origin}${location.pathname}${location.search}`;
      if (pathKey === lastEvaluatedPathKey) return;
      const now = Date.now();
      const elapsed = now - lastReEvalAt;
      if (elapsed < RE_EVAL_MIN_INTERVAL_MS) {
        if (!reEvalTrailingTimer) {
          reEvalTrailingTimer = setTimeout(() => {
            reEvalTrailingTimer = 0;
            handleReEvaluateUrl();
          }, RE_EVAL_MIN_INTERVAL_MS - elapsed);
        }
        return;
      }
      if (reEvalTrailingTimer) {
        clearTimeout(reEvalTrailingTimer);
        reEvalTrailingTimer = 0;
      }
      lastEvaluatedPathKey = pathKey;
      lastReEvalAt = now;

      const evalRes = isDisabledForHref(cachedRawSettings, location.href);
      if (evalRes.disabled) {
        disabledForDocument = true;
        docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: { type: 'VSC_TEARDOWN' } }));
        teardownBridge({ keepTopHostListener: window === window.top });
        return;
      }
      const pos = computeResolvedPosition(cachedRawSettings, location.href);
      const nextPosKey = positionKey(pos);
      const detail = {};
      if (evalRes.speed !== lastRelayedSpeed) {
        lastRelayedSpeed = evalRes.speed;
        detail.siteDefaultSpeed = { newValue: evalRes.speed };
      }
      if (nextPosKey !== lastRelayedPosKey) {
        lastRelayedPosKey = nextPosKey;
        detail.resolvedPosition = { newValue: pos };
      }
      if (Object.keys(detail).length > 0) {
        docEl.dispatchEvent(new CustomEvent('VSC_STORAGE_CHANGED', { detail }));
      }
    };

    const handleStorageChanged = (changes, namespace) => {
      if (namespace !== 'sync' || !changes) return;

      // Fast-exit when only lastSpeed changed so speed adjustments in one tab never wake regexes across all tabs
      const keys = Object.keys(changes);
      if (keys.length === 1 && keys[0] === 'lastSpeed') {
        if (cachedRawSettings && 'newValue' in changes.lastSpeed) {
          cachedRawSettings.lastSpeed = changes.lastSpeed.newValue;
        }
        return;
      }

      if (cachedRawSettings) {
        for (const [k, ch] of Object.entries(changes)) {
          if (ch && 'newValue' in ch) cachedRawSettings[k] = ch.newValue;
          else delete cachedRawSettings[k];
        }
      }

      if (changes.enabled?.newValue === false) {
        disabledForDocument = true;
        if (bridgeActive) {
          docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: { type: 'VSC_TEARDOWN' } }));
        }
        teardownBridge({ keepTopHostListener: window === window.top });
        return;
      }

      if (!bridgeActive || !cachedRawSettings) return;

      const rulesOrBlacklistChanged = 'siteRules' in changes || 'blacklist' in changes || 'enabled' in changes;
      if (rulesOrBlacklistChanged) {
        const evalRes = isDisabledForHref(cachedRawSettings, location.href);
        if (evalRes.disabled) {
          docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: { type: 'VSC_TEARDOWN' } }));
          teardownBridge({ keepTopHostListener: window === window.top });
          return;
        }
      }

      const relayChanges = {};
      for (const key of SAFE_PUBLIC_KEYS) {
        if (key in changes) relayChanges[key] = changes[key];
      }
      if ('defaultPosition' in changes || 'sitePositions' in changes) {
        const nextPos = computeResolvedPosition(cachedRawSettings, location.href);
        const nextPosKey = positionKey(nextPos);
        if (nextPosKey !== lastRelayedPosKey) {
          lastRelayedPosKey = nextPosKey;
          relayChanges.resolvedPosition = { newValue: nextPos };
        }
      }
      if ('siteRules' in changes) {
        const nextSpeed = computeResolvedSpeed(cachedRawSettings, location.href).speed;
        if (nextSpeed !== lastRelayedSpeed) {
          lastRelayedSpeed = nextSpeed;
          relayChanges.siteDefaultSpeed = { newValue: nextSpeed };
        }
      }
      if ('siteRules' in changes || 'sitePositions' in changes) {
        relayChanges.hasPathScopedRules = {
          newValue:
            hasPathScopedSitePatterns(cachedRawSettings?.siteRules) ||
            hasPathScopedSitePatterns(cachedRawSettings?.sitePositions),
        };
      }
      if (Object.keys(relayChanges).length > 0) {
        docEl.dispatchEvent(new CustomEvent('VSC_STORAGE_CHANGED', { detail: relayChanges }));
      }
    };

    const flushPendingSpeedWrite = () => {
      writeTimer = 0;
      try {
        if (!bridgeActive || isIncognito || cachedRawSettings?.rememberSpeed !== true) return;
        if (pendingWriteSpeed === null || writeCount >= MAX_WRITES_PER_DOC) return;
        const value = pendingWriteSpeed;
        pendingWriteSpeed = null;
        if (value === lastWrittenSpeed) return;
        writeCount++;
        lastWrittenSpeed = value;
        lastWriteAt = Date.now();
        chrome.storage.sync
          .set({ lastSpeed: value })
          .catch((err) => {
            if (isContextInvalidated(err)) {
              teardownBridge();
            }
          });
      } catch (err) {
        if (isContextInvalidated(err)) {
          teardownBridge();
        }
      }
    };

    const handleWriteStorage = (e) => {
      try {
        if (!bridgeActive || isIncognito || cachedRawSettings?.rememberSpeed !== true) return;
        if (writeCount >= MAX_WRITES_PER_DOC) return;
        const data = e.detail;
        if (!data || typeof data !== 'object' || !('lastSpeed' in data)) return;
        const speed = data.lastSpeed;
        if (typeof speed !== 'number' || !Number.isFinite(speed)) return;
        const clamped = Math.min(Math.max(Math.round(speed * 100) / 100, SPEED_MIN), SPEED_MAX);
        if (clamped === lastWrittenSpeed && pendingWriteSpeed === null) return;
        pendingWriteSpeed = clamped;
        const elapsed = Date.now() - lastWriteAt;
        if (elapsed >= WRITE_MIN_INTERVAL_MS && !writeTimer) {
          flushPendingSpeedWrite();
        } else if (!writeTimer) {
          writeTimer = setTimeout(flushPendingSpeedWrite, Math.max(250, WRITE_MIN_INTERVAL_MS - elapsed));
        }
      } catch (err) {
        if (isContextInvalidated(err)) {
          teardownBridge();
        }
      }
    };

    const handleRuntimeMessage = (request, sender, sendResponse) => {
      if (!sender || sender.id !== chrome.runtime.id) return false;

      if (request?.type === 'VSC_QUERY_HOST') {
        if (window === window.top) {
          sendResponse({
            url: location.href,
            hostname: location.hostname.replace(/^www\./i, ''),
          });
        }
        return false;
      }

      if (!bridgeActive) return false;
      if (request?.type === 'VSC_QUERY_STATE') {
        let reply = null;
        const onReply = (e) => {
          reply = e.detail;
        };
        docEl.addEventListener('VSC_STATE_REPLY', onReply, { once: true });
        docEl.dispatchEvent(new CustomEvent('VSC_QUERY_STATE'));
        docEl.removeEventListener('VSC_STATE_REPLY', onReply);
        if (reply && typeof reply === 'object' && Number(reply.count) > 0) {
          const safeCount = Math.max(0, Math.min(999, Math.trunc(Number(reply.count) || 0)));
          const safeSpeed =
            typeof reply.speed === 'number' && Number.isFinite(reply.speed)
              ? Math.min(Math.max(reply.speed, SPEED_MIN), SPEED_MAX)
              : null;
          sendResponse({
            count: safeCount,
            speed: safeSpeed,
            paused: reply.paused === null ? null : Boolean(reply.paused),
            // Overwrite url/hostname from trusted ISOLATED world location
            url: location.href,
            hostname: location.hostname.replace(/^www\./i, ''),
          });
        }
        return false;
      }

      // Strictly allowlist ONLY VSC playback control messages — NEVER leak VSC_SCRAPER_* into MAIN world!
      if (typeof request?.type === 'string' && ALLOWED_MAIN_MESSAGES.has(request.type)) {
        const sanitized = { type: request.type };
        if (request.payload && typeof request.payload === 'object') {
          sanitized.payload = {};
          if (typeof request.payload.speed === 'number' && Number.isFinite(request.payload.speed)) {
            sanitized.payload.speed = request.payload.speed;
          }
          if (typeof request.payload.delta === 'number' && Number.isFinite(request.payload.delta)) {
            sanitized.payload.delta = request.payload.delta;
          }
        }
        docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: sanitized }));
      }
      return false;
    };

    // Only register chrome.runtime.onMessage on top frame while idle; subframes attach only when media activates
    if (window === window.top) {
      chrome.runtime.onMessage.addListener(handleRuntimeMessage);
    }

    async function activateRuntime() {
      if (runtimeRequested || disabledForDocument) return;
      runtimeRequested = true;
      stopSentinel();

      let settings = null;
      try {
        settings = await chrome.storage.sync.get(null);
      } catch (error) {
        if (!isContextInvalidated(error)) {
          console.error('[VSC] Initial settings load failed:', error);
        }
        return;
      }
      if (!settings) return;
      cachedRawSettings = { ...settings };

      const evalRes = isDisabledForHref(cachedRawSettings, location.href);
      if (evalRes.disabled) {
        disabledForDocument = true;
        teardownBridge({ keepTopHostListener: window === window.top });
        return;
      }

      if (!activeListenersAttached) {
        activeListenersAttached = true;
        if (window !== window.top) {
          chrome.runtime.onMessage.addListener(handleRuntimeMessage);
        }
        docEl.addEventListener('VSC_REQUEST_SETTINGS', handleRequestSettings, { once: true });
        docEl.addEventListener('VSC_RE_EVALUATE_URL', handleReEvaluateUrl);
        docEl.addEventListener('VSC_WRITE_STORAGE', handleWriteStorage);
        chrome.storage.onChanged.addListener(handleStorageChanged);
      }

      // Request on-demand MAIN-world injection of inject.js + styles/inject.css strictly into this document
      try {
        chrome.runtime.sendMessage({ type: 'VSC_INJECT_RUNTIME' }, (res) => {
          const err = chrome.runtime.lastError;
          if (err || !res?.ok) {
            teardownBridge({ keepTopHostListener: window === window.top });
          }
        });
      } catch (err) {
        if (isContextInvalidated(err)) teardownBridge();
        else teardownBridge({ keepTopHostListener: window === window.top });
      }
    }

    // Two-stage zero-overhead sentinel: single-pass media + ShadowRoot check with zero storage IPC
    const observeTarget = document.body || docEl;
    const discoveredShadows = [];
    if (subtreeHasMedia(observeTarget, 4, (sr) => discoveredShadows.push(sr))) {
      activateRuntime();
      return;
    }

    const attachShadowSentinel = (shadowRoot) => {
      if (!shadowRoot || runtimeRequested || sentinelShadowObservers.has(shadowRoot)) return;
      const srObs = new MutationObserver(handleSentinelMutations);
      srObs.observe(shadowRoot, { childList: true, subtree: true });
      sentinelShadowObservers.set(shadowRoot, srObs);
    };

    const handleSentinelMutations = (mutations) => {
      let sawRemovals = false;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.removedNodes.length > 0) sawRemovals = true;
        const addedNodes = m.addedNodes;
        for (let j = 0; j < addedNodes.length; j++) {
          const node = addedNodes[j];
          if (node.nodeType !== 1 || node.tagName === 'VSC-CONTROLLER') continue;
          if (subtreeHasMedia(node, 4, attachShadowSentinel)) {
            activateRuntime();
            return;
          }
        }
      }
      if (sawRemovals && sentinelShadowObservers.size > 0) {
        for (const [sr, obs] of sentinelShadowObservers) {
          if (!sr.host || !sr.host.isConnected) {
            try { obs.disconnect(); } catch { /* ignore */ }
            sentinelShadowObservers.delete(sr);
          }
        }
      }
    };

    sentinelObserver = new MutationObserver(handleSentinelMutations);
    sentinelObserver.observe(observeTarget, { childList: true, subtree: true });
    for (let i = 0; i < discoveredShadows.length; i++) {
      attachShadowSentinel(discoveredShadows[i]);
    }
  } catch (error) {
    if (!isContextInvalidated(error)) {
      console.error('[VSC] Bridge init failed:', error);
    }
  }
}

init();

