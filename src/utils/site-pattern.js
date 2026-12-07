export const REG_STRIP = /^[\r\t\f\v ]+|[\r\t\f\v ]+$/gm;
export const REG_ENDS_WITH_FLAGS = /\/(?!.*(.).*\1)[gimsuy]*$/;

const ESCAPE_REGEXP_RE = /[#-.]|[[-^]|[?|{}]/g;
const MAX_REGEX_BODY_LENGTH = 200;
const MAX_MATCH_INPUT_LEN = 2048;
const MAX_UNBOUNDED_QUANTIFIERS = 2;
const MAX_VARIABLE_QUANTIFIERS = 6;
const PLAIN_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?$/i;
const NUMERIC_QUANTIFIER_INNER_RE = /^(\d+)(?:,(\d*))?$/;
const compiledPatternCache = new Map();
const MAX_CACHE_ENTRIES = 256;

export function escapeRegExp(str) {
  return str.replace(ESCAPE_REGEXP_RE, '\\$&');
}

export function isPlainDomainPattern(trimmed) {
  return (
    typeof trimmed === 'string' &&
    trimmed.length > 0 &&
    !trimmed.startsWith('/') &&
    !trimmed.includes('/') &&
    trimmed.includes('.') &&
    !trimmed.includes('..') &&
    PLAIN_DOMAIN_RE.test(trimmed)
  );
}

function parseHostPathPattern(trimmed) {
  if (typeof trimmed !== 'string' || !trimmed || trimmed.startsWith('/')) return null;
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx <= 0) return null;
  const hostPart = trimmed.slice(0, slashIdx);
  const pathPart = trimmed.slice(slashIdx);
  if (!isPlainDomainPattern(hostPart)) return null;
  return { hostPart: hostPart.toLowerCase().replace(/\.+$/, ''), pathPart };
}

function parseUrlSafe(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function matchesPlainDomain(domain, url) {
  const parsed = parseUrlSafe(url);
  const host = parsed ? parsed.hostname.toLowerCase().replace(/\.+$/, '') : '';
  if (!host) return false;
  const target = domain.toLowerCase().replace(/\.+$/, '');
  return host === target || host.endsWith(`.${target}`);
}

function matchesHostPath(hostPart, pathPart, url) {
  const parsed = parseUrlSafe(url);
  if (!parsed) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || (host !== hostPart && !host.endsWith(`.${hostPart}`))) return false;
  if (pathPart.includes('?') || pathPart.includes('#')) {
    const fullPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return fullPath === pathPart || fullPath.startsWith(pathPart);
  }
  const cleanPat = pathPart.endsWith('/') ? pathPart : pathPart;
  return (
    parsed.pathname === cleanPat ||
    parsed.pathname.startsWith(cleanPat.endsWith('/') ? cleanPat : `${cleanPat}/`)
  );
}

