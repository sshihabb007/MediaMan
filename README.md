<p align="center">
  <img src="assets/logo.png" alt="MediaMan Logo" width="128" />
</p>

<h1 align="center">MediaMan</h1>

<p align="center">
  <strong>All-in-one Manifest V3 Chrome &amp; Brave extension combining a dual-mode Side Panel / Popup Image Downloader &amp; Studio with a lightweight HTML5 <code>&lt;video&gt;</code> &amp; <code>&lt;audio&gt;</code> speed controller.</strong>
</p>

<p align="center">
  <a href="https://github.com/sshihabb007/MediaMan/releases/latest">
    <img src="https://img.shields.io/github/v/release/sshihabb007/MediaMan?style=flat-square&color=e11d48&label=Release" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/Version-v2.5.0-e11d48?style=flat-square" alt="Version v2.5.0" />
  <img src="https://img.shields.io/badge/Manifest-V3-2563eb?style=flat-square" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/Zero_Dependencies-Local_Only-10b981?style=flat-square" alt="Local Only Zero Runtime Dependencies" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-a855f7?style=flat-square" alt="MIT License" />
  </a>
</p>

Click the toolbar icon (or press `Ctrl+Shift+Y`) to open **MediaMan** immediately in Chrome's native **Side Panel** or **Compact / Bigger Popup** (`500×600` / `800×600`). Scan, filter by resolution, inspect, convert, and batch-download webpage images—while accessing the embedded **Video Speed Controller** quick panel and all Video Speed settings directly inside the UI.

---

## Features & Engineering Highlights

### Image Downloader & Studio (First-Click UI)
- **On-Page Quick Download Hover Button & Max-Resolution Upgrades**
  - Hover any image on any webpage (including Instagram, Facebook, X, Reddit, and photo galleries) to reveal a compact floating round download button in its top-right corner—zero side panel required.
  - **1-Click Preferred-Quality Download** honors your saved Preferences (format conversion, quality, custom filename template, and subfolder) via an on-demand MV3 Offscreen converter; hovering or pressing `↓` opens a compact `DOWNLOAD AS:` dropdown (`Original`, `PNG`, `JPEG`, `WEBP`, **`New Tab`**, and a one-click **`Hide on <domain>`** action) toggleable under **`⚙ Preferences → Images`**.
  - **Excluded Sites Manager (Live Sync & Removable Defaults)**: Hide the floating quick-download icon on specific domains, host+path prefixes (`mysite.com/app`), or ReDoS-safe `/regex/` patterns without disabling the MediaMan Side Panel or Popup gallery. Ships with 6 removable defaults (`gemini.google.com`, `chatgpt.com`, `chat.openai.com`, `canva.com`, `photos.google.com`, `meet.google.com`), one-click **`+ Exclude current site`** and **`Reset defaults`** controls under **`⚙ Preferences → Images`** (mirrored and live-synced in **Extension Options → Settings → Image Quick Download**), instant reload-free hide/restore on open tabs, and authoritative Service Worker + Incognito-safe enforcement.
  - **Automatic Max-Resolution Recovery (up to 4K/4096px+)**: Click-time discovery resolves higher-resolution signed Relay JSON renditions (e.g., Instagram/Facebook `3072×4096` originals over `1080×1440` thumbnails), `data-orig-file`, multi-`<source>` `<picture>`/`srcset`, CSS `image-set()`, and deterministic CDN upgrades, with parallel Range header verification and strict 6-gate security checks for both **Quick Download** and **New Tab**.
- **Dual-Mode Side Panel & Non-Side-Panel Popup**
  - Opens directly on first click in Chrome's **Side Panel** (with live auto-sync as you switch tabs) or as a **`500×600` / `800×600` Popup**, plus Full Tab pop-out (`mode=tab`).
  - **Responsive 2→N Multi-Column Gallery**: Always arranges images in **at least 2 columns** (even in narrow `320px–420px` Side Panels) and expands automatically to **3, 4, 5, 6+ columns** as you widen the Side Panel, Popup, Window, or Full Tab, with a **Standard (2×2) ↔ Compact (3×3)** grid density toggle (`≥ 500px`), corner `HI-RES`/`AREA` tags, transparent-only image checkerboard, viewport-clamped format submenus, and WCAG 2.2 AA keyboard/contrast polish.
