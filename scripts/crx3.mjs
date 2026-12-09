import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/**
 * Chromium CRX3 specification constants
 * Reference: Chromium components/crx_file/{crx3.proto,crx_file.h,crx_creator.cc,crx_verifier.cc}
 */
export const CRX3_MAGIC = Buffer.from('Cr24', 'ascii');
export const CRX3_VERSION = 3;
export const CRX3_SIGNATURE_CONTEXT = Buffer.from('CRX3 SignedData\x00', 'ascii');
export const MIN_RSA_MODULUS_BITS = 2048;
export const MAX_RSA_MODULUS_BITS = 8192;
export const DEFAULT_RSA_MODULUS_BITS = 4096;
export const MAX_RSA_PUBLIC_EXPONENT = 0x100000001n;
export const MAX_CRX3_HEADER_BYTES = 1024 * 1024; // 1 MiB header cap (per crx3.proto guidance)
export const MAX_CRX3_PROOFS = 32;
export const DEFAULT_LOCAL_KEY_FILENAME = '.crx-key.pem';
export const DEFAULT_GITHUB_REPO = 'sshihabb007/MediaMan';

const CRX_ID_BYTE_LENGTH = 16;
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const CHROME_VERSION_SEGMENT_PATTERN = /^(?:0|[1-9]\d{0,4})$/;
const MAX_CHROME_VERSION_COMPONENT = 65535;
const CRX_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.crx$/;
const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/;
const XML_UNSAFE_CHARS_PATTERN = /[<>"'&\s\x00-\x1f\x7f]/;
const ASCII_ONLY_PATTERN = /^[\x21-\x7e]+$/;
const DEFAULT_MIN_CHROME_VERSION = '116.0.0.0';

function isValidChromeVersion(version) {
  if (typeof version !== 'string' || !version) return false;
  const parts = version.split('.');
  if (parts.length < 1 || parts.length > 4) return false;
  return parts.every((seg) => {
    if (!CHROME_VERSION_SEGMENT_PATTERN.test(seg)) return false;
    const n = Number(seg);
    return Number.isSafeInteger(n) && n >= 0 && n <= MAX_CHROME_VERSION_COMPONENT;
  });
}

function isValidSafeHttpsUrl(rawUrl) {
  if (
    typeof rawUrl !== 'string' ||
    !rawUrl ||
    XML_UNSAFE_CHARS_PATTERN.test(rawUrl) ||
    !ASCII_ONLY_PATTERN.test(rawUrl)
  ) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.port === '' &&
      parsed.search === '' &&
      parsed.hash === ''
    );
  } catch {
    return false;
  }
}
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_PROTOBUF_FIELD_NUMBER = 0x1fffffff; // 2^29 - 1
const MAX_PROTOBUF_TAG = 0xffffffffn;
const ZIP_LOCAL_FILE_MAGIC = 0x04034b50; // PK\x03\x04
const ZIP_CENTRAL_DIR_MAGIC = 0x02014b50; // PK\x01\x02
const ZIP_EOCD_MAGIC = 0x06054b50; // PK\x05\x06
const DISALLOWED_EOCD_TOKENS = Object.freeze([
  Buffer.from([0x50, 0x4b, 0x05, 0x06]), // kEocd
  Buffer.from([0x50, 0x4b, 0x06, 0x07]), // kEocd64
  Buffer.from([0x50, 0x4b, 0x06, 0x06]), // kEocd64Record
]);

// Protobuf field numbers from components/crx_file/crx3.proto
const HEADER_FIELD_SHA256_WITH_RSA = 2;
const HEADER_FIELD_SHA256_WITH_ECDSA = 3;
const HEADER_FIELD_SIGNED_HEADER_DATA = 10000;
const PROOF_FIELD_PUBLIC_KEY = 1;
const PROOF_FIELD_SIGNATURE = 2;
const SIGNED_DATA_FIELD_CRX_ID = 1;

function toBufferView(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

export function isDirectExecution(metaUrl) {
  if (!process.argv[1]) return false;
  const resolveReal = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const entry = resolveReal(process.argv[1]);
  const self = resolveReal(fileURLToPath(metaUrl));
  return process.platform === 'win32'
    ? entry.toLowerCase() === self.toLowerCase()
    : entry === self;
}

/**
 * Strict, Node 18.0-compatible CLI argument parser.
 * Supports `--flag value`, `--flag=value`, boolean `--flag`, and `--` end-of-options.
 * Rejects unknown flags, duplicate flags, and missing flag values.
 */
export function parseStrictCliArgs(argv, optionsSpec = {}) {
  const values = Object.create(null);
  const positionals = [];
  let endOfOptions = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (endOfOptions) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      endOfOptions = true;
      continue;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }
    if (!token.startsWith('--')) {
      throw new Error(`Unknown option: ${token}`);
    }

    const eqIdx = token.indexOf('=');
    const name = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
    const spec = Object.prototype.hasOwnProperty.call(optionsSpec, name) ? optionsSpec[name] : null;
    if (!spec) {
      throw new Error(`Unknown option: --${name}`);
    }
    if (Object.prototype.hasOwnProperty.call(values, name)) {
      throw new Error(`Duplicate option: --${name}`);
    }

    if (spec.type === 'boolean') {
      if (eqIdx !== -1) {
        throw new Error(`Option --${name} does not accept a value`);
      }
      values[name] = true;
    } else if (spec.type === 'string') {
      if (eqIdx !== -1) {
        const inlineVal = token.slice(eqIdx + 1);
        if (!inlineVal) {
          throw new Error(`Missing value for --${name}`);
        }
        values[name] = inlineVal;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next === '' || next === '--' || (next.startsWith('--') && next.length > 2)) {
          throw new Error(`Missing value for --${name}`);
        }
        values[name] = next;
        i++;
      }
    } else {
      throw new Error(`Invalid option spec for --${name}`);
    }
  }

  return { values, positionals };
}

