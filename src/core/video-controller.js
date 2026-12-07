import { formatSpeed } from '../utils/constants.js';
import { ShadowDOMManager } from '../ui/shadow-dom.js';
import { ControlsManager } from '../ui/controls.js';
import { DragHandler } from '../ui/drag-handler.js';
import { SpeedArbitration } from './speed-arbitration.js';
import { computeAnchorCoordinates } from './position.js';
import { siteHandlerManager } from '../site-handlers/index.js';
import { stateManager } from './state-manager.js';
import { logger } from '../utils/logger.js';

// Shared PositionScheduler: 1 ResizeObserver + 1 rAF doing Phase 1 reads -> Phase 2 writes across all controllers
const PositionScheduler = (() => {
  let sharedRo = null;
  let rafId = 0;
  const targetToControllers = new WeakMap();
  const dirtyControllers = new Map(); // Map<VideoController, boolean(resetDrag)>
  const observedRefCount = new Map();
  const viewportControllers = new Set();
  let viewportResizeBound = false;

  const onViewportResize = () => {
    for (const ctrl of viewportControllers) schedule(ctrl, false);
  };

  function observeViewport(ctrl) {
    if (!ctrl || typeof window === 'undefined') return;
    viewportControllers.add(ctrl);
    if (!viewportResizeBound) {
      viewportResizeBound = true;
      window.addEventListener('resize', onViewportResize, { passive: true });
    }
  }

  function unobserveViewport(ctrl) {
    if (!ctrl || !viewportControllers.delete(ctrl)) return;
    if (viewportControllers.size === 0 && viewportResizeBound) {
      viewportResizeBound = false;
      window.removeEventListener('resize', onViewportResize);
    }
  }

  function ensureObserver() {
    if (sharedRo || typeof ResizeObserver !== 'function') return sharedRo;
    sharedRo = new ResizeObserver((entries) => {
      for (let i = 0; i < entries.length; i++) {
        const set = targetToControllers.get(entries[i].target);
        if (!set) continue;
        for (const ctrl of set) schedule(ctrl, false);
      }
    });
    return sharedRo;
  }

  function observeTarget(el, ctrl) {
    if (!el || el.tagName === 'BODY' || el.tagName === 'HTML') return;
    const ro = ensureObserver();
    if (!ro) return;
    let set = targetToControllers.get(el);
    if (!set) {
      set = new Set();
      targetToControllers.set(el, set);
    }
    if (!set.has(ctrl)) {
      set.add(ctrl);
      const prev = observedRefCount.get(el) || 0;
      if (prev === 0) ro.observe(el);
      observedRefCount.set(el, prev + 1);
    }
  }

  function unobserveTarget(el, ctrl) {
    if (!el) return;
    const set = targetToControllers.get(el);
    if (!set || !set.delete(ctrl)) return;
    const next = (observedRefCount.get(el) || 1) - 1;
    if (next <= 0) {
      observedRefCount.delete(el);
      try { sharedRo?.unobserve(el); } catch { /* ignore */ }
      if (observedRefCount.size === 0 && sharedRo) {
        sharedRo.disconnect();
        sharedRo = null;
      }
    } else {
      observedRefCount.set(el, next);
    }
  }

  function flush() {
    rafId = 0;
    if (dirtyControllers.size === 0) return;
    const items = Array.from(dirtyControllers.entries());
    dirtyControllers.clear();

    // Phase 1: Batch ALL layout reads before any style writes
    const targetUrl = typeof location !== 'undefined' ? location.href : '';
    const plans = [];
    for (let i = 0; i < items.length; i++) {
      const [ctrl, resetDrag] = items[i];
      const plan = ctrl._measurePositionPlan(resetDrag, targetUrl);
      if (plan) plans.push(plan);
    }

    // Phase 2: Apply ALL style writes together (zero interleaved forced reflows)
    for (let i = 0; i < plans.length; i++) {
      plans[i].ctrl._applyPositionPlan(plans[i]);
    }
  }

  function schedule(ctrl, resetDrag = false) {
    const prev = dirtyControllers.get(ctrl) || false;
    dirtyControllers.set(ctrl, prev || resetDrag);
    if (!rafId && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(flush);
    } else if (typeof requestAnimationFrame !== 'function') {
      flush();
    }
  }

  function cancel(ctrl) {
    dirtyControllers.delete(ctrl);
  }

  return { observeTarget, unobserveTarget, observeViewport, unobserveViewport, schedule, cancel };
})();

