import { findMediaElements } from '../utils/dom-utils.js';
import { logger } from '../utils/logger.js';
import { stateManager } from '../core/state-manager.js';

export class VideoMutationObserver {
  constructor(config, onVideoFound, onVideoRemoved, mediaObserver, onPruneDisconnected = null) {
    this.config = config;
    this.onVideoFound = onVideoFound;
    this.onVideoRemoved = onVideoRemoved;
    this.mediaObserver = mediaObserver;
    this.onPruneDisconnected = onPruneDisconnected;

    this.observer = null;
    this.shadowObservers = new Map(); // Map<ShadowRoot, MutationObserver> — zero leaks on stop()
    this.pendingNodes = new Set();
    this._hasRemovals = false;
    this.scanScheduled = false;
    this.scanTimerId = 0;
    this.useIdleCallback = false;
  }

  start(doc) {
    if (this.observer) return;
    const target = doc.body || doc.documentElement;
    if (!target) return;

    this.observer = new MutationObserver((mutations) => this.processMutations(mutations));
    this.observer.observe(target, {
      attributeFilter: ['aria-hidden'],
      childList: true,
      subtree: true,
    });

    // Attach observers to existing open ShadowRoots
    this.discoverShadowRoots(target);
    logger.debug('VideoMutationObserver started');
  }

  discoverShadowRoots(root) {
    if (!root) return;
    if (root.nodeType === 1 && root.tagName !== 'VSC-CONTROLLER' && root.shadowRoot) {
      this.observeShadowRoot(root.shadowRoot);
    }
    const doc = root.ownerDocument || (root.nodeType === 9 ? root : document);
    const walker = doc.createTreeWalker(root, 1 /* SHOW_ELEMENT */);
    let node = walker.nextNode();
    while (node) {
      if (node.tagName !== 'VSC-CONTROLLER' && node.shadowRoot) {
        this.observeShadowRoot(node.shadowRoot);
      }
      node = walker.nextNode();
    }
  }

  observeShadowRoot(shadowRoot) {
    if (!shadowRoot || this.shadowObservers.has(shadowRoot)) return;
    const shadowObs = new MutationObserver((mutations) => this.processMutations(mutations));
    shadowObs.observe(shadowRoot, {
      attributeFilter: ['aria-hidden'],
      childList: true,
      subtree: true,
    });
    this.shadowObservers.set(shadowRoot, shadowObs);
    this.discoverShadowRoots(shadowRoot);
  }

  unobserveShadowRoot(shadowRoot) {
    const obs = this.shadowObservers.get(shadowRoot);
    if (obs) {
      obs.disconnect();
      this.shadowObservers.delete(shadowRoot);
    }
  }

  processMutations(mutations) {
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (m.target?.tagName === 'VSC-CONTROLLER') continue;

      if (m.type === 'attributes') {
        if (m.attributeName === 'aria-hidden' && m.target instanceof Element) {
          this.handleAriaHiddenChange(m.target);
        }
        continue;
      }

      if (m.type === 'childList') {
        const addedNodes = m.addedNodes;
        for (let j = 0; j < addedNodes.length; j++) {
          const added = addedNodes[j];
          if (added.nodeType !== 1 || added.tagName === 'VSC-CONTROLLER') continue;
          // Filter leaf non-media nodes BEFORE queueing so ticking captions/timers never schedule rIC wakeups
          if (
            !added.firstElementChild &&
            !added.shadowRoot &&
            added.tagName !== 'VIDEO' &&
            added.tagName !== 'AUDIO'
          ) {
            continue;
          }
          this.pendingNodes.add(added);
        }
        if (
          m.removedNodes.length > 0 &&
          (stateManager.hasControllers() || this.shadowObservers.size > 0 || this.onPruneDisconnected)
        ) {
          this._hasRemovals = true;
        }
      }
    }

