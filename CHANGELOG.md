# Changelog

All notable changes to **MediaMan** (formerly Video Speed Controller) are documented in this file.

## [2.5.0] - 2026-12-25

### Added
- **Excluded Sites Manager for On-Page Image Quick Download Icon** (`src/images/image-pipeline.js`, `src/images/page-hover-overlay.js`, `src/images/background-images.js`, `src/ui/images/`, `src/ui/options/`):
  - Added a configurable **Excluded Sites** list (`onPageDownloadExcludedSites`, capped at 200 entries) supporting domains/subdomains (`example.com`), host+path prefixes (`mysite.com/app`), pasted URLs (`https://www.example.com/`), wildcard `*.` prefixes, and ReDoS-validated `/regex/` patterns so the floating on-page image quick download button never appears on chosen websites while MediaMan's Side Panel and Popup gallery continue working normally.
  - Shipped sensible, removable out-of-the-box default excluded sites (`gemini.google.com`, `chatgpt.com`, `chat.openai.com`, `canva.com`, `photos.google.com`, `meet.google.com`), respecting explicit empty lists (`[]`) without re-injecting defaults and offering a one-click **Reset defaults** action.
  - Added native Excluded Sites controls inside **Preferences → Images** (`src/ui/images/images.html`, `images.js`, `images.css`) with a live count badge, inline validation, one-click **`+ Exclude current site`** (`+ Exclude <domain>` / `✓ <domain> excluded`) action, and **Reset defaults**, mirrored and live-synced via `chrome.storage.onChanged` in **Extension Options → Settings → Image Quick Download** (`src/ui/options/options.html`, `options.js`, `options.css`) with backward-compatible JSON Export, Import, and Reset support.
  - Added a one-click **`Hide on <domain>`** (`"Hide on this site"`) action at the bottom of the floating quick-download hover dropdown menu (`VSC_IMAGE_QUICK_EXCLUDE_SITE`) to immediately exclude and hide the icon on the active site without opening Preferences (automatically hidden in Incognito windows).
  - Preserved zero-idle-overhead lazy hydration in `src/images/page-hover-overlay.js`, adding instant reload-free hide/restore on `chrome.storage.onChanged` and lightweight SPA route re-evaluation when path-scoped or regex exclusion patterns are configured.

### Security
- **Authoritative Service Worker Gates & Incognito Isolation**:
  - Enforced `isUrlExcludedForOnPageDownload()` authoritatively inside the Service Worker for both `VSC_IMAGE_QUICK_DOWNLOAD` and `VSC_IMAGE_QUICK_OPEN_TAB` (returning `{ ok: false, code: 'disabled' }` on excluded sites).
  - Hardened `VSC_IMAGE_QUICK_EXCLUDE_SITE` to derive domains strictly from trusted `liveTab.url` (ignoring message payloads), reject Incognito persistence (`incognito_blocked`), enforce `MAX_EXCLUDED_SITES` (`200`), and preserve anti-clickjacking dwell/occlusion checks.
  - Reused ReDoS-hardened hostname/path matching from `src/utils/site-pattern.js` (preventing lookalike domain false positives and query-string spoofing) and preserved closed Shadow DOM (`mode: 'closed'`) with strictly zero-`.innerHTML` DOM construction across the hover overlay, Side Panel Preferences, and Extension Options UIs.

### Testing
- Expanded `tests/unit-and-integration.test.mjs` and `tests/e2e-browser.mjs` across **Google Chrome** and **Brave Browser** covering default excluded sites, pattern normalization and ReDoS/scheme rejection, subdomain/lookalike/path/regex matching, removable defaults (`[]`), authoritative SW exclusion and `VSC_IMAGE_QUICK_EXCLUDE_SITE` gates, and live reload-free hide/restore sync across Side Panel Preferences, the on-page **`Hide on <domain>`** menu action, and Extension Options.

## [2.4.0] - 2026-12-09

### Added
- **Zero-Dependency CRX3 Packaging, Signing & Verification** (`scripts/crx3.mjs`, `scripts/package.mjs`, `scripts/generate-release-notes.mjs`):
  - Added a pure-Node (`node:crypto`) CRX3 packer, parser, verifier, and RSA-4096 key generator matching Chromium's `components/crx_file/{crx3.proto,crx_creator.cc,crx_verifier.cc}` wire layout byte-for-byte (`Cr24`, v3, `RSA_PKCS1_SHA256`, `"CRX3 SignedData\0"` preimage, deterministic 32-char Extension ID, ECDSA P-256 verification, and Chromium's EOCD/EOCD64/EOCD64Record header-injection guard).
  - Added `npm run crx:keygen`, `npm run crx:sign`, `npm run crx:verify`, and `npm run crx:updates-xml`, plus atomic `0600` key writing (with symlink/directory/overwrite protection), strict CLI flag parsing, ZIP↔CRX payload parity checks, and deterministic `SOURCE_DATE_EPOCH` packaging.
- **GitHub Releases Auto-Update Support (`updates.xml` + In-Extension Update Notifier)** (`manifest.json`, `src/utils/update-checker.js`, `src/background.js`, `src/ui/images/`):
  - Configured `manifest.json` `update_url` pointing to `https://github.com/sshihabb007/MediaMan/releases/latest/download/updates.xml` and automated Chromium Omaha `protocol="2.0"` `updates.xml` generation & publication alongside signed `.crx` releases for Linux, Enterprise/MDM, and Ungoogled Chromium auto-updates.
  - Added a lightweight, zero-idle in-extension GitHub Releases update notifier for all Chrome & Brave users (including Windows & macOS): runs strictly on-demand inside the Service Worker via zero-body `HEAD` redirect (`https://github.com/sshihabb007/MediaMan/releases/latest`, zero GitHub API rate limits), cached 24 hours in `chrome.storage.local`, with a dismissible zero-`innerHTML` update banner and a **Preferences → Images** toggle + **Check now** button.