- **Deep Multi-Source Discovery & Resolution Filtering**
  - Discovers DOM `<img>`, `<picture>`/`<source>` `srcset`, CSS `background-image`, inline `<svg>` (sanitized), `<canvas>`, Shadow DOM, optional cross-frame scanning, and automatic Hi-Res CDN URL upgrades.
  - Popover filter bar with live faceted counts for **Size** presets (defaulting to **`Large (800+)`** with **`Save size selection`** and **`Include unknown (?×?)`** enabled, plus `Any`, `Small`, `Medium`, `HD 720p+`, `Full HD 1080p+`, `2K/4K 1440p+`, and custom `At least` / `At most` pixel bounds), **Type** (`JPG`, `PNG`, `WEBP`, `AVIF`, `GIF`, `SVG`, `BMP`, `ICO`, `TIFF`), **Layout** (`Square`, `Wide`, `Tall`, **Smart Filter**), **URL / `/regex/`** search, and **8 Sort modes**.
- **Lossless Downloads, Format Conversion, ZIP & Studio**
  - Download **Original** bytes losslessly or convert on-the-fly to **PNG / JPG / WebP** (defaulting to **Custom Name (`MHS`)** and **Convert All images → PNG**, configurable with quality, SVG scale, max-edge resize, custom subfolder templates `basedonurl` / `{domain}` / `{date}`, and zero-dependency **`.ZIP` archiving**).
  - **Image Studio** lightbox with filmstrip navigation, dominant **Color Palette** extraction (`Copy CSS :root`), metadata inspector, clipboard PNG/HTML/Markdown/CSS copy, **Deep Scan** (lazy scroll & pagination), **Area Capture**, and **Offline HTML Visual Board** export.
- **Hardened MV3 Privacy & Security**
  - Strict zero-`innerHTML` UI, hardened extension CSP (`frame-src 'none'; form-action 'none'`), document-bound (`documentIds`) on-demand runtime injection, per-hop SSRF validation with unconditional fail-closed pruning, hostname-only & `host/path` rule matching, linear ReDoS-safe regex validation, end-to-end `data:image/svg+xml` and preview SVG XSS sanitization, HTTPS-only DNR referer rules with port ref-counting, expanded multi-tenant PSL credential isolation, and fail-closed Incognito isolation.

### HTML5 Video & Audio Speed Controller
- **One-Click Embedded Speed Panel & Inside-UI Settings**
  - Click the top-right speedometer icon in MediaMan to open the embedded **Video Speed** quick panel (live speed badge, `-step` / preferred / `+step`, `0.5×–2.5×` presets, 8-edge anchor + zero-offset + 10px nudge positioning, overlay Show/Hide, and power toggle) without losing scanned images.
  - Manage all Video Speed settings (shortcuts with WCAG Tab-safe recorder, appearance, site rules, per-site positioning, and staged defaults restore) under **`⚙ Preferences → Video Speed`**, or launch the full **Positioning Studio** in Options.
- **Zero-Overhead Idle Sentinel & Lightweight Shadow DOM Overlay**
  - Video-less pages and iframes stay completely idle (zero `chrome.storage` IPC, zero `inject.js` parse, and zero page event listeners) via a lightweight `document_idle` light + Shadow DOM sentinel that injects on demand only when `<video>`/`<audio>` appears.
  - Shared constructable `CSSStyleSheet`, GPU-composited `translate3d` dragging, shared rAF `PositionScheduler` (`ResizeObserver` + fullscreen/viewport-aware anchoring), continuous `0.07×–16.00×` speed range with `1.00×` snapping, and intelligent rate-fight arbitration.
  - Independent per-platform placement presets for **Global Default**, **YouTube**, **Facebook**, **Instagram**, **X (Twitter)**, and custom domains or `/regex/` patterns.

