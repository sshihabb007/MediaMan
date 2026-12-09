/**
 * Hardened, zero-idle GitHub Releases update checker for MediaMan.
 * Runs strictly on-demand inside the Service Worker (never on webpages, zero background alarms,
 * zero GitHub API rate-limit usage via zero-body HEAD redirect, strict github.com URL pinning,
 * 24h local cache, 15m failure backoff, 10s manual cooldown, and fail-closed Incognito zero-network isolation).
 */

export const UPDATE_REPO = 'sshihabb007/MediaMan';
export const UPDATE_LATEST_URL = `https://github.com/${UPDATE_REPO}/releases/latest`;
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_FAILURE_BACKOFF_MS = 15 * 60 * 1000;
export const UPDATE_MANUAL_COOLDOWN_MS = 10 * 1000;
export const UPDATE_FETCH_TIMEOUT_MS = 8000;
export const UPDATE_CACHE_STORAGE_KEY = 'mediaManUpdateCheckCacheV1';

const CANONICAL_SEGMENT_RE = /^(?:0|[1-9]\d{0,4})$/;
const MAX_VERSION_PART = 65535;
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Parse a Chrome numeric version string ("2.4.0" or "v2.4.0") into a 4-tuple of uint16 parts.
 * Rejects leading zeros, non-numeric text, prereleases, or >65535 components.
 */
export function parseNumericVersion(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const body = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
  if (!body) return null;
  const segments = body.split('.');
  if (segments.length < 1 || segments.length > 4) return null;
  const parts = [];
  for (const seg of segments) {
    if (!CANONICAL_SEGMENT_RE.test(seg)) return null;
    const n = Number(seg);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_VERSION_PART) return null;
    parts.push(n);
  }
  while (parts.length < 4) parts.push(0);
  return parts;
}

/**
 * Compare two numeric version strings: returns 1 if a > b, -1 if a < b, 0 if equal, or null if invalid.
 */
export function compareVersions(a, b) {
  const va = parseNumericVersion(a);
  const vb = parseNumericVersion(b);
  if (!va || !vb) return null;
  for (let i = 0; i < 4; i++) {
    if (va[i] > vb[i]) return 1;
    if (va[i] < vb[i]) return -1;
  }
  return 0;
}

function isValidRepoSlug(repo) {
  if (typeof repo !== 'string') return false;
  const parts = repo.split('/');
  return (
    parts.length === 2 &&
    GITHUB_OWNER_RE.test(parts[0]) &&
    GITHUB_REPO_NAME_RE.test(parts[1]) &&
    parts[1] !== '.' &&
    parts[1] !== '..' &&
    !parts[1].includes('..')
  );
}

/**
 * Strictly validate the final redirected URL from GitHub Releases and construct a canonical HTTPS URL.
 * Rejects non-HTTPS, non-github.com hosts, custom ports, credentials, query/hash, uppercase V, and leading zeros.
 */
export function parseReleaseTagFromUrl(finalUrl, expectedRepo = UPDATE_REPO) {
  if (typeof finalUrl !== 'string' || !finalUrl || !isValidRepoSlug(expectedRepo)) return null;
  let parsed;
  try {
    parsed = new URL(finalUrl);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname.toLowerCase() !== 'github.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return null;
  }
  const normalizedRepo = expectedRepo.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length !== 5) return null;
  const repoSlug = `${segments[0]}/${segments[1]}`.toLowerCase();
  if (repoSlug !== normalizedRepo) return null;
  if (segments[2].toLowerCase() !== 'releases' || segments[3].toLowerCase() !== 'tag') {
    return null;
  }
  const tagSegment = segments[4];
  // GitHub release tags are case-sensitive: require canonical lowercase "v" + valid uint16 version tuple
  if (!tagSegment.startsWith('v')) return null;
  const version = tagSegment.slice(1);
  if (!parseNumericVersion(version)) return null;

  return {
    version,
    tag: `v${version}`,
    releaseUrl: `https://github.com/${expectedRepo}/releases/tag/v${version}`,
  };
}