export function encodeVarint(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('Protobuf varint must be a non-negative safe integer');
  }
  const out = [];
  let v = BigInt(value);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

export function encodeLengthDelimitedField(fieldNumber, payload) {
  if (
    !Number.isSafeInteger(fieldNumber) ||
    fieldNumber <= 0 ||
    fieldNumber > MAX_PROTOBUF_FIELD_NUMBER ||
    (fieldNumber >= 19000 && fieldNumber <= 19999)
  ) {
    throw new RangeError('Protobuf fieldNumber is out of valid range');
  }
  const data = toBufferView(payload);
  if (!data) {
    throw new TypeError('Protobuf length-delimited payload must be a Buffer or Uint8Array');
  }
  const tag = fieldNumber * 8 + 2; // wire type 2 (length-delimited)
  return Buffer.concat([encodeVarint(tag), encodeVarint(data.length), data]);
}

function decodeVarintBigInt(buf, offset, end) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  let count = 0;

  while (pos < end) {
    if (count >= 10) {
      throw new Error('Protobuf varint exceeds 64-bit limit');
    }
    const byte = buf[pos++];
    if (count === 9 && byte > 1) {
      throw new Error('Protobuf varint overflow');
    }
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
    count++;
  }
  throw new Error('Truncated protobuf varint');
}

