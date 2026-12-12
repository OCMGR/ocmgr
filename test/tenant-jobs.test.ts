/**
 * A tenant job holds one pooled connection and must never ask for a second.
 *
 * `defineJob` opens `db.tenant(payload.workspaceId, …)` *before* it calls the
 * handler, so the handler is already holding one of the four connections
 * `POOL_MAX` allows. A handler that opens another — `db.tenant`, `db.system`,
 * `db.redactor`, `db.keyResolution`, `db.eventSweep` — is holding a connection
 * while waiting for one, and with enough of those at once that is not slow, it
 * is stuck.
 *
 * `match.identity` must pass its transaction to its `relabel` callback. If the
 * callback opened its own `db.tenant`, four merging jobs could hold all four
 * connections: the job holding the workspace advisory lock would wait for a
 * fifth that none of the three waiting on the lock could release.
 *
 * This check reads the source because reproducing the failure needs a pool
 * and concurrent jobs, while the shape is visible in the text between
 * `defineJob({` and its closing brace.
 *
 * `defineSystemJob` is deliberately not checked. Those are the handful whose
 * middle step is the network — `route.deliver`, `route.relabel`,
 * `avatars.hash`, `events.publish` — and opening a transaction per step is
 * exactly what they are for. Organisation-set and segment refresh use system jobs
 * so each page commits before its continuation is enqueued.
 */
import type { Dirent } from 'node:fs';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT, read, workspacePackages } from './workspace.js';

const SECOND_CONNECTION =
  /\b(?:db|handles|options\.db|ctx\.db)\.(?:tenant|system|redactor|keyResolution|eventSweep)\s*\(/;

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage']);

function sources(dir: string, out: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sources(full, out);
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(relative(ROOT, full));
    }
  }
}

/**
 * The text of every `defineJob({ … })` call in a file.
 *
 * Brace counting rather than a parser: the call is always an object literal
 * written out in full at the definition site, which is the whole point of
 * `defineJob` being an identity function.
 */
function tenantJobBodies(source: string): string[] {
  const out: string[] = [];
  const marker = 'defineJob({';
  let at = source.indexOf(marker);
  while (at !== -1) {
    let depth = 0;
    let i = at + marker.length - 1;
    for (; i < source.length; i += 1) {
      const c = source[i];
      if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    out.push(source.slice(at, i + 1));
    at = source.indexOf(marker, i + 1);
  }
  return out;
}

const files = (() => {
  const out: string[] = [];
  for (const pkg of workspacePackages()) sources(join(ROOT, pkg, 'src'), out);
  sources(join(ROOT, 'apps', 'api', 'src'), out);
  return [...new Set(out)].sort();
})();

const jobs = files.flatMap((file) =>
  tenantJobBodies(read(file)).map((body) => {
    const name = /name:\s*'([^']+)'/.exec(body)?.[1] ?? '(unnamed)';
    return { file, name, body };
  }),
);

describe('a tenant job never opens a second connection', () => {
  it('found the tenant jobs to check', () => {
    // Check discovery against the expected jobs so a missed handler cannot
    // silently escape the connection check.
    expect(jobs.map((j) => j.name).sort()).toEqual([
      'match.identity',
      'profile.derived',
      'profile.recompute',
      'route.evaluate',
    ]);
  });

  it.each(jobs.map((j) => [`${j.name} (${j.file})`, j] as const))('%s', (_label, job) => {
    const offender = SECOND_CONNECTION.exec(job.body)?.[0];
    expect(
      offender,
      `${job.name} opens ${offender ?? ''} inside a handler that is already in a tenant ` +
        'transaction. A tenant job holds one of POOL_MAX connections for its whole run; asking ' +
        'for another while holding one can deadlock the pool. Read what you need on the ' +
        '`tx` the handler was given, or make this a defineSystemJob.',
    ).toBeUndefined();
  });
});