export class VideoController {
  constructor(target, parent, config, actionHandler, shouldStartHidden = false) {
    if (target.vsc) {
      return target.vsc;
    }

    this.video = target;
    this.parent = target.parentElement || parent;
    this.config = config;
    this.actionHandler = actionHandler;
    this.arbitration =
      actionHandler?.eventManager?.arbitration || new SpeedArbitration(config, null);
    this.controlsManager = new ControlsManager(actionHandler, config);
    this.shouldStartHidden = shouldStartHidden;
    this.controllerId = this.generateControllerId(target);

    this.speedBeforeReset = null;
    this.positionBeforeJump = null;
    this.mark = null;
    this._lastCoordsKey = null;
    this._observedParent = null;
    this.handleFullscreenChange = null;

    target.vsc = this;
    stateManager.registerController(this);

    this.initializeSpeed();
    this.div = this.initializeControls();
    this.setupPositionObservers();
    this.setupEventHandlers();
    this.setupMutationObserver();

    logger.info(`VideoController initialized (${this.controllerId})`);
  }

  initializeSpeed() {
    if (this.video.readyState < 1) {
      logger.debug('Deferring initializeSpeed until loadedmetadata');
      this.handleLoadedMetadata = () => {
        this.video.removeEventListener('loadedmetadata', this.handleLoadedMetadata);
        this.handleLoadedMetadata = null;
        this.applyLifecycleSpeed('loadedmetadata');
      };
      this.video.addEventListener('loadedmetadata', this.handleLoadedMetadata);
      return;
    }
    this.applyLifecycleSpeed('initializeSpeed');
  }

  applyLifecycleSpeed(eventType) {
    if (this.video.vsc !== this || !this.actionHandler) return;

    if (eventType === 'initializeSpeed' || eventType === 'loadedmetadata') {
      this.arbitration.classifier?.observeMediaInit(this.video, performance.now());
    }

    const targetSpeed = this.arbitration.lifecycleTarget(this.video);
    if (targetSpeed === null) return;
    if (targetSpeed === this.video.playbackRate) return;

    logger.info(`${eventType}: applying speed ${targetSpeed}`);
    this.actionHandler.writeRate(this.video, targetSpeed);
    this.actionHandler.syncIndicator(this.video, targetSpeed);
  }

  initializeControls() {
    const doc = this.video.ownerDocument;
    const speed = formatSpeed(this.video.playbackRate);
    const wrapper = doc.createElement('vsc-controller');

    const classes = ['vsc-controller'];
    if (!this.video.currentSrc && !this.video.src && this.video.readyState < 2) {
      classes.push('vsc-nosource');
    }
    if (this.config.settings.startHidden || this.shouldStartHidden) {
      classes.push('vsc-hidden');
    }

    wrapper.className = classes.join(' ');
    wrapper.style.cssText = 'z-index: 9999999 !important;';

    const shadow = ShadowDOMManager.createShadowDOM(wrapper, {
      speed,
      opacity: this.config.settings.controllerOpacity,
      buttonSize: this.config.settings.controllerButtonSize,
    });

    this.controlsManager.setupControlEvents(shadow, this.video);
    this.controllerEl = ShadowDOMManager.getController(shadow);
    this.speedIndicator = ShadowDOMManager.getSpeedIndicator(shadow);
    this.div = wrapper;

    this.insertIntoDOM(doc, wrapper);
    this.updatePosition(true, wrapper);

    return wrapper;
  }

  insertIntoDOM(doc, wrapper) {
    const frag = doc.createDocumentFragment();
    frag.appendChild(wrapper);

    const pos = siteHandlerManager.getControllerPosition(this.parent, this.video);
    let anchor = pos?.insertionPoint || this.parent;
    if (!anchor) return;

    if (anchor === doc || anchor.nodeType === 9 || anchor.tagName === 'HTML') {
      anchor = doc.body || this.parent;
      if (!anchor || anchor === doc || anchor.nodeType === 9 || anchor.tagName === 'HTML') {
        return;
      }
    }

    const canInsertAroundAnchor =
      anchor.parentElement && anchor.parentElement.tagName !== 'HTML' && anchor.tagName !== 'BODY';

    switch (pos.insertionMethod) {
      case 'beforeParent':
        if (canInsertAroundAnchor) {
          anchor.parentElement.insertBefore(frag, anchor);
          return;
        }
        break;
      case 'afterParent':
        if (canInsertAroundAnchor) {
          anchor.parentElement.insertBefore(frag, anchor.nextSibling);
          return;
        }
        break;
      case 'firstChild':
      default:
        break;
    }
    anchor.insertBefore(frag, anchor.firstChild);
  }

