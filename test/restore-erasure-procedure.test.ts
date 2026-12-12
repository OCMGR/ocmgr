import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('blocks source reopening until every scoped erasure has verified suppression evidence', ({
  onTestFinished,
}) => {
  const doc = readFileSync(new URL('../test/fixtures/site/hosting.md', import.meta.url), 'utf8');
  const script = doc.match(/python3 - erasure-reconciliation\.json <<'PY'\n([\s\S]*?)\nPY/);
  expect(script, 'the recovery procedure must provide an executable reopening gate').not.toBeNull();
  const dir = mkdtempSync(join(tmpdir(), 'restore-erasure-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'erasure-reconciliation.json');
  // Match the documented file input: Node's child stdin is a socket on Linux,
  // where reopening /dev/stdin fails with ENXIO (unlike macOS).
  const run = (records: unknown[]) => {
    writeFileSync(ledger, JSON.stringify(records));
    return spawnSync('python3', ['-c', script?.[1] ?? '', ledger], { encoding: 'utf8' });
  };
  const record = {
    workspace_id: 'workspace',
    source_namespace: 'discourse:forum.example',
    external_id: '42',
    status: 'blocked',
    evidence: '',
  };
  // An identity created and erased after the nightly backup has no restored
  // holder or tombstone.
  expect(run([record]).status).not.toBe(0);
  expect(run([{ ...record, status: 'absent' }]).status).not.toBe(0);
  expect(run([{ ...record, status: 'source_verified' }]).status).not.toBe(0);
  for (const status of ['source_verified', 'tombstone_verified']) {
    const verified = { ...record, status, evidence: 'restricted-incident/evidence-42' };
    const result = run([verified]);
    expect(result.status, result.stderr).toBe(0);
    expect(run([verified, record]).status).not.toBe(0);
    for (const field of ['workspace_id', 'source_namespace', 'external_id']) {
      expect(run([{ ...verified, [field]: '' }]).status).not.toBe(0);
    }
  }
  expect(run([]).status).not.toBe(0);
});
