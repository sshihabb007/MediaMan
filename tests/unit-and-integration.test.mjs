import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SETTINGS,
  LOG_LEVELS,
  SPEED_LIMITS,
  clampSpeed,
  roundSpeed,
  formatSpeed,
  displayKeyFromCode,
} from '../src/utils/constants.js';
import { logger } from '../src/utils/logger.js';
import { compileSitePattern, validateSitePattern, matchSiteRule } from '../src/utils/site-pattern.js';
import { isBlacklisted } from '../src/utils/blacklist.js';
import { DEFAULT_CONTROLLER_CSS, preprocessDomainCSS } from '../src/styles/controller-css-defaults.js';
import {
  DEFAULT_POSITION,
  BUILTIN_PLATFORM_PRESETS,
  computeAnchorCoordinates,
  getDefaultPositionForSite,
  normalizePosition,
  resolveSitePosition,
  nudgePosition,
  normalizeSitePatternInput,
  ensureBuiltinPlatformPresets,
} from '../src/core/position.js';
import { SpeedArbiter } from '../src/core/arbiter.js';
import { ControllerVisibility } from '../src/core/controller-visibility.js';
import {
  IntentClassifier,
  CLASSIFIER_VERDICTS,
  isNativeSpeedShortcutKey,
} from '../src/core/intent-classifier.js';
import { SpeedArbitration } from '../src/core/speed-arbitration.js';
import { VideoSpeedConfig } from '../src/core/settings.js';
import { ActionHandler } from '../src/core/action-handler.js';
import { stateManager } from '../src/core/state-manager.js';
import { ShadowDOMManager } from '../src/ui/shadow-dom.js';
import { DragHandler } from '../src/ui/drag-handler.js';
import { VideoMutationObserver } from '../src/observers/mutation-observer.js';
import { VideoController } from '../src/core/video-controller.js';
import { siteHandlerManager } from '../src/site-handlers/index.js';
import { FacebookHandler } from '../src/site-handlers/facebook-handler.js';
import { YouTubeHandler } from '../src/site-handlers/youtube-handler.js';
import {
  formatShortcutLabel,
  resolveBindingLabel,
  parseStrictNonNegativeNumber,
  recordShortcutKey,
} from '../src/ui/images/vsc-controls.js';
import {
  MIN_GRID_COLUMNS,
  GRID_GAP_PX,
  GRID_MIN_CARD_WIDTH,
  getThreeColumnThreshold,
  computeGridColumnCount,
  normalizeGridPrefs,
  computeFloatingMenuPlacement,
} from '../src/ui/images/grid-layout.js';
import { NetflixHandler } from '../src/site-handlers/netflix-handler.js';
import { AmazonHandler } from '../src/site-handlers/amazon-handler.js';
import { AppleHandler } from '../src/site-handlers/apple-handler.js';
import { DailymotionHandler } from '../src/site-handlers/dailymotion-handler.js';
import { FrameHandler } from '../src/site-handlers/frame-handler.js';
import { extractChangelogSection } from '../scripts/generate-release-notes.mjs';
import {
  isSafeHttpUrl,
  isPrivateOrLocalIpv4Octets,
  isDisallowedPrivateOrLocalUrl,
  isSameOriginOrSite,
  detectFormatFromBytes,
  hasValidImageMagicBytes,
  parseImageHeaderDimensions,
  computeDataUrlByteSize,
  sanitizeRelativeDownloadPath,
  parseRelativeDownloadPath,
} from '../src/images/url-safety.js';
import {
  computeCrc32,
  sanitizeFileName,
  sanitizeFolderSegment,
  deduplicateEntryName,
  createZipBuilder,
} from '../src/images/zip-builder.js';
import {
  parseSrcset,
  parseSrcsetEntries,
  extractCssUrls,
  buildHighResUpgrades,
  detectImageFormat,
  canonicalImageKey,
  computeSmartAllowedSet,
  matchesResolutionPreset,
  buildSearchMatcher,
  itemMatchesFilters,
  sortImages,
  formatToMime,
  isMetaImageCdnHost,
  extractMetaMediaIdentity,
  metaIdentitiesMatch,
  scoreMetaResolutionHint,
  isAllowedUpgradeHost,
  correlatesWithRawImage,
} from '../src/images/image-filters.js';
import {
  isBannedSvgNode,
  sanitizeSvgElement,
  sanitizeSvgStyleText,
  sanitizeSvgText,
  parseSvgPixelDimensions,
} from '../src/images/svg-sanitizer.js';
import { sanitizeImportedSettings } from '../src/ui/options/options.js';
import { isSafeRegexBody } from '../src/utils/site-pattern.js';
import {
  PREFS_STORAGE_KEY,
  DEFAULT_ONPAGE_EXCLUDED_SITES,
  MAX_EXCLUDED_SITES,
  DEFAULT_DOWNLOAD_PREFS,
  normalizeExcludedSitePattern,
  normalizeExcludedSitesList,
  isUrlExcludedForOnPageDownload,
  hasPathScopedExcludedSites,
  resolveEffectiveDownloadConfig,
  FILENAME_MODES,
  computeRegionCropBox,
  shouldConvertItem,
  canPassThroughLosslessly,
  buildOutputFilename,
  buildSubfolderPrefix,
  buildOfflineHtmlBoard,
} from '../src/images/image-pipeline.js';
import {
  isQualifyingImageRect,
  computeButtonPosition,
  inferFormatLabelFromUrl,
  isOpenableHttpUrl,
  discoverHighResCandidatesForTarget,
} from '../src/images/page-hover-overlay.js';
import { createImageDownloaderCoordinator } from '../src/images/background-images.js';

function createMockClassList() {
  const set = new Set();
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return force;
    },
  };
}

function createMockElement(tagName = 'DIV') {
  const attrs = new Map();
  const styles = new Map();
  const listeners = new Map();
  const children = [];
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    nodeName: tagName.toUpperCase(),
    id: '',
    className: '',
    classList: createMockClassList(),
    textContent: '',
    isConnected: true,
    children,
    parentNode: null,
    parentElement: null,
    shadowRoot: null,
    dataset: {},
    style: {
      setProperty: (k, v) => styles.set(k, String(v)),
      getPropertyValue: (k) => styles.get(k) || '',
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    removeAttribute: (k) => attrs.delete(k),
    hasAttribute: (k) => attrs.has(k),
    appendChild: (child) => {
      child.parentNode = el;
      child.parentElement = el;
      children.push(child);
      return child;
    },
    contains: (other) => {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    getRootNode: () => el._root || el.ownerDocument || el,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (ev) => {
      ev.target ||= el;
      ev.currentTarget = el;
      ev.stopImmediatePropagation ||= () => {
        ev._stoppedImmediate = true;
      };
      for (const fn of [...(listeners.get(ev.type) || [])]) {
        if (ev._stoppedImmediate) break;
        fn(ev);
      }
      return true;
    },
    querySelector: (sel) => {
      const visit = (root) => {
        for (const c of root.children || []) {
          if (sel.startsWith('#') && c.id === sel.slice(1)) return c;
          if (sel.startsWith('.') && c.className.split(/\s+/).includes(sel.slice(1))) return c;
          if (c.tagName === sel.toUpperCase()) return c;
          const nested = visit(c);
          if (nested) return nested;
        }
        return null;
      };
      return visit(el);
    },
    querySelectorAll: (sel) => {
      const out = [];
      const visit = (root) => {
        for (const c of root.children || []) {
          if (c.tagName === sel.toUpperCase()) out.push(c);
          visit(c);
        }
      };
      visit(el);
      return out;
    },
    attachShadow: () => {
      const shadow = createMockElement('#SHADOW');
      shadow.host = el;
      shadow.adoptedStyleSheets = [];
      shadow.getRootNode = () => shadow;
      el.shadowRoot = shadow;
      return shadow;
    },
    getBoundingClientRect: () => ({ top: 20, left: 30, right: 130, bottom: 50, width: 100, height: 30 }),
  };
  return el;
}

function withMockDOM(fn) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevElem = globalThis.Element;
  const prevCSS = globalThis.CSSStyleSheet;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  const mockDoc = {
    nodeType: 9,
    createElement: (tag) => {
      const el = createMockElement(tag);
      el.ownerDocument = mockDoc;
      return el;
    },
    documentElement: { clientWidth: 1280, clientHeight: 720 },
  };

  class MockCSSStyleSheet {
    replaceSync(text) {
      this.cssText = text;
    }
  }

  let nextRaf = 1;
  const rafQueue = new Map();

  globalThis.document = mockDoc;
  globalThis.window = { innerWidth: 1280, innerHeight: 720 };
  globalThis.Element = Object;
  globalThis.CSSStyleSheet = MockCSSStyleSheet;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRaf++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };

  const flushRaf = () => {
    const items = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of items) cb(performance.now());
  };

  try {
    return fn({ mockDoc, flushRaf });
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.Element = prevElem;
    globalThis.CSSStyleSheet = prevCSS;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
}

test('constants helpers clamp, round, format, and display key codes cleanly', () => {
  assert.equal(clampSpeed(0.01), SPEED_LIMITS.MIN);
  assert.equal(clampSpeed(42), SPEED_LIMITS.MAX);
  assert.equal(clampSpeed(1.5), 1.5);
  assert.equal(roundSpeed(1.0 + 0.1 + 0.2), 1.3);
  assert.equal(roundSpeed(1.005), 1.01);
  assert.equal(formatSpeed(2), '2.00');

  assert.equal(displayKeyFromCode('KeyD'), 'd');
  assert.equal(displayKeyFromCode('Digit7'), '7');
  assert.equal(displayKeyFromCode('Numpad3'), 'Num 3');
  assert.equal(displayKeyFromCode('Minus'), '-');
  assert.equal(displayKeyFromCode('F19'), 'F19');
  assert.equal(displayKeyFromCode('Backquote'), '`');
});

test('site-pattern & blacklist matching stays stateless and handles domain vs regex rules', () => {
  const yt = compileSitePattern('youtube.com');
  assert.ok(yt.test('https://www.youtube.com/watch?v=1'));
  assert.ok(yt.test('https://m.youtube.com/watch?v=1'));
  assert.equal(yt.test('https://notyoutube.com/watch?v=1'), false);

  // Stateful /g and /y flags must be stripped so alternating calls stay deterministic
  const statefulRegex = compileSitePattern('/twitch\\.tv\\/videos/gi');
  assert.equal(statefulRegex.test('https://www.twitch.tv/videos/123'), true);
  assert.equal(statefulRegex.test('https://www.twitch.tv/videos/456'), true);
  assert.equal(statefulRegex.test('https://www.twitch.tv/videos/789'), true);

  const invalid = validateSitePattern('/[unclosed/');
  assert.equal(invalid.valid, false);
  assert.match(invalid.error, /Invalid pattern/);

  assert.equal(validateSitePattern('   ').valid, false);
  assert.equal(validateSitePattern('netflix.com').valid, true);

  const rule = matchSiteRule(
    [
      { pattern: 'imgur.com', enabled: false, speed: null },
      { pattern: 'youtube.com', enabled: true, speed: 1.75 },
    ],
    'https://www.youtube.com/watch?v=abc'
  );
  assert.deepEqual(rule, { pattern: 'youtube.com', enabled: true, speed: 1.75 });

  assert.equal(isBlacklisted('imgur.com\n/example\\.org/i', 'https://i.imgur.com/a.mp4'), true);
  assert.equal(isBlacklisted('imgur.com\n/example\\.org/i', 'https://vimeo.com/123'), false);
});

test('preprocessDomainCSS scopes per-domain rules accurately', () => {
  const ytCSS = preprocessDomainCSS(DEFAULT_CONTROLLER_CSS, 'www.youtube.com');
  assert.match(ytCSS, /\.ytp-autohide/);
  assert.doesNotMatch(ytCSS, /youtube-nocookie\.com/);
  assert.match(ytCSS, /\.Shared-Video-player/);

  const nocookieCSS = preprocessDomainCSS(DEFAULT_CONTROLLER_CSS, 'www.youtube-nocookie.com');
  assert.match(nocookieCSS, /\.ytp-autohide/);
  assert.doesNotMatch(nocookieCSS, /"youtube\.com"/);

  const genericCSS = preprocessDomainCSS(DEFAULT_CONTROLLER_CSS, 'example.com');
  assert.doesNotMatch(genericCSS, /--vsc-domain/);
  assert.doesNotMatch(genericCSS, /\.ytp-autohide/);
  assert.match(genericCSS, /\.Shared-Video-player/);
});

test('SpeedArbiter FSM enforces hold, 4-fight surrender, rearm, and temporary override lifecycle', () => {
  let state = SpeedArbiter.makeState(SpeedArbiter.MODES.NO_OPINION, null, 0);

  // USER_SET transitions to HOLDING
  let step = SpeedArbiter.step(state, { type: SpeedArbiter.EVENTS.USER_SET, speed: 1.5 });
  state = step.state;
  assert.equal(state.mode, SpeedArbiter.MODES.HOLDING);
  assert.equal(state.desired, 1.5);

  // 4 fights stay in HOLDING (fightCount 1..4) and emit WRITE
  for (let i = 1; i <= 4; i++) {
    step = SpeedArbiter.step(state, {
      type: SpeedArbiter.EVENTS.EXT_RATE,
      rateClass: SpeedArbiter.RATE_CLASSES.AUTONOMOUS,
      speed: 1.0,
      quiet: true,
    });
    state = step.state;
    assert.equal(state.mode, SpeedArbiter.MODES.HOLDING);
    assert.equal(state.fightCount, i);
    assert.deepEqual(step.effects, [{ type: SpeedArbiter.EFFECTS.WRITE, speed: 1.5 }]);
  }

  // 5th fight (fightCount === maxFight === 4) surrenders to REARMABLE (rearmBudget = 1) and syncs UI to 1.0
  step = SpeedArbiter.step(state, {
    type: SpeedArbiter.EVENTS.EXT_RATE,
    rateClass: SpeedArbiter.RATE_CLASSES.AUTONOMOUS,
    speed: 1.0,
    quiet: true,
  });
  state = step.state;
  assert.equal(state.mode, SpeedArbiter.MODES.REARMABLE);
  assert.equal(state.rearmBudget, 0);
  assert.deepEqual(step.effects, [{ type: SpeedArbiter.EFFECTS.SYNC_UI, speed: 1.0 }]);

  // LIFECYCLE event on REARMABLE rearms ONCE to HOLDING (consuming the rearm while budget stays 0)
  step = SpeedArbiter.step(state, { type: SpeedArbiter.EVENTS.LIFECYCLE });
  state = step.state;
  assert.equal(state.mode, SpeedArbiter.MODES.HOLDING);
  assert.equal(state.rearmBudget, 0);
  assert.deepEqual(step.effects, [{ type: SpeedArbiter.EFFECTS.WRITE, speed: 1.5 }]);

  // 5 more autonomous fights with rearmBudget = 0 reaches SUPPRESSED permanently in this epoch
  for (let i = 0; i < 5; i++) {
    step = SpeedArbiter.step(state, {
      type: SpeedArbiter.EVENTS.EXT_RATE,
      rateClass: SpeedArbiter.RATE_CLASSES.AUTONOMOUS,
      speed: 1.0,
      quiet: true,
    });
    state = step.state;
  }
  assert.equal(state.mode, SpeedArbiter.MODES.SUPPRESSED);

  // Temporary override overlay restores desired speed when ended
  const holdState = SpeedArbiter.makeState(SpeedArbiter.MODES.HOLDING, 1.75, 0);
  step = SpeedArbiter.step(holdState, {
    type: SpeedArbiter.EVENTS.TEMPORARY_OVERRIDE_START,
    speed: 2.0,
  });
  assert.equal(step.state.temporaryOverride, true);
  assert.deepEqual(step.effects, [{ type: SpeedArbiter.EFFECTS.SYNC_UI, speed: 2.0 }]);

  step = SpeedArbiter.step(step.state, {
    type: SpeedArbiter.EVENTS.TEMPORARY_OVERRIDE_END,
    speed: 1.0,
  });
  assert.equal(step.state.temporaryOverride, false);
  assert.deepEqual(step.effects, [
    { type: SpeedArbiter.EFFECTS.WRITE, speed: 1.75 },
    { type: SpeedArbiter.EFFECTS.SYNC_UI, speed: 1.75 },
  ]);
});

test('ControllerVisibility FSM resolves overrides and automatic signals cleanly', () => {
  let vis = ControllerVisibility.createState({ startHidden: false, noSource: false });
  assert.equal(ControllerVisibility.isVisible(vis), true);

  const next = ControllerVisibility.nextOverride(vis.override, ControllerVisibility.isVisible(vis));
  assert.equal(next, ControllerVisibility.OVERRIDES.HIDE);
  vis = ControllerVisibility.step(vis, { type: ControllerVisibility.EVENTS.TOGGLE });
  assert.equal(vis.override, ControllerVisibility.OVERRIDES.HIDE);
  assert.equal(ControllerVisibility.isVisible(vis), false);
  assert.equal(ControllerVisibility.allowsFlash(vis), false);

  vis = ControllerVisibility.step(vis, { type: ControllerVisibility.EVENTS.TOGGLE });
  assert.equal(vis.override, ControllerVisibility.OVERRIDES.SHOW);
  assert.equal(ControllerVisibility.isVisible(vis), true);
  assert.equal(ControllerVisibility.allowsFlash(vis), true);

  // Automatic site autohide hides AUTO state, whereas explicit SHOW outranks it
  let autoVis = ControllerVisibility.createState();
  autoVis = ControllerVisibility.step(autoVis, {
    type: ControllerVisibility.EVENTS.SET_SITE_AUTOHIDE,
    value: true,
  });
  assert.equal(ControllerVisibility.isVisible(autoVis), false);

  autoVis = ControllerVisibility.step(autoVis, { type: ControllerVisibility.EVENTS.TOGGLE });
  assert.equal(autoVis.override, ControllerVisibility.OVERRIDES.SHOW);
  assert.equal(ControllerVisibility.isVisible(autoVis), true);
});

test('IntentClassifier distinguishes user intent, 1.0x seek side-effect demotion, and fixes clearTemporaryHoldsForMedia', () => {
  const mediaA = { id: 'a', seeking: false };
  const mediaB = { id: 'b', seeking: false };
  const classifier = new IntentClassifier({ pointerHoldArms: true, spacebarArms: true });

  // Native < and > detection
  assert.equal(isNativeSpeedShortcutKey({ key: '>', shiftKey: true, keyCode: 190 }), true);
  assert.equal(isNativeSpeedShortcutKey({ key: 'a', shiftKey: false, keyCode: 65 }), false);

  // Self & init noise
  assert.equal(
    classifier.classify({ media: mediaA, rate: 1.5, timeStamp: 1000, readyState: 2, detail: { origin: 'videoSpeed' } }),
    CLASSIFIER_VERDICTS.SELF
  );
  assert.equal(
    classifier.classify({ media: mediaA, rate: 1.5, timeStamp: 1000, readyState: 0 }),
    CLASSIFIER_VERDICTS.INIT_NOISE
  );

  // Rapid 2-click sequence -> USER_INTENT on non-1.0x rate
  classifier.observeClick({ timeStamp: 1000 }, mediaA);
  classifier.observeClick({ timeStamp: 1200 }, mediaA);
  assert.equal(
    classifier.classify({ media: mediaA, rate: 1.5, timeStamp: 1300, readyState: 3 }),
    CLASSIFIER_VERDICTS.USER_INTENT
  );

  // 1.0x rate change right after seek on same click sequence demotes to AUTONOMOUS (not user intent)
  classifier.observeMediaInit(mediaA, 900);
  assert.equal(
    classifier.classify({ media: mediaA, rate: 1.0, timeStamp: 1300, readyState: 3 }),
    CLASSIFIER_VERDICTS.AUTONOMOUS
  );

  // Pointer 2.0x hold arms only for targeted media and clearTemporaryHoldsForMedia cleanly clears pointerOwners!
  classifier.observePointerDown({ pointerId: 7, timeStamp: 5000 }, mediaA);
  assert.equal(classifier.hasActiveTemporaryHoldFor(mediaA, 5050), true);
  assert.equal(classifier.hasActiveTemporaryHoldFor(mediaB, 5050), false);
  assert.equal(
    classifier.classify({ media: mediaA, rate: 2.0, timeStamp: 5050, readyState: 3 }),
    CLASSIFIER_VERDICTS.TEMPORARY_OVERRIDE
  );

  classifier.clearTemporaryHoldsForMedia(mediaA);
  assert.equal(classifier.pointerOwners.has(7), false);
  assert.equal(classifier.hasActiveTemporaryHoldFor(mediaA, 5060), false);
});

test('SpeedArbitration handles echoes, reactive suppression, and multi-video epoch batching', () => {
  const media1 = { isConnected: true, playbackRate: 1.0, readyState: 4, vsc: {} };
  const media2 = { isConnected: true, playbackRate: 1.0, readyState: 4, vsc: {} };
  const config = new VideoSpeedConfig();
  const arbitration = new SpeedArbitration(config, null);

  const handler = new ActionHandler(config, { arbitration });
  const batch = handler.createAuthorityBatch();
  assert.deepEqual(batch.claimWriteOptions(), { startsAuthorityEpoch: true });
  assert.deepEqual(batch.claimWriteOptions(), { startsAuthorityEpoch: false });

  arbitration.noteUserSet(media1, 1.5, { startsAuthorityEpoch: true });
  assert.equal(arbitration.authorityEpoch, 1);
  assert.equal(config.settings.lastSpeed, 1.5);
  arbitration.noteUserSet(media2, 1.0, { startsAuthorityEpoch: false });
  assert.equal(arbitration.authorityEpoch, 1);
  // Secondary non-epoch batch write must not clobber primary authority speed
  assert.equal(config.settings.lastSpeed, 1.5);

  // Matching echo is consumed without triggering fight escalation
  arbitration.noteWrite(media1, 1.5);
  const echo = arbitration.consumeEcho(media1, 1.5);
  assert.ok(echo);
  assert.equal(echo.rate, 1.5);
  assert.equal(arbitration.consumeEcho(media1, 1.5), null);
});

test('VideoSpeedConfig O(1) indexed matching, chord priority, Unidentified fallback, and migration', async () => {
  const cfg = new VideoSpeedConfig();

  // Verify default shortcuts & values match configured defaults
  const actualDefaults = cfg.settings.keyBindings.map((b) => [b.action, b.displayKey, b.value]);
  assert.deepEqual(actualDefaults, [
    ['slower', 'x', 0.1],
    ['faster', 'c', 0.1],
    ['rewind', 's', 5],
    ['advance', 'd', 5],
    ['reset', 'z', 1.0],
    ['fast', 'g', 1.6],
    ['display', 'v', 0],
    ['mark', 'm', 0],
    ['jump', 'j', 0],
  ]);

  // Default simple bindings (Ctrl/Alt/Meta reject simple bindings; Shift still falls back unless chord overrides)
  const faster = cfg.matchKeyboardEvent({ code: 'KeyC', key: 'c', keyCode: 67 });
  assert.equal(faster?.action, 'faster');

  assert.equal(cfg.matchKeyboardEvent({ code: 'KeyC', key: 'c', keyCode: 67, ctrlKey: true }), undefined);
  assert.equal(cfg.matchKeyboardEvent({ code: 'KeyC', key: 'C', keyCode: 67, shiftKey: true })?.action, 'faster');

  // Chorded binding evaluated before unchorded same-code binding
  cfg.settings.keyBindings.push({
    action: 'display',
    code: 'KeyC',
    key: 67,
    value: 0,
    modifiers: { shift: true },
  });
  cfg.rebuildIndexes();

  assert.equal(cfg.matchKeyboardEvent({ code: 'KeyC', key: 'C', keyCode: 67, shiftKey: true })?.action, 'display');
  assert.equal(cfg.matchKeyboardEvent({ code: 'KeyC', key: 'c', keyCode: 67, shiftKey: false })?.action, 'faster');

  // Unidentified code fallback + F13-F24 lookup
  cfg.settings.keyBindings.push({ action: 'mark', code: 'F19', key: 130, keyCode: 130, value: 0 });
  cfg.rebuildIndexes();
  assert.equal(cfg.matchKeyboardEvent({ code: '', key: 'F19', keyCode: 130 })?.action, 'mark');
  assert.equal(
    cfg.matchKeyboardEvent({ code: 'Unidentified', key: 'c', keyCode: 67 })?.action,
    'faster'
  );

  // Verify blacklist -> siteRules migration logic via normalize + evaluateSiteRule
  cfg.settings.siteRules = [
    { pattern: 'coursera.org', enabled: true, speed: 2.25 },
    { pattern: 'imgur.com', enabled: false, speed: null },
  ];
  const matched = cfg.evaluateSiteRule('https://www.coursera.org/learn/ml');
  assert.equal(matched?.enabled, true);
  assert.equal(cfg.settings.siteDefaultSpeed, 2.25);

  const blocked = cfg.evaluateSiteRule('https://imgur.com/gallery/xyz');
  assert.equal(blocked?.enabled, false);
  assert.equal(cfg.settings.siteDefaultSpeed, null);
});

test('ActionHandler math, boundary snap at 1.0x, reset/fast toggle, mark/jump, and single-controller target isolation', () => {
  const cfg = new VideoSpeedConfig();
  const written = [];
  const synced = [];
  const handler = new ActionHandler(cfg, null);
  handler.writeRate = (video, speed) => {
    video.playbackRate = speed;
    written.push([video.id, speed]);
  };
  handler.syncIndicator = (video, speed) => {
    synced.push([video.id, speed]);
  };
  handler.flashController = () => {};

  const v1 = { id: 'v1', tagName: 'VIDEO', isConnected: true, playbackRate: 0.95, currentTime: 42, vsc: { div: createMockElement('vsc-controller') } };
  const v2 = { id: 'v2', tagName: 'VIDEO', isConnected: true, playbackRate: 1.0, currentTime: 10, vsc: { div: createMockElement('vsc-controller') } };
  stateManager.controllers.clear();
  stateManager.controllers.set('c1', { element: v1, wrapper: v1.vsc.div });
  stateManager.controllers.set('c2', { element: v2, wrapper: v2.vsc.div });

  // Boundary snap from 0.95 + 0.1 -> snaps to 1.0 (not 1.05)
  handler.adjustSpeed(v1, 0.1, { relative: true });
  assert.equal(v1.playbackRate, 1.0);

  // Reset -> sets 1.0 or toggles speedBeforeReset / crossTarget
  v1.playbackRate = 1.6;
  handler.executeAction('reset', 1.0, v1);
  assert.equal(v1.playbackRate, 1.0);
  handler.executeAction('reset', 1.0, v1);
  assert.equal(v1.playbackRate, 1.6);

  // Mark & jump round-trip
  handler.executeAction('mark', null, v1);
  assert.equal(v1.vsc.mark, 42);
  v1.currentTime = 120;
  handler.executeAction('jump', null, v1);
  assert.equal(v1.currentTime, 42);
  handler.executeAction('jump', null, v1);
  assert.equal(v1.currentTime, 120);

  // Controller isolation check: event targeted directly at c1 must NOT affect v2
  written.length = 0;
  handler.runAction('faster', 0.2, { target: v1.vsc.div });
  assert.deepEqual(written, [['v1', 1.8]]);

  stateManager.controllers.clear();
});

test('ShadowDOMManager reuses one shared stylesheet and DragHandler coalesces GPU transform offsets', () => {
  withMockDOM(({ mockDoc, flushRaf }) => {
    const host1 = mockDoc.createElement('vsc-controller');
    const host2 = mockDoc.createElement('vsc-controller');
    const shadow1 = ShadowDOMManager.createShadowDOM(host1, { speed: '1.25', opacity: 0.5, buttonSize: 16 });
    const shadow2 = ShadowDOMManager.createShadowDOM(host2, { speed: '1.50', opacity: 0.8, buttonSize: 14 });

    assert.equal(shadow1.adoptedStyleSheets.length, 1);
    assert.equal(shadow1.adoptedStyleSheets[0], shadow2.adoptedStyleSheets[0]);
    assert.equal(ShadowDOMManager.getSpeedIndicator(shadow1).textContent, '1.25');

    ShadowDOMManager.updateAppearance(shadow1, { opacity: 0.9, buttonSize: 18 });
    const ctrl = ShadowDOMManager.getController(shadow1);
    assert.equal(ctrl.style.getPropertyValue('--vsc-opacity'), '0.9');
    assert.equal(ctrl.style.getPropertyValue('--vsc-font-size'), '18px');

    const video = { classList: createMockClassList(), vsc: { div: host1 } };
    const draggable = ShadowDOMManager.getSpeedIndicator(shadow1);
    DragHandler.handleDrag(video, {
      clientX: 100,
      clientY: 100,
      pointerId: 1,
      currentTarget: draggable,
      target: draggable,
    });

    draggable.dispatchEvent({ type: 'pointermove', clientX: 150, clientY: 120 });
    flushRaf();
    assert.equal(ctrl.style.getPropertyValue('--vsc-tx'), '50px');
    assert.equal(ctrl.style.getPropertyValue('--vsc-ty'), '20px');

    // Clamp extreme negative delta within viewport padding (-30 + 4 = -26px)
    draggable.dispatchEvent({ type: 'pointermove', clientX: -500, clientY: -500 });
    flushRaf();
    assert.equal(ctrl.style.getPropertyValue('--vsc-tx'), '-26px');
    assert.equal(ctrl.style.getPropertyValue('--vsc-ty'), '-16px');

    draggable.dispatchEvent({ type: 'pointerup', clientX: -500, clientY: -500 });
    assert.equal(ctrl.classList.contains('dragging'), false);
    assert.equal(video.classList.contains('vcs-dragging'), false);
  });
});

test('VideoMutationObserver disconnects all tracked shadow observers cleanly on stop()', () => {
  const disconnected = [];
  const origObs = globalThis.MutationObserver;
  const origDoc = globalThis.document;

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = [];
    }
    observe(target) {
      this.targets.push(target);
    }
    disconnect() {
      disconnected.push(this.targets);
    }
  }

  globalThis.MutationObserver = FakeMutationObserver;
  const rootEl = createMockElement('div');
  const shadowHost = createMockElement('custom-player');
  const shadow = shadowHost.attachShadow({ mode: 'open' });
  rootEl.appendChild(shadowHost);

  const walkList = [shadowHost];
  let walkIdx = 0;
  const mockDoc = {
    body: rootEl,
    createTreeWalker: () => ({
      nextNode: () => walkList[walkIdx++] || null,
    }),
  };
  globalThis.document = mockDoc;

  try {
    const obs = new VideoMutationObserver(new VideoSpeedConfig(), () => {}, () => {}, null);
    obs.start(mockDoc);
    assert.equal(obs.shadowObservers.has(shadow), true);

    // Self-mutations originating from VSC-CONTROLLER must be ignored
    obs.processMutations([{ target: { tagName: 'VSC-CONTROLLER' }, type: 'childList', addedNodes: [], removedNodes: [] }]);
    assert.equal(obs.pendingNodes.size, 0);

    obs.stop();
    assert.equal(obs.shadowObservers.size, 0);
    assert.equal(disconnected.length, 2); // body observer + shadow observer
  } finally {
    globalThis.MutationObserver = origObs;
    globalThis.document = origDoc;
  }
});

