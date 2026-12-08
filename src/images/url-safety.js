/**
 * Clean-room URL safety, full IPv4/IPv6 CIDR & intranet SSRF protection,
 * image magic-byte verification, exact binary header dimension parser (PNG/GIF/WebP/BMP/ICO/JPEG+EXIF/SVG),
 * exact data-URL byte sizing, and canonical filename/download path sanitization for MediaMan.
 */

export const RESERVED_WIN_RE = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;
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
 * including multi-dot, superscript, or space-padded forms like "nul .png" or "con .a.b.c.png".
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
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    return Boolean(u.hostname);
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
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPrivateOrLocalIpv4Octets((g[6] >>> 8) & 0xff, g[6] & 0xff, (g[7] >>> 8) & 0xff, g[7] & 0xff);
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return isPrivateOrLocalIpv4Octets((g[6] >>> 8) & 0xff, g[6] & 0xff, (g[7] >>> 8) & 0xff, g[7] & 0xff);
  }
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true;
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  if (g[0] === 0x2001 && g[1] === 0) return true;
  if (g[0] === 0x2002) {
    if (isPrivateOrLocalIpv4Octets((g[1] >>> 8) & 0xff, g[1] & 0xff, (g[2] >>> 8) & 0xff, g[2] & 0xff)) {
      return true;
    }
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  return false;
}

const DISALLOWED_LOCAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
  '.arpa',
  '.lan',
  '.home',
  '.corp',
  '.intranet',
];

const DISALLOWED_EXACT_HOSTS = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
]);

/**
 * Checks whether a URL targets loopback, link-local, RFC1918, CGNAT, NAT64, 6to4-private,
 * IPv4-translated/mapped private, single-label intranet, embedded-credential, or internal hosts.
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
  if (u.username || u.password) return true;

  if (allowedSameOrigin && u.origin === allowedSameOrigin) {
    return false;
  }

  let host = String(u.hostname || '').toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (!host) return true;

  if (DISALLOWED_EXACT_HOSTS.has(host)) return true;
  for (const suffix of DISALLOWED_LOCAL_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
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
    if (!groups) return true;
    return isDisallowedIpv6Groups(groups);
  }

  // Reject single-label intranet / container / Docker hostnames (e.g. http://intranet/, http://router/)
  if (!host.includes('.')) return true;

  return false;
}

const MULTI_TENANT_PUBLIC_SUFFIXES = new Set([
  'github.io',
  'gitlab.io',
  'githubusercontent.com',
  'pages.dev',
  'workers.dev',
  'r2.dev',
  'cloudflarestorage.com',
  'vercel.app',
  'netlify.app',
  'herokuapp.com',
  'onrender.com',
  'fly.dev',
  'railway.app',
  'web.app',
  'firebaseapp.com',
  'appspot.com',
  'azurewebsites.net',
  'amazonaws.com',
  'cloudfront.net',
  'blogspot.com',
  'wordpress.com',
  'tumblr.com',
  'medium.com',
  'substack.com',
  'notion.site',
  'myshopify.com',
  'wixsite.com',
  'squarespace.com',
  'github.dev',
  'glitch.me',
  'replit.dev',
  'supabase.co',
  'digitaloceanspaces.com',
  'backblazeb2.com',
  'googleapis.com',
  'storage.googleapis.com',
  'commondatastorage.googleapis.com',
  'firebasestorage.googleapis.com',
  'core.windows.net',
  'blob.core.windows.net',
  'file.core.windows.net',
  'web.core.windows.net',
  'dfs.core.windows.net',
  'azurestaticapps.net',
  'azureedge.net',
  's3.amazonaws.com',
  'amplifyapp.com',
  'run.app',
  'cloudfunctions.net',
  'deno.dev',
  'hf.space',
  'googleusercontent.com',
  'itch.io',
  'ngrok-free.app',
  'ngrok.io',
  'trycloudflare.com',
  'ondigitalocean.app',
  'b-cdn.net',
  'surge.sh',
  'bitbucket.io',
  'neocities.org',
  'csb.app',
  'eu.org',
  'duckdns.org',
  'uk.com',
  'us.com',
  'de.com',
  'eu.com',
  'uk.net',
  'gb.com',
  'cn.com',
  'br.com',
  'ru.com',
  'sa.com',
  'za.com',
  'co.com',
  'imgix.net',
  'fastly.net',
  'fastlylb.net',
  'akamaized.net',
  'akamaihd.net',
  'edgesuite.net',
  'edgekey.net',
  'azurefd.net',
  'trafficmanager.net',
  'cdn77.org',
  'kxcdn.com',
  'wpengine.com',
  'pantheonsite.io',
  'kinsta.cloud',
  'ngrok.app',
  'ngrok-free.dev',
  'repl.co',
  'codesandbox.io',
  'stackblitz.io',
  'ddns.net',
  'no-ip.org',
  'localtunnel.me',
  'loca.lt',
  'cloudinary.com',
  'ctfassets.net',
  'sanity.io',
  'shopify.com',
  'wixstatic.com',
  'squarespace-cdn.com',
  'vercel-storage.com',
  'nip.io',
  'sslip.io',
  'xip.io',
  'localtest.me',
  'lvh.me',
]);

const MULTI_TENANT_SLD_PREFIXES = new Set([
  'blogspot',
]);

const MULTI_PART_CCTLD_SLDS = new Set([
  'co', 'com', 'org', 'net', 'gov', 'govt', 'edu', 'ac', 'mil',
  'or', 'ne', 'go', 'gr', 'ad', 'lg', 'ed', 'gouv', 'gv',
  'me', 'ltd', 'plc', 'sch', 'school', 'nhs', 'police', 'mod',
  'gob', 'nom', 'ind', 'gen', 'asn', 'nic', 'biz', 'info', 'id', 'web', 'in',
]);

/**
 * Checks whether `targetUrl` is schemefully same-origin or same-site with `sourceOrigin`,
 * refusing HTTP↔HTTPS downgrades/upgrades and refusing cross-tenant sharing across public
 * multi-tenant hosting suffixes (e.g. `*.github.io`, `*.vercel.app`, `*.amazonaws.com`,
 * `*.storage.googleapis.com`, `*.blob.core.windows.net`, `*.blogspot.co.uk`).
 */