    if ((this.pendingNodes.size > 0 || this._hasRemovals) && !this.scanScheduled) {
      this.scheduleScan();
    }
  }

  isContainedInOrShadow(ancestor, el) {
    if (!ancestor || !el) return false;
    let cur = el;
    let depth = 0;
    while (cur && depth < 16) {
      if (ancestor.contains(cur)) return true;
      const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
      if (root && root.host && root.host !== cur) {
        cur = root.host;
        depth++;
      } else {
        break;
      }
    }
    return false;
  }

  handleAriaHiddenChange(target) {
    const revealed = target.getAttribute('aria-hidden') === 'false' || !target.hasAttribute('aria-hidden');
    if (!revealed) return;

    // O(K) fast path across light + ShadowRoot boundaries for tracked controllers
    for (const info of stateManager.controllers.values()) {
      if (info.element && this.isContainedInOrShadow(target, info.element)) {
        info.controller.updateVisibility();
      }
    }
    // Also queue target for deferred idle discovery so newly revealed or self-targeted untracked media attaches
    if (
      target.tagName === 'VIDEO' ||
      target.tagName === 'AUDIO' ||
      target.firstElementChild ||
      target.shadowRoot
    ) {
      this.pendingNodes.add(target);
      if (!this.scanScheduled) this.scheduleScan();
    }
  }

  pruneDisconnected() {
    // O(K + S) pruning eliminates synchronous O(removed-DOM) DFS and fixes nested ShadowRoot leaks
    const tracked = stateManager.controllers;
    for (const [, info] of tracked) {
      if (info.element && !info.element.isConnected) {
        this.onVideoRemoved(info.element);
      }
    }
    for (const [sr] of this.shadowObservers) {
      if (!sr.host || !sr.host.isConnected) {
        this.unobserveShadowRoot(sr);
      }
    }
    if (this.onPruneDisconnected) {
      this.onPruneDisconnected();
    }
  }

  scheduleScan() {
    this.scanScheduled = true;
    const run = () => {
      this.scanScheduled = false;
      this.scanTimerId = 0;

      const hadRemovals = this._hasRemovals;
      this._hasRemovals = false;

      if (this.pendingNodes.size > 0) {
        const audioEnabled = Boolean(this.config.settings.audioBoolean);
        const queued = this.pendingNodes;
        const batch = [];
        // Deduplicate ancestors so nested insertions in the same batch are only traversed once
        for (const node of queued) {
          if (!node.isConnected) continue;
          let ancestor = node.parentElement;
          let covered = false;
          while (ancestor) {
            if (queued.has(ancestor)) {
              covered = true;
              break;
            }
            ancestor = ancestor.parentElement;
          }
          if (!covered) batch.push(node);
        }
        this.pendingNodes = new Set();

        const onShadow = (sr) => this.observeShadowRoot(sr);
        for (let i = 0; i < batch.length; i++) {
          const root = batch[i];
          if (!root.isConnected) continue;

          // Single-pass ShadowRoot discovery + media element search
          const found = findMediaElements(root, audioEnabled, 10, onShadow);
          for (let j = 0; j < found.length; j++) {
            const media = found[j];
            if (!media.vsc && media.isConnected) {
              this.onVideoFound(media, media.parentElement || media.parentNode);
            }
          }
        }
      }

      if (hadRemovals || stateManager.hasControllers() || this.shadowObservers.size > 0) {
        this.pruneDisconnected();
      }
    };

    if (typeof requestIdleCallback === 'function') {
      this.useIdleCallback = true;
      this.scanTimerId = requestIdleCallback(run, { timeout: 300 });
    } else {
      this.useIdleCallback = false;
      this.scanTimerId = setTimeout(run, 16);
    }
  }

  stop() {
    if (this.scanTimerId) {
      if (this.useIdleCallback && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(this.scanTimerId);
      } else {
        clearTimeout(this.scanTimerId);
      }
      this.scanTimerId = 0;
    }
    this.scanScheduled = false;
    this._hasRemovals = false;
    this.pendingNodes.clear();

    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }

    for (const shadowObs of this.shadowObservers.values()) {
      shadowObs.disconnect();
    }
    this.shadowObservers.clear();

    logger.debug('VideoMutationObserver stopped cleanly');
  }
}