### Security
- **Zero-Trust 3-Stage Release Pipeline** (`.github/workflows/release.yml`, `.github/workflows/ci.yml`, `.gitignore`):
  - Isolated `CRX_PRIVATE_KEY` into a dedicated zero-`node_modules` `sign` runner job separate from `build` (`npm ci` / `esbuild` / unit tests) and `publish` (`contents: write`), with optional `vars.CRX_EXTENSION_ID` key-pinning, strict single-line `TAG === v<manifest.version>` validation, `refs/heads/main` dispatch gating, and graceful `.zip`-only fallback when `CRX_PRIVATE_KEY` is not yet configured.
  - Blocked `*.crx`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `.env`, and `.env.*` in `.gitignore`, skipped symlinks/dotfiles/key files in `scripts/build.mjs`, and enforced fail-closed Incognito zero-network isolation, strict sender-URL authorization, and `github.com` host/path pinning in `src/utils/update-checker.js`.

### Testing
- Added `tests/crx3.test.mjs` covering independent raw-crypto CRX3 verification, tamper/protobuf/EOCD/key-strength/curve/multi-proof checks, `updates.xml` XML-safety & parity checks, `update-checker.js` security/caching/Incognito isolation, workflow secret-isolation contracts, strict CLI flows, and byte-for-byte interoperability against live Google Chrome and Brave Browser.

## [2.3.0] - 2026-12-08

### Added
- **On-Page Quick Download Hover Button & Format Dropdown** (`src/images/page-hover-overlay.js`, `src/ui/offscreen/`):
  - Displays a compact circular top-right download button on any hovered webpage image (`<img>`, `<picture>`, or large CSS `background-image`), letting you save images in your exact configured Preferences quality, format, custom filename, and subfolder without opening the Side Panel.
  - Hovering or keyboard-activating the button opens a dark floating **`DOWNLOAD AS:`** dropdown with **`Original (<FMT>)`**, **`PNG`**, **`JPEG`**, **`WEBP`**, and a **`New Tab`** action (keyboard-accessible with `ArrowDown`/`ArrowUp`/`Home`/`End`/`Escape`, full ARIA `role="menu"`/`menuitem`, and smart viewport clamping).
  - Toggleable via **Show quick download button on webpage images** (`showOnPageDownloadButton`, enabled by default) in **Preferences → Images** (`src/ui/images/images.html`, `src/ui/images/images.js`).
  - Added an on-demand MV3 Offscreen Document (`src/ui/offscreen/offscreen.html`, `src/ui/offscreen/offscreen.js`) sharing unified image conversion logic (`src/images/image-converter.js`) with auto-close idle teardown, Cache API binary transfer (`https://mediaman.invalid/__mm_xfer/<uuid>`), and `chrome.downloads.search` verification to prevent duplicate fallback downloads if dynamic `downloads.onCreated` IPC races instant blob downloads.
- **Automatic Max-Resolution Discovery & Verification (4096px+ Originals)** (`src/images/page-hover-overlay.js`, `src/images/image-filters.js`, `src/images/background-images.js`, `src/images/url-safety.js`):
  - **Click-Time-Only Page Discovery**: Runs strictly on click after integrity checks pass (zero idle or hover cost) to locate the highest-resolution version of the hovered image across high-res lazy attributes (`data-orig-file`, `data-original`, `data-old-hires`, `data-a-dynamic-image`), all matching `<picture><source>` / `srcset` entries (sorted highest-res first before length capping), CSS `image-set()`, single-image lightbox/`<a href>` wrappers, `PerformanceResourceTiming`, `<link rel="preload">` / OpenGraph tags, larger sibling `<img>` elements, and a bounded two-pass linear scan prioritizing `<script type="application/json">` Relay / `__NEXT_DATA__` payloads (supporting Instagram/Facebook `"url"`-first objects, nested `estimated_scans_sizes` arrays, `"url": null`, percent-encoded `%3D%3D` `ig_cache_key`, `.heic` iPhone leaf names, and Next.js escaped JSON).
  - **Cross-Shard Meta CDN Identity & Parallel Winner Selection**: Normalizes multi-label Meta CDN edge shards (`instagram.*.fna.fbcdn.net` ↔ `scontent-*.cdninstagram.com`), pairs deterministic SW CDN upgrades with page hints, probes multiple candidates in parallel (`Range: bytes=0-65535`, HTTP `416` Range-less fallback, `256 KB` DSLR/EXIF JPEG fallback) to rank the strictly largest pixel-area winner, skips full-body GETs for definitively smaller/rejected candidates, and upgrades **both Quick Download and New Tab** (e.g., recovering `3072×4096` originals instead of `1080×1440` thumbnails).
  - **AVIF Container Dimensions & Strict BMP Validation**: Added bounded ISOBMFF `ispe` + `irot` dimension parsing (including `>64 KB` truncated `meta` Range slices and `mdat`-before-`meta` files) and 26-byte BMP DIB header validation in `src/images/url-safety.js`.

