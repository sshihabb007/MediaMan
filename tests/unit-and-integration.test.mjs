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
  detectFormatFromBytes,
  hasValidImageMagicBytes,
  sanitizeRelativeDownloadPath,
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
  extractCssUrls,
  buildHighResUpgrades,
  detectImageFormat,
  canonicalImageKey,
  computeSmartAllowedSet,
  matchesResolutionPreset,
  buildSearchMatcher,
  itemMatchesFilters,
  sortImages,
} from '../src/images/image-filters.js';
import {
  isBannedSvgNode,
  sanitizeSvgElement,
  parseSvgPixelDimensions,
} from '../src/images/svg-sanitizer.js';
import {
  FILENAME_MODES,
  computeRegionCropBox,
  shouldConvertItem,
  canPassThroughLosslessly,
  buildOutputFilename,
  buildSubfolderPrefix,
  buildOfflineHtmlBoard,
} from '../src/images/image-pipeline.js';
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
