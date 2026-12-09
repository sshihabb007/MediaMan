import {
  PREDEFINED_CODE_MAP,
  KEYCODE_TO_CODE,
  displayKeyFromCode,
  PREDEFINED_ACTIONS,
  DEFAULT_BINDINGS,
} from './utils/key-maps.js';
import {
  initImageDownloaderBackground,
  installImageContextMenus,
  onImageDownloaderLifecycleInit,
} from './images/background-images.js';
import {
  createUpdateChecker,
  isAuthorizedUpdateSender,
} from './utils/update-checker.js';
import { PREFS_STORAGE_KEY } from './images/image-pipeline.js';

async function updateIcon(enabled) {
  try {
    const suffix = enabled ? '' : '_disabled';
    await chrome.action.setIcon({
      path: {
        19: `assets/icons/icon19${suffix}.png`,
        38: `assets/icons/icon38${suffix}.png`,
        48: `assets/icons/icon48${suffix}.png`,
      },
    });
  } catch (error) {
    console.error('[VSC] Failed to update action icon:', error);
  }
}

async function initializeIcon() {
  try {
    const storage = await chrome.storage.sync.get({ enabled: true });
    await updateIcon(storage.enabled !== false);
  } catch {
    await updateIcon(true);
  }
}

async function migrateConfig() {
  const DEPRECATED_KEYS = [
    'speeds',
    'version',
    'forceLastSavedSpeed',
    'resetSpeed',
    'speedStep',
    'fastSpeed',
    'rewindTime',
    'advanceTime',
    'resetKeyCode',
    'slowerKeyCode',
    'fasterKeyCode',
    'rewindKeyCode',
    'advanceKeyCode',
    'fastKeyCode',
    'displayKeyCode',
  ];
  try {
    await chrome.storage.sync.remove(DEPRECATED_KEYS);
  } catch (error) {
    console.error('[VSC] Config migration cleanup failed:', error);
  }
}

async function migrateKeyBindingsV2() {
  try {
    const storage = await chrome.storage.sync.get(null);
    const bindings = storage.keyBindings;
    if (!bindings || !Array.isArray(bindings) || bindings.length === 0) {
      return;
    }
    if (storage.schemaVersion === 2 && bindings.every((b) => b.code !== undefined)) {
      return;
    }

    const migrated = bindings.map((binding) => {
      if (binding.code !== undefined) return binding;
      const legacyKey = binding.key;

      if (binding.predefined && PREDEFINED_CODE_MAP[legacyKey]) {
        const mapped = PREDEFINED_CODE_MAP[legacyKey];
        return {
          ...binding,
          code: mapped.code,
          keyCode: legacyKey,
          displayKey: mapped.displayKey,
        };
      }

      const code = KEYCODE_TO_CODE[legacyKey];
      if (code) {
        return {
          ...binding,
          code,
          keyCode: legacyKey,
          displayKey: displayKeyFromCode(code),
        };
      }

      return {
        ...binding,
        code: null,
        keyCode: legacyKey,
        displayKey: '',
      };
    });

    const existingActions = new Set(migrated.map((b) => b.action));
    for (const action of PREDEFINED_ACTIONS) {
      if (!existingActions.has(action)) {
        migrated.push({
          action,
          ...DEFAULT_BINDINGS[action],
          predefined: true,
        });
      }
    }

    await chrome.storage.sync.set({
      keyBindings: migrated,
      schemaVersion: 2,
    });
  } catch (error) {
    console.error('[VSC] Key binding v2 migration failed:', error);
  }
}

const EXCLUDED_RUNTIME_HOSTS = new Set(['meet.google.com', 'hangouts.google.com']);

function isAllowedRuntimeSenderUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (EXCLUDED_RUNTIME_HOSTS.has(host)) return false;
    return true;
  } catch {
    return false;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'VSC_INJECT_RUNTIME') return false;
  if (!sender || sender.id !== chrome.runtime.id || !sender.tab) return false;
  const tabId = sender.tab.id;
  const frameId = sender.frameId;
  const documentId = typeof sender.documentId === 'string' && sender.documentId ? sender.documentId : '';
  if (
    !Number.isInteger(tabId) ||
    tabId < 0 ||
    !Number.isInteger(frameId) ||
    frameId < 0 ||
    !isAllowedRuntimeSenderUrl(sender.url)
  ) {
    sendResponse({ ok: false });
    return false;
  }
  (async () => {
    try {
      // Bind injection strictly to sender.documentId (Chrome 106+) so prerendered/fast-navigating
      // frames never cross-inject into a newly navigated or primary active document
      const target = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] };
      await chrome.scripting.insertCSS({ target, files: ['styles/inject.css'] }).catch(() => {});
      await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['inject.js'] });
      sendResponse({ ok: true });
    } catch {
      sendResponse({ ok: false });
    }
  })();
  return true;
});

const extensionUpdateChecker = createUpdateChecker();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'VSC_CHECK_FOR_UPDATE') return false;
  const imagesPageUrl = chrome.runtime.getURL('ui/images/images.html');
  if (!isAuthorizedUpdateSender(sender, chrome.runtime.id, imagesPageUrl)) {
    return false;
  }
  let replied = false;
  const safeReply = (payload) => {
    if (replied) return;
    replied = true;
    try {
      sendResponse(payload);
    } catch {
      // Port closed
    }
  };
  (async () => {
    try {
      // Fail-closed Incognito check across SW context, sender tab, message hint, and target tab
      let isIncognito =
        chrome.extension?.inIncognitoContext !== false ||
        Boolean(sender.tab?.incognito || msg.isIncognito);
      if (!isIncognito && Number.isInteger(msg.tabId) && msg.tabId >= 0) {
        try {
          const targetTab = await chrome.tabs.get(msg.tabId);
          if (targetTab?.incognito) isIncognito = true;
        } catch {
          // Tab may have closed; keep fail-closed only if SW context itself is incognito
        }
      }

      const force = Boolean(msg.force);
      let enabled = msg.enabled !== false;
      if (!force && !isIncognito) {
        try {
          const stored = await chrome.storage.local.get(PREFS_STORAGE_KEY);
          const saved = stored?.[PREFS_STORAGE_KEY];
          if (saved && typeof saved === 'object' && saved.checkForUpdates === false) {
            enabled = false;
          }
        } catch {
          // Use message hint on storage read error
        }
      }

      const res = await extensionUpdateChecker.checkForUpdate({
        enabled,
        force,
        isIncognito,
      });
      safeReply(res);
    } catch {
      safeReply({ ok: false, updateAvailable: false, error: 'Update check failed' });
    }
  })();
  return true;
});

chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === 'sync' && changes.enabled) {
    updateIcon(changes.enabled.newValue !== false);
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await migrateConfig();
  await migrateKeyBindingsV2();
  await initializeIcon();
  installImageContextMenus();
  await onImageDownloaderLifecycleInit();
});

chrome.runtime.onStartup.addListener(async () => {
  await initializeIcon();
  await onImageDownloaderLifecycleInit();
});

initializeIcon();
initImageDownloaderBackground();