### Security
- **Zero-`innerHTML` Closed ShadowDOM & Anti-Clickjacking / TOCTOU Gates**:
  - Mounted the overlay inside a single reused `mode: 'closed'` ShadowRoot on `document.documentElement` using Top-Layer `popover="manual"` and constructable `CSSStyleSheet` (`adoptedStyleSheets`) with zero `.innerHTML`.
  - Enforced `ev.isTrusted`, `document.hasFocus()`, `≥ 250 ms` dwell/stability, computed-style/opacity/geometry/`elementFromPoint` occlusion checks, and live URL/`srcset`/dimension TOCTOU re-verification at click time.
- **Service Worker 6-Gate Max-Resolution Hardening**:
  - Enforced strict sender/tab/window/pref/rate-limit checks, split-Incognito zero-leak isolation, exact same-origin-only non-Incognito cookies (`allowAuthRetry = false`), per-hop SSRF + HTTPS-no-downgrade + host-locked redirect validation, and zero-oracle responses (`{ ok: true }` / `{ ok: false, code }`).
  - Closed multi-tenant isolation edge cases with port parity, expanded `MULTI_TENANT_PUBLIC_SUFFIXES` (Cloudinary, Contentful, Sanity, Shopify, Wix, Squarespace, Vercel Storage, Imgix, Fastly, Akamai, ngrok, etc.), trailing-dot FQDN rejection, authoritative shared-host tenant path-prefix locking (including `res-*.cloudinary.com`, regional `s3.*.amazonaws.com`, `raw.githubusercontent.com`, and encoded path-traversal blocking), and authoritative Meta CDN isolation (`static.*`, `safe_image.php`/`rsrc.php`, percent-encoding, and unsigned cross-Facebook `ig_cache_key` spoofing).
  - Prevented untrusted page-hint laundering into SW Tier 1 privileges, enforced full-GET re-verification to block Range-vs-Full cloaking and SVG upgrades, blocked duplicate `Content-Type` header smuggling, enforced RFC 6266 `inline`-only `Content-Disposition` for **New Tab**, and preserved baseline-known monotonic pixel-area checks so `application/octet-stream` or unmeasurable baselines never silently downgrade.

### Performance
- **Zero Idle Footprint Verified via Live Chrome CDP (6-Frame Benchmark)**:
  - **0 extra idle DOM nodes** (`101` vs `101` baseline), **1 passive top-frame `pointermove` listener** (zero storage reads until first trusted hover), `4.46 ms` cold idle script time across 6 frames, `72.2 ms` cold 240-image gallery scan, and `0.11 ms` scroll script delta.
  - Bounded `<script>` JSON scanning with global hit and element caps to prevent main-thread click stalls.

### Testing
- Expanded `tests/unit-and-integration.test.mjs` to **39 passing tests** covering on-page hover geometry/prefs/format labels, `VSC_IMAGE_QUICK_DOWNLOAD` & `VSC_IMAGE_QUICK_OPEN_TAB` security gates, Meta `3072×4096` Relay JSON discovery, AVIF `ispe`/`irot`, BMP polyglots, multi-tenant/FQDN/traversal isolation, duplicate `Content-Type` smuggling, RFC 6266 `Content-Disposition`, `_next/image` laundering, HTTP `416` recovery, `application/octet-stream` no-downgrade, and zero wasted full-GETs.
- Expanded `tests/e2e-browser.mjs` across **Google Chrome** and **Brave Browser** with live `/gallery-hover` E2E verification of 1-click download (`1200×1600` Relay JSON upgrade verified on disk), format dropdown conversion (`PNG`/`JPEG`/`WEBP`), **`New Tab`** opening the upgraded max-res URL, keyboard navigation, and Preference toggle persistence.

## [2.2.3] - 2026-12-08

### Changed
- **Header-Right Video Speed Controller Placement**:
  - Moved the Video Speed Controller trigger button (`#open-vsc-btn`, speedometer icon + live speed pill) in `src/ui/images/images.html` from the left header group into `.header-right`, immediately to the left of the Capture Area and Preferences icons (`[Video Speed] [Capture Area] [Grid Density] [Preferences]`), keeping left-side status and download controls anchored cleanly at narrow and expanded widths.
- **Cleaner Link-Free Image Cards & Tighter Vertical Spacing**:
  - Removed the per-card URL link bar (`.card-url-input`), its unused display helper (`formatCardUrlDisplay`), and its delegated click/`focusin` handlers from `src/ui/images/images.js` and `src/ui/images/images.css` (full image URLs remain accessible via Image Studio and Open in New Tab).
  - Balanced thumbnail bottom framing (`margin: 0 3px 3px`) and updated `.img-card` `contain-intrinsic-size` (`auto 180px`) to reduce vertical gaps between image rows while keeping selected card borders crisp.

### Testing
- Added static HTML/JS/CSS contract assertions in `tests/unit-and-integration.test.mjs` verifying `.header-right` ordering (`#open-vsc-btn` before `#capture-area-btn`) and complete removal of `.card-url-input` / `formatCardUrlDisplay`.
- Expanded `tests/e2e-browser.mjs` across Google Chrome and Brave Browser to verify `#open-vsc-btn` right-side geometry and zero header overlap at `320 / 340 / 380 / 500 px` with active `2×` badge + `Download .ZIP` + `Deselect all`, `Escape` focus restoration, zero per-card URL inputs, tight bottom spacing (`≤ 8 px`), and thumbnail click selection.

## [2.2.2] - 2026-12-07

