/**
 * Pure, unit-testable responsive multi-column gallery layout & floating card-menu
 * placement helpers for MediaMan Image Downloader.
 *
 * Guarantees at least 2 columns across all viewport widths and modes, scaling
 * monotonically upward as the Side Panel, Popup, Window, or Full Tab expands.
 */

export const MIN_GRID_COLUMNS = 2;
export const GRID_GAP_PX = 4;

export const GRID_MIN_CARD_WIDTH = /* @__PURE__ */ Object.freeze({
  standard: 180,
  compact: 140,
});

/**
 * Exact content-box width (px) where a 3rd column fits cleanly without dropping
 * below the density tier's minimum card width.
 */
export function getThreeColumnThreshold(dense = false, gap = GRID_GAP_PX) {
  const minCard = dense ? GRID_MIN_CARD_WIDTH.compact : GRID_MIN_CARD_WIDTH.standard;
  const safeGap = Number.isFinite(Number(gap)) && Number(gap) >= 0 ? Number(gap) : GRID_GAP_PX;
  return 3 * minCard + 2 * safeGap;
}

/**
 * Computes the effective CSS Grid column count for a gallery content-box width.
 * Always enforces a hard floor of `MIN_GRID_COLUMNS` (2) and grows monotonically
 * as available width expands.
 */
export function computeGridColumnCount(containerWidth, { dense = false, gap = GRID_GAP_PX } = {}) {
  const width = Number(containerWidth);
  if (!Number.isFinite(width) || width <= 0) {
    return MIN_GRID_COLUMNS;
  }
  const safeGap = Number.isFinite(Number(gap)) && Number(gap) >= 0 ? Number(gap) : GRID_GAP_PX;
  const minCard = dense ? GRID_MIN_CARD_WIDTH.compact : GRID_MIN_CARD_WIDTH.standard;
  const threshold3 = getThreeColumnThreshold(dense, safeGap);
  if (width < threshold3) {
    return MIN_GRID_COLUMNS;
  }
  return Math.max(MIN_GRID_COLUMNS, Math.floor((width + safeGap) / (minCard + safeGap)));
}

/**
 * Normalizes persisted grid layout preferences.
 * Legacy `twoCols: false` is always coerced to `twoCols: true` so the gallery
 * never collapses to a single column.
 */
export function normalizeGridPrefs(saved) {
  const obj = saved && typeof saved === 'object' ? saved : {};
  return {
    twoCols: true,
    denseGrid: obj.denseGrid === true,
  };
}

/**
 * Computes viewport-safe alignment & offset for a card's floating download menu
 * so rightmost-column and bottom-row cards never clip outside `#app-shell` or
 * `#gallery-scroll`.
 */
export function computeFloatingMenuPlacement(menuRect, anchorRect, containerRect, scrollRect, { margin = 6, gap = 4 } = {}) {
  const mW = Math.max(0, Number(menuRect?.width) || 132);
  const mH = Math.max(0, Number(menuRect?.height) || 140);
  const aLeft = Number(anchorRect?.left) || 0;
  const aRight = Number(anchorRect?.right) || aLeft;
  const aTop = Number(anchorRect?.top) || 0;
  const aBottom = Number(anchorRect?.bottom) || aTop;
  const cLeft = Number(containerRect?.left) || 0;
  const cRight = Number(containerRect?.right) || 0;
  const sTop = Number(scrollRect?.top ?? containerRect?.top) || 0;
  const sBottom = Number(scrollRect?.bottom ?? containerRect?.bottom) || 0;

  let alignRight = false;
  let shiftX = 0;

  if (cRight > cLeft) {
    const overflowsRight = aLeft + mW > cRight - margin;
    if (overflowsRight) {
      alignRight = true;
      const projectedLeft = aRight - mW;
      if (projectedLeft < cLeft + margin) {
        shiftX = Math.ceil(cLeft + margin - projectedLeft);
      }
    } else if (aLeft < cLeft + margin) {
      shiftX = Math.ceil(cLeft + margin - aLeft);
    }
  }

  let openUp = false;
  if (sBottom > sTop) {
    const overflowsBottom = aBottom + gap + mH > sBottom - margin;
    const fitsAbove = aTop - gap - mH >= sTop + margin;
    if (overflowsBottom && fitsAbove) {
      openUp = true;
    }
  }

  return { alignRight, openUp, shiftX };
}
