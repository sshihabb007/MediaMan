import { isBlacklisted } from '../utils/blacklist.js';
import { matchSiteRule } from '../utils/site-pattern.js';
import {
  createDefaultSitePositions,
  normalizePosition,
  normalizeSitePositions,
  resolveSitePosition,
} from '../core/position.js';

const SPEED_MIN = 0.07;
const SPEED_MAX = 16;
const WRITE_MIN_INTERVAL_MS = 1500;
const MAX_WRITES_PER_DOC = 20;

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
function projectPublicSettings(settings, href, isIncognito) {
  const projected = {};
  for (const key of SAFE_PUBLIC_KEYS) {
    if (key in settings) projected[key] = settings[key];
  }
  if (settings.rememberSpeed === true && !isIncognito && typeof settings.lastSpeed === 'number') {
    projected.lastSpeed = settings.lastSpeed;
  }
  const { speed } = computeResolvedSpeed(settings, href);
  projected.siteDefaultSpeed = speed;
  projected.resolvedPosition = computeResolvedPosition(settings, href);
  projected.siteRules = [];
  projected.sitePositions = [];
  return projected;
}

function init() {
  try {
    if (bridgeInitialized || !docEl) return;
    bridgeInitialized = true;

    // Inherited about: frames and hidden Deep Scan helper iframes fail closed immediately.
    if (location.protocol === 'about:' || isDeepScanHiddenIframe()) {
      docEl.addEventListener('VSC_REQUEST_SETTINGS', dispatchAbort, { once: true });
      return;
    }

    const isIncognito = Boolean(chrome.extension?.inIncognitoContext);
    let disabledForDocument = false;
    let bridgeActive = false;
    let cachedRawSettings = null;
    let lastRelayedSpeed = null;
    let lastRelayedPosKey = '';
    let writeCount = 0;
    let lastWrittenSpeed = null;
    let pendingWriteSpeed = null;
    let writeTimer = 0;
    let lastWriteAt = 0;

    const settingsReady = chrome.storage.sync.get(null).catch((error) => {
      if (!isContextInvalidated(error)) {
        console.error('[VSC] Initial settings load failed:', error);
      }
      return null;
    });

    function isDisabledForHref(raw, href) {
      if (!raw || disabledForDocument || raw.enabled === false) return true;
      const blacklisted = !raw.siteRules && isBlacklisted(raw.blacklist, href);
      if (blacklisted) return true;
      return computeResolvedSpeed(raw, href).disabled;
    }

    docEl.addEventListener(
      'VSC_REQUEST_SETTINGS',
      async () => {
        const settings = await settingsReady;
        if (!settings) {
          dispatchAbort();
          return;
        }
        cachedRawSettings = { ...settings };

        if (isDisabledForHref(cachedRawSettings, location.href)) {
          dispatchAbort();
          return;
        }

        const publicSettings = projectPublicSettings(cachedRawSettings, location.href, isIncognito);
        lastRelayedSpeed = publicSettings.siteDefaultSpeed;
        lastRelayedPosKey = positionKey(publicSettings.resolvedPosition);
        bridgeActive = true;
        docEl.dispatchEvent(
          new CustomEvent('VSC_SETTINGS_READY', {
            detail: {
              settings: publicSettings,
              hostname: location.hostname.replace(/^www\./, ''),
            },
          })
        );
      },
      { once: true }
    );

    // Synchronous SPA re-evaluation: MAIN world never sees full siteRules/sitePositions
    docEl.addEventListener('VSC_RE_EVALUATE_URL', () => {
      if (!bridgeActive || !cachedRawSettings) return;
      if (isDisabledForHref(cachedRawSettings, location.href)) {
        disabledForDocument = true;
        bridgeActive = false;
        docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: { type: 'VSC_TEARDOWN' } }));
        return;
      }
      const { speed } = computeResolvedSpeed(cachedRawSettings, location.href);
      const pos = computeResolvedPosition(cachedRawSettings, location.href);
      const nextPosKey = positionKey(pos);
      const detail = {};
      if (speed !== lastRelayedSpeed) {
        lastRelayedSpeed = speed;
        detail.siteDefaultSpeed = { newValue: speed };
      }
      if (nextPosKey !== lastRelayedPosKey) {
        lastRelayedPosKey = nextPosKey;
        detail.resolvedPosition = { newValue: pos };
      }
      if (Object.keys(detail).length > 0) {
        docEl.dispatchEvent(new CustomEvent('VSC_STORAGE_CHANGED', { detail }));
      }
    });

    chrome.storage.onChanged.addListener((changes, namespace) => {
      if (namespace !== 'sync') return;

      if (cachedRawSettings) {
        for (const [k, ch] of Object.entries(changes)) {
          if (ch && 'newValue' in ch) cachedRawSettings[k] = ch.newValue;
          else delete cachedRawSettings[k];
        }
      }

      const enabledChange = changes.enabled;
      if (enabledChange?.newValue === false) {
        disabledForDocument = true;
        bridgeActive = false;
        docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: { type: 'VSC_TEARDOWN' } }));
        return;
      }
      if (cachedRawSettings && isDisabledForHref(cachedRawSettings, location.href)) {
        bridgeActive = false;
        docEl.dispatchEvent(new CustomEvent('VSC_MESSAGE', { detail: { type: 'VSC_TEARDOWN' } }));
        return;
      }
      if (!bridgeActive) return;

      const relayChanges = {};
      for (const key of SAFE_PUBLIC_KEYS) {
        if (key in changes) relayChanges[key] = changes[key];
      }
      if (cachedRawSettings && ('defaultPosition' in changes || 'sitePositions' in changes)) {
        const nextPos = computeResolvedPosition(cachedRawSettings, location.href);
        const nextPosKey = positionKey(nextPos);
        if (nextPosKey !== lastRelayedPosKey) {
          lastRelayedPosKey = nextPosKey;
          relayChanges.resolvedPosition = { newValue: nextPos };
        }
      }
      if (cachedRawSettings && 'siteRules' in changes) {
        const nextSpeed = computeResolvedSpeed(cachedRawSettings, location.href).speed;
        if (nextSpeed !== lastRelayedSpeed) {
          lastRelayedSpeed = nextSpeed;
          relayChanges.siteDefaultSpeed = { newValue: nextSpeed };
        }
      }
      if (Object.keys(relayChanges).length > 0) {
        docEl.dispatchEvent(new CustomEvent('VSC_STORAGE_CHANGED', { detail: relayChanges }));
      }
    });

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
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
    });

    const flushPendingSpeedWrite = () => {
      writeTimer = 0;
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
            docEl.removeEventListener('VSC_WRITE_STORAGE', handleWriteStorage);
          }
        });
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
          docEl.removeEventListener('VSC_WRITE_STORAGE', handleWriteStorage);
        }
      }
    };
    docEl.addEventListener('VSC_WRITE_STORAGE', handleWriteStorage);
  } catch (error) {
    if (!isContextInvalidated(error)) {
      console.error('[VSC] Bridge init failed:', error);
    }
  }
}

init();

