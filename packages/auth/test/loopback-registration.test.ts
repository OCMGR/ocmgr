import { describe, expect, it } from 'vitest';
import { defaultLoopbackApplicationType } from '../src/mcp.js';

describe('public desktop registration', () => {
  it.each([
    'http://127.0.0.1:4321/callback',
    'http://localhost:9876/callback',
    'http://[::1]:5432/callback',
  ])('infers native for %s without application_type', (uri) => {
    const body: Record<string, unknown> = {
      token_endpoint_auth_method: 'none',
      redirect_uris: [uri],
    };
    defaultLoopbackApplicationType(body);
    expect(body.application_type).toBe('native');
  });
  it.each([
    { redirect_uris: ['http://127.0.0.1:1234/callback'], application_type: 'web' },
    { redirect_uris: ['http://localhost.evil.example/callback'] },
    { redirect_uris: ['http://192.168.1.2/callback'] },
    { redirect_uris: ['http://127.0.0.1:1234/callback', 'http://example.com/callback'] },
    { redirect_uris: ['http://user:pass@127.0.0.1/callback'] },
    { redirect_uris: ['http://127.0.0.1/callback#fragment'] },
    { redirect_uris: ['https://127.0.0.1/callback'] },
    { redirect_uris: [] },
    {
      redirect_uris: ['http://127.0.0.1/callback'],
      token_endpoint_auth_method: 'client_secret_post',
    },
  ])('retains provider validation for $redirect_uris', (input) => {
    const body = { token_endpoint_auth_method: 'none', ...input };
    const before = structuredClone(body);
    defaultLoopbackApplicationType(body);
    expect(body).toEqual(before);
  });
});
