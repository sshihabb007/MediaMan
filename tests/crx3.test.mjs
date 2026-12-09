import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CRX3_MAGIC,
  CRX3_SIGNATURE_CONTEXT,
  DEFAULT_RSA_MODULUS_BITS,
  MAX_CRX3_HEADER_BYTES,
  MAX_CRX3_PROOFS,
  deriveCrxIdBytes,
  encodeExtensionId,
  getExtensionIdFromPrivateKey,
  generateCrxKeyPair,
  writeKeyFile,
  packCrx3,
  verifyCrx3,
  encodeVarint,
  encodeLengthDelimitedField,
  containsDisallowedEocdToken,
  isValidZipPayload,
  parseStrictCliArgs,
  generateUpdatesXml,
  parseUpdatesXml,
} from '../scripts/crx3.mjs';
import { packageExtension } from '../scripts/package.mjs';
import { extractChangelogSection, generateReleaseNotes } from '../scripts/generate-release-notes.mjs';
import {
  UPDATE_REPO,
  UPDATE_CACHE_STORAGE_KEY,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_FAILURE_BACKOFF_MS,
  UPDATE_MANUAL_COOLDOWN_MS,
  parseNumericVersion,
  compareVersions,
  parseReleaseTagFromUrl,
  shouldRunUpdateCheck,
  isAuthorizedUpdateSender,
  createUpdateChecker,
} from '../src/utils/update-checker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/** Build a minimal valid ZIP archive buffer containing a single stored file. */
function makeMinimalZipBuffer(filename = 'manifest.json', content = '{"manifest_version":3}') {
  const nameBuf = Buffer.from(filename, 'utf8');
  const dataBuf = Buffer.from(content, 'utf8');
  let crc = 0xffffffff;
  for (let i = 0; i < dataBuf.length; i++) {
    crc ^= dataBuf[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0x0800, 6);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(dataBuf.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0x0800, 8);
  centralHeader.writeUInt16LE(0, 10);
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(dataBuf.length, 20);
  centralHeader.writeUInt32LE(dataBuf.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt32LE(0, 42);

  const localTotal = localHeader.length + nameBuf.length + dataBuf.length;
  const centralTotal = centralHeader.length + nameBuf.length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralTotal, 12);
  eocd.writeUInt32LE(localTotal, 16);

  return Buffer.concat([localHeader, nameBuf, dataBuf, centralHeader, nameBuf, eocd]);
}

function buildRawCrx(headerBytes, archiveBytes, version = 3) {
  const verBuf = Buffer.alloc(4);
  verBuf.writeUInt32LE(version, 0);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(headerBytes.length, 0);
  return Buffer.concat([CRX3_MAGIC, verBuf, lenBuf, headerBytes, archiveBytes]);
}

function signCustomProof(privateKey, publicKeyDer, signedHeaderData, archiveBytes, algo) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(signedHeaderData.length, 0);
  const signer = crypto.createSign(algo);
  signer.update(Buffer.from('CRX3 SignedData\x00', 'ascii'));
  signer.update(lenBuf);
  signer.update(signedHeaderData);
  signer.update(archiveBytes);
  const sig = signer.sign(privateKey);
  return Buffer.concat([
    encodeLengthDelimitedField(1, publicKeyDer),
    encodeLengthDelimitedField(2, sig),
  ]);
}

// Reusable test keypairs (2048-bit for fast unit runs)
const RSA_2048 = generateCrxKeyPair({ modulusLength: 2048 });
const RSA_2048_ALT = generateCrxKeyPair({ modulusLength: 2048 });
const RSA_1024 = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
const EC_P256 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const EC_P384 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
const SAMPLE_ZIP = makeMinimalZipBuffer();
const SAMPLE_ZIP_ALT = makeMinimalZipBuffer('manifest.json', '{"manifest_version":3,"version":"9.9.9"}');

test('CRX3 Extension ID derivation, varint encoding, and key format normalization work deterministically', () => {
  // Literal Chromium signature context verification (16 bytes with trailing NUL)
  assert.deepEqual(CRX3_SIGNATURE_CONTEXT, Buffer.from([
    0x43, 0x52, 0x58, 0x33, 0x20, 0x53, 0x69, 0x67,
    0x6e, 0x65, 0x64, 0x44, 0x61, 0x74, 0x61, 0x00,
  ]));

  // Varint boundaries & error checks
  assert.deepEqual(encodeVarint(0), Buffer.from([0x00]));
  assert.deepEqual(encodeVarint(127), Buffer.from([0x7f]));
  assert.deepEqual(encodeVarint(128), Buffer.from([0x80, 0x01]));
  assert.deepEqual(encodeVarint(10000 * 8 + 2), Buffer.from([0x82, 0xf1, 0x04]));
  assert.throws(() => encodeVarint(-1), RangeError);
  assert.throws(() => encodeVarint(1.5), RangeError);
  assert.throws(() => encodeLengthDelimitedField(0, Buffer.from([1])), RangeError);
  assert.throws(() => encodeLengthDelimitedField(19000, Buffer.from([1])), RangeError);
  assert.throws(() => encodeLengthDelimitedField(0x20000000, Buffer.from([1])), RangeError);
  assert.throws(() => encodeExtensionId(Buffer.alloc(15)), RangeError);
  assert.throws(() => encodeExtensionId(Buffer.alloc(17)), RangeError);

  const pubDer = crypto.createPublicKey(RSA_2048.privateKeyPem).export({ type: 'spki', format: 'der' });
  const expectedBytes = crypto.createHash('sha256').update(pubDer).digest().subarray(0, 16);
  const idBytes = deriveCrxIdBytes(pubDer);

  assert.equal(idBytes.length, 16);
  assert.deepEqual(idBytes, expectedBytes);

  const extId = encodeExtensionId(idBytes);
  assert.match(extId, /^[a-p]{32}$/);
  assert.equal(extId, RSA_2048.extensionId);

  // Known vector: 0x01..0xef -> "abcdefghijklmnop" repeated
  const known = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  assert.equal(encodeExtensionId(known), 'abcdefghijklmnopabcdefghijklmnop');

  // Accepts PKCS#8 PEM, PKCS#1 PEM, escaped-\n, escaped-\r\n, base64-encoded PEM, Buffer, Uint8Array, KeyObject
  const keyObj = crypto.createPrivateKey(RSA_2048.privateKeyPem);
  const pkcs1Pem = keyObj.export({ type: 'pkcs1', format: 'pem' });
  const escapedLfPem = RSA_2048.privateKeyPem.replace(/\n/g, '\\n');
  const escapedCrLfPem = RSA_2048.privateKeyPem.replace(/\n/g, '\\r\\n');
  const b64Pem = Buffer.from(RSA_2048.privateKeyPem, 'utf8').toString('base64');

  assert.equal(getExtensionIdFromPrivateKey(RSA_2048.privateKeyPem), extId);
  assert.equal(getExtensionIdFromPrivateKey(pkcs1Pem), extId);
  assert.equal(getExtensionIdFromPrivateKey(escapedLfPem), extId);
  assert.equal(getExtensionIdFromPrivateKey(escapedCrLfPem), extId);
  assert.equal(getExtensionIdFromPrivateKey(b64Pem), extId);
  assert.equal(getExtensionIdFromPrivateKey(Buffer.from(RSA_2048.privateKeyPem, 'utf8')), extId);
  assert.equal(getExtensionIdFromPrivateKey(new Uint8Array(Buffer.from(RSA_2048.privateKeyPem, 'utf8'))), extId);
  assert.equal(getExtensionIdFromPrivateKey(keyObj), extId);
});