export function isSameOriginOrSite(targetUrl, sourceOrigin) {
  if (!targetUrl || !sourceOrigin) return false;
  try {
    const t = new URL(targetUrl);
    const s = new URL(sourceOrigin);
    // Schemeful same-site + port parity: never cross HTTP <-> HTTPS or non-matching ports
    if (t.protocol !== s.protocol) return false;
    if (t.origin === s.origin) return true;
    if (t.port !== s.port) return false;
    const tHost = t.hostname.toLowerCase().replace(/\.+$/, '');
    const sHost = s.hostname.toLowerCase().replace(/\.+$/, '');
    if (!tHost || !sHost || tHost.includes(':') || sHost.includes(':')) return false;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(tHost) || /^\d+\.\d+\.\d+\.\d+$/.test(sHost)) return false;
    const tParts = tHost.split('.');
    const sParts = sHost.split('.');
    if (tParts.length < 2 || sParts.length < 2) return false;

    const isMultiTenantHost = (parts) => {
      const len = parts.length;
      if (len >= 2 && MULTI_TENANT_PUBLIC_SUFFIXES.has(parts.slice(-2).join('.'))) return true;
      if (len >= 3 && MULTI_TENANT_PUBLIC_SUFFIXES.has(parts.slice(-3).join('.'))) return true;
      if (len >= 4 && MULTI_TENANT_PUBLIC_SUFFIXES.has(parts.slice(-4).join('.'))) return true;
      // Country-code multi-tenant blogging platforms (e.g. *.blogspot.co.uk, *.blogspot.jp)
      if (len >= 3 && parts[len - 1].length === 2) {
        if (MULTI_TENANT_SLD_PREFIXES.has(parts[len - 2])) return true;
        if (len >= 4 && MULTI_PART_CCTLD_SLDS.has(parts[len - 2]) && MULTI_TENANT_SLD_PREFIXES.has(parts[len - 3])) {
          return true;
        }
      }
      return false;
    };

    // Multi-tenant hosting suffixes require exact host equality (never cross-tenant cookie sharing)
    if (isMultiTenantHost(tParts) || isMultiTenantHost(sParts)) {
      return tHost === sHost;
    }

    const tIsMulti = tParts.length >= 3 && tParts[tParts.length - 1].length === 2 && MULTI_PART_CCTLD_SLDS.has(tParts[tParts.length - 2]);
    const sIsMulti = sParts.length >= 3 && sParts[sParts.length - 1].length === 2 && MULTI_PART_CCTLD_SLDS.has(sParts[sParts.length - 2]);
    const labelCount = tIsMulti || sIsMulti ? 3 : 2;
    if (tParts.length < labelCount || sParts.length < labelCount) return false;
    return tParts.slice(-labelCount).join('.') === sParts.slice(-labelCount).join('.');
  } catch {
    return false;
  }
}

