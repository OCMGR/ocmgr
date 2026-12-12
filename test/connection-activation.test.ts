/**
 * Every path that sets a connection's status to `active` releases what the
 * stop held back (packages/engine/src/connection-activation.ts).
 *
 * Held rows are never looked at on a clock, so an activation path that omits
 * `connectionActivated` would leave a stopped source's receipts and parked
 * deliveries waiting until retention removes them. This walks the source for
 * writes that can set a connection's status to `active` and checks for a nearby
 * call to `connectionActivated`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return ['node_modules', 'dist', 'test'].includes(entry.name) ? [] : sources(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

const roots = [
  ...readdirSync(join(root, 'packages'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(root, 'packages', d.name, 'src')),
  ...readdirSync(join(root, 'apps'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(root, 'apps', d.name, 'src')),
].filter((dir) => {
  try {
    readdirSync(dir);
    return true;
  } catch {
    return false;
  }
});

/**
 * Writes that can set a status, and whose value is not a literal stopped one,
 * but release nothing because nothing is held behind the status they leave.
 * Each says why; a new entry needs the same.
 */
const RELEASES_NOTHING: { file: string; contains: string; reason: string }[] = [
  {
    file: 'packages/engine/src/backfill.ts',
    contains:
      "in ('paused', 'disconnected', 'needs_reauth') then $" + "{connections.status} else 'active'",
    reason:
      'A page that committed keeps a stopped status as it is and moves only `error` (or `active`) to `active`; nothing is held behind `error` (STOPPED_STATUSES), so there is nothing to release.',
  },
];

/** One write to `connections`, from the statement start to its `where`. */
interface Write {
  file: string;
  line: number;
  body: string;
  after: string;
}

function writes(file: string, text: string): Write[] {
  const out: Write[] = [];
  const pattern =
    /\.update\(\s*(?:schema\.)?connections\s*\)|\bupdate\s+(?:public\.)?(?:"connections"|connections)\s+set\b|\bupdate\s+\$\{(?:schema\.)?connections\}\s+set\b/gi;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    const rest = text.slice(start);
    const end = rest.search(/\.where\(|\bwhere\b/i);
    const body = rest.slice(0, end < 0 ? 1200 : end);
    out.push({
      file,
      line: text.slice(0, start).split('\n').length,
      body,
      after: rest.split('\n').slice(0, 40).join('\n'),
    });
  }
  return out;
}

/**
 * Whether a write can leave a connection `active`: it names `status` at all,
 * by key in any order, by shorthand, by a spread or variable, or in raw SQL,
 * and not only with a literal value other than `active`.
 */
function canActivate(body: string): boolean {
  if (!/\bstatus\b/.test(body)) return false;
  const literals = [...body.matchAll(/\bstatus\b\s*(?::|=)\s*'([a-z_]+)'/g)].map((m) => m[1]);
  const mentions = [...body.matchAll(/\bstatus\b/g)].length;
  return !(literals.length === mentions && literals.every((v) => v !== 'active'));
}

describe('connection activation releases held work', () => {
  it('calls connectionActivated after every write that can set a connection active', () => {
    const missing: string[] = [];
    let candidates = 0;
    for (const file of roots.flatMap(sources)) {
      const text = readFileSync(file, 'utf8');
      for (const write of writes(relative(root, file), text)) {
        if (!canActivate(write.body)) continue;
        candidates += 1;
        if (write.after.includes('connectionActivated(')) continue;
        if (RELEASES_NOTHING.some((r) => r.file === write.file && write.body.includes(r.contains)))
          continue;
        missing.push(`${write.file}:${write.line}`);
      }
    }
    expect(
      candidates,
      'no activation writes found: the pattern has drifted',
    ).toBeGreaterThanOrEqual(6);
    expect(missing).toEqual([]);
  });

  it('sees a status write whatever its key order, value or SQL', () => {
    const found = (text: string) => writes('x.ts', text).filter((w) => canActivate(w.body)).length;
    expect(found("tx.update(connections).set({ config, status: 'active' }).where(x)")).toBe(1);
    expect(found('tx.update(schema.connections).set({ status }).where(x)')).toBe(1);
    expect(found('tx.update(connections).set({ ...(s ? { status: s } : {}) }).where(x)')).toBe(1);
    const $ = '$';
    expect(found(`sql\`update connections set status = 'active' where id = ${$}{id}\``)).toBe(1);
    expect(
      found(`sql\`update ${$}{connections} set status = ${$}{next} where id = ${$}{id}\``),
    ).toBe(1);
    expect(found("tx.update(connections).set({ status: 'needs_reauth' }).where(x)")).toBe(0);
    expect(found('tx.update(connections).set({ lastSuccessAt: now }).where(x)')).toBe(0);
  });
});
