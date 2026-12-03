/**
 * Clean-room URL safety, full IPv4/IPv6 CIDR SSRF protection, image magic-byte verification,
 * and canonical filename/download path sanitization for VSC Image Downloader.
 */

export const RESERVED_WIN_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
export const CONTROL_AND_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const textEncoder = new TextEncoder();

export function utf8ByteLength(str) {
  return textEncoder.encode(String(str || '')).length;
}

export function truncateUtf8(str, maxBytes) {
  const s = String(str || '');
  if (utf8ByteLength(s) <= maxBytes) return s;
  let out = '';
  let used = 0;
  for (const ch of s) {
    const len = utf8ByteLength(ch);
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

/**
 * Checks whether a filename or segment uses a Windows reserved device name,
 * including multi-dot or space-padded forms like "nul .png" or "con .a.b.c.png".
 */
export function isWindowsReservedName(name) {
  const s = String(name || '').trim();
  if (!s) return true;
  const firstDot = s.indexOf('.');
  const base = (firstDot >= 0 ? s.slice(0, firstDot) : s).trim();
  return !base || RESERVED_WIN_RE.test(base);
}

/**
 * Canonical single-segment filename sanitizer used across ZIP entry names and browser download paths.
 * Strips control & BiDi characters, leading dots, invalid filesystem chars, preserves .ext on UTF-8 truncation,
 * strips trailing dots/spaces AFTER truncation, and rejects Windows reserved names.
 */
export function sanitizeFilenameSegment(rawName, fallbackName = 'image', maxBytes = 180) {
  const limit = typeof maxBytes === 'number' && maxBytes > 16 ? maxBytes : 180;
  const defaultFallback = fallbackName !== undefined ? String(fallbackName) : 'image';
  let name = String(rawName || '').trim();
  try {
    name = decodeURIComponent(name);
  } catch {
    // keep raw
  }
  name = name
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/[<>:"/\\|?*]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim();

  if (name.length > 0) {
    const dotIdx = name.lastIndexOf('.');
    if (dotIdx > 0 && dotIdx >= name.length - 8) {
      const ext = name.slice(dotIdx).replace(/[. ]+$/, '');
      const extBytes = utf8ByteLength(ext);
      let stem = name.slice(0, dotIdx).replace(/[. ]+$/, '').trim();
      stem = truncateUtf8(stem, Math.max(12, limit - extBytes)).replace(/[. ]+$/, '').trim();
      name = stem && ext.length > 1 ? stem + ext : stem;
    } else {
      name = truncateUtf8(name, limit).replace(/[. ]+$/, '').trim();
    }
  }

  if (!name || name === '.' || name === '..' || isWindowsReservedName(name)) {
    return defaultFallback;
  }
  return name;
}

export function isSafeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isPrivateOrLocalIpv4Octets(a, b, c, d) {
  if (!Number.isInteger(a) || !Number.isInteger(b) || !Number.isInteger(c) || !Number.isInteger(d)) {
    return true;
  }
  if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) {
    return true;
  }
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT RFC 6598
    a === 127 || // Loopback
    (a === 169 && b === 254) || // Link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // RFC 1918
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments RFC 6890
    (a === 192 && b === 168) || // RFC 1918
    (a === 198 && (b === 18 || b === 19)) || // Benchmarking RFC 2544
    a >= 224 // Multicast & reserved
  );
}

/**
 * Parses an IPv6 literal (without surrounding brackets) into 8 x 16-bit integer groups.
 * Handles :: compression, zone IDs, and embedded dotted IPv4 tails (e.g. ::ffff:0:127.0.0.1).
 * Returns null if syntax is invalid.
 */
function parseIpv6Groups(rawHost) {
  const v6 = String(rawHost || '').split('%')[0].toLowerCase();
  if (!v6 || !v6.includes(':')) return null;

  let headStr = v6;
  let ipv4Groups = null;

  const lastColon = v6.lastIndexOf(':');
  const tail = v6.slice(lastColon + 1);
  if (tail.includes('.')) {
    const m = tail.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return null;
    const octs = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (octs.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    ipv4Groups = [(octs[0] << 8) | octs[1], (octs[2] << 8) | octs[3]];
    headStr = v6.slice(0, lastColon);
    if (headStr.endsWith(':')) {
      // e.g. "::127.0.0.1" -> headStr was ":" so restore "::"
      headStr += ':';
    }
  }

  const targetLen = ipv4Groups ? 6 : 8;
  const dblParts = headStr.split('::');
  if (dblParts.length > 2) return null;

  const parsePart = (str) => {
    if (!str) return [];
    const tokens = str.split(':');
    const out = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  let groups;
  if (dblParts.length === 2) {
    const left = parsePart(dblParts[0]);
    const right = parsePart(dblParts[1]);
    if (!left || !right) return null;
    const missing = targetLen - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    const exact = parsePart(headStr);
    if (!exact || exact.length !== targetLen) return null;
    groups = exact;
  }

  if (ipv4Groups) groups.push(ipv4Groups[0], ipv4Groups[1]);
  return groups.length === 8 ? groups : null;
}

function isDisallowedIpv6Groups(g) {
  // ::/96 (covers ::, ::1, ::2, and deprecated IPv4-compatible ::a.b.c.d)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPrivateOrLocalIpv4Octets((g[6] >>> 8) & 0xff, g[6] & 0xff, (g[7] >>> 8) & 0xff, g[7] & 0xff);
  }
  // ::ffff:0:0:0/96 (IPv4-translated RFC 2765)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return isPrivateOrLocalIpv4Octets((g[6] >>> 8) & 0xff, g[6] & 0xff, (g[7] >>> 8) & 0xff, g[7] & 0xff);
  }
  // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    return true;
  }
  // 100::/64 (Discard-Only RFC 6666)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return true;
  }
  // 2001::/32 (Teredo)
  if (g[0] === 0x2001 && g[1] === 0) {
    return true;
  }
  // 2002::/16 (6to4 RFC 3056) — block private/local embedded IPv4
  if (g[0] === 0x2002) {
    if (isPrivateOrLocalIpv4Octets((g[1] >>> 8) & 0xff, g[1] & 0xff, (g[2] >>> 8) & 0xff, g[2] & 0xff)) {
      return true;
    }
  }
  // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Checks whether a URL targets loopback, link-local, RFC1918, CGNAT, NAT64, 6to4-private,
 * IPv4-translated/mapped private, or internal hosts.
 * Optional `allowedSameOrigin` permits strictly same-origin dev-server fetches when scanning
 * that exact origin, while blocking cross-origin and cross-port SSRF.
 */