export function shouldRunUpdateCheck({
  enabled = true,
  isIncognito = false,
  force = false,
  cachedAt = 0,
  lastAttemptAt = 0,
  lastFailedAt = 0,
  now = Date.now(),
  intervalMs = UPDATE_CHECK_INTERVAL_MS,
  failureBackoffMs = UPDATE_FAILURE_BACKOFF_MS,
  cooldownMs = UPDATE_MANUAL_COOLDOWN_MS,
} = {}) {
  if (isIncognito) return false;
  const latestActivity = Math.max(
    Number.isFinite(cachedAt) && cachedAt > 0 ? cachedAt : 0,
    Number.isFinite(lastAttemptAt) && lastAttemptAt > 0 ? lastAttemptAt : 0
  );
  if (force) {
    if (latestActivity === 0) return true;
    const elapsed = now - latestActivity;
    return elapsed < 0 || elapsed >= cooldownMs;
  }
  if (!enabled) return false;
  if (Number.isFinite(lastFailedAt) && lastFailedAt > 0) {
    const failAge = now - lastFailedAt;
    if (failAge >= 0 && failAge < failureBackoffMs) return false;
  }
  if (!Number.isFinite(cachedAt) || cachedAt <= 0) return true;
  const age = now - cachedAt;
  return age < 0 || age >= intervalMs;
}

function matchesImagesPageUrl(rawUrl, imagesPageUrl) {
  if (typeof rawUrl !== 'string' || !imagesPageUrl) return false;
  return (
    rawUrl === imagesPageUrl ||
    rawUrl.startsWith(`${imagesPageUrl}?`) ||
    rawUrl.startsWith(`${imagesPageUrl}#`)
  );
}

export function isAuthorizedUpdateSender(sender, runtimeId, imagesPageUrl) {
  if (!sender || !runtimeId || sender.id !== runtimeId) return false;
  if (!matchesImagesPageUrl(sender.url, imagesPageUrl)) return false;

  let expectedOrigin = '';
  try {
    const parsedSelf = new URL(imagesPageUrl);
    expectedOrigin = `${parsedSelf.protocol}//${parsedSelf.host}`;
  } catch {
    return false;
  }
  if (sender.origin !== undefined && sender.origin !== expectedOrigin) return false;
  if (sender.documentLifecycle !== undefined && sender.documentLifecycle !== 'active') return false;
  if (typeof sender.frameId === 'number' && sender.frameId !== 0) return false;
  if (sender.tab && sender.tab.url !== undefined && !matchesImagesPageUrl(sender.tab.url, imagesPageUrl)) {
    return false;
  }
  return true;
}