test('computeAnchorCoordinates maps all 8 corners/edges, offsets, and wrapper deltas', () => {
  const videoRect = { left: 120, top: 60, width: 640, height: 360 };
  const wrapperRect = { left: 100, top: 50, width: 0, height: 0 };

  assert.deepEqual(
    computeAnchorCoordinates(videoRect, wrapperRect, { anchor: 'top-left', offsetX: 0, offsetY: 0 }, 12),
    { anchorX: '32px', anchorY: '22px', alignX: '0%', alignY: '0%' }
  );
  assert.deepEqual(
    computeAnchorCoordinates(videoRect, wrapperRect, { anchor: 'top', offsetX: 5, offsetY: -4 }, 12),
    { anchorX: '345px', anchorY: '18px', alignX: '-50%', alignY: '0%' }
  );
  assert.deepEqual(
    computeAnchorCoordinates(videoRect, wrapperRect, { anchor: 'top-right', offsetX: -10, offsetY: 8 }, 12),
    { anchorX: '638px', anchorY: '30px', alignX: '-100%', alignY: '0%' }
  );
  assert.deepEqual(
    computeAnchorCoordinates(videoRect, wrapperRect, { anchor: 'left', offsetX: 0, offsetY: 0 }, 12),
    { anchorX: '32px', anchorY: '190px', alignX: '0%', alignY: '-50%' }
  );
  assert.deepEqual(
    computeAnchorCoordinates(videoRect, wrapperRect, { anchor: 'right', offsetX: 0, offsetY: 0 }, 12),
    { anchorX: '648px', anchorY: '190px', alignX: '-100%', alignY: '-50%' }
  );
  assert.deepEqual(
    computeAnchorCoordinates(videoRect, wrapperRect, { anchor: 'bottom-left', offsetX: 0, offsetY: 0 }, 12),
    { anchorX: '32px', anchorY: '358px', alignX: '0%', alignY: '-100%' }
  );
  assert.deepEqual(
    computeAnchorCoordinates(videoRect, wrapperRect, { anchor: 'bottom', offsetX: 0, offsetY: 0 }, 12),
    { anchorX: '340px', anchorY: '358px', alignX: '-50%', alignY: '-100%' }
  );
  assert.deepEqual(
    computeAnchorCoordinates(videoRect, wrapperRect, { anchor: 'bottom-right', offsetX: -15, offsetY: -20 }, 12),
    { anchorX: '633px', anchorY: '338px', alignX: '-100%', alignY: '-100%' }
  );

  // Collapsed/hidden video returns null rather than resetting coordinates to 0,0
  assert.equal(computeAnchorCoordinates({ left: 0, top: 0, width: 0, height: 0 }, wrapperRect, DEFAULT_POSITION), null);
});

test('resolveSitePosition isolates per-platform rules and nudges safely', () => {
  const sitePositions = ensureBuiltinPlatformPresets([
    { id: 'youtube', label: 'YouTube', pattern: 'youtube.com', anchor: 'top-right', offsetX: -10, offsetY: 12, builtin: true },
    { id: 'facebook', label: 'Facebook', pattern: 'facebook.com', anchor: 'bottom-left', offsetX: 0, offsetY: -30, builtin: true },
    { id: 'instagram', label: 'Instagram', pattern: 'instagram.com', anchor: 'bottom-right', offsetX: 0, offsetY: 0, builtin: true },
  ]);
  const fallback = { anchor: 'left', offsetX: 4, offsetY: 0 };

  assert.deepEqual(resolveSitePosition(sitePositions, fallback, 'https://www.youtube.com/watch?v=123'), {
    anchor: 'top-right',
    offsetX: -10,
    offsetY: 12,
  });
  assert.deepEqual(resolveSitePosition(sitePositions, fallback, 'https://www.facebook.com/reel/99'), {
    anchor: 'bottom-left',
    offsetX: 0,
    offsetY: -30,
  });
  assert.deepEqual(resolveSitePosition(sitePositions, fallback, 'https://www.instagram.com/p/xyz/'), {
    anchor: 'bottom-right',
    offsetX: 0,
    offsetY: 0,
  });

  // X (Twitter) builtin preset restored via ensureBuiltinPlatformPresets and avoids query false positives
  assert.equal(BUILTIN_PLATFORM_PRESETS.some((p) => p.id === 'x'), true);
  assert.deepEqual(resolveSitePosition(sitePositions, fallback, 'https://x.com/user/status/1'), {
    anchor: 'top-left',
    offsetX: 0,
    offsetY: 50,
  });
  assert.deepEqual(resolveSitePosition(sitePositions, fallback, 'https://twitter.com/home'), {
    anchor: 'top-left',
    offsetX: 0,
    offsetY: 50,
  });
  assert.deepEqual(resolveSitePosition(sitePositions, fallback, 'https://example.com/?next=x.com'), fallback);

  // Verify default settings & platform presets
  assert.equal(DEFAULT_SETTINGS.controllerOpacity, 0.3);
  assert.equal(DEFAULT_SETTINGS.controllerButtonSize, 8);
  assert.equal(DEFAULT_SETTINGS.logLevel, LOG_LEVELS.WARNING);
  assert.deepEqual(DEFAULT_POSITION, { anchor: 'top-left', offsetX: 0, offsetY: 50 });
  assert.deepEqual(normalizePosition(undefined), { anchor: 'top-left', offsetX: 0, offsetY: 50 });
  assert.deepEqual(getDefaultPositionForSite('__default__'), { anchor: 'top-left', offsetX: 0, offsetY: 50 });
  assert.deepEqual(getDefaultPositionForSite('youtube'), { anchor: 'top-left', offsetX: 0, offsetY: 50 });
  assert.deepEqual(getDefaultPositionForSite('facebook'), { anchor: 'top-left', offsetX: 0, offsetY: 60 });
  assert.deepEqual(getDefaultPositionForSite('instagram'), { anchor: 'top-left', offsetX: 0, offsetY: 50 });
  assert.deepEqual(getDefaultPositionForSite('x'), { anchor: 'top-left', offsetX: 0, offsetY: 50 });

  let nudged = nudgePosition({ anchor: 'bottom-right', offsetX: 0, offsetY: 0 }, 'up', 10);
  nudged = nudgePosition(nudged, 'left', 15);
  assert.deepEqual(nudged, { anchor: 'bottom-right', offsetX: -15, offsetY: -10 });

  assert.equal(normalizeSitePatternInput('https://www.Vimeo.com/12345'), 'vimeo.com');
  assert.equal(normalizeSitePatternInput('/\\.edu$/i'), '/\\.edu$/i');
});

test('FacebookHandler resolves bounded player containers without console.warn or escaping <body>', () => {
  assert.equal(FacebookHandler.matches('www.facebook.com'), true);
  assert.equal(FacebookHandler.matches('facebook.com'), true);
  assert.equal(FacebookHandler.matches('m.facebook.com'), true);
  assert.equal(FacebookHandler.matches('web.facebook.com'), true);
  assert.equal(FacebookHandler.matches('fb.watch'), true);
  assert.equal(FacebookHandler.matches('notfacebook.com'), false);

  const origWarn = console.warn;
  const origError = console.error;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  console.error = (...args) => warnings.push(args.join(' '));
  logger.setVerbosity(LOG_LEVELS.WARNING);

  try {
    const fb = new FacebookHandler();

    // 1. Shallow DOM (< 7 levels): html > body > playerWrap > video -> zero warnings, stays on playerWrap
    const html = createMockElement('html');
    const body = createMockElement('body');
    const shallowWrap = createMockElement('div');
    const shallowVideo = createMockElement('video');
    html.appendChild(body);
    body.appendChild(shallowWrap);
    shallowWrap.appendChild(shallowVideo);

    const shallowPos = fb.getControllerPosition(shallowWrap, shallowVideo);
    assert.equal(shallowPos.insertionPoint, shallowWrap);
    assert.equal(warnings.length, 0);

    // 2. Deep Comet DOM: html > body > feed[role=feed] > article[role=article] > card > wrap > surface > parent > video
    const feed = createMockElement('div');
    feed.setAttribute('role', 'feed');
    const article = createMockElement('div');
    article.setAttribute('role', 'article');
    const card = createMockElement('div');
    const wrap = createMockElement('div');
    const surface = createMockElement('div');
    const innerParent = createMockElement('div');
    const deepVideo = createMockElement('video');
    body.appendChild(feed);
    feed.appendChild(article);
    article.appendChild(card);
    card.appendChild(wrap);
    wrap.appendChild(surface);
    surface.appendChild(innerParent);
    innerParent.appendChild(deepVideo);

    const deepPos = fb.getControllerPosition(innerParent, deepVideo);
    assert.equal(deepPos.insertionPoint, card);
    assert.notEqual(deepPos.insertionPoint, article);
    assert.notEqual(deepPos.insertionPoint, html);
    assert.notEqual(deepPos.insertionPoint, body);

    // 3. Oversized feed column bounding rect stops before ballooning wrapper
    const oversizedCol = createMockElement('div');
    oversizedCol.getBoundingClientRect = () => ({ left: 0, top: 0, width: 680, height: 3200 });
    const boundedPlayer = createMockElement('div');
    boundedPlayer.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 360 });
    const mediaBox = createMockElement('div');
    mediaBox.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 360 });
    const sizedVideo = createMockElement('video');
    sizedVideo.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 360 });
    body.appendChild(oversizedCol);
    oversizedCol.appendChild(boundedPlayer);
    boundedPlayer.appendChild(mediaBox);
    mediaBox.appendChild(sizedVideo);

    const sizedPos = fb.getControllerPosition(mediaBox, sizedVideo);
    assert.equal(sizedPos.insertionPoint, boundedPlayer);

    // 4. Detached subtree (parentElement === null) -> returns direct parent cleanly with zero warnings
    const detachedParent = createMockElement('div');
    const detachedVideo = createMockElement('video');
    detachedParent.appendChild(detachedVideo);
    const detachedPos = fb.getControllerPosition(detachedParent, detachedVideo);
    assert.equal(detachedPos.insertionPoint, detachedParent);
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
});

test('Sibling site handlers and VideoController.insertIntoDOM never escape <body> or <html>', () => {
  const docNode = { nodeType: 9, tagName: undefined };
  const html = createMockElement('html');
  html.parentNode = docNode;
  const body = createMockElement('body');
  docNode.documentElement = html;
  docNode.body = body;
  html.appendChild(body);

  const directWrap = createMockElement('div');
  const video = createMockElement('video');
  body.appendChild(directWrap);
  directWrap.appendChild(video);

  for (const Handler of [YouTubeHandler, NetflixHandler, AmazonHandler, AppleHandler, DailymotionHandler]) {
    const h = new Handler();
    const fromDirect = h.getControllerPosition(directWrap, video);
    assert.equal(fromDirect.insertionPoint, directWrap, `${Handler.name} should stay on directWrap under body`);

    const fromBody = h.getControllerPosition(body, video);
    assert.equal(fromBody.insertionPoint, body, `${Handler.name} should not climb from body to html`);
  }

  // AppleHandler still climbs to ShadowRoot (nodeType 11) when video is wrapped inside shadow DOM
  const host = createMockElement('apple-tv-plus-player');
  const shadow = host.attachShadow({ mode: 'open' });
  const shadowInner = createMockElement('div');
  shadow.appendChild(shadowInner);
  shadowInner.parentNode = shadow;
  shadowInner.parentElement = null;
  const appleShadowPos = new AppleHandler().getControllerPosition(shadowInner, video);
  assert.equal(appleShadowPos.insertionPoint, shadow);

  // FrameHandler stops before body/html even if html/body has overflow: hidden
  const origGetComputedStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ overflow: 'hidden', overflowX: 'hidden', overflowY: 'hidden' });
  try {
    html.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 720 });
    body.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1280, height: 720 });
    video.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 360 });
    const framePos = new FrameHandler().getControllerPosition(body, video);
    assert.equal(framePos.insertionPoint, body);
  } finally {
    globalThis.getComputedStyle = origGetComputedStyle;
  }

  // VideoController.insertIntoDOM clamps html/#document anchors and beforeParent on body safely inside <body>
  const inserted = [];
  body.firstChild = directWrap;
  body.insertBefore = (frag, ref) => {
    inserted.push({ container: 'BODY', ref });
    return frag;
  };
  html.insertBefore = () => {
    throw new Error('Must never insert into <html>');
  };
  docNode.createDocumentFragment = () => ({ appendChild: () => {} });

  const origGetPos = siteHandlerManager.getControllerPosition;
  try {
    siteHandlerManager.getControllerPosition = () => ({
      insertionPoint: html,
      insertionMethod: 'firstChild',
      targetParent: html,
    });
    VideoController.prototype.insertIntoDOM.call({ parent: body, video }, docNode, createMockElement('vsc-controller'));

    siteHandlerManager.getControllerPosition = () => ({
      insertionPoint: body,
      insertionMethod: 'beforeParent',
      targetParent: body,
    });
    VideoController.prototype.insertIntoDOM.call({ parent: body, video }, docNode, createMockElement('vsc-controller'));

    assert.equal(inserted.length, 2);
    assert.equal(inserted[0].container, 'BODY');
    assert.equal(inserted[1].container, 'BODY');
  } finally {
    siteHandlerManager.getControllerPosition = origGetPos;
  }
});

test('extractChangelogSection isolates version-specific release notes cleanly', () => {
  const sample = [
    '# Changelog',
    '',
    '## [1.0.1] - 2026-11-14',
    '',
    '### Fixed',
    '- Bug A',
    '- Bug B',
    '',
    '## [1.0.0] - 2026-11-13',
    '',
    '### Added',
    '- Initial release',
  ].join('\r\n');

  assert.equal(extractChangelogSection(sample, '1.0.1'), '### Fixed\n- Bug A\n- Bug B');
  assert.equal(extractChangelogSection(sample, '1.0.0'), '### Added\n- Initial release');
  assert.equal(extractChangelogSection(sample, '9.9.9'), '');
});

