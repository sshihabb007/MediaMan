/**
 * Canonical clean-room SVG sanitizer and dimension parser shared by
 * image-scraper.js (live DOM serialization) and images.js (SVG saving, zipping & rasterization).
 * Enforces SVG-namespace boundaries, strips all executable/SMIL/HTML tags (including <template>),
 * inline event handlers, external href/xlink:href/x:href targets, srcset, and uses a linear-time
 * comment/escape-safe CSS sanitizer restricting url(...) strictly to local #fragment references.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_USE_ELEMENTS = 256;

export const BANNED_SVG_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'handler',
  'set',
  'animate',
  'animatecolor',
  'animatemotion',
  'animatetransform',
  'mpath',
  'discard',
  'audio',
  'video',
  'applet',
  'link',
  'meta',
  'base',
  'template',
  'feimage',
]);

const URL_STYLE_PROPS = new Set([
  'fill',
  'stroke',
  'filter',
  'clip-path',
  'mask',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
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
  // Reject non-SVG namespaces (e.g. XHTML <img>, <template>, <script> smuggled inside SVG)
  if (typeof node.namespaceURI === 'string' && node.namespaceURI && node.namespaceURI !== SVG_NS) {
    return true;
  }
  return BANNED_SVG_TAGS.has(getNormalizedLocalName(node));
}

function asciiLower(text) {
  // Strictly length-preserving ASCII lowercase (immune to U+0130 / Kelvin sign expansion index desync)
  return text.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function stripCssCommentsLinear(text) {
  let out = '';
  let i = 0;
  const len = text.length;
  while (i < len) {
    const start = text.indexOf('/*', i);
    if (start < 0) {
      out += text.slice(i);
      break;
    }
    // Emit a space separator so removing a comment can never splice adjacent tokens into @import / url(
    out += text.slice(i, start) + ' ';
    const end = text.indexOf('*/', start + 2);
    if (end < 0) break;
    i = end + 2;
  }
  return out;
}

/**
 * Linear-time CSS sanitizer that strips comments, rejects backslash escapes,
 * @import, image-set(), src(), expression(), javascript:/vbscript:, and
 * replaces any url(...) whose target is not strictly a local fragment #id.
 */
