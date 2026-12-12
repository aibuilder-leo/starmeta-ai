import { RepositoryPath } from './evidence';

export function matchGlob(path: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '::DS::').replace(/\*/g, '[^/]*').replace(/::DS::/g, '.*');
  return new RegExp(`^${escaped}$`).test(path);
}

/** Conservative subset checks for the supported test-position patterns. */
export function pathPatternWithin(entry: string, patterns: readonly string[]): boolean {
  if (!RepositoryPath.safeParse(entry).success || /[?:[\]{}]/u.test(entry)) return false;
  return patterns.some(pattern => {
    if (entry === pattern) return true;
    const prefix = pattern.endsWith('/**') ? pattern.slice(0,-3) : undefined;
    if (prefix && !prefix.includes('*') && entry.startsWith(prefix + '/')) return true;
    if (pattern.startsWith('**/') && pattern.endsWith('/**')) {
      const directory = pattern.slice(3, -3);
      if (!directory.includes('*') && entry.split('/').slice(1,-1).includes(directory)) return true;
    }
    if (!entry.includes('*')) return matchGlob(entry, pattern);
    const suffix = pattern.startsWith('**/') ? pattern.slice(3) : undefined;
    return Boolean(suffix && !suffix.includes('/') && entry.includes('/') && entry.split('/').at(-1) === suffix);
  });
}