function parseProtobufFields(buf, maxFields = 1024) {
  const fields = [];
  let offset = 0;
  const end = buf.length;

  while (offset < end) {
    if (fields.length >= maxFields) {
      throw new Error('Protobuf message exceeds maximum allowed field count');
    }
    const tagRes = decodeVarintBigInt(buf, offset, end);
    offset = tagRes.nextOffset;
    if (tagRes.value <= 0n || tagRes.value > MAX_PROTOBUF_TAG) {
      throw new Error('Protobuf tag out of 32-bit range');
    }
    const tagNum = Number(tagRes.value);
    const wireType = tagNum & 7;
    const fieldNumber = tagNum >>> 3;
    if (
      fieldNumber <= 0 ||
      fieldNumber > MAX_PROTOBUF_FIELD_NUMBER ||
      (fieldNumber >= 19000 && fieldNumber <= 19999)
    ) {
      throw new Error(`Invalid protobuf field number: ${fieldNumber}`);
    }

    if (wireType === 0) {
      const valRes = decodeVarintBigInt(buf, offset, end);
      offset = valRes.nextOffset;
      fields.push({ fieldNumber, wireType, value: valRes.value });
    } else if (wireType === 1) {
      if (offset + 8 > end) throw new Error('Truncated protobuf 64-bit field');
      fields.push({ fieldNumber, wireType, value: buf.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 2) {
      const lenRes = decodeVarintBigInt(buf, offset, end);
      offset = lenRes.nextOffset;
      const remaining = BigInt(end - offset);
      if (lenRes.value < 0n || lenRes.value > remaining) {
        throw new Error('Truncated protobuf length-delimited field');
      }
      const len = Number(lenRes.value);
      fields.push({ fieldNumber, wireType, value: buf.subarray(offset, offset + len) });
      offset += len;
    } else if (wireType === 5) {
      if (offset + 4 > end) throw new Error('Truncated protobuf 32-bit field');
      fields.push({ fieldNumber, wireType, value: buf.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
  return fields;
}

export function containsDisallowedEocdToken(headerBytes) {
  const buf = toBufferView(headerBytes);
  if (!buf) return false;
  return DISALLOWED_EOCD_TOKENS.some((token) => buf.indexOf(token) !== -1);
}

/**
 * Validate structural ZIP integrity:
 * - Starts with Local File Header (PK\x03\x04)
 * - Ends cleanly at a single-disk EOCD (PK\x05\x06) with exact comment length (no trailing polyglot bytes)
 * - Non-empty (>= 1 entry) with valid Central Directory signature (PK\x01\x02) at declared offset
 */
export function isValidZipPayload(input) {
  const buf = toBufferView(input);
  if (!buf || buf.length < 30 + 46 + 22) return false;
  if (buf.readUInt32LE(0) !== ZIP_LOCAL_FILE_MAGIC) return false;

  const minPos = Math.max(0, buf.length - 65557);
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) !== ZIP_EOCD_MAGIC) continue;
    const commentLen = buf.readUInt16LE(pos + 20);
    if (pos + 22 + commentLen !== buf.length) continue;

    const diskNum = buf.readUInt16LE(pos + 4);
    const cdStartDisk = buf.readUInt16LE(pos + 6);
    const diskEntries = buf.readUInt16LE(pos + 8);
    const totalEntries = buf.readUInt16LE(pos + 10);
    const cdSize = buf.readUInt32LE(pos + 12);
    const cdOffset = buf.readUInt32LE(pos + 16);

    if (diskNum !== 0 || cdStartDisk !== 0) continue;
    if (totalEntries === 0 || diskEntries !== totalEntries) continue;
    if (cdSize < 46 || cdOffset < 30 || cdOffset + cdSize > pos) continue;
    if (buf.readUInt32LE(cdOffset) !== ZIP_CENTRAL_DIR_MAGIC) continue;
    return true;
  }
  return false;
}

export function deriveCrxIdBytes(publicKeyDer) {
  const buf = toBufferView(publicKeyDer);
  if (!buf) {
    throw new TypeError('publicKeyDer must be a Buffer or Uint8Array');
  }
  return crypto.createHash('sha256').update(buf).digest().subarray(0, CRX_ID_BYTE_LENGTH);
}

export function encodeExtensionId(crxIdBytes) {
  const buf = toBufferView(crxIdBytes);
  if (!buf || buf.length !== CRX_ID_BYTE_LENGTH) {
    throw new RangeError(`crx_id must be exactly ${CRX_ID_BYTE_LENGTH} bytes`);
  }
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i];
    out += String.fromCharCode(97 + (byte >>> 4));
    out += String.fromCharCode(97 + (byte & 0x0f));
  }
  return out;
}

function validateRsaKeyDetails(keyObj) {
  const details = keyObj.asymmetricKeyDetails || {};
  const modulusLength = details.modulusLength || 0;
  if (modulusLength < MIN_RSA_MODULUS_BITS) {
    throw new Error(
      `CRX RSA key must be at least ${MIN_RSA_MODULUS_BITS} bits (received: ${modulusLength})`
    );
  }
  if (modulusLength > MAX_RSA_MODULUS_BITS) {
    throw new Error(
      `CRX RSA key exceeds maximum supported ${MAX_RSA_MODULUS_BITS} bits (received: ${modulusLength})`
    );
  }
  if (typeof details.publicExponent === 'bigint') {
    const exp = details.publicExponent;
    if (exp < 3n || (exp & 1n) === 0n || exp > MAX_RSA_PUBLIC_EXPONENT) {
      throw new Error('CRX RSA public exponent is outside safe bounds');
    }
  }
}

export function normalizePrivateKeyObject(privateKeyInput) {
  if (!privateKeyInput) {
    throw new Error('CRX signing private key is required');
  }

  let keyObj;
  if (privateKeyInput instanceof crypto.KeyObject) {
    keyObj = privateKeyInput;
  } else {
    const bufView = toBufferView(privateKeyInput);
    const raw = bufView
      ? bufView.toString('utf8')
      : typeof privateKeyInput === 'string'
        ? privateKeyInput
        : null;

    if (typeof raw !== 'string') {
      throw new Error('Invalid CRX private key type (expected PEM string, Buffer, or KeyObject)');
    }

    let trimmed = raw.trim();
    if (!trimmed) {
      throw new Error('CRX signing private key is empty');
    }

    // Support single-line CI secret formats: escaped "\n" PEM or base64-encoded PEM
    if (!trimmed.includes('-----BEGIN ')) {
      const compact = trimmed.replace(/\s+/g, '');
      if (/^[A-Za-z0-9+/=]+$/.test(compact) && compact.length >= 64) {
        const decoded = Buffer.from(compact, 'base64').toString('utf8').trim();
        if (decoded.includes('-----BEGIN ')) {
          trimmed = decoded;
        }
      }
    }
    if (trimmed.includes('\\n') && !trimmed.includes('\n')) {
      trimmed = trimmed.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
    }

    if (!trimmed.includes('-----BEGIN ')) {
      // Never echo raw secret input in error messages
      throw new Error('Invalid CRX private key format (expected PKCS#8 or PKCS#1 RSA PEM)');
    }

    try {
      keyObj = crypto.createPrivateKey({ key: trimmed, format: 'pem' });
    } catch {
      // Never leak underlying key material in error messages
      throw new Error('Failed to parse CRX private key (expected unencrypted RSA PEM)');
    }
  }

  if (keyObj.type !== 'private') {
    throw new Error('CRX signing key must be a private key');
  }
  if (keyObj.asymmetricKeyType !== 'rsa') {
    throw new Error(`CRX signing key must be RSA (received: ${keyObj.asymmetricKeyType || 'unknown'})`);
  }
  validateRsaKeyDetails(keyObj);
  return keyObj;
}

export function getExtensionIdFromPrivateKey(privateKeyInput) {
  const keyObj = normalizePrivateKeyObject(privateKeyInput);
  const publicKeyDer = crypto.createPublicKey(keyObj).export({ type: 'spki', format: 'der' });
  return encodeExtensionId(deriveCrxIdBytes(publicKeyDer));
}

export function generateCrxKeyPair({ modulusLength = DEFAULT_RSA_MODULUS_BITS } = {}) {
  if (
    !Number.isSafeInteger(modulusLength) ||
    modulusLength < MIN_RSA_MODULUS_BITS ||
    modulusLength > MAX_RSA_MODULUS_BITS
  ) {
    throw new RangeError(
      `RSA modulusLength must be an integer between ${MIN_RSA_MODULUS_BITS} and ${MAX_RSA_MODULUS_BITS}`
    );
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const crxIdBytes = deriveCrxIdBytes(publicKey);
  const extensionId = encodeExtensionId(crxIdBytes);
  const publicKeySha256 = crypto.createHash('sha256').update(publicKey).digest('hex');

  return {
    privateKeyPem: privateKey,
    publicKeyDer: publicKey,
    publicKeyBase64: publicKey.toString('base64'),
    publicKeySha256,
    extensionId,
    modulusLength,
  };
}

export function writeKeyFile(
  keyPath = path.join(ROOT, DEFAULT_LOCAL_KEY_FILENAME),
  { modulusLength = DEFAULT_RSA_MODULUS_BITS, force = false } = {}
) {
  const resolved = path.resolve(keyPath);

  // Inspect existing path with lstatSync (does not follow symlinks) before doing expensive keygen
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(resolved);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new Error(`Refusing to write CRX signing key to symbolic link: ${resolved}`);
    }
    if (existingStat.isDirectory()) {
      throw new Error(`CRX signing key path is a directory: ${resolved}`);
    }
    if (!force) {
      throw new Error(
        `Signing key already exists at ${resolved}. Refusing to overwrite (changing the key changes the Extension ID). Pass --force to replace.`
      );
    }
  }

  const generated = generateCrxKeyPair({ modulusLength });
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });

  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW || 0);

  if (!force) {
    let fd;
    try {
      fd = fs.openSync(resolved, openFlags, 0o600);
      if (process.platform !== 'win32') {
        fs.fchmodSync(fd, 0o600);
      }
      fs.writeSync(fd, generated.privateKeyPem, 0, 'utf8');
      fs.fsyncSync(fd);
    } catch (err) {
      if (err?.code === 'EEXIST') {
        throw new Error(
          `Signing key already exists at ${resolved}. Refusing to overwrite. Pass --force to replace.`
        );
      }
      throw err;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  } else {
    // Atomic replacement via sibling 0600 temp file (guarantees strict permissions & avoids following symlinks)
    const tmpPath = path.join(
      dir,
      `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    );
    let fd;
    try {
      fd = fs.openSync(tmpPath, openFlags, 0o600);
      if (process.platform !== 'win32') {
        fs.fchmodSync(fd, 0o600);
      }
      fs.writeSync(fd, generated.privateKeyPem, 0, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;

      // Re-check right before atomic rename so a symlink cannot be substituted
      try {
        const currentStat = fs.lstatSync(resolved);
        if (currentStat.isSymbolicLink() || currentStat.isDirectory()) {
          throw new Error(`Refusing to overwrite non-regular file at ${resolved}`);
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      fs.renameSync(tmpPath, resolved);
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  return {
    keyPath: resolved,
    extensionId: generated.extensionId,
    publicKeySha256: generated.publicKeySha256,
    publicKeyBase64: generated.publicKeyBase64,
    modulusLength: generated.modulusLength,
  };
}

export function packCrx3(zipInput, privateKeyInput) {
  const zipBuffer = toBufferView(zipInput);
  if (!zipBuffer || !isValidZipPayload(zipBuffer)) {
    throw new Error('packCrx3 requires a valid non-empty ZIP archive Buffer');
  }

  const keyObj = normalizePrivateKeyObject(privateKeyInput);
  const publicKeyDer = crypto.createPublicKey(keyObj).export({ type: 'spki', format: 'der' });
  const publicKeyBase64 = publicKeyDer.toString('base64');
  const crxIdBytes = deriveCrxIdBytes(publicKeyDer);
  const extensionId = encodeExtensionId(crxIdBytes);

  // SignedData { bytes crx_id = 1; }
  const signedHeaderData = encodeLengthDelimitedField(SIGNED_DATA_FIELD_CRX_ID, crxIdBytes);
  const signedHeaderSizeBuf = Buffer.alloc(4);
  signedHeaderSizeBuf.writeUInt32LE(signedHeaderData.length, 0);

  // Exact Chromium crx_creator.cc signing preimage (RSA_PKCS1_SHA256)
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(CRX3_SIGNATURE_CONTEXT);
  signer.update(signedHeaderSizeBuf);
  signer.update(signedHeaderData);
  signer.update(zipBuffer);
  const signature = signer.sign(keyObj);

  // AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2; }
  const proof = Buffer.concat([
    encodeLengthDelimitedField(PROOF_FIELD_PUBLIC_KEY, publicKeyDer),
    encodeLengthDelimitedField(PROOF_FIELD_SIGNATURE, signature),
  ]);

  // CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2; optional bytes signed_header_data = 10000; }
  const headerBytes = Buffer.concat([
    encodeLengthDelimitedField(HEADER_FIELD_SHA256_WITH_RSA, proof),
    encodeLengthDelimitedField(HEADER_FIELD_SIGNED_HEADER_DATA, signedHeaderData),
  ]);

  if (headerBytes.length > MAX_CRX3_HEADER_BYTES) {
    throw new Error(`CRX3 header size (${headerBytes.length}) exceeds safety limit`);
  }
  if (containsDisallowedEocdToken(headerBytes)) {
    throw new Error(
      'Generated CRX3 header accidentally contained a ZIP EOCD signature token rejected by Chromium'
    );
  }

  const versionBuf = Buffer.alloc(4);
  versionBuf.writeUInt32LE(CRX3_VERSION, 0);
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32LE(headerBytes.length, 0);

  const crxBuffer = Buffer.concat([CRX3_MAGIC, versionBuf, headerLenBuf, headerBytes, zipBuffer]);
  const selfCheck = verifyCrx3(crxBuffer, {
    expectedExtensionId: extensionId,
    expectedPublicKeyBase64: publicKeyBase64,
  });
  if (!selfCheck.valid) {
    throw new Error(`CRX3 self-verification failed (${selfCheck.code}): ${selfCheck.error}`);
  }

  return {
    crxBuffer,
    extensionId,
    publicKeyBase64,
    headerSize: headerBytes.length,
    zipOffset: 12 + headerBytes.length,
    sha256: selfCheck.sha256,
  };
}

function parseProof(proofBuf) {
  const fields = parseProtobufFields(proofBuf, 32);
  let publicKey = null;
  let signature = null;
  let publicKeyCount = 0;
  let signatureCount = 0;

  for (const f of fields) {
    if (f.fieldNumber === PROOF_FIELD_PUBLIC_KEY) {
      if (f.wireType !== 2) return null;
      publicKeyCount++;
      publicKey = f.value;
    } else if (f.fieldNumber === PROOF_FIELD_SIGNATURE) {
      if (f.wireType !== 2) return null;
      signatureCount++;
      signature = f.value;
    }
  }
  if (
    publicKeyCount !== 1 ||
    signatureCount !== 1 ||
    !publicKey ||
    publicKey.length === 0 ||
    !signature ||
    signature.length === 0
  ) {
    return null;
  }
  return { publicKey, signature };
}

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyCrx3(crxInput, { expectedExtensionId, expectedPublicKeyBase64 } = {}) {
  const fail = (code, error) => ({ valid: false, code, error });

  const buf = toBufferView(crxInput);
  if (!buf || buf.length < 12) {
    return fail('CRX_TRUNCATED', 'CRX3 buffer is smaller than the 12-byte preamble');
  }
  if (!buf.subarray(0, 4).equals(CRX3_MAGIC)) {
    return fail('CRX_MAGIC_INVALID', 'Invalid CRX magic header (expected "Cr24")');
  }
  const version = buf.readUInt32LE(4);
  if (version !== CRX3_VERSION) {
    return fail('CRX_VERSION_UNSUPPORTED', `Unsupported CRX format version ${version} (expected 3)`);
  }

  const headerSize = buf.readUInt32LE(8);
  const zipOffset = 12 + headerSize;
  if (headerSize === 0 || headerSize > MAX_CRX3_HEADER_BYTES || zipOffset >= buf.length) {
    return fail('CRX_HEADER_INVALID', `Invalid CRX3 header length (${headerSize} bytes)`);
  }

  const headerBytes = buf.subarray(12, zipOffset);
  const archiveBytes = buf.subarray(zipOffset);

  // Mirror Chromium components/crx_file/crx_verifier.cc EOCD header guard
  if (containsDisallowedEocdToken(headerBytes)) {
    return fail(
      'CRX_HEADER_EOCD_TOKEN',
      'CRX3 header contains a disallowed ZIP EOCD/EOCD64 marker token'
    );
  }

  let headerFields;
  try {
    headerFields = parseProtobufFields(headerBytes);
  } catch (err) {
    return fail('CRX_HEADER_INVALID', `Malformed CrxFileHeader protobuf: ${err.message}`);
  }

  const proofs = [];
  let signedHeaderData = null;
  let signedHeaderCount = 0;

  for (const field of headerFields) {
    if (field.fieldNumber === HEADER_FIELD_SHA256_WITH_RSA) {
      if (field.wireType !== 2) {
        return fail('CRX_HEADER_INVALID', 'CrxFileHeader.sha256_with_rsa must be length-delimited');
      }
      proofs.push({ kind: 'rsa', raw: field.value });
    } else if (field.fieldNumber === HEADER_FIELD_SHA256_WITH_ECDSA) {
      if (field.wireType !== 2) {
        return fail('CRX_HEADER_INVALID', 'CrxFileHeader.sha256_with_ecdsa must be length-delimited');
      }
      proofs.push({ kind: 'ecdsa', raw: field.value });
    } else if (field.fieldNumber === HEADER_FIELD_SIGNED_HEADER_DATA) {
      if (field.wireType !== 2) {
        return fail('CRX_HEADER_INVALID', 'CrxFileHeader.signed_header_data must be length-delimited');
      }
      signedHeaderCount++;
      signedHeaderData = field.value;
    }
  }

  if (signedHeaderCount !== 1 || !signedHeaderData || signedHeaderData.length === 0) {
    return fail('CRX_HEADER_INVALID', 'CrxFileHeader must contain exactly one non-empty signed_header_data');
  }
  if (proofs.length === 0 || proofs.length > MAX_CRX3_PROOFS) {
    return fail('CRX_REQUIRED_PROOF_MISSING', `Invalid proof count in CrxFileHeader (${proofs.length})`);
  }

  let signedDataFields;
  try {
    signedDataFields = parseProtobufFields(signedHeaderData, 64);
  } catch (err) {
    return fail('CRX_HEADER_INVALID', `Malformed SignedData protobuf: ${err.message}`);
  }

  let crxIdBytes = null;
  let crxIdCount = 0;
  for (const field of signedDataFields) {
    if (field.fieldNumber === SIGNED_DATA_FIELD_CRX_ID) {
      if (field.wireType !== 2) {
        return fail('CRX_HEADER_INVALID', 'SignedData.crx_id must be length-delimited');
      }
      crxIdCount++;
      crxIdBytes = field.value;
    }
  }
  if (crxIdCount !== 1 || !crxIdBytes || crxIdBytes.length !== CRX_ID_BYTE_LENGTH) {
    return fail('CRX_HEADER_INVALID', 'SignedData must contain exactly one 16-byte crx_id');
  }

  const declaredExtensionId = encodeExtensionId(crxIdBytes);
  const signedHeaderSizeBuf = Buffer.alloc(4);
  signedHeaderSizeBuf.writeUInt32LE(signedHeaderData.length, 0);

  let developerPublicKeyDer = null;

  // Verify ALL proofs in CrxFileHeader (exact Chromium crx_verifier.cc semantics)
  for (const entry of proofs) {
    let parsed;
    try {
      parsed = parseProof(entry.raw);
    } catch {
      return fail('CRX_HEADER_INVALID', 'Malformed AsymmetricKeyProof protobuf');
    }
    if (!parsed) {
      return fail('CRX_HEADER_INVALID', 'AsymmetricKeyProof must contain exactly one public_key and signature');
    }

    let pubKeyObj;
    try {
      pubKeyObj = crypto.createPublicKey({
        key: parsed.publicKey,
        format: 'der',
        type: 'spki',
      });
    } catch {
      return fail('CRX_KEY_INVALID', 'Failed to parse AsymmetricKeyProof SPKI public key');
    }

    let verifyAlgo;
    if (entry.kind === 'rsa') {
      if (pubKeyObj.asymmetricKeyType !== 'rsa') {
        return fail('CRX_KEY_INVALID', 'sha256_with_rsa proof must contain an RSA public key');
      }
      try {
        validateRsaKeyDetails(pubKeyObj);
      } catch (err) {
        return fail('CRX_KEY_INVALID', err.message);
      }
      verifyAlgo = 'RSA-SHA256';
    } else {
      if (pubKeyObj.asymmetricKeyType !== 'ec') {
        return fail('CRX_KEY_INVALID', 'sha256_with_ecdsa proof must contain an EC public key');
      }
      if (pubKeyObj.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
        return fail('CRX_KEY_INVALID', 'sha256_with_ecdsa proof must use NIST P-256 (prime256v1)');
      }
      verifyAlgo = 'SHA256';
    }

    const verifier = crypto.createVerify(verifyAlgo);
    verifier.update(CRX3_SIGNATURE_CONTEXT);
    verifier.update(signedHeaderSizeBuf);
    verifier.update(signedHeaderData);
    verifier.update(archiveBytes);

    let ok = false;
    try {
      ok = verifier.verify(pubKeyObj, parsed.signature);
    } catch {
      ok = false;
    }
    if (!ok) {
      return fail('CRX_SIGNATURE_INVALID', 'CRX3 cryptographic signature verification failed');
    }

    const proofIdBytes = deriveCrxIdBytes(parsed.publicKey);
    if (crypto.timingSafeEqual(proofIdBytes, crxIdBytes)) {
      developerPublicKeyDer = parsed.publicKey;
    }
  }

  if (!developerPublicKeyDer) {
    return fail(
      'CRX_REQUIRED_PROOF_MISSING',
      'No AsymmetricKeyProof public key matches SignedData.crx_id'
    );
  }

  if (!isValidZipPayload(archiveBytes)) {
    return fail('CRX_ARCHIVE_INVALID', 'CRX3 payload after header is not a valid ZIP archive');
  }

  if (expectedExtensionId !== undefined) {
    if (
      typeof expectedExtensionId !== 'string' ||
      !EXTENSION_ID_PATTERN.test(expectedExtensionId) ||
      !timingSafeStringEqual(declaredExtensionId, expectedExtensionId)
    ) {
      return fail(
        'CRX_ID_MISMATCH',
        `CRX3 Extension ID (${declaredExtensionId}) does not match expected ID`
      );
    }
  }

  const publicKeyBase64 = developerPublicKeyDer.toString('base64');
  if (expectedPublicKeyBase64 !== undefined) {
    const trimmedExpected =
      typeof expectedPublicKeyBase64 === 'string' ? expectedPublicKeyBase64.trim() : '';
    if (!trimmedExpected || !BASE64_PATTERN.test(trimmedExpected)) {
      return fail('CRX_KEY_MISMATCH', 'Expected public key is not valid Base64');
    }
    const expectedDer = Buffer.from(trimmedExpected, 'base64');
    if (
      expectedDer.length !== developerPublicKeyDer.length ||
      !crypto.timingSafeEqual(expectedDer, developerPublicKeyDer)
    ) {
      return fail('CRX_KEY_MISMATCH', 'CRX3 public key does not match expected key');
    }
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    valid: true,
    version: CRX3_VERSION,
    extensionId: declaredExtensionId,
    publicKeyBase64,
    headerSize,
    zipOffset,
    archiveBytesLength: archiveBytes.length,
    proofCount: proofs.length,
    sha256,
  };
}

/**
 * Generate a Chromium Omaha protocol 2.0 `updates.xml` manifest for self-hosted CRX3 auto-updates.
 * Strictly validates appid, Chrome numeric version, and HTTPS codebase URL (zero XML injection).
 */
export function generateUpdatesXml({
  extensionId,
  version,
  codebaseUrl,
  repo = DEFAULT_GITHUB_REPO,
  crxFileName,
  prodversionmin = DEFAULT_MIN_CHROME_VERSION,
}) {
  if (typeof extensionId !== 'string' || !EXTENSION_ID_PATTERN.test(extensionId)) {
    throw new Error(`Invalid CRX3 extensionId for updates.xml: "${String(extensionId || '')}"`);
  }
  const cleanVersion = String(version || '').trim().replace(/^v/, '');
  if (!isValidChromeVersion(cleanVersion)) {
    throw new Error(`Invalid Chrome version for updates.xml: "${String(version || '')}"`);
  }
  const cleanMinBrowser = prodversionmin ? String(prodversionmin).trim() : '';
  if (cleanMinBrowser && !isValidChromeVersion(cleanMinBrowser)) {
    throw new Error(`Invalid prodversionmin for updates.xml: "${cleanMinBrowser}"`);
  }

  let resolvedCodebase = codebaseUrl;
  if (!resolvedCodebase) {
    const cleanRepo = String(repo || '').trim();
    const repoParts = cleanRepo.split('/');
    const validRepo =
      repoParts.length === 2 &&
      GITHUB_OWNER_PATTERN.test(repoParts[0]) &&
      GITHUB_REPO_NAME_PATTERN.test(repoParts[1]) &&
      repoParts[1] !== '.' &&
      repoParts[1] !== '..' &&
      !repoParts[1].includes('..');
    if (!validRepo) {
      throw new Error(`Invalid GitHub repository slug for updates.xml: "${cleanRepo}"`);
    }
    const safeName = crxFileName || `MediaMan-v${cleanVersion}.crx`;
    if (!CRX_FILENAME_PATTERN.test(safeName) || safeName.includes('..')) {
      throw new Error(`Invalid CRX filename for updates.xml: "${safeName}"`);
    }
    resolvedCodebase = `https://github.com/${cleanRepo}/releases/download/v${cleanVersion}/${safeName}`;
  }

  if (!isValidSafeHttpsUrl(resolvedCodebase)) {
    throw new Error('updates.xml codebase must be a clean ASCII HTTPS URL without credentials, ports, query/hash, or XML metacharacters');
  }

  const minAttr = cleanMinBrowser ? ` prodversionmin="${cleanMinBrowser}"` : '';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">',
    `  <app appid="${extensionId}">`,
    `    <updatecheck codebase="${resolvedCodebase}" version="${cleanVersion}"${minAttr} />`,
    '  </app>',
    '</gupdate>',
    '',
  ].join('\n');
}

