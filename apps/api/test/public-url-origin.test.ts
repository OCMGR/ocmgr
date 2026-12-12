import { createAuth, publicUrlProblem } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { expect, it } from 'vitest';
import { EnvSchema } from '../../../packages/cli/src/doctor/env.js';
import { createApp } from '../src/app.js';

const decorated = [
  'https://ocmgr.example?region=eu',
  'https://ocmgr.example#app',
  'https://ocmgr.example?',
  'https://ocmgr.example#',
  'https://operator:private-password@ocmgr.example',
  ' https://ocmgr.example ',
  'https://ocmgr.example/hidden/..',
  'https://ocmgr.example\\',
  'https://ocmgr.\nexample',
  'https://ocmgr.example\u0000',
  'https://ocmgr.example\u0001',
  'https://ocmgr.example\u001f',
];

it.each(decorated)(
  'refuses a configured non-origin before publishing MCP metadata: %s',
  (publicUrl) => {
    // Validate before doctor probes the address and independently at server startup.
    expect(
      EnvSchema.pick({ OCMGR_PUBLIC_URL: true }).safeParse({ OCMGR_PUBLIC_URL: publicUrl }).success,
    ).toBe(false);
    const problem = publicUrlProblem(publicUrl);
    expect(problem).toContain('OCMGR_PUBLIC_URL');
    expect(problem).not.toContain('private-password');
    expect(problem).not.toContain(publicUrl);
    expect(() => createApp({ db: {} as TenantDb, publicUrl })).toThrow(problem as string);
    expect(() =>
      createAuth({
        databaseUrl: 'postgres://unused',
        secret: 'test-secret',
        publicUrl,
        createWorkspace: async () => ({ id: 'unused' }),
      }),
    ).toThrow(problem as string);
  },
);

it.each([
  'https://ocmgr.example',
  'https://ocmgr.example/',
  'HTTPS://OCMGR.example',
  'https://bücher.example',
  'https://ocmgr.example:443',
  'https://[2001:db8::1]:8443',
  'http://internal.example:3000',
  'http://[::1]:3000',
])('publishes usable MCP metadata for a bare origin: %s', async (publicUrl) => {
  const app = createApp({ db: {} as TenantDb, publicUrl });
  const workspace = '6f4a1c2e-0000-4000-8000-00000000009b';
  const response = await app.request(`/.well-known/oauth-protected-resource/mcp/${workspace}`);
  expect(response.status).toBe(200);
  const metadata = (await response.json()) as { resource: string };
  const resource = new URL(metadata.resource);
  expect(resource.origin).toBe(new URL(publicUrl).origin);
  expect(resource.pathname).toBe(`/mcp/${workspace}`);
  expect(resource.search).toBe('');
  expect(resource.hash).toBe('');
  if (publicUrl === 'http://internal.example:3000')
    expect(publicUrlProblem(publicUrl)).toContain('https');
  else expect(publicUrlProblem(publicUrl)).toBeNull();
});
