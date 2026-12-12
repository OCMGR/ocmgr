import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('stamps the artifact with supplied build provenance, including a Docker build without git', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-version-'));
  try {
    mkdirSync(join(dir, 'packages/cli/scripts'), { recursive: true });
    mkdirSync(join(dir, 'packages/cli/dist'));
    mkdirSync(join(dir, 'apps/api/dist'), { recursive: true });
    writeFileSync(join(dir, 'apps/api/package.json'), JSON.stringify({ version: '0.0.0' }));
    const script = join(dir, 'packages/cli/scripts/stamp-version.mjs');
    cpSync(new URL('../scripts/stamp-version.mjs', import.meta.url), script);
    execFileSync(process.execPath, [script], {
      env: { ...process.env, OCMGR_VERSION: 'v1.2.3', OCMGR_REVISION: 'abcdef123456' },
    });
    expect(readFileSync(join(dir, 'packages/cli/dist/build-version.js'), 'utf8')).toContain(
      'v1.2.3 (abcdef123456)',
    );
    expect(readFileSync(join(dir, 'apps/api/dist/version.js'), 'utf8')).toContain(
      'v1.2.3+abcdef123',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