test('url-safety blocks SSRF private/loopback/CGNAT/NAT64/IPv6-mapped hosts while permitting exact same-origin dev scans', () => {
  assert.equal(isSafeHttpUrl('https://cdn.example.com/photo.png'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('file:///C:/Windows/win.ini'), false);

  assert.equal(isPrivateOrLocalIpv4Octets(100, 64, 0, 1), true); // CGNAT
  assert.equal(isPrivateOrLocalIpv4Octets(169, 254, 169, 254), true); // Cloud metadata
  assert.equal(isPrivateOrLocalIpv4Octets(172, 16, 0, 1), true);
  assert.equal(isPrivateOrLocalIpv4Octets(8, 8, 8, 8), false);

  // Disallowed local/private targets (including IPv4-translated, 6to4 private, Discard, ::/96, Benchmarking)
  for (const blocked of [
    'http://127.0.0.1:8080/secret.png',
    'http://localhost/admin.png',
    'http://sub.localhost/a.png',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.1.2/internal.png',
    'http://192.168.1.1/router.png',
    'http://192.0.0.1/ietf.png',
    'http://198.18.0.1/bench.png',
    'http://[::1]/loopback.png',
    'http://[::2]/compat.png',
    'http://[0:0:0:0:0:0:0:1]/loopback.png',
    'http://[::ffff:127.0.0.1]/mapped.png',
    'http://[::ffff:0:127.0.0.1]/translated-loopback.png',
    'http://[::ffff:0:10.0.0.1]/translated-rfc1918.png',
    'http://[0:0:0:0:0:ffff:7f00:1]/mapped-hex.png',
    'http://[64:ff9b::10.0.0.1]/nat64.png',
    'http://[2002:7f00:0001::1]/6to4-loopback.png',
    'http://[2002:a9fe:a9fe::1]/6to4-meta.png',
    'http://[100::1]/discard.png',
    'http://[fc00::1]/ula.png',
    'http://[fe80::1]/link-local.png',
    'http://metadata.google.internal/computeMetadata/v1/',
  ]) {
    assert.equal(isDisallowedPrivateOrLocalUrl(blocked), true, `Expected blocked: ${blocked}`);
  }

  // Public URLs allowed
  assert.equal(isDisallowedPrivateOrLocalUrl('https://images.unsplash.com/photo-1.jpg'), false);
  assert.equal(isDisallowedPrivateOrLocalUrl('https://[2606:4700:4700::1111]/img.png'), false);

  // Exact same-origin loopback permitted ONLY for active dev origin, never cross-port or cross-host
  assert.equal(
    isDisallowedPrivateOrLocalUrl('http://127.0.0.1:5173/hero.png', 'http://127.0.0.1:5173'),
    false
  );
  assert.equal(
    isDisallowedPrivateOrLocalUrl('http://127.0.0.1:9999/other.png', 'http://127.0.0.1:5173'),
    true
  );
  assert.equal(
    isDisallowedPrivateOrLocalUrl('http://169.254.169.254/meta', 'http://127.0.0.1:5173'),
    true
  );

  // Magic-byte verification including UTF-8 BOM + comment + DOCTYPE SVG detection
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  const htmlBytes = new TextEncoder().encode('<!doctype html><html>error</html>');
  const bomSvgBytes = new Uint8Array([
    0xef, 0xbb, 0xbf,
    ...new TextEncoder().encode('<?xml version="1.0"?><!-- Generator: Test --><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg width="10" height="10"></svg>'),
  ]);
  assert.equal(detectFormatFromBytes(pngBytes, 'image/webp'), 'PNG');
  assert.equal(detectFormatFromBytes(webpBytes, 'image/png'), 'WEBP');
  assert.equal(detectFormatFromBytes(bomSvgBytes, ''), 'SVG');
  assert.equal(hasValidImageMagicBytes(bomSvgBytes), true);
  assert.equal(hasValidImageMagicBytes(pngBytes), true);
  assert.equal(hasValidImageMagicBytes(htmlBytes), false);

  // Path & Windows reserved / multi-dot / BiDi / long-name truncation sanitization
  assert.equal(sanitizeRelativeDownloadPath('../../etc/passwd'), 'etc/passwd');
  assert.equal(sanitizeRelativeDownloadPath('folder/nul .png'), 'folder/image.png');
  assert.equal(sanitizeRelativeDownloadPath('folder/con .a.b.c.d.e.f.png'), 'folder/image.png');
  assert.equal(sanitizeRelativeDownloadPath('nul .png'), 'image.png');
  assert.equal(sanitizeRelativeDownloadPath('a/b/c/d/e/f/photo\u061c\u200e\u200f\u202Egpj.png'), 'a/b/c/d/photogpj.png');
  const longSanitized = sanitizeRelativeDownloadPath(`${'a'.repeat(119)} .png`);
  assert.ok(longSanitized.endsWith('.png'), `Long filename must preserve .png extension: ${longSanitized}`);
  assert.equal(/[ .]$/.test(longSanitized), false, 'Truncated filename must never end with space or dot');
});

test('zip-builder produces valid UTF-8 PKZIP STORE archives with IEEE CRC-32 and safe names', async () => {
  // Known IEEE 802.3 CRC-32 check value for ASCII "123456789" === 0xCBF43926
  const checkBytes = new TextEncoder().encode('123456789');
  assert.equal(computeCrc32(checkBytes), 0xcbf43926);

  assert.equal(sanitizeFileName('nul .png', 'fallback.png'), 'fallback.png');
  assert.equal(sanitizeFileName('CON.jpg', 'safe.jpg'), 'safe.jpg');
  assert.equal(sanitizeFileName('..hidden\u202E.png', 'safe.png'), 'hidden.png');
  assert.equal(sanitizeFolderSegment('a/b/../c/d/e/f'), 'a/b/c/d');

  const used = new Set();
  assert.equal(deduplicateEntryName(used, 'photo.png'), 'photo.png');
  assert.equal(deduplicateEntryName(used, 'PHOTO.PNG'), 'PHOTO (1).PNG');

  const zip = createZipBuilder();
  const f1 = zip.addFile('hero.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  const f2 = zip.addFile('hero.png', new Uint8Array([1, 2, 3, 4]));
  assert.equal(f1, 'hero.png');
  assert.equal(f2, 'hero (1).png');
  assert.equal(zip.getCount(), 2);

  const bytes = zip.buildUint8Array();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Local file header magic PK\x03\x04 + UTF-8 flag 0x0800
  assert.equal(view.getUint32(0, true), 0x04034b50);
  assert.equal(view.getUint16(6, true), 0x0800);
  // End of Central Directory magic PK\x05\x06 at tail - 22 + entry count === 2
  const eocdOffset = bytes.length - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50);
  assert.equal(view.getUint16(eocdOffset + 8, true), 2);
  assert.equal(view.getUint16(eocdOffset + 10, true), 2);

  // Zero-copy Blob matches Uint8Array byte-for-byte
  const blobBuf = new Uint8Array(await zip.buildBlob().arrayBuffer());
  assert.deepEqual(blobBuf, bytes);
});

test('image-filters parses comma srcset, upgrades high-res CDN URLs, filters resolutions, and runs Smart Filter cleanly', () => {
  // Cloudinary URL containing commas inside path must not break srcset splitting
  const srcset =
    'https://res.cloudinary.com/demo/image/upload/w_400,q_auto/sample.jpg 400w, https://res.cloudinary.com/demo/image/upload/w_1920,q_auto/sample.jpg 1920w';
  assert.deepEqual(parseSrcset(srcset, 'https://example.com/'), [
    'https://res.cloudinary.com/demo/image/upload/w_400,q_auto/sample.jpg',
    'https://res.cloudinary.com/demo/image/upload/w_1920,q_auto/sample.jpg',
  ]);

  assert.deepEqual(
    extractCssUrls('background: url("https://cdn.example.com/a.png"), url(/b.webp)', 'https://example.com/dir/'),
    ['https://cdn.example.com/a.png', 'https://example.com/b.webp']
  );

  // High-res original upgraders
  assert.deepEqual(buildHighResUpgrades('https://pbs.twimg.com/media/AbCdEfG?format=jpg&name=small'), [
    'https://pbs.twimg.com/media/AbCdEfG?format=jpg&name=orig',
  ]);
  assert.deepEqual(buildHighResUpgrades('https://i.pinimg.com/474x/aa/bb/cc.jpg'), [
    'https://i.pinimg.com/originals/aa/bb/cc.jpg',
  ]);
  assert.deepEqual(
    buildHighResUpgrades('https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Cat.jpg/320px-Cat.jpg'),
    ['https://upload.wikimedia.org/wikipedia/commons/a/ab/Cat.jpg']
  );
  assert.deepEqual(buildHighResUpgrades('https://site.com/wp-content/uploads/2026/photo-300x200.png'), [
    'https://site.com/wp-content/uploads/2026/photo.png',
  ]);
  assert.deepEqual(buildHighResUpgrades('https://i.imgur.com/AbCdEfGm.jpg'), [
    'https://i.imgur.com/AbCdEfG.jpg',
  ]);

  assert.equal(detectImageFormat('https://cdn.example.com/pic?format=webp'), 'WEBP');
  assert.equal(detectImageFormat('data:image/svg+xml;utf8,<svg/>'), 'SVG');

  // Canonical key preserves distinct identity query params while collapsing sizing params
  assert.equal(
    canonicalImageKey('https://cdn.example.com/img.jpg?id=42&w=400'),
    canonicalImageKey('https://cdn.example.com/img.jpg?id=42&w=1920')
  );
  assert.notEqual(
    canonicalImageKey('https://cdn.example.com/img.jpg?id=42&w=400'),
    canonicalImageKey('https://cdn.example.com/img.jpg?id=99&w=400')
  );

  // Resolution presets & filtering including unknown-dimension guard
  const items = [
    { src: 'https://ex.com/4k.png', width: 3840, height: 2160, format: 'PNG', orientation: 'wide', domIndex: 0, fileNameStem: '4k', searchHaystack: '4k.png', searchHaystackLower: '4k.png' },
    { src: 'https://ex.com/fhd.jpg', width: 1920, height: 1080, format: 'JPG', orientation: 'wide', domIndex: 1, fileNameStem: 'fhd', searchHaystack: 'fhd.jpg', searchHaystackLower: 'fhd.jpg' },
    { src: 'https://ex.com/hd.webp', width: 1280, height: 720, format: 'WEBP', orientation: 'wide', domIndex: 2, fileNameStem: 'hd', searchHaystack: 'hd.webp', searchHaystackLower: 'hd.webp' },
    { src: 'https://ex.com/icon-logo.png', width: 64, height: 64, format: 'PNG', orientation: 'square', domIndex: 3, fileNameStem: 'icon-logo', searchHaystack: 'icon-logo.png', searchHaystackLower: 'icon-logo.png' },
    { src: 'https://ex.com/unknown.svg', width: 0, height: 0, format: 'SVG', orientation: 'unknown', domIndex: 4, fileNameStem: 'unknown', searchHaystack: 'unknown.svg', searchHaystackLower: 'unknown.svg' },
  ];

  assert.equal(matchesResolutionPreset(items[0], 'uhd'), true);
  assert.equal(matchesResolutionPreset(items[1], 'fhd'), true);
  assert.equal(matchesResolutionPreset(items[2], 'fhd'), false);
  assert.equal(matchesResolutionPreset(items[2], 'hd'), true);
  assert.equal(matchesResolutionPreset(items[3], 'small'), true);

  // Explicit HD preset must exclude 0x0 unknown items even when includeUnknown is true
  const hdPrefs = {
    resPreset: 'hd',
    smartFilter: false,
    minWidth: 0,
    maxWidth: 0,
    minHeight: 0,
    maxHeight: 0,
    orientation: 'any',
    formats: [],
    onlySelected: false,
    includeUnknown: true,
  };
  assert.deepEqual(
    items.filter((it) => itemMatchesFilters(it, hdPrefs)).map((it) => it.fileNameStem),
    ['4k', 'fhd', 'hd']
  );

  // Smart Filter keeps real photos and filters out tiny logo/icon clutter
  const smartSet = computeSmartAllowedSet(items);
  assert.equal(smartSet.has('https://ex.com/4k.png'), true);
  assert.equal(smartSet.has('https://ex.com/icon-logo.png'), false);

  // Stateless regex search matcher (stripped g/y flags must match repeatedly)
  const rxMatcher = buildSearchMatcher('/fhd|4k/gi');
  assert.equal(rxMatcher(items[0]), true);
  assert.equal(rxMatcher(items[0]), true);
  assert.equal(rxMatcher(items[2]), false);

  // Sort by width_desc
  assert.deepEqual(
    sortImages(items, 'width_desc').map((it) => it.width),
    [3840, 1920, 1280, 64, 0]
  );
});

test('image-pipeline & svg-sanitizer enforce region crop clamping, lossless pass-through, SVG sanitization, and hardened HTML board CSP', () => {
  // C1: physical pixel { x, y, width, height } region crop clamping
  assert.deepEqual(
    computeRegionCropBox({ x: 100, y: 50, width: 400, height: 300 }, 1920, 1080),
    { sx: 100, sy: 50, sw: 400, sh: 300 }
  );
  assert.deepEqual(
    computeRegionCropBox({ x: 1900, y: 1070, width: 500, height: 500 }, 1920, 1080),
    { sx: 1900, sy: 1070, sw: 20, sh: 10 }
  );
  assert.throws(() => computeRegionCropBox({ x: 0, y: 0, width: NaN, height: 100 }, 1920, 1080));
  assert.throws(() => computeRegionCropBox({ x: 0, y: 0, width: 0, height: 100 }, 1920, 1080));

  // M5: lossless pass-through skips unnecessary canvas re-encoding when maxEdge >= image dims
  assert.equal(canPassThroughLosslessly('GIF', 'original', 'ALL', 1920, 640, 480), true);
  assert.equal(canPassThroughLosslessly('PNG', 'png', 'ALL', 1920, 1280, 720), true);
  assert.equal(canPassThroughLosslessly('PNG', 'png', 'ALL', 1000, 1920, 1080), false);
  assert.equal(canPassThroughLosslessly('WEBP', 'png', 'ALL', 0, 800, 600), false);

  // Per-format Convert matrix & File name modes + basedonurl subfolder
  assert.equal(shouldConvertItem('WEBP', 'png', 'NONE'), false);
  assert.equal(shouldConvertItem('WEBP', 'png', 'WEBP'), true);
  assert.equal(shouldConvertItem('JPG', 'png', 'WEBP'), false);
  assert.equal(shouldConvertItem('SVG', 'png', 'ALL'), true);

  const sampleItem = { fileNameStem: 'hero', width: 1920, height: 1080 };
  assert.equal(
    buildOutputFilename(sampleItem, 'png', 1, { fileNameMode: FILENAME_MODES.SYSTEM_NAME }),
    'imgi_1_hero.png'
  );
  assert.equal(
    buildOutputFilename(sampleItem, 'png', 1, { fileNameMode: FILENAME_MODES.ORIGINAL_FILE_NAME }),
    'hero.png'
  );
  assert.equal(
    buildOutputFilename(sampleItem, 'png', 1, { fileNameMode: FILENAME_MODES.RES_NAME }),
    '1920x1080_hero.png'
  );
  assert.equal(
    buildOutputFilename(sampleItem, 'png', 2, { fileNameMode: FILENAME_MODES.CUSTOM_NAME, customName: 'shot' }),
    'shot_002.png'
  );
  assert.equal(
    buildOutputFilename(sampleItem, 'png', 1, { fileNameMode: FILENAME_MODES.CUSTOM_NAME, customName: 'MHS' }),
    'MHS_001.png'
  );
  assert.equal(
    buildOutputFilename(sampleItem, 'png', 1, { fileNameMode: FILENAME_MODES.CUSTOM_NAME, customName: '   ' }),
    'image_001.png'
  );
  assert.equal(
    buildOutputFilename(sampleItem, 'png', 3, {
      fileNameMode: FILENAME_MODES.CUSTOM_NAME,
      customName: '{domain}_{name}_{index}',
      pageDomain: 'gallery.example.com',
    }),
    'gallery.example.com_hero_003.png'
  );
  assert.deepEqual(parseRelativeDownloadPath('MHS_001.png'), {
    safePath: 'MHS_001.png',
    leafName: 'MHS_001.png',
    hasSubfolder: false,
  });
  assert.deepEqual(parseRelativeDownloadPath('../Gallery/sub\\MHS_001.png'), {
    safePath: 'Gallery/sub/MHS_001.png',
    leafName: 'MHS_001.png',
    hasSubfolder: true,
  });
  assert.deepEqual(parseRelativeDownloadPath(''), {
    safePath: 'image.png',
    leafName: 'image.png',
    hasSubfolder: false,
  });
  assert.deepEqual(parseRelativeDownloadPath('', 'archive.zip'), {
    safePath: 'archive.zip',
    leafName: 'archive.zip',
    hasSubfolder: false,
  });
  assert.deepEqual(parseRelativeDownloadPath('../../..', 'board.html'), {
    safePath: 'board.html',
    leafName: 'board.html',
    hasSubfolder: false,
  });
  assert.deepEqual(parseRelativeDownloadPath('Gallery/', 'images.zip'), {
    safePath: 'Gallery/images.zip',
    leafName: 'images.zip',
    hasSubfolder: true,
  });
  assert.deepEqual(parseRelativeDownloadPath('CON/NUL.png', 'fallback.png'), {
    safePath: 'fallback.png',
    leafName: 'fallback.png',
    hasSubfolder: false,
  });
  assert.deepEqual(parseRelativeDownloadPath('a/b/c/d/e/f/MHS_001.png'), {
    safePath: 'a/b/c/d/MHS_001.png',
    leafName: 'MHS_001.png',
    hasSubfolder: true,
  });
  assert.equal(formatToMime('PNG'), 'image/png');
  assert.equal(formatToMime('JPG'), 'image/jpeg');
  assert.equal(formatToMime(' jpeg '), 'image/jpeg');
  assert.equal(formatToMime('WEBP'), 'image/webp');
  assert.equal(formatToMime('GIF'), 'image/gif');
  assert.equal(formatToMime('BMP'), 'image/bmp');
  assert.equal(formatToMime('AVIF'), 'image/avif');
  assert.equal(formatToMime('SVG'), 'image/svg+xml');
  assert.equal(formatToMime('svg+xml'), 'image/svg+xml');
  assert.equal(formatToMime('ICO'), 'image/x-icon');
  assert.equal(formatToMime('TIFF'), 'image/tiff');
  assert.equal(formatToMime('tif'), 'image/tiff');
  assert.equal(formatToMime('apng'), 'image/png');
  assert.equal(formatToMime('UNKNOWN'), 'image/png');
  assert.equal(
    buildSubfolderPrefix('basedonurl', { pageTitle: 'Product Gallery', pageDomain: 'shop.example.com' }),
    'Product Gallery'
  );
  // Slashes in page titles stay a single folder segment, and $& / {width} in stems must not corrupt output
  assert.equal(
    buildSubfolderPrefix('basedonurl', { pageTitle: 'r/wallpapers - 2026/05/01', pageDomain: 'reddit.com' }),
    'r_wallpapers - 2026_05_01'
  );
  assert.equal(
    buildOutputFilename(
      { fileNameStem: 'price_$&_50_{width}', width: 1920, height: 1080 },
      'png',
      1,
      { fileNameMode: FILENAME_MODES.ORIGINAL_FILE_NAME }
    ),
    'price_$&_50_{width}.png'
  );

  // L2: Offline HTML board CSP + accurate filtered count
  const board = buildOfflineHtmlBoard(
    [
      { src: 'https://cdn.example.com/a.png', fileNameStem: 'a', width: 800, height: 600, format: 'PNG', fileSize: 2048 },
      { src: 'javascript:alert(1)', fileNameStem: 'bad', width: 10, height: 10, format: 'PNG', fileSize: 0 },
    ],
    { pageDomain: 'example.com', pageUrl: 'https://example.com/' }
  );
  assert.equal(board.count, 1);
  assert.match(board.html, /base-uri 'none'; form-action 'none'; object-src 'none';/);
  assert.match(board.html, /1 image · Source:/);
  assert.doesNotMatch(board.html, /javascript:alert/);

  // C2 & M5: SVG dimension priority + prefixed/root/SMIL/style sanitization
  const makeSvgNode = (nodeName, attrEntries = [], children = []) => {
    const attrMap = new Map(attrEntries);
    const node = {
      nodeType: 1,
      nodeName,
      localName: nodeName.includes(':') ? nodeName.split(':').pop() : nodeName,
      tagName: nodeName,
      textContent: '',
      childNodes: [],
      get attributes() {
        return Array.from(attrMap.entries()).map(([name, value]) => ({
          name,
          localName: name.includes(':') ? name.split(':').pop() : name,
          value,
        }));
      },
      getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
      setAttribute: (k, v) => attrMap.set(k, String(v)),
      removeAttribute: (k) => attrMap.delete(k),
      remove() {
        if (this.parentNode) {
          const i = this.parentNode.childNodes.indexOf(this);
          if (i >= 0) this.parentNode.childNodes.splice(i, 1);
        }
      },
    };
    for (const c of children) {
      c.parentNode = node;
      node.childNodes.push(c);
    }
    return node;
  };

  // Root <script> or <svg:script> rejected cleanly (returns null)
  assert.equal(isBannedSvgNode(makeSvgNode('svg:script')), true);
  assert.equal(sanitizeSvgElement(makeSvgNode('script')), null);

  const prefixedScript = makeSvgNode('svg:script');
  const smilSet = makeSvgNode('set', [['attributeName', 'href'], ['to', 'javascript:alert(1)']]);
  const styleNode = makeSvgNode('style');
  styleNode.textContent = '@import url("https://evil.com/x.css"); .a { fill: url(#grad1); background: url(https://evil.com/p.png); }';
  const badUse = makeSvgNode('use', [['x:href', 'javascript:alert(1)'], ['x:onload', 'alert(2)'], ['href', '#safe']]);
  const svgRoot = makeSvgNode(
    'svg',
    [['width', '128'], ['height', '128'], ['viewBox', '0 0 24 24']],
    [prefixedScript, smilSet, styleNode, badUse]
  );

  // Explicit numeric width/height takes priority over viewBox
  assert.deepEqual(parseSvgPixelDimensions(svgRoot), {
    width: 128,
    height: 128,
    viewBoxWidth: 24,
    viewBoxHeight: 24,
  });

  const sanitized = sanitizeSvgElement(svgRoot);
  assert.ok(sanitized);
  assert.equal(sanitized.childNodes.length, 2); // style + badUse remain; svg:script + smilSet removed
  assert.equal(badUse.getAttribute('x:href'), null);
  assert.equal(badUse.getAttribute('x:onload'), null);
  assert.equal(badUse.getAttribute('href'), '#safe');
  assert.doesNotMatch(styleNode.textContent, /@import|evil\.com/i);
  assert.match(styleNode.textContent, /url\(#grad1\)/);
});

test('background-images coordinator enforces galleryTabId=-1 Incognito fail-closed, image-only DNR, port ref-counting, and chrome:// allowlist', async () => {
  const sessionStore = {};
  const dnrRules = new Map();
  const openedUrls = [];
  const fetchCalls = [];
  const runtimeBroadcasts = [];
  const contextClickListeners = [];
  const createdWindows = [];
  let actionPopupPath = null;
  let lastPanelBehavior = null;
  let lastPanelOptions = null;
  let rejectSidePanelOpen = false;
  const mockTabs = new Map([
    [10, { id: 10, windowId: 1, url: 'https://normal.example.com/gallery', title: 'Normal', incognito: false }],
    [20, { id: 20, windowId: 2, url: 'https://secret.example.com/private', title: 'Secret', incognito: true }],
  ]);

  const mockChrome = {
    runtime: {
      id: 'ext-test-id',
      getURL: (p = '') => `chrome-extension://ext-test-id/${p}`,
      sendMessage: async (msg) => runtimeBroadcasts.push(msg),
      onConnect: { addListener: () => {} },
      onMessage: { addListener: () => {} },
    },
    storage: {
      local: { get: async () => ({}) },
      session: {
        get: async (keys) => {
          const out = {};
          for (const k of Array.isArray(keys) ? keys : [keys]) out[k] = sessionStore[k];
          return out;
        },
        set: async (obj) => Object.assign(sessionStore, obj),
        remove: async (k) => { delete sessionStore[k]; },
      },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      get: async (id) => {
        if (!mockTabs.has(id)) throw new Error('No tab with id');
        return mockTabs.get(id);
      },
      query: async () => Array.from(mockTabs.values()),
      create: async (props) => {
        openedUrls.push(props);
        return { id: 999 };
      },
      sendMessage: async () => ({}),
      onRemoved: { addListener: () => {} },
    },
    windows: {
      create: async (props) => {
        createdWindows.push(props);
        return { id: 77, tabs: [{ id: 770 }] };
      },
    },
    contextMenus: {
      onClicked: { addListener: (fn) => contextClickListeners.push(fn) },
    },
    commands: {
      onCommand: { addListener: () => {} },
    },
    declarativeNetRequest: {
      getSessionRules: async () => Array.from(dnrRules.values()),
      updateSessionRules: async ({ removeRuleIds = [], addRules = [] }) => {
        for (const id of removeRuleIds) dnrRules.delete(id);
        for (const r of addRules) dnrRules.set(r.id, r);
      },
    },
    scripting: {
      executeScript: async () => [{ result: { ok: true, isTop: true, images: [] } }],
    },
    action: {
      setPopup: async ({ popup }) => {
        actionPopupPath = popup;
      },
      onClicked: { addListener: () => {} },
    },
    sidePanel: {
      setPanelBehavior: async (opts) => {
        lastPanelBehavior = opts;
      },
      setOptions: async (opts) => {
        lastPanelOptions = opts;
      },
      open: async () => {
        if (rejectSidePanelOpen) throw new Error('Side panel disabled');
      },
    },
  };

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const mockFetch = async (url, init) => {
    fetchCalls.push({ url, credentials: init.credentials, dnrAtFetch: Array.from(dnrRules.values()) });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png', 'content-length': String(pngBytes.length) }),
      arrayBuffer: async () => pngBytes.buffer,
    };
  };

  const coord = createImageDownloaderCoordinator(mockChrome, mockFetch);
  const panelSender = { id: 'ext-test-id', url: 'chrome-extension://ext-test-id/ui/images/images.html?mode=sidePanel' };

  const dispatchMsg = (msg, sender = panelSender) =>
    new Promise((resolve) => {
      coord.handleMessage(msg, sender, resolve);
    });

  // 1. Panel/Popup DNR rule MUST be strictly resourceTypes: ['image'] (never xmlhttprequest/other!)
  const dnrRes = await dispatchMsg({
    type: 'VSC_IMAGE_SET_REFERER_RULE',
    tabId: 10,
    origin: 'https://normal.example.com',
    preferNonWebp: true,
  });
  assert.equal(dnrRes.ok, true);
  const panelRule = dnrRules.get(coord.PANEL_POPUP_DNR_RULE_ID);
  assert.ok(panelRule, 'Expected PANEL_POPUP_DNR_RULE_ID installed');
  assert.deepEqual(panelRule.condition.resourceTypes, ['image']);
  assert.deepEqual(panelRule.condition.tabIds, [-1]);

  // 2. Switching Side Panel to non-public origin removes PANEL_POPUP_DNR_RULE_ID
  const localDnr = await dispatchMsg({
    type: 'VSC_IMAGE_SET_REFERER_RULE',
    tabId: 10,
    origin: 'http://127.0.0.1:3000',
  });
  assert.equal(localDnr.ok, false);
  assert.equal(dnrRules.has(coord.PANEL_POPUP_DNR_RULE_ID), false);

  // Re-install normal panel DNR rule, then verify port ref-counting across two active panel ports
  await dispatchMsg({ type: 'VSC_IMAGE_SET_REFERER_RULE', tabId: 10, origin: 'https://normal.example.com' });
  const makePort = (name) => {
    const disconnectCbs = [];
    return {
      name,
      sender: panelSender,
      onDisconnect: { addListener: (fn) => disconnectCbs.push(fn) },
      triggerDisconnect: () => disconnectCbs.forEach((fn) => fn()),
      disconnect: () => {},
    };
  };
  const portA = makePort('vsc_images/10');
  const portB = makePort('vsc_images/10');
  coord.handleConnect(portA);
  coord.handleConnect(portB);
  portA.triggerDisconnect();
  assert.equal(dnrRules.has(coord.PANEL_POPUP_DNR_RULE_ID), true, 'Active Port B must retain PANEL_POPUP_DNR_RULE_ID');
  portB.triggerDisconnect();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(dnrRules.has(coord.PANEL_POPUP_DNR_RULE_ID), false, 'Disconnecting last panel port removes PANEL_POPUP_DNR_RULE_ID');

  // 3. Incognito target tab via panel (sender.tab === undefined): scrape marks Incognito, fetch uses credentials: 'omit' even after tab closes!
  const scrapeIncog = await dispatchMsg({ type: 'VSC_IMAGE_SCRAPE_TAB', tabId: 20, options: {} });
  assert.equal(scrapeIncog.ok, true);
  assert.equal(scrapeIncog.incognito, true);

  mockTabs.delete(20);
  const incogFetch = await dispatchMsg({
    type: 'VSC_IMAGE_FETCH_BYTES',
    tabId: 20,
    url: 'https://cdn.example.com/photo.png',
  });
  assert.equal(incogFetch.ok, true);
  assert.equal(fetchCalls[0].credentials, 'omit');

  // Unseen closed tab ID 777 MUST fail closed as Incognito (true)
  assert.equal(await coord.resolveGalleryIncognito(-1, 777), true);

  // 4. VSC_IMAGE_OPEN_CHROME_URL strict allowlist
  const badUrl = await dispatchMsg({ type: 'VSC_IMAGE_OPEN_CHROME_URL', url: 'chrome://flags' });
  assert.equal(badUrl.ok, false);
  const okUrl = await dispatchMsg({ type: 'VSC_IMAGE_OPEN_CHROME_URL', url: 'chrome://extensions/shortcuts' });
  assert.equal(okUrl.ok, true);
  assert.equal(openedUrls.at(-1)?.url, 'chrome://extensions/shortcuts');

  // 5. Window-scoped VSC_IMAGE_PANEL_ACTION + PENDING_ACTION_KEY cleanup on sidePanel.open() fallback
  coord.registerListeners();
  assert.equal(contextClickListeners.length, 1);
  contextClickListeners[0](
    { menuItemId: 'vsc_save_image_as_png', srcUrl: 'https://normal.example.com/a.png' },
    mockTabs.get(10)
  );
  assert.equal(runtimeBroadcasts.at(-1)?.type, 'VSC_IMAGE_PANEL_ACTION');
  assert.equal(runtimeBroadcasts.at(-1)?.windowId, 1);
  assert.equal(sessionStore.vscImagePendingActionV1?.windowId, 1);

  rejectSidePanelOpen = true;
  contextClickListeners[0](
    { menuItemId: 'vsc_save_image_as_png', srcUrl: 'https://normal.example.com/b.png' },
    mockTabs.get(10)
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(sessionStore.vscImagePendingActionV1, undefined, 'Fallback to detached window must clear stale pending action');
  assert.ok(createdWindows.at(-1)?.url?.includes('mode=window'), 'Detached fallback must open in mode=window');

  // 6. First-click action behavior switches cleanly & serializes concurrent toggles without interleaving
  await coord.syncGlobalSidePanelEnabled(true);
  assert.equal(actionPopupPath, '');
  assert.deepEqual(lastPanelBehavior, { openPanelOnActionClick: true });
  assert.deepEqual(lastPanelOptions, { path: 'ui/images/images.html?mode=sidePanel', enabled: true });

  // Fire rapid overlapping toggles (true -> false) and confirm coalesced final state is strictly false!
  const p1 = coord.syncGlobalSidePanelEnabled(true);
  const p2 = coord.syncGlobalSidePanelEnabled(false);
  await Promise.all([p1, p2]);
  assert.equal(actionPopupPath, 'ui/images/images.html?mode=popup');
  assert.deepEqual(lastPanelBehavior, { openPanelOnActionClick: false });
  assert.deepEqual(lastPanelOptions, { enabled: false });
});

test('vsc-controls helpers enforce strict numeric validation and WCAG Tab-safe shortcut recording', () => {
  // Strict non-negative number parsing (fail closed on empty, negative, trailing garbage, or comma decimals)
  assert.equal(parseStrictNonNegativeNumber('0.65'), 0.65);
  assert.equal(parseStrictNonNegativeNumber('0'), 0);
  assert.equal(parseStrictNonNegativeNumber('16'), 16);
  assert.equal(parseStrictNonNegativeNumber(''), null);
  assert.equal(parseStrictNonNegativeNumber('   '), null);
  assert.equal(parseStrictNonNegativeNumber('-0.5'), null);
  assert.equal(parseStrictNonNegativeNumber('2abc'), null);
  assert.equal(parseStrictNonNegativeNumber('2,5'), null);

  // Full F-key / Numpad legacy alias formatting
  assert.equal(resolveBindingLabel({ keyCode: 130 }), 'F19');
  assert.equal(resolveBindingLabel({ keyCode: 96 }), 'Num 0');
  assert.equal(formatShortcutLabel('k', { ctrl: true, shift: true }), 'Ctrl + Shift + K');

  // recordShortcutKey MUST NOT trap Tab (WCAG 2.1.2)
  let prevented = false;
  let stopped = false;
  let dirty = 0;
  const inputTarget = { value: 'C', title: 'C', _code: 'KeyC', _keyCode: 67, _displayKey: 'c' };
  recordShortcutKey(
    {
      code: 'Tab',
      key: 'Tab',
      target: inputTarget,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
    },
    () => { dirty++; }
  );
  assert.equal(prevented, false, 'Tab key must NOT be prevented inside shortcut input');
  assert.equal(stopped, false, 'Tab key must NOT stop propagation');
  assert.equal(dirty, 0);
  assert.equal(inputTarget.value, 'C');

  // Escape clears shortcut to "null" and stops propagation so parent modal stays open
  recordShortcutKey(
    {
      code: 'Escape',
      key: 'Escape',
      target: inputTarget,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
    },
    () => { dirty++; }
  );
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(dirty, 1);
  assert.equal(inputTarget.value, 'null');
  assert.equal(inputTarget._code, null);
});

test('parseImageHeaderDimensions parses exact PNG/GIF/WebP/BMP/ICO/JPEG+EXIF/SVG dimensions & byte sizes', () => {
  // 1. PNG IHDR (1920x1080)
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0);
  const pngDv = new DataView(png.buffer);
  pngDv.setUint32(16, 1920, false);
  pngDv.setUint32(20, 1080, false);
  assert.deepEqual(parseImageHeaderDimensions(png), { width: 1920, height: 1080 });

  // 2. GIF89a (800x600)
  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x03, 0x58, 0x02]);
  assert.deepEqual(parseImageHeaderDimensions(gif), { width: 800, height: 600 });

  // 3. WebP VP8X (3840x2160 stored as width-1 and height-1 in 24-bit LE)
  const webp = new Uint8Array(30);
  webp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 0);
  const wMinus1 = 3839;
  const hMinus1 = 2159;
  webp[24] = wMinus1 & 0xff; webp[25] = (wMinus1 >> 8) & 0xff; webp[26] = (wMinus1 >> 16) & 0xff;
  webp[27] = hMinus1 & 0xff; webp[28] = (hMinus1 >> 8) & 0xff; webp[29] = (hMinus1 >> 16) & 0xff;
  assert.deepEqual(parseImageHeaderDimensions(webp), { width: 3840, height: 2160 });

  // 4. BMP with BITMAPINFOHEADER (dibSize=40) and negative top-down height (640x480)
  const bmp = new Uint8Array(26);
  bmp[0] = 0x42; bmp[1] = 0x4d;
  const bmpDv = new DataView(bmp.buffer);
  bmpDv.setUint32(14, 40, true);
  bmpDv.setInt32(18, 640, true);
  bmpDv.setInt32(22, -480, true);
  assert.deepEqual(parseImageHeaderDimensions(bmp), { width: 640, height: 480 });

  // 5. ICO with 2 entries: 32x32 and 256x256 (0 means 256)
  const ico = new Uint8Array(6 + 32);
  ico[2] = 1; ico[4] = 2; // type=1, count=2
  ico[6] = 32; ico[7] = 32;
  ico[22] = 0; ico[23] = 0; // 256x256
  assert.deepEqual(parseImageHeaderDimensions(ico), { width: 256, height: 256 });

  // 6. JPEG SOF0 (4000x3000) WITH EXIF Orientation=6 (90° CW -> swaps to 3000x4000!)
  const exifPayload = new Uint8Array([
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
    0x49, 0x49, 0x2a, 0x00, // Little-endian TIFF
    0x08, 0x00, 0x00, 0x00, // IFD0 offset = 8
    0x01, 0x00,             // 1 IFD entry
    0x12, 0x01,             // Tag 0x0112 (Orientation)
    0x03, 0x00,             // Type SHORT
    0x01, 0x00, 0x00, 0x00, // Count 1
    0x06, 0x00, 0x00, 0x00, // Value = 6 (Rotate 90 CW)
  ]);
  const app1Len = exifPayload.length + 2;
  const sof0 = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (3000 >> 8) & 0xff, 3000 & 0xff, // height = 3000
    (4000 >> 8) & 0xff, 4000 & 0xff, // width = 4000
    0x03, 0x01, 0x11, 0x00,
  ]);
  const jpg = new Uint8Array(2 + 4 + exifPayload.length + sof0.length);
  jpg[0] = 0xff; jpg[1] = 0xd8;
  jpg[2] = 0xff; jpg[3] = 0xe1; jpg[4] = (app1Len >> 8) & 0xff; jpg[5] = app1Len & 0xff;
  jpg.set(exifPayload, 6);
  jpg.set(sof0, 6 + exifPayload.length);
  assert.deepEqual(parseImageHeaderDimensions(jpg), { width: 3000, height: 4000 });

  // 7. SVG physical units (10in x 5in -> 960x480)
  const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10in" height="5in"></svg>');
  assert.deepEqual(parseImageHeaderDimensions(svgBytes), { width: 960, height: 480 });

  // 8. AVIF miaf major brand + avif compatible brand
  const avif = new Uint8Array([
    0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, // size=24, "ftyp"
    0x6d, 0x69, 0x61, 0x66,              // major="miaf"
    0, 0, 0, 0,                          // minor
    0x6d, 0x69, 0x66, 0x31,              // compat="mif1"
    0x61, 0x76, 0x69, 0x66,              // compat="avif"
  ]);
  assert.equal(detectFormatFromBytes(avif), 'AVIF');
  assert.equal(hasValidImageMagicBytes(avif), true);

  // 9. Exact data: URL byte size computation
  assert.equal(computeDataUrlByteSize('data:image/png;base64,iVBORw0KGgo='), 8);
  assert.equal(computeDataUrlByteSize('data:image/svg+xml,%3Csvg%3E%3C/svg%3E'), 11);
});

