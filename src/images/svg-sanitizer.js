/**
 * Canonical clean-room SVG sanitizer and dimension parser shared by
 * image-scraper.js (live DOM serialization) and images.js (SVG rasterization).
 * Strips all executable tags (including namespace-prefixed tags & SMIL),
 * inline event handlers, external href/xlink:href/x:href targets, and external CSS urls.
 */

export const BANNED_SVG_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'handler',
  'set',
  'animate',
  'animatemotion',
  'animatetransform',
  'audio',
  'video',
  'applet',
  'link',
  'meta',
]);

const URL_STYLE_PROPS = new Set([
  'fill',
  'stroke',
  'filter',
  'clip-path',
  'mask',
  'marker-start',
  'marker-mid',
  'marker-end',
]);

function getNormalizedLocalName(node) {
  if (!node) return '';
  const raw = node.localName || node.nodeName || node.tagName || '';
  const str = String(raw).toLowerCase();
  const colonIdx = str.lastIndexOf(':');
  return colonIdx >= 0 ? str.slice(colonIdx + 1) : str;
}

export function isBannedSvgNode(node) {
  if (!node || node.nodeType !== 1) return false;
  return BANNED_SVG_TAGS.has(getNormalizedLocalName(node));
}

function sanitizeSvgStyleText(cssText) {
  if (!cssText || typeof cssText !== 'string') return '';
  let out = cssText
    .replace(/@import\b[^;]*(?:;|$)/gi, '')
    .replace(/expression\s*\(/gi, 'invalid(')
    .replace(/javascript\s*:/gi, 'invalid:');
  // Strip any url(...) that is NOT a local fragment reference url(#id)
  out = out.replace(/url\(\s*(?:(['"])(.*?)\1|([^)"'\s]+))\s*\)/gi, (match, _q, quoted, bare) => {
    const target = (quoted !== undefined ? quoted : bare || '').trim();
    return target.startsWith('#') ? match : 'none';
  });
  return out;
}

/**
 * Sanitizes an SVG element tree in-place, including the root element itself.
 * Returns the sanitized element, or null if the root itself is banned.
 */
export function sanitizeSvgElement(rootEl) {
  if (!rootEl || rootEl.nodeType !== 1) return null;
  if (isBannedSvgNode(rootEl)) return null;

  const sanitizeAttrs = (el) => {
    const attrs = Array.from(el.attributes || []);
    for (const attr of attrs) {
      const local = getNormalizedLocalName(attr);
      const fullName = String(attr.name || '').toLowerCase();
      const val = String(attr.value || '').trim();

      // Remove all event handlers (onload, onclick, x:onload, etc.)
      if (local.startsWith('on') || fullName.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }

      // Remove form/source execution attributes
      if (local === 'src' || local === 'srcdoc' || local === 'action' || local === 'formaction') {
        el.removeAttribute(attr.name);
        continue;
      }

      // Restrict ALL href attributes regardless of XML namespace prefix (href, xlink:href, x:href) to local #fragments
      if (local === 'href') {
        if (!val.startsWith('#')) {
          el.removeAttribute(attr.name);
        }
        continue;
      }

      if (local === 'style') {
        const cleaned = sanitizeSvgStyleText(val);
        if (cleaned) el.setAttribute(attr.name, cleaned);
        else el.removeAttribute(attr.name);
        continue;
      }

      if (URL_STYLE_PROPS.has(local) && /url\s*\(/i.test(val)) {
        const cleaned = sanitizeSvgStyleText(val);
        el.setAttribute(attr.name, cleaned);
        continue;
      }

      if (/^\s*javascript\s*:/i.test(val) || /^\s*vbscript\s*:/i.test(val)) {
        el.removeAttribute(attr.name);
      }
    }
  };

  const walk = (node) => {
    sanitizeAttrs(node);
    if (getNormalizedLocalName(node) === 'style') {
      node.textContent = sanitizeSvgStyleText(node.textContent || '');
      return;
    }
    const children = Array.from(node.childNodes || []);
    for (const child of children) {
      if (child.nodeType === 1) {
        if (isBannedSvgNode(child)) {
          child.remove();
        } else {
          walk(child);
        }
      } else if (child.nodeType === 7 || child.nodeType === 8) {
        // Strip XML processing instructions & comments
        child.remove();
      }
    }
  };

  walk(rootEl);
  return rootEl;
}

/**
 * Parses intrinsic SVG pixel dimensions, prioritizing explicit numeric/px width & height
 * over viewBox (preserving aspect ratio when only one axis is explicit), then falling back
 * to rendered dimensions or defaults.
 */
export function parseSvgPixelDimensions(svgEl, fallbackW = 0, fallbackH = 0) {
  const parsePx = (raw) => {
    if (!raw || typeof raw !== 'string') return 0;
    const m = raw.trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
    return m ? parseFloat(m[1]) : 0;
  };

  let pxW = parsePx(svgEl?.getAttribute?.('width') || '');
  let pxH = parsePx(svgEl?.getAttribute?.('height') || '');

  let vbW = 0;
  let vbH = 0;
  const vbRaw = (svgEl?.getAttribute?.('viewBox') || '').trim();
  if (vbRaw) {
    const parts = vbRaw.split(/[\s,]+/).map(Number);
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
      vbW = parts[2];
      vbH = parts[3];
    }
  }

  let w = pxW;
  let h = pxH;
  if (w > 0 && h <= 0) {
    h = vbW > 0 && vbH > 0 ? Math.round((w * vbH) / vbW) : fallbackH || w;
  } else if (h > 0 && w <= 0) {
    w = vbW > 0 && vbH > 0 ? Math.round((h * vbW) / vbH) : fallbackW || h;
  } else if (w <= 0 && h <= 0) {
    w = vbW || fallbackW || 0;
    h = vbH || fallbackH || 0;
  }

  return {
    width: Math.max(0, Math.round(w)),
    height: Math.max(0, Math.round(h)),
    viewBoxWidth: vbW,
    viewBoxHeight: vbH,
  };
}
