import { CONNECTORS } from '@ocmgr/connectors';
import type { TenantDb } from '@ocmgr/db';
import { describe, expect, it, vi } from 'vitest';
import { envCredentialsCheck } from '../src/doctor/checks.js';
import { checkEnv } from '../src/doctor/env.js';

function database(workspaces: number): TenantDb {
  return {
    sweeper: vi.fn().mockResolvedValue(Array.from({ length: workspaces }, (_, id) => ({ id }))),
  } as unknown as TenantDb;
}
describe('doctor connector environment policy', () => {
  it('validates the opt-in flag', () => {
    for (const flag of ['0', '1'])
      expect(
        checkEnv({ DATABASE_URL: 'postgres://u:p@localhost/db', OCMGR_ENV_CREDENTIALS: flag }).ok,
      ).toBe(true);
    expect(
      checkEnv({
        DATABASE_URL: 'postgres://u:p@localhost/db',
        OCMGR_ENV_CREDENTIALS: 'true',
      }).issues.map((i) => i.key),
    ).toEqual(['OCMGR_ENV_CREDENTIALS']);
  });
  it('warns for every configured connector env input without exposing its value', async () => {
    const variables = [
      ...new Set(
        Object.values(CONNECTORS).flatMap((c) =>
          c.setup.inputs.flatMap((i) => (i.kind === 'secret' && i.env ? [i.env] : [])),
        ),
      ),
    ];
    for (const variable of variables) {
      const result = await envCredentialsCheck({ [variable]: 'secret-sentinel' });
      expect(result.detail).toContain(
        `${variable} is set but served requests will not use it; store it on the connection with \`ocmgr connection create --secret\`, or set OCMGR_ENV_CREDENTIALS=1 on a single-tenant instance`,
      );
      expect(JSON.stringify(result)).not.toContain('secret-sentinel');
      expect(result.ok).toBe(true); // Advisory; the restrictive policy remains safe.
    }
  });
  it('ignores empty credentials and platform secrets', async () => {
    expect(
      (await envCredentialsCheck({ GITHUB_TOKEN: '', OCMGR_MASTER_KEYS: 'platform-key' })).detail,
    ).not.toContain('Warning');
  });
  it('warns only when the opt-in shares credentials across multiple workspaces', async () => {
    const env = { OCMGR_ENV_CREDENTIALS: '1' };
    expect((await envCredentialsCheck(env, database(1))).detail).not.toContain('Warning');
    expect((await envCredentialsCheck(env, database(2))).detail).toContain(
      'more than one workspace',
    );
    expect((await envCredentialsCheck(env)).status).toBe('skipped');
  });
});