test('Hardened SSRF, credentials, NTFS superscripts, SVG namespace/CSS escapes, and ReDoS guards', () => {
  // Credentials, single-label intranet hostnames, private TLDs blocked
  assert.equal(isSafeHttpUrl('https://user:pass@example.com/a.png'), false);
  assert.equal(isDisallowedPrivateOrLocalUrl('http://intranet/logo.png'), true);
  assert.equal(isDisallowedPrivateOrLocalUrl('https://nas.home.arpa/a.jpg'), true);
  assert.equal(isDisallowedPrivateOrLocalUrl('https://printer.lan/a.jpg'), true);
  assert.equal(isDisallowedPrivateOrLocalUrl('https://db.corp/a.jpg'), true);
  assert.equal(isDisallowedPrivateOrLocalUrl('https://host.localdomain/a.jpg'), true);
  assert.equal(isDisallowedPrivateOrLocalUrl('http://ip6-localhost/a.jpg'), true);

  // Same-site credential helper
  assert.equal(isSameOriginOrSite('https://cdn.example.com/img.png', 'https://www.example.com'), true);
  assert.equal(isSameOriginOrSite('https://evil.org/img.png', 'https://www.example.com'), false);

  // NTFS superscript reserved device name neutralized to fallback
  assert.equal(sanitizeFileName('com\u00b9.png'), 'image');

  // SVG namespace & CSS escape sanitization
  assert.equal(isBannedSvgNode({ nodeType: 1, localName: 'template', namespaceURI: 'http://www.w3.org/2000/svg' }), true);
  assert.equal(isBannedSvgNode({ nodeType: 1, localName: 'feImage', namespaceURI: 'http://www.w3.org/2000/svg' }), true);
  assert.equal(isBannedSvgNode({ nodeType: 1, localName: 'base', namespaceURI: 'http://www.w3.org/2000/svg' }), true);
  assert.equal(isBannedSvgNode({ nodeType: 1, localName: 'div', namespaceURI: 'http://www.w3.org/1999/xhtml' }), true);
  assert.equal(isBannedSvgNode({ nodeType: 1, localName: 'rect', namespaceURI: 'http://www.w3.org/2000/svg' }), false);
  const badCss = sanitizeSvgStyleText('/*x*/ @import url(https://evil.com); .a { background: url(\\68 ttp://evil.com/x); fill: url(#grad-1); }');
  assert.doesNotMatch(badCss, /evil\.com|@import/i);
  assert.match(badCss, /url\(#grad-1\)/);

  // ReDoS safety: adversarial inputs complete in milliseconds
  const t0 = performance.now();
  assert.deepEqual(extractCssUrls(`url("${'a'.repeat(50000)}`), []);
  const key = canonicalImageKey(`https://lh3.googleusercontent.com/abc=${'s'.repeat(4000)}!`);
  assert.ok(typeof key === 'string' && key.length > 0);
  const matcher = buildSearchMatcher('/(a+)+$/');
  const evilHay = 'a'.repeat(40) + '!';
  assert.equal(matcher({ searchHaystack: evilHay, searchHaystackLower: evilHay }), false);
  assert.ok(performance.now() - t0 < 200, 'Adversarial inputs must not trigger catastrophic backtracking');

  // Offline HTML board omits pageUrl/pageDomain in Incognito
  const incogBoard = buildOfflineHtmlBoard(
    [{ src: 'https://cdn.example.com/p.jpg', width: 1200, height: 800, format: 'JPG', fileNameStem: 'p' }],
    { pageDomain: 'secret.example.com', pageUrl: 'https://secret.example.com/private', incognito: true }
  );
  assert.doesNotMatch(incogBoard.html, /secret\.example\.com/);
  assert.match(incogBoard.html, /referrerpolicy="no-referrer"/);

  // Blob-backed ZIP builder tracks total bytes and emits valid PKZIP
  const zip = createZipBuilder({ blobBacked: true });
  zip.addFile('hero.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  assert.equal(zip.getTotalBytes(), 8);
  const blob = zip.buildBlob();
  assert.ok(blob.size > 30);
});

test('21 CDN high-res upgraders & srcset descriptors recover max originals without breaking signed URLs', () => {
  // Next.js /_next/image
  assert.ok(
    buildHighResUpgrades('https://site.com/_next/image?url=%2Fhero.png&w=640&q=75').includes('https://site.com/hero.png')
  );
  // Cloudflare /cdn-cgi/image
  assert.ok(
    buildHighResUpgrades('https://site.com/cdn-cgi/image/width=400,quality=70/media/pic.jpg').includes('https://site.com/media/pic.jpg')
  );
  // YouTube maxresdefault + sddefault
  const yt = buildHighResUpgrades('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  assert.ok(yt.includes('https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg'));
  assert.ok(yt.includes('https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg'));
  // Twitter/X :large + webp->jpg
  const tw = buildHighResUpgrades('https://pbs.twimg.com/media/AbCdEf.jpg:small');
  assert.ok(tw.some((u) => u.includes('name=orig')));
  // Reddit preview -> i.redd.it
  assert.ok(
    buildHighResUpgrades('https://preview.redd.it/photo123.jpg?width=640&auto=webp&s=abc').includes('https://i.redd.it/photo123.jpg')
  );
  // Google =s0
  assert.ok(
    buildHighResUpgrades('https://lh3.googleusercontent.com/abc123=w300-h200-c').includes('https://lh3.googleusercontent.com/abc123=s0')
  );
  // Discord preserves signed tokens while stripping width/height/format
  const dc = buildHighResUpgrades('https://media.discordapp.net/attachments/1/2/pic.png?ex=66a&is=669&hm=deadbeef&format=webp&width=400&height=300');
  assert.ok(dc.some((u) => u.includes('cdn.discordapp.com') && u.includes('hm=deadbeef') && !u.includes('width=400')));
  // Signed FB/IG/S3 URLs MUST NOT be mutated
  assert.deepEqual(
    buildHighResUpgrades('https://scontent.xx.fbcdn.net/v/t39/p.jpg?oh=abc&oe=def'),
    []
  );
  assert.deepEqual(
    buildHighResUpgrades('https://bucket.s3.amazonaws.com/img.png?X-Amz-Signature=1234&w=400'),
    []
  );
  // Format detection prioritizes explicit ?format= over path extension
  assert.equal(detectImageFormat('https://pbs.twimg.com/media/X.jpg?format=webp&name=large'), 'WEBP');
  // Srcset descriptor parsing preserves URLs & extracts width descriptors accurately
  const entries = parseSrcsetEntries('a.jpg 320w, b.jpg 1920w, c.jpg 800w', 'https://ex.com/');
  const best = [...entries].sort((a, b) => b.descriptorWidth - a.descriptorWidth)[0];
  assert.equal(best.url, 'https://ex.com/b.jpg');
  assert.equal(best.descriptorWidth, 1920);
});

test('background-images enforces exact Range header probing, presigned 403 fallback, strict blob-only downloads, and Incognito isolation', async () => {
  const png24 = new Uint8Array(24);
  png24.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0);
  const dv = new DataView(png24.buffer);
  dv.setUint32(16, 1920, false);
  dv.setUint32(20, 1080, false);

  const sessionStore = {};
  const createdTabs = [];
  const downloads = [];
  const determiningListeners = [];
  const mockTabs = new Map([
    [10, { id: 10, windowId: 1, url: 'https://www.example.com/gallery', incognito: false }],
    [20, { id: 20, windowId: 2, url: 'https://secret.example.com/page', incognito: true }],
  ]);

  const mockChrome = {
    runtime: {
      id: 'ext-probe-id',
      getURL: (p = '') => `chrome-extension://ext-probe-id/${p}`,
      sendMessage: async () => ({}),
      onConnect: { addListener: () => {} },
      onMessage: { addListener: () => {} },
    },
    storage: {
      local: { get: async () => ({}) },
      session: {
        get: async () => ({ ...sessionStore }),
        set: async (obj) => Object.assign(sessionStore, obj),
        remove: async (k) => { delete sessionStore[k]; },
      },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      get: async (id) => {
        if (!mockTabs.has(id)) throw new Error('No tab');
        return mockTabs.get(id);
      },
      query: async () => Array.from(mockTabs.values()),
      create: async (props) => { createdTabs.push(props); return { id: 88 }; },
      sendMessage: async () => ({}),
      onRemoved: { addListener: () => {} },
    },
    windows: {
      create: async (props) => { createdTabs.push(props); return { id: 55, tabs: [{ id: 550 }] }; },
    },
    declarativeNetRequest: {
      getSessionRules: async () => [],
      updateSessionRules: async () => {},
    },
    downloads: {
      download: async (opts) => { downloads.push(opts); return 42; },
      onDeterminingFilename: {
        addListener: (fn) => { if (!determiningListeners.includes(fn)) determiningListeners.push(fn); },
        removeListener: (fn) => {
          const idx = determiningListeners.indexOf(fn);
          if (idx >= 0) determiningListeners.splice(idx, 1);
        },
      },
    },
  };

  const fetchLog = [];
  const mockFetch = async (url, init) => {
    fetchLog.push({ url, method: init.method, credentials: init.credentials, range: init.headers?.Range || '' });
    if (url.includes('range-206.png')) {
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          'content-type': 'image/png',
          'content-length': String(png24.length),
          'content-range': 'bytes 0-23/2457600',
        }),
        arrayBuffer: async () => png24.buffer,
      };
    }
    if (url.includes('range-no-cr.png')) {
      if (init.method === 'HEAD') {
        return { ok: false, status: 405, headers: new Headers() };
      }
      return {
        ok: true,
        status: 206,
        headers: new Headers({ 'content-type': 'image/png', 'content-length': '1' }),
        arrayBuffer: async () => png24.buffer,
      };
    }
    if (url.includes('presigned-s3.png')) {
      if (init.method === 'HEAD') {
        return { ok: false, status: 403, headers: new Headers() };
      }
      return {
        ok: true,
        status: 206,
        headers: new Headers({
          'content-type': 'image/png',
          'content-range': 'bytes 0-23/512000',
        }),
        arrayBuffer: async () => png24.buffer,
      };
    }
    if (url.includes('soft-404.png')) {
      const htmlBytes = new TextEncoder().encode('<!doctype html><html>Not Found</html>');
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/html' }),
        arrayBuffer: async () => htmlBytes.buffer,
      };
    }
    if (url.includes('octet-stream.png')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/octet-stream', 'content-length': String(png24.length) }),
        arrayBuffer: async () => png24.buffer,
      };
    }
    if (url.includes('mismatched-svg.png')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/svg+xml', 'content-length': String(png24.length) }),
        arrayBuffer: async () => png24.buffer,
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png', 'content-length': String(png24.length) }),
      arrayBuffer: async () => png24.buffer,
    };
  };

  const coord = createImageDownloaderCoordinator(mockChrome, mockFetch);
  const sender = { id: 'ext-probe-id', url: 'chrome-extension://ext-probe-id/ui/images/images.html?mode=sidePanel' };
  const dispatch = (msg) => new Promise((resolve) => coord.handleMessage(msg, sender, resolve));

  // 1. Single-request Range probe extracts exact dims (1920x1080) & exact Content-Range total (2457600)
  const p1 = await dispatch({ type: 'VSC_IMAGE_PROBE_HEAD', url: 'https://cdn.example.com/range-206.png', tabId: 10, needDims: true });
  assert.equal(p1.ok, true);
  assert.equal(p1.width, 1920);
  assert.equal(p1.height, 1080);
  assert.equal(p1.dimsExact, true);
  assert.equal(p1.contentLength, 2457600);
  assert.equal(p1.sizeExact, true);
  assert.equal(p1.detectedFormat, 'PNG');
  assert.equal(fetchLog.at(-1).credentials, 'include', 'Same-site probe retains credentials');

  // 2. Cross-site probe MUST omit ambient cookies
  await dispatch({ type: 'VSC_IMAGE_PROBE_HEAD', url: 'https://thirdparty.net/range-206.png', tabId: 10, needDims: true });
  assert.equal(fetchLog.at(-1).credentials, 'omit', 'Cross-site probe must omit credentials');

  // 3. 206 Partial Content without Content-Range MUST NOT report 1 B!
  const pNoCr = await dispatch({ type: 'VSC_IMAGE_PROBE_HEAD', url: 'https://cdn.example.com/range-no-cr.png', tabId: 10, needDims: true });
  assert.equal(pNoCr.ok, true);
  assert.equal(pNoCr.contentLength, 0, 'Must never report Content-Length slice size on 206 without Content-Range');

  // 4. Presigned S3 403 on HEAD automatically falls back to Range GET
  const pS3 = await dispatch({ type: 'VSC_IMAGE_PROBE_HEAD', url: 'https://s3.amazonaws.com/presigned-s3.png', tabId: 10, needDims: false });
  assert.equal(pS3.ok, true);
  assert.equal(pS3.contentLength, 512000);
  assert.equal(pS3.width, 1920);

  // 5. Soft-404 HTML page on 200 OK rejected via magic bytes
  const pHtml = await dispatch({ type: 'VSC_IMAGE_PROBE_HEAD', url: 'https://cdn.example.com/soft-404.png', tabId: 10, needDims: true });
  assert.equal(pHtml.ok, false);
  assert.equal(pHtml.invalidImage, true);

  // 6. VSC_IMAGE_DOWNLOAD rejects raw http(s) and raw data: URLs, allows ONLY extension blob:
  const dlHttp = await dispatch({ type: 'VSC_IMAGE_DOWNLOAD', url: 'https://cdn.example.com/a.png', filename: 'a.png', tabId: 10 });
  assert.equal(dlHttp.ok, false);
  assert.equal(dlHttp.requireBlobFetch, true);
  const dlData = await dispatch({ type: 'VSC_IMAGE_DOWNLOAD', url: 'data:image/svg+xml,<svg/>', filename: 'a.svg', tabId: 10 });
  assert.equal(dlData.ok, false);
  const dlBlob = await dispatch({ type: 'VSC_IMAGE_DOWNLOAD', url: 'blob:chrome-extension://ext-probe-id/uuid-1', filename: 'a.png', tabId: 10 });
  assert.equal(dlBlob.ok, true);
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].filename, 'a.png');
  assert.equal(downloads[0].conflictAction, 'uniquify');
  assert.equal(downloads[0].saveAs, false);

  // 6b. VSC_IMAGE_FETCH_BYTES normalizes generic application/octet-stream & mismatched image/* headers to magic-byte MIME
  const octetFetch = await dispatch({ type: 'VSC_IMAGE_FETCH_BYTES', url: 'https://cdn.example.com/octet-stream.png', tabId: 10 });
  assert.equal(octetFetch.ok, true);
  assert.equal(octetFetch.detectedFormat, 'PNG');
  assert.equal(octetFetch.contentType, 'image/png', 'Verified PNG bytes served as octet-stream must normalize to image/png');
  const mismatchedFetch = await dispatch({ type: 'VSC_IMAGE_FETCH_BYTES', url: 'https://cdn.example.com/mismatched-svg.png', tabId: 10 });
  assert.equal(mismatchedFetch.ok, true);
  assert.equal(mismatchedFetch.detectedFormat, 'PNG');
  assert.equal(mismatchedFetch.contentType, 'image/png', 'Verified PNG magic bytes must override mismatched image/svg+xml header');

  // Consume uuid-1 registered by VSC_IMAGE_DOWNLOAD above so state is verified cleanly
  let dlBlobSuggestion = null;
  determiningListeners[0]({ url: 'blob:chrome-extension://ext-probe-id/uuid-1' }, (s) => { dlBlobSuggestion = s; });
  assert.deepEqual(dlBlobSuggestion, { filename: 'a.png', conflictAction: 'uniquify' });

  // 7. Fail-closed resolveGalleryIncognito(-1, -1) === true & Incognito URL omitted from query string
  assert.equal(await coord.resolveGalleryIncognito(-1, -1), true);
  await coord.openImageGalleryTab(20, { mode: 'window', quickPng: 'https://secret.example.com/private.png' });
  assert.equal(createdTabs.at(-1).url.includes('private.png'), false, 'Incognito URL must never appear in gallery URL query');
  assert.equal(sessionStore.vscImagePendingActionV1?.quickPng, 'https://secret.example.com/private.png');
});

