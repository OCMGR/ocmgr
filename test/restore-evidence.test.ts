import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROOT } from './workspace.js';

const checks = ['migrations', 'row_counts', 'rls', 'tenant_read', 'vault', 'decisions'].map(
  (name) => ({
    name,
    ok: true,
    ...(name === 'vault' ? { status: 'ok' } : {}),
    detail: 'untrusted provider text',
  }),
);
function evidence(
  restore: unknown,
  step = 'success',
  backup: unknown = { manifest: { bytes: 321, remote: { url: 'omitted destination' } } },
) {
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-evidence-'));
  try {
    writeFileSync(join(dir, 'backup.json'), JSON.stringify(backup));
    if (restore !== undefined)
      writeFileSync(
        join(dir, 'restore.json'),
        typeof restore === 'string' ? restore : JSON.stringify(restore),
      );
    execFileSync(
      'python3',
      [
        join(ROOT, 'scripts/restore-evidence.py'),
        join(dir, 'backup.json'),
        join(dir, 'restore.json'),
        join(dir, 'result.json'),
      ],
      {
        env: { ...process.env, OCMGR_EVIDENCE_COMMIT: 'c'.repeat(40), VERIFY_OUTCOME: step },
      },
    );
    return JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('restore evidence allowlist', () => {
  it('records measured values and verifier checks without reflecting input details', () => {
    const result = evidence({ ok: true, seconds: 1.25, checks, dump: 'omitted path' });
    expect(result).toMatchObject({
      commit: 'c'.repeat(40),
      dump_size_bytes: 321,
      restore_duration_seconds: 1.25,
      doctor_verify_restore: { outcome: 'passed', checks: { vault: true } },
    });
    expect(Number.isNaN(Date.parse(result.date))).toBe(false);
    expect(Object.keys(result).sort()).toEqual([
      'commit',
      'date',
      'doctor_verify_restore',
      'dump_size_bytes',
      'restore_duration_seconds',
    ]);
    expect(JSON.stringify(result)).not.toMatch(/untrusted|omitted/);
  });

  it('cannot report a pass for failed, not-run, incomplete or malformed verification', () => {
    for (const report of [
      undefined,
      '{',
      { ok: true, seconds: 1, checks: [] },
      { ok: true, seconds: 1, checks: checks.filter((check) => check.name !== 'decisions') },
      { ok: true, seconds: 1, checks: checks.filter((check) => check.name !== 'vault') },
      {
        ok: true,
        seconds: 1,
        checks: checks.map((c) => (c.name === 'vault' ? { ...c, status: 'skipped' } : c)),
      },
      { ok: false, seconds: 1, checks },
      { ok: true, seconds: -1, checks },
      { ok: true, seconds: 1, checks: [...checks, { name: [], ok: true }] },
      `{"ok":true,"seconds":${'9'.repeat(320)},"checks":[]}`,
      { ok: true, seconds: 1, checks: [...checks, { name: 'extra', ok: false }] },
    ]) {
      expect(evidence(report).doctor_verify_restore.outcome).toBe('failed');
    }
    // restore.sh passes an empty string when an earlier step fails and verification
    // never runs. This must not count as a failed restore.
    for (const step of ['skipped', 'cancelled', ''])
      expect(evidence(undefined, step).doctor_verify_restore.outcome, step).toBe('not_run');
    // A verify that ran and failed is still failed, however empty the report is.
    expect(evidence(undefined, 'failure').doctor_verify_restore.outcome).toBe('failed');
    expect(
      evidence({ ok: true, seconds: 1, checks }, 'failure').doctor_verify_restore.outcome,
    ).toBe('failed');
    expect(
      evidence({ ok: true, seconds: 1, checks }, 'success', {}).doctor_verify_restore.outcome,
    ).toBe('failed');
  });
});
