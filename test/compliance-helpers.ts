import { readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { exists, ROOT, read } from './workspace.js';

export function markdownRows(path: string): string[][] {
  return read(path)
    .split('\n')
    .filter((line) => line.startsWith('| ') && !/^\|\s*[-:]/.test(line))
    .slice(1)
    .map((line) =>
      line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim()),
    );
}

export function localLinks(markdown: string, from: string): string[] {
  return [...markdown.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)]
    .map((match) => match[1] as string)
    .filter((target) => !/^https?:\/\//.test(target))
    .map((target) => relative(ROOT, resolve(ROOT, dirname(from), target.split('#')[0] ?? '')));
}

export function inventoryFiles(directory: string): string[] {
  return readdirSync(join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? inventoryFiles(path) : [path];
  });
}

export function markdownFiles(directory: string): string[] {
  return inventoryFiles(directory).filter((path) => path.endsWith('.md'));
}

export function missingLinks(markdown: string, from: string): string[] {
  return localLinks(markdown, from).filter((path) => !exists(path));
}