/**
 * Computes exact decoded byte size of a `data:` URL without allocating decoded binary buffers.
 */
export function computeDataUrlByteSize(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return 0;
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return 0;
  const meta = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  if (!payload) return 0;
  if (/;base64/i.test(meta)) {
    // Strip ASCII whitespace if present
    let cleanLen = payload.length;
    let last1 = '';
    let last2 = '';
    if (/\s/.test(payload)) {
      const compact = payload.replace(/\s+/g, '');
      cleanLen = compact.length;
      last1 = compact.slice(-1);
      last2 = compact.slice(-2);
    } else {
      last1 = payload.slice(-1);
      last2 = payload.slice(-2);
    }
    const pad = last2 === '==' ? 2 : last1 === '=' ? 1 : 0;
    return Math.max(0, Math.floor((cleanLen * 3) / 4) - pad);
  }
  try {
    return textEncoder.encode(decodeURIComponent(payload)).length;
  } catch {
    return textEncoder.encode(payload).length;
  }
}

function stripSvgLeadingHeader(bytes, maxScan = 4096) {
  let startOffset = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    startOffset = 3;
  }
  const headEnd = Math.min(bytes.length, startOffset + maxScan);
  let head = '';
  for (let i = startOffset; i < headEnd; i++) head += String.fromCharCode(bytes[i]);
  let s = head.trimStart();
  // Strip leading XML declarations, comments, and DOCTYPE in linear passes
  for (let pass = 0; pass < 12; pass++) {
    const before = s;
    if (s.startsWith('<?')) {
      const end = s.indexOf('?>');
      if (end < 0) break;
      s = s.slice(end + 2).trimStart();
    } else if (s.startsWith('<!--')) {
      const end = s.indexOf('-->');
      if (end < 0) break;
      s = s.slice(end + 3).trimStart();
    } else if (/^<!doctype\s+/i.test(s)) {
      const end = s.indexOf('>');
      if (end < 0) break;
      s = s.slice(end + 1).trimStart();
    }
    if (s === before) break;
  }
  return s;
}

const VALID_BMP_DIB_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);

export function detectFormatFromBytes(bytes, mimeHint = '') {
  if (bytes && bytes.length >= 4) {
    if (
      bytes.length >= 8 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    ) {
      return 'PNG';
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'JPG';
    if (
      bytes.length >= 6 &&
      bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
    ) {
      return 'GIF';
    }
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'WEBP';
    }
    // Require valid 26+ byte BMP with recognized DIB header size (blocks "BM<html>..." polyglots)
    if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
      const dibSize = (bytes[14] | (bytes[15] << 8) | (bytes[16] << 16) | (bytes[17] << 24)) >>> 0;
      if (VALID_BMP_DIB_SIZES.has(dibSize)) return 'BMP';
    }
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
      const boxSize = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
      const majorBrand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
      if (majorBrand === 'avif' || majorBrand === 'avis') return 'AVIF';
      // Scan compatible brands inside the ftyp box (handles miaf/mif1 major-brand AVIF without misclassifying HEIC)
      const limit = Math.min(bytes.length, boxSize >= 16 ? boxSize : boxSize === 0 ? 64 : 12, 64);
      for (let off = 16; off + 4 <= limit; off += 4) {
        const compat = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]).toLowerCase();
        if (compat === 'avif' || compat === 'avis') return 'AVIF';
      }
    }

    // SVG inspection: supports up to 4096 bytes of XML prolog/comments and namespace-prefixed <svg:svg>
    const stripped = stripSvgLeadingHeader(bytes, 4096);
    if (/^<(?:[a-z0-9_-]+:)?svg(?=[\s/>])/i.test(stripped)) {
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

function readU16BE(b, off) {
  return (b[off] << 8) | b[off + 1];
}
function readU16LE(b, off) {
  return b[off] | (b[off + 1] << 8);
}
function readU32BE(b, off) {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
}
function readU32LE(b, off) {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
}
function readI32LE(b, off) {
  return b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24);
}

