import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('attaches the ciphertext documentation to credentialsEnc, not the legacy column', () => {
  const source = readFileSync(new URL('../../db/src/schema/tables.ts', import.meta.url), 'utf8');
  expect(source).toMatch(
    /\/\*\* AES-256-GCM envelope ciphertext \(ADR 0015\); null until a credential is stored\. \*\/\s+credentialsEnc:/,
  );
  expect(source).toContain(
    "credentials: text('credentials'), // Legacy unused column, retained for expand/contract.",
  );
});
