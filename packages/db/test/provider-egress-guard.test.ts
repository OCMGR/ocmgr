import tls from 'node:tls';
import { expect, it } from 'vitest';

/*
 * The judgment provider reads instance configuration from the process
 * environment. A key exported in the shell that runs `pnpm test` must
 * not turn the suite's matches and ingests into billed provider calls, and a
 * test that stubs a key without an HTTP stub must fail locally. The assertions
 * on the scrub and the marker come first, so a missing guard fails this test
 * without anything being dialled.
 */
const GUARD = Symbol.for('ocmgr.test.providerEgressGuard');

it('importing the database harness drops instance judgment config and refuses the provider', async () => {
  process.env.TYPESAFE_API_KEY = 'test-only-not-a-key';
  process.env.TYPESAFE_JUDGMENT_MODEL = 'jev-latest';
  process.env.OCMGR_JUDGMENT_CAP_CALLS = '5';
  await import('./harness.js');
  expect(process.env.TYPESAFE_API_KEY).toBeUndefined();
  expect(process.env.TYPESAFE_JUDGMENT_MODEL).toBeUndefined();
  expect(process.env.OCMGR_JUDGMENT_CAP_CALLS).toBeUndefined();
  expect((tls.connect as unknown as Record<symbol, unknown>)[GUARD]).toBe(true);

  expect(() =>
    tls.connect({ host: 'api.typesafe.ai', servername: 'api.typesafe.ai', port: 443 }),
  ).toThrow('must not contact the judgment provider');
  const refused = await fetch('https://api.typesafe.ai/v1/models').then(
    () => null,
    (error: unknown) => error,
  );
  expect(String((refused as { cause?: unknown } | null)?.cause)).toContain(
    'must not contact the judgment provider',
  );
});