### Security
- **Hostname-Only & `host/path` Rule Matching**:
  - Updated `src/utils/site-pattern.js` and `src/utils/blacklist.js` so plain domain patterns match strictly against `URL.hostname` (with trailing-dot normalization) and non-regex `host/path` rules anchor against `URL.hostname` + `URL.pathname`—closing attacker path/hash/query rule-enumeration oracles (e.g., `https://attacker.example/.secret-bank.com/` and `https://evil.com/example.com/shorts`).
- **Linear Escape- & Group-Aware ReDoS Validator**:
  - Hardened `isSafeRegexBody()` in `src/utils/site-pattern.js` to block nested quantifiers, quantified alternations, non-quantifier `{...}` loop skips, adjacent unbounded quantifiers (`\w+\w+`, `[a-z]+[a-z]+`, `(a)+(b)+`), exponential bounded-quantifier chains, backreferences (`\1..\9`), and lookarounds while keeping valid non-capturing groups (`/(?:www\.)?youtube\.com/i`) working, and bounded regex matching inputs to 2,048 chars in `site-pattern.js` and `image-filters.js`.
- **Fail-Closed SSRF `blocked: true` Propagation & Unconditional Pruning**:
  - Updated `VSC_IMAGE_PROBE_HEAD` and `VSC_IMAGE_FETCH_BYTES` in `src/images/background-images.js` to tag direct private/local URL blocks, private/local redirect hops, and malformed `Location` headers with `blocked: true`; updated `src/ui/images/images.js` to mark `ssrfBlocked = true`, skip browser `<img>` fallback, detach `src`, and prune blocked items unconditionally.
- **End-to-End SVG Sanitization**:
  - Exported a shared bounded `sanitizeSvgDataUrl()` helper in `src/images/svg-sanitizer.js` and enforced sanitization across initial frame scraping, Deep Scan (`extractFromParsedDoc`), Region Capture, rescued blobs, `images.js` ingestion (`mergeIncomingImages`), and `blob:chrome-extension://` preview blobs.
- **HTTPS-Only DNR Referer, Expanded Multi-Tenant PSL & Document-Bound Injection**:
  - Restricted HTTPS `setRefererSessionRule()` to `urlFilter: '|https://*'` and skipped `withSwRefererRule()` on `https://` → `http://` downgrades; removed passive `allowAuthRetry: true` from Studio palette extraction; expanded `MULTI_TENANT_PUBLIC_SUFFIXES` and `MULTI_PART_CCTLD_SLDS` in `src/images/url-safety.js` (`core.windows.net`, `azurestaticapps.net`, `googleapis.com`, `run.app`, `cloudfunctions.net`, `amplifyapp.com`, `deno.dev`, `hf.space`, `blogspot.*`, `govt.*`, `or.jp`, `ne.jp`, `gouv.fr`, `me.uk`, etc.).
  - Tightened `manifest.json` `extension_pages` CSP (`frame-src 'none'; form-action 'none'`), removed `match_about_blank`, validated `sender.url` / `exclude_matches`, and bound `VSC_INJECT_RUNTIME` in `src/background.js` to `{ tabId, documentIds: [sender.documentId] }` to prevent prerender or fast-navigation cross-document injection.
- **Storage Quota & Atomic Save/Import Protection**:
  - Enforced `chrome.storage.sync` per-item (`8,192 B`) and total (`102,400 B`) quotas in `src/ui/options/options.js` (`sanitizeImportedSettings`), replaced `clear()`-before-`save()` in `restore_defaults()` / `handleImportFile()` with write-first + stale-key removal, capped `sitePosition.id` (`≤ 64`) and `label` (`≤ 80`) in `src/core/position.js`, and disabled saving when storage fails to load in both `options.js` and `vsc-controls.js`.

### Performance & Resource Efficiency
- **Two-Stage Zero-Overhead Content Sentinel** *(Idle non-video 6-iframe page: JS Event Listeners `77 → 0` (-100%), Initial Script Time `11.08 ms → 4.50 ms` (-59.4%), Extension JS Heap Overhead `-24.5%`, DOM Churn Script Delta `-41.7%`)*:
  - Removed static `inject.js` + `styles/inject.css` from `manifest.json` `content_scripts` and moved `content-bridge.js` to `document_idle`. Video-less frames perform zero `chrome.storage.sync.get` IPC, register zero `storage.onChanged` listeners, and never parse the ~95 KB `inject.js` runtime; a single-pass light + Shadow DOM sentinel injects on demand if a `<video>` or `<audio>` appears later.
  - Skipped cross-tab `lastSpeed`-only `storage.onChanged` wakeups, skipped `VSC_RE_EVALUATE_URL` when `hasPathScopedRules === false` (with live `hasPathScopedRules` sync enabled in `ALLOWED_LIVE_SYNC_KEYS` and trailing coalescing for rapid SPA transitions), and skipped `siteHandlerManager.refresh()` when the hostname is unchanged.
- **O(K + S) DOM Observer & Batched Layout Scheduler**:
  - Filtered leaf non-media mutations before `pendingNodes` queueing in `src/observers/mutation-observer.js`, replaced synchronous removed-subtree DFS and fixed the `nodeType === 11` ShadowRoot observer leak with deferred `pruneDisconnected()`, pruned detached `deferredMediaListeners` in `src/content/inject.js`, fixed shadow-piercing `aria-hidden` reveals, and deduplicated `pendingNodes` ancestors.
  - Consolidated per-controller `ResizeObserver` instances in `src/core/video-controller.js` into a single shared `PositionScheduler` (1 `ResizeObserver` + 1 rAF read → write pass + passive viewport resize listener only while `<body>`-hosted controllers exist).
