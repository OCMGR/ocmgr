import { configureEgress } from '@ocmgr/egress';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpOAuthFetch } from '../src/mcp.js';

afterEach(() => {
  configureEgress('allow');
  vi.restoreAllMocks();
});

describe('MCP OAuth transport policy', () => {
  it('denies private metadata and token endpoints before an injected transport runs', async () => {
    configureEgress('deny');
    const native = vi.fn<typeof fetch>(async () => Response.json({}));
    const request = mcpOAuthFetch(native);
    await expect(request('http://127.0.0.1/.well-known/oauth-protected-resource')).rejects.toThrow(
      'Private or unresolved egress destination denied',
    );
    await expect(request('https://10.0.0.1/token', { method: 'POST' })).rejects.toThrow(
      'Private or unresolved egress destination denied',
    );
    expect(native).not.toHaveBeenCalled();
  });

  it('resolves the policy per request, after the wrapper was constructed', async () => {
    configureEgress('allow');
    const native = vi.fn<typeof fetch>(async () => Response.json({}));
    const request = mcpOAuthFetch(native);
    await request('http://127.0.0.1/metadata');
    configureEgress('deny');
    await expect(request('http://127.0.0.1/token')).rejects.toThrow();
    expect(native).toHaveBeenCalledTimes(1);
  });

  it('pins public destinations and refuses redirects at the native boundary', async () => {
    configureEgress('deny');
    const native = vi.fn<typeof fetch>(async () => Response.json({ token: 'fixture' }));
    const response = await mcpOAuthFetch(native)('https://8.8.8.8/token', {
      method: 'POST',
      redirect: 'follow',
    });
    expect(await response.json()).toEqual({ token: 'fixture' });
    expect(native.mock.calls[0]?.[1]).toMatchObject({
      redirect: 'error',
      dispatcher: expect.objectContaining({ dispatch: expect.any(Function) }),
    });
  });

  it('uses the policy transport by default, without invoking raw global fetch', async () => {
    configureEgress('deny');
    const raw = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('raw fetch bypass'));
    await expect(mcpOAuthFetch()('http://127.0.0.1/token')).rejects.toThrow(
      'Private or unresolved egress destination denied',
    );
    expect(raw).not.toHaveBeenCalled();
  });
});