test('packCrx3 and verifyCrx3 round-trip and independently verify against raw Chromium spec preimage', () => {
  const packed = packCrx3(SAMPLE_ZIP, RSA_2048.privateKeyPem);

  assert.equal(packed.extensionId, RSA_2048.extensionId);
  assert.equal(packed.crxBuffer.subarray(0, 4).toString('ascii'), 'Cr24');
  assert.equal(packed.crxBuffer.readUInt32LE(4), 3);
  assert.equal(packed.crxBuffer.readUInt32LE(8), packed.headerSize);
  assert.equal(packed.zipOffset, 12 + packed.headerSize);
  assert.deepEqual(packed.crxBuffer.subarray(packed.zipOffset), SAMPLE_ZIP);

  // Non-circular independent verification using literal Chromium crx3.proto wire layout & raw node:crypto
  const headerBuf = packed.crxBuffer.subarray(12, packed.zipOffset);
  // Expect trailing signed_header_data: tag 0x82 0xf1 0x04, len 0x12 (18), field1 0x0a 0x10 + 16-byte crx_id
  const expectedSignedHeader = Buffer.concat([Buffer.from([0x0a, 0x10]), deriveCrxIdBytes(RSA_2048.publicKeyDer)]);
  const signedFieldMarker = Buffer.from([0x82, 0xf1, 0x04, 0x12]);
  const signedFieldPos = headerBuf.indexOf(signedFieldMarker);
  assert.ok(signedFieldPos > 0, 'CrxFileHeader must encode field 10000 (0x82 0xf1 0x04)');
  assert.deepEqual(headerBuf.subarray(signedFieldPos + 4, signedFieldPos + 4 + 18), expectedSignedHeader);

  // Extract raw RSA signature from the proof and verify with raw RSA-SHA256 against spec preimage
  const rawSig = headerBuf.subarray(signedFieldPos - 256, signedFieldPos);
  const rawLenBuf = Buffer.alloc(4);
  rawLenBuf.writeUInt32LE(18, 0);
  const independentVerifier = crypto.createVerify('RSA-SHA256');
  independentVerifier.update(Buffer.from('CRX3 SignedData\x00', 'ascii'));
  independentVerifier.update(rawLenBuf);
  independentVerifier.update(expectedSignedHeader);
  independentVerifier.update(SAMPLE_ZIP);
  assert.equal(
    independentVerifier.verify(crypto.createPublicKey(RSA_2048.privateKeyPem), rawSig),
    true,
    'Raw node:crypto verification against literal Chromium preimage must pass'
  );

  // verifyCrx3 checks including exact mismatch codes
  const v = verifyCrx3(new Uint8Array(packed.crxBuffer));
  assert.equal(v.valid, true);
  assert.equal(v.version, 3);
  assert.equal(v.extensionId, RSA_2048.extensionId);
  assert.equal(v.publicKeyBase64, packed.publicKeyBase64);
  assert.equal(v.proofCount, 1);
  assert.equal(v.sha256, packed.sha256);

  assert.equal(
    verifyCrx3(packed.crxBuffer, {
      expectedExtensionId: RSA_2048.extensionId,
      expectedPublicKeyBase64: packed.publicKeyBase64,
    }).valid,
    true
  );
  assert.equal(
    verifyCrx3(packed.crxBuffer, { expectedExtensionId: RSA_2048_ALT.extensionId }).code,
    'CRX_ID_MISMATCH'
  );
  assert.equal(
    verifyCrx3(packed.crxBuffer, { expectedExtensionId: 'INVALID_UPPERCASE' }).code,
    'CRX_ID_MISMATCH'
  );
  assert.equal(
    verifyCrx3(packed.crxBuffer, { expectedPublicKeyBase64: RSA_2048_ALT.publicKeyBase64 }).code,
    'CRX_KEY_MISMATCH'
  );
  assert.equal(
    verifyCrx3(packed.crxBuffer, { expectedPublicKeyBase64: '!!!not-base64!!!' }).code,
    'CRX_KEY_MISMATCH'
  );
});

test('packCrx3 enforces RSA >= 2048 bits, strict ZIP structure, and never leaks secret material in errors', () => {
  // Weak 1024-bit RSA, EC, and public keys must be rejected
  assert.throws(() => packCrx3(SAMPLE_ZIP, RSA_1024.privateKey), /2048/);
  assert.throws(() => packCrx3(SAMPLE_ZIP, EC_P256.privateKey), /RSA/i);
  assert.throws(() => packCrx3(SAMPLE_ZIP, crypto.createPublicKey(RSA_2048.privateKeyPem)), /private key/i);

  // Secret canary must NEVER leak in pre-BEGIN path OR crypto.createPrivateKey catch path
  const secretCanary = 'SUPER_SECRET_PRIVATE_KEY_CANARY_987654321';
  for (const badInput of [
    secretCanary,
    `-----BEGIN PRIVATE KEY-----\n${secretCanary}\n-----END PRIVATE KEY-----`,
  ]) {
    let caughtMsg = '';
    try {
      packCrx3(SAMPLE_ZIP, badInput);
    } catch (err) {
      caughtMsg = String(err?.message || err);
    }
    assert.ok(caughtMsg.length > 0, 'Malformed key input must throw');
    assert.equal(caughtMsg.includes(secretCanary), false, 'Error message must never echo secret key input');
  }

  // Strict ZIP structural validation (rejects empty, fake header+EOCD, empty 22B ZIP, trailing polyglot bytes)
  const emptyZip22 = Buffer.alloc(22);
  emptyZip22.writeUInt32LE(0x06054b50, 0);
  const fakeHeaderPlusEocd = Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    Buffer.alloc(80),
    emptyZip22,
  ]);
  const zipWithTrailingPolyglot = Buffer.concat([SAMPLE_ZIP, Buffer.from('TRAILING_POLYGLOT')]);

  assert.equal(isValidZipPayload(SAMPLE_ZIP), true);
  assert.equal(isValidZipPayload(Buffer.alloc(0)), false);
  assert.equal(isValidZipPayload(emptyZip22), false);
  assert.equal(isValidZipPayload(fakeHeaderPlusEocd), false);
  assert.equal(isValidZipPayload(zipWithTrailingPolyglot), false);

  assert.throws(() => packCrx3(Buffer.from('not a zip file'), RSA_2048.privateKeyPem), /ZIP/i);
  assert.throws(() => packCrx3(emptyZip22, RSA_2048.privateKeyPem), /ZIP/i);
  assert.throws(() => packCrx3(fakeHeaderPlusEocd, RSA_2048.privateKeyPem), /ZIP/i);
  assert.throws(() => packCrx3(zipWithTrailingPolyglot, RSA_2048.privateKeyPem), /ZIP/i);
});

test('verifyCrx3 rejects tampered ZIP, tampered signature bytes, trailing bytes, bad preamble, and EOCD injection', () => {
  const { crxBuffer, headerSize, zipOffset } = packCrx3(SAMPLE_ZIP, RSA_2048.privateKeyPem);

  // 1. 1-bit flip in ZIP archive payload -> CRX_SIGNATURE_INVALID
  const flipZip = Buffer.from(crxBuffer);
  flipZip[zipOffset + 10] ^= 0x01;
  assert.equal(verifyCrx3(flipZip).code, 'CRX_SIGNATURE_INVALID');

  // 2. Trailing byte appended after ZIP -> CRX_SIGNATURE_INVALID
  const trailing = Buffer.concat([crxBuffer, Buffer.from([0x00])]);
  assert.equal(verifyCrx3(trailing).code, 'CRX_SIGNATURE_INVALID');

  // 3. 1-bit flip inside ACTUAL RSA signature bytes (preceding field 10000 marker) -> CRX_SIGNATURE_INVALID
  const headerSlice = crxBuffer.subarray(12, zipOffset);
  const signedMarkerPos = headerSlice.indexOf(Buffer.from([0x82, 0xf1, 0x04]));
  assert.ok(signedMarkerPos > 256);
  const flipSig = Buffer.from(crxBuffer);
  flipSig[12 + signedMarkerPos - 10] ^= 0x01; // strictly inside the 256-byte RSA signature
  assert.equal(verifyCrx3(flipSig).code, 'CRX_SIGNATURE_INVALID');

  // 4. Bad magic, bad version, oversized/zero header, truncated buffers, non-buffer inputs
  const badMagic = Buffer.from(crxBuffer);
  badMagic[3] = '5'.charCodeAt(0);
  assert.equal(verifyCrx3(badMagic).code, 'CRX_MAGIC_INVALID');

  const badVer = Buffer.from(crxBuffer);
  badVer.writeUInt32LE(2, 4);
  assert.equal(verifyCrx3(badVer).code, 'CRX_VERSION_UNSUPPORTED');

  const zeroHdr = Buffer.from(crxBuffer);
  zeroHdr.writeUInt32LE(0, 8);
  assert.equal(verifyCrx3(zeroHdr).code, 'CRX_HEADER_INVALID');

  const hugeHdr = Buffer.from(crxBuffer);
  hugeHdr.writeUInt32LE(MAX_CRX3_HEADER_BYTES + 1, 8);
  assert.equal(verifyCrx3(hugeHdr).code, 'CRX_HEADER_INVALID');

  assert.equal(verifyCrx3(null).code, 'CRX_TRUNCATED');
  assert.equal(verifyCrx3(crxBuffer.subarray(0, 11)).code, 'CRX_TRUNCATED');
  assert.equal(verifyCrx3(crxBuffer.subarray(0, zipOffset)).code, 'CRX_HEADER_INVALID');
  assert.equal(verifyCrx3(crxBuffer.subarray(0, 12 + Math.floor(headerSize / 2))).code, 'CRX_HEADER_INVALID');

  // 5. Chromium crx_verifier.cc EOCD / EOCD64 / EOCD64Record token guard in header
  for (const token of [
    Buffer.from([0x50, 0x4b, 0x05, 0x06]),
    Buffer.from([0x50, 0x4b, 0x06, 0x07]),
    Buffer.from([0x50, 0x4b, 0x06, 0x06]),
  ]) {
    assert.equal(containsDisallowedEocdToken(Buffer.concat([Buffer.from('abc'), token, Buffer.from('xyz')])), true);
    const poisonedHeader = Buffer.concat([headerSlice, encodeLengthDelimitedField(4, token)]);
    assert.equal(verifyCrx3(buildRawCrx(poisonedHeader, SAMPLE_ZIP)).code, 'CRX_HEADER_EOCD_TOKEN');
  }
});

