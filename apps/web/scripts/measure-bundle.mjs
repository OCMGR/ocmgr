// Run against a Vite build made with --manifest. Count static JS imports
// once per screen, assuming only the entry and its dependencies are cached.
import { deepStrictEqual } from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

const root = resolve(process.argv[2] ?? 'dist');
const manifest = JSON.parse(readFileSync(resolve(root, '.vite/manifest.json'), 'utf8'));

for (const name of readdirSync(resolve(root, 'assets'))) {
  const decode = name.endsWith('.gz')
    ? gunzipSync
    : name.endsWith('.br')
      ? brotliDecompressSync
      : null;
  if (!decode) continue;
  const path = resolve(root, 'assets', name);
  deepStrictEqual(decode(readFileSync(path)), readFileSync(path.slice(0, -3)), name);
}

function imports(key, seen = new Set()) {
  const { file, imports: dependencies = [] } = manifest[key];
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const dependency of dependencies) imports(dependency, seen);
  return seen;
}

function sizes(files) {
  const bytes = (...suffixes) =>
    [...files].reduce((total, file) => {
      const path = resolve(root, file);
      const suffix = suffixes.find((s) => existsSync(path + s)) ?? '';
      return total + statSync(path + suffix).size;
    }, 0);
  return { files: files.size, raw: bytes(), gzip: bytes('.gz'), brotli: bytes('.br', '.gz') };
}

const startup = imports('index.html');
const results = { startup: sizes(startup) };
for (const key of Object.keys(manifest)) {
  if (!key.startsWith('src/screens/') || !manifest[key].isDynamicEntry) continue;
  const files = imports(key);
  for (const file of startup) files.delete(file);
  results[key.slice('src/screens/'.length)] = sizes(files);
}
console.table(results);