/**
 * Strictly parse a Chromium Omaha protocol 2.0 `updates.xml` payload using an anchored
 * full-document grammar (rejects XML comments, DOCTYPE, duplicate elements, and unsafe URLs).
 */
const ANCHORED_UPDATES_XML_RE =
  /^(?:<\?xml version="1\.0" encoding="UTF-8"\?>\s*)?<gupdate\s+xmlns="http:\/\/www\.google\.com\/update2\/response"\s+protocol="2\.0">\s*<app\s+appid="([a-p]{32})">\s*<updatecheck\s+([^<>]+?)\s*\/>\s*<\/app>\s*<\/gupdate>\s*$/;
const XML_ATTR_PAIR_RE = /([a-z]+)="([^"<>&'\s\x00-\x1f\x7f]+)"/g;

export function parseUpdatesXml(xmlText) {
  if (typeof xmlText !== 'string' || xmlText.length === 0 || xmlText.length > 8192) {
    return null;
  }
  if (xmlText.includes('<!--') || xmlText.includes('<!DOCTYPE') || xmlText.includes('<![CDATA[')) {
    return null;
  }
  const docMatch = xmlText.match(ANCHORED_UPDATES_XML_RE);
  if (!docMatch) return null;

  const extensionId = docMatch[1];
  const attrStr = docMatch[2].trim();
  const attrs = Object.create(null);
  let consumed = 0;
  for (const m of attrStr.matchAll(XML_ATTR_PAIR_RE)) {
    const gap = attrStr.slice(consumed, m.index);
    if (consumed > 0 && !/^\s+$/.test(gap)) return null;
    if (consumed === 0 && gap.length > 0) return null;
    if (Object.prototype.hasOwnProperty.call(attrs, m[1])) return null;
    attrs[m[1]] = m[2];
    consumed = m.index + m[0].length;
  }
  if (consumed !== attrStr.length) return null;

  const allowedKeys = new Set(['codebase', 'version', 'prodversionmin']);
  for (const k of Object.keys(attrs)) {
    if (!allowedKeys.has(k)) return null;
  }
  if (!attrs.codebase || !attrs.version) return null;
  if (!isValidSafeHttpsUrl(attrs.codebase) || !isValidChromeVersion(attrs.version)) return null;
  if (attrs.prodversionmin !== undefined && !isValidChromeVersion(attrs.prodversionmin)) return null;

  return {
    extensionId,
    codebaseUrl: attrs.codebase,
    version: attrs.version,
    ...(attrs.prodversionmin ? { prodversionmin: attrs.prodversionmin } : {}),
  };
}

