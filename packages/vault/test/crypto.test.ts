import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { formatAad, open, parseMasterKeys, seal, unwrapDek, wrapDek } from '../src/index.js';

const key = randomBytes(32);
const aad = formatAad('workspace', 'connections', 'credentials_enc', 'row');
describe('authenticated envelope', () => {
  it('round trips empty and binary plaintext with fresh IVs and pinned format', () => {
    for (const plain of [Buffer.alloc(0), randomBytes(128)]) {
      const ct = seal(key, plain, aad);
      expect(ct.toString().startsWith('v1|dek|')).toBe(true);
      expect(open(key, ct, aad)).toEqual(plain);
      expect(seal(key, plain, aad)).not.toEqual(ct);
    }
  });
  it('refuses tampering at every byte, truncation and wrong keys', () => {
    const ct = seal(key, Buffer.from('test secret'), aad);
    for (let i = 0; i < ct.length; i++) {
      const modified = Buffer.from(ct);
      modified[i] = (modified[i] ?? 0) ^ 1;
      expect(() => open(key, modified, aad), `byte ${i}`).toThrow();
    }
    expect(() => open(key, ct.subarray(0, -1), aad)).toThrow();
    expect(() => open(randomBytes(32), ct, aad)).toThrow();
  });
  it('binds the workspace, table, column and row independently', () => {
    const parts = ['workspace', 'connections', 'credentials_enc', 'row'];
    const ct = seal(key, Buffer.from('test'), aad);
    for (let i = 0; i < 4; i++) {
      const changed = [...parts];
      changed[i] = 'other';
      expect(() =>
        open(
          key,
          ct,
          formatAad(changed[0] ?? '', changed[1] ?? '', changed[2] ?? '', changed[3] ?? ''),
        ),
      ).toThrow();
    }
  });
  it('binds the uuid rather than the spelling of it', () => {
    // Nothing in the stack canonicalises a workspace or row id, and Postgres
    // reads either case as the same uuid. The AAD has to agree with it.
    const upper = formatAad(
      'A1B2C3D4-0000-4000-8000-000000000001',
      'connections',
      'credentials_enc',
      'B7C8D9EA-0000-4000-8000-000000000002',
    );
    const lower = formatAad(
      'a1b2c3d4-0000-4000-8000-000000000001',
      'connections',
      'credentials_enc',
      'b7c8d9ea-0000-4000-8000-000000000002',
    );
    expect(upper).toEqual(lower);
    const ct = seal(key, Buffer.from('test'), upper);
    expect(open(key, ct, lower)).toEqual(Buffer.from('test'));
    expect(() =>
      open(
        key,
        ct,
        formatAad(
          'a1b2c3d4-0000-4000-8000-000000000001',
          'connections',
          'credentials_enc',
          'b7c8d9ea-0000-4000-8000-000000000003',
        ),
      ),
    ).toThrow();
  });
  it('wraps only 32-byte DEKs with authenticated key IDs and row binding', () => {
    const keys = parseMasterKeys(`k1:${key.toString('base64')}`);
    const dek = randomBytes(32);
    const wrapped = wrapDek(keys.active, dek, aad);
    expect(unwrapDek(keys, wrapped.keyId, wrapped.wrapped, aad)).toEqual(dek);
    expect(() =>
      unwrapDek(
        parseMasterKeys(`k1:${randomBytes(32).toString('base64')}`),
        'k1',
        wrapped.wrapped,
        aad,
      ),
    ).toThrow();
    expect(() => unwrapDek(keys, 'k2', wrapped.wrapped, aad)).toThrow();
  });
  it('rejects malformed and duplicate keys without quoting their value', () => {
    for (const input of [
      undefined,
      '',
      'private secret',
      `k:${key.toString('base64')},k:${key.toString('base64')}`,
      `k:${key.toString('base64')}:extra`,
      `k:${randomBytes(31).toString('base64')}`,
    ]) {
      expect(() => parseMasterKeys(input)).toThrow();
      try {
        parseMasterKeys(input);
      } catch (e) {
        if (input) expect(String(e)).not.toContain(input);
      }
    }
  });
});