export function isSafeRegexBody(body) {
  if (typeof body !== 'string' || body.length > MAX_REGEX_BODY_LENGTH) return false;

  // Linear escape- and group-aware ReDoS validator:
  // - Properly handles non-capturing groups (?:...) without treating '?' as a quantifier
  // - Never skips non-quantifier {...} blocks (closes Annex B literal brace bypass)
  // - Rejects backreferences (\1..\9) and lookarounds ((?= (?! (?<= (?<!)
  // - Rejects nested quantifiers and quantified alternations at any grouping depth
  // - Rejects adjacent unbounded quantifiers (including \w+\w+, [a-z]+[a-z]+, (a)+(b)+)
  // - Caps total unbounded (<= 2) and variable-length quantifiers (<= 6) to block exponential chains
  const stack = [];
  let inCharClass = false;
  let unboundedQuantifierCount = 0;
  let variableQuantifierCount = 0;
  let prevAtomUnbounded = false;
  let hasPendingAtom = false;

  const beginAtom = () => {
    // If the previous atom completed with NO quantifier, adjacency of an earlier unbounded atom is broken
    if (hasPendingAtom) {
      prevAtomUnbounded = false;
    }
    hasPendingAtom = true;
  };

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\\') {
      const next = body[i + 1];
      if (!inCharClass && next >= '1' && next <= '9') {
        return false; // Reject backreferences
      }
      if (!inCharClass) beginAtom();
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        hasPendingAtom = true;
      }
      continue;
    }
    if (ch === '[') {
      if (hasPendingAtom) prevAtomUnbounded = false;
      hasPendingAtom = false;
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      if (hasPendingAtom) prevAtomUnbounded = false;
      hasPendingAtom = false;
      if (body[i + 1] === '?') {
        const afterQ = body[i + 2];
        if (afterQ === '=' || afterQ === '!' || afterQ === '<') {
          return false; // Reject lookahead / lookbehind
        }
        if (afterQ === ':') {
          i += 2; // Consume non-capturing group prefix (?: so '?' is not mistaken for a quantifier
        }
      }
      stack.push({
        hasQuantifier: false,
        hasAlternation: false,
        outerPrevAtomUnbounded: prevAtomUnbounded,
      });
      prevAtomUnbounded = false;
      continue;
    }
    if (ch === '|') {
      if (stack.length > 0) {
        stack[stack.length - 1].hasAlternation = true;
      }
      prevAtomUnbounded = false;
      hasPendingAtom = false;
      continue;
    }
    if (ch === ')' && stack.length > 0) {
      const group = stack.pop();
      const next = body[i + 1];
      let nextIsQuantifier = next === '+' || next === '*' || next === '?';
      if (next === '{') {
        const closeB = body.indexOf('}', i + 2);
        if (closeB > i + 2 && NUMERIC_QUANTIFIER_INNER_RE.test(body.slice(i + 2, closeB))) {
          nextIsQuantifier = true;
        }
      }
      if (nextIsQuantifier && (group.hasQuantifier || group.hasAlternation)) {
        return false;
      }
      if (stack.length > 0) {
        if (group.hasQuantifier || nextIsQuantifier) {
          stack[stack.length - 1].hasQuantifier = true;
        }
        if (group.hasAlternation) {
          stack[stack.length - 1].hasAlternation = true;
        }
      }
      prevAtomUnbounded = group.outerPrevAtomUnbounded;
      hasPendingAtom = true;
      continue;
    }

    // Check real quantifiers (+, *, ?, and strictly numeric {m}, {m,}, {m,n})
    let isQuantifier = ch === '+' || ch === '*' || ch === '?';
    let isUnbounded = ch === '+' || ch === '*';
    let isVariable = isQuantifier;
    let braceEnd = -1;

    if (ch === '{') {
      const closeBrace = body.indexOf('}', i + 1);
      if (closeBrace > i + 1) {
        const matchNum = body.slice(i + 1, closeBrace).match(NUMERIC_QUANTIFIER_INNER_RE);
        if (matchNum) {
          isQuantifier = true;
          braceEnd = closeBrace;
          const minRep = parseInt(matchNum[1], 10);
          if (matchNum[2] === undefined) {
            // Exact repetition {m}
            isVariable = false;
            isUnbounded = minRep > 16;
          } else if (matchNum[2] === '') {
            // Open upper bound {m,}
            isVariable = true;
            isUnbounded = true;
          } else {
            // Bounded range {m,n}
            const maxRep = parseInt(matchNum[2], 10);
            if (maxRep < minRep) return false;
            isVariable = maxRep !== minRep;
            isUnbounded = maxRep > 16;
          }
        }
      }
    }

    if (isQuantifier) {
      if (!hasPendingAtom) return false; // Reject stacked/dangling quantifiers like a++ or ?abc
      if (braceEnd >= 0) i = braceEnd;
      if (stack.length > 0) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      if (isVariable) {
        variableQuantifierCount++;
        if (variableQuantifierCount > MAX_VARIABLE_QUANTIFIERS) {
          return false;
        }
      }
      if (isUnbounded) {
        unboundedQuantifierCount++;
        if (prevAtomUnbounded || unboundedQuantifierCount > MAX_UNBOUNDED_QUANTIFIERS) {
          return false;
        }
        prevAtomUnbounded = true;
      } else {
        prevAtomUnbounded = false;
      }
      hasPendingAtom = false;
      // Consume optional lazy modifier '?' without double-counting
      if (body[i + 1] === '?') i++;
      continue;
    }

    // Anchors do not form quantifiable atoms and break unbounded adjacency
    if (ch === '^' || ch === '$') {
      prevAtomUnbounded = false;
      hasPendingAtom = false;
      continue;
    }

    // Ordinary literal or '.' atom (including non-quantifier '{' / '}')
    beginAtom();
  }
  return true;
}