- **Delegated Gallery UI, Lazy Card Menus & Bounded Memory** *(240-image gallery: CDP `JSEventListeners` `5,552 → 292` (-94.7%), CDP `Nodes` `17,034 → 9,844` (-42.2%), 8-step resize `RecalcStyle` `976 → 224` (-77.0%), resize wall time `591.9 ms → 389.3 ms` (-34.2%))*:
  - Replaced 21 per-card listeners with delegated listeners on `#gallery-grid`, created `.card-dl-menu` lazily on demand (with re-entrancy-safe close and hover-sweep cleanup), added `content-visibility: auto` on `.img-card`, added `sameOrder` minimal DOM reconciliation in `renderGallery()`, bounded preview fetches (max 4 concurrent, 32 MB LRU byte budget, cancellable queue on rescan), debounced Studio palette extraction and cleared Studio buffers on close, added `zip.clear()` on cancel/error, and hardened `cleanupPort` reconnect backoff + `visibilitychange` recovery.
- **Leaner Service Worker & Build Output** *(Packaged ZIP `216,928 B → 207,686 B`, `icon128.png` `31,244 B → 22,040 B` lossless, `images.html` `46,394 B → 34,173 B`)*:
  - Added a `while`-guarded SW fetch semaphore (max 6 concurrent) and `chrome.runtime.getContexts()` + failure-safe `tabs.query` DNR sweep in `src/images/background-images.js`, deduplicated `sanitizeFileName` out of `zip-builder.js` (removing `CRC32_TABLE` from `background.js` and `image-scraper.js`), added lossless adaptive per-scanline PNG filtering in `scripts/generate-icons.mjs`, and added safe HTML & compact `manifest.json` minification in `scripts/build.mjs`.

### Testing
- Expanded `tests/unit-and-integration.test.mjs` to **34 passing tests** covering hostname-only & `host/path` matching, ReDoS bypasses & valid `(?:...)` groups, expanded multi-tenant PSL, sync quota enforcement, SSRF `blocked: true`, HTTPS-only DNR Referer, `hasPathScopedRules` live sync, `zip.clear()`, and `VideoMutationObserver` ShadowRoot pruning & leaf-node filtering.
- Expanded `tests/e2e-browser.mjs` with a live `/no-video` two-stage sentinel E2E test (verifying zero `inject.js` execution on video-less pages and automatic activation when a `<video>` is dynamically inserted inside a `ShadowRoot`) and Windows NTFS `DELETE_PENDING` download-dir hygiene; verified **100% pass across Google Chrome and Brave Browser**.

## [2.2.1] - 2026-12-07

### Fixed
- **Custom Download Filenames Replaced by Blob UUIDs (`505e2ba6-...`)**:
  - Unified single-image, batch, `.ZIP` archive, and Offline HTML Visual Board downloads in `src/ui/images/images.js` (`triggerBlobObjectDownload`) to trigger native `<a download="leafName" href="blob:...">` downloads so Chromium/Brave records the intended filename (e.g., `MHS_001.png`, `VSC E2E Fixture.zip`) before `chrome.downloads.onDeterminingFilename` arbitration runs—preventing competing extensions installed before or after MediaMan from dropping `chrome.downloads.download({ filename })` and saving raw blob UUIDs.
  - Added scoped dynamic `chrome.downloads.onDeterminingFilename` registration (`VSC_IMAGE_REGISTER_DOWNLOAD_FILENAME` / `VSC_IMAGE_UNREGISTER_DOWNLOAD_FILENAME`) in `src/images/background-images.js` exclusively for subfolder downloads (strictly validated against `blob:chrome-extension://<id>/<uuid>`, bounded to 256 entries with 30s TTL and 1.5s idle detach so MediaMan never interferes with other extensions while idle), with `VSC_IMAGE_DOWNLOAD` fallback on registration failure and `chrome.downloads.onCreated` / `onChanged` blob lifecycle cleanup.
  - Added `parseRelativeDownloadPath()` with custom fallback preservation (`images.zip`, `image_board.html`) and trailing-slash handling in `src/images/url-safety.js`, and prevented synthetic download clicks from bubbling to document menu-dismissal handlers.
- **Pass-Through `application/octet-stream` MIME Normalization**:
  - Expanded `formatToMime()` in `src/images/image-filters.js` to cover all supported image formats (`PNG`, `JPG`/`JPEG`/`JFIF`, `WEBP`, `AVIF`, `SVG`, `GIF`, `BMP`, `ICO`, `TIFF`/`TIF`, `APNG`) and normalized magic-byte-verified MIME types in `VSC_IMAGE_FETCH_BYTES` and `finalizePassThroughBytes()` so CDN images served as `application/octet-stream` retain their true image extension rather than saving as extensionless UUIDs or `.txt`.
- **Narrow Side Panel Preferences & Download Options Popover Dropdown Clipping**:
  - Updated `src/ui/images/images.css` (`@media (max-width: 420px)`, `.pref-field-row:has(.convert-pair)`, `.dlpop-row .convert-pair { flex: 1 }`, and a `6px` `.prefs-body` scrollbar) so the `Convert` dropdowns (`All images` → `PNG`) render cleanly without clipping across `320px–420px` Side Panels and popovers.

