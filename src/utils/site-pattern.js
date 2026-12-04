export const REG_STRIP = /^[\r\t\f\v ]+|[\r\t\f\v ]+$/gm;
export const REG_ENDS_WITH_FLAGS = /\/(?!.*(.).*\1)[gimsuy]*$/;

const ESCAPE_REGEXP_RE = /[#-.]|[[-^]|[?|{}]/g;
const MAX_REGEX_BODY_LENGTH = 200;
const NESTED_QUANTIFIER_RE = /\([^()]*[+*][^()]*\)[+*{]|\([^()]*\{[0-9,]+\}[^()]*\)[+*{]/;
const compiledPatternCache = new Map();
const MAX_CACHE_ENTRIES = 256;

export function escapeRegExp(str) {
  return str.replace(ESCAPE_REGEXP_RE, '\\$&');
}

export function isSafeRegexBody(body) {
  if (typeof body !== 'string' || body.length > MAX_REGEX_BODY_LENGTH) return false;
  if (NESTED_QUANTIFIER_RE.test(body)) return false;
  // Linear paren-stack check: reject nested quantifiers across arbitrary grouping depth (e.g. ((a+))+)
  // and quantified alternations with overlapping branches (e.g. (a|aa)+)
  const stack = [];
  let inCharClass = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === '|' && stack.length > 0) {
      stack[stack.length - 1].hasAlternation = true;
      continue;
    }
    if (ch === ')' && stack.length > 0) {
      const group = stack.pop();
      const next = body[i + 1];
      const quantified = next === '+' || next === '*' || next === '{';
      if (quantified && (group.hasQuantifier || group.hasAlternation)) {
        return false;
      }
      if (stack.length > 0 && (group.hasQuantifier || quantified)) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if ((ch === '+' || ch === '*' || ch === '{') && stack.length > 0) {
      stack[stack.length - 1].hasQuantifier = true;
    }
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
 * Find the first site rule matching `url`.
 * @param {Array<{pattern: string, enabled?: boolean, speed?: number|null}>} siteRules
 * @param {string} url
 */
export function matchSiteRule(siteRules, url) {
  if (!Array.isArray(siteRules) || !url) return null;
  for (let i = 0; i < siteRules.length; i++) {
    const rule = siteRules[i];
    if (!rule || typeof rule.pattern !== 'string') continue;
    const regex = compileSitePattern(rule.pattern);
    if (regex && regex.test(url)) {
      return rule;
    }
  }
  return null;
}