function parseExifOrientation(bytes, tiffStart, segEnd) {
  if (tiffStart + 8 > segEnd) return 1;
  const little = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
  const big = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
  if (!little && !big) return 1;
  const u16 = little ? readU16LE : readU16BE;
  const u32 = little ? readU32LE : readU32BE;
  if (u16(bytes, tiffStart + 2) !== 0x002a) return 1;
  const ifdOffset = u32(bytes, tiffStart + 4);
  const ifdStart = tiffStart + ifdOffset;
  if (ifdStart + 2 > segEnd) return 1;
  const entries = Math.min(u16(bytes, ifdStart), 128);
  for (let i = 0; i < entries; i++) {
    const pos = ifdStart + 2 + i * 12;
    if (pos + 12 > segEnd) break;
    if (u16(bytes, pos) === 0x0112) {
      return u16(bytes, pos + 8);
    }
  }
  return 1;
}

function parseCssLengthPx(raw) {
  if (!raw) return 0;
  const m = String(raw).trim().match(/^(\d+(?:\.\d+)?)(px|pt|pc|in|cm|mm)?$/i);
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
}

/**
 * Parses exact intrinsic pixel dimensions from the leading binary header bytes of an image
 * (PNG, GIF, WebP VP8/VP8L/VP8X, BMP, ICO max entry, JPEG SOF + EXIF orientation swap, and SVG).
 * Returns { width, height } or null when dimensions cannot be determined from the provided bytes.
 */
