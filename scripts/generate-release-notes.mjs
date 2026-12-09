import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectExecution, parseStrictCliArgs, parseUpdatesXml, verifyCrx3 } from './crx3.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

export function extractChangelogSection(changelogText, version) {
  const lines = changelogText.replace(/\r\n/g, '\n').split('\n');
  const headerPrefix = `## [${version}]`;
  let startIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(headerPrefix)) {
      startIdx = i + 1;
      break;
    }
  }
  if (startIdx === -1) return '';

  const sectionLines = [];
  for (let i = startIdx; i < lines.length; i++) {
    if (lines[i].startsWith('## [')) break;
    sectionLines.push(lines[i]);
  }
  return sectionLines.join('\n').trim();
}

export function generateReleaseNotes({
  tag,
  assetPath,
  crxPath = null,
  updatesXmlPath = null,
  changelogPath = path.join(ROOT, 'CHANGELOG.md'),
}) {
  const normalizedTag = tag.startsWith('v') ? tag : `v${tag}`;
  const version = normalizedTag.slice(1);
  const changelog = fs.readFileSync(changelogPath, 'utf8');
  const body = extractChangelogSection(changelog, version) || 'Maintenance and stability updates.';

  const assetName = path.basename(assetPath);
  const assetBytes = fs.readFileSync(assetPath);
  const zipSha256 = crypto.createHash('sha256').update(assetBytes).digest('hex');

  let crxInfo = null;
  if (crxPath) {
    const crxBytes = fs.readFileSync(crxPath);
    const verified = verifyCrx3(crxBytes);
    if (!verified.valid) {
      throw new Error(
        `CRX3 verification failed for ${crxPath} [${verified.code}]: ${verified.error}`
      );
    }
    if (!crxBytes.subarray(verified.zipOffset).equals(assetBytes)) {
      throw new Error(
        `CRX3 embedded archive in ${crxPath} does not match ZIP asset ${assetPath}`
      );
    }
    crxInfo = {
      name: path.basename(crxPath),
      bytes: crxBytes.length,
      sha256: verified.sha256,
      extensionId: verified.extensionId,
    };
  }

  let updatesXmlInfo = null;
  if (updatesXmlPath) {
    if (!crxInfo) {
      throw new Error('--updates-xml requires --crx to verify appid consistency');
    }
    const xmlBytes = fs.readFileSync(updatesXmlPath);
    const xmlRaw = xmlBytes.toString('utf8');
    const parsedXml = parseUpdatesXml(xmlRaw);
    if (!parsedXml) {
      throw new Error(`Invalid updates.xml format at ${updatesXmlPath}`);
    }
    if (parsedXml.extensionId !== crxInfo.extensionId) {
      throw new Error(
        `updates.xml appid (${parsedXml.extensionId}) does not match CRX3 Extension ID (${crxInfo.extensionId})`
      );
    }
    if (parsedXml.version !== version) {
      throw new Error(`updates.xml version (${parsedXml.version}) does not match release version (${version})`);
    }
    const parsedCodebase = new URL(parsedXml.codebaseUrl);
    const expectedPathSuffix = `/releases/download/${normalizedTag}/${crxInfo.name}`;
    if (
      parsedCodebase.hostname.toLowerCase() !== 'github.com' ||
      !parsedCodebase.pathname.endsWith(expectedPathSuffix)
    ) {
      throw new Error(
        `updates.xml codebase URL (${parsedXml.codebaseUrl}) must target GitHub Releases ${expectedPathSuffix}`
      );
    }
    updatesXmlInfo = {
      name: path.basename(updatesXmlPath),
      bytes: xmlBytes.length,
      sha256: crypto.createHash('sha256').update(xmlBytes).digest('hex'),
    };
  }

  const installSection = crxInfo
    ? [
        '## Quick Install (Chrome & Brave)',
        '',
        '### Option A: `.crx` Drag-and-Drop *(Brave, Vivaldi, Opera, Ungoogled Chromium, Linux Chrome/Chromium & Policy-Managed Browsers)*',
        '',
        `1. Download \`${crxInfo.name}\` below.`,
        '2. Open `brave://extensions` or `chrome://extensions` and enable **Developer mode**.',
        `3. Drag and drop \`${crxInfo.name}\` onto the extensions page and click **Add extension**.`,
        '',
        '> **Note:** Google Chrome Stable on Windows & macOS blocks off-store `.crx` installs unless permitted by enterprise policy (`ExtensionInstallAllowlist` / `ExtensionInstallForcelist`). Use Option B below on Windows/macOS Chrome Stable.',
        '',
        '### Option B: `.zip` Load Unpacked *(Works on all Chrome & Brave builds, including Windows & macOS Chrome Stable)*',
        '',
        `1. Download \`${assetName}\` below and extract it.`,
        '2. Open `chrome://extensions` or `brave://extensions`.',
        '3. Enable **Developer mode**, click **Load unpacked**, and select the extracted folder (containing `manifest.json`).',
      ]
    : [
        '## Quick Install (Chrome & Brave)',
        '',
        `1. Download \`${assetName}\` below and extract it.`,
        '2. Open `chrome://extensions` or `brave://extensions`.',
        '3. Enable **Developer mode**, click **Load unpacked**, and select the extracted folder (containing `manifest.json`).',
      ];

  const checksumSection = crxInfo
    ? [
        '## Release Checksums & Verification',
        '',
        '| Asset | Size | SHA-256 |',
        '| :--- | ---: | :--- |',
        `| \`${crxInfo.name}\` | \`${crxInfo.bytes.toLocaleString('en-US')} bytes\` | \`${crxInfo.sha256}\` |`,
        `| \`${assetName}\` | \`${assetBytes.length.toLocaleString('en-US')} bytes\` | \`${zipSha256}\` |`,
        ...(updatesXmlInfo
          ? [`| \`${updatesXmlInfo.name}\` | \`${updatesXmlInfo.bytes.toLocaleString('en-US')} bytes\` | \`${updatesXmlInfo.sha256}\` |`]
          : []),
        '',
        `- **CRX3 Extension ID:** \`${crxInfo.extensionId}\``,
        ...(updatesXmlInfo
          ? ['- **Auto-Update Feed (`updates.xml`):** Enabled for Linux, Enterprise/MDM, and Ungoogled Chromium installs; Windows/macOS Chrome & Brave receive an in-extension update alert when a new GitHub Release is published.']
          : []),
      ]
    : [
        '## Release Checksum',
        '',
        `- **Asset:** \`${assetName}\` (\`${assetBytes.length.toLocaleString('en-US')} bytes\`)`,
        `- **SHA-256:** \`${zipSha256}\``,
      ];

  return [
    'MediaMan — All-in-one Manifest V3 Image Downloader & Studio plus HTML5 `<video>` and `<audio>` speed controller for Google Chrome and Brave Browser.',
    '',
    `## What's New in ${normalizedTag}`,
    '',
    body,
    '',
    ...installSection,
    '',
    ...checksumSection,
    '',
  ].join('\n');
}

