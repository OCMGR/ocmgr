import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Allow only the adapter and its runtime dependency closure, never the app/data tree. */
export function childExecArgv(entry: URL): string[] {
  const allowed = new Set<string>([dirname(fileURLToPath(entry))]);
  const visited = new Set<string>();
  const ancestors = (path: string) => {
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      const manifest = join(dir, 'package.json');
      if (existsSync(manifest)) allowed.add(manifest);
      if (dir === parse(dir).root) break;
    }
  };
  const dependency = (name: string, from: string) => {
    const require = createRequire(from);
    for (const base of require.resolve.paths(name) ?? []) {
      const candidate = join(base, name);
      allowed.add(join(candidate, 'package.json'));
      if (existsSync(candidate)) allowed.add(candidate);
    }
    const resolved = realpathSync(require.resolve(name));
    let dir = dirname(resolved);
    while (!existsSync(join(dir, 'package.json'))) {
      if (dir === parse(dir).root) throw new Error('Missing sandbox dependency manifest');
      dir = dirname(dir);
    }
    if (visited.has(dir)) return;
    visited.add(dir);
    allowed.add(dir);
    ancestors(resolved);
    const manifest = join(dir, 'package.json');
    const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    for (const dep of Object.keys(pkg.dependencies ?? {})) dependency(dep, manifest);
  };
  const path = fileURLToPath(entry);
  ancestors(path);
  dependency('quickjs-emscripten', path);
  dependency('zod', path);
  const permission = process.allowedNodeEnvironmentFlags.has('--permission')
    ? '--permission'
    : '--experimental-permission';
  return [
    permission,
    // Node 22 permission tries need directory grants before their child manifests.
    ...[...allowed].sort((a, b) => a.length - b.length).map((path) => `--allow-fs-read=${path}`),
    '--max-old-space-size=128',
    '--no-experimental-fetch',
    ...(path.endsWith('.ts') ? ['--experimental-strip-types'] : []),
  ];
}

/** Node and QuickJS require no inherited environment. In particular no NODE_OPTIONS. */
export function childEnvironment(): NodeJS.ProcessEnv {
  return {};
}
