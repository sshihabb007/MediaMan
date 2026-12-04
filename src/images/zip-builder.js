/**
 * Clean-room zero-dependency PKZIP STORE archive builder & hardened filename sanitizer.
 * Produces standard UTF-8 (flag 0x0800) ZIP archives with IEEE 802.3 CRC-32,
 * local DOS timestamps, zero-copy Blob assembly, and ZIP32 overflow bounds checks.
 */

import {
  sanitizeFilenameSegment,
  utf8ByteLength,
  truncateUtf8,
} from './url-safety.js';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const encoder = new TextEncoder();

export function computeCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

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

export function deduplicateEntryName(usedLowerSet, desiredName, nextCounterMap = null) {
  const MAX_NAME_BYTES = 180;
  const clean = sanitizeFilenameSegment(desiredName, 'image.bin', MAX_NAME_BYTES);
  const lower = clean.toLowerCase();
  if (!usedLowerSet.has(lower)) {
    usedLowerSet.add(lower);
    return clean;
  }
  const dotIdx = clean.lastIndexOf('.');
  const hasExt = dotIdx > 0 && dotIdx >= clean.length - 8;
  const rawStem = hasExt ? clean.slice(0, dotIdx) : clean;
  const ext = hasExt ? clean.slice(dotIdx) : '';
  const extBytes = utf8ByteLength(ext);
  const key = `${rawStem.toLowerCase()}|${ext.toLowerCase()}`;
  let n = nextCounterMap?.get(key) || 1;

  for (; n < 100000; n++) {
    const suffix = ` (${n})`;
    const safeStem = truncateUtf8(rawStem, Math.max(8, MAX_NAME_BYTES - extBytes - utf8ByteLength(suffix)));
    const candidate = `${safeStem}${suffix}${ext}`;
    const candLower = candidate.toLowerCase();
    if (!usedLowerSet.has(candLower)) {
      usedLowerSet.add(candLower);
      nextCounterMap?.set(key, n + 1);
      return candidate;
    }
  }

  const fallback = `${truncateUtf8(rawStem, 120)}_${Date.now()}${ext}`;
  usedLowerSet.add(fallback.toLowerCase());
  return fallback;
}

function dateToDos(dateObj) {
  const d = dateObj instanceof Date && !Number.isNaN(dateObj.getTime()) ? dateObj : new Date();
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosTime =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    (Math.floor(d.getSeconds() / 2) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0x0f) << 5) |
    (d.getDate() & 0x1f);
  return { dosTime: dosTime & 0xffff, dosDate: dosDate & 0xffff };
}

