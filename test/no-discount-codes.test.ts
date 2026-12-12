/**
 * No Polar discount code is committed to this repository.
 *
 * A discount code is a bearer credential wearing a friendly name. Publishing
 * one lets anybody redeem the discount, so setup notes must not contain it.
 *
 * The *id* of a discount may be recorded — it is what `createCheckout`'s
 * `discountId` takes, and it is useless to anybody without an organisation
 * access token — and the code itself is described rather than pasted ("a 100%
 * code, in the Polar dashboard, Products → Discounts").
 *
 * The shape below is the one this organisation's codes take: the product
 * prefix, upper case, run together with what the code is for. It cannot catch
 * a code called `SUMMER24`; it checks for codes named after the product.
 * The pattern is assembled at runtime so that this file does not match itself.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { ROOT } from './workspace.js';

/**
 * The prefix, run straight into TEST100 or FOUNDER50 or the like — never
 * written out contiguously in this file, which is also what this test scans.
 *
 * No `\b`: it is a GNU extension that macOS's `git grep -E` silently does not
 * support. `(^|[^A-Z0-9])` and
 * `([^A-Z0-9]|$)` are the same boundary in portable ERE.
 */
const CODE = `(^|[^A-Z0-9])${'OCMGR'}(TEST|TRIAL|FOUNDER|PARTNER|FREE|DEMO)[A-Z0-9]*([^A-Z0-9]|$)`;

/**
 * Whole-tree scans can exceed the default 5 s test timeout on a loaded CI
 * runner. Sized for CI, not a laptop.
 */
const SCAN_TIMEOUT = 30_000;

/**
 * drizzle-kit's schema snapshots: generated, about 40 MB and most of the bytes
 * a scan reads. Every string in one is a column, default or constraint that is
 * also in the schema source and the migration SQL, both of which are scanned,
 * so skipping them loses no place a hand-pasted code could be.
 */
const GENERATED = ':(exclude)packages/db/migrations/meta/*_snapshot.json';

/** Every tracked file whose *contents* match, one `path:line:text` per hit. */
function trackedMatches(pattern: string): string[] {
  try {
    /*
     * `git grep` rather than a walk of the filesystem: what matters is what is
     * committed, and a working tree carries `.env`, `node_modules` and every
     * agent worktree beside it. `-I` skips binaries, `-E` is the same regexp
     * dialect the constant above is written in.
     */
    const out = execFileSync('git', ['grep', '-I', '-n', '-E', pattern, '--', '.', GENERATED], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    return out.split('\n').filter((line) => line !== '');
  } catch (err) {
    // `git grep` exits 1 with no output when nothing matched, which is the
    // passing case. Any other status is a broken invocation and should fail.
    const status = (err as { status?: number }).status;
    if (status === 1) return [];
    throw err;
  }
}

describe('secrets in the tree', () => {
  it(
    'has no Polar discount code in any tracked file',
    () => {
      expect(trackedMatches(CODE)).toEqual([]);
    },
    SCAN_TIMEOUT,
  );

  it('matches a code of that shape, in the regexp dialect git grep runs', () => {
    // Assembled at runtime so it is not in the tree; piped through the same
    // `grep -E` engine so a dialect difference (the `\b` above) fails here
    // rather than passing the guard vacuously.
    // `grep -c` exits 1 on a count of zero, so the status is read, not thrown.
    const count = (input: string) =>
      spawnSync('grep', ['-E', '-c', CODE], { input, encoding: 'utf8' }).stdout.trim();
    const code = ['OCMGR', 'TEST', '100'].join('');
    expect(count(`see ${code} for the checkout\n`)).toBe('1');
    expect(count('nothing shaped like one here\n')).toBe('0');
  });

  it(
    'would find one if it were there',
    () => {
      // The guard above passing because the search never worked is the failure
      // this test exists to make impossible: this file is tracked and names its
      // own timeout, so a pattern matching that line must find it.
      expect(trackedMatches('const SCAN_TIMEOUT = ').join('\n')).toContain(
        'test/no-discount-codes.test.ts',
      );
    },
    SCAN_TIMEOUT,
  );
});