export function sanitizeSvgStyleText(cssText) {
  if (!cssText || typeof cssText !== 'string') return '';
  const bounded = cssText.length > 65536 ? cssText.slice(0, 65536) : cssText;
  let s = stripCssCommentsLinear(bounded);
  // Replace CSS backslash escape sequences with a space so they can neither decode nor splice tokens
  s = s.replace(/\\[0-9a-fA-F]{1,6}\s?|\\[\s\S]/g, ' ');
  // Strip @import iteratively with a space separator (prevents nested token splicing like @im@import;port)
  let prev;
  do {
    prev = s;
    s = s.replace(/@import\b[^;]*(?:;|$)/gi, ' ');
  } while (s !== prev);
  s = s
    .replace(/expression\s*\(/gi, 'invalid(')
    .replace(/image-set\s*\(/gi, 'invalid(')
    .replace(/-webkit-image-set\s*\(/gi, 'invalid(')
    .replace(/\bsrc\s*\(/gi, 'invalid(')
    .replace(/(?:javascript|vbscript|data)\s*:/gi, 'invalid:');

  // Single-pass O(N) url(...) rewriter using length-preserving ASCII lowercase
  let out = '';
  let i = 0;
  const lower = asciiLower(s);
  while (i < s.length) {
    const idx = lower.indexOf('url(', i);
    if (idx < 0) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, idx);
    let pos = idx + 4;
    while (pos < s.length && /\s/.test(s[pos])) pos++;
    let target = '';
    let closeIdx = -1;
    if (pos < s.length && (s[pos] === '"' || s[pos] === "'")) {
      const q = s[pos++];
      const endQ = s.indexOf(q, pos);
      if (endQ >= 0) {
        target = s.slice(pos, endQ).trim();
        closeIdx = s.indexOf(')', endQ + 1);
      }
    } else {
      closeIdx = s.indexOf(')', pos);
      if (closeIdx >= 0) {
        target = s.slice(pos, closeIdx).trim();
      }
    }
    if (closeIdx < 0) {
      out += 'none';
      break;
    }
    if (/^#[A-Za-z0-9_-]+$/.test(target)) {
      out += `url(${target})`;
    } else {
      out += 'none';
    }
    i = closeIdx + 1;
  }
  return out;
}

/**
 * Sanitizes an SVG element tree in-place, including the root element itself.
 * Returns the sanitized element, or null if the root itself is banned.
 */
export function sanitizeSvgElement(rootEl) {
  if (!rootEl || rootEl.nodeType !== 1) return null;
  if (isBannedSvgNode(rootEl)) return null;

  let useCount = 0;

  const sanitizeAttrs = (el) => {
    const attrs = Array.from(el.attributes || []);
    for (const attr of attrs) {
      const local = getNormalizedLocalName(attr);
      const fullName = String(attr.name || '').toLowerCase();
      const val = String(attr.value || '').trim();

      if (local.startsWith('on') || fullName.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }

      if (
        local === 'src' ||
        local === 'srcset' ||
        local === 'srcdoc' ||
        local === 'action' ||
        local === 'formaction' ||
        local === 'ping'
      ) {
        el.removeAttribute(attr.name);
        continue;
      }

      // Restrict ALL href attributes regardless of XML namespace prefix to safe local #id fragments
      if (local === 'href') {
        if (!/^#[A-Za-z0-9_-]+$/.test(val)) {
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

      if (URL_STYLE_PROPS.has(local) || /url\s*\(|image-set\s*\(/i.test(val)) {
        const cleaned = sanitizeSvgStyleText(val);
        el.setAttribute(attr.name, cleaned);
        continue;
      }

      if (/^\s*(?:javascript|vbscript|data)\s*:/i.test(val)) {
        el.removeAttribute(attr.name);
      }
    }
  };

  const walk = (node) => {
    sanitizeAttrs(node);
    const localName = getNormalizedLocalName(node);
    if (localName === 'style') {
      node.textContent = sanitizeSvgStyleText(node.textContent || '');
      return;
    }
    const children = Array.from(node.childNodes || []);
    for (const child of children) {
      if (child.nodeType === 1) {
        const childLocal = getNormalizedLocalName(child);
        if (isBannedSvgNode(child)) {
          child.remove();
        } else if (childLocal === 'use' && ++useCount > MAX_USE_ELEMENTS) {
          child.remove();
        } else {
          walk(child);
        }
      } else if (child.nodeType === 7 || child.nodeType === 8) {
        child.remove();
      }
    }
  };

  walk(rootEl);
  return rootEl;
}

/**
 * Parses and sanitizes raw SVG markup into safe serialized SVG text (requires DOMParser & XMLSerializer).
 * Returns null if markup is not a valid <svg> document.
 */
export function sanitizeSvgText(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') return null;
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawText, 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() === 'parsererror') return null;
  // Reject mid-document XML parse errors (Chromium injects <parsererror> inside <svg>)
  if (
    (typeof doc.getElementsByTagName === 'function' && doc.getElementsByTagName('parsererror').length > 0) ||
    (typeof doc.querySelector === 'function' && doc.querySelector('parsererror'))
  ) {
    return null;
  }
  if (getNormalizedLocalName(root) !== 'svg') return null;
  const sanitized = sanitizeSvgElement(root);
  if (!sanitized) return null;
  if (!sanitized.getAttribute('xmlns')) {
    sanitized.setAttribute('xmlns', SVG_NS);
  }
  return new XMLSerializer().serializeToString(sanitized);
}

/**
 * Sanitizes a `data:image/svg+xml` URL into a canonical sanitized base64 data URI.
 * Non-SVG URLs are returned unchanged; malformed, oversized, or unsafe SVG data URIs return ''.
 */
export function sanitizeSvgDataUrl(rawUrl, maxBytes = 2 * 1024 * 1024) {
  if (typeof rawUrl !== 'string' || !/^data:image\/svg\+xml/i.test(rawUrl)) return rawUrl;
  if (rawUrl.length > Math.ceil(maxBytes * 2) + 64) return '';
  try {
    const comma = rawUrl.indexOf(',');
    if (comma < 0) return '';
    const metaPart = rawUrl.slice(5, comma);
    const payloadPart = rawUrl.slice(comma + 1);
    let rawSvg = '';
    if (/;base64/i.test(metaPart)) {
      const compact = payloadPart.replace(/\s+/g, '');
      if (compact.length > Math.ceil((maxBytes * 4) / 3) + 8) return '';
      const rawBin = atob(compact);
      if (rawBin.length > maxBytes) return '';
      const rawBytes = new Uint8Array(rawBin.length);
      for (let i = 0; i < rawBin.length; i++) rawBytes[i] = rawBin.charCodeAt(i);
      rawSvg = new TextDecoder().decode(rawBytes);
    } else {
      rawSvg = decodeURIComponent(payloadPart);
      if (rawSvg.length > maxBytes) return '';
    }
    const cleanSvg = sanitizeSvgText(rawSvg);
    if (!cleanSvg) return '';
    const encBytes = new TextEncoder().encode(cleanSvg);
    if (encBytes.byteLength > maxBytes) return '';
    let bin = '';
    for (let i = 0; i < encBytes.length; i += 8192) {
      bin += String.fromCharCode(...encBytes.subarray(i, i + 8192));
    }
    return `data:image/svg+xml;base64,${btoa(bin)}`;
  } catch {
    return '';
  }
}

/**
 * Parses intrinsic SVG pixel dimensions, prioritizing explicit numeric/physical width & height
 * over viewBox (preserving aspect ratio when only one axis is explicit), then falling back
 * to rendered dimensions or defaults.
 */
export function parseSvgPixelDimensions(svgEl, fallbackW = 0, fallbackH = 0) {
  const parsePx = (raw) => {
    if (!raw || typeof raw !== 'string') return 0;
    const m = raw.trim().match(/^(\d+(?:\.\d+)?)(px|pt|pc|in|cm|mm)?$/i);
    if (!m) return 0;
    const val = parseFloat(m[1]);
    if (!Number.isFinite(val) || val <= 0) return 0;
    const unit = (m[2] || 'px').toLowerCase();
    if (unit === 'pt') return val * (96 / 72);
    if (unit === 'pc') return val * 16;
    if (unit === 'in') return val * 96;
    if (unit === 'cm') return val * (96 / 2.54);
    if (unit === 'mm') return val * (96 / 25.4);
    return val;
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