test('verifyCrx3 rejects malformed protobufs and header/SignedData/Proof structural violations while allowing valid unknown fields', () => {
  const { crxBuffer, zipOffset } = packCrx3(SAMPLE_ZIP, RSA_2048.privateKeyPem);
  const validHeader = crxBuffer.subarray(12, zipOffset);
  const signedData = encodeLengthDelimitedField(1, deriveCrxIdBytes(RSA_2048.publicKeyDer));
  const validProof = signCustomProof(
    crypto.createPrivateKey(RSA_2048.privateKeyPem),
    RSA_2048.publicKeyDer,
    signedData,
    SAMPLE_ZIP,
    'RSA-SHA256'
  );

  // Malformed protobuf wire types (3, 4, 6, 7), field 0, reserved field 19000, >32-bit tag, truncated/overflow varint
  for (const badHeader of [
    Buffer.from([0x0b]), // field 1, wireType 3 (deprecated start group)
    Buffer.from([0x0c]), // field 1, wireType 4
    Buffer.from([0x0e]), // field 1, wireType 6
    Buffer.from([0x0f]), // field 1, wireType 7
    Buffer.from([0x00, 0x00]), // field 0
    Buffer.concat([encodeVarint(19000 * 8 + 2), Buffer.from([0x00])]), // reserved field 19000
    Buffer.from([0x80, 0x80, 0x80, 0x80, 0x10, 0x00]), // >32-bit tag
    Buffer.from([0x82, 0xf1]), // truncated varint
    Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]), // 10th-byte varint overflow
    Buffer.from([0x09, 0x01, 0x02]), // truncated 64-bit wireType 1
    Buffer.from([0x0d, 0x01, 0x02]), // truncated 32-bit wireType 5
    Buffer.from([0x12, 0x10, 0x01, 0x02]), // truncated length-delimited
  ]) {
    assert.equal(verifyCrx3(buildRawCrx(badHeader, SAMPLE_ZIP)).code, 'CRX_HEADER_INVALID');
  }

  // Wrong wire types on known fields must be rejected (not silently skipped)
  assert.equal(
    verifyCrx3(buildRawCrx(Buffer.concat([validHeader, Buffer.from([0x10, 0x01])]), SAMPLE_ZIP)).code, // field 2 as varint
    'CRX_HEADER_INVALID'
  );
  assert.equal(
    verifyCrx3(buildRawCrx(Buffer.concat([encodeLengthDelimitedField(2, validProof), encodeVarint(10000 * 8 + 0), Buffer.from([0x01])]), SAMPLE_ZIP)).code,
    'CRX_HEADER_INVALID'
  );

  // Missing or duplicate signed_header_data
  assert.equal(verifyCrx3(buildRawCrx(encodeLengthDelimitedField(2, validProof), SAMPLE_ZIP)).code, 'CRX_HEADER_INVALID');
  assert.equal(
    verifyCrx3(buildRawCrx(Buffer.concat([validHeader, encodeLengthDelimitedField(10000, signedData)]), SAMPLE_ZIP)).code,
    'CRX_HEADER_INVALID'
  );

  // 0 proofs or > MAX_CRX3_PROOFS
  assert.equal(verifyCrx3(buildRawCrx(encodeLengthDelimitedField(10000, signedData), SAMPLE_ZIP)).code, 'CRX_REQUIRED_PROOF_MISSING');
  const tooManyProofs = Buffer.concat([
    ...Array.from({ length: MAX_CRX3_PROOFS + 1 }, () => encodeLengthDelimitedField(2, validProof)),
    encodeLengthDelimitedField(10000, signedData),
  ]);
  assert.equal(verifyCrx3(buildRawCrx(tooManyProofs, SAMPLE_ZIP)).code, 'CRX_REQUIRED_PROOF_MISSING');

  // Wrong-length crx_id (15B / 17B) and duplicate crx_id
  for (const badSigned of [
    encodeLengthDelimitedField(1, Buffer.alloc(15, 0xaa)),
    encodeLengthDelimitedField(1, Buffer.alloc(17, 0xaa)),
    Buffer.concat([signedData, signedData]),
  ]) {
    const h = Buffer.concat([encodeLengthDelimitedField(2, validProof), encodeLengthDelimitedField(10000, badSigned)]);
    assert.equal(verifyCrx3(buildRawCrx(h, SAMPLE_ZIP)).code, 'CRX_HEADER_INVALID');
  }

  // Duplicate public_key inside AsymmetricKeyProof rejected
  const dupProof = Buffer.concat([validProof, encodeLengthDelimitedField(1, RSA_2048.publicKeyDer)]);
  assert.equal(
    verifyCrx3(buildRawCrx(Buffer.concat([encodeLengthDelimitedField(2, dupProof), encodeLengthDelimitedField(10000, signedData)]), SAMPLE_ZIP)).code,
    'CRX_HEADER_INVALID'
  );

  // Valid unknown fields (including 10-byte negative int64 varint and field 4 verified_contents without EOCD) MUST be accepted
  const unknownNegativeVarint = Buffer.concat([
    encodeVarint(99 * 8 + 0),
    Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]), // -1 as uint64 varint (> 2^53)
  ]);
  const unknownVerifiedContents = encodeLengthDelimitedField(4, Buffer.from('gzip-verified-contents-stub'));
  const extHeader = Buffer.concat([validHeader, unknownNegativeVarint, unknownVerifiedContents]);
  assert.equal(verifyCrx3(buildRawCrx(extHeader, SAMPLE_ZIP)).valid, true);
});

