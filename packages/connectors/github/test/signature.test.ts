import { createHmac } from 'node:crypto';
import { expect, it } from 'vitest';
import { verifyGitHubSignature } from '../src/signature.js';

it('verifies the exact bytes and rejects malformed or changed GitHub signatures', () => {
  const body = Buffer.from('{ "installation": {"id": 1}, "text": "é" }\n');
  const signature = `sha256=${createHmac('sha256', 'secret').update(body).digest('hex')}`;
  expect(verifyGitHubSignature(body, signature, 'secret')).toBe(true);
  expect(verifyGitHubSignature(Buffer.from('{}'), signature, 'secret')).toBe(false);
  expect(verifyGitHubSignature(body, signature, 'wrong')).toBe(false);
  for (const invalid of [
    undefined,
    null,
    '',
    signature.toUpperCase(),
    'sha256=zz',
    signature.slice(0, -1),
  ]) {
    expect(verifyGitHubSignature(body, invalid, 'secret')).toBe(false);
  }
});