---

## Installation (Chrome & Brave)

### Option 1: Drag-and-Drop Signed `.crx` *(Brave, Vivaldi, Opera, Ungoogled Chromium, Linux Chrome/Chromium & Policy-Managed Browsers)*

1. Download **`MediaMan-v<version>.crx`** from the [**Latest GitHub Release**](https://github.com/sshihabb007/MediaMan/releases/latest).
2. Open `brave://extensions` or `chrome://extensions` and enable **Developer mode** (top-right).
3. Drag and drop the `.crx` file onto the extensions page and click **Add extension**.

> **Windows & macOS Google Chrome Stable note:** Google Chrome Stable on Windows and macOS blocks off-store `.crx` installs unless permitted via enterprise policy (`ExtensionInstallAllowlist` / `ExtensionInstallForcelist`). Use **Option 2 (`.zip` Load unpacked)** below on Windows/macOS Chrome Stable.

> **Automatic Updates:** MediaMan publishes a Chromium `updates.xml` feed on every signed GitHub Release (`manifest.json` `update_url`) for silent auto-updates on Linux, Enterprise/MDM, and Ungoogled Chromium, plus a lightweight, toggleable in-extension GitHub update notifier (checked at most once per 24h when you open MediaMan, disabled in Incognito) so Windows & macOS Chrome/Brave users are notified immediately when a new version ships.

### Option 2: Download Pre-Built `.zip` Release *(Works on All Chrome & Brave Builds)*

1. Download **`MediaMan-v<version>.zip`** from the [**Latest GitHub Release**](https://github.com/sshihabb007/MediaMan/releases/latest).
2. Extract the archive into a local folder on your computer.
3. Open your browser's extensions page:
   - **Google Chrome:** `chrome://extensions`
   - **Brave Browser:** `brave://extensions`
4. Toggle on **Developer mode** in the top-right corner.
5. Click **Load unpacked** and select the extracted folder (containing `manifest.json`).

### Option 3: Build from Source

```bash
git clone https://github.com/sshihabb007/MediaMan.git
cd MediaMan
npm install
npm run build:prod
```

Load the generated `dist/` directory in `chrome://extensions` or `brave://extensions` via **Load unpacked**.

---

## Default Keyboard Shortcuts

| Key | Action | Default Value |
| :--- | :--- | :--- |
| `Ctrl+Shift+Y` | Open MediaMan Image Downloader (`Cmd+Shift+Y` on macOS) | Global command |
| `X` | Decrease video playback speed | `-0.1×` |
| `C` | Increase video playback speed | `+0.1×` |
| `S` | Rewind video | `5s` |
| `D` | Advance video | `5s` |
| `Z` | Reset video playback speed | `1.0×` |
| `G` | Toggle preferred video speed | `1.6×` |
| `V` | Show / hide on-video speed overlay | — |
| `M` | Set timestamp marker | — |
| `J` | Jump to timestamp marker | — |

All video shortcuts can be customized or bound with `Ctrl` / `Alt` / `Shift` / `Meta` chords — alongside extra actions (`Pause`, `Mute`, `Increase volume`, `Decrease volume`) — in **Preferences → Video Speed** or **Extension Options → Settings**.

---

## Development, Packaging & Testing

```bash
# Regenerate PNG icons (16px..128px + disabled variants) from assets/logo.png
npm run icons

# Development build -> dist/
npm run build

# Minified production build -> dist/
npm run build:prod

# Build minified extension + zip (and signed .crx if CRX_PRIVATE_KEY or .crx-key.pem is present) -> release/
npm run package

# Generate a persistent RSA-4096 CRX3 signing key locally (.crx-key.pem, gitignored — NEVER commit!)
npm run crx:keygen

# Sign an existing .zip into a verified .crx (uses CRX_PRIVATE_KEY, --key, or .crx-key.pem)
npm run crx:sign -- release/MediaMan-v<version>.zip

# Verify a built .crx package's CRX3 signature, header integrity & Extension ID
npm run crx:verify -- release/MediaMan-v<version>.crx

# Run unit & integration suite
npm run test:unit

# Run live Chrome & Brave E2E extension verification
npm run test:e2e

# Full build + unit + E2E test pipeline
npm test
```

### Signed `.crx` Releases (Maintainers)

1. Generate a persistent RSA-4096 signing key once locally:
   ```bash
   npm run crx:keygen
   ```
   This creates a gitignored `.crx-key.pem` file (blocked from commits by `.gitignore`) and prints your deterministic 32-character Extension ID.
2. Back up `.crx-key.pem` in a password manager / vault (losing it changes the Extension ID on future releases).
3. In GitHub **Settings → Secrets and variables → Actions**, create a repository secret named **`CRX_PRIVATE_KEY`** containing the PEM contents. *(Optional: add a repository variable **`CRX_EXTENSION_ID`** set to your 32-character Extension ID so CI fails closed if the key is ever accidentally rotated.)*
4. Future GitHub Releases will automatically build the unsigned `.zip` in an isolated job, sign & verify `MediaMan-v<version>.crx` + generate `updates.xml` in a separate zero-`node_modules` signing job, and publish all assets with SHA-256 checksums. *(To backfill `.crx` + `updates.xml` onto an already-published release, run **Actions → Release → Run workflow** on `main`.)*

### Project Layout

```text
MediaMan/
├── .github/workflows/            # CI verification & tagged GitHub Release automation
├── manifest.json                 # MV3 extension manifest (Side Panel + Image Downloader + VSC)
├── package.json                  # Build, packaging & test scripts
├── CHANGELOG.md                  # Release history
├── LICENSE                       # MIT License
├── assets/
│   ├── logo.png                  # Master extension logo (512x512 transparent PNG)
│   └── icons/                    # Active & disabled PNG icon set (16px..128px)
├── scripts/
│   ├── build.mjs                 # esbuild bundler & asset pipeline
│   ├── crx3.mjs                  # Zero-dependency CRX3 signer, verifier & RSA-4096 keygen
│   ├── generate-icons.mjs        # Lanczos-2 PNG icon generator from assets/logo.png
│   ├── generate-release-notes.mjs # Changelog-driven release notes, CRX/ZIP SHA-256 & Extension ID generator
│   └── package.mjs               # Zero-dependency production ZIP + CRX3 packager -> release/
├── src/
│   ├── background.js             # Service worker lifecycle, v2 migration, icons & image coordinator
│   ├── images/                   # Image scraper, filters, pipeline, ZIP builder, SVG sanitizer, SSRF safety
│   ├── entries/                  # Content bridge & MAIN-world inject entry points
│   ├── core/                     # Speed arbitration, intent classifier, settings, positioning
│   ├── observers/                # Mutation & media discovery observers
│   ├── site-handlers/            # YouTube, Facebook, Netflix & base player handlers
│   ├── styles/                   # Host stylesheet & domain autohide CSS guards
│   ├── ui/
│   │   ├── images/               # First-click Image Downloader, Studio, Preferences tabs & embedded VSC panel
│   │   ├── options/              # Full Options & Positioning Studio UI
│   │   └── popup/                # Standalone Video Speed HUD
│   └── utils/                    # Constants, logger, site pattern matcher, key maps & GitHub update checker
└── tests/
    ├── crx3.test.mjs
    ├── unit-and-integration.test.mjs
    └── e2e-browser.mjs
```

---

## Author & Developer

- **Name:** Mehedi Hasan Shihab (`@sshihabb007`)
- **Role:** Software & Systems Engineer
- **GitHub:** [github.com/sshihabb007](https://github.com/sshihabb007)
- **Portfolio:** [sshihabb007.github.io](https://sshihabb007.github.io/)
- **LinkedIn:** [linkedin.com/in/mehedi-hasan-shihab](https://www.linkedin.com/in/mehedi-hasan-shihab)
- **Email:** `sshihabb007@gmail.com`

---

## License

Licensed under the [MIT License](LICENSE).