test('dynamic onDeterminingFilename lifecycle attaches, consumes, detaches on idle/TTL/error, and enforces origin & capacity bounds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const determiningListeners = [];
  let failAddListener = false;
  let nextDownloadResult = 101;
  let throwOnDownload = false;
  let mockInIncognito = false;

  const mockChrome = {
    runtime: {
      id: 'ext-dyn-id',
      getURL: (p = '') => `chrome-extension://ext-dyn-id/${p}`,
      lastError: null,
      sendMessage: async () => ({}),
      onConnect: { addListener: () => {} },
      onMessage: { addListener: () => {} },
    },
    extension: {
      get inIncognitoContext() { return mockInIncognito; },
    },
    storage: {
      local: { get: async () => ({}) },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      get: async () => ({ id: 1, windowId: 1, url: 'https://example.com', incognito: false }),
      query: async () => [],
      onRemoved: { addListener: () => {} },
    },
    declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async () => {} },
    downloads: {
      download: async () => {
        if (throwOnDownload) throw new Error('disk full');
        return nextDownloadResult;
      },
      onDeterminingFilename: {
        addListener: (fn) => {
          if (failAddListener) throw new Error('listener error');
          if (!determiningListeners.includes(fn)) determiningListeners.push(fn);
        },
        removeListener: (fn) => {
          const idx = determiningListeners.indexOf(fn);
          if (idx >= 0) determiningListeners.splice(idx, 1);
        },
        hasListener: (fn) => determiningListeners.includes(fn),
      },
    },
  };

  const coord = createImageDownloaderCoordinator(mockChrome);
  const sender = { id: 'ext-dyn-id', url: 'chrome-extension://ext-dyn-id/ui/images/images.html?mode=sidePanel' };
  const dispatch = (msg) => new Promise((resolve) => coord.handleMessage(msg, sender, resolve));

  // 1. Starts detached (0 listeners) and stays detached on rejected/malformed URLs
  assert.equal(determiningListeners.length, 0);
  for (const badUrl of [
    'https://cdn.example.com/a.png',
    'data:image/png;base64,AA==',
    'blob:chrome-extension://other-ext/uuid-1',
    'blob:chrome-extension://ext-dyn-id/',
    'blob:chrome-extension://ext-dyn-id/uuid/extra',
    'blob:chrome-extension://ext-dyn-id/uuid?x=1',
  ]) {
    const r = await dispatch({ type: 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME', url: badUrl, filename: 'MHS_001.png' });
    assert.equal(r.ok, false, `Must reject invalid blob URL: ${badUrl}`);
    assert.equal(r.requireBlobFetch, true);
  }
  assert.equal(determiningListeners.length, 0, 'Rejected registrations must NOT attach onDeterminingFilename');

  // 2. Listener attachment failure returns { ok: false } without mutating listener state
  failAddListener = true;
  const failAttach = await dispatch({
    type: 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME',
    url: 'blob:chrome-extension://ext-dyn-id/uuid-fail-attach',
    filename: 'Gallery/MHS_001.png',
  });
  assert.equal(failAttach.ok, false);
  assert.equal(determiningListeners.length, 0);
  failAddListener = false;

  // 3. Valid registration attaches (0 -> 1), handles unrelated pass-through, finalUrl match, incognito guard, & suggest() throw fallback
  const url1 = 'blob:chrome-extension://ext-dyn-id/uuid-sub-1';
  const url2 = 'blob:chrome-extension://ext-dyn-id/uuid-sub-2';
  const r1 = await dispatch({ type: 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME', url: url1, filename: '../Gallery/MHS_001.png' });
  assert.deepEqual(r1, { ok: true, filename: 'Gallery/MHS_001.png' });
  assert.equal(determiningListeners.length, 1);

  const r2 = await dispatch({ type: 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME', url: url2, filename: 'Gallery/MHS_002.png' });
  assert.deepEqual(r2, { ok: true, filename: 'Gallery/MHS_002.png' });
  assert.equal(determiningListeners.length, 1);

  // Unrelated download passes through untouched
  let unrelatedArg = 'UNSET';
  determiningListeners[0]({ url: 'https://other.example.com/report.pdf' }, (arg) => { unrelatedArg = arg; });
  assert.equal(unrelatedArg, undefined);

  // Cross-incognito mismatch does NOT override
  let incogArg = 'UNSET';
  determiningListeners[0]({ url: url1, incognito: true }, (arg) => { incogArg = arg; });
  assert.equal(incogArg, undefined, 'Cross-incognito item must not consume normal-context entry');

  // Consuming url1 via finalUrl leaves listener attached while url2 is still pending
  let sug1 = null;
  determiningListeners[0]({ url: '', finalUrl: url1, incognito: false }, (arg) => { sug1 = arg; });
  assert.deepEqual(sug1, { filename: 'Gallery/MHS_001.png', conflictAction: 'uniquify' });
  t.mock.timers.tick(2000);
  assert.equal(determiningListeners.length, 1, 'Listener must stay attached while url2 is still pending');

  // Consuming url2 with throwing suggest() falls back safely to suggest() and schedules 1500ms idle detach
  let fallbackCalled = false;
  determiningListeners[0]({ url: url2 }, (arg) => {
    if (arg) throw new Error('path rejected');
    fallbackCalled = true;
  });
  assert.equal(fallbackCalled, true, 'Throwing suggest({ filename }) must fall back to bare suggest()');

  // Re-registering before 1500ms cancels the detach timer
  t.mock.timers.tick(1000);
  assert.equal(determiningListeners.length, 1);
  const url3 = 'blob:chrome-extension://ext-dyn-id/uuid-sub-3';
  await dispatch({ type: 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME', url: url3, filename: 'Gallery/MHS_003.png' });
  t.mock.timers.tick(1000);
  assert.equal(determiningListeners.length, 1, 'Re-registration must cancel pending detach timer');

  // Unregistering cleans up immediately and detaches after 1500ms
  const unreg = await dispatch({ type: 'VSC_IMAGE_UNREGISTER_DOWNLOAD_FILENAME', url: url3 });
  assert.equal(unreg.ok, true);
  t.mock.timers.tick(1500);
  assert.equal(determiningListeners.length, 0, 'Listener must detach 1500ms after last entry is cleared');

  // 4. Unclaimed entry expires after 30000ms TTL and detaches after 1500ms
  const urlTtl = 'blob:chrome-extension://ext-dyn-id/uuid-ttl-1';
  await dispatch({ type: 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME', url: urlTtl, filename: 'Gallery/TTL.png' });
  assert.equal(determiningListeners.length, 1);
  t.mock.timers.tick(30000);
  t.mock.timers.tick(1500);
  assert.equal(determiningListeners.length, 0, 'Unclaimed entry must expire at 30s TTL and detach listener');

  // 5. VSC_IMAGE_DOWNLOAD failure / non-number ID clears pending entry, returns error, and detaches
  nextDownloadResult = undefined;
  const nonNumRes = await dispatch({ type: 'VSC_IMAGE_DOWNLOAD', url: 'blob:chrome-extension://ext-dyn-id/uuid-nonnum', filename: 'a.png' });
  assert.equal(nonNumRes.ok, false);
  assert.ok(nonNumRes.error.length > 0, 'Non-number downloadId must report an error message');
  t.mock.timers.tick(1500);
  assert.equal(determiningListeners.length, 0);

  nextDownloadResult = 101;
  throwOnDownload = true;
  const throwRes = await dispatch({ type: 'VSC_IMAGE_DOWNLOAD', url: 'blob:chrome-extension://ext-dyn-id/uuid-throw', filename: 'a.png' });
  assert.equal(throwRes.ok, false);
  assert.match(throwRes.error, /disk full/);
  t.mock.timers.tick(1500);
  assert.equal(determiningListeners.length, 0);
  throwOnDownload = false;

  // 6. Capacity bound (256): re-registering existing key at capacity does NOT evict unrelated entries, 257th evicts oldest
  for (let i = 0; i < 256; i++) {
    await dispatch({
      type: 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME',
      url: `blob:chrome-extension://ext-dyn-id/cap-${i}`,
      filename: `Gallery/img_${i}.png`,
    });
  }
  // Re-register cap-255 at capacity 256 -> cap-0 must still survive!
  await dispatch({
    type: 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME',
    url: 'blob:chrome-extension://ext-dyn-id/cap-255',
    filename: 'Gallery/img_255_updated.png',
  });
  let cap0Before = null;
  // Adding 257th new key evicts oldest (cap-0), while cap-1 remains
  await dispatch({
    type: 'VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME',
    url: 'blob:chrome-extension://ext-dyn-id/cap-256',
    filename: 'Gallery/img_256.png',
  });
  determiningListeners[0]({ url: 'blob:chrome-extension://ext-dyn-id/cap-0' }, (arg) => { cap0Before = arg; });
  assert.equal(cap0Before, undefined, '257th distinct registration must evict oldest entry (cap-0)');
  let cap1Sug = null;
  determiningListeners[0]({ url: 'blob:chrome-extension://ext-dyn-id/cap-1' }, (arg) => { cap1Sug = arg; });
  assert.deepEqual(cap1Sug, { filename: 'Gallery/img_1.png', conflictAction: 'uniquify' });
  let cap255Sug = null;
  determiningListeners[0]({ url: 'blob:chrome-extension://ext-dyn-id/cap-255' }, (arg) => { cap255Sug = arg; });
  assert.deepEqual(cap255Sug, { filename: 'Gallery/img_255_updated.png', conflictAction: 'uniquify' });

  // Drain remaining entries via TTL so no timers remain
  t.mock.timers.tick(30000);
  t.mock.timers.tick(1500);
  assert.equal(determiningListeners.length, 0);
});

test('VSCStateManager tears down disconnected controllers and VideoSpeedConfig blocks prototype pollution', () => {
  stateManager.clear();
  let removed = 0;
  const fakeCtrl = {
    controllerId: 'ctrl-detached-1',
    video: { tagName: 'VIDEO', isConnected: false },
    remove() { removed++; },
  };
  stateManager.registerController(fakeCtrl);
  assert.deepEqual(stateManager.getControlledElements(), []);
  assert.equal(removed, 1, 'Disconnected video controller must invoke remove() instead of leaking observers');
  assert.equal(stateManager.hasControllers(), false);

  // Storage listener allowlist rejects prototype pollution and unknown keys
  const cfg = new VideoSpeedConfig();
  let changeListener = null;
  const origChrome = globalThis.chrome;
  globalThis.chrome = {
    storage: {
      onChanged: {
        addListener: (fn) => { changeListener = fn; },
        removeListener: () => {},
      },
    },
  };
  try {
    cfg.setupStorageListener();
    changeListener({
      __proto__: { newValue: { polluted: true } },
      evilUnknownKey: { newValue: 'pwned' },
      resolvedPosition: { newValue: { anchor: 'bottom-right', offsetX: 12, offsetY: 16 } },
      siteDefaultSpeed: { newValue: 1.75 },
    }, 'sync');
    assert.equal(({}).polluted, undefined);
    assert.equal(cfg.settings.evilUnknownKey, undefined);
    assert.equal(cfg.settings.siteDefaultSpeed, 1.75);
    cfg.settings.sitePositions = [];
    assert.deepEqual(cfg.resolvePosition('https://example.com'), { anchor: 'bottom-right', offsetX: 12, offsetY: 16 });
  } finally {
    cfg.teardownStorageListener();
    globalThis.chrome = origChrome;
  }
});

test('Adversarial security & edge-case regressions (Unicode CSS bypass, @import splice, schemeful same-site, 26B VP8L, >64KB JPEG, Cache API handoff, options import)', async () => {
  // 1. P0: sanitizeSvgStyleText blocks Unicode U+0130 index-desync & @import token splicing
  const unicodeBypass = '.' + '\u0130'.repeat(40) + ' { background: url(https://evil.com/p.png); fill: url(#safe1); }';
  const cleanedUnicode = sanitizeSvgStyleText(unicodeBypass);
  assert.doesNotMatch(cleanedUnicode, /evil\.com/i);
  assert.match(cleanedUnicode, /url\(#safe1\)/);

  const importSplice1 = sanitizeSvgStyleText('@im@import;port "https://evil.com/x.css";');
  assert.doesNotMatch(importSplice1, /@import/i);
  const importSplice2 = sanitizeSvgStyleText('@im/*comment*/port "https://evil.com/x.css";');
  assert.doesNotMatch(importSplice2, /@import/i);

  // 2. P1: sanitizeSvgText rejects mid-document Chromium <parsererror> descendant
  const origDOMParser = globalThis.DOMParser;
  const origXMLSerializer = globalThis.XMLSerializer;
  globalThis.DOMParser = class {
    parseFromString() {
      return {
        documentElement: { nodeType: 1, nodeName: 'svg', localName: 'svg', namespaceURI: 'http://www.w3.org/2000/svg' },
        getElementsByTagName: (tag) => (tag === 'parsererror' ? [{ nodeName: 'parsererror' }] : []),
      };
    }
  };
  globalThis.XMLSerializer = class { serializeToString() { return '<svg/>'; } };
  try {
    assert.equal(sanitizeSvgText('<svg><bad&entity></svg>'), null);
  } finally {
    globalThis.DOMParser = origDOMParser;
    globalThis.XMLSerializer = origXMLSerializer;
  }

  // 3. P0: Schemeful same-site + multi-tenant public suffix isolation
  assert.equal(isSameOriginOrSite('http://cdn.example.com/a.png', 'https://www.example.com'), false);
  assert.equal(isSameOriginOrSite('https://cdn.example.com/a.png', 'http://www.example.com'), false);
  assert.equal(isSameOriginOrSite('https://victim.github.io/a.png', 'https://attacker.github.io'), false);
  assert.equal(isSameOriginOrSite('https://app1.vercel.app/a.png', 'https://app2.vercel.app'), false);
  assert.equal(isSameOriginOrSite('https://same.github.io/a.png', 'https://same.github.io'), true);

  // 4. P2: 26-byte lossless WebP VP8L & HEIC mif1 non-misclassification
  const vp8l = new Uint8Array(26);
  vp8l.set([0x52, 0x49, 0x46, 0x46, 18, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c], 0);
  vp8l[20] = 0x2f; // VP8L signature
  // width=320 (w-1=319 = 0x13f), height=200 (h-1=199 = 0x0c7)
  const w1 = 319;
  const h1 = 199;
  vp8l[21] = w1 & 0xff;
  vp8l[22] = ((w1 >> 8) & 0x3f) | ((h1 & 0x03) << 6);
  vp8l[23] = (h1 >> 2) & 0xff;
  vp8l[24] = (h1 >> 10) & 0x0f;
  assert.deepEqual(parseImageHeaderDimensions(vp8l), { width: 320, height: 200 });

  const heic = new Uint8Array([
    0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, // ftyp
    0x6d, 0x69, 0x66, 0x31,              // mif1
    0, 0, 0, 0,
    0x68, 0x65, 0x69, 0x63,              // heic (NOT avif!)
  ]);
  assert.notEqual(detectFormatFromBytes(heic), 'AVIF');

  // 5. P2: data: URL followed by comma in srcset & U+0130 in extractCssUrls
  const dataSrcset = parseSrcsetEntries('data:image/png;base64,iVBORw0KGgo=, https://example.com/b.png 2x', 'https://example.com/');
  assert.equal(dataSrcset.length, 2);
  assert.equal(dataSrcset[1].url, 'https://example.com/b.png');
  assert.equal(dataSrcset[1].descriptorDensity, 2);
  assert.deepEqual(
    extractCssUrls('\u0130'.repeat(40) + ' url("https://cdn.example.com/ok.png")', 'https://example.com/'),
    ['https://cdn.example.com/ok.png']
  );

  // 6. P2: Nested-paren & alternation ReDoS guards
  assert.equal(isSafeRegexBody('((a+))+'), false);
  assert.equal(isSafeRegexBody('(a|aa)+'), false);
  assert.equal(isSafeRegexBody('\\.edu$'), true);

  // 7. P1: DSLR >64KB APP1 JPEG triggers 256KB extended probe, Cache API handoff, and SW-restart gallery DNR cleanup
  const dslrSize = 70000;
  const dslrJpg = new Uint8Array(dslrSize + 30);
  dslrJpg[0] = 0xff; dslrJpg[1] = 0xd8;
  // Two 35000-byte APP1 blocks (>65536 bytes total) before SOF0 (6000x4000)
  let off = 2;
  for (let blk = 0; blk < 2; blk++) {
    dslrJpg[off] = 0xff; dslrJpg[off + 1] = 0xe1;
    dslrJpg[off + 2] = (35000 >> 8) & 0xff; dslrJpg[off + 3] = 35000 & 0xff;
    off += 2 + 35000;
  }
  const sof = [0xff, 0xc0, 0x00, 0x0b, 0x08, (4000 >> 8) & 0xff, 4000 & 0xff, (6000 >> 8) & 0xff, 6000 & 0xff, 0x03, 0x01, 0x11, 0x00];
  dslrJpg.set(sof, off);

  const removedRuleIds = [];
  const dnrRules = new Map([[2410099, { id: 2410099, condition: { tabIds: [99] } }]]);
  const sessionStore = { vscImageGalleryReferersV1: [[99, 'https://www.example.com/']] };
  const removedTabListeners = [];
  const mockCacheEntries = new Map();
  const origCaches = globalThis.caches;
  globalThis.caches = {
    open: async () => ({
      put: async (k, resp) => mockCacheEntries.set(k, resp),
      match: async (k) => mockCacheEntries.get(typeof k === 'string' ? k : k?.url) || null,
      keys: async () => Array.from(mockCacheEntries.keys()),
      delete: async (k) => mockCacheEntries.delete(typeof k === 'string' ? k : k?.url),
    }),
    delete: async () => { mockCacheEntries.clear(); },
  };

  try {
    const mockChrome2 = {
      runtime: {
        id: 'ext-adv-id',
        getURL: (p = '') => `chrome-extension://ext-adv-id/${p}`,
        sendMessage: async () => ({}),
        onConnect: { addListener: () => {} },
        onMessage: { addListener: () => {} },
      },
      storage: {
        local: { get: async () => ({}) },
        session: {
          get: async () => ({ ...sessionStore }),
          set: async (obj) => Object.assign(sessionStore, obj),
          remove: async () => {},
        },
        onChanged: { addListener: () => {} },
      },
      tabs: {
        get: async (id) => ({ id, windowId: 1, url: 'https://www.example.com/photo', incognito: false }),
        query: async () => [{ id: 99 }],
        onRemoved: { addListener: (fn) => removedTabListeners.push(fn) },
      },
      declarativeNetRequest: {
        getSessionRules: async () => Array.from(dnrRules.values()),
        updateSessionRules: async ({ removeRuleIds: rem = [], addRules = [] }) => {
          for (const id of rem) { dnrRules.delete(id); removedRuleIds.push(id); }
          for (const r of addRules) dnrRules.set(r.id, r);
        },
      },
    };
    const rangeSeen = [];
    const mockFetch2 = async (_url, init) => {
      const range = init.headers?.Range || '';
      rangeSeen.push(range);
      if (range === 'bytes=0-65535') {
        const slice = dslrJpg.slice(0, 65536);
        return {
          ok: true,
          status: 206,
          headers: new Headers({ 'content-type': 'image/jpeg', 'content-range': `bytes 0-65535/${dslrJpg.length}` }),
          body: new ReadableStream({
            start(controller) { controller.enqueue(slice); controller.close(); },
          }),
        };
      }
      return {
        ok: true,
        status: range ? 206 : 200,
        headers: new Headers({
          'content-type': 'image/jpeg',
          'content-length': String(dslrJpg.length),
          ...(range ? { 'content-range': `bytes 0-${dslrJpg.length - 1}/${dslrJpg.length}` } : {}),
        }),
        arrayBuffer: async () => dslrJpg.buffer,
      };
    };

    const coord2 = createImageDownloaderCoordinator(mockChrome2, mockFetch2);
    coord2.registerListeners();
    const sender2 = { id: 'ext-adv-id', url: 'chrome-extension://ext-adv-id/ui/images/images.html?mode=sidePanel' };
    const dispatch2 = (msg) => new Promise((resolve) => coord2.handleMessage(msg, sender2, resolve));

    const dslrRes = await dispatch2({ type: 'VSC_IMAGE_PROBE_HEAD', url: 'https://www.example.com/dslr.jpg', tabId: 10, needDims: true });
    assert.equal(dslrRes.ok, true);
    assert.equal(dslrRes.width, 6000, 'DSLR >64KB ICC/EXIF JPEG must trigger 256KB extended header probe');
    assert.equal(dslrRes.height, 4000);
    assert.ok(rangeSeen.includes('bytes=0-262143'), 'Expected extended Range: bytes=0-262143 request');

    // Cache API transfer handoff with X-MM-Created timestamp
    const xfer = await dispatch2({ type: 'VSC_IMAGE_FETCH_BYTES', url: 'https://www.example.com/dslr.jpg', tabId: 10, preferCache: true });
    assert.equal(xfer.ok, true);
    assert.ok(xfer.cacheKey?.startsWith('https://mediaman.invalid/__mm_xfer/'));
    assert.equal(xfer.base64, undefined, 'preferCache: true must skip base64 IPC expansion');
    assert.ok(mockCacheEntries.get(xfer.cacheKey)?.headers?.get('X-MM-Created'));

    // Gallery tab closed after SW restart STILL removes hydrated DNR rule 2410099!
    assert.equal(removedTabListeners.length, 1);
    removedTabListeners[0](99);
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(removedRuleIds.includes(2410099), 'Closing gallery tab after SW restart must still remove its DNR rule');
  } finally {
    globalThis.caches = origCaches;
  }

  // 8. Options JSON import validator rejects bad regex / out-of-range opacity / unknown keys without polluting
  assert.throws(() => sanitizeImportedSettings({ keyBindings: [{ action: 'slower', value: 0.1 }], controllerOpacity: 9 }), /controllerOpacity/);
  assert.throws(() => sanitizeImportedSettings({ keyBindings: [{ action: 'slower', value: 0.1 }], siteRules: [{ pattern: '/(a+)+$/', enabled: false }] }), /Invalid pattern/);
  const cleanImport = sanitizeImportedSettings({
    keyBindings: [{ action: 'slower', code: 'KeyX', key: 88, value: 0.1, predefined: true }],
    controllerOpacity: 0.5,
    controllerButtonSize: 10,
    evilExtra: 'dropped',
  });
  assert.equal(cleanImport.controllerOpacity, 0.5);
  assert.equal('evilExtra' in cleanImport, false);
});

test('grid-layout enforces >= 2 columns at all widths, scales monotonically on expand, migrates legacy prefs, and clamps card menus', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');

  assert.equal(MIN_GRID_COLUMNS, 2);
  assert.equal(GRID_GAP_PX, 4);
  assert.equal(GRID_MIN_CARD_WIDTH.standard, 180);
  assert.equal(GRID_MIN_CARD_WIDTH.compact, 140);

  // Exact 3-column thresholds: 3 * minCard + 2 * gap
  const std3 = getThreeColumnThreshold(false);
  const cmp3 = getThreeColumnThreshold(true);
  assert.equal(std3, 3 * 180 + 2 * 4);
  assert.equal(cmp3, 3 * 140 + 2 * 4);

  // Narrow, zero, negative, and invalid widths MUST always return >= 2 columns
  for (const w of [0, -50, Number.NaN, undefined, null, Infinity, 120, 240, 306, 326, 366, 386, 486, std3 - 1]) {
    assert.equal(
      computeGridColumnCount(w, { dense: false }),
      2,
      `Standard grid at width ${String(w)} must never drop below 2 columns`
    );
  }

  // Standard density monotonic expansion across Side Panel, Popup, Bigger Popup, and Full Tab widths
  assert.equal(computeGridColumnCount(std3, { dense: false }), 3);
  assert.equal(computeGridColumnCount(586, { dense: false }), 3); // 600px expanded Side Panel
  assert.equal(computeGridColumnCount(786, { dense: false }), 4); // 800px Bigger Popup / Wide Side Panel
  assert.equal(computeGridColumnCount(946, { dense: false }), 5); // 960px Wide Side Panel / Tab
  assert.equal(computeGridColumnCount(1186, { dense: false }), 6); // 1200px Tab
  assert.equal(computeGridColumnCount(1426, { dense: false }), 7); // 1440px Tab
  assert.equal(computeGridColumnCount(1906, { dense: false }), 10); // 1920px Tab

  // Monotonicity invariant across full 200px..2560px sweep for both densities
  for (const dense of [false, true]) {
    let prev = MIN_GRID_COLUMNS;
    for (let w = 200; w <= 2560; w += 8) {
      const cols = computeGridColumnCount(w, { dense });
      assert.ok(cols >= MIN_GRID_COLUMNS, `cols (${cols}) < 2 at w=${w}, dense=${dense}`);
      assert.ok(cols >= prev, `cols decreased from ${prev} to ${cols} at w=${w}, dense=${dense}`);
      prev = cols;
    }
    assert.ok(prev >= 12, `Expected wide 2560px viewport to scale to >= 12 cols, got ${prev}`);
  }

  // Compact/dense mode hits 3 columns earlier (500px Popup -> 3 cols, 800px Bigger Popup -> 5 cols) and stays >= 2 narrow
  assert.equal(computeGridColumnCount(366, { dense: true }), 2);
  assert.equal(computeGridColumnCount(cmp3 - 1, { dense: true }), 2);
  assert.equal(computeGridColumnCount(cmp3, { dense: true }), 3);
  assert.equal(computeGridColumnCount(486, { dense: true }), 3); // 500px Popup
  assert.equal(computeGridColumnCount(786, { dense: true }), 5); // 800px Bigger Popup

  // Legacy preference migration MUST never drop back to 1 column even if saved twoCols === false
  assert.deepEqual(normalizeGridPrefs(null), { twoCols: true, denseGrid: false });
  assert.deepEqual(normalizeGridPrefs({ twoCols: false }), { twoCols: true, denseGrid: false });
  assert.deepEqual(normalizeGridPrefs({ twoCols: true, denseGrid: true }), { twoCols: true, denseGrid: true });
  assert.deepEqual(normalizeGridPrefs({ twoCols: false, denseGrid: 'yes' }), { twoCols: true, denseGrid: false });

  // Floating download menu clamping: left column stays left; rightmost column flips alignRight; bottom flips openUp
  const shellRect = { left: 0, right: 340, top: 0, bottom: 800 };
  const scrollRect = { left: 0, right: 340, top: 64, bottom: 800 };

  const leftColPlacement = computeFloatingMenuPlacement(
    { left: 56, right: 188, top: 120, bottom: 260, width: 132, height: 140 },
    { left: 56, right: 82, top: 92, bottom: 118 },
    shellRect,
    scrollRect
  );
  assert.equal(leftColPlacement.alignRight, false);
  assert.equal(leftColPlacement.openUp, false);
  assert.equal(leftColPlacement.shiftX, 0);

  const rightColPlacement = computeFloatingMenuPlacement(
    { left: 224, right: 356, top: 120, bottom: 260, width: 132, height: 140 },
    { left: 224, right: 250, top: 92, bottom: 118 },
    shellRect,
    scrollRect
  );
  assert.equal(rightColPlacement.alignRight, true, 'Rightmost column menu overflowing shell.right must flip alignRight');
  assert.equal(rightColPlacement.openUp, false);
  assert.equal(rightColPlacement.shiftX, 0);

  // Ultra-narrow shell where alignRight alone would push menu past left margin -> positive shiftX clamps left edge
  const ultraNarrowRightPlacement = computeFloatingMenuPlacement(
    { left: 80, right: 212, top: 120, bottom: 260, width: 132, height: 140 },
    { left: 80, right: 104, top: 92, bottom: 118 },
    { left: 0, right: 200, top: 0, bottom: 800 },
    { left: 0, right: 200, top: 64, bottom: 800 }
  );
  assert.equal(ultraNarrowRightPlacement.alignRight, true);
  assert.equal(ultraNarrowRightPlacement.shiftX, 34);

  // Left-aligned anchor too close to left margin -> positive shiftX clamps left edge
  const leftClipPlacement = computeFloatingMenuPlacement(
    { left: 2, right: 134, top: 120, bottom: 260, width: 132, height: 140 },
    { left: 2, right: 28, top: 92, bottom: 118 },
    shellRect,
    scrollRect
  );
  assert.equal(leftClipPlacement.alignRight, false);
  assert.equal(leftClipPlacement.shiftX, 4);

  const bottomCardPlacement = computeFloatingMenuPlacement(
    { left: 56, right: 188, top: 720, bottom: 860, width: 132, height: 140 },
    { left: 56, right: 82, top: 690, bottom: 716 },
    shellRect,
    scrollRect
  );
  assert.equal(bottomCardPlacement.openUp, true, 'Menu overflowing scroll bottom must open upward');

  // Short viewport where menu overflows bottom AND does not fit above -> falls back to openUp: false
  const crampedVerticalPlacement = computeFloatingMenuPlacement(
    { left: 56, right: 188, top: 130, bottom: 270, width: 132, height: 140 },
    { left: 56, right: 82, top: 100, bottom: 126 },
    { left: 0, right: 340, top: 0, bottom: 220 },
    { left: 0, right: 340, top: 64, bottom: 220 }
  );
  assert.equal(crampedVerticalPlacement.openUp, false, 'Must not open upward when space above is also insufficient');

  // CSS contract verification: base >= 2 columns, named gallery container, mode-agnostic expansion, cascade order, and perf guards
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const css = fs.readFileSync(path.join(testDir, '../src/ui/images/images.css'), 'utf8');
  assert.match(css, /container-name:\s*gallery\b/, 'Expected .gallery-scroll to define container-name: gallery');
  assert.match(
    css,
    /\.gallery-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s,
    'Base .gallery-grid must enforce at least 2 columns across all viewports'
  );
  assert.match(
    css,
    /@container\s+gallery\s*\(\s*min-width:\s*550px\s*\)/,
    'Standard responsive grid must expand to 3+ columns via @container gallery'
  );
  assert.match(
    css,
    /@container\s+gallery\s*\(\s*min-width:\s*430px\s*\)/,
    'Compact grid density must expand to 3+ columns via @container gallery'
  );
  assert.doesNotMatch(
    css,
    /body\.mode-tab\s+\.app-shell\.twocols\s+\.gallery-grid/,
    'Multi-column auto-fill expansion must NOT be restricted to body.mode-tab'
  );
  assert.ok(
    css.indexOf('\n.meta-pill {') < css.indexOf('@container card (max-width: 215px)'),
    'Base .meta-pill must precede @container card (max-width: 215px) so compact pill font-size is not overridden'
  );
  assert.doesNotMatch(
    css,
    /\b\d+cqi\b/,
    'Card thumbnail sizing must use aspect-ratio rather than continuous cqi units to avoid 14x resize recalc blowups'
  );
  assert.doesNotMatch(
    css,
    /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{\s*\*,/,
    'prefers-reduced-motion must target transitioning elements rather than universal * selector'
  );

  // Offline HTML Visual Board also preserves >= 2 columns on narrow screens and expands smoothly
  const board = buildOfflineHtmlBoard([{ src: 'https://example.com/a.jpg', width: 800, height: 600, format: 'JPG' }]);
  assert.match(board.html, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
});

test('default Size filter settings enable Large (800+), Save size selection, and Include unknown (?x?) out of the box', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');

  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const imagesJs = fs.readFileSync(path.join(testDir, '../src/ui/images/images.js'), 'utf8');
  const imagesHtml = fs.readFileSync(path.join(testDir, '../src/ui/images/images.html'), 'utf8');

  const defaultsMatch = imagesJs.match(/const DEFAULT_PREFS = \{([\s\S]*?)\n\};/);
  assert.ok(defaultsMatch, 'Expected DEFAULT_PREFS block in images.js');
  const defaultsBlock = defaultsMatch[1];
  assert.match(defaultsBlock, /\bsaveSize:\s*true\b/, 'DEFAULT_PREFS.saveSize must default to true');
  assert.match(defaultsBlock, /\bresPreset:\s*'large'/, "DEFAULT_PREFS.resPreset must default to 'large'");
  assert.match(defaultsBlock, /\bincludeUnknown:\s*true\b/, 'DEFAULT_PREFS.includeUnknown must default to true');
  assert.match(defaultsBlock, /\bminWidth:\s*0\b/);
  assert.match(defaultsBlock, /\bmaxWidth:\s*0\b/);
  assert.match(defaultsBlock, /\bminHeight:\s*0\b/);
  assert.match(defaultsBlock, /\bmaxHeight:\s*0\b/);

  // Static HTML defaults match JS defaults before hydration
  assert.match(imagesHtml, /id="tab-size"[^>]*class="filter-tab is-active"/);
  assert.match(imagesHtml, /id="tab-size-label">Large<\/span>/);
  assert.match(imagesHtml, /class="menu-item" data-preset="any" role="menuitemradio" aria-checked="false"/);
  assert.match(imagesHtml, /class="menu-item is-checked" data-preset="large" role="menuitemradio" aria-checked="true"/);
  assert.match(imagesHtml, /id="toggle-save-size" type="button" class="menu-item is-checked" role="menuitemcheckbox" aria-checked="true"/);
  assert.match(imagesHtml, /id="toggle-include-unknown" type="button" class="menu-item is-checked" role="menuitemcheckbox" aria-checked="true"/);

  // Default Preferences -> Images download options: Side Panel, Specify Download Options, Custom Name ("MHS"), Convert All -> PNG
  assert.match(defaultsBlock, /\bdisplayInSidePanel:\s*true\b/);
  assert.match(defaultsBlock, /\bspecifyDownloadOptions:\s*true\b/);
  assert.match(defaultsBlock, /\bsubfolder:\s*''/);
  assert.match(defaultsBlock, /\bfileNameMode:\s*FILENAME_MODES\.CUSTOM_NAME\b/, 'DEFAULT_PREFS.fileNameMode must default to CUSTOM_NAME');
  assert.match(defaultsBlock, /\bcustomName:\s*'MHS'/, "DEFAULT_PREFS.customName must default to 'MHS'");
  assert.match(defaultsBlock, /\bconvertSource:\s*'ALL'/, "DEFAULT_PREFS.convertSource must default to 'ALL'");
  assert.match(defaultsBlock, /\bconvertTarget:\s*'png'/, "DEFAULT_PREFS.convertTarget must default to 'png'");
  assert.match(defaultsBlock, /\bskipManyWarn:\s*false\b/);
  assert.match(defaultsBlock, /\ballFrames:\s*false\b/);

  // Static HTML defaults in Preferences modal and Download Options popover match JS defaults
  assert.match(imagesHtml, /id="pref-filename-mode"[\s\S]*?<option value="CUSTOM_NAME" selected>Custom Name<\/option>/);
  assert.match(imagesHtml, /id="pref-custom-name"[^>]*value="MHS"/);
  assert.match(imagesHtml, /id="pref-convert-src"[\s\S]*?<option value="ALL" selected>All images<\/option>/);
  assert.match(imagesHtml, /id="dlpop-filename-mode"[\s\S]*?<option value="CUSTOM_NAME" selected>Custom Name<\/option>/);
  assert.match(imagesHtml, /id="dlpop-custom-name"[^>]*value="MHS"/);
  assert.match(imagesHtml, /id="dlpop-convert-src"[\s\S]*?<option value="ALL" selected>All images<\/option>/);

  // Header layout: #open-vsc-btn sits in .header-right right before #capture-area-btn (never in .header-left)
  const headerLeftBlock = imagesHtml.match(/<div class="header-left">[\s\S]*?<\/div>\s*<div class="header-right">/)?.[0] || '';
  const headerRightBlock = imagesHtml.match(/<div class="header-right">[\s\S]*?<\/div>\s*<\/div>/)?.[0] || '';
  assert.doesNotMatch(headerLeftBlock, /id="open-vsc-btn"/, '#open-vsc-btn must not be in .header-left');
  assert.match(
    headerRightBlock,
    /id="open-vsc-btn"[\s\S]*?id="capture-area-btn"[\s\S]*?id="cols-toggle-btn"[\s\S]*?id="open-prefs-btn"/,
    '#open-vsc-btn must sit in .header-right immediately before #capture-area-btn'
  );

  // Per-card URL link bar removed cleanly from JS & CSS (no dead code or extra vertical card gap)
  const imagesCss = fs.readFileSync(path.join(testDir, '../src/ui/images/images.css'), 'utf8');
  assert.doesNotMatch(imagesJs, /card-url-input|formatCardUrlDisplay/, 'Per-card URL link input and helper must be removed from images.js');
  assert.doesNotMatch(imagesCss, /\.card-url-input\b/, '.card-url-input CSS rules must be removed from images.css');
});

test('security hardening: hostname-only domain matching, ReDoS bypasses, multi-tenant PSL, sync quota & CSP/manifest', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { normalizeSitePositionEntry } = await import('../src/core/position.js');

  // 1. Plain domain & host/path rules match strictly URL.hostname (blocks path/hash/query exfiltration oracle)
  const bankRule = [{ pattern: 'secret-bank.com', enabled: false }];
  assert.equal(matchSiteRule(bankRule, 'https://attacker.example/.secret-bank.com/'), null);
  assert.equal(matchSiteRule(bankRule, 'https://attacker.example/#.secret-bank.com'), null);
  assert.equal(matchSiteRule(bankRule, 'https://attacker.example/?next=secret-bank.com'), null);
  assert.equal(matchSiteRule(bankRule, 'https://notsecret-bank.com/'), null);
  assert.equal(matchSiteRule(bankRule, 'https://secret-bank.com/account')?.pattern, 'secret-bank.com');
  assert.equal(matchSiteRule(bankRule, 'https://sub.secret-bank.com/login')?.pattern, 'secret-bank.com');
  assert.equal(matchSiteRule([{ pattern: 'secret-bank.com.', enabled: false }], 'https://secret-bank.com/')?.pattern, 'secret-bank.com.');
  const hostPathRule = [{ pattern: 'example.com/shorts', enabled: false }];
  assert.equal(matchSiteRule(hostPathRule, 'https://evil.com/example.com/shorts'), null);
  assert.equal(matchSiteRule(hostPathRule, 'https://www.example.com/shorts/123')?.pattern, 'example.com/shorts');
  assert.equal(matchSiteRule(hostPathRule, 'https://www.example.com/watch'), null);

  // 2. ReDoS structural bypasses blocked while safe platform & non-capturing group regexes still pass
  assert.equal(isSafeRegexBody('((a|a))+b'), false, 'Nested quantified alternation must be rejected');
  assert.equal(isSafeRegexBody('{|((a+))+b|}'), false, 'Non-quantifier brace wrapper must never skip ReDoS checks');
  assert.equal(isSafeRegexBody('.*.*.*.*.*x'), false, 'Multiple unbounded wildcards must be rejected');
  assert.equal(isSafeRegexBody('\\w+\\w+b'), false, 'Adjacent escaped unbounded quantifiers must be rejected');
  assert.equal(isSafeRegexBody('[a-z]+[a-z]+b'), false, 'Adjacent char-class unbounded quantifiers must be rejected');
  assert.equal(isSafeRegexBody('a{0,16}a{0,16}a{0,16}a{0,16}a{0,16}a{0,16}a{0,16}b'), false, 'Exponential bounded-quantifier chains must be rejected');
  assert.equal(isSafeRegexBody('(a?){25}a{25}'), false, 'Quantified optional group must be rejected');
  assert.equal(isSafeRegexBody('([a-z]+)\\1+b'), false, 'Backreferences must be rejected');
  assert.equal(isSafeRegexBody('(?=a+)+b'), false, 'Lookarounds must be rejected');
  assert.equal(isSafeRegexBody('(?:www\\.)?youtube\\.com'), true, 'Valid quantified non-capturing group must remain allowed');
  assert.equal(isSafeRegexBody('(?:sub\\.)+example\\.com'), true, 'Valid non-capturing group with + must remain allowed');
  assert.equal(isSafeRegexBody('(^|\\.|\\/\\/)(x|twitter)\\.com(\\/|:|$)'), true, 'Builtin X/Twitter regex must remain valid');

  // 3. Expanded multi-tenant & ccTLD public-suffix credential isolation
  for (const [a, b] of [
    ['https://evil.or.jp/a.png', 'https://victim.or.jp'],
    ['https://evil.ne.jp/a.png', 'https://victim.ne.jp'],
    ['https://evil.gouv.fr/a.png', 'https://victim.gouv.fr'],
    ['https://evil.me.uk/a.png', 'https://victim.me.uk'],
    ['https://agency-a.govt.nz/a.png', 'https://agency-b.govt.nz'],
    ['https://evil.storage.googleapis.com/a.png', 'https://victim.storage.googleapis.com'],
    ['https://evil.firebasestorage.googleapis.com/a.png', 'https://victim.commondatastorage.googleapis.com'],
    ['https://evil.blob.core.windows.net/a.png', 'https://victim.blob.core.windows.net'],
    ['https://evil.z13.web.core.windows.net/a.png', 'https://victim.z13.web.core.windows.net'],
    ['https://evil.1.azurestaticapps.net/a.png', 'https://victim.2.azurestaticapps.net'],
    ['https://evil.a.run.app/a.png', 'https://victim.a.run.app'],
    ['https://evil.blogspot.co.uk/a.png', 'https://victim.blogspot.co.uk'],
  ]) {
    assert.equal(isSameOriginOrSite(a, b), false, `Must not treat cross-tenant pair as same-site: ${a} vs ${b}`);
  }

  // 4. Site position id/label truncation & chrome.storage.sync QUOTA_BYTES_PER_ITEM enforcement on import
  const capped = normalizeSitePositionEntry({
    id: 'x'.repeat(200),
    label: 'L'.repeat(200),
    pattern: 'example.com',
    anchor: 'top-left',
  });
  assert.ok(capped.id.length <= 64, `sitePosition.id must be capped <= 64 chars, got ${capped.id.length}`);
  assert.ok(capped.label.length <= 80, `sitePosition.label must be capped <= 80 chars, got ${capped.label.length}`);

  const hugeRules = Array.from({ length: 180 }, (_, i) => ({
    pattern: `subdomain-${String(i).padStart(3, '0')}-${'a'.repeat(40)}.example.com`,
    enabled: false,
    speed: null,
  }));
  assert.throws(
    () =>
      sanitizeImportedSettings({
        keyBindings: DEFAULT_SETTINGS.keyBindings,
        siteRules: hugeRules,
      }),
    /quota|8,?192|size limit/i,
    'Import exceeding chrome.storage.sync 8192-byte per-item quota must be rejected before clearing storage'
  );

  // 5. Manifest on-demand injection, zero match_about_blank, and tightened CSP
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const manifest = JSON.parse(fs.readFileSync(path.join(testDir, '../manifest.json'), 'utf8'));
  const csp = manifest.content_security_policy?.extension_pages || '';
  assert.match(csp, /frame-src 'none'/, 'extension_pages CSP must disallow frames');
  assert.match(csp, /form-action 'none'/, 'extension_pages CSP must disallow form-action');
  for (const cs of manifest.content_scripts || []) {
    assert.notEqual(cs.match_about_blank, true, 'match_about_blank must be omitted so about:blank iframes are never injected');
    assert.equal((cs.js || []).includes('inject.js'), false, 'inject.js must be injected on-demand rather than statically on every frame');
    if ((cs.js || []).includes('content-bridge.js')) {
      assert.equal(cs.run_at, 'document_idle', 'content-bridge.js sentinel must run at document_idle');
    }
  }
});

test('SW lifecycle & resource hardening: probe SSRF blocked flag, HTTPS-only DNR Referer, safe tabs.query failure & zip.clear()', async () => {
  // 1. zip.clear() releases buffers cleanly
  const zip = createZipBuilder();
  zip.addFile('a.png', new Uint8Array([1, 2, 3, 4]));
  assert.equal(zip.getCount(), 1);
  assert.equal(zip.getTotalBytes(), 4);
  zip.clear();
  assert.equal(zip.getCount(), 0);
  assert.equal(zip.getTotalBytes(), 0);

  // 2. SW coordinator: VSC_IMAGE_PROBE_HEAD blocked: true, HTTPS Referer urlFilter, sweepOrphanedDnrRules safe on tabs.query reject
  const sessionRules = [
    { id: 2410055, condition: { tabIds: [55] } },
    { id: 2515000, condition: { tabIds: [-1] } },
  ];
  const removedRuleIds = [];
  const addedRules = [];
  let rejectTabsQuery = true;

  const mockChrome = {
    runtime: {
      id: 'ext-sec-id',
      getURL: (p = '') => `chrome-extension://ext-sec-id/${p}`,
      getContexts: async () => [],
      sendMessage: async () => ({}),
      onConnect: { addListener: () => {} },
      onMessage: { addListener: () => {} },
    },
    storage: {
      local: { get: async () => ({}) },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener: () => {} },
    },
    tabs: {
      get: async (id) => ({ id, windowId: 1, url: 'https://example.com/gallery', incognito: false }),
      query: async () => {
        if (rejectTabsQuery) throw new Error('transient tabs.query error');
        return [{ id: 55 }];
      },
      onRemoved: { addListener: () => {} },
    },
    declarativeNetRequest: {
      getSessionRules: async () => sessionRules,
      updateSessionRules: async ({ removeRuleIds = [], addRules = [] }) => {
        removedRuleIds.push(...removeRuleIds);
        addedRules.push(...addRules);
      },
    },
    downloads: { download: async () => 1 },
  };

  const redirectToLocalFetch = async () => ({
    ok: false,
    status: 302,
    headers: new Headers({ location: 'http://127.0.0.1/admin' }),
    body: { cancel: async () => {} },
  });

  const coord = createImageDownloaderCoordinator(mockChrome, redirectToLocalFetch);
  const sender = { id: 'ext-sec-id', url: 'chrome-extension://ext-sec-id/ui/images/images.html?mode=sidePanel' };
  const dispatch = (msg) => new Promise((resolve) => coord.handleMessage(msg, sender, resolve));

  // SSRF direct private-IP block AND redirect block must BOTH return explicit blocked: true
  const directBlocked = await dispatch({
    type: 'VSC_IMAGE_PROBE_HEAD',
    url: 'http://127.0.0.1/internal.png',
    tabId: 10,
    needDims: true,
  });
  assert.equal(directBlocked.ok, false);
  assert.equal(directBlocked.blocked, true, 'Direct private-IP block in VSC_IMAGE_PROBE_HEAD must return blocked: true');

  const probeBlocked = await dispatch({
    type: 'VSC_IMAGE_PROBE_HEAD',
    url: 'https://public.example.com/redir.png',
    tabId: 10,
    needDims: true,
  });
  assert.equal(probeBlocked.ok, false);
  assert.equal(probeBlocked.blocked, true, 'Private redirect block in VSC_IMAGE_PROBE_HEAD must return blocked: true');

  // HTTPS Referer must NOT install a SW Referer rule onto plaintext http:// target URLs
  const rulesBeforeHttpProbe = addedRules.length;
  await dispatch({
    type: 'VSC_IMAGE_PROBE_HEAD',
    url: 'http://public.example.com/plain.png',
    tabId: 10,
    needDims: false,
  });
  assert.equal(
    addedRules.slice(rulesBeforeHttpProbe).some((r) => r?.condition?.urlFilter?.includes('http://public.example.com/plain.png')),
    false,
    'withSwRefererRule must never downgrade HTTPS Referer onto plaintext HTTP image URL'
  );

  // Live settings sync must propagate hasPathScopedRules updates (false -> true)
  const prevChrome = globalThis.chrome;
  let capturedOnChanged = null;
  globalThis.chrome = {
    storage: {
      onChanged: {
        addListener: (fn) => { capturedOnChanged = fn; },
        removeListener: () => {},
      },
    },
  };
  try {
    const cfg = new VideoSpeedConfig();
    cfg.settings.hasPathScopedRules = false;
    cfg.setupStorageListener();
    assert.equal(typeof capturedOnChanged, 'function');
    capturedOnChanged({ hasPathScopedRules: { newValue: true } }, 'sync');
    assert.equal(cfg.settings.hasPathScopedRules, true, 'ALLOWED_LIVE_SYNC_KEYS must include hasPathScopedRules');
    cfg.teardownStorageListener();
  } finally {
    globalThis.chrome = prevChrome;
  }

  // HTTPS Referer must restrict urlFilter to |https://* (never downgrade onto plaintext http://)
  await dispatch({
    type: 'VSC_IMAGE_SET_REFERER_RULE',
    tabId: 10,
    origin: 'https://example.com',
    preferNonWebp: false,
  });
  const addedRefRule = addedRules.at(-1);
  assert.equal(addedRefRule?.condition?.urlFilter, '|https://*', 'HTTPS Referer DNR rule must use |https://* filter');

  // sweepOrphanedDnrRules must NOT delete active gallery-tab rule (2410055) when tabs.query rejects,
  // while still removing orphaned PANEL_POPUP_DNR_RULE_ID (2515000) when getContexts() is empty!
  removedRuleIds.length = 0;
  await coord.onStartupOrInstalled();
  assert.equal(removedRuleIds.includes(2410055), false, 'Gallery tab DNR rule must survive transient tabs.query failure');
  assert.equal(removedRuleIds.includes(2515000), true, 'Orphaned panel DNR rule must be removed when zero panel/popup contexts exist');
});

test('VideoMutationObserver prunes disconnected ShadowRoot observers and filters leaf-node churn', () => {
  const origObs = globalThis.MutationObserver;
  const origDoc = globalThis.document;
  const disconnected = [];

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = [];
    }
    observe(target) {
      this.targets.push(target);
    }
    disconnect() {
      disconnected.push(this.targets);
    }
  }

  globalThis.MutationObserver = FakeMutationObserver;
  const rootEl = createMockElement('div');
  const shadowHost = createMockElement('custom-player');
  shadowHost.isConnected = true;
  const shadow = shadowHost.attachShadow({ mode: 'open' });
  shadow.host = shadowHost;
  rootEl.appendChild(shadowHost);

  const walkList = [shadowHost];
  let walkIdx = 0;
  const mockDoc = {
    body: rootEl,
    createTreeWalker: () => ({
      nextNode: () => walkList[walkIdx++] || null,
    }),
  };
  globalThis.document = mockDoc;

  const removedMedia = [];
  let pruneCbCalled = 0;
  const detachedVideo = { tagName: 'VIDEO', isConnected: false };
  stateManager.registerController({ controllerId: 'prune-test-1', video: detachedVideo });
  try {
    const obs = new VideoMutationObserver(
      new VideoSpeedConfig(),
      () => {},
      (m) => {
        removedMedia.push(m);
        stateManager.removeController('prune-test-1');
      },
      null,
      () => { pruneCbCalled++; }
    );
    obs.start(mockDoc);
    assert.equal(obs.shadowObservers.has(shadow), true);

    // Leaf non-media element churn (e.g. empty <span> text/icon updates) must NOT queue pendingNodes
    const leafSpan = createMockElement('span');
    leafSpan.firstElementChild = null;
    obs.processMutations([{ target: rootEl, type: 'childList', addedNodes: [leafSpan], removedNodes: [] }]);
    assert.equal(obs.pendingNodes.size, 0, 'Leaf non-media elements must be skipped before pendingNodes');

    // Removing host disconnects its ShadowRoot observer via pruneDisconnected() (fixes nodeType===11 leak)
    shadowHost.isConnected = false;
    obs.pruneDisconnected();
    assert.equal(obs.shadowObservers.has(shadow), false, 'Detached ShadowRoot observer must be pruned');
    assert.deepEqual(removedMedia, [detachedVideo], 'Detached tracked media controller must trigger onVideoRemoved');
    assert.equal(pruneCbCalled, 1, 'onPruneDisconnected hook must be invoked');
    assert.equal(disconnected.length, 1);

    obs.stop();
  } finally {
    stateManager.removeController('prune-test-1');
    globalThis.MutationObserver = origObs;
    globalThis.document = origDoc;
  }
});

test('On-page quick download prefs, overlay geometry, format labels, and manifest/UI contracts', async () => {
  const fs = await import('node:fs');

  // Shared download config defaults and specifyDownloadOptions=false handling
  assert.equal(DEFAULT_DOWNLOAD_PREFS.showOnPageDownloadButton, true);
  const defCfg = resolveEffectiveDownloadConfig({});
  assert.equal(defCfg.showOnPageDownloadButton, true);
  assert.equal(defCfg.fileNameMode, FILENAME_MODES.CUSTOM_NAME);
  assert.equal(defCfg.customName, 'MHS');
  assert.equal(defCfg.convertSource, 'ALL');
  assert.equal(defCfg.convertTarget, 'png');

  const unspecCfg = resolveEffectiveDownloadConfig({ specifyDownloadOptions: false, showOnPageDownloadButton: false });
  assert.equal(unspecCfg.fileNameMode, FILENAME_MODES.ORIGINAL_FILE_NAME);
  assert.equal(unspecCfg.convertTarget, 'original');
  assert.equal(unspecCfg.showOnPageDownloadButton, false);

  // Qualifying image dimensions: skip avatars/tiny icons, accept photos & wide cards
  assert.equal(isQualifyingImageRect(44, 44), false);
  assert.equal(isQualifyingImageRect(119, 119), false);
  assert.equal(isQualifyingImageRect(200, 60), false);
  assert.equal(isQualifyingImageRect(120, 120), true);
  assert.equal(isQualifyingImageRect(150, 80), true);
  assert.equal(isQualifyingImageRect(80, 150), true);
  assert.equal(isQualifyingImageRect(600, 400), true);

  // Top-right button placement & viewport clamping
  const posNormal = computeButtonPosition({ left: 100, top: 80, right: 500, bottom: 480 }, 1280, 800);
  assert.deepEqual(posNormal, { x: 462, y: 88 });
  const posClippedTop = computeButtonPosition({ left: 100, top: -200, right: 500, bottom: 200 }, 1280, 800);
  assert.deepEqual(posClippedTop, { x: 462, y: 8 });
  const posOffscreen = computeButtonPosition({ left: 100, top: -500, right: 500, bottom: 40 }, 1280, 800);
  assert.equal(posOffscreen, null);

  // Light format inference for "Original (<FMT>)" menu label
  assert.equal(inferFormatLabelFromUrl('https://cdn.example.com/photo.jpg?size=large'), 'JPG');
  assert.equal(inferFormatLabelFromUrl('https://cdn.example.com/pic.jpeg'), 'JPG');
  assert.equal(inferFormatLabelFromUrl('https://cdn.example.com/pic.PNG'), 'PNG');
  assert.equal(inferFormatLabelFromUrl('https://pbs.twimg.com/media/abc?format=webp&name=orig'), 'WEBP');
  assert.equal(inferFormatLabelFromUrl('data:image/svg+xml;base64,PHN2Zz4='), 'SVG');
  assert.equal(inferFormatLabelFromUrl('https://cdn.example.com/media/12345'), '');

  // Manifest, Preferences UI, and closed-ShadowDOM security contracts
  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.ok(manifest.permissions.includes('offscreen'), 'manifest.json must declare offscreen permission');
  const imagesHtml = fs.readFileSync(new URL('../src/ui/images/images.html', import.meta.url), 'utf8');
  assert.match(imagesHtml, /id="pref-onpage-dl-btn"[^>]*checked/i, 'Preferences UI must default #pref-onpage-dl-btn to checked');
  const overlaySrc = fs.readFileSync(new URL('../src/images/page-hover-overlay.js', import.meta.url), 'utf8');
  assert.match(overlaySrc, /attachShadow\(\{\s*mode:\s*'closed'\s*\}\)/, 'Hover overlay must use closed ShadowDOM');
  assert.doesNotMatch(overlaySrc, /\.innerHTML\b/, 'Hover overlay must never use innerHTML');
});

test('VSC_IMAGE_QUICK_DOWNLOAD enforces strict sender/tab/pref/SSRF/rate/Incognito gates and Offscreen lifecycle', async () => {
  const PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x01, 0x40, 0x00, 0x00, 0x00, 0xf0,
    0x08, 0x02, 0x00, 0x00, 0x00,
  ]);

  function makeHarness({ swIncognito = false, savedPrefs = {}, anchorSucceeds = true, liveTabOverrides = {}, liveWinOverrides = {} } = {}) {
    const offscreenState = { exists: false, createdCount: 0, closedCount: 0, revoked: [], lastPrep: null, lastAnchor: null };
    const fetchCalls = [];
    const dnrAdded = [];
    const dlDownloadCalls = [];
    const dlCreatedListeners = new Set();
    const dlChangedListeners = new Set();
    const detFilenameListeners = new Set();
    let nextDlId = 500;
    let blobSeq = 0;

    const mockChrome = {
      runtime: {
        id: 'ext-quick-dl-id',
        getURL: (p) => `chrome-extension://ext-quick-dl-id/${p}`,
        getContexts: async () => (offscreenState.exists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []),
        sendMessage: (msg, cb) => {
          if (msg.type === 'VSC_OFFSCREEN_PREPARE_BLOB') {
            offscreenState.lastPrep = msg;
            const blobUrl = `blob:chrome-extension://ext-quick-dl-id/00000000-0000-4000-8000-${String(++blobSeq).padStart(12, '0')}`;
            const outExt = msg.targetFormat === 'jpg' ? 'jpg' : msg.targetFormat === 'webp' ? 'webp' : 'png';
            cb({ ok: true, blobUrl, ext: outExt, width: 320, height: 240, byteLength: PNG_BYTES.byteLength });
            return;
          }
          if (msg.type === 'VSC_OFFSCREEN_TRIGGER_ANCHOR') {
            offscreenState.lastAnchor = msg;
            if (!anchorSucceeds) {
              cb({ ok: false, error: 'blocked by policy' });
              return;
            }
            cb({ ok: true });
            queueMicrotask(() => {
              const id = ++nextDlId;
              for (const fn of dlCreatedListeners) fn({ id, url: msg.blobUrl });
            });
            return;
          }
          if (msg.type === 'VSC_OFFSCREEN_REVOKE_BLOB') {
            offscreenState.revoked.push(msg.blobUrl);
            if (cb) cb({ ok: true });
            return Promise.resolve({ ok: true });
          }
          if (cb) cb({ ok: false });
        },
      },
      extension: { inIncognitoContext: swIncognito },
      offscreen: {
        hasDocument: async () => offscreenState.exists,
        createDocument: async (spec) => {
          offscreenState.exists = true;
          offscreenState.createdCount++;
          offscreenState.lastSpec = spec;
        },
        closeDocument: async () => {
          offscreenState.exists = false;
          offscreenState.closedCount++;
        },
      },
      tabs: {
        get: async (id) => ({
          id,
          active: true,
          windowId: 1,
          url: 'https://instagram.com/p/demo',
          title: 'Secret Tab Title',
          incognito: swIncognito,
          ...liveTabOverrides,
        }),
        query: async () => [],
      },
      windows: {
        get: async (id) => ({ id, focused: true, ...liveWinOverrides }),
      },
      storage: {
        local: {
          get: async () => ({ [PREFS_STORAGE_KEY]: savedPrefs }),
        },
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
      declarativeNetRequest: {
        getSessionRules: async () => [],
        updateSessionRules: async ({ addRules = [] } = {}) => {
          dnrAdded.push(...addRules);
        },
      },
      downloads: {
        download: async (opts) => {
          dlDownloadCalls.push(opts);
          return ++nextDlId;
        },
        onCreated: {
          addListener: (fn) => dlCreatedListeners.add(fn),
          removeListener: (fn) => dlCreatedListeners.delete(fn),
        },
        onChanged: {
          addListener: (fn) => dlChangedListeners.add(fn),
          removeListener: (fn) => dlChangedListeners.delete(fn),
        },
        onDeterminingFilename: {
          addListener: (fn) => detFilenameListeners.add(fn),
          removeListener: (fn) => detFilenameListeners.delete(fn),
        },
      },
    };

    const mockFetch = async (url, init) => {
      fetchCalls.push({ url, init });
      if (url.includes('redirect-private')) {
        return { status: 302, ok: false, headers: new Headers({ location: 'http://127.0.0.1/secret.png' }) };
      }
      if (url.includes('not-an-image')) {
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'content-type': 'text/html' }),
          arrayBuffer: async () => new TextEncoder().encode('<html>nope</html>').buffer,
        };
      }
      return {
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'image/png' }),
        arrayBuffer: async () => PNG_BYTES.buffer.slice(0),
      };
    };

    const coord = createImageDownloaderCoordinator(mockChrome, mockFetch);
    const dispatch = (msg, sender) =>
      new Promise((resolve) => {
        const asyncFlag = coord.handleMessage(msg, sender, resolve);
        if (!asyncFlag) resolve(undefined);
      });

    return {
      coord,
      dispatch,
      offscreenState,
      fetchCalls,
      dnrAdded,
      dlDownloadCalls,
      dlCreatedListeners,
      dlChangedListeners,
      detFilenameListeners,
    };
  }

  const goodSender = {
    id: 'ext-quick-dl-id',
    frameId: 0,
    documentLifecycle: 'active',
    url: 'https://instagram.com/p/demo',
    tab: { id: 42, incognito: false },
  };
  const goodMsg = {
    type: 'VSC_IMAGE_QUICK_DOWNLOAD',
    url: 'https://cdn.example.com/photo.png',
    format: '',
    altHint: 'portrait',
    // Attacker-controlled fields that SW MUST completely ignore:
    filename: '../../evil.exe',
    subfolder: '../../../Windows',
    allowAuthRetry: true,
    referer: 'https://bank.example.com',
  };

  // 1. Existing VSC_IMAGE_FETCH_BYTES must STILL strictly reject content-script senders!
  {
    const h = makeHarness();
    const res = await h.dispatch({ type: 'VSC_IMAGE_FETCH_BYTES', url: 'https://cdn.example.com/a.png', tabId: 42 }, goodSender);
    assert.equal(res.ok, false);
    assert.match(res.error, /Forbidden/i);
  }

  // 2. Reject frameId > 0, prerender, excluded host, non-HTTP sender, invalid format, disabled pref, inactive tab, unfocused window
  {
    const h = makeHarness();
    const rSubframe = await h.dispatch(goodMsg, { ...goodSender, frameId: 3 });
    assert.deepEqual(rSubframe, { ok: false, code: 'blocked' });

    const rPrerender = await h.dispatch(goodMsg, { ...goodSender, documentLifecycle: 'prerender' });
    assert.deepEqual(rPrerender, { ok: false, code: 'blocked' });

    const rMeet = await h.dispatch(goodMsg, { ...goodSender, url: 'https://meet.google.com/abc-defg-hij' });
    assert.deepEqual(rMeet, { ok: false, code: 'blocked' });

    const rChromeUrl = await h.dispatch(goodMsg, { ...goodSender, url: 'chrome://settings' });
    assert.deepEqual(rChromeUrl, { ok: false, code: 'blocked' });

    const rBadFmt = await h.dispatch({ ...goodMsg, format: 'exe' }, goodSender);
    assert.deepEqual(rBadFmt, { ok: false, code: 'blocked' });

    const rSsrf = await h.dispatch({ ...goodMsg, url: 'http://169.254.169.254/latest/meta-data/' }, goodSender);
    assert.deepEqual(rSsrf, { ok: false, code: 'blocked' });

    const rRedirectSsrf = await h.dispatch({ ...goodMsg, url: 'https://cdn.example.com/redirect-private.png' }, goodSender);
    assert.deepEqual(rRedirectSsrf, { ok: false, code: 'failed' }, 'Post-redirect SSRF must collapse to uniform zero-oracle code');
    assert.equal(h.fetchCalls.some((c) => c.url.includes('127.0.0.1')), false, 'Redirect to loopback must never be fetched');

    // CSP-sandboxed opaque origin (`sender.origin === 'null'`) and origin mismatch must fail closed!
    const rOpaqueOrigin = await h.dispatch(goodMsg, { ...goodSender, origin: 'null' });
    assert.deepEqual(rOpaqueOrigin, { ok: false, code: 'blocked' }, 'CSP-sandboxed opaque origin must be blocked');
    const rMismatchOrigin = await h.dispatch(goodMsg, { ...goodSender, origin: 'https://evil.example' });
    assert.deepEqual(rMismatchOrigin, { ok: false, code: 'blocked' }, 'Origin mismatch must be blocked');

    // Cross-tenant multi-tenant PSL suffixes must NOT be treated as same-site
    assert.equal(isSameOriginOrSite('https://victim.itch.io/a.png', 'https://attacker.itch.io'), false);
    assert.equal(isSameOriginOrSite('https://victim.trycloudflare.com/a.png', 'https://attacker.trycloudflare.com'), false);
    assert.equal(isSameOriginOrSite('https://victim.ngrok-free.app/a.png', 'https://attacker.ngrok-free.app'), false);

    // Subdomain fetch on VSC_IMAGE_QUICK_DOWNLOAD must still use credentials='omit' (strict exact same-origin cookies only)
    const hSub = makeHarness();
    const rSub = await hSub.dispatch({ ...goodMsg, url: 'https://sub.instagram.com/pic.png' }, goodSender);
    assert.deepEqual(rSub, { ok: true });
    assert.equal(hSub.fetchCalls[0].init.credentials, 'omit', 'Quick download must restrict cookies to exact same-origin, not subdomains');

    // Data-URL SVG >2MB spoofed as data:image/png must be rejected; unencoded % in SVG must decode cleanly and keep altHint!
    const hugeSvg = `<svg xmlns="http://www.w3.org/2000/svg">${'a'.repeat(2 * 1024 * 1024 + 512)}</svg>`;
    const spoofedHugeSvgUrl = `data:image/png;base64,${Buffer.from(hugeSvg, 'utf8').toString('base64')}`;
    const rHugeSvg = await h.dispatch({ ...goodMsg, url: spoofedHugeSvgUrl }, goodSender);
    assert.deepEqual(rHugeSvg, { ok: false, code: 'blocked' }, 'MIME-spoofed >2MB SVG data URL must be blocked');

    const hDataAlt = makeHarness({ savedPrefs: { fileNameMode: FILENAME_MODES.ORIGINAL_FILE_NAME, convertSource: 'NONE' } });
    const rawPctSvg = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%"><rect width="10" height="10"/></svg>';
    const rPctSvg = await hDataAlt.dispatch({ ...goodMsg, url: rawPctSvg, altHint: 'VectorLogo' }, goodSender);
    assert.deepEqual(rPctSvg, { ok: true });
    assert.equal(hDataAlt.offscreenState.lastAnchor.leafName, 'VectorLogo.png', 'Unencoded % SVG data URL must decode without URIError and preserve altHint');

    // Cross-origin srcset & /_next/image bait-and-switch must be ignored; rawUrl must ALWAYS be reached as fallback!
    const hBait = makeHarness();
    const rBait = await hBait.dispatch(
      {
        ...goodMsg,
        url: 'https://attacker.example/_next/image?url=https%3A%2F%2Fvictim.example%2Fsecret.png&w=640',
        srcset: 'https://victim.example/evil.svg 9999w',
      },
      goodSender
    );
    assert.deepEqual(rBait, { ok: true });
    assert.equal(hBait.fetchCalls.some((c) => c.url.includes('victim.example/secret.png') || c.url.includes('victim.example/evil.svg')), false, 'Cross-origin srcset/proxy unwrap must never be fetched');
    assert.ok(hBait.fetchCalls.some((c) => c.url.startsWith('https://attacker.example/_next/image')), 'Known-good rawUrl must still be fetched as fallback');

    const rHtml = await h.dispatch({ ...goodMsg, url: 'https://cdn.example.com/not-an-image.png' }, goodSender);
    assert.deepEqual(rHtml, { ok: false, code: 'failed' });
    assert.deepEqual(Object.keys(rHtml).sort(), ['code', 'ok'], 'Failure replies must stay zero-oracle');
  }

  {
    const hInactive = makeHarness({ liveTabOverrides: { active: false } });
    assert.deepEqual(await hInactive.dispatch(goodMsg, goodSender), { ok: false, code: 'blocked' });

    const hUnfocused = makeHarness({ liveWinOverrides: { focused: false } });
    assert.deepEqual(await hUnfocused.dispatch(goodMsg, goodSender), { ok: false, code: 'blocked' });

    const hDisabled = makeHarness({ savedPrefs: { showOnPageDownloadButton: false } });
    assert.deepEqual(await hDisabled.dispatch(goodMsg, goodSender), { ok: false, code: 'disabled' });
  }

  // 3. Happy path: cross-site credentials='omit', ignores attacker filename/subfolder, uses SW prefs MHS_001.png, revokes blob on complete
  {
    const h = makeHarness({ savedPrefs: { showOnPageDownloadButton: true, customName: 'MHS', convertSource: 'ALL', convertTarget: 'png' } });
    const res = await h.dispatch(goodMsg, goodSender);
    assert.deepEqual(res, { ok: true });
    assert.equal(h.fetchCalls.length, 1);
    assert.equal(h.fetchCalls[0].init.credentials, 'omit', 'Cross-site content-script fetch must NEVER send cookies');
    assert.equal(h.offscreenState.createdCount, 1);
    assert.deepEqual(h.offscreenState.lastSpec.reasons, ['BLOBS', 'DOM_PARSER']);
    assert.equal(h.offscreenState.lastAnchor.leafName, 'MHS_001.png', 'Authoritative filename must come from SW prefs, ignoring attacker msg.filename');
    assert.equal(h.dlDownloadCalls.length, 0, 'Anchor-confirmed download should not duplicate via chrome.downloads.download');
    assert.equal(h.dlChangedListeners.size, 1);

    // Simulate download completion -> blob revoked & listeners detached
    for (const fn of Array.from(h.dlChangedListeners)) {
      fn({ id: 501, state: { current: 'complete' } });
    }
    assert.equal(h.offscreenState.revoked.length, 1);
    assert.equal(h.dlChangedListeners.size, 0, 'Download listeners must detach once all blobs finish');
  }

  // 4. Fallback path + serialized startup cleanup + multi-ID download tracking without premature revoke or listener leak
  {
    const h = makeHarness({ anchorSucceeds: false, savedPrefs: { subfolder: 'Gallery' } });
    const res = await h.dispatch({ ...goodMsg, format: 'jpg' }, goodSender);
    assert.deepEqual(res, { ok: true });
    assert.equal(h.dlDownloadCalls.length, 1);
    assert.equal(h.dlDownloadCalls[0].filename, 'Gallery/MHS_001.jpg');
    assert.equal(h.dlDownloadCalls[0].saveAs, false);
    assert.equal(h.dlDownloadCalls[0].conflictAction, 'uniquify');
    assert.match(h.dlDownloadCalls[0].url, /^blob:chrome-extension:\/\/ext-quick-dl-id\//);

    // Simulate a late onCreated firing for a second download ID on the same blobUrl (fallback race):
    // finishing ID 1 must NOT revoke while ID 2 is still in flight; finishing ID 2 revokes & detaches cleanly!
    const activeBlobUrl = h.dlDownloadCalls[0].url;
    for (const fn of Array.from(h.dlCreatedListeners)) {
      fn({ id: 999, url: activeBlobUrl });
    }
    for (const fn of Array.from(h.dlChangedListeners)) {
      fn({ id: 501, state: { current: 'complete' } });
    }
    assert.equal(h.offscreenState.revoked.length, 0, 'Must not revoke blob while second download ID on same blobUrl is still active');
    assert.equal(h.dlChangedListeners.size, 1);

    // Concurrent onStartupOrInstalled must NOT close offscreen while download ID 999 is still active!
    await h.coord.onStartupOrInstalled();
    assert.equal(h.offscreenState.closedCount, 0, 'Startup cleanup must not close offscreen document while downloads are active');

    for (const fn of Array.from(h.dlChangedListeners)) {
      fn({ id: 999, state: { current: 'complete' } });
    }
    assert.equal(h.offscreenState.revoked.length, 1, 'Blob must revoke once all tracked download IDs complete');
    assert.equal(h.dlChangedListeners.size, 0, 'Download listeners must detach once all tracked download IDs complete');
  }

  // 5. Burst rate limit: max 6 per tab in 10s window -> 7th returns rate_limited
  {
    const h = makeHarness();
    for (let i = 0; i < 6; i++) {
      const r = await h.dispatch({ ...goodMsg, url: `https://cdn.example.com/img-${i}.png` }, goodSender);
      assert.deepEqual(r, { ok: true });
    }
    const r7 = await h.dispatch({ ...goodMsg, url: 'https://cdn.example.com/img-6.png' }, goodSender);
    assert.deepEqual(r7, { ok: false, code: 'rate_limited' });
  }

  // 6. Split-Incognito isolation: rejects mismatched context, enforces credentials='omit', cache='no-store', zero DNR, neutralized basedonurl
  {
    const hMismatch = makeHarness({ swIncognito: false });
    const rMismatch = await hMismatch.dispatch(goodMsg, { ...goodSender, tab: { id: 42, incognito: true } });
    assert.deepEqual(rMismatch, { ok: false, code: 'blocked' });

    const hIncog = makeHarness({ swIncognito: true, anchorSucceeds: false, savedPrefs: { subfolder: 'basedonurl' } });
    const rIncog = await hIncog.dispatch(
      { ...goodMsg, url: 'https://instagram.com/same-origin-secret.png' },
      { ...goodSender, tab: { id: 42, incognito: true } }
    );
    assert.deepEqual(rIncog, { ok: true });
    assert.equal(hIncog.fetchCalls[0].init.credentials, 'omit', 'Incognito fetch must omit cookies even for same-origin');
    assert.equal(hIncog.fetchCalls[0].init.cache, 'no-store', 'Incognito fetch must enforce cache: no-store');
    assert.equal(hIncog.dnrAdded.length, 0, 'Incognito quick download must never install DNR Referer rules');
    assert.equal(hIncog.dlDownloadCalls[0].filename, 'page/MHS_001.png', 'Incognito must neutralize basedonurl subfolder to generic "page"');
  }
});

test('VSC_IMAGE_QUICK_OPEN_TAB enforces strict http(s)-only, SSRF, opaque-origin, rate-limit, and split-Incognito isolation', async () => {
  // Content-script helper isOpenableHttpUrl
  assert.equal(isOpenableHttpUrl('https://cdn.example.com/photo.jpg'), true);
  assert.equal(isOpenableHttpUrl('http://127.0.0.1:8080/a.png'), true);
  assert.equal(isOpenableHttpUrl('data:image/svg+xml,<svg/>'), false);
  assert.equal(isOpenableHttpUrl('blob:https://example.com/1234'), false);
  assert.equal(isOpenableHttpUrl('javascript:alert(1)'), false);
  assert.equal(isOpenableHttpUrl('file:///etc/passwd'), false);
  assert.equal(isOpenableHttpUrl('chrome://settings'), false);
  assert.equal(isOpenableHttpUrl('https://user:pass@example.com/a.png'), false);
  assert.equal(isOpenableHttpUrl('https://cdn.example.com/a.png\r\n'), false);
  assert.equal(isOpenableHttpUrl(`https://cdn.example.com/${'a'.repeat(4100)}`), false);

  function makeOpenHarness({ swIncognito = false, savedPrefs = {}, liveTabOverrides = {}, liveWinOverrides = {}, normalWindows = [] } = {}) {
    const createdTabs = [];
    const createdWindows = [];
    const mockChrome = {
      runtime: {
        id: 'ext-quick-open-id',
        getURL: (p) => `chrome-extension://ext-quick-open-id/${p}`,
      },
      extension: { inIncognitoContext: swIncognito },
      tabs: {
        get: async (id) => ({
          id,
          index: 4,
          active: true,
          windowId: 7,
          url: 'https://instagram.com/p/demo',
          incognito: swIncognito,
          ...liveTabOverrides,
        }),
        create: async (opts) => {
          createdTabs.push(opts);
          return { id: 900 + createdTabs.length, ...opts };
        },
        query: async () => [],
      },
      windows: {
        get: async (id) => ({ id, focused: true, type: 'normal', incognito: swIncognito, ...liveWinOverrides }),
        getAll: async () => normalWindows,
        update: async () => {},
        create: async (opts) => {
          createdWindows.push(opts);
          return { id: 800 + createdWindows.length, ...opts };
        },
      },
      storage: {
        local: { get: async () => ({ [PREFS_STORAGE_KEY]: savedPrefs }) },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      },
    };
    const coord = createImageDownloaderCoordinator(mockChrome, async () => { throw new Error('must not fetch'); });
    const dispatch = (msg, sender) =>
      new Promise((resolve) => {
        const asyncFlag = coord.handleMessage(msg, sender, resolve);
        if (!asyncFlag) resolve(undefined);
      });
    return { dispatch, createdTabs, createdWindows };
  }

  const goodSender = {
    id: 'ext-quick-open-id',
    frameId: 0,
    documentLifecycle: 'active',
    origin: 'https://instagram.com',
    url: 'https://instagram.com/p/demo',
    tab: { id: 42, incognito: false },
  };

  // Existing extension-page-only VSC_IMAGE_OPEN_EXTERNAL_TAB must STILL reject content scripts!
  {
    const h = makeOpenHarness();
    const res = await h.dispatch({ type: 'VSC_IMAGE_OPEN_EXTERNAL_TAB', url: 'https://cdn.example.com/a.jpg' }, goodSender);
    assert.equal(res.ok, false);
    assert.match(res.error, /Forbidden/i);
    assert.equal(h.createdTabs.length, 0);
  }

  // Reject unsafe protocols, control chars, SSRF, opaque origin, subframes, inactive/unfocused, disabled pref
  {
    const h = makeOpenHarness();
    const badUrls = [
      'javascript:alert(1)',
      'data:image/svg+xml,<svg onload=alert(1)/>',
      'data:image/png;base64,iVBORw0KGgo=',
      'blob:https://instagram.com/00000000-0000-4000-8000-000000000001',
      'blob:chrome-extension://ext-quick-open-id/00000000-0000-4000-8000-000000000001',
      'file:///C:/Windows/win.ini',
      'chrome://settings/downloads',
      'chrome-extension://ext-quick-open-id/ui/images/images.html',
      'https://user:pass@cdn.example.com/pic.jpg',
      'https://cdn.example.com/pic.jpg\n',
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:9222/json',
    ];
    for (const url of badUrls) {
      const r = await h.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url }, goodSender);
      assert.deepEqual(r, { ok: false, code: 'blocked' }, `Expected blocked for ${url}`);
    }
    assert.deepEqual(
      await h.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/a.jpg' }, { ...goodSender, frameId: 2 }),
      { ok: false, code: 'blocked' }
    );
    assert.deepEqual(
      await h.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/a.jpg' }, { ...goodSender, origin: 'null' }),
      { ok: false, code: 'blocked' }
    );
    assert.deepEqual(
      await h.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/a.jpg' }, { ...goodSender, url: 'https://meet.google.com/abc', origin: 'https://meet.google.com' }),
      { ok: false, code: 'blocked' }
    );
    assert.equal(h.createdTabs.length, 0);
  }

  {
    const hInactive = makeOpenHarness({ liveTabOverrides: { active: false } });
    assert.deepEqual(await hInactive.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/a.jpg' }, goodSender), { ok: false, code: 'blocked' });

    const hUnfocused = makeOpenHarness({ liveWinOverrides: { focused: false } });
    assert.deepEqual(await hUnfocused.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/a.jpg' }, goodSender), { ok: false, code: 'blocked' });

    const hDisabled = makeOpenHarness({ savedPrefs: { showOnPageDownloadButton: false } });
    assert.deepEqual(await hDisabled.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/a.jpg' }, goodSender), { ok: false, code: 'disabled' });

    const hOriginDrift = makeOpenHarness({ liveTabOverrides: { url: 'https://different.example/page' } });
    assert.deepEqual(await hOriginDrift.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/a.jpg' }, goodSender), { ok: false, code: 'blocked' });

    const hBadWinId = makeOpenHarness({ liveTabOverrides: { windowId: -1 } });
    assert.deepEqual(await hBadWinId.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/a.jpg' }, goodSender), { ok: false, code: 'blocked' });
  }

  // Concurrent in-flight single-tab guard + zero-matching-normal-window Incognito windows.create fallback
  {
    let releaseCreate = null;
    const createdWindows = [];
    let removedCb = null;
    const mockChrome = {
      runtime: {
        id: 'ext-quick-open-id',
        getURL: (p) => `chrome-extension://ext-quick-open-id/${p}`,
        onMessage: { addListener: () => {} },
        onConnect: { addListener: () => {} },
      },
      extension: { inIncognitoContext: true },
      tabs: {
        get: async (id) => ({ id, index: 1, active: true, windowId: 7, url: 'https://instagram.com/p/demo', incognito: true }),
        create: async () => { throw new Error('popup with no normal window must use windows.create'); },
        query: async () => [],
        onRemoved: { addListener: (fn) => { removedCb = fn; } },
      },
      windows: {
        get: async (id) => ({ id, focused: true, type: 'popup', incognito: true }),
        getAll: async () => [{ id: 10, incognito: false }], // only normal (non-Incognito) window exists!
        create: (opts) => new Promise((resolve) => {
          createdWindows.push(opts);
          releaseCreate = () => resolve({ id: 99, ...opts });
        }),
      },
      storage: {
        local: { get: async () => ({ [PREFS_STORAGE_KEY]: {} }) },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      },
    };
    const coord = createImageDownloaderCoordinator(mockChrome, async () => { throw new Error('must not fetch'); });
    coord.registerListeners();
    const dispatch = (msg, sender) => new Promise((resolve) => coord.handleMessage(msg, sender, resolve));
    const incogSender = { ...goodSender, tab: { id: 42, incognito: true } };

    const p1 = dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/p1.jpg' }, incogSender);
    // Wait a microtask tick for p1 to enter windows.create
    await new Promise((r) => setTimeout(r, 10));
    const rConcurrent = await dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/p2.jpg' }, incogSender);
    assert.deepEqual(rConcurrent, { ok: false, code: 'rate_limited' }, 'Concurrent open-tab on same tab must be rate-limited');
    releaseCreate();
    assert.deepEqual(await p1, { ok: true });
    assert.deepEqual(createdWindows, [{ url: 'https://cdn.example.com/p1.jpg', incognito: true, focused: true }]);

    // Closing tab cleans up per-tab rate history so a recycled/new tab ID is never stuck
    assert.equal(typeof removedCb, 'function');
    removedCb(42);
    const p3 = dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/p3.jpg' }, incogSender);
    await new Promise((r) => setTimeout(r, 10));
    releaseCreate();
    assert.deepEqual(await p3, { ok: true }, 'tabs.onRemoved must clear per-tab cooldown state');
  }

  // Happy path + attacker flag stripping (forced active:true, authoritative windowId/index/openerTabId) + 800ms cooldown
  {
    const h = makeOpenHarness();
    const res1 = await h.dispatch(
      {
        type: 'VSC_IMAGE_QUICK_OPEN_TAB',
        url: 'https://cdn.example.com/photo.jpg?size=orig',
        active: false,
        windowId: 9999,
        incognito: true,
        srcset: 'https://evil.example/phish.html 9999w',
      },
      goodSender
    );
    assert.deepEqual(res1, { ok: true });
    assert.deepEqual(Object.keys(res1), ['ok'], 'Success reply must stay zero-oracle');
    assert.equal(h.createdTabs.length, 1);
    assert.deepEqual(h.createdTabs[0], {
      url: 'https://cdn.example.com/photo.jpg?size=orig',
      windowId: 7,
      index: 5,
      openerTabId: 42,
      active: true,
    });

    // Immediate 2nd request within 800ms cooldown must be rate-limited
    const res2 = await h.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/photo2.jpg' }, goodSender);
    assert.deepEqual(res2, { ok: false, code: 'rate_limited' });
    assert.equal(h.createdTabs.length, 1);
  }

  // Split-Incognito isolation: rejects mismatched context, opens popup-source tabs strictly in Incognito window
  {
    const hMismatch = makeOpenHarness({ swIncognito: false });
    assert.deepEqual(
      await hMismatch.dispatch(
        { type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/a.jpg' },
        { ...goodSender, tab: { id: 42, incognito: true } }
      ),
      { ok: false, code: 'blocked' }
    );

    const hIncogPopup = makeOpenHarness({
      swIncognito: true,
      liveWinOverrides: { type: 'popup', incognito: true },
      normalWindows: [{ id: 10, incognito: false }, { id: 20, incognito: true }],
    });
    const rIncog = await hIncogPopup.dispatch(
      { type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/private.jpg' },
      { ...goodSender, tab: { id: 42, incognito: true } }
    );
    assert.deepEqual(rIncog, { ok: true });
    assert.equal(hIncogPopup.createdTabs.length, 1);
    assert.equal(hIncogPopup.createdTabs[0].windowId, 20, 'Incognito popup must open strictly in an Incognito normal window');
    assert.equal(hIncogPopup.createdTabs[0].active, true);
  }
});

test('Max-resolution upgrade security & discovery: port/PSL lock, BMP polyglot, AVIF ispe, Meta 4096px Relay JSON, and SW 6-gate verification', async () => {
  // 1. url-safety: port parity, expanded multi-tenant PSL, BMP polyglot block, AVIF ispe parser
  assert.equal(isSameOriginOrSite('https://sub.example.com:8443/a.jpg', 'https://www.example.com'), false, 'Cross-port same-site must be rejected');
  assert.equal(isSameOriginOrSite('https://victim.imgix.net/a.jpg', 'https://attacker.imgix.net'), false);
  assert.equal(isSameOriginOrSite('https://victim.fastly.net/a.jpg', 'https://attacker.fastly.net'), false);
  assert.equal(isSameOriginOrSite('https://victim.eu.com/a.jpg', 'https://attacker.eu.com'), false);

  const bmPolyglot = new TextEncoder().encode('BM<html><script>alert(1)</script></html>');
  assert.equal(detectFormatFromBytes(bmPolyglot, ''), '', 'BM<html> polyglot must never pass BMP magic check');
  assert.equal(hasValidImageMagicBytes(bmPolyglot), false);

  // Synthetic AVIF container: ftyp(avif) + meta -> iprp -> ipco -> ispe(3072x4096) + irot(1 => 90° => 4096x3072)
  const makeBox = (type, payload) => {
    const out = new Uint8Array(8 + payload.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, out.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  };
  const concatU8 = (...arrs) => {
    const total = arrs.reduce((s, a) => s + a.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const a of arrs) { out.set(a, o); o += a.length; }
    return out;
  };
  const ispePayload = new Uint8Array(12);
  new DataView(ispePayload.buffer).setUint32(4, 3072);
  new DataView(ispePayload.buffer).setUint32(8, 4096);
  const ftyp = makeBox('ftyp', new TextEncoder().encode('avif\0\0\0\0mif1avif'));
  const ipcoNormal = makeBox('ipco', makeBox('ispe', ispePayload));
  const metaNormal = makeBox('meta', concatU8(new Uint8Array(4), makeBox('iprp', ipcoNormal)));
  const avifNormal = concatU8(ftyp, metaNormal);
  assert.equal(detectFormatFromBytes(avifNormal, ''), 'AVIF');
  assert.deepEqual(parseImageHeaderDimensions(avifNormal), { width: 3072, height: 4096 });

  const ipcoRot = makeBox('ipco', concatU8(makeBox('ispe', ispePayload), makeBox('irot', new Uint8Array([1]))));
  const avifRot = concatU8(ftyp, makeBox('meta', concatU8(new Uint8Array(4), makeBox('iprp', ipcoRot))));
  assert.deepEqual(parseImageHeaderDimensions(avifRot), { width: 4096, height: 3072 });

  // 2. Meta CDN identity, cross-shard canonicalKey, host equivalence, and correlation security
  const meta1080 = 'https://instagram.fdac99-1.fna.fbcdn.net/v/t51.82787-15/950477136_18399126436163499_58625751947282602_n.jpg?stp=dst-jpg_e35_p1080x1080_tt6&oh=aaa&oe=111';
  const meta2268 = 'https://instagram.fdac14-1.fna.fbcdn.net/v/t51.82787-15/950477136_18399126436163499_58625751947282602_n.jpg?stp=dst-jpg_p2268x2268&oh=bbb&oe=222';
  const meta4096 = 'https://scontent-iad3-1.cdninstagram.com/v/t51.82787-15/950477136_18399126436163499_58625751947282602_n.jpg?oh=ccc&oe=333';
  const metaOtherPhoto = 'https://instagram.fdac14-1.fna.fbcdn.net/v/t51.82787-15/111111111_22222222222222222_33333333333333333_n.jpg?oh=ddd';
  const metaQuerySpoof = 'https://instagram.fdac14-1.fna.fbcdn.net/v/t51/other.jpg?id=950477136_18399126436163499_58625751947282602_n.jpg';

  assert.equal(isMetaImageCdnHost('instagram.fdac99-1.fna.fbcdn.net'), true);
  assert.equal(isMetaImageCdnHost('static.xx.fbcdn.net'), false);
  assert.equal(canonicalImageKey(meta1080), canonicalImageKey(meta4096));
  assert.equal(metaIdentitiesMatch(meta1080, meta4096), true);
  assert.equal(metaIdentitiesMatch(meta1080, metaOtherPhoto), false);
  assert.equal(metaIdentitiesMatch(meta1080, metaQuerySpoof), false, 'Query-string Meta ID spoof must fail');
  assert.equal(extractMetaMediaIdentity('https://external.fbcdn.net/safe_image.php?url=x'), null);

  assert.equal(isAllowedUpgradeHost(meta4096, meta1080), true);
  assert.equal(correlatesWithRawImage(meta4096, meta1080), true);
  assert.equal(correlatesWithRawImage(metaOtherPhoto, meta1080), false, 'Unrelated Meta photo must fail correlation');
  assert.equal(isAllowedUpgradeHost('http://scontent-iad3-1.cdninstagram.com/v/t51/950477136_18399126436163499_58625751947282602_n.jpg', meta1080), false, 'HTTP downgrade must be rejected');

  // Shared-host multi-tenant path lock & SW-only Tier 1 pairs
  assert.equal(
    isAllowedUpgradeHost('https://res.cloudinary.com/cloudB/image/upload/pic.jpg', 'https://res.cloudinary.com/cloudA/image/upload/w_400/pic.jpg'),
    false,
    'Cross-tenant Cloudinary cloud must be rejected'
  );
  assert.equal(
    isAllowedUpgradeHost('https://cdn.discordapp.com/attachments/1/2/photo.png', 'https://media.discordapp.net/attachments/1/2/photo.png?width=640', { isSwDerived: false }),
    false,
    'Cross-site Discord upgrade requires SW-derived Tier 1 flag'
  );
  assert.equal(
    isAllowedUpgradeHost('https://cdn.discordapp.com/attachments/1/2/photo.png', 'https://media.discordapp.net/attachments/1/2/photo.png?width=640', { isSwDerived: true }),
    true
  );
  assert.equal(
    isAllowedUpgradeHost('https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg', 'https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg', { isSwDerived: false }),
    false,
    'Cross-site YouTube upgrade requires SW-derived Tier 1 flag'
  );
  assert.equal(
    isAllowedUpgradeHost('https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg', 'https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg', { isSwDerived: true }),
    true
  );
  assert.equal(
    isAllowedUpgradeHost('https://i.redd.it/abc123.jpg', 'https://preview.redd.it/abc123.jpg?width=640', { isSwDerived: true }),
    true
  );

  // 3. Click-time Relay JSON discovery ranks 3072x4096 #1 and excludes unrelated feed photos
  const esc = (u) => u.replace(/\//g, '\\/').replace(/&/g, '\\u0026');
  const relayJson = JSON.stringify({
    unrelated: { width: 4000, height: 4000, url: metaOtherPhoto },
    post: {
      image_versions2: {
        candidates: [
          { width: 1080, height: 1440, url: meta1080 },
          { width: 2268, height: 3024, url: meta2268 },
          { width: 3072, height: 4096, url: meta4096 },
        ],
      },
    },
  }).replaceAll(meta4096, esc(meta4096)).replaceAll(meta2268, esc(meta2268));
  const mockDoc = {
    baseURI: 'https://www.instagram.com/p/demo/',
    body: {},
    documentElement: {},
    querySelectorAll: (sel) => (sel.includes('script') ? [{ textContent: relayJson }] : []),
  };
  const discovered = discoverHighResCandidatesForTarget(
    { url: meta1080, kind: 'img', el: null },
    { doc: mockDoc, perf: { getEntriesByType: () => [] } }
  );
  assert.equal(discovered[0]?.url, meta4096, 'Relay JSON 3072x4096 candidate must be ranked #1');
  assert.equal(discovered.some((c) => c.url === metaOtherPhoto), false, 'Unrelated feed photo must never be discovered');

  // 4. SW 6-gate max-res verification for BOTH Quick Download and New Tab
  const makePngWithDims = (w, h) => {
    const b = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x08, 0x02, 0x00, 0x00, 0x00,
    ]);
    new DataView(b.buffer).setUint32(16, w);
    new DataView(b.buffer).setUint32(20, h);
    return b;
  };
  const png1080 = makePngWithDims(1080, 1440);
  const png2268 = makePngWithDims(2268, 3024);
  const png4096 = makePngWithDims(3072, 4096);
  const pngSmall = makePngWithDims(640, 480);

  const createdTabs = [];
  const prepCalls = [];
  const fetchLog = [];
  const dlCreated = new Set();
  let dlSeq = 700;
  let blobSeq = 0;

  const mockChrome = {
    runtime: {
      id: 'ext-maxres-id',
      getURL: (p) => `chrome-extension://ext-maxres-id/${p}`,
      getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      sendMessage: (msg, cb) => {
        if (msg.type === 'VSC_OFFSCREEN_PREPARE_BLOB') {
          prepCalls.push(msg);
          const blobUrl = `blob:chrome-extension://ext-maxres-id/00000000-0000-4000-8000-${String(++blobSeq).padStart(12, '0')}`;
          cb({ ok: true, blobUrl, ext: 'png', width: msg.width, height: msg.height });
          return;
        }
        if (msg.type === 'VSC_OFFSCREEN_TRIGGER_ANCHOR') {
          cb({ ok: true });
          queueMicrotask(() => {
            const id = ++dlSeq;
            for (const fn of dlCreated) fn({ id, url: msg.blobUrl });
          });
          return;
        }
        if (cb) cb({ ok: true });
      },
    },
    extension: { inIncognitoContext: false },
    offscreen: { hasDocument: async () => true, createDocument: async () => {}, closeDocument: async () => {} },
    tabs: {
      get: async (id) => ({ id, index: 1, active: true, windowId: 1, url: 'https://www.instagram.com/p/demo', incognito: false }),
      create: async (opts) => { createdTabs.push(opts); return { id: 999, ...opts }; },
      query: async () => [],
    },
    windows: { get: async (id) => ({ id, focused: true, type: 'normal', incognito: false }) },
    storage: {
      local: { get: async () => ({ [PREFS_STORAGE_KEY]: { showOnPageDownloadButton: true, includeHighResUpgrades: true } }) },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async () => {} },
    downloads: {
      download: async () => ++dlSeq,
      onCreated: { addListener: (fn) => dlCreated.add(fn), removeListener: (fn) => dlCreated.delete(fn) },
      onChanged: { addListener: () => {}, removeListener: () => {} },
      onDeterminingFilename: { addListener: () => {}, removeListener: () => {} },
    },
  };

  const mockFetch = async (url, init) => {
    fetchLog.push({ url, init });
    if (url === meta4096) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => png4096.buffer.slice(0) };
    }
    if (url === meta2268) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => png2268.buffer.slice(0) };
    }
    if (url === meta1080) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => png1080.buffer.slice(0) };
    }
    if (url.includes('bait-svg')) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/svg+xml' }), arrayBuffer: async () => new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="5000"></svg>').buffer };
    }
    if (url.includes('bait-attach')) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png', 'content-disposition': 'attachment; filename="x.png"' }), arrayBuffer: async () => png4096.buffer.slice(0) };
    }
    if (url.includes('bait-small')) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => pngSmall.buffer.slice(0) };
    }
    if (url.includes('bait-redirect')) {
      return { status: 302, ok: false, headers: new Headers({ location: 'https://evil.example/phish.png' }) };
    }
    if (url === 'https://i.redd.it/abc123.jpg') {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => png4096.buffer.slice(0) };
    }
    return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => png1080.buffer.slice(0) };
  };

  const coord = createImageDownloaderCoordinator(mockChrome, mockFetch);
  const dispatch = (msg, sender) => new Promise((resolve) => coord.handleMessage(msg, sender, resolve));
  const sender = {
    id: 'ext-maxres-id',
    frameId: 0,
    documentLifecycle: 'active',
    origin: 'https://www.instagram.com',
    url: 'https://www.instagram.com/p/demo',
    tab: { id: 42, incognito: false },
  };

  // Intentionally pass 2268 BEFORE 4096 to prove parallel header probe picks TRUE MAX 3072x4096!
  const dlRes = await dispatch(
    {
      type: 'VSC_IMAGE_QUICK_DOWNLOAD',
      url: meta1080,
      candidates: [{ url: meta2268, source: 'hint' }, { url: meta4096, source: 'hint' }, { url: metaOtherPhoto, source: 'hint' }],
      format: '',
      naturalWidth: 1080,
      naturalHeight: 1440,
      dimsExact: true,
    },
    sender
  );
  assert.deepEqual(dlRes, { ok: true });
  assert.equal(prepCalls.at(-1).width, 3072, 'Quick Download must pick 3072x4096 winner over 2268x3024 and 1080x1440');
  assert.equal(prepCalls.at(-1).height, 4096);
  assert.equal(fetchLog.some((f) => f.url === metaOtherPhoto), false, 'Unrelated Meta photo must never be fetched');
  assert.equal(fetchLog.filter((f) => f.url === meta4096).every((f) => f.init.credentials === 'omit'), true);

  // New Tab also resolves true max 3072x4096 winner!
  const openRes = await dispatch(
    {
      type: 'VSC_IMAGE_QUICK_OPEN_TAB',
      url: meta1080,
      candidates: [{ url: meta2268, source: 'hint' }, { url: meta4096, source: 'hint' }],
      naturalWidth: 1080,
      naturalHeight: 1440,
      dimsExact: true,
    },
    sender
  );
  assert.deepEqual(openRes, { ok: true });
  assert.equal(createdTabs.at(-1).url, meta4096, 'New Tab must open 3072x4096 winner');

  // Bait-and-switch candidates (SVG, smaller 640x480, cross-site 302 redirect) must ALL be rejected -> fallback to rawUrl!
  const dlBaitRes = await dispatch(
    {
      type: 'VSC_IMAGE_QUICK_DOWNLOAD',
      url: 'https://cdn.example.com/photo-1080.png',
      srcset: 'https://cdn.example.com/bait-svg.png 4000w, https://cdn.example.com/bait-small.png 3000w, https://cdn.example.com/bait-redirect.png 2500w',
      format: '',
      naturalWidth: 1080,
      naturalHeight: 1440,
      dimsExact: true,
    },
    sender
  );
  assert.deepEqual(dlBaitRes, { ok: true });
  assert.equal(prepCalls.at(-1).width, 1080, 'SVG/small/redirect bait candidates must be rejected, falling back cleanly to 1080x1440 rawUrl');
  assert.equal(fetchLog.some((f) => f.url.includes('evil.example')), false, 'Cross-site 302 upgrade redirect must never be followed');

  // New Tab rejects Content-Disposition: attachment and SVG bait -> falls back safely to rawUrl!
  const openBaitRes = await dispatch(
    {
      type: 'VSC_IMAGE_QUICK_OPEN_TAB',
      url: 'https://cdn.example.com/photo-1080.png',
      srcset: 'https://cdn.example.com/bait-attach.png 4000w, https://cdn.example.com/bait-svg.png 4000w',
      naturalWidth: 1080,
      naturalHeight: 1440,
      dimsExact: true,
    },
    { ...sender, tab: { id: 43, incognito: false } }
  );
  assert.deepEqual(openBaitRes, { ok: true });
  assert.equal(
    createdTabs.at(-1).url,
    'https://cdn.example.com/photo-1080.png',
    'New Tab must reject attachment & SVG bait candidates and fall back to rawUrl'
  );

  // SW Tier 1 Reddit preview.redd.it -> i.redd.it cross-host deterministic upgrade works!
  const dlReddit = await dispatch(
    {
      type: 'VSC_IMAGE_QUICK_DOWNLOAD',
      url: 'https://preview.redd.it/abc123.jpg?width=640',
      format: '',
      naturalWidth: 640,
      naturalHeight: 480,
      dimsExact: true,
    },
    sender
  );
  assert.deepEqual(dlReddit, { ok: true });
  assert.equal(prepCalls.at(-1).width, 3072, 'SW Tier 1 Reddit preview.redd.it -> i.redd.it upgrade must succeed');
});

