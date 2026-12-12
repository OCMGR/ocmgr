import { Ajv } from 'ajv';
import formats, { type FormatsPlugin } from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { read } from './workspace.js';

const ajv = new Ajv({ allErrors: true });
const addFormats = formats as unknown as FormatsPlugin;
addFormats(ajv);
const validate = ajv.compile(JSON.parse(read('.pnpm-audit-ignore.schema.json')));
const policy = JSON.parse(read('.pnpm-audit-ignore.json')) as {
  version: number;
  ignore: { id: string; reason: string; expires: string; owner: string }[];
};

describe('production audit exceptions', () => {
  it('requires a reason, owner and real unexpired date for each unique GHSA', () => {
    expect(validate(policy), JSON.stringify(validate.errors)).toBe(true);
    const ids = policy.ignore.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of policy.ignore) {
      expect(entry.reason.trim().length).toBeGreaterThanOrEqual(20);
      expect(entry.owner.trim().length).toBeGreaterThanOrEqual(3);
      expect(Date.parse(`${entry.expires}T00:00:00Z`), `${entry.id} expired`).toBeGreaterThan(
        Date.now(),
      );
    }
    const config = parse(read('pnpm-workspace.yaml')) as { auditConfig: { ignoreGhsas: string[] } };
    expect([...config.auditConfig.ignoreGhsas].sort()).toEqual([...ids].sort());
    // Prevent a second unreviewed exception channel from bypassing this file.
    expect(read('pnpm-workspace.yaml')).not.toMatch(
      /ignoreCves|ignoreUnfixable|ignoreRegistryErrors|^audit:/m,
    );
    expect(read('scripts/ci-local.mjs')).toContain(
      "step('pnpm', ['audit', '--audit-level', 'high', '--prod'])",
    );
  });

  it('rejects empty reasons, invalid dates and unknown fields', () => {
    for (const entry of [
      { id: 'GHSA-2345-6789-cfgh', reason: '', owner: 'owner', expires: '2099-01-01' },
      {
        id: 'GHSA-2345-6789-cfgh',
        reason: 'A specific review reason.',
        owner: 'owner',
        expires: '2099-02-30',
      },
      {
        id: 'GHSA-2345-6789-cfgh',
        reason: 'A specific review reason.',
        owner: 'owner',
        expires: '2099-01-01',
        permanent: true,
      },
    ])
      expect(validate({ ...policy, ignore: [entry] })).toBe(false);
  });
});
