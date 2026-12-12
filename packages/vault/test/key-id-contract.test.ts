import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { formatAad, open, parseMasterKeys, seal, wrapDek } from '../src/index.js';

it('writes the value key_id as the constant `dek`, not a DEK identifier', () => {
  const aad = formatAad('workspace', 'connections', 'credentials_enc', 'row');
  const first = randomBytes(32);
  const second = randomBytes(32);
  const value = seal(first, Buffer.from('fixture'), aad);
  expect(value.toString().split('|')[1]).toBe('dek');
  expect(seal(second, Buffer.from('fixture'), aad).toString().split('|')[1]).toBe('dek');
  expect(() => open(second, value, aad)).toThrow();
  const keys = parseMasterKeys(`master:${randomBytes(32).toString('base64')}`);
  expect(wrapDek(keys.active, first, aad).wrapped.toString().split('|')[1]).toBe('master');
});