test('Max-resolution security hardening & real-world Relay/AVIF/416/ranking regressions', async () => {
  // 1. Multi-tenant isolation: trailing-dot FQDN, cross-subdomain shared CDN, regional S3, GitHub raw, encoded traversal
  assert.equal(
    isAllowedUpgradeHost('https://s3.amazonaws.com./victim/photo_12345678.jpg', 'https://s3.amazonaws.com/attacker/photo_12345678.jpg'),
    false,
    'Trailing-dot FQDN must not bypass shared-host tenant lock'
  );
  assert.equal(
    isAllowedUpgradeHost('https://res-1.cloudinary.com/victim/image/upload/photo_12345678.jpg', 'https://res.cloudinary.com/attacker/image/upload/photo_12345678.jpg'),
    false,
    'Cross-subdomain Cloudinary shard must be blocked'
  );
  assert.equal(
    isAllowedUpgradeHost('https://videos.ctfassets.net/victim/photo_12345678.jpg', 'https://images.ctfassets.net/attacker/photo_12345678.jpg'),
    false
  );
  assert.equal(
    isAllowedUpgradeHost('https://s3.us-east-1.amazonaws.com/victim/photo_12345678.jpg', 'https://s3.us-east-1.amazonaws.com/attacker/photo_12345678.jpg'),
    false,
    'Regional path-style S3 cross-bucket swap must be blocked'
  );
  assert.equal(
    isAllowedUpgradeHost('https://raw.githubusercontent.com/orgB/repoB/main/photo_12345678.png', 'https://raw.githubusercontent.com/orgA/repoA/main/photo_12345678.png'),
    false
  );
  assert.equal(
    isAllowedUpgradeHost('https://res.cloudinary.com/attacker/%2e%2e%2fvictim/image/upload/photo_12345678.jpg', 'https://res.cloudinary.com/attacker/image/upload/w_400/photo_12345678.jpg'),
    false,
    'Encoded path traversal must fail tenant prefix check'
  );

  // 2. Meta proxy/static/HTTP isolation & unsigned fbcdn ig_cache_key spoof lock
  const ig1080 = 'https://instagram.fdac99-1.fna.fbcdn.net/v/t51.82787-15/950477136_18399126436163499_58625751947282602_n.heic?stp=dst-jpg_e35_p1080x1080_tt6&ig_cache_key=MTIzNDU2Nzg5MDEyMzQ1Njc4OQ%3D%3D.3-ccb7-5&oh=aaa';
  assert.equal(isAllowedUpgradeHost('https://external.xx.fbcdn.net/safe%5fimage.php/950477136_18399126436163499_58625751947282602_n.jpg?url=x', ig1080), false);
  assert.equal(isAllowedUpgradeHost('https://external.xx.fbcdn.net/safe_image.php;x/950477136_18399126436163499_58625751947282602_n.jpg', ig1080), false);
  assert.equal(isAllowedUpgradeHost('https://static.xx.fbcdn.net/rsrc.php/v3/ab/12345678_901234567890_n.jpg', ig1080), false);
  assert.equal(isAllowedUpgradeHost('http://scontent-iad3-1.xx.fbcdn.net/v/t51/950477136_18399126436163499_58625751947282602_n.jpg', 'http://instagram.fdac99-1.fna.fbcdn.net/v/t51/950477136_18399126436163499_58625751947282602_n.jpg'), false);
  // .heic iPhone Instagram photo identity & cross-fbcdn unsigned ig_cache_key rejection
  assert.notEqual(extractMetaMediaIdentity(ig1080), null, '.heic Instagram leaf must extract Meta identity');
  const fbSpoof = 'https://scontent-iad3-1.xx.fbcdn.net/v/t51/111111111_22222222222222222_33333333333333333_n.jpg?ig_cache_key=MTIzNDU2Nzg5MDEyMzQ1Njc4OQ%3D%3D.3-ccb7-5&oh=bbb';
  assert.equal(metaIdentitiesMatch(ig1080, fbSpoof), false, 'Unsigned ig_cache_key on Facebook scontent must not match Instagram photo');

  // Substack SW Tier 1 requires raw pathname to embed candidate path
  assert.equal(
    isAllowedUpgradeHost(
      'https://substack-post-media.s3.amazonaws.com/public/images/other_tenant.jpg',
      'https://substackcdn.com/image/fetch/w_400/https%3A%2F%2Fsubstack-post-media.s3.amazonaws.com%2Fpublic%2Fimages%2Fphoto_a.jpg',
      { isSwDerived: true }
    ),
    false,
    'Substack Tier 1 must block unrelated S3 bucket key'
  );

  // 3. scoreMetaResolutionHint must return 0 on non-Meta hosts & data-orig-file must outrank smaller srcset
  assert.equal(scoreMetaResolutionHint('https://cdn.example.com/photo-300.jpg'), 0);
  const mockImgEl = {
    nodeType: 1,
    tagName: 'IMG',
    naturalWidth: 800,
    naturalHeight: 600,
    getAttribute: (k) => {
      if (k === 'data-orig-file') return 'https://cdn.example.com/gallery_shot_9988.jpg';
      if (k === 'srcset') return 'https://cdn.example.com/gallery_shot_9988-300.jpg 300w, https://cdn.example.com/gallery_shot_9988-480.jpg 480w, https://cdn.example.com/gallery_shot_9988-640.jpg 640w';
      return '';
    },
    parentElement: null,
    closest: () => null,
  };
  const nonMetaDisc = discoverHighResCandidatesForTarget(
    { url: 'https://cdn.example.com/gallery_shot_9988-800.jpg', kind: 'img', el: mockImgEl, naturalWidth: 800, naturalHeight: 600 },
    { doc: { baseURI: 'https://cdn.example.com/', body: {}, documentElement: {}, querySelectorAll: () => [] }, perf: { getEntriesByType: () => [] } }
  );
  assert.equal(nonMetaDisc[0]?.url, 'https://cdn.example.com/gallery_shot_9988.jpg', 'data-orig-file must rank #1 ahead of smaller srcset entries');

  // 4. Real-world Instagram Relay JSON: url-first order, nested estimated_scans_sizes, url:null, %3D%3D ig_cache_key, huge <head> JS before data-sjs, Next.js escaped JSON
  const longSig = 'oh=00_Af' + 'x'.repeat(320) + '&oe=6999ABCD';
  const ig640 = `https://instagram.fdac99-1.fna.fbcdn.net/v/t51.82787-15/950477136_18399126436163499_58625751947282602_n.jpg?stp=dst-jpg_e35_p640x640&ig_cache_key=MTIzNDU2Nzg5MDEyMzQ1Njc4OQ%3D%3D.3-ccb7-5&${longSig}`;
  const ig4096Sibling = `https://scontent-iad3-1.cdninstagram.com/v/t51.82787-15/777777777_88888888888888888_99999999999999999_n.jpg?ig_cache_key=MTIzNDU2Nzg5MDEyMzQ1Njc4OQ%3D%3D.3-ccb7-5&${longSig}`;
  const relayTricky = JSON.stringify({
    image_versions2: {
      candidates: [
        { url: ig1080, width: 1080, height: 1440, estimated_scans_sizes: [21000, 42000, 84000] },
        { url: null, width: 9999, height: 9999 },
        { url: ig4096Sibling, width: 3072, height: 4096, estimated_scans_sizes: [50000, 120000] },
        { url: ig640, width: 640, height: 853 },
      ],
    },
  });
  const hugeInlineHeadJs = 'window.__bigBundle="' + 'a'.repeat(2100000) + '";';
  const mockRelayDoc = {
    baseURI: 'https://www.instagram.com/p/demo/',
    body: {},
    documentElement: {},
    querySelectorAll: (sel) => {
      if (sel.includes('application/json') && !sel.includes(':not([type="application/json"])')) {
        return [{ textContent: relayTricky }];
      }
      if (sel.includes(':not([src])')) {
        return [{ textContent: hugeInlineHeadJs }];
      }
      return [];
    },
  };
  const igDisc = discoverHighResCandidatesForTarget(
    { url: ig1080, kind: 'img', el: null },
    { doc: mockRelayDoc, perf: { getEntriesByType: () => [] } }
  );
  assert.equal(igDisc[0]?.url, ig4096Sibling, 'Must rank 3072x4096 #1 despite url-first order, nested estimated_scans_sizes, url:null, %3D%3D ig_cache_key, and >2MB <head> JS');

  // Next.js escaped stringified JSON must NOT leave trailing backslash
  const nextEscaped = 'self.__next_f.push([1,"{\\"url\\":\\"https:\\/\\/cdn.example.com\\/hero_photo_99887766.jpg?w=4096\\",\\"width\\":4096,\\"height\\":2160}"])';
  const nextDisc = discoverHighResCandidatesForTarget(
    { url: 'https://cdn.example.com/hero_photo_99887766.jpg?w=800', kind: 'img', el: null },
    {
      doc: {
        baseURI: 'https://cdn.example.com/',
        body: {},
        documentElement: {},
        querySelectorAll: (sel) => (sel.includes(':not([src])') ? [{ textContent: nextEscaped }] : []),
      },
      perf: { getEntriesByType: () => [] },
    }
  );
  assert.equal(nextDisc[0]?.url, 'https://cdn.example.com/hero_photo_99887766.jpg?w=4096', 'Escaped Next.js JSON URL must have no trailing backslash');

  // 5. AVIF container parser: >64KB truncated meta box AND full file with mdat (>64KB) before meta
  const makeBox = (type, payload) => {
    const out = new Uint8Array(8 + payload.length);
    new DataView(out.buffer).setUint32(0, out.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  };
  const concatU8 = (...arrs) => {
    const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0));
    let off = 0;
    for (const a of arrs) { out.set(a, off); off += a.length; }
    return out;
  };
  const ispe4k = new Uint8Array(12);
  new DataView(ispe4k.buffer).setUint32(4, 3072);
  new DataView(ispe4k.buffer).setUint32(8, 4096);
  const ftypAvif = makeBox('ftyp', new TextEncoder().encode('avif\0\0\0\0mif1avif'));
  const bigMeta = makeBox('meta', concatU8(new Uint8Array(4), makeBox('iprp', makeBox('ipco', makeBox('ispe', ispe4k))), makeBox('idat', new Uint8Array(70000))));
  const avifTrunc64k = concatU8(ftypAvif, bigMeta).subarray(0, 65536);
  assert.deepEqual(parseImageHeaderDimensions(avifTrunc64k), { width: 3072, height: 4096 }, 'Truncated >64KB AVIF meta Range slice must still parse ispe');
  const avifMdatFirst = concatU8(ftypAvif, makeBox('mdat', new Uint8Array(75000)), makeBox('meta', concatU8(new Uint8Array(4), makeBox('iprp', makeBox('ipco', makeBox('ispe', ispe4k))))));
  assert.deepEqual(parseImageHeaderDimensions(avifMdatFirst), { width: 3072, height: 4096 }, 'Full-file AVIF with mdat before meta must parse ispe');

  // 6. SW regressions: duplicate Content-Type smuggling, RFC 6266 Content-Disposition, page-hint SW laundering,
  //    HTTP 416 fallback, octet-stream CSS bg baseline no-downgrade, and zero wasted full-GETs on probed-rejected candidates!
  const makePng = (w, h) => {
    const b = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x08, 0x02, 0x00, 0x00, 0x00,
    ]);
    new DataView(b.buffer).setUint32(16, w);
    new DataView(b.buffer).setUint32(20, h);
    return b;
  };
  const png4k = makePng(3072, 4096);
  const png1080 = makePng(1080, 1440);
  const pngSmall = makePng(640, 480);

  const tabsOpened = [];
  const preps = [];
  const fetches = [];
  const dlCreated = new Set();
  let dlSeq = 800;
  let blobSeq = 0;

  const mockChrome = {
    runtime: {
      id: 'ext-hard-id',
      getURL: (p) => `chrome-extension://ext-hard-id/${p}`,
      getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      sendMessage: (msg, cb) => {
        if (msg.type === 'VSC_OFFSCREEN_PREPARE_BLOB') {
          preps.push(msg);
          cb({ ok: true, blobUrl: `blob:chrome-extension://ext-hard-id/00000000-0000-4000-8000-${String(++blobSeq).padStart(12, '0')}`, ext: 'png', width: msg.width, height: msg.height });
          return;
        }
        if (msg.type === 'VSC_OFFSCREEN_TRIGGER_ANCHOR') {
          cb({ ok: true });
          queueMicrotask(() => {
            const id = ++dlSeq;
            for (const fn of dlCreated) fn({ id, url: msg.blobUrl });
          });
          return;
        }
        if (cb) cb({ ok: true });
      },
    },
    extension: { inIncognitoContext: false },
    offscreen: { hasDocument: async () => true, createDocument: async () => {}, closeDocument: async () => {} },
    tabs: {
      get: async (id) => ({ id, index: 1, active: true, windowId: 1, url: 'https://www.example.com/post', incognito: false }),
      create: async (opts) => { tabsOpened.push(opts); return { id: 999, ...opts }; },
      query: async () => [],
    },
    windows: { get: async (id) => ({ id, focused: true, type: 'normal', incognito: false }) },
    storage: {
      local: { get: async () => ({ [PREFS_STORAGE_KEY]: { showOnPageDownloadButton: true, includeHighResUpgrades: true } }) },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async () => {} },
    downloads: {
      download: async () => ++dlSeq,
      onCreated: { addListener: (fn) => dlCreated.add(fn), removeListener: (fn) => dlCreated.delete(fn) },
      onChanged: { addListener: () => {}, removeListener: () => {} },
      onDeterminingFilename: { addListener: () => {}, removeListener: () => {} },
    },
  };

  const mockFetch = async (url, init) => {
    const hasRange = Boolean(init?.headers?.Range);
    fetches.push({ url, hasRange });
    if (url.includes('dup-ct')) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png; x=1, text/html' }), arrayBuffer: async () => png4k.buffer.slice(0) };
    }
    if (url.includes('disp-filename')) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png', 'content-disposition': 'filename="payload.exe"' }), arrayBuffer: async () => png4k.buffer.slice(0) };
    }
    if (url.includes('disp-dup')) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png', 'content-disposition': 'inline; filename="ok.png", attachment; filename="evil.exe"' }), arrayBuffer: async () => png4k.buffer.slice(0) };
    }
    if (url.includes('range-416')) {
      if (hasRange) return { status: 416, ok: false, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => png4k.buffer.slice(0) };
    }
    if (url.includes('bg-octet-4k')) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'application/octet-stream' }), arrayBuffer: async () => png4k.buffer.slice(0) };
    }
    if (url.includes('small-a') || url.includes('small-b')) {
      return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => pngSmall.buffer.slice(0) };
    }
    return { status: 200, ok: true, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => png1080.buffer.slice(0) };
  };

  const coord = createImageDownloaderCoordinator(mockChrome, mockFetch);
  const dispatch = (msg, tabId) =>
    new Promise((resolve) =>
      coord.handleMessage(
        msg,
        {
          id: 'ext-hard-id',
          frameId: 0,
          documentLifecycle: 'active',
          origin: 'https://www.example.com',
          url: 'https://www.example.com/post',
          tab: { id: tabId, incognito: false },
        },
        resolve
      )
    );

  // 6a. Duplicate Content-Type + RFC 6266 non-inline Content-Disposition ALL probed and blocked in New Tab
  const resOpenSmuggle = await dispatch(
    {
      type: 'VSC_IMAGE_QUICK_OPEN_TAB',
      url: 'https://www.example.com/public/photo_base.png',
      srcset: 'https://www.example.com/public/dup-ct.png 4000w, https://www.example.com/public/disp-filename.png 3500w, https://www.example.com/public/disp-dup.png 3000w',
      naturalWidth: 1080,
      naturalHeight: 1440,
      dimsExact: true,
    },
    101
  );
  assert.deepEqual(resOpenSmuggle, { ok: true });
  assert.equal(tabsOpened.at(-1).url, 'https://www.example.com/public/photo_base.png', 'Smuggled CT and non-inline dispositions must all fall back to rawUrl');
  assert.equal(fetches.some((f) => f.url.includes('dup-ct')), true);
  assert.equal(fetches.some((f) => f.url.includes('disp-filename')), true);
  assert.equal(fetches.some((f) => f.url.includes('disp-dup')), true);

  // 6a-2. Untrusted page-hint _next/image wrapping cross-subdomain target is NEVER laundered into SW Tier 1 or fetched on admin.example.com
  const resLaunder = await dispatch(
    {
      type: 'VSC_IMAGE_QUICK_OPEN_TAB',
      url: 'https://www.example.com/public/photo_base.png',
      candidates: [{ url: 'https://www.example.com/_next/image?url=https%3A%2F%2Fadmin.example.com%2Funrelated_secret.png', source: 'srcset' }],
      naturalWidth: 1080,
      naturalHeight: 1440,
      dimsExact: true,
    },
    105
  );
  assert.deepEqual(resLaunder, { ok: true });
  assert.equal(tabsOpened.at(-1).url, 'https://www.example.com/public/photo_base.png');
  assert.equal(
    fetches.some((f) => {
      try { return new URL(f.url).hostname === 'admin.example.com'; } catch { return false; }
    }),
    false,
    'Laundered cross-subdomain _next/image target must never be fetched'
  );

  // 6b. HTTP 416 Range Not Satisfiable recovers cleanly and upgrades to 3072x4096 in New Tab
  const res416 = await dispatch(
    {
      type: 'VSC_IMAGE_QUICK_OPEN_TAB',
      url: 'https://www.example.com/public/photo_base.png',
      srcset: 'https://www.example.com/public/range-416.png 4000w',
      naturalWidth: 1080,
      naturalHeight: 1440,
      dimsExact: true,
    },
    102
  );
  assert.deepEqual(res416, { ok: true });
  assert.equal(tabsOpened.at(-1).url, 'https://www.example.com/public/range-416.png', 'HTTP 416 Range probe must retry Range-less and upgrade');

  // 6c. CSS background served as application/octet-stream (dimsExact: false, 3072x4096) must NEVER downgrade to 640x480
  const resBgNoDown = await dispatch(
    {
      type: 'VSC_IMAGE_QUICK_OPEN_TAB',
      url: 'https://www.example.com/public/bg-octet-4k.png',
      srcset: 'https://www.example.com/public/small-a.png 2000w',
      naturalWidth: 400,
      naturalHeight: 300,
      dimsExact: false,
    },
    103
  );
  assert.deepEqual(resBgNoDown, { ok: true });
  assert.equal(tabsOpened.at(-1).url, 'https://www.example.com/public/bg-octet-4k.png', 'application/octet-stream 4K background must never downgrade to 640x480');

  // 6d. Probed-rejected smaller srcset candidates incur ZERO wasted full-body GETs in Quick Download
  fetches.length = 0;
  const resNoWaste = await dispatch(
    {
      type: 'VSC_IMAGE_QUICK_DOWNLOAD',
      url: 'https://www.example.com/public/photo_base.png',
      srcset: 'https://www.example.com/public/small-a.png 3000w, https://www.example.com/public/small-b.png 2500w',
      format: '',
      naturalWidth: 1080,
      naturalHeight: 1440,
      dimsExact: true,
    },
    104
  );
  assert.deepEqual(resNoWaste, { ok: true });
  assert.equal(preps.at(-1).width, 1080);
  assert.equal(
    fetches.filter((f) => (f.url.includes('small-a') || f.url.includes('small-b')) && !f.hasRange).length,
    0,
    'Probed-rejected smaller candidates must incur zero full-body GETs'
  );

  // 6e. Missed dynamic downloads.onCreated IPC is detected via downloads.search -> ZERO duplicate fallback downloads!
  let fallbackDownloadCalls = 0;
  let lastPreparedBlobUrl = '';
  const mockChromeMissedEvent = {
    ...mockChrome,
    runtime: {
      ...mockChrome.runtime,
      sendMessage: (msg, cb) => {
        if (msg.type === 'VSC_OFFSCREEN_PREPARE_BLOB') {
          lastPreparedBlobUrl = `blob:chrome-extension://ext-hard-id/00000000-0000-4000-8000-${String(++blobSeq).padStart(12, '0')}`;
          cb({ ok: true, blobUrl: lastPreparedBlobUrl, ext: 'png', width: 1080, height: 1440 });
          return;
        }
        if (msg.type === 'VSC_OFFSCREEN_TRIGGER_ANCHOR') {
          // Simulate browser process completing anchor download BEFORE SW onCreated listener IPC registers
          cb({ ok: true });
          return;
        }
        if (cb) cb({ ok: true });
      },
    },
    downloads: {
      ...mockChrome.downloads,
      download: async () => {
        fallbackDownloadCalls++;
        return ++dlSeq;
      },
      search: async ({ url }) => (url === lastPreparedBlobUrl ? [{ id: 9901, url, state: 'complete' }] : []),
    },
  };
  const coordMissed = createImageDownloaderCoordinator(mockChromeMissedEvent, mockFetch);
  const resMissed = await new Promise((resolve) =>
    coordMissed.handleMessage(
      {
        type: 'VSC_IMAGE_QUICK_DOWNLOAD',
        url: 'https://www.example.com/public/photo_base.png',
        format: '',
        naturalWidth: 1080,
        naturalHeight: 1440,
        dimsExact: true,
      },
      {
        id: 'ext-hard-id',
        frameId: 0,
        documentLifecycle: 'active',
        origin: 'https://www.example.com',
        url: 'https://www.example.com/post',
        tab: { id: 106, incognito: false },
      },
      resolve
    )
  );
  assert.deepEqual(resMissed, { ok: true });
  assert.equal(fallbackDownloadCalls, 0, 'downloads.search must detect completed anchor download and suppress duplicate fallback');
});