function parseCliArgs(argv) {
  const { values, positionals } = parseStrictCliArgs(argv, {
    crx: { type: 'string' },
    'updates-xml': { type: 'string' },
    out: { type: 'string' },
  });
  if (positionals.length > 3) {
    throw new Error(`Unexpected positional argument(s): ${positionals.slice(3).join(' ')}`);
  }
  if (values.out && positionals[2]) {
    throw new Error('Cannot specify both positional outputPath and --out');
  }
  return {
    tag: positionals[0],
    assetPath: positionals[1],
    outPath: values.out || positionals[2] || null,
    crxPath: values.crx || null,
    updatesXmlPath: values['updates-xml'] || null,
  };
}

if (isDirectExecution(import.meta.url)) {
  const { tag, assetPath, outPath, crxPath, updatesXmlPath } = parseCliArgs(process.argv.slice(2));
  if (!tag || !assetPath) {
    console.error(
      'Usage: node scripts/generate-release-notes.mjs <tag> <assetPath> [outputPath] [--crx <crxPath>] [--updates-xml <xmlPath>] [--out <outputPath>]'
    );
    process.exit(1);
  }
  const notes = generateReleaseNotes({ tag, assetPath, crxPath, updatesXmlPath });
  if (outPath) {
    const resolvedOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, notes, 'utf8');
  } else {
    process.stdout.write(notes);
  }
}