export function createUpdateChecker({
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  nowImpl = () => Date.now(),
  repo = UPDATE_REPO,
  latestUrl = `https://github.com/${repo}/releases/latest`,
  intervalMs = UPDATE_CHECK_INTERVAL_MS,
  failureBackoffMs = UPDATE_FAILURE_BACKOFF_MS,
  cooldownMs = UPDATE_MANUAL_COOLDOWN_MS,
  timeoutMs = UPDATE_FETCH_TIMEOUT_MS,
} = {}) {
  let inflight = null;
  let lastAttemptAt = 0;
  let lastFailedAt = 0;

  function getCurrentVersion() {
    try {
      return String(chromeApi?.runtime?.getManifest?.()?.version || '0.0.0');
    } catch {
      return '0.0.0';
    }
  }

  async function readCache() {
    try {
      const data = await chromeApi?.storage?.local?.get?.(UPDATE_CACHE_STORAGE_KEY);
      const entry = data?.[UPDATE_CACHE_STORAGE_KEY];
      if (!entry || typeof entry !== 'object') return null;
      const checkedAt = Number(entry.checkedAt) || 0;
      const parsed = parseReleaseTagFromUrl(entry.releaseUrl, repo);
      if (!parsed || checkedAt <= 0) return null;
      return {
        checkedAt,
        latestVersion: parsed.version,
        releaseUrl: parsed.releaseUrl,
      };
    } catch {
      return null;
    }
  }

  async function writeCache(entry) {
    try {
      await chromeApi?.storage?.local?.set?.({ [UPDATE_CACHE_STORAGE_KEY]: entry });
    } catch {
      // Non-fatal
    }
  }

  function buildResult({
    ok,
    currentVersion,
    latestVersion = '',
    releaseUrl = '',
    checkedAt = 0,
    fromCache = false,
    skipped = false,
    reason = '',
    error = '',
  }) {
    const cmp = latestVersion ? compareVersions(latestVersion, currentVersion) : null;
    return {
      ok: Boolean(ok),
      updateAvailable: cmp !== null && cmp > 0,
      currentVersion,
      latestVersion: latestVersion || currentVersion,
      releaseUrl,
      checkedAt,
      fromCache,
      skipped,
      reason,
      error,
    };
  }

  async function performFetch(currentVersion) {
    if (typeof fetchImpl !== 'function') {
      const ts = nowImpl();
      lastAttemptAt = ts;
      lastFailedAt = ts;
      return buildResult({ ok: false, currentVersion, error: 'Network unavailable' });
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      // MV3 service worker fetch must use redirect:'follow' (redirect:'manual' returns opaqueredirect
      // with status 0 & empty Location); post-redirect res.url is strictly pinned via parseReleaseTagFromUrl.
      const res = await fetchImpl(latestUrl, {
        method: 'HEAD',
        redirect: 'follow',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      });
      const completedAt = nowImpl();
      lastAttemptAt = completedAt;
      if (!res || !res.ok) {
        lastFailedAt = completedAt;
        return buildResult({
          ok: false,
          currentVersion,
          error: `GitHub returned HTTP ${res?.status || 'error'}`,
        });
      }
      const parsed = parseReleaseTagFromUrl(res.url, repo);
      if (!parsed) {
        lastFailedAt = completedAt;
        return buildResult({
          ok: false,
          currentVersion,
          error: 'Could not verify latest GitHub release tag',
        });
      }
      lastFailedAt = 0;
      const cacheEntry = {
        checkedAt: completedAt,
        latestVersion: parsed.version,
        releaseUrl: parsed.releaseUrl,
      };
      await writeCache(cacheEntry);
      return buildResult({
        ok: true,
        currentVersion,
        latestVersion: parsed.version,
        releaseUrl: parsed.releaseUrl,
        checkedAt: completedAt,
        fromCache: false,
      });
    } catch {
      const completedAt = nowImpl();
      lastAttemptAt = completedAt;
      lastFailedAt = completedAt;
      return buildResult({
        ok: false,
        currentVersion,
        error: 'Unable to reach GitHub Releases',
      });
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async function checkForUpdate({ enabled = true, isIncognito = false, force = false } = {}) {
    const currentVersion = getCurrentVersion();
    const incognito = Boolean(isIncognito || chromeApi?.extension?.inIncognitoContext);
    if (incognito) {
      return buildResult({
        ok: false,
        currentVersion,
        skipped: true,
        reason: 'incognito',
      });
    }

    const now = nowImpl();
    const cached = await readCache();
    const shouldFetch = shouldRunUpdateCheck({
      enabled,
      isIncognito: false,
      force,
      cachedAt: cached?.checkedAt || 0,
      lastAttemptAt,
      lastFailedAt,
      now,
      intervalMs,
      failureBackoffMs,
      cooldownMs,
    });

    if (!shouldFetch) {
      if (!force && !enabled) {
        return buildResult({
          ok: true,
          currentVersion,
          skipped: true,
          reason: 'disabled',
        });
      }
      if (cached) {
        return buildResult({
          ok: true,
          currentVersion,
          latestVersion: cached.latestVersion,
          releaseUrl: cached.releaseUrl,
          checkedAt: cached.checkedAt,
          fromCache: true,
        });
      }
      if (!force && lastFailedAt > 0) {
        return buildResult({
          ok: false,
          currentVersion,
          skipped: true,
          reason: 'backoff',
          error: 'Recent check failed; retrying later',
        });
      }
      return buildResult({
        ok: false,
        currentVersion,
        skipped: true,
        reason: 'cooldown',
        error: 'Please wait a few seconds before checking again',
      });
    }

    if (!inflight) {
      inflight = performFetch(currentVersion).finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  return { checkForUpdate };
}