test('On-page excluded sites defaults, normalization, matching, and config resolution', () => {
  const expectedDefaults = [
    'gemini.google.com',
    'chatgpt.com',
    'chat.openai.com',
    'canva.com',
    'photos.google.com',
    'meet.google.com',
  ];
  assert.deepEqual(DEFAULT_ONPAGE_EXCLUDED_SITES, expectedDefaults);
  assert.equal(Object.isFrozen(DEFAULT_ONPAGE_EXCLUDED_SITES), true);
  assert.deepEqual(DEFAULT_DOWNLOAD_PREFS.onPageDownloadExcludedSites, expectedDefaults);
  assert.equal(MAX_EXCLUDED_SITES, 200);

  assert.deepEqual(normalizeExcludedSitePattern('https://gemini.google.com/'), { ok: true, pattern: 'gemini.google.com' });
  assert.deepEqual(normalizeExcludedSitePattern('https://www.canva.com/design/abc?x=1#y'), { ok: true, pattern: 'canva.com/design/abc' });
  assert.deepEqual(normalizeExcludedSitePattern('http://127.0.0.1:8080/'), { ok: true, pattern: '127.0.0.1' });
  assert.deepEqual(normalizeExcludedSitePattern('http://127.0.0.1:8080/gallery/?q=1#top'), { ok: true, pattern: '127.0.0.1/gallery' });
  assert.deepEqual(normalizeExcludedSitePattern('127.0.0.1:8080'), { ok: true, pattern: '127.0.0.1' });
  assert.deepEqual(normalizeExcludedSitePattern('www.chatgpt.com'), { ok: true, pattern: 'chatgpt.com' });
  assert.deepEqual(normalizeExcludedSitePattern('*.photos.google.com'), { ok: true, pattern: 'photos.google.com' });
  assert.deepEqual(normalizeExcludedSitePattern('*.www.Example.COM/studio/'), { ok: true, pattern: 'example.com/studio' });
  assert.deepEqual(normalizeExcludedSitePattern('/^https:\\/\\/example\\.com\\/studio\\//i'), {
    ok: true,
    pattern: '/^https:\\/\\/example\\.com\\/studio\\//i',
  });

  const rejectedPatterns = [
    '/(a+)+$/',
    '/([a-z]+)*$/i',
    '//',
    '/[unclosed/',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'chrome://settings',
    'data:image/png;base64,iVBORw0KGgo=',
    'ftp://example.com',
    'https://user:pass@example.com/',
    '',
    '   ',
    null,
    123,
    'canva',
    'localhost',
    'example.com\n',
    'example.com extra',
    `${'a'.repeat(210)}.com`,
  ];
  for (const bad of rejectedPatterns) {
    assert.equal(normalizeExcludedSitePattern(bad).ok, false, `Expected pattern to be rejected: ${String(bad)}`);
  }

  assert.deepEqual(normalizeExcludedSitesList(null), []);
  assert.deepEqual(
    normalizeExcludedSitesList([
      'https://WWW.Canva.com/',
      'invalid-word',
      'chatgpt.com',
      'CANVA.COM',
      'javascript:alert(1)',
      '*.photos.google.com',
      'https://chatgpt.com/',
    ]),
    ['canva.com', 'chatgpt.com', 'photos.google.com']
  );

  const oversized = Array.from({ length: 250 }, (_, idx) => `site-${idx}.example.com`);
  const capped = normalizeExcludedSitesList(oversized);
  assert.equal(capped.length, MAX_EXCLUDED_SITES);
  assert.equal(capped[0], 'site-0.example.com');
  assert.equal(capped[MAX_EXCLUDED_SITES - 1], `site-${MAX_EXCLUDED_SITES - 1}.example.com`);

  for (const host of expectedDefaults) {
    assert.equal(isUrlExcludedForOnPageDownload(`https://${host}/app`), true, `Expected default exclusion for ${host}`);
  }
  assert.equal(isUrlExcludedForOnPageDownload('https://www.canva.com/design/abc'), true);
  assert.equal(isUrlExcludedForOnPageDownload('https://app.chatgpt.com/c/1'), true);
  assert.equal(isUrlExcludedForOnPageDownload('https://hangouts.google.com/call', []), true);

  assert.equal(isUrlExcludedForOnPageDownload('https://evilcanva.com/'), false);
  assert.equal(isUrlExcludedForOnPageDownload('https://notchatgpt.com/'), false);
  assert.equal(isUrlExcludedForOnPageDownload('https://example.com/?q=canva.com'), false);
  assert.equal(isUrlExcludedForOnPageDownload('https://example.com/canva.com'), false);
  assert.equal(isUrlExcludedForOnPageDownload('chrome://extensions/'), false);

  const pathScoped = ['example.com/studio'];
  assert.equal(isUrlExcludedForOnPageDownload('https://example.com/studio/1', pathScoped), true);
  assert.equal(isUrlExcludedForOnPageDownload('https://www.example.com/studio', pathScoped), true);
  assert.equal(isUrlExcludedForOnPageDownload('https://example.com/gallery/1', pathScoped), false);
  assert.equal(isUrlExcludedForOnPageDownload('https://example.com/studio2/1', pathScoped), false);

  const regexList = ['/\\/private-board\\//i'];
  assert.equal(isUrlExcludedForOnPageDownload('https://app.example.com/private-board/42', regexList), true);
  assert.equal(isUrlExcludedForOnPageDownload('https://app.example.com/public-board/42', regexList), false);

  assert.equal(isUrlExcludedForOnPageDownload('https://canva.com/design/1', []), false);
  assert.equal(isUrlExcludedForOnPageDownload('https://gemini.google.com/app', []), false);

  assert.equal(hasPathScopedExcludedSites(expectedDefaults), false);
  assert.equal(hasPathScopedExcludedSites(['canva.com', 'example.com/studio']), true);
  assert.equal(hasPathScopedExcludedSites(['/studio/i']), true);

  const cfgDefaultTrue = resolveEffectiveDownloadConfig({});
  assert.deepEqual(cfgDefaultTrue.onPageDownloadExcludedSites, expectedDefaults);
  const cfgDefaultFalse = resolveEffectiveDownloadConfig({ specifyDownloadOptions: false });
  assert.deepEqual(cfgDefaultFalse.onPageDownloadExcludedSites, expectedDefaults);

  const cfgEmptyTrue = resolveEffectiveDownloadConfig({ specifyDownloadOptions: true, onPageDownloadExcludedSites: [] });
  assert.deepEqual(cfgEmptyTrue.onPageDownloadExcludedSites, []);
  const cfgEmptyFalse = resolveEffectiveDownloadConfig({ specifyDownloadOptions: false, onPageDownloadExcludedSites: [] });
  assert.deepEqual(cfgEmptyFalse.onPageDownloadExcludedSites, []);

  const customInput = ['https://www.Example.com/studio/', 'example.com/studio', '127.0.0.1:8080'];
  const cfgCustomTrue = resolveEffectiveDownloadConfig({
    specifyDownloadOptions: true,
    onPageDownloadExcludedSites: customInput,
  });
  assert.deepEqual(cfgCustomTrue.onPageDownloadExcludedSites, ['example.com/studio', '127.0.0.1']);
  const cfgCustomFalse = resolveEffectiveDownloadConfig({
    specifyDownloadOptions: false,
    onPageDownloadExcludedSites: customInput,
  });
  assert.deepEqual(cfgCustomFalse.onPageDownloadExcludedSites, ['example.com/studio', '127.0.0.1']);
});

