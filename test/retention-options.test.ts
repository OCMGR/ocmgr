import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('bounds retention tuning, batches SQL and uses the configured interval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retention-options-'));
  const sql = join(dir, 'sql');
  const sleep = join(dir, 'sleep-args');
  // Reports an empty batch, so each table's drain stops after one statement
  // rather than spawning the whole cap. That the cap is the loop's bound is
  // `test/fly-events.test.ts`'s assertion on the script text; this file is
  // about the values that reach the SQL.
  writeFileSync(join(dir, 'psql'), '#!/bin/sh\ncat >> "$SQL_LOG"\necho 0\n', { mode: 0o755 });
  writeFileSync(join(dir, 'sleep'), '#!/bin/sh\necho "$1" > "$SLEEP_LOG"\nexit 1\n', {
    mode: 0o755,
  });
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    SQL_LOG: sql,
    SLEEP_LOG: sleep,
    EVENT_LOG_RETENTION_DAYS: '14',
    EVENT_LOG_RETENTION_BATCH_SIZE: '2000',
    EVENT_LOG_RETENTION_MAX_BATCHES: '60',
    EVENT_LOG_RETENTION_INTERVAL_SECONDS: '3',
  };
  const run = (extra: Record<string, string>) =>
    spawnSync('sh', [resolve('deploy/events/retain.sh')], {
      env: { ...env, ...extra },
      encoding: 'utf8',
      timeout: 30_000,
    });
  try {
    expect(run({ RETENTION_ONCE: '1' }).status).toBe(0);
    const queries = readFileSync(sql, 'utf8');
    // One bounded statement per table, at the configured size, then stop.
    expect(queries.match(/LIMIT 2000/g)).toHaveLength(2);
    expect(queries.match(/interval '14 days'/g)).toHaveLength(3);
    for (const [key, bad] of [
      ['EVENT_LOG_RETENTION_BATCH_SIZE', '0'],
      ['EVENT_LOG_RETENTION_BATCH_SIZE', '10001'],
      ['EVENT_LOG_RETENTION_BATCH_SIZE', '1; select 1'],
      /*
       * The throughput floors prevent tuning from stalling retention: draining
       * one row a minute would leave the 14-day retention bound unenforced.
       */
      ['EVENT_LOG_RETENTION_BATCH_SIZE', '1'],
      ['EVENT_LOG_RETENTION_BATCH_SIZE', '999'],
      ['EVENT_LOG_RETENTION_MAX_BATCHES', '1'],
      ['EVENT_LOG_RETENTION_MAX_BATCHES', '49'],
      ['EVENT_LOG_RETENTION_MAX_BATCHES', '1001'],
      ['EVENT_LOG_RETENTION_MAX_BATCHES', '-1'],
      ['EVENT_LOG_RETENTION_INTERVAL_SECONDS', '61'],
      ['EVENT_LOG_RETENTION_INTERVAL_SECONDS', ''],
      ['EVENT_LOG_RETENTION_DAYS', '30'],
    ]) {
      const result = run({ [key as string]: bad as string, RETENTION_ONCE: '1' });
      expect(result.status, `${key}=${bad}`).toBe(1);
      expect(result.stderr).toContain(key);
    }
    expect(readFileSync(sql, 'utf8')).toBe(queries);
    expect(run({ RETENTION_ONCE: '0' }).status).toBe(1); // Fake sleep terminates the loop.
    expect(readFileSync(sleep, 'utf8')).toBe('3\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('retries tuning on later passes while continuing retention after a tuning failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retention-reconcile-'));
  const log = join(dir, 'calls');
  // No database here: exercise the long-running shell loop. The live upgrade
  // suite checks real lock timeouts, drift filtering and partition discovery.
  writeFileSync(
    join(dir, 'psql'),
    `#!/bin/sh
query=$(cat)
case "$query" in
  *'DO $tune$'*)
    echo tune >> "$CALL_LOG"
    if [ ! -f "$FIRST_TUNE" ]; then
      touch "$FIRST_TUNE"
      exit 1
    fi
    ;;
  *'DELETE FROM outpost.attempts'*) echo attempts >> "$CALL_LOG"; echo 0 ;;
  *'DELETE FROM outpost.events'*) echo events >> "$CALL_LOG"; echo 0 ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, 'sleep'),
    `#!/bin/sh
if [ ! -f "$FIRST_SLEEP" ]; then
  touch "$FIRST_SLEEP"
  exit 0
fi
exit 1
`,
    { mode: 0o755 },
  );
  try {
    const result = spawnSync('sh', [resolve('deploy/events/retain.sh')], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        CALL_LOG: log,
        FIRST_TUNE: join(dir, 'first-tune'),
        FIRST_SLEEP: join(dir, 'first-sleep'),
        EVENT_LOG_RETENTION_DAYS: '14',
        RETENTION_ONCE: '0',
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.status).toBe(1); // Fake sleep ends the second pass.
    expect(result.stderr).toContain('retrying next sweep');
    expect(result.stdout.match(/Delivery log retention completed/g)).toHaveLength(2);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      'tune',
      'attempts',
      'events',
      'tune',
      'attempts',
      'events',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