export function parseImageHeaderDimensions(bytes) {
  if (!bytes || bytes.length < 10) return null;
  const fmt = detectFormatFromBytes(bytes, '');

  if (fmt === 'PNG' && bytes.length >= 24) {
    // Verify IHDR chunk at offset 12..15
    if (bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52) {
      const w = readU32BE(bytes, 16);
      const h = readU32BE(bytes, 20);
      if (w > 0 && h > 0 && w <= 100000 && h <= 100000) return { width: w, height: h };
    }
    return null;
  }

  if (fmt === 'GIF' && bytes.length >= 10) {
    const w = readU16LE(bytes, 6);
    const h = readU16LE(bytes, 8);
    if (w > 0 && h > 0) return { width: w, height: h };
    return null;
  }

  if (fmt === 'BMP' && bytes.length >= 26) {
    const dibSize = readU32LE(bytes, 14);
    let w = 0;
    let h = 0;
    if (dibSize === 12) {
      w = readU16LE(bytes, 18);
      h = readU16LE(bytes, 20);
    } else if (dibSize >= 40) {
      w = Math.abs(readI32LE(bytes, 18));
      h = Math.abs(readI32LE(bytes, 22));
    }
    if (w > 0 && h > 0 && w <= 100000 && h <= 100000) return { width: w, height: h };
    return null;
  }

  if (fmt === 'ICO' && bytes.length >= 22) {
    const count = Math.min(readU16LE(bytes, 4), 64);
    let maxW = 0;
    let maxH = 0;
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 16;
      if (off + 4 > bytes.length) break;
      const w = bytes[off] === 0 ? 256 : bytes[off];
      const h = bytes[off + 1] === 0 ? 256 : bytes[off + 1];
      if (w * h > maxW * maxH) {
        maxW = w;
        maxH = h;
      }
    }
    if (maxW > 0 && maxH > 0) return { width: maxW, height: maxH };
    return null;
  }

  if (fmt === 'WEBP' && bytes.length >= 25) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      if (w > 0 && h > 0) return { width: w, height: h };
    } else if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const b0 = bytes[21];
      const b1 = bytes[22];
      const b2 = bytes[23];
      const b3 = bytes[24];
      const w = 1 + (((b1 & 0x3f) << 8) | b0);
      const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      if (w > 0 && h > 0) return { width: w, height: h };
    } else if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const w = readU16LE(bytes, 26) & 0x3fff;
      const h = readU16LE(bytes, 28) & 0x3fff;
      if (w > 0 && h > 0) return { width: w, height: h };
    }
    return null;
  }

  if (fmt === 'JPG') {
    let offset = 2;
    let orientation = 1;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) break;
      const marker = bytes[offset++];
      // Standalone markers (SOI, EOI, RST0..7, TEM)
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        if (marker === 0xd9) break;
        continue;
      }
      if (marker === 0xda) break; // SOS — image data begins
      if (offset + 2 > bytes.length) break;
      const segLen = readU16BE(bytes, offset);
      if (segLen < 2) break;
      const segEnd = Math.min(bytes.length, offset + segLen);

      // APP1 Exif orientation check
      if (
        marker === 0xe1 &&
        offset + 8 <= segEnd &&
        bytes[offset + 2] === 0x45 && bytes[offset + 3] === 0x78 &&
        bytes[offset + 4] === 0x69 && bytes[offset + 5] === 0x66 &&
        bytes[offset + 6] === 0x00 && bytes[offset + 7] === 0x00
      ) {
        orientation = parseExifOrientation(bytes, offset + 8, segEnd);
      }

      // SOF0..SOF15 (excluding DHT 0xC4, JPG 0xC8, DAC 0xCC)
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc &&
        offset + 7 <= bytes.length
      ) {
        const h = readU16BE(bytes, offset + 3);
        const w = readU16BE(bytes, offset + 5);
        if (w > 0 && h > 0) {
          // EXIF orientations 5..8 rotate 90°/270°, swapping displayed width and height
          return orientation >= 5 && orientation <= 8
            ? { width: h, height: w }
            : { width: w, height: h };
        }
        return null;
      }
      offset += segLen;
    }
    return null;
  }

  if (fmt === 'AVIF') {
    // Bounded ISOBMFF container walk: meta (fullbox) -> iprp -> ipco -> ispe (spatial extents)
    let bestW = 0;
    let bestH = 0;
    let irotQuarters = 0;
    let boxesVisited = 0;
    const walkBoxes = (start, end, depth) => {
      if (depth > 5 || boxesVisited >= 256) return;
      let off = start;
      while (off + 8 <= end && boxesVisited < 256) {
        boxesVisited++;
        let size = readU32BE(bytes, off);
        const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
        let hdrLen = 8;
        if (size === 1) {
          if (off + 16 > end) break;
          const hi = readU32BE(bytes, off + 8);
          const lo = readU32BE(bytes, off + 12);
          if (hi > 0) break;
          size = lo;
          hdrLen = 16;
        } else if (size === 0) {
          size = end - off;
        }
        if (size < hdrLen) break;
        const isContainer = type === 'meta' || type === 'iprp' || type === 'ipco';
        if (off + size > end && !isContainer) break;
        const boxEnd = Math.min(off + size, end);
        if (type === 'ispe' && boxEnd - (off + hdrLen) >= 12) {
          const w = readU32BE(bytes, off + hdrLen + 4);
          const h = readU32BE(bytes, off + hdrLen + 8);
          if (w > 0 && h > 0 && w <= 65536 && h <= 65536 && w * h > bestW * bestH) {
            bestW = w;
            bestH = h;
          }
        } else if (type === 'irot' && boxEnd - (off + hdrLen) >= 1) {
          irotQuarters = bytes[off + hdrLen] & 0x03;
        } else if (type === 'meta' && boxEnd - (off + hdrLen) >= 4) {
          walkBoxes(off + hdrLen + 4, boxEnd, depth + 1);
        } else if (type === 'iprp' || type === 'ipco') {
          walkBoxes(off + hdrLen, boxEnd, depth + 1);
        }
        off = boxEnd;
      }
    };
    walkBoxes(0, bytes.length, 0);
    if (bestW > 0 && bestH > 0) {
      return irotQuarters === 1 || irotQuarters === 3
        ? { width: bestH, height: bestW }
        : { width: bestW, height: bestH };
    }
    return null;
  }

  if (fmt === 'SVG') {
    const stripped = stripSvgLeadingHeader(bytes, 4096);
    const gt = stripped.indexOf('>');
    if (gt < 0) return null;
    const openTag = stripped.slice(0, gt + 1);
    const attrVal = (name) => {
      const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
      const m = openTag.match(re);
      return m ? (m[1] ?? m[2] ?? '') : '';
    };
    const pxW = parseCssLengthPx(attrVal('width'));
    const pxH = parseCssLengthPx(attrVal('height'));
    let vbW = 0;
    let vbH = 0;
    const vbRaw = attrVal('viewBox');
    if (vbRaw) {
      const parts = vbRaw.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
        vbW = parts[2];
        vbH = parts[3];
      }
    }
    let w = pxW;
    let h = pxH;
    if (w > 0 && h <= 0 && vbW > 0 && vbH > 0) h = (w * vbH) / vbW;
    else if (h > 0 && w <= 0 && vbW > 0 && vbH > 0) w = (h * vbW) / vbH;
    else if (w <= 0 && h <= 0) {
      w = vbW;
      h = vbH;
    }
    if (w > 0 && h > 0) return { width: Math.round(w), height: Math.round(h) };
    return null;
  }

  return null;
}