test('verifyCrx3 enforces key strength/curve, crx_id binding, ZIP payload validity, and multi-proof verification', () => {
  // 1. Validly signed 1024-bit RSA proof must be rejected (CRX_KEY_INVALID)
  const rsa1024PubDer = RSA_1024.publicKey.export({ type: 'spki', format: 'der' });
  const rsa1024Signed = encodeLengthDelimitedField(1, deriveCrxIdBytes(rsa1024PubDer));
  const rsa1024Proof = signCustomProof(RSA_1024.privateKey, rsa1024PubDer, rsa1024Signed, SAMPLE_ZIP, 'RSA-SHA256');
  assert.equal(
    verifyCrx3(buildRawCrx(Buffer.concat([encodeLengthDelimitedField(2, rsa1024Proof), encodeLengthDelimitedField(10000, rsa1024Signed)]), SAMPLE_ZIP)).code,
    'CRX_KEY_INVALID'
  );

  // 2. Validly signed ECDSA P-384 (secp384r1) proof in field 3 must be rejected (only NIST P-256 allowed)
  const p384PubDer = EC_P384.publicKey.export({ type: 'spki', format: 'der' });
  const p384Signed = encodeLengthDelimitedField(1, deriveCrxIdBytes(p384PubDer));
  const p384Proof = signCustomProof(EC_P384.privateKey, p384PubDer, p384Signed, SAMPLE_ZIP, 'SHA256');
  assert.equal(
    verifyCrx3(buildRawCrx(Buffer.concat([encodeLengthDelimitedField(3, p384Proof), encodeLengthDelimitedField(10000, p384Signed)]), SAMPLE_ZIP)).code,
    'CRX_KEY_INVALID'
  );

  // 3. Cross-type smuggling: EC P-256 in field 2 (RSA) AND RSA-2048 in field 3 (ECDSA) -> CRX_KEY_INVALID
  const p256PubDer = EC_P256.publicKey.export({ type: 'spki', format: 'der' });
  const p256IdBytes = deriveCrxIdBytes(p256PubDer);
  const p256Signed = encodeLengthDelimitedField(1, p256IdBytes);
  const p256Proof = signCustomProof(EC_P256.privateKey, p256PubDer, p256Signed, SAMPLE_ZIP, 'SHA256');

  assert.equal(
    verifyCrx3(buildRawCrx(Buffer.concat([encodeLengthDelimitedField(2, p256Proof), encodeLengthDelimitedField(10000, p256Signed)]), SAMPLE_ZIP)).code,
    'CRX_KEY_INVALID'
  );
  const rsaSigned = encodeLengthDelimitedField(1, deriveCrxIdBytes(RSA_2048.publicKeyDer));
  const rsaProof = signCustomProof(crypto.createPrivateKey(RSA_2048.privateKeyPem), RSA_2048.publicKeyDer, rsaSigned, SAMPLE_ZIP, 'RSA-SHA256');
  assert.equal(
    verifyCrx3(buildRawCrx(Buffer.concat([encodeLengthDelimitedField(3, rsaProof), encodeLengthDelimitedField(10000, rsaSigned)]), SAMPLE_ZIP)).code,
    'CRX_KEY_INVALID'
  );

  // 4. Valid RSA signature whose public key does NOT match SignedData.crx_id -> CRX_REQUIRED_PROOF_MISSING
  const wrongIdSigned = encodeLengthDelimitedField(1, deriveCrxIdBytes(RSA_2048_ALT.publicKeyDer));
  const mismatchProof = signCustomProof(crypto.createPrivateKey(RSA_2048.privateKeyPem), RSA_2048.publicKeyDer, wrongIdSigned, SAMPLE_ZIP, 'RSA-SHA256');
  assert.equal(
    verifyCrx3(buildRawCrx(Buffer.concat([encodeLengthDelimitedField(2, mismatchProof), encodeLengthDelimitedField(10000, wrongIdSigned)]), SAMPLE_ZIP)).code,
    'CRX_REQUIRED_PROOF_MISSING'
  );

  // 5. Valid RSA signature over non-ZIP payload -> CRX_ARCHIVE_INVALID
  const nonZipPayload = Buffer.from('THIS_IS_SIGNED_BUT_NOT_A_VALID_ZIP_ARCHIVE_AT_ALL_0000000000');
  const nonZipProof = signCustomProof(crypto.createPrivateKey(RSA_2048.privateKeyPem), RSA_2048.publicKeyDer, rsaSigned, nonZipPayload, 'RSA-SHA256');
  assert.equal(
    verifyCrx3(buildRawCrx(Buffer.concat([encodeLengthDelimitedField(2, nonZipProof), encodeLengthDelimitedField(10000, rsaSigned)]), nonZipPayload)).code,
    'CRX_ARCHIVE_INVALID'
  );

  // 6. Multi-proof: 1 valid + 1 invalid proof -> CRX_SIGNATURE_INVALID
  const bogusProof = Buffer.concat([
    encodeLengthDelimitedField(1, RSA_2048_ALT.publicKeyDer),
    encodeLengthDelimitedField(2, Buffer.alloc(256, 0x42)),
  ]);
  const badMultiHeader = Buffer.concat([
    encodeLengthDelimitedField(2, rsaProof),
    encodeLengthDelimitedField(2, bogusProof),
    encodeLengthDelimitedField(10000, rsaSigned),
  ]);
  assert.equal(verifyCrx3(buildRawCrx(badMultiHeader, SAMPLE_ZIP)).code, 'CRX_SIGNATURE_INVALID');

  // 7. Valid 2-proof CRX3 (publisher RSA proof + developer ECDSA P-256 proof matching crx_id) -> PASS
  const pubRsaOverP256Id = signCustomProof(
    crypto.createPrivateKey(RSA_2048.privateKeyPem),
    RSA_2048.publicKeyDer,
    p256Signed,
    SAMPLE_ZIP,
    'RSA-SHA256'
  );
  const validMultiHeader = Buffer.concat([
    encodeLengthDelimitedField(2, pubRsaOverP256Id),
    encodeLengthDelimitedField(3, p256Proof),
    encodeLengthDelimitedField(10000, p256Signed),
  ]);
  const resMulti = verifyCrx3(buildRawCrx(validMultiHeader, SAMPLE_ZIP));
  assert.equal(resMulti.valid, true);
  assert.equal(resMulti.proofCount, 2);
  assert.equal(resMulti.extensionId, encodeExtensionId(p256IdBytes));
  assert.equal(resMulti.publicKeyBase64, p256PubDer.toString('base64'));
});

