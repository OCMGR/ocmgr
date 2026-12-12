import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('runs shipped partition maintenance once per sweep and continues bounded expiry after a DDL failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-partitions-'));
  try {
    writeFileSync(
      join(dir, 'psql'),
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = -f ]; then
    cat "$2" >> "$DDL_LOG"
    exit 1
  fi
  shift
done
cat >> "$SQL_LOG"
echo 0
`,
      { mode: 0o755 },
    );
    const result = spawnSync('sh', [resolve('deploy/events/retain.sh')], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        DDL_LOG: join(dir, 'ddl'),
        SQL_LOG: join(dir, 'sql'),
        EVENT_LOG_RETENTION_DAYS: '14',
        RETENTION_ONCE: '1',
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Delivery partition maintenance failed');
    expect(result.stdout).toContain('0 attempts, 0 events');
    expect(readFileSync(join(dir, 'ddl'), 'utf8')).toBe(
      readFileSync('deploy/events/partitions.sql', 'utf8'),
    );
    const sql = readFileSync(join(dir, 'sql'), 'utf8');
    expect(sql.match(/LIMIT 1000/g)).toHaveLength(2);
    expect(sql).toContain("event_time < now() - interval '14 days'");
    expect(sql).toContain('DELETE FROM outpost.attempts');
    expect(sql).toContain('DELETE FROM outpost.events');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('ships the SQL alongside the entrypoint, retaining the catch-all and the agreed leaf options', () => {
  const docker = readFileSync('deploy/events/Dockerfile.retention', 'utf8');
  expect(docker).toContain('COPY deploy/events/partitions.sql /usr/local/bin/partitions.sql');
  const sql = readFileSync('deploy/events/partitions.sql', 'utf8');
  expect(sql).toContain('generate_series(-14, 3)');
  expect(sql).toContain('position <= 20');
  expect(sql).toContain("bounds[2]::timestamptz >= now() - interval '14 days'");
  expect(sql).toContain("SET timezone = 'UTC'");
  expect(sql).toContain("SET lock_timeout = '5s'");
  expect(sql).toContain('MODE NOWAIT');
  for (const option of [
    'autovacuum_vacuum_scale_factor=0.02',
    'autovacuum_vacuum_threshold=1000',
    'autovacuum_vacuum_insert_scale_factor=0.05',
  ])
    expect(sql).toContain(option);
  expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?outpost/i);
});