  updateAppearance(settings) {
    const target = this.controllerEl || this.div?.shadowRoot;
    if (!target) return;
    ShadowDOMManager.updateAppearance(target, {
      opacity: settings.controllerOpacity,
      buttonSize: settings.controllerButtonSize,
    });
  }

  _measurePositionPlan(resetDrag = false, targetUrl = '', wrapperOverride = null) {
    const wrapper = wrapperOverride || this.div;
    const shadow = wrapper?.shadowRoot;
    if (!shadow) return null;
    const controllerEl = this.controllerEl || ShadowDOMManager.getController(shadow);
    if (!this.video?.isConnected || !wrapper.isConnected) return null;

    const vRect = this.video.getBoundingClientRect();
    const wRect = wrapper.getBoundingClientRect();
    const url = targetUrl || (typeof location !== 'undefined' ? location.href : '');
    const posConfig =
      typeof this.config.resolvePosition === 'function'
        ? this.config.resolvePosition(url)
        : undefined;
    const coords = computeAnchorCoordinates(vRect, wRect, posConfig);
    return { ctrl: this, shadow, controllerEl, resetDrag, coords };
  }

  _applyPositionPlan(plan) {
    if (!plan) return;
    if (plan.resetDrag) {
      this._lastCoordsKey = null;
      DragHandler.resetOffset(plan.controllerEl);
    }
    if (!plan.coords) return;
    const key = `${plan.coords.anchorX}|${plan.coords.anchorY}|${plan.coords.alignX}|${plan.coords.alignY}`;
    if (key === this._lastCoordsKey) return;
    this._lastCoordsKey = key;
    ShadowDOMManager.applyPosition(plan.controllerEl || plan.shadow, plan.coords);
  }

  updatePosition(resetDrag = false, wrapperOverride = null) {
    // Read layout BEFORE writing DragHandler.resetOffset to avoid forced synchronous reflow
    const plan = this._measurePositionPlan(resetDrag, '', wrapperOverride);
    if (plan) {
      this._applyPositionPlan(plan);
    } else if (resetDrag) {
      const wrapper = wrapperOverride || this.div;
      const shadow = wrapper?.shadowRoot;
      if (shadow) {
        this._lastCoordsKey = null;
        DragHandler.resetOffset(this.controllerEl || ShadowDOMManager.getController(shadow));
      }
    }
  }

  static scheduleBatchReposition(controllers, resetDrag = false) {
    for (const ctrl of controllers) {
      if (ctrl) PositionScheduler.schedule(ctrl, resetDrag);
    }
  }

  _schedulePositionUpdate() {
    PositionScheduler.schedule(this, false);
  }

  setupPositionObservers() {
    if (typeof ResizeObserver === 'function') {
      PositionScheduler.observeTarget(this.video, this);
      const parentEl = this.div?.parentElement;
      if (parentEl && parentEl.tagName !== 'BODY' && parentEl.tagName !== 'HTML') {
        this._observedParent = parentEl;
        PositionScheduler.observeTarget(parentEl, this);
      } else if (parentEl) {
        this._viewportHosted = true;
        PositionScheduler.observeViewport(this);
      }
    } else {
      this._schedulePositionUpdate();
    }

    this.handleFullscreenChange = () => this._schedulePositionUpdate();
    const doc = this.video?.ownerDocument || document;
    doc.addEventListener('fullscreenchange', this.handleFullscreenChange);
    doc.addEventListener('webkitfullscreenchange', this.handleFullscreenChange);
  }