export function isDisallowedPrivateOrLocalUrl(rawUrl, allowedSameOrigin = '') {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return true;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;

  if (allowedSameOrigin && u.origin === allowedSameOrigin) {
    return false;
  }

  let host = String(u.hostname || '').toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (!host) return true;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    return true;
  }

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    return isPrivateOrLocalIpv4Octets(
      parseInt(ipv4[1], 10),
      parseInt(ipv4[2], 10),
      parseInt(ipv4[3], 10),
      parseInt(ipv4[4], 10)
    );
  }

  if (host.includes(':')) {
    const groups = parseIpv6Groups(host);
    if (!groups) return true; // fail closed on malformed IPv6
    return isDisallowedIpv6Groups(groups);
  }

  return false;
}

export function detectFormatFromBytes(bytes, mimeHint = '') {
  if (bytes && bytes.length >= 4) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'PNG';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'JPG';
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'GIF';
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'WEBP';
    }
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'BMP';
    if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) return 'ICO';
    if (
      (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
    ) {
      return 'TIFF';
    }
    if (
      bytes.length >= 12 &&
      bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
    ) {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
      if (brand === 'avif' || brand === 'avis' || brand === 'mif1') return 'AVIF';
    }

    // SVG inspection: strip optional UTF-8 BOM, XML declaration, comments, and DOCTYPE up to 1024 bytes
    let startOffset = 0;
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      startOffset = 3;
    }
    const headEnd = Math.min(bytes.length, startOffset + 1024);
    let head = '';
    for (let i = startOffset; i < headEnd; i++) head += String.fromCharCode(bytes[i]);
    const stripped = head
      .replace(/^\s*(?:<\?xml[\s\S]*?\?>\s*)?/i, '')
      .replace(/(?:<!--[\s\S]*?-->\s*)+/g, '')
      .replace(/^<!doctype\s+svg\b[^>]*>\s*/i, '')
      .replace(/(?:<!--[\s\S]*?-->\s*)+/g, '')
      .trimStart()
      .toLowerCase();
    if (stripped.startsWith('<svg')) {
      return 'SVG';
    }
  }

  const m = String(mimeHint || '').toLowerCase();
  if (m.includes('image/png')) return 'PNG';
  if (m.includes('image/jpeg') || m.includes('image/jpg')) return 'JPG';
  if (m.includes('image/webp')) return 'WEBP';
  if (m.includes('image/avif')) return 'AVIF';
  if (m.includes('image/svg')) return 'SVG';
  if (m.includes('image/gif')) return 'GIF';
  if (m.includes('image/bmp')) return 'BMP';
  if (m.includes('image/x-icon') || m.includes('image/vnd.microsoft.icon')) return 'ICO';
  if (m.includes('image/tiff')) return 'TIFF';
  return '';
}

export function hasValidImageMagicBytes(bytes) {
  return detectFormatFromBytes(bytes, '') !== '';
}

/**
 * Sanitizes a relative download path (optional subfolders + leaf filename) for chrome.downloads.
 * Sanitizes folder segments and the leaf filename independently so a reserved leaf like
 * "folder/nul .png" becomes "folder/image.png" instead of promoting "folder" to a filename.
 */
export function sanitizeRelativeDownloadPath(rawPath) {
  const rawSegs = String(rawPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..');

  if (rawSegs.length === 0) return 'image.png';

  const rawLeaf = rawSegs.pop();
  const folderSegs = [];
  for (const rawFolder of rawSegs) {
    const cleanFolder = sanitizeFilenameSegment(rawFolder, '', 80);
    if (cleanFolder) folderSegs.push(cleanFolder);
    if (folderSegs.length >= 4) break;
  }

  const safeLeaf = sanitizeFilenameSegment(rawLeaf, 'image.png', 120);
  return folderSegs.length > 0 ? `${folderSegs.join('/')}/${safeLeaf}` : safeLeaf;
}
