/**
 * The workspace, read the way pnpm reads it, for the checks in this directory.
 *
 * `pnpm-workspace.yaml` allows globs with no matching directories, so a missing
 * directory is not an error here, and a directory that merely groups packages
 * (`packages/connectors`) is not one either: what makes a package is a
 * `package.json`.
 */
import type { Dirent } from 'node:fs';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const ROOT = join(import.meta.dirname, '..');

export const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

export const exists = (path: string): boolean => {
  try {
    statSync(join(ROOT, path));
    return true;
  } catch {
    return false;
  }
};

/** Every workspace package, as a path relative to the repository root. */
export function workspacePackages(): string[] {
  const patterns = read('pnpm-workspace.yaml')
    .split('\n')
    .map((line) => line.match(/^\s*-\s+(\S+)\s*$/)?.[1])
    .filter((p): p is string => p !== undefined && !p.startsWith('!'));
  const out: string[] = [];
  for (const pattern of patterns) {
    if (!pattern.includes('*')) {
      if (exists(join(pattern, 'package.json'))) out.push(pattern);
      continue;
    }
    const prefix = pattern.split('*')[0] ?? '';
    let entries: Dirent[];
    try {
      entries = readdirSync(join(ROOT, prefix), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rel = `${prefix}${entry.name}`;
      if (exists(join(rel, 'package.json'))) out.push(rel);
    }
  }
  return out.sort();
}
