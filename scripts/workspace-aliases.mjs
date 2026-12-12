/** Development/test source aliases. Manifests own package names and export paths. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const parents = [
  'packages',
  'packages/connectors',
  'packages/enrichment',
  'packages/pieces',
  'apps',
];
const directories = [
  'fixtures',
  ...parents.flatMap((parent) =>
    readdirSync(join(root, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${parent}/${entry.name}`),
  ),
];
export function workspaceAliases() {
  const aliases = {};
  for (const directory of directories) {
    const manifest = join(root, directory, 'package.json');
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    for (const [subpath, exported] of Object.entries(pkg.exports ?? {})) {
      const target = typeof exported === 'string' ? exported : (exported.default ?? exported.types);
      if (!target?.startsWith('./dist/')) continue;
      const source = join(
        root,
        directory,
        target.replace('./dist/', 'src/').replace(/(?:\.d)?\.js$|\.d\.ts$/, '.ts'),
      );
      if (existsSync(source))
        aliases[pkg.name + (subpath === '.' ? '' : subpath.slice(1))] = source;
    }
  }
  // Vite uses the first matching prefix: subpaths must precede package roots.
  return Object.fromEntries(
    Object.entries(aliases).sort(([a], [b]) => b.length - a.length || a.localeCompare(b)),
  );
}
export function workspacePaths(configFile) {
  const base = dirname(resolve(root, configFile));
  return Object.fromEntries(
    Object.entries(workspaceAliases()).map(([key, value]) => [
      key,
      [
        relative(base, value).startsWith('.')
          ? relative(base, value).replaceAll('\\', '/')
          : `./${relative(base, value).replaceAll('\\', '/')}`,
      ],
    ]),
  );
}
export const generatedConfigs = [
  'packages/engine/tsconfig.json',
  'apps/api/tsconfig.json',
  'packages/mcp/tsconfig.json',
];