  setupEventHandlers() {
    const mediaEventAction = (event) => {
      this.applyLifecycleSpeed(event.type);
    };

    this.handlePlay = (event) => mediaEventAction(event);
    this.handleSeekEvidence = (event) => {
      this.arbitration.classifier?.observeSeek(this.video, event.timeStamp);
    };
    this.handleSeek = (event) => {
      this.handleSeekEvidence(event);
      if (event.target.readyState < 2) return;
      mediaEventAction(event);
    };
    this.handleMediaInit = (event) => {
      this.arbitration.clearEchoTransaction(this.video);
      this.arbitration.classifier?.observeMediaInit(this.video, event.timeStamp);
    };

    this.video.addEventListener('play', this.handlePlay);
    this.video.addEventListener('seeking', this.handleSeekEvidence);
    this.video.addEventListener('seeked', this.handleSeek);
    this.video.addEventListener('loadstart', this.handleMediaInit);
  }

  setupMutationObserver() {
    this.targetObserver = new MutationObserver((mutations) => {
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (m.type === 'attributes' && (m.attributeName === 'src' || m.attributeName === 'currentSrc')) {
          const target = m.target;
          if (!target.src && !target.currentSrc) {
            this.div.classList.add('vsc-nosource');
          } else {
            this.div.classList.remove('vsc-nosource');
          }
          break;
        }
      }
    });

    this.targetObserver.observe(this.video, {
      attributeFilter: ['src', 'currentSrc'],
    });
  }

  remove() {
    PositionScheduler.cancel(this);
    PositionScheduler.unobserveTarget(this.video, this);
    if (this._observedParent) {
      PositionScheduler.unobserveTarget(this._observedParent, this);
      this._observedParent = null;
    }
    if (this._viewportHosted) {
      PositionScheduler.unobserveViewport(this);
      this._viewportHosted = false;
    }
    if (this.handleFullscreenChange) {
      const doc = this.video?.ownerDocument || document;
      doc.removeEventListener('fullscreenchange', this.handleFullscreenChange);
      doc.removeEventListener('webkitfullscreenchange', this.handleFullscreenChange);
      this.handleFullscreenChange = null;
    }

    if (this.div?.flashTimer !== undefined) {
      clearTimeout(this.div.flashTimer);
      this.div.flashTimer = undefined;
    }

    this.controlsManager?.cleanup();

    if (this.div?.parentNode) {
      this.div.remove();
    }

    if (this.handlePlay) {
      this.video.removeEventListener('play', this.handlePlay);
      this.handlePlay = null;
    }
    if (this.handleSeek) {
      this.video.removeEventListener('seeked', this.handleSeek);
      this.handleSeek = null;
    }
    if (this.handleSeekEvidence) {
      this.video.removeEventListener('seeking', this.handleSeekEvidence);
      this.handleSeekEvidence = null;
    }
    if (this.handleMediaInit) {
      this.video.removeEventListener('loadstart', this.handleMediaInit);
      this.handleMediaInit = null;
    }
    if (this.handleLoadedMetadata) {
      this.video.removeEventListener('loadedmetadata', this.handleLoadedMetadata);
      this.handleLoadedMetadata = null;
    }

    this.targetObserver?.disconnect();
    stateManager.removeController(this.controllerId);
    this.actionHandler?.eventManager?.arbitration?.release(this.video);
    delete this.video.vsc;
  }

  generateControllerId(target) {
    const src = target.currentSrc || target.src || 'no-src';
    const limit = Math.min(src.length, 256);
    let hash = 2166136261;
    for (let i = 0; i < limit; i++) {
      hash ^= src.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    const tagName = target.tagName.toLowerCase();
    const rand = Math.floor(Math.random() * 1000);
    return `${tagName}-${(hash >>> 0).toString(36)}-${Date.now().toString(36)}-${rand}`;
  }

  isVideoVisible() {
    if (!this.video.isConnected) return false;
    const style = window.getComputedStyle(this.video);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = this.video.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  updateVisibility() {
    const isHidden = this.div.classList.contains('vsc-hidden');
    if (this.video.tagName === 'AUDIO') {
      if (!this.config.settings.audioBoolean && !isHidden) {
        this.div.classList.add('vsc-hidden');
      } else if (
        this.config.settings.audioBoolean &&
        isHidden &&
        !this.config.settings.startHidden
      ) {
        this.div.classList.remove('vsc-hidden');
      }
      return;
    }

    const isVisible = this.isVideoVisible();
    if (isVisible && isHidden && !this.config.settings.startHidden) {
      this.div.classList.remove('vsc-hidden');
    } else if (!isVisible && !isHidden) {
      this.div.classList.add('vsc-hidden');
    }
  }
}