/**
 * Sanitizes a relative download path (optional subfolders + leaf filename) for chrome.downloads.
 */
export function sanitizeRelativeDownloadPath(rawPath, fallbackName = 'image.png') {
  const safeFallback = sanitizeFilenameSegment(fallbackName, 'image.png', 120);
  const rawStr = String(rawPath || '').replace(/\\/g, '/');
  const hasTrailingSlash = /\/+\s*$/.test(rawStr);
  const rawSegs = rawStr
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..');

  if (rawSegs.length === 0) return safeFallback;

  const rawLeaf = hasTrailingSlash ? '' : rawSegs.pop();
  const folderSegs = [];
  for (const rawFolder of rawSegs) {
    const cleanFolder = sanitizeFilenameSegment(rawFolder, '', 80);
    if (cleanFolder) folderSegs.push(cleanFolder);
    if (folderSegs.length >= 4) break;
  }

  const safeLeaf = rawLeaf ? sanitizeFilenameSegment(rawLeaf, safeFallback, 120) : safeFallback;
  return folderSegs.length > 0 ? `${folderSegs.join('/')}/${safeLeaf}` : safeLeaf;
}

/**
 * Splits a sanitized relative download path into its full path, leaf filename,
 * and whether a subfolder prefix is present.
 */
export function sanitizeFileName(rawName, fallbackName = 'image', maxBytes = 180) {
  return sanitizeFilenameSegment(rawName, fallbackName, maxBytes);
}

export function sanitizeFolderSegment(rawFolder) {
  const raw = String(rawFolder || '').trim();
  if (!raw) return '';
  return raw
    .split(/[\\/]+/)
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => sanitizeFilenameSegment(seg, '', 80))
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .slice(0, 4)
    .join('/');
}

export function parseRelativeDownloadPath(rawPath, fallbackName = 'image.png') {
  const safeFallback = sanitizeFilenameSegment(fallbackName, 'image.png', 120);
  const safePath = sanitizeRelativeDownloadPath(rawPath, safeFallback);
  const slashIdx = safePath.lastIndexOf('/');
  if (slashIdx === -1) {
    return { safePath, leafName: safePath || safeFallback, hasSubfolder: false };
  }
  return {
    safePath,
    leafName: safePath.slice(slashIdx + 1) || safeFallback,
    hasSubfolder: true,
  };
}