export function createZipBuilder({ blobBacked = false } = {}) {
  const entries = [];
  const usedLowerNames = new Set();
  const nextCounterMap = new Map();
  let totalPayloadBytes = 0;

  function makeLocalHeader(nameBytes, byteLength, crc, dosTime, dosDate) {
    const localHdr = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(localHdr.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, dosTime, true);
    view.setUint16(12, dosDate, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, byteLength, true);
    view.setUint32(22, byteLength, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, 0, true);
    localHdr.set(nameBytes, 30);
    return localHdr;
  }

  function buildParts() {
    const MAX_UINT16 = 0xffff;
    const MAX_UINT32 = 0xffffffff;
    if (entries.length > MAX_UINT16) {
      throw new RangeError(`ZIP32 archive cannot exceed ${MAX_UINT16} entries.`);
    }

    const parts = [];
    const offsets = new Array(entries.length);
    let pos = 0;

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.byteLength > MAX_UINT32 || pos > MAX_UINT32) {
        throw new RangeError('ZIP32 archive exceeds 4 GiB size/offset limit.');
      }
      offsets[i] = pos;
      if (e.blobPart) {
        parts.push(e.blobPart);
        pos += 30 + e.nameBytes.length + e.byteLength;
      } else {
        const localHdr = makeLocalHeader(e.nameBytes, e.byteLength, e.crc, e.dosTime, e.dosDate);
        parts.push(localHdr);
        if (e.byteLength > 0) parts.push(e.bytes);
        pos += localHdr.length + e.byteLength;
      }
    }

    if (pos > MAX_UINT32) {
      throw new RangeError('ZIP32 central directory offset exceeds 4 GiB limit.');
    }

    const centralStart = pos;
    let centralSize = 0;
    for (const e of entries) centralSize += 46 + e.nameBytes.length;
    if (centralSize > MAX_UINT32) {
      throw new RangeError('ZIP32 central directory size exceeds 4 GiB limit.');
    }

    const tail = new Uint8Array(centralSize + 22);
    const tView = new DataView(tail.buffer);
    let tPos = 0;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      tView.setUint32(tPos, 0x02014b50, true);
      tView.setUint16(tPos + 4, 20, true);
      tView.setUint16(tPos + 6, 20, true);
      tView.setUint16(tPos + 8, 0x0800, true);
      tView.setUint16(tPos + 10, 0, true);
      tView.setUint16(tPos + 12, e.dosTime, true);
      tView.setUint16(tPos + 14, e.dosDate, true);
      tView.setUint32(tPos + 16, e.crc, true);
      tView.setUint32(tPos + 20, e.byteLength, true);
      tView.setUint32(tPos + 24, e.byteLength, true);
      tView.setUint16(tPos + 28, e.nameBytes.length, true);
      tView.setUint16(tPos + 30, 0, true);
      tView.setUint16(tPos + 32, 0, true);
      tView.setUint16(tPos + 34, 0, true);
      tView.setUint16(tPos + 36, 0, true);
      tView.setUint32(tPos + 38, 0, true);
      tView.setUint32(tPos + 42, offsets[i], true);
      tPos += 46;
      tail.set(e.nameBytes, tPos);
      tPos += e.nameBytes.length;
    }

    tView.setUint32(tPos, 0x06054b50, true);
    tView.setUint16(tPos + 4, 0, true);
    tView.setUint16(tPos + 6, 0, true);
    tView.setUint16(tPos + 8, entries.length, true);
    tView.setUint16(tPos + 10, entries.length, true);
    tView.setUint32(tPos + 12, centralSize, true);
    tView.setUint32(tPos + 16, centralStart, true);
    tView.setUint16(tPos + 20, 0, true);

    parts.push(tail);
    return { parts, totalSize: centralStart + tail.length };
  }

  return {
    addFile(rawName, dataBytes, modifiedDate = new Date()) {
      if (entries.length >= 0xffff) {
        throw new RangeError('ZIP32 archive cannot exceed 65535 entries.');
      }
      const bytes =
        dataBytes instanceof Uint8Array
          ? dataBytes
          : dataBytes instanceof ArrayBuffer
            ? new Uint8Array(dataBytes)
            : new Uint8Array(0);
      const uniqueName = deduplicateEntryName(usedLowerNames, rawName, nextCounterMap);
      const nameBytes = encoder.encode(uniqueName);
      const crc = computeCrc32(bytes);
      const dos = dateToDos(modifiedDate);
      const byteLength = bytes.length;
      totalPayloadBytes += byteLength;

      if (blobBacked && typeof Blob !== 'undefined') {
        const localHdr = makeLocalHeader(nameBytes, byteLength, crc, dos.dosTime, dos.dosDate);
        const blobPart = byteLength > 0 ? new Blob([localHdr, bytes]) : new Blob([localHdr]);
        entries.push({
          name: uniqueName,
          nameBytes,
          byteLength,
          blobPart,
          crc,
          dosTime: dos.dosTime,
          dosDate: dos.dosDate,
        });
      } else {
        entries.push({
          name: uniqueName,
          nameBytes,
          byteLength,
          bytes,
          crc,
          dosTime: dos.dosTime,
          dosDate: dos.dosDate,
        });
      }
      return uniqueName;
    },

    getCount() {
      return entries.length;
    },

    getTotalBytes() {
      return totalPayloadBytes;
    },

    buildUint8Array() {
      if (blobBacked) {
        throw new Error('buildUint8Array() is not available on blobBacked ZIP builders; use buildBlob().');
      }
      const { parts, totalSize } = buildParts();
      const out = new Uint8Array(totalSize);
      let offset = 0;
      for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
      }
      return out;
    },

    buildBlob() {
      const { parts } = buildParts();
      const blob = new Blob(parts, { type: 'application/zip' });
      entries.length = 0;
      return blob;
    },
  };
}