### Testing
- Added unit tests in `tests/unit-and-integration.test.mjs` covering `parseRelativeDownloadPath`, full `formatToMime` coverage, `application/octet-stream` & mismatched-header MIME normalization, and deterministic mock-timer tests of the dynamic `onDeterminingFilename` attach/consume/idle-detach/TTL/error/capacity lifecycle.
- Added real-disk Chrome & Brave E2E download verification in `tests/e2e-browser.mjs` covering single downloads (`MHS_001.png` + `MHS_001 (1).png` uniquification), `application/octet-stream` lossless pass-through, subfolders (`Gallery/MHS_001.png`), concurrent subfolder batch downloads, `.ZIP` EOCD/Central Directory + PNG magic-byte verification, and competing `onDeterminingFilename` rival extensions installed both **before** and **after** MediaMan.

## [2.2.0] - 2026-12-06

### Added
- **Responsive Minimum-2-to-N Multi-Column Gallery**:
  - Enforces a **minimum 2-column grid** across all viewports and modes—including narrow Chrome/Brave Side Panels (`320px–420px`)—and scales column counts monotonically upward (**2 → 3 → 4 → 5 → 6+**) via CSS `@container gallery` rules whenever the Side Panel, Bigger Popup (`800×600`), detached Window, or Full Tab expands.
  - Added a **Standard (2×2) ↔ Compact/Dense (3×3)** grid density toggle (`#cols-toggle-btn` at `≥ 500px`) to pack additional columns without ever collapsing to a single column, plus automatic migration of legacy `twoCols: false` storage values.
  - Added pure unit-testable layout and menu-placement helpers in `src/ui/images/grid-layout.js`, and updated exported Offline HTML Visual Boards to enforce a 2-column responsive floor.

### Changed
- **Refined Out-of-the-Box Size Filter & Download Preferences Defaults**:
  - Default **Size** filter opens on **`Large (800+)`** with **`Save size selection`** and **`Include unknown (?×?)`** enabled (`At least 0 × 0`, `At most ∞ × ∞`); clicking **Clear** temporarily shows all images on the active page without overwriting saved size preferences.
  - Default **Preferences → Images** download options enable **Display in Side Panel**, **Specify Download Options**, **File name: `Custom Name` (`MHS`)**, and **Convert: `All images` → `PNG`** (with empty Subfolder Name and unchecked many-files / all-frames checkboxes).

### Fixed & Improved
- **Narrow & Expanded Card Ergonomics + Performance**:
  - Moved `HI-RES` / `AREA` badges to thumbnail stage corners (`.card-stage-tags`) and ordered base `.meta-pill` rules before `@container card` compact overrides (`9.5px` pills at `≤ 215px` with `.meta-pill-size` ellipsis) so `Format | WxH | Size` badges never overflow even in 320px 2-column Side Panels.
  - Replaced the narrow Side Panel `248px` thumbnail specificity bug with `aspect-ratio` stages (`100/78` standard, `100/72` compact), eliminating continuous `cqi` style-recalculation overhead during resize on 380+ image galleries.
  - Added `computeFloatingMenuPlacement()` edge clamping (`.align-right`, `.open-up`, GPU `translateX`), `z-index: 20` on `.has-open-menu`, and a hover bridge on `.card-dl-menu` so rightmost-column and bottom-row format menus never clip or render beneath sibling cards.
- **WCAG 2.2 AA Accessibility**:
  - Added full WAI-ARIA `role="menu"` / `menuitem` keyboard navigation (`ArrowDown`/`ArrowUp`/`Home`/`End`/`Escape`/`Shift+Tab`) with focus restoration on `.card-dl-menu`, `<h1 class="sr-only">`, polite `role="status"` live announcements (including scan start/completion), `≥ 24×24px` target sizes (`.card-check-wrap`, `.split-dl-caret`, `.filter-tab`, `.card-url-input`), AA-compliant contrast/focus tokens (`--accent-solid`, `--success-badge`, `--filter-active`, `--text-muted`, `--focus-ring`, inset `.split-dl` focus outlines), scoped `prefers-reduced-motion: reduce`, and `forced-colors: active` High Contrast support.

## [2.1.0] - 2026-12-04

### Added
- **Exact Binary Header Resolution & File-Size Probing**:
  - Parses exact intrinsic dimensions directly from binary image headers in a single 64 KB `Range` probe (**PNG** IHDR, **GIF**, **WebP** `VP8`/`VP8L`/`VP8X`, **BMP**, **ICO** largest entry up to 256×256, **JPEG** `SOF0–SOF15` + EXIF orientation 5–8 rotation swap with automatic 256 KB fallback for DSLR ICC/EXIF profiles, and **SVG** physical units/`viewBox`).
  - Computes exact decoded byte sizes for `data:`, inline SVG (`Vector · N B`), and canvas images, backfills `PerformanceResourceTiming` sizes/MIME hints, fixes `206 Partial Content` `Content-Range` sizing, compressed `Content-Encoding` lengths, presigned S3/R2/GCS `400`/`403` `HEAD` rejections, and soft-404 HTML `200 OK` responses.
