import { REG_STRIP, matchesSitePattern } from './site-pattern.js';

export function isBlacklisted(blacklist, url = location.href) {
  if (!blacklist || !url) return false;
  const lines = blacklist.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const entry = lines[i].replace(REG_STRIP, '');
    if (!entry) continue;
    if (matchesSitePattern(entry, url)) {
      return true;
    }
  }
  return false;
}

