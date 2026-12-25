import { afterEach, expect, it, vi } from 'vitest';
import { commandRoot } from '../packages/cli/src/command-root.js';
import { registerApiKeys } from '../packages/cli/src/commands/apikey.js';
import { processIo } from '../packages/cli/src/output.js';

vi.mock('../packages/cli/src/context.js', () => ({
  requireWorkspace: () => 'workspace',
  openHandles: () => ({
    db: { tenant: async () => ({ token: 'issued', createdAt: new Date() }) },
    close: async () => {},
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function create(publicUrl: string | undefined) {
  vi.stubEnv('OCMGR_PUBLIC_URL', publicUrl);
  const stdout = vi.spyOn(processIo, 'stdout').mockImplementation(() => {});
  const stderr = vi.spyOn(processIo, 'stderr').mockImplementation(() => {});
  const program = commandRoot();
  registerApiKeys(program);
  await program.parseAsync(['apikey', 'create', '--name', 'example', '--json'], { from: 'user' });
  expect(JSON.stringify([stdout.mock.calls, stderr.mock.calls])).not.toContain('private');
  return JSON.parse(stdout.mock.calls[0]?.[0] ?? '');
}

it.each([
  'https://user:private@example.org',
  'https://example.org/?private',
  'https://example.org/#private',
  'https://example.org/private',
  'private',
  '',
])('issues the key without a curl example for %j', async (url) => {
  const result = await create(url);
  expect(result.token).toBe('issued');
  expect(result).not.toHaveProperty('tryIt');
});

it.each([
  [undefined, 'http://localhost:3000'],
  ['https://EXAMPLE.org:443/', 'https://example.org'],
  ['http://localhost:8080/', 'http://localhost:8080'],
])('uses the origin for %j', async (url, origin) => {
  expect((await create(url)).tryIt).toBe(
    `curl -H "Authorization: Bearer $OCMGR_API_KEY" ${origin}/v1/members`,
  );
});