- **21 CDN High-Res Original Upgraders & Unlimited Probing**:
  - Expands max-resolution original discovery across **21 platforms/CDNs** (Next.js `/_next/image`, Cloudflare `/cdn-cgi/image`, Substack, Twitter/X, YouTube `maxresdefault`/`sddefault`, Pinterest, Wikimedia, Google `=s0`, Amazon, WordPress/Jetpack Photon, Shopify, Imgur, Reddit `preview → i.redd.it`, Unsplash, Pexels, unsigned Cloudinary, unsigned Imgix/Contentful/Sanity, Wix, Medium, Fandom/Wikia, Squarespace, and Discord) without mutating signed FB/IG/S3 URLs.
  - Replaces the 140-item probe cap with a continuous prioritized probe queue + viewport `IntersectionObserver`, descriptor-aware `srcset` (`w`/`x`) sorting, Amazon `data-a-dynamic-image` & lightbox attribute extraction, and guaranteed lossless **Original** downloads (`maxEdge: 0` override, up to **50 MB** verified, exact metadata backfilled before `RES_NAME` naming).

### Security
- **MV3 Split-Mode Incognito & Strict CSP**: Enabled `"incognito": "split"`, explicit MV3 `content_security_policy`, fail-closed Incognito resolution, `cache: 'no-store'`, zero Incognito URLs in query strings or offline HTML boards, and blocked Incognito hostname persistence to `chrome.storage.sync`.
- **Cross-World Privacy Isolation**: Projected strictly per-page resolved `siteDefaultSpeed` and `resolvedPosition` into `MAIN` world (zero `siteRules`, `sitePositions`, `blacklist`, or `Symbol.for` handle exposure), allowlisted only the 5 playback control messages into `VSC_MESSAGE` (preventing `VSC_SCRAPER_*` leakage), rate-limited `VSC_WRITE_STORAGE`, and guarded `VideoSpeedConfig` live sync against prototype pollution.
- **Verified Blob-Only Downloads & Schemeful Same-Site Credentials**: Removed unverified `http(s)`/`data:` fallbacks from `VSC_IMAGE_DOWNLOAD` (strictly `blob:chrome-extension://<id>/` only), enforced schemeful same-site + multi-tenant public suffix isolation (`github.io`, `vercel.app`, `amazonaws.com`, etc.) for ambient cookies, and restricted SW DNR Referer rules strictly to exact URLs with awaited teardown.
- **Hardened SVG, SSRF, ReDoS & Import Validation**: Enforced SVG namespace boundaries, banned `<template>`/`<feImage>`/`<base>`, fixed Unicode `U+0130` index-desync & `@import` token splicing in `sanitizeSvgStyleText`, rejected mid-document `<parsererror>` XML, sanitized SVGs on every download/ZIP path, blocked embedded-credential/single-label intranet/private TLD URLs and NTFS superscript device names, replaced quadratic regexes with linear O(N) scanners + paren-stack ReDoS guards, validated Options JSON imports (≤100 KB, strict allowlist) before clearing storage, eliminated the last `innerHTML`, and split `.github/workflows/release.yml` into read-only `build` and write-scoped `publish` jobs.

### Performance
- **61% Smaller Extension Package (`541 KB → 211 KB`)**: Minified all CSS assets in production builds and switched the Options About hero to `icon128.png` (excluding the 350 KB master `assets/logo.png` from `dist/`).
- **Zero-Copy Transfers & Smooth Large Galleries**: Added Cache API binary transfer (`preferCache: true`), LRU-bounded preview blob cache (max 60), card DOM reuse, lazy `smartSet`, single-pass lazy faceted counts, debounced page highlights, single-decode cached Studio color palette, bounded parallel batch downloads (concurrency 3), blob-backed streaming `.ZIP` assembly (250 MB cap), and explicit `<canvas>` GPU release.
- **Lightweight VSC Runtime**: Fixed detached `<video>` observer/listener leaks in `VSCStateManager`, lazy-attached `EventManager` and controller CSS only on pages containing media, added O(1) fast-exits in `EventManager` and `VideoMutationObserver`, unified rAF positioning, and moved `backdrop-filter`/`will-change` to `:hover`/`.dragging` only.

## [2.0.0] - 2026-12-03

### Added
- **Rebranded to MediaMan**: Unified extension branding across Manifest V3 (`name`/`short_name: MediaMan`), Side Panel header, Preferences, Options, packaging (`MediaMan-v2.0.0.zip`), and GitHub release automation.
- **First-Click Dual-Mode Image Downloader & Studio**:
  - Toolbar click opens the Image Downloader immediately in Chrome's **Side Panel** (with live auto-sync across tabs) or in **Compact (`500×600`) / Bigger (`800×600`) Popup** mode, plus `Ctrl+Shift+Y` hotkey and right-click context menus.
  - Multi-source discovery (`<img>`, `<picture>`/`srcset`, CSS backgrounds, sanitized inline `<svg>`, `<canvas>`, Shadow DOM, optional all-frames scanning, Hi-Res CDN URL upgrades, Deep Scan, and Area Capture).
  - Compact popover filters with live faceted counts for **Size** presets & custom min/max resolution bounds, **Type**, **Layout** + **Smart Filter**, **URL / `/regex/`**, and **8 sort orders**.
  - Lossless **Original** downloads, verified **PNG / JPG / WebP** conversion, custom subfolder/filename templates, zero-dependency **`.ZIP` archive** downloads, **Image Studio** lightbox with dominant **Color Palette** extraction, and **Offline HTML Board** export.
- **Embedded Video Speed Controller & Unified Preferences Tabs**:
  - Top-left speedometer button with live speed indicator opens an in-place **Video Speed** quick panel (step controls, presets, 8-edge + zero-offset positioning, overlay toggle, and power switch) without losing scanned images.
  - Consolidated **`Preferences`** modal with ARIA-accessible **`Images` | `Video Speed`** tabs housing all Video Speed settings (shortcuts with WCAG Tab-safe recorder, appearance, site rules, per-site positioning, dirty tracking, and staged Restore Defaults).
