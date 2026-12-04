/**
 * Registry for active controlled media elements inside a document frame.
 */

export class VSCStateManager {
  constructor() {
    this.controllers = new Map();
  }

  registerController(controller) {
    if (!controller || !controller.controllerId) return;
    this.controllers.set(controller.controllerId, {
      controller,
      element: controller.video,
      tagName: controller.video?.tagName || 'VIDEO',
      videoSrc: controller.video?.currentSrc || controller.video?.src || '',
      created: Date.now(),
    });
  }

  removeController(controllerId) {
    if (!controllerId) return;
    this.controllers.delete(controllerId);
  }

  hasControllers() {
    return this.controllers.size > 0;
  }

  /**
   * Connected controlled media elements in registration order.
   * Properly tears down disconnected controllers so ResizeObserver, MutationObserver,
   * and document fullscreen listeners are never leaked.
   */
  getControlledElements() {
    if (this.controllers.size === 0) return [];
    const result = [];
    const stale = [];
    for (const [id, info] of this.controllers) {
      const el = info.element;
      if (el && el.isConnected) {
        result.push(el);
      } else {
        stale.push([id, info]);
      }
    }
    for (let i = 0; i < stale.length; i++) {
      const [id, info] = stale[i];
      this.controllers.delete(id);
      try {
        info.controller?.remove?.();
      } catch { /* ignore teardown errors on detached elements */ }
    }
    return result;
  }

  getAllMediaElements() {
    return this.getControlledElements();
  }

  clear() {
    this.controllers.clear();
  }
}

export const stateManager = new VSCStateManager();