function resolveCliKey(keyFlagPath) {
  if (keyFlagPath) {
    const resolved = path.resolve(keyFlagPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`CRX signing key file not found (--key): ${resolved}`);
    }
    return fs.readFileSync(resolved, 'utf8');
  }
  if (typeof process.env.CRX_PRIVATE_KEY === 'string' && process.env.CRX_PRIVATE_KEY.trim()) {
    return process.env.CRX_PRIVATE_KEY;
  }
  if (typeof process.env.CRX_PRIVATE_KEY_PATH === 'string' && process.env.CRX_PRIVATE_KEY_PATH.trim()) {
    const resolved = path.resolve(process.env.CRX_PRIVATE_KEY_PATH.trim());
    if (!fs.existsSync(resolved)) {
      throw new Error(`CRX signing key file not found (CRX_PRIVATE_KEY_PATH): ${resolved}`);
    }
    return fs.readFileSync(resolved, 'utf8');
  }
  const defaultPath = path.join(ROOT, DEFAULT_LOCAL_KEY_FILENAME);
  if (fs.existsSync(defaultPath)) {
    return fs.readFileSync(defaultPath, 'utf8');
  }
  throw new Error(
    'No CRX signing key provided (supply --key, CRX_PRIVATE_KEY, CRX_PRIVATE_KEY_PATH, or .crx-key.pem)'
  );
}

