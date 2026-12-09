import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { generateAllIcons } from './generate-icons.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const require = createRequire(import.meta.url);

function loadEsbuild() {
  for (const searchPath of [ROOT, path.resolve(ROOT, '..')]) {
    try {
      return require(require.resolve('esbuild', { paths: [searchPath] }));
    } catch {
      // try next path
    }
  }
  throw new Error('esbuild could not be resolved in local or workspace node_modules');
}

function copyDir(src, dest, excludeRel = new Set(), relPrefix = '') {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (excludeRel.has(rel)) continue;
    // Never bundle dotfiles, symlinks, or signing key artifacts into extension dist/
    if (entry.name.startsWith('.') || /\.(?:pem|key|crx|p12|pfx)$/i.test(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(from, to, excludeRel, rel);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
  }
}

async function writeCssAsset(esbuild, srcPath, destPath, minify) {
  const raw = fs.readFileSync(srcPath, 'utf8');
  if (!minify) {
    fs.writeFileSync(destPath, raw, 'utf8');
    return;
  }
  const transformed = await esbuild.transform(raw, {
    loader: 'css',
    minify: true,
    legalComments: 'none',
  });
  fs.writeFileSync(destPath, transformed.code, 'utf8');
}

function writeHtmlAsset(srcPath, destPath, minify) {
  const raw = fs.readFileSync(srcPath, 'utf8');
  if (!minify) {
    fs.writeFileSync(destPath, raw, 'utf8');
    return;
  }
  // Safe HTML minification: preserve pre/textarea/script/style verbatim, strip HTML comments,
  // collapse newline-separated inter-tag indentation (keeping same-line inline spaces), and
  // fold multiline tag/prose line breaks into a single space so attributes never merge.
  const preserved = [];
  const withPlaceholders = raw.replace(
    /<(pre|textarea|script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,
    (match) => {
      const token = `__HTML_PRESERVE_${preserved.length}__`;
      preserved.push(match);
      return token;
    }
  );
  let compact = withPlaceholders
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/>\s*\r?\n\s*</g, '><')
    .replace(/[ \t]*\r?\n[ \t]*/g, ' ')
    .trim();
  compact = compact.replace(/__HTML_PRESERVE_(\d+)__/g, (_, i) => preserved[Number(i)]);
  fs.writeFileSync(destPath, compact, 'utf8');
}

export async function buildExtension({ minify = false, distDir = DIST } = {}) {
  const start = performance.now();
  const esbuild = loadEsbuild();
  const outDist = path.resolve(distDir);

  // Ensure crisp icons exist
  const iconsDir = path.join(ROOT, 'assets', 'icons');
  if (!fs.existsSync(path.join(iconsDir, 'icon128.png'))) {
    generateAllIcons();
  }

  fs.rmSync(outDist, { recursive: true, force: true });
  fs.mkdirSync(outDist, { recursive: true });

  // Copy manifest (compact JSON under --minify) & static assets (exclude master 512px source logo.png)
  if (minify) {
    const manifestObj = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    fs.writeFileSync(path.join(outDist, 'manifest.json'), JSON.stringify(manifestObj), 'utf8');
  } else {
    fs.copyFileSync(path.join(ROOT, 'manifest.json'), path.join(outDist, 'manifest.json'));
  }
  copyDir(path.join(ROOT, 'assets'), path.join(outDist, 'assets'), new Set(['logo.png']));

  fs.mkdirSync(path.join(outDist, 'styles'), { recursive: true });
  await writeCssAsset(
    esbuild,
    path.join(ROOT, 'src', 'styles', 'inject.css'),
    path.join(outDist, 'styles', 'inject.css'),
    minify
  );

  for (const page of ['popup', 'options', 'images']) {
    const srcPage = path.join(ROOT, 'src', 'ui', page);
    const distPage = path.join(outDist, 'ui', page);
    fs.mkdirSync(distPage, { recursive: true });
    writeHtmlAsset(path.join(srcPage, `${page}.html`), path.join(distPage, `${page}.html`), minify);
    await writeCssAsset(
      esbuild,
      path.join(srcPage, `${page}.css`),
      path.join(distPage, `${page}.css`),
      minify
    );
  }

  // Ephemeral MV3 Offscreen Document (no stylesheet needed)
  const distOffscreen = path.join(outDist, 'ui', 'offscreen');
  fs.mkdirSync(distOffscreen, { recursive: true });
  writeHtmlAsset(
    path.join(ROOT, 'src', 'ui', 'offscreen', 'offscreen.html'),
    path.join(distOffscreen, 'offscreen.html'),
    minify
  );

  const bundles = [
    { entry: 'src/entries/content-bridge.js', out: 'content-bridge.js', format: 'iife' },
    { entry: 'src/entries/inject-entry.js', out: 'inject.js', format: 'iife' },
    { entry: 'src/site-handlers/scripts/netflix.js', out: 'netflix-seek.js', format: 'iife' },
    { entry: 'src/background.js', out: 'background.js', format: 'iife' },
    { entry: 'src/ui/popup/popup.js', out: 'ui/popup/popup.js', format: 'iife' },
    { entry: 'src/ui/options/options.js', out: 'ui/options/options.js', format: 'iife' },
    { entry: 'src/images/image-scraper.js', out: 'image-scraper.js', format: 'iife' },
    { entry: 'src/ui/images/images.js', out: 'ui/images/images.js', format: 'iife' },
    { entry: 'src/ui/offscreen/offscreen.js', out: 'ui/offscreen/offscreen.js', format: 'iife' },
  ];

  const results = await Promise.all(
    bundles.map((b) =>
      esbuild.build({
        entryPoints: [path.join(ROOT, b.entry)],
        bundle: true,
        format: b.format,
        platform: 'browser',
        target: 'chrome116',
        minify,
        pure: ['Object.freeze'],
        drop: ['debugger'],
        legalComments: 'none',
        outfile: path.join(outDist, b.out),
      })
    )
  );

  const summary = bundles.map((b, i) => ({
    file: b.out,
    bytes: fs.statSync(path.join(outDist, b.out)).size,
    warnings: results[i].warnings.length,
  }));

  const elapsedMs = (performance.now() - start).toFixed(1);
  return { summary, elapsedMs, minify, dist: outDist };
}

if (process.argv[1]?.endsWith('build.mjs')) {
  const minify = process.argv.includes('--minify');
  const res = await buildExtension({ minify });
  console.log(`Built extension (${minify ? 'minified' : 'standard'}) in ${res.elapsedMs}ms -> ${res.dist}`);
  for (const row of res.summary) {
    console.log(`  ${row.file.padEnd(24)} ${String(row.bytes).padStart(7)} bytes`);
  }
}