/**
 * Compile and cache a pattern matcher into a RegExp (null when blank/invalid/unsafe ReDoS).
 */
export function compileSitePattern(pattern) {
  if (typeof pattern !== 'string') return null;
  const trimmed = pattern.replace(REG_STRIP, '');
  if (!trimmed || trimmed.length > MAX_REGEX_BODY_LENGTH + 12) return null;

  if (compiledPatternCache.has(trimmed)) {
    return compiledPatternCache.get(trimmed);
  }

  let compiled = null;
  if (trimmed.startsWith('/')) {
    const match = trimmed.match(REG_ENDS_WITH_FLAGS);
    if (match) {
      const splitIdx = match.index;
      const body = trimmed.slice(1, splitIdx);
      const flags = trimmed.slice(splitIdx + 1);
      if (isSafeRegexBody(body)) {
        try {
          // Strip stateful 'g' / 'y' flags so repeated .test(href) calls stay stateless
          const safeFlags = flags.replace(/[gy]/g, '');
          compiled = new RegExp(body, safeFlags);
        } catch {
          compiled = null;
        }
      }
    }
  } else {
    const escaped = escapeRegExp(trimmed);
    const expr = !trimmed.includes('/') && trimmed.includes('.')
      ? `(^|\\.|//)${escaped}(/|:|$)`
      : escaped;
    try {
      compiled = new RegExp(expr);
    } catch {
      compiled = null;
    }
  }

  if (compiledPatternCache.size >= MAX_CACHE_ENTRIES) {
    compiledPatternCache.clear();
  }
  compiledPatternCache.set(trimmed, compiled);
  return compiled;
}

export function validateSitePattern(pattern) {
  const trimmed = typeof pattern === 'string' ? pattern.replace(REG_STRIP, '') : '';
  if (!trimmed) return { valid: false, error: 'Pattern cannot be empty' };
  const compiled = compileSitePattern(trimmed);
  if (!compiled) {
    return { valid: false, error: `Invalid pattern: ${trimmed}` };
  }
  return { valid: true, regex: compiled };
}

/**
 * Matches a single site pattern against `url`.
 * Plain domain patterns match strictly against URL.hostname so attacker paths/hashes/queries
 * cannot trigger or enumerate private siteRules/sitePositions/blacklist entries.
 */
export function matchesSitePattern(pattern, url) {
  if (typeof pattern !== 'string' || !url) return false;
  const trimmed = pattern.replace(REG_STRIP, '');
  if (!trimmed) return false;
  if (isPlainDomainPattern(trimmed)) {
    return matchesPlainDomain(trimmed, url);
  }
  const hostPath = parseHostPathPattern(trimmed);
  if (hostPath) {
    return matchesHostPath(hostPath.hostPart, hostPath.pathPart, url);
  }
  const regex = compileSitePattern(trimmed);
  if (!regex) return false;
  const boundedUrl = url.length > MAX_MATCH_INPUT_LEN ? url.slice(0, MAX_MATCH_INPUT_LEN) : url;
  return regex.test(boundedUrl);
}

/**
 * Returns true if any rule in `rules` is path- or regex-scoped (needs SPA URL re-evaluation).
 */
export function hasPathScopedSitePatterns(rules) {
  if (!Array.isArray(rules)) return false;
  for (let i = 0; i < rules.length; i++) {
    const pat = typeof rules[i]?.pattern === 'string' ? rules[i].pattern.replace(REG_STRIP, '') : '';
    if (pat && !isPlainDomainPattern(pat)) return true;
  }
  return false;
}

/**
 * Find the first site rule matching `url`.
 * @param {Array<{pattern: string, enabled?: boolean, speed?: number|null}>} siteRules
 * @param {string} url
 */
export function matchSiteRule(siteRules, url) {
  if (!Array.isArray(siteRules) || !url) return null;
  for (let i = 0; i < siteRules.length; i++) {
    const rule = siteRules[i];
    if (!rule || typeof rule.pattern !== 'string') continue;
    if (matchesSitePattern(rule.pattern, url)) {
      return rule;
    }
  }
  return null;
}