- **Compact Gallery Polish & Security Hardening**:
  - Tight 4px gallery spacing, transparent-only image checkerboard, enlarged card action buttons (`28×28px` / `18px` SVGs), container-query hover badge fading, and narrow-viewport Image Studio grid containment.
  - Zero-`innerHTML` UI, per-hop SSRF validation, magic-byte verification, SVG XSS sanitization, image-only scoped DNR referer rules with port ref-counting, and fail-closed Incognito isolation.

## [1.0.2] - 2026-11-14

### Changed
- **Refined Out-of-the-Box Default Appearance & Positioning**:
  - Updated default **Controller button size** from `14px` to compact **`8px`** (`controllerOpacity: 0.3`, `Console Log Level: Warning`, and disabled default site rules for `imgur.com`, `teams.microsoft.com`, and `meet.google.com`).
  - Updated **Global Default** controller position to **`Top-Left` (`Offset X: 0px`, `Offset Y: +50px`)** so the speed badge clears top player bars and titles cleanly.
  - Updated built-in platform positioning presets: **YouTube**, **Instagram**, and **X (Twitter)** default to **`Top-Left` (`X: 0px`, `Y: +50px`)**, and **Facebook** defaults to **`Top-Left` (`X: 0px`, `Y: +60px`)**.
- **Platform-Aware Position Reset & Customization State**: Updated `PositionStudio` (**Reset Current Site** and pill customization dots) and Popup quick position reset (`getDefaultPositionForSite`) to restore each platform's own built-in preset rather than zeroing offsets.

## [1.0.1] - 2026-11-14

### Fixed
- **Chrome Extensions Manager Warning on Facebook (`[VSC] Facebook DOM structure changed, using fallback positioning`)**: Replaced the brittle unconditional 7-level `parentElement` climb in `FacebookHandler.getControllerPosition()` with bounded player-container resolution that prefers explicit Facebook player roots (`[data-video-id]`, `.video-container`, `.fbStoryVideoContainer`), stops before `<body>`/`<html>`, semantic feed/article/dialog boundaries (`role="feed"`, `role="article"`, `role="main"`, `role="dialog"`), and oversized feed columns (`getBoundingClientRect()`), and logs shallow/detached fallbacks at `debug` level instead of `console.warn`.
- **Expanded Facebook Domain Coverage**: Updated `FacebookHandler.matches()` to match `facebook.com`, `*.facebook.com` (`www`, `m`, `web`), and `fb.watch` consistently with built-in platform positioning presets.
- **Root DOM Boundary Protection Across All Site Handlers**: Added `BaseSiteHandler.getSafeParentNode()` and hardened `VideoController.insertIntoDOM()` plus `YouTubeHandler`, `NetflixHandler`, `AmazonHandler`, `AppleHandler`, `DailymotionHandler`, and `FrameHandler` so `<vsc-controller>` never climbs onto `<html>`/`#document` or inserts outside `<body>` while preserving `ShadowRoot` container support.
- **Extension Reload & Runtime Error Hardening**: Handled asynchronous `Extension context invalidated` Promise rejections on `chrome.storage.sync.set()`/`get()` in `content-bridge.js`, added `.catch()` and `chrome.runtime.lastError` guards across `popup.js`, and demoted non-fatal fail-closed/action diagnostics in `storage-manager.js` and `action-handler.js` to `debug`.
- **Regression & Browser E2E Coverage**: Added unit boundary tests for `FacebookHandler`, sibling site handlers, and `VideoController.insertIntoDOM`, and tightened Chromium/Brave E2E assertions to fail on any `[VSC]` `console.warn` output.

## [1.0.0] - 2026-11-13

### Added
- **Manifest V3 Lightweight Runtime**: Low-overhead HTML5 `<video>` and `<audio>` speed controller (`0.07×`–`16.00×`) using Shadow DOM isolation, shared constructable `CSSStyleSheet`, `ResizeObserver`, and GPU-composited `translate3d` positioning.
- **Per-Platform & Site-Wise Controller Positioning Studio**: Configure independent corners/edges, directional nudges (`Up`, `Down`, `Left`, `Right` at `1px`/`5px`/`10px`/`25px`), and explicit pixel offsets for Global Default, YouTube, Facebook, Instagram, X (Twitter), and custom domains or `/regex/` patterns with a 16:9 live preview stage (`Options > Advanced`) and Popup quick positioning.
- **Speed Arbitration & Intent Classification**: Prevents player rate fights, isolates SPA route changes, and protects text/Shadow DOM input typing.
- **Custom Logo & Icon Set**: `512×512` master logo (`assets/logo.png`) and full active/disabled PNG icon suite (`16`–`128px`) across the toolbar, Popup HUD, Options header, and About hero.
- **In-Extension About & Help Hub**: Combined usage guide, keyboard shortcut table, positioning guide, developer links, and FAQs inside `Options > About`.
- **Default Keyboard Shortcuts**:
  - `X` Decrease speed (`0.1×`), `C` Increase speed (`0.1×`), `S` Rewind (`5s`), `D` Advance (`5s`), `Z` Reset speed (`1.0×`), `G` Preferred speed (`1.6×`), `V` Show/hide controller, `M` Set marker, `J` Jump to marker.
