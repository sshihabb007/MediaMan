import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { buildExtension } from './build.mjs';
import {
  DEFAULT_LOCAL_KEY_FILENAME,
  isDirectExecution,
  normalizePrivateKeyObject,
  packCrx3,
  parseStrictCliArgs,
} from './crx3.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RELEASE_DIR = path.join(ROOT, 'release');
const CHROME_VERSION_PATTERN = /^\d+(?:\.\d+){0,3}$/;

const CRC_TABLE = (() => {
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

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectFiles(dir, prefix = '') {
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => compareCodePoints(a.name, b.name));
  const files = [];
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...collectFiles(abs, rel));
    } else if (entry.isFile()) {
      files.push({ abs, rel });
    }
  }
  return files;
}

function resolveBuildDate() {
  const rawEpoch = process.env.SOURCE_DATE_EPOCH;
  if (rawEpoch !== undefined && /^\d+$/.test(rawEpoch.trim())) {
    return new Date(Number(rawEpoch.trim()) * 1000);
  }
  return new Date();
}

function encodeDosDateTime(date) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime =
    ((date.getUTCHours() & 0x1f) << 11) |
    ((date.getUTCMinutes() & 0x3f) << 5) |
    ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getUTCMonth() + 1) & 0x0f) << 5) |
    (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let centralSize = 0;
  const now = encodeDosDateTime(resolveBuildDate());

  for (const { rel, data } of entries) {
    const nameBuf = Buffer.from(rel, 'utf8');
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(now.dosTime, 10);
    localHeader.writeUInt16LE(now.dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(now.dosTime, 12);
    centralHeader.writeUInt16LE(now.dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, payload);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
    centralSize += centralHeader.length + nameBuf.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function readKeyFileStrict(keyPath, label) {
  const resolved = path.resolve(keyPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`CRX signing key file not found (${label}): ${resolved}`);
  }
  if (process.platform !== 'win32') {
    const mode = fs.statSync(resolved).mode & 0o077;
    if (mode !== 0) {
      console.warn(
        `[MediaMan] Warning: CRX signing key ${resolved} has permissive POSIX permissions; run "chmod 600 ${resolved}".`
      );
    }
  }
  return { key: fs.readFileSync(resolved, 'utf8'), source: label };
}

function resolveSigningKey({ privateKey, keyPath, allowDefaultKeyFile = true } = {}) {
  if (privateKey !== undefined && privateKey !== null) {
    return { key: privateKey, source: 'option:privateKey' };
  }
  if (keyPath) {
    return readKeyFileStrict(keyPath, '--key');
  }
  if (typeof process.env.CRX_PRIVATE_KEY === 'string' && process.env.CRX_PRIVATE_KEY.trim()) {
    return { key: process.env.CRX_PRIVATE_KEY, source: 'env:CRX_PRIVATE_KEY' };
  }
  if (typeof process.env.CRX_PRIVATE_KEY_PATH === 'string' && process.env.CRX_PRIVATE_KEY_PATH.trim()) {
    return readKeyFileStrict(process.env.CRX_PRIVATE_KEY_PATH.trim(), 'env:CRX_PRIVATE_KEY_PATH');
  }
  if (allowDefaultKeyFile) {
    const defaultPath = path.join(ROOT, DEFAULT_LOCAL_KEY_FILENAME);
    if (fs.existsSync(defaultPath)) {
      return readKeyFileStrict(defaultPath, 'default');
    }
  }
  return null;
}

export async function packageExtension({
  outDir = RELEASE_DIR,
  distDir,
  privateKey,
  keyPath,
  requireCrx = false,
  noCrx = false,
  allowDefaultKeyFile = true,
} = {}) {
  if (noCrx && requireCrx) {
    throw new Error('Cannot combine --no-crx with --require-crx');
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const version = String(manifest.version || '').trim();
  if (!CHROME_VERSION_PATTERN.test(version)) {
    throw new Error(`Invalid manifest.json version "${version}" (expected Chrome numeric version)`);
  }

  // Resolve and validate signing key UPFRONT before building or writing any release files
  const resolvedKey = noCrx ? null : resolveSigningKey({ privateKey, keyPath, allowDefaultKeyFile });
  if (!resolvedKey && requireCrx) {
    throw new Error(
      'CRX signing key is required (--require-crx), but none was provided via --key, CRX_PRIVATE_KEY, CRX_PRIVATE_KEY_PATH, or .crx-key.pem'
    );
  }
  const validatedKeyObj = resolvedKey ? normalizePrivateKeyObject(resolvedKey.key) : null;

  const buildRes = await buildExtension({ minify: true, ...(distDir ? { distDir } : {}) });
  const fileList = collectFiles(buildRes.dist).map(({ abs, rel }) => ({
    rel,
    data: fs.readFileSync(abs),
  }));

  // Build ZIP and CRX3 in memory first so failures never leave partial/stale artifacts on disk
  const zipBuf = buildZipBuffer(fileList);
  const zipSha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');
  const packedCrx = validatedKeyObj ? packCrx3(zipBuf, validatedKeyObj) : null;

  fs.mkdirSync(outDir, { recursive: true });
  const archiveName = `MediaMan-v${version}.zip`;
  const archivePath = path.join(outDir, archiveName);
  fs.writeFileSync(archivePath, zipBuf);

  let crxName = null;
  let crxPath = null;
  let crxBytes = 0;
  let crxSha256 = null;
  let extensionId = null;

  if (packedCrx) {
    crxName = `MediaMan-v${version}.crx`;
    crxPath = path.join(outDir, crxName);
    fs.writeFileSync(crxPath, packedCrx.crxBuffer);
    crxBytes = packedCrx.crxBuffer.length;
    crxSha256 = packedCrx.sha256;
    extensionId = packedCrx.extensionId;
  }

  return {
    version,
    archiveName,
    archivePath,
    bytes: zipBuf.length,
    zipSha256,
    fileCount: fileList.length,
    crxName,
    crxPath,
    crxBytes,
    crxSha256,
    extensionId,
    keySource: resolvedKey ? resolvedKey.source : null,
  };
}

if (isDirectExecution(import.meta.url)) {
  const { values, positionals } = parseStrictCliArgs(process.argv.slice(2), {
    key: { type: 'string' },
    'out-dir': { type: 'string' },
    'dist-dir': { type: 'string' },
    'require-crx': { type: 'boolean' },
    'no-crx': { type: 'boolean' },
  });
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional argument(s): ${positionals.join(' ')}`);
  }

  const res = await packageExtension({
    outDir: values['out-dir'] || RELEASE_DIR,
    distDir: values['dist-dir'],
    keyPath: values.key,
    requireCrx: Boolean(values['require-crx']),
    noCrx: Boolean(values['no-crx']),
  });
  console.log(
    `Packaged ${res.archiveName} (${res.fileCount} files, ${res.bytes} bytes, sha256=${res.zipSha256}) -> ${res.archivePath}`
  );
  if (res.crxPath) {
    console.log(
      `Signed   ${res.crxName} (${res.crxBytes} bytes, id=${res.extensionId}, sha256=${res.crxSha256}) -> ${res.crxPath}`
    );
  } else if (!values['no-crx']) {
    console.log(
      'Skipped  .crx package (no signing key found; run "npm run crx:keygen" or set CRX_PRIVATE_KEY to build signed .crx releases)'
    );
  }
}
