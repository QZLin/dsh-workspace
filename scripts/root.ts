import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Locate the repository root from a compiled module location. Source lives in
 * scripts/ and test/ while compiled output lives in lib/scripts/ and lib/test/,
 * so counting `..` segments is fragile; the manifest identifies the root.
 */
export function findPackageRoot(from: string = import.meta.url): string {
  let current = dirname(from.startsWith('file:') ? fileURLToPath(from) : from);
  for (;;) {
    if (existsSync(join(current, 'package.json')) && existsSync(join(current, 'tsconfig.json'))) return current;
    const parent = dirname(current);
    if (parent === current) throw new Error('Cannot locate the package root');
    current = parent;
  }
}

/** Resolve a repository-relative path for tests and scripts. */
export function repoPath(...segments: string[]): string {
  return join(findPackageRoot(), ...segments);
}
