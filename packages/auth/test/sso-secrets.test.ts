import type { DBAdapter, DBTransactionAdapter } from 'better-auth';
import { describe, expect, it, vi } from 'vitest';
import { sealSsoConfig, ssoSecretAdapter } from '../src/sso-secrets.js';

describe('SSO secret adapter', () => {
  const config = JSON.stringify({ clientId: 'client', clientSecret: 'ocmgr-sso-v1:secret-value' });
  it('encrypts at rest, decrypts normal and transaction reads, and fails with the wrong key', async () => {
    const sealed = await sealSsoConfig(config, 'instance-secret');
    expect(sealed).not.toContain('secret-value');
    const raw = {
      findOne: vi.fn(async () => ({ oidcConfig: sealed })),
    } as unknown as DBTransactionAdapter;
    const adapter = ssoSecretAdapter(
      {
        ...raw,
        transaction: async (fn: (tx: DBTransactionAdapter) => Promise<unknown>) => fn(raw),
      } as DBAdapter,
      'instance-secret',
    );
    expect(await adapter.findOne({ model: 'ssoProvider', where: [] })).toEqual({
      oidcConfig: config,
    });
    expect(
      await adapter.transaction((tx) => tx.findOne({ model: 'ssoProvider', where: [] })),
    ).toEqual({ oidcConfig: config });
    await expect(
      ssoSecretAdapter(raw, 'wrong-key').findOne({ model: 'ssoProvider', where: [] }),
    ).rejects.toThrow();
  });
  it('encrypts plugin writes and refuses unmarked plaintext reads', async () => {
    const create = vi.fn(async (input: { data: unknown }) => input.data);
    const adapter = ssoSecretAdapter(
      {
        create,
        findOne: async () => ({ oidcConfig: JSON.stringify({ clientSecret: 'unmarked' }) }),
      } as unknown as DBAdapter,
      'key',
    );
    expect(await adapter.create({ model: 'ssoProvider', data: { oidcConfig: config } })).toEqual({
      oidcConfig: config,
    });
    expect(JSON.stringify(create.mock.calls)).not.toContain('secret-value');
    await expect(adapter.findOne({ model: 'ssoProvider', where: [] })).rejects.toThrow(
      'not encrypted',
    );
  });
});