test('writeKeyFile creates RSA-4096 key atomically, refuses overwrite/directory, and enforces POSIX 0600 on force', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaman-keygen-'));
  try {
    const keyPath = path.join(tmpDir, 'nested', 'signing.pem');
    const created = writeKeyFile(keyPath);
    assert.equal(created.modulusLength, DEFAULT_RSA_MODULUS_BITS);
    assert.match(created.extensionId, /^[a-p]{32}$/);
    assert.equal(getExtensionIdFromPrivateKey(fs.readFileSync(keyPath, 'utf8')), created.extensionId);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
    }

    // Refuses overwrite without force, refuses directory, rejects out-of-range bits
    assert.throws(() => writeKeyFile(keyPath), /already exists/i);
    assert.throws(() => writeKeyFile(tmpDir), /directory/i);
    assert.throws(() => writeKeyFile(path.join(tmpDir, 'weak.pem'), { modulusLength: 1024 }), /2048/);
    assert.throws(() => writeKeyFile(path.join(tmpDir, 'huge.pem'), { modulusLength: 16384 }), /8192/);

    // Explicit force atomically replaces key and enforces strict 0600 on POSIX
    if (process.platform !== 'win32') fs.chmodSync(keyPath, 0o644);
    const replaced = writeKeyFile(keyPath, { modulusLength: 2048, force: true });
    assert.equal(replaced.modulusLength, 2048);
    assert.notEqual(replaced.extensionId, created.extensionId);
    assert.equal(getExtensionIdFromPrivateKey(fs.readFileSync(keyPath, 'utf8')), replaced.extensionId);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('packageExtension supports all key sources, isolated distDir, fail-before-write, and deterministic SOURCE_DATE_EPOCH', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaman-pkg-'));
  const origEnvKey = process.env.CRX_PRIVATE_KEY;
  const origEnvPath = process.env.CRX_PRIVATE_KEY_PATH;
  const origEpoch = process.env.SOURCE_DATE_EPOCH;
  const distDir = path.join(tmpDir, 'dist');

  try {
    delete process.env.CRX_PRIVATE_KEY;
    delete process.env.CRX_PRIVATE_KEY_PATH;
    process.env.SOURCE_DATE_EPOCH = '1765200000';

    // 1. In-memory privateKey -> emits both .zip and verified .crx with byte-identical payload
    const out1 = path.join(tmpDir, 'out1');
    const withCrx = await packageExtension({
      outDir: out1,
      distDir,
      privateKey: RSA_2048.privateKeyPem,
      allowDefaultKeyFile: false,
    });
    assert.equal(withCrx.extensionId, RSA_2048.extensionId);
    assert.match(withCrx.crxName, /^MediaMan-v.+\.crx$/);
    const zipBytes = fs.readFileSync(withCrx.archivePath);
    const crxBytes = fs.readFileSync(withCrx.crxPath);
    const verified = verifyCrx3(crxBytes, { expectedExtensionId: RSA_2048.extensionId });
    assert.equal(verified.valid, true);
    assert.deepEqual(crxBytes.subarray(verified.zipOffset), zipBytes);

    // 2. CRX_PRIVATE_KEY env var (base64-encoded CI secret) -> exact same deterministic ZIP & CRX!
    const out2 = path.join(tmpDir, 'out2');
    process.env.CRX_PRIVATE_KEY = Buffer.from(RSA_2048.privateKeyPem, 'utf8').toString('base64');
    const fromEnv = await packageExtension({ outDir: out2, distDir, allowDefaultKeyFile: false });
    assert.equal(fromEnv.keySource, 'env:CRX_PRIVATE_KEY');
    assert.equal(fromEnv.extensionId, RSA_2048.extensionId);
    assert.equal(fromEnv.zipSha256, withCrx.zipSha256, 'SOURCE_DATE_EPOCH must yield deterministic ZIP');
    assert.equal(fromEnv.crxSha256, withCrx.crxSha256, 'Deterministic ZIP + RSA_PKCS1_SHA256 must yield deterministic CRX');

    // 3. Explicit keyPath overrides CRX_PRIVATE_KEY (precedence check)
    const altKeyPath = path.join(tmpDir, 'alt.pem');
    fs.writeFileSync(altKeyPath, RSA_2048_ALT.privateKeyPem, 'utf8');
    const out3 = path.join(tmpDir, 'out3');
    const fromKeyPath = await packageExtension({ outDir: out3, distDir, keyPath: altKeyPath, allowDefaultKeyFile: false });
    assert.equal(fromKeyPath.extensionId, RSA_2048_ALT.extensionId);

    // 4. noCrx: true ignores CRX_PRIVATE_KEY cleanly
    const outNoCrx = path.join(tmpDir, 'out-nocrx');
    const noCrxRes = await packageExtension({ outDir: outNoCrx, distDir, noCrx: true, allowDefaultKeyFile: false });
    assert.equal(noCrxRes.crxPath, null);
    assert.equal(fs.existsSync(noCrxRes.archivePath), true);

    // 5. Malformed CRX_PRIVATE_KEY fails BEFORE writing any .zip to outDir (and never leaks secret)
    const outBad = path.join(tmpDir, 'out-bad');
    process.env.CRX_PRIVATE_KEY = 'BAD_ENV_SECRET_CANARY_12345';
    await assert.rejects(
      () => packageExtension({ outDir: outBad, distDir, allowDefaultKeyFile: false }),
      (err) => !String(err.message).includes('BAD_ENV_SECRET_CANARY_12345')
    );
    assert.equal(fs.existsSync(outBad), false, 'Invalid signing key must fail upfront before writing ZIP');

    // 6. Whitespace-only CRX_PRIVATE_KEY -> treated as unset; CRX_PRIVATE_KEY_PATH valid & missing
    process.env.CRX_PRIVATE_KEY = '   \n\t  ';
    const outWs = path.join(tmpDir, 'out-ws');
    const wsRes = await packageExtension({ outDir: outWs, distDir, allowDefaultKeyFile: false });
    assert.equal(wsRes.crxPath, null);

    await assert.rejects(
      () => packageExtension({ outDir: outWs, distDir, allowDefaultKeyFile: false, requireCrx: true }),
      /CRX signing key/i
    );

    delete process.env.CRX_PRIVATE_KEY;
    process.env.CRX_PRIVATE_KEY_PATH = altKeyPath;
    const outEnvPath = path.join(tmpDir, 'out-envpath');
    const envPathRes = await packageExtension({ outDir: outEnvPath, distDir, allowDefaultKeyFile: false });
    assert.equal(envPathRes.keySource, 'env:CRX_PRIVATE_KEY_PATH');
    assert.equal(envPathRes.extensionId, RSA_2048_ALT.extensionId);

    process.env.CRX_PRIVATE_KEY_PATH = path.join(tmpDir, 'missing-env.pem');
    await assert.rejects(
      () => packageExtension({ outDir: outEnvPath, distDir, allowDefaultKeyFile: false }),
      /not found/i
    );
  } finally {
    if (origEnvKey === undefined) delete process.env.CRX_PRIVATE_KEY;
    else process.env.CRX_PRIVATE_KEY = origEnvKey;
    if (origEnvPath === undefined) delete process.env.CRX_PRIVATE_KEY_PATH;
    else process.env.CRX_PRIVATE_KEY_PATH = origEnvPath;
    if (origEpoch === undefined) delete process.env.SOURCE_DATE_EPOCH;
    else process.env.SOURCE_DATE_EPOCH = origEpoch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('generateReleaseNotes verifies ZIP+CRX parity, renders both SHA-256 digests, and handles changelog edge cases', () => {
  const sampleChangelog = '# Changelog\r\n\r\n## [2.0.0] - 2026-01-02\r\n- Big feature\r\n\r\n## [1.0.0] - 2026-01-01\r\n- Initial\r\n';
  assert.equal(extractChangelogSection(sampleChangelog, '2.0.0'), '- Big feature');
  assert.equal(extractChangelogSection(sampleChangelog, '1.0.0'), '- Initial');
  assert.equal(extractChangelogSection(sampleChangelog, '9.9.9'), '');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaman-notes-'));
  try {
    const zipPath = path.join(tmpDir, 'MediaMan-v2.3.0.zip');
    const altZipPath = path.join(tmpDir, 'MediaMan-v9.9.9.zip');
    const crxPath = path.join(tmpDir, 'MediaMan-v2.3.0.crx');
    fs.writeFileSync(zipPath, SAMPLE_ZIP);
    fs.writeFileSync(altZipPath, SAMPLE_ZIP_ALT);
    const zipSha256 = crypto.createHash('sha256').update(SAMPLE_ZIP).digest('hex');
    const packed = packCrx3(SAMPLE_ZIP, RSA_2048.privateKeyPem);
    fs.writeFileSync(crxPath, packed.crxBuffer);

    // Dual ZIP + CRX notes include BOTH SHA-256 digests, Extension ID, changelog body, and honest Chrome notice
    const dualNotes = generateReleaseNotes({ tag: '2.3.0', assetPath: zipPath, crxPath });
    assert.ok(dualNotes.includes("## What's New in v2.3.0"));
    assert.ok(dualNotes.includes('On-Page Quick Download Hover Button'));
    assert.ok(dualNotes.includes('MediaMan-v2.3.0.crx'));
    assert.ok(dualNotes.includes('MediaMan-v2.3.0.zip'));
    assert.ok(dualNotes.includes(packed.sha256));
    assert.ok(dualNotes.includes(zipSha256));
    assert.ok(dualNotes.includes(RSA_2048.extensionId));
    assert.ok(dualNotes.includes('Chrome Stable on Windows'));

    // Backwards-compatible ZIP-only notes + unknown version fallback
    const zipOnlyNotes = generateReleaseNotes({ tag: 'v9.9.9', assetPath: zipPath });
    assert.ok(zipOnlyNotes.includes('Maintenance and stability updates.'));
    assert.ok(zipOnlyNotes.includes(zipSha256));
    assert.equal(zipOnlyNotes.includes('.crx'), false);

    // Valid CRX whose embedded ZIP does NOT match assetPath must fail closed!
    assert.throws(
      () => generateReleaseNotes({ tag: 'v2.3.0', assetPath: altZipPath, crxPath }),
      /does not match ZIP asset/i
    );

    // Tampered CRX must fail closed!
    const badCrxPath = path.join(tmpDir, 'bad.crx');
    const tampered = Buffer.from(packed.crxBuffer);
    tampered[packed.zipOffset + 5] ^= 0xff;
    fs.writeFileSync(badCrxPath, tampered);
    assert.throws(
      () => generateReleaseNotes({ tag: 'v2.3.0', assetPath: zipPath, crxPath: badCrxPath }),
      /CRX3 verification failed/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Repository security contracts: .gitignore blocks secrets and release.yml isolates CRX_PRIVATE_KEY in a zero-npm sign job', () => {
  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  for (const pattern of ['*.crx', '*.pem', '*.key', '*.p12', '*.pfx', '.env', '.env.*']) {
    assert.ok(
      gitignore.split(/\r?\n/).some((line) => line.trim() === pattern),
      `.gitignore must block ${pattern}`
    );
  }

  const releaseYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  const buildIdx = releaseYml.indexOf('\n  build:');
  const installIdx = releaseYml.indexOf('Install dependencies');
  const testIdx = releaseYml.indexOf('npm run test:unit');
  const signIdx = releaseYml.indexOf('\n  sign:');
  const uploadBundleIdx = releaseYml.indexOf('Upload release bundle');
  const publishIdx = releaseYml.indexOf('\n  publish:');

  assert.ok(buildIdx > -1 && installIdx > -1 && testIdx > -1 && signIdx > -1 && uploadBundleIdx > -1 && publishIdx > -1);
  assert.ok(buildIdx < installIdx && installIdx < testIdx && testIdx < signIdx && signIdx < uploadBundleIdx && uploadBundleIdx < publishIdx);

  // CRX_PRIVATE_KEY must appear EXACTLY ONCE, exclusively inside the isolated `sign` job before artifact upload
  const secretMatches = [...releaseYml.matchAll(/secrets\.CRX_PRIVATE_KEY/g)];
  assert.equal(secretMatches.length, 1, 'secrets.CRX_PRIVATE_KEY must appear exactly once');
  assert.ok(secretMatches[0].index > signIdx && secretMatches[0].index < uploadBundleIdx);

  // Isolated `sign` job must execute ZERO npm commands (no node_modules in signing runner!)
  const signJobSlice = releaseYml.slice(signIdx, publishIdx);
  const signCodeLines = signJobSlice
    .split(/\r?\n/)
    .filter((l) => !/^\s*(?:#|echo\s+"::warning::)/.test(l))
    .join('\n');
  assert.equal(/\bnpm\s+(?:ci|install|run)\b/.test(signCodeLines), false, 'sign job must not execute npm');
  assert.ok(signJobSlice.includes('scripts/crx3.mjs sign'), 'sign job must sign with zero-dep crx3.mjs');
  assert.ok(signJobSlice.includes('scripts/crx3.mjs verify'), 'sign job must verify generated .crx');
  assert.equal(releaseYml.includes('.pem'), false, 'release.yml must never reference or upload .pem files');

  const ciYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ciYml.includes('scripts/crx3.mjs sign') && ciYml.includes('scripts/crx3.mjs verify'));
  assert.ok(ciYml.includes('trap ') && ciYml.includes('generate-release-notes.mjs'));

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, pkg.version, 'manifest.json and package.json versions must match');
  assert.equal(
    manifest.update_url,
    'https://github.com/sshihabb007/MediaMan/releases/latest/download/updates.xml',
    'manifest.json must declare GitHub Releases updates.xml update_url'
  );
  assert.ok(signJobSlice.includes('scripts/crx3.mjs updates-xml'), 'sign job must generate updates.xml');
  assert.ok(releaseYml.includes('--updates-xml'), 'release.yml must pass --updates-xml to generate-release-notes.mjs');
  assert.ok(ciYml.includes('scripts/crx3.mjs updates-xml'), 'ci.yml must smoke-test updates-xml generation');
  assert.ok(pkg.scripts['crx:keygen'] && pkg.scripts['crx:sign'] && pkg.scripts['crx:verify'] && pkg.scripts['crx:updates-xml']);
  assert.ok(pkg.scripts['test:unit'].includes('tests/crx3.test.mjs'));
});

test('updates.xml generation, strict validation, CLI, and release-notes parity enforcement', () => {
  const xml = generateUpdatesXml({
    extensionId: RSA_2048.extensionId,
    version: '2.4.0',
    repo: 'sshihabb007/MediaMan',
  });
  const parsed = parseUpdatesXml(xml);
  assert.deepEqual(parsed, {
    extensionId: RSA_2048.extensionId,
    version: '2.4.0',
    codebaseUrl: 'https://github.com/sshihabb007/MediaMan/releases/download/v2.4.0/MediaMan-v2.4.0.crx',
    prodversionmin: '116.0.0.0',
  });

  // Order-independent attribute parsing works cleanly
  const reorderedXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">\n` +
    `  <app appid="${RSA_2048.extensionId}">\n` +
    `    <updatecheck version="2.4.0" codebase="https://github.com/sshihabb007/MediaMan/releases/download/v2.4.0/MediaMan-v2.4.0.crx" />\n` +
    `  </app>\n</gupdate>\n`;
  assert.equal(parseUpdatesXml(reorderedXml)?.version, '2.4.0');

  // Rejects XML comment smuggling, DOCTYPE, duplicate elements, credentials, query/hash, non-.crx, leading zeros, >65535
  assert.equal(
    parseUpdatesXml(`<!-- <app appid="${RSA_2048.extensionId}"><updatecheck codebase="https://github.com/sshihabb007/MediaMan/releases/download/v2.4.0/MediaMan-v2.4.0.crx" version="2.4.0" /> -->${xml}`),
    null,
    'XML comment smuggling must be rejected'
  );
  assert.equal(parseUpdatesXml(`<!DOCTYPE gupdate>${xml}`), null, 'DOCTYPE must be rejected');
  assert.equal(
    parseUpdatesXml(xml.replace('</app>', `<updatecheck codebase="https://evil.example/x.crx" version="9.9.9" /></app>`)),
    null,
    'Duplicate <updatecheck> must be rejected'
  );
  assert.equal(
    parseUpdatesXml(xml.replace('https://github.com/', 'https://user:pass@github.com/')),
    null,
    'Credentials in codebase URL must be rejected'
  );
  assert.throws(() => generateUpdatesXml({ extensionId: RSA_2048.extensionId, version: '02.4.0' }), /version/i);
  assert.throws(() => generateUpdatesXml({ extensionId: RSA_2048.extensionId, version: '70000.0.0' }), /version/i);
  assert.throws(() => generateUpdatesXml({ extensionId: RSA_2048.extensionId, version: '2.4.0', crxFileName: 'bad.zip' }), /filename/i);
  assert.throws(() => generateUpdatesXml({ extensionId: RSA_2048.extensionId, version: '2.4.0', crxFileName: 'a..b.crx' }), /filename/i);

  // Rejects invalid appid, invalid version, HTTP URL, credentials, XML metacharacters, path traversal
  assert.throws(() => generateUpdatesXml({ extensionId: 'not-valid', version: '2.4.0' }), /extensionId/i);
  assert.throws(() => generateUpdatesXml({ extensionId: RSA_2048.extensionId, version: '2.4.0-rc1' }), /version/i);
  assert.throws(
    () => generateUpdatesXml({ extensionId: RSA_2048.extensionId, version: '2.4.0', codebaseUrl: 'http://github.com/a/b.crx' }),
    /HTTPS/i
  );
  assert.throws(
    () => generateUpdatesXml({ extensionId: RSA_2048.extensionId, version: '2.4.0', codebaseUrl: 'https://user:pass@github.com/a/b.crx' }),
    /HTTPS|credentials/i
  );
  assert.throws(
    () => generateUpdatesXml({ extensionId: RSA_2048.extensionId, version: '2.4.0', crxFileName: 'bad"><x.crx' }),
    /filename/i
  );
  assert.throws(
    () => generateUpdatesXml({ extensionId: RSA_2048.extensionId, version: '2.4.0', repo: '../evil' }),
    /repository/i
  );
  assert.equal(parseUpdatesXml('<not-xml/>'), null);

  // Release notes updates.xml parity enforcement (appid, version, filename)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaman-updxml-'));
  try {
    const zipPath = path.join(tmpDir, 'MediaMan-v2.4.0.zip');
    const crxPath = path.join(tmpDir, 'MediaMan-v2.4.0.crx');
    const xmlPath = path.join(tmpDir, 'updates.xml');
    fs.writeFileSync(zipPath, SAMPLE_ZIP);
    const packed = packCrx3(SAMPLE_ZIP, RSA_2048.privateKeyPem);
    fs.writeFileSync(crxPath, packed.crxBuffer);

    execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'crx3.mjs'), 'updates-xml', crxPath, '--version=2.4.0', `--out=${xmlPath}`],
      { encoding: 'utf8' }
    );
    const notes = generateReleaseNotes({ tag: 'v2.4.0', assetPath: zipPath, crxPath, updatesXmlPath: xmlPath });
    assert.ok(notes.includes('updates.xml'));
    assert.ok(notes.includes(RSA_2048.extensionId));

    // Mismatched appid in updates.xml must fail closed
    const badAppIdXml = path.join(tmpDir, 'bad-appid.xml');
    fs.writeFileSync(
      badAppIdXml,
      generateUpdatesXml({ extensionId: RSA_2048_ALT.extensionId, version: '2.4.0' }),
      'utf8'
    );
    assert.throws(
      () => generateReleaseNotes({ tag: 'v2.4.0', assetPath: zipPath, crxPath, updatesXmlPath: badAppIdXml }),
      /appid/i
    );

    // Mismatched version in updates.xml must fail closed
    const badVerXml = path.join(tmpDir, 'bad-ver.xml');
    fs.writeFileSync(
      badVerXml,
      generateUpdatesXml({ extensionId: RSA_2048.extensionId, version: '2.3.0', crxFileName: 'MediaMan-v2.4.0.crx' }),
      'utf8'
    );
    assert.throws(
      () => generateReleaseNotes({ tag: 'v2.4.0', assetPath: zipPath, crxPath, updatesXmlPath: badVerXml }),
      /version/i
    );

    // updatesXmlPath without crxPath must fail closed
    assert.throws(
      () => generateReleaseNotes({ tag: 'v2.4.0', assetPath: zipPath, updatesXmlPath: xmlPath }),
      /requires --crx/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('In-extension GitHub update checker enforces URL pinning, SemVer comparison, 24h cache, cooldown, sender auth & Incognito isolation', async () => {
  // 1. Version parsing & comparison (strict uint16, no leading zeros, no uppercase V)
  assert.deepEqual(parseNumericVersion('v2.4.0'), [2, 4, 0, 0]);
  assert.equal(compareVersions('2.4.1', '2.4.0'), 1);
  assert.equal(compareVersions('2.10.0', '2.9.9'), 1);
  assert.equal(compareVersions('v2.4.0', '2.4.0.0'), 0);
  assert.equal(compareVersions('2.3.9', '2.4.0'), -1);
  assert.equal(parseNumericVersion('2.4.0-rc.1'), null);
  assert.equal(parseNumericVersion('02.4.0'), null);
  assert.equal(parseNumericVersion('70000.0.0'), null);
  assert.equal(parseNumericVersion('javascript:alert(1)'), null);
  assert.equal(compareVersions('bad', '2.4.0'), null);

  // 2. Strict GitHub redirect URL pinning
  assert.deepEqual(
    parseReleaseTagFromUrl('https://github.com/sshihabb007/MediaMan/releases/tag/v2.5.0'),
    {
      version: '2.5.0',
      tag: 'v2.5.0',
      releaseUrl: 'https://github.com/sshihabb007/MediaMan/releases/tag/v2.5.0',
    }
  );
  for (const badUrl of [
    'http://github.com/sshihabb007/MediaMan/releases/tag/v2.5.0',
    'https://github.com.evil.com/sshihabb007/MediaMan/releases/tag/v2.5.0',
    'https://github.com:444/sshihabb007/MediaMan/releases/tag/v2.5.0',
    'https://user@github.com/sshihabb007/MediaMan/releases/tag/v2.5.0',
    'https://github.com/attacker/MediaMan/releases/tag/v2.5.0',
    'https://github.com/sshihabb007/MediaMan/releases/download/v2.5.0/evil.exe',
    'https://github.com/sshihabb007/MediaMan/releases/tag/v2.5.0/extra',
    'https://github.com/sshihabb007/MediaMan/releases/tag/V2.5.0',
    'https://github.com/sshihabb007/MediaMan/releases/tag/v0002.5.0',
    'https://github.com/sshihabb007/MediaMan/releases/tag/v2.5.0?x=1',
    'javascript:alert(1)',
  ]) {
    assert.equal(parseReleaseTagFromUrl(badUrl), null, `Must reject spoofed URL: ${badUrl}`);
  }

  // 3. Sender authorization (enforces origin, frameId === 0, active lifecycle, tab.url parity)
  const selfUrl = 'chrome-extension://abcdef/ui/images/images.html';
  assert.equal(isAuthorizedUpdateSender({ id: 'abcdef', origin: 'chrome-extension://abcdef', url: selfUrl, frameId: 0, documentLifecycle: 'active' }, 'abcdef', selfUrl), true);
  assert.equal(isAuthorizedUpdateSender({ id: 'abcdef', url: `${selfUrl}?mode=sidePanel` }, 'abcdef', selfUrl), true);
  assert.equal(isAuthorizedUpdateSender({ id: 'abcdef', url: selfUrl, frameId: 2 }, 'abcdef', selfUrl), false);
  assert.equal(isAuthorizedUpdateSender({ id: 'abcdef', url: selfUrl, documentLifecycle: 'prerender' }, 'abcdef', selfUrl), false);
  assert.equal(isAuthorizedUpdateSender({ id: 'abcdef', url: selfUrl, tab: { url: 'https://evil.example/' } }, 'abcdef', selfUrl), false);
  assert.equal(isAuthorizedUpdateSender({ id: 'abcdef', url: 'https://evil.example/' }, 'abcdef', selfUrl), false);
  assert.equal(isAuthorizedUpdateSender({ id: 'other', url: selfUrl }, 'abcdef', selfUrl), false);
  assert.equal(isAuthorizedUpdateSender({ id: 'abcdef', url: `${selfUrl}.evil.html` }, 'abcdef', selfUrl), false);

  // 4. Caching, coalescing, upgrade-clears-cache, cooldown, Incognito zero-network, offline resilience
  let now = 1_700_000_000_000;
  let currentVer = '2.4.0';
  let fetchCalls = 0;
  let remoteUrl = 'https://github.com/sshihabb007/MediaMan/releases/tag/v2.5.0';
  let fetchMode = 'ok';
  const store = {};

  const mockChrome = {
    runtime: { getManifest: () => ({ version: currentVer }) },
    extension: { inIncognitoContext: false },
    storage: {
      local: {
        get: async (k) => ({ [k]: store[k] }),
        set: async (obj) => { Object.assign(store, obj); },
      },
    },
  };

  const mockFetch = async (url, opts) => {
    fetchCalls++;
    assert.equal(url, `https://github.com/${UPDATE_REPO}/releases/latest`);
    assert.equal(opts.method, 'HEAD');
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.cache, 'no-store');
    if (fetchMode === 'throw') throw new Error('offline');
    if (fetchMode === '500') return { ok: false, status: 500, url: remoteUrl };
    return { ok: true, status: 200, url: remoteUrl };
  };

  const checker = createUpdateChecker({
    chromeApi: mockChrome,
    fetchImpl: mockFetch,
    nowImpl: () => now,
  });

  // Incognito must NEVER make a network request (even with force: true)
  const incog = await checker.checkForUpdate({ enabled: true, isIncognito: true, force: true });
  assert.equal(incog.skipped, true);
  assert.equal(incog.reason, 'incognito');
  assert.equal(fetchCalls, 0);

  // Disabled skips auto-check without fetching
  const disabled = await checker.checkForUpdate({ enabled: false, force: false });
  assert.equal(disabled.skipped, true);
  assert.equal(disabled.reason, 'disabled');
  assert.equal(fetchCalls, 0);

  // Concurrent calls coalesce into a single HEAD request and detect v2.5.0 update
  const [r1, r2] = await Promise.all([
    checker.checkForUpdate({ enabled: true }),
    checker.checkForUpdate({ enabled: true }),
  ]);
  assert.equal(fetchCalls, 1);
  assert.equal(r1.ok, true);
  assert.equal(r1.updateAvailable, true);
  assert.equal(r1.latestVersion, '2.5.0');
  assert.equal(r2.latestVersion, '2.5.0');
  assert.ok(store[UPDATE_CACHE_STORAGE_KEY]);

  // Within 24h auto-check uses cache (0 new fetches)
  now += 60 * 1000;
  const cachedRes = await checker.checkForUpdate({ enabled: true });
  assert.equal(fetchCalls, 1);
  assert.equal(cachedRes.fromCache, true);
  assert.equal(cachedRes.updateAvailable, true);

  // After user upgrades extension to 2.5.0, cached result immediately reports updateAvailable: false
  currentVer = '2.5.0';
  const postUpgrade = await checker.checkForUpdate({ enabled: true });
  assert.equal(fetchCalls, 1);
  assert.equal(postUpgrade.updateAvailable, false);

  // Manual force check within 10s cooldown returns cache without spamming GitHub; after 10s it fetches
  currentVer = '2.4.0';
  now = store[UPDATE_CACHE_STORAGE_KEY].checkedAt + UPDATE_MANUAL_COOLDOWN_MS - 1000;
  const throttled = await checker.checkForUpdate({ force: true });
  assert.equal(fetchCalls, 1);
  assert.equal(throttled.fromCache, true);

  now += 2000;
  remoteUrl = 'https://github.com/sshihabb007/MediaMan/releases/tag/v2.6.0';
  const forced = await checker.checkForUpdate({ force: true });
  assert.equal(fetchCalls, 2);
  assert.equal(forced.latestVersion, '2.6.0');
  assert.equal(forced.fromCache, false);

  // Spoofed redirect after 24h fails closed cleanly without poisoning cache and activates 15m failure backoff
  now += UPDATE_CHECK_INTERVAL_MS + 1000;
  remoteUrl = 'https://evil.example/sshihabb007/MediaMan/releases/tag/v9.9.9';
  const spoofed = await checker.checkForUpdate({ enabled: true });
  assert.equal(spoofed.ok, false);
  assert.equal(spoofed.updateAvailable, false);
  assert.equal(store[UPDATE_CACHE_STORAGE_KEY].latestVersion, '2.6.0', 'Spoofed redirect must not overwrite cache');
  const callsAfterSpoof = fetchCalls;

  // Auto-check immediately after failure backs off (0 extra network calls)
  now += 5000;
  await checker.checkForUpdate({ enabled: true });
  assert.equal(fetchCalls, callsAfterSpoof, 'Auto-check must back off for 15m after failure');

  // Manual force check still works when enabled: false (after 10s cooldown) and handles HTTP 500 cleanly
  now += UPDATE_MANUAL_COOLDOWN_MS + 1000;
  fetchMode = '500';
  const http500 = await checker.checkForUpdate({ enabled: false, force: true });
  assert.equal(http500.ok, false);
  assert.match(http500.error, /500/);

  // Offline exception fails gracefully without throwing (after cooldown)
  now += UPDATE_MANUAL_COOLDOWN_MS + 1000;
  fetchMode = 'throw';
  const offline = await checker.checkForUpdate({ force: true });
  assert.equal(offline.ok, false);
  assert.equal(offline.updateAvailable, false);

  // After 15m failure backoff expires, auto-check retries and recovers cleanly
  now += UPDATE_FAILURE_BACKOFF_MS + 1000;
  fetchMode = 'ok';
  remoteUrl = 'https://github.com/sshihabb007/MediaMan/releases/tag/v2.7.0';
  const recovered = await checker.checkForUpdate({ enabled: true });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.latestVersion, '2.7.0');

  // UI & zero-innerHTML contracts in images.html / images.js
  const imagesHtml = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'images', 'images.html'), 'utf8');
  const imagesJs = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'images', 'images.js'), 'utf8');
  for (const id of ['update-banner', 'update-banner-text', 'update-banner-open', 'update-banner-dismiss', 'pref-check-updates', 'pref-update-status', 'pref-open-update', 'pref-check-updates-now']) {
    assert.ok(imagesHtml.includes(`id="${id}"`), `images.html must include #${id}`);
  }
  assert.match(imagesJs, /\bcheckForUpdates:\s*true\b/);
  assert.equal(imagesJs.includes('.innerHTML'), false, 'images.js must maintain strict zero-innerHTML invariant');
  assert.equal(shouldRunUpdateCheck({ enabled: true, isIncognito: true, force: true }), false);
});