function runCli(argv) {
  const [command, ...rest] = argv;
  if (command === 'keygen') {
    const { values, positionals } = parseStrictCliArgs(rest, {
      out: { type: 'string' },
      bits: { type: 'string' },
      force: { type: 'boolean' },
    });
    if (positionals.length > 0) {
      throw new Error(`Unexpected positional argument(s) for keygen: ${positionals.join(' ')}`);
    }
    let modulusLength = DEFAULT_RSA_MODULUS_BITS;
    if (values.bits !== undefined) {
      if (!/^\d+$/.test(values.bits)) {
        throw new Error(`Invalid --bits value "${values.bits}" (expected integer >= ${MIN_RSA_MODULUS_BITS})`);
      }
      modulusLength = Number(values.bits);
    }
    const outArg = values.out || path.join(ROOT, DEFAULT_LOCAL_KEY_FILENAME);
    const res = writeKeyFile(outArg, { modulusLength, force: Boolean(values.force) });
    console.log(`Generated RSA-${res.modulusLength} CRX3 signing key -> ${res.keyPath}`);
    console.log(`  Extension ID:      ${res.extensionId}`);
    console.log(`  Public Key SHA256: ${res.publicKeySha256}`);
    console.log('');
    console.log('SECURITY NOTICE:');
    console.log('  1. NEVER commit this .pem file to Git (already ignored by .gitignore).');
    console.log('  2. Back it up securely; losing it forces a new Extension ID on future releases.');
    if (process.platform === 'win32') {
      console.log('  3. On Windows, ensure NTFS permissions on this file restrict access to your user account.');
    }
    console.log('  4. For automated GitHub Releases, store its contents in repository secret: CRX_PRIVATE_KEY');
    console.log(`     (Optional) Store ${res.extensionId} in repository variable CRX_EXTENSION_ID to pin key identity.`);
    return;
  }

  if (command === 'sign') {
    const { values, positionals } = parseStrictCliArgs(rest, {
      out: { type: 'string' },
      key: { type: 'string' },
      'expect-id': { type: 'string' },
    });
    if (positionals.length !== 1) {
      console.error(
        'Usage: node scripts/crx3.mjs sign <zipPath> [--out <crxPath>] [--key <keyPath>] [--expect-id <32-char-id>]'
      );
      process.exit(1);
    }
    const zipPath = path.resolve(positionals[0]);
    const outPath = path.resolve(
      values.out || (zipPath.toLowerCase().endsWith('.zip') ? `${zipPath.slice(0, -4)}.crx` : `${zipPath}.crx`)
    );
    const keyInput = resolveCliKey(values.key);
    const zipBytes = fs.readFileSync(zipPath);
    const packed = packCrx3(zipBytes, keyInput);
    if (values['expect-id'] !== undefined) {
      const idCheck = verifyCrx3(packed.crxBuffer, { expectedExtensionId: values['expect-id'] });
      if (!idCheck.valid) {
        console.error(`CRX3 signing ID mismatch [${idCheck.code}]: ${idCheck.error}`);
        process.exit(1);
      }
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, packed.crxBuffer);
    console.log(
      `Signed ${path.basename(outPath)} (${packed.crxBuffer.length} bytes, id=${packed.extensionId}, sha256=${packed.sha256}) -> ${outPath}`
    );
    return;
  }

  if (command === 'verify') {
    const { values, positionals } = parseStrictCliArgs(rest, {
      'expect-id': { type: 'string' },
    });
    if (positionals.length !== 1) {
      console.error('Usage: node scripts/crx3.mjs verify <crxPath> [--expect-id <32-char-id>]');
      process.exit(1);
    }
    const crxPath = path.resolve(positionals[0]);
    const expectedExtensionId = values['expect-id'];
    const crxBytes = fs.readFileSync(crxPath);
    const result = verifyCrx3(crxBytes, { expectedExtensionId });
    if (!result.valid) {
      console.error(`CRX3 verification FAILED [${result.code}]: ${result.error}`);
      process.exit(1);
    }
    console.log(`CRX3 OK: ${path.basename(crxPath)}`);
    console.log(`  Extension ID: ${result.extensionId}`);
    console.log(`  Proofs:       ${result.proofCount} (version ${result.version})`);
    console.log(`  Header / ZIP: ${result.headerSize} B / ${result.archiveBytesLength} B`);
    console.log(`  SHA-256:      ${result.sha256}`);
    return;
  }

  if (command === 'id') {
    const { positionals } = parseStrictCliArgs(rest, {});
    if (positionals.length > 1) {
      console.error('Usage: node scripts/crx3.mjs id [keyPath]');
      process.exit(1);
    }
    const keyPath = positionals[0] || path.join(ROOT, DEFAULT_LOCAL_KEY_FILENAME);
    const pem = fs.readFileSync(path.resolve(keyPath), 'utf8');
    const extensionId = getExtensionIdFromPrivateKey(pem);
    console.log(extensionId);
    return;
  }

  if (command === 'updates-xml') {
    const { values, positionals } = parseStrictCliArgs(rest, {
      version: { type: 'string' },
      repo: { type: 'string' },
      codebase: { type: 'string' },
      out: { type: 'string' },
    });
    if (positionals.length !== 1 || !values.version) {
      console.error(
        'Usage: node scripts/crx3.mjs updates-xml <crxPath> --version <X.Y.Z> [--repo <owner/repo>] [--codebase <https-url>] [--out <path>]'
      );
      process.exit(1);
    }
    if (values.repo && values.codebase) {
      throw new Error('Cannot combine --repo with --codebase');
    }
    const crxPath = path.resolve(positionals[0]);
    const crxBytes = fs.readFileSync(crxPath);
    const verified = verifyCrx3(crxBytes);
    if (!verified.valid) {
      console.error(`CRX3 verification FAILED [${verified.code}]: ${verified.error}`);
      process.exit(1);
    }
    const normalizedVer = String(values.version).trim().replace(/^v/, '');
    const xml = generateUpdatesXml({
      extensionId: verified.extensionId,
      version: normalizedVer,
      repo: values.repo || DEFAULT_GITHUB_REPO,
      codebaseUrl: values.codebase,
      crxFileName: path.basename(crxPath),
    });
    if (values.out) {
      const resolvedOut = path.resolve(values.out);
      fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
      fs.writeFileSync(resolvedOut, xml, 'utf8');
      console.log(`Generated updates.xml (appid=${verified.extensionId}, version=${normalizedVer}) -> ${resolvedOut}`);
    } else {
      process.stdout.write(xml);
    }
    return;
  }

  console.error(
    [
      'Usage:',
      '  node scripts/crx3.mjs keygen [--out <path>] [--bits 4096] [--force]',
      '  node scripts/crx3.mjs sign <zipPath> [--out <crxPath>] [--key <keyPath>] [--expect-id <id>]',
      '  node scripts/crx3.mjs verify <crxPath> [--expect-id <id>]',
      '  node scripts/crx3.mjs updates-xml <crxPath> --version <X.Y.Z> [--repo <owner/repo>] [--codebase <https-url>] [--out <path>]',
      '  node scripts/crx3.mjs id [keyPath]',
    ].join('\n')
  );
  process.exit(1);
}

if (isDirectExecution(import.meta.url)) {
  runCli(process.argv.slice(2));
}