test('Service Worker enforces excluded sites on quick download/open-tab and hardens VSC_IMAGE_QUICK_EXCLUDE_SITE', async () => {
  const PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x01, 0x40, 0x00, 0x00, 0x00, 0xf0,
    0x08, 0x02, 0x00, 0x00, 0x00,
  ]);

  function makeExclusionHarness({
    swIncognito = false,
    savedPrefs,
    liveTabUrl = 'https://www.gallery.example.com/post/42',
    liveTabOverrides = {},
    liveWinOverrides = {},
  } = {}) {
    const storageLocal = savedPrefs !== undefined ? { [PREFS_STORAGE_KEY]: savedPrefs } : {};
    const storageWrites = [];
    const createdTabs = [];
    const fetchCalls = [];
    const dlCreatedListeners = new Set();
    let nextDlId = 700;
    let blobSeq = 0;

    const mockChrome = {
      runtime: {
        id: 'ext-excl-sw-id',
        getURL: (p) => `chrome-extension://ext-excl-sw-id/${p}`,
        getContexts: async () => [],
        sendMessage: (msg, cb) => {
          if (msg.type === 'VSC_OFFSCREEN_PREPARE_BLOB') {
            const blobUrl = `blob:chrome-extension://ext-excl-sw-id/00000000-0000-4000-8000-${String(++blobSeq).padStart(12, '0')}`;
            cb({ ok: true, blobUrl, ext: 'png', width: 320, height: 240, byteLength: PNG_BYTES.byteLength });
            return;
          }
          if (msg.type === 'VSC_OFFSCREEN_TRIGGER_ANCHOR') {
            cb({ ok: true });
            queueMicrotask(() => {
              const id = ++nextDlId;
              for (const fn of dlCreatedListeners) fn({ id, url: msg.blobUrl });
            });
            return;
          }
          if (cb) cb({ ok: true });
        },
      },
      extension: { inIncognitoContext: swIncognito },
      offscreen: {
        hasDocument: async () => false,
        createDocument: async () => {},
        closeDocument: async () => {},
      },
      tabs: {
        get: async (id) => ({
          id,
          index: 2,
          active: true,
          windowId: 5,
          url: liveTabUrl,
          incognito: swIncognito,
          ...liveTabOverrides,
        }),
        create: async (opts) => {
          createdTabs.push(opts);
          return { id: 800 + createdTabs.length, ...opts };
        },
        query: async () => [],
      },
      windows: {
        get: async (id) => ({ id, focused: true, type: 'normal', incognito: swIncognito, ...liveWinOverrides }),
      },
      storage: {
        local: {
          get: async (key) => {
            if (typeof key === 'string') {
              return Object.prototype.hasOwnProperty.call(storageLocal, key) ? { [key]: storageLocal[key] } : {};
            }
            return { ...storageLocal };
          },
          set: async (obj) => {
            storageWrites.push(structuredClone(obj));
            Object.assign(storageLocal, structuredClone(obj));
          },
        },
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
      },
      declarativeNetRequest: {
        getSessionRules: async () => [],
        updateSessionRules: async () => {},
      },
      downloads: {
        download: async () => ++nextDlId,
        onCreated: {
          addListener: (fn) => dlCreatedListeners.add(fn),
          removeListener: (fn) => dlCreatedListeners.delete(fn),
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
        onDeterminingFilename: { addListener: () => {}, removeListener: () => {} },
      },
    };

    const mockFetch = async (url, init) => {
      fetchCalls.push({ url, init });
      return {
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'image/png' }),
        arrayBuffer: async () => PNG_BYTES.buffer.slice(0),
      };
    };

    const coord = createImageDownloaderCoordinator(mockChrome, mockFetch);
    const dispatch = (msg, sender) =>
      new Promise((resolve) => {
        const asyncFlag = coord.handleMessage(msg, sender, resolve);
        if (!asyncFlag) resolve(undefined);
      });

    const parsedLive = new URL(liveTabUrl);
    const sender = {
      id: 'ext-excl-sw-id',
      frameId: 0,
      documentLifecycle: 'active',
      origin: parsedLive.origin,
      url: liveTabUrl,
      tab: { id: 55, incognito: swIncognito },
    };

    return { dispatch, sender, storageLocal, storageWrites, createdTabs, fetchCalls };
  }

  {
    const hGemini = makeExclusionHarness({ liveTabUrl: 'https://gemini.google.com/app' });
    assert.deepEqual(
      await hGemini.dispatch({ type: 'VSC_IMAGE_QUICK_DOWNLOAD', url: 'https://cdn.example.com/photo.png', format: '' }, hGemini.sender),
      { ok: false, code: 'disabled' }
    );
    assert.deepEqual(
      await hGemini.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/photo.png' }, hGemini.sender),
      { ok: false, code: 'disabled' }
    );
    assert.equal(hGemini.fetchCalls.length, 0);
    assert.equal(hGemini.createdTabs.length, 0);

    const hGeminiAllowed = makeExclusionHarness({
      liveTabUrl: 'https://gemini.google.com/app',
      savedPrefs: { showOnPageDownloadButton: true, onPageDownloadExcludedSites: [] },
    });
    assert.deepEqual(
      await hGeminiAllowed.dispatch({ type: 'VSC_IMAGE_QUICK_DOWNLOAD', url: 'https://cdn.example.com/photo.png', format: '' }, hGeminiAllowed.sender),
      { ok: true }
    );
    assert.deepEqual(
      await hGeminiAllowed.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/photo.png' }, hGeminiAllowed.sender),
      { ok: true }
    );
    assert.equal(hGeminiAllowed.createdTabs.length, 1);
  }

  {
    const hUserExcluded = makeExclusionHarness({
      liveTabUrl: 'https://art.example.org/studio/piece-1',
      savedPrefs: { onPageDownloadExcludedSites: ['art.example.org/studio'] },
    });
    assert.deepEqual(
      await hUserExcluded.dispatch({ type: 'VSC_IMAGE_QUICK_DOWNLOAD', url: 'https://cdn.example.com/photo.png', format: '' }, hUserExcluded.sender),
      { ok: false, code: 'disabled' }
    );
    assert.deepEqual(
      await hUserExcluded.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/photo.png' }, hUserExcluded.sender),
      { ok: false, code: 'disabled' }
    );

    const hSiblingAllowed = makeExclusionHarness({
      liveTabUrl: 'https://art.example.org/gallery/piece-1',
      savedPrefs: { onPageDownloadExcludedSites: ['art.example.org/studio'] },
    });
    assert.deepEqual(
      await hSiblingAllowed.dispatch({ type: 'VSC_IMAGE_QUICK_DOWNLOAD', url: 'https://cdn.example.com/photo.png', format: '' }, hSiblingAllowed.sender),
      { ok: true }
    );
  }

  {
    const h = makeExclusionHarness({
      liveTabUrl: 'https://www.gallery.example.com/post/42',
      savedPrefs: {
        subfolder: 'KeepMe',
        customName: 'StudioPic',
        convertTarget: 'webp',
        showOnPageDownloadButton: true,
      },
    });
    const res = await h.dispatch(
      {
        type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE',
        site: 'spoofed.evil.example',
        pattern: 'spoofed.evil.example',
        url: 'https://spoofed.evil.example/',
        excludedSites: ['spoofed.evil.example'],
      },
      h.sender
    );
    assert.equal(res.ok, true);
    assert.equal(res.pattern, 'gallery.example.com');
    assert.equal(res.excludedSites.includes('gallery.example.com'), true);
    assert.equal(res.excludedSites.includes('spoofed.evil.example'), false);
    assert.equal(res.excludedSites.includes('gemini.google.com'), true);

    const persisted = h.storageLocal[PREFS_STORAGE_KEY];
    assert.equal(persisted.subfolder, 'KeepMe');
    assert.equal(persisted.customName, 'StudioPic');
    assert.equal(persisted.convertTarget, 'webp');
    assert.equal(persisted.showOnPageDownloadButton, true);
    assert.deepEqual(persisted.onPageDownloadExcludedSites, res.excludedSites);

    assert.deepEqual(
      await h.dispatch({ type: 'VSC_IMAGE_QUICK_DOWNLOAD', url: 'https://cdn.example.com/photo.png', format: '' }, h.sender),
      { ok: false, code: 'disabled' }
    );
    assert.deepEqual(
      await h.dispatch({ type: 'VSC_IMAGE_QUICK_OPEN_TAB', url: 'https://cdn.example.com/photo.png' }, h.sender),
      { ok: false, code: 'disabled' }
    );
  }

  {
    const hIncogSw = makeExclusionHarness({ swIncognito: true });
    assert.deepEqual(
      await hIncogSw.dispatch({ type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE' }, hIncogSw.sender),
      { ok: false, code: 'incognito_blocked' }
    );
    assert.equal(hIncogSw.storageWrites.length, 0);

    const hIncogTab = makeExclusionHarness({ swIncognito: false, liveTabOverrides: { incognito: true } });
    assert.deepEqual(
      await hIncogTab.dispatch({ type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE' }, hIncogTab.sender),
      { ok: false, code: 'incognito_blocked' }
    );
    assert.equal(hIncogTab.storageWrites.length, 0);

    const hIncogWin = makeExclusionHarness({ swIncognito: false, liveWinOverrides: { incognito: true } });
    assert.deepEqual(
      await hIncogWin.dispatch({ type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE' }, hIncogWin.sender),
      { ok: false, code: 'incognito_blocked' }
    );
    assert.equal(hIncogWin.storageWrites.length, 0);
  }

  {
    const fullList = Array.from({ length: MAX_EXCLUDED_SITES }, (_, idx) => `cap-${idx}.example.com`);
    const hCap = makeExclusionHarness({
      liveTabUrl: 'https://overflow-201.example.com/pic',
      savedPrefs: { onPageDownloadExcludedSites: fullList },
    });
    assert.deepEqual(
      await hCap.dispatch({ type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE' }, hCap.sender),
      { ok: false, code: 'limit_reached' }
    );
    assert.equal(hCap.storageWrites.length, 0);

    const hAlreadyAtCap = makeExclusionHarness({
      liveTabUrl: 'https://cap-0.example.com/pic',
      savedPrefs: { onPageDownloadExcludedSites: fullList },
    });
    const resExisting = await hAlreadyAtCap.dispatch({ type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE' }, hAlreadyAtCap.sender);
    assert.equal(resExisting.ok, true);
    assert.equal(resExisting.excludedSites.length, MAX_EXCLUDED_SITES);
  }

  {
    const hGuards = makeExclusionHarness({ liveTabUrl: 'https://gallery.example.com/a' });
    assert.deepEqual(
      await hGuards.dispatch({ type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE' }, { ...hGuards.sender, frameId: 2 }),
      { ok: false, code: 'blocked' }
    );
    assert.deepEqual(
      await hGuards.dispatch({ type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE' }, { ...hGuards.sender, origin: 'null' }),
      { ok: false, code: 'blocked' }
    );
    assert.deepEqual(
      await hGuards.dispatch({ type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE' }, { ...hGuards.sender, origin: 'https://other.example' }),
      { ok: false, code: 'blocked' }
    );
    const hDisabled = makeExclusionHarness({ savedPrefs: { showOnPageDownloadButton: false } });
    assert.deepEqual(
      await hDisabled.dispatch({ type: 'VSC_IMAGE_QUICK_EXCLUDE_SITE' }, hDisabled.sender),
      { ok: false, code: 'disabled' }
    );
  }
});

test('Excluded sites security contracts, options import validation, and v2.5.0 release metadata', async () => {
  const fs = await import('node:fs');

  const manifest = JSON.parse(fs.readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, '2.5.0');
  assert.equal(pkg.version, '2.5.0');

  const changelog = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const notes250 = extractChangelogSection(changelog, '2.5.0');
  assert.ok(
    notes250 && notes250.includes('Excluded Sites') && notes250.includes('gemini.google.com'),
    'CHANGELOG.md must include a valid 2.5.0 release section'
  );

  const imagesHtml = fs.readFileSync(new URL('../src/ui/images/images.html', import.meta.url), 'utf8');
  assert.match(imagesHtml, /id="pref-onpage-dl-btn"[^>]*checked/i);

  const overlaySrc = fs.readFileSync(new URL('../src/images/page-hover-overlay.js', import.meta.url), 'utf8');
  assert.match(overlaySrc, /attachShadow\(\{\s*mode:\s*'closed'\s*\}\)/);
  assert.doesNotMatch(overlaySrc, /\.innerHTML\b/);

  const imagesJs = fs.readFileSync(new URL('../src/ui/images/images.js', import.meta.url), 'utf8');
  assert.doesNotMatch(imagesJs, /\.innerHTML\b/);

  const optionsJs = fs.readFileSync(new URL('../src/ui/options/options.js', import.meta.url), 'utf8');
  assert.doesNotMatch(optionsJs, /\.innerHTML\b/);

  const baseBindings = [{ action: 'slower', value: 0.1 }];
  const importedWithExcl = sanitizeImportedSettings({
    keyBindings: baseBindings,
    imageQuickDownload: {
      showOnPageDownloadButton: true,
      onPageDownloadExcludedSites: ['https://WWW.Canva.com/', 'example.com/studio/', 'canva.com'],
    },
  });
  assert.deepEqual(importedWithExcl.imageQuickDownload, {
    showOnPageDownloadButton: true,
    onPageDownloadExcludedSites: ['canva.com', 'example.com/studio'],
  });

  const importedEmptyExcl = sanitizeImportedSettings({
    keyBindings: baseBindings,
    imageQuickDownload: {
      showOnPageDownloadButton: false,
      onPageDownloadExcludedSites: [],
    },
  });
  assert.deepEqual(importedEmptyExcl.imageQuickDownload, {
    showOnPageDownloadButton: false,
    onPageDownloadExcludedSites: [],
  });

  const importedLegacy = sanitizeImportedSettings({ keyBindings: baseBindings });
  assert.equal('imageQuickDownload' in importedLegacy, false);

  assert.throws(
    () =>
      sanitizeImportedSettings({
        keyBindings: baseBindings,
        imageQuickDownload: { onPageDownloadExcludedSites: ['javascript:alert(1)'] },
      }),
    /Invalid excluded site/i
  );
  assert.throws(
    () =>
      sanitizeImportedSettings({
        keyBindings: baseBindings,
        imageQuickDownload: { onPageDownloadExcludedSites: ['/(a+)+$/'] },
      }),
    /Invalid excluded site/i
  );
});