test('Strict CLI end-to-end flow & negative flag validation across crx3.mjs, package.mjs, and generate-release-notes.mjs', () => {
  // Unit-level strict parser assertions
  const parsedEq = parseStrictCliArgs(['--expect-id=abc', 'file.crx'], { 'expect-id': { type: 'string' } });
  assert.deepEqual({ ...parsedEq.values }, { 'expect-id': 'abc' });
  assert.deepEqual(parsedEq.positionals, ['file.crx']);
  const parsedEnd = parseStrictCliArgs(['--', '--weird-name.crx'], {});
  assert.deepEqual({ ...parsedEnd.values }, {});
  assert.deepEqual(parsedEnd.positionals, ['--weird-name.crx']);
  assert.throws(() => parseStrictCliArgs(['--unknown', '1'], {}), /Unknown option/);
  assert.throws(() => parseStrictCliArgs(['--expect-id'], { 'expect-id': { type: 'string' } }), /Missing value/);
  assert.throws(() => parseStrictCliArgs(['--force=true'], { force: { type: 'boolean' } }), /does not accept/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediaman-cli-'));
  const keyPath = path.join(tmpDir, 'test.pem');
  const distDir = path.join(tmpDir, 'dist');
  const outDir = path.join(tmpDir, 'out');
  const signedCrxPath = path.join(tmpDir, 'signed-standalone.crx');
  const notesPath = path.join(tmpDir, 'nested', 'release-notes.md');
  const manifestVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')).version;

  try {
    // 1. keygen CLI with --flag=value syntax, never leaks secret key bytes
    const keygenOut = execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'crx3.mjs'), 'keygen', `--out=${keyPath}`, '--bits=2048'],
      { encoding: 'utf8' }
    );
    assert.equal(fs.existsSync(keyPath), true);
    assert.equal(keygenOut.includes('BEGIN PRIVATE KEY'), false);

    // 2. id CLI
    const idOut = execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'crx3.mjs'), 'id', keyPath],
      { encoding: 'utf8' }
    ).trim();
    assert.match(idOut, /^[a-p]{32}$/);
    assert.ok(keygenOut.includes(idOut));

    // 3. package CLI (--no-crx + isolated --dist-dir) -> ZIP only
    execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'package.mjs'), '--no-crx', `--dist-dir=${distDir}`, `--out-dir=${outDir}`],
      { encoding: 'utf8' }
    );
    const zipPath = path.join(outDir, `MediaMan-v${manifestVer}.zip`);
    assert.equal(fs.existsSync(zipPath), true);
    assert.equal(fs.existsSync(path.join(outDir, `MediaMan-v${manifestVer}.crx`)), false);

    // 4. crx3.mjs sign CLI (zero-dependency standalone signing as used by release.yml sign job)
    const signOut = execFileSync(
      process.execPath,
      [
        path.join(ROOT, 'scripts', 'crx3.mjs'),
        'sign',
        zipPath,
        `--out=${signedCrxPath}`,
        `--key=${keyPath}`,
        `--expect-id=${idOut}`,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(fs.existsSync(signedCrxPath), true);
    assert.ok(signOut.includes(idOut));

    // 5. verify CLI with flag BEFORE positional AND --expect-id=<id> syntax
    const verifyFlagFirst = execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'crx3.mjs'), 'verify', '--expect-id', idOut, signedCrxPath],
      { encoding: 'utf8' }
    );
    assert.ok(verifyFlagFirst.includes('CRX3 OK:'));

    const verifyEquals = execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'crx3.mjs'), 'verify', signedCrxPath, `--expect-id=${idOut}`],
      { encoding: 'utf8' }
    );
    assert.ok(verifyEquals.includes('CRX3 OK:'));

    // Wrong --expect-id (both space and = forms) MUST exit 1 with CRX_ID_MISMATCH
    for (const badArgs of [
      ['verify', signedCrxPath, '--expect-id', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
      ['verify', signedCrxPath, '--expect-id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
    ]) {
      assert.throws(
        () => execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'crx3.mjs'), ...badArgs], { encoding: 'utf8', stdio: 'pipe' }),
        (err) => err.status === 1 && /CRX_ID_MISMATCH/.test(String(err.stderr))
      );
    }

    // Unknown flags / invalid --bits MUST fail closed across all 3 CLIs
    for (const [script, args] of [
      ['crx3.mjs', ['verify', signedCrxPath, '--expected-id', idOut]],
      ['crx3.mjs', ['keygen', '--out', path.join(tmpDir, 'x.pem'), '--bits', '2048.5']],
      ['crx3.mjs', ['keygen', '--out', path.join(tmpDir, 'x.pem'), '--bits', 'abc']],
      ['crx3.mjs', ['unknown-cmd']],
      ['package.mjs', ['--requrie-crx']],
      ['generate-release-notes.mjs', [`v${manifestVer}`, zipPath, '--crx-path', signedCrxPath]],
    ]) {
      assert.throws(
        () => execFileSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], { encoding: 'utf8', stdio: 'pipe' }),
        `Expected ${script} ${args.join(' ')} to fail closed`
      );
    }

    // 6. generate-release-notes CLI with --crx= and nested --out= + stdout mode + legacy positional outPath
    execFileSync(
      process.execPath,
      [
        path.join(ROOT, 'scripts', 'generate-release-notes.mjs'),
        `v${manifestVer}`,
        zipPath,
        `--crx=${signedCrxPath}`,
        `--out=${notesPath}`,
      ],
      { encoding: 'utf8' }
    );
    const notesText = fs.readFileSync(notesPath, 'utf8');
    assert.ok(notesText.includes(path.basename(signedCrxPath)));
    assert.ok(notesText.includes(idOut));

    const stdoutNotes = execFileSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'generate-release-notes.mjs'), `v${manifestVer}`, zipPath],
      { encoding: 'utf8' }
    );
    assert.ok(stdoutNotes.includes(`MediaMan-v${manifestVer}.zip`));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
