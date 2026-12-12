import { describe, expect, it, vi } from 'vitest';
import { createCallbackVerifier } from '../src/mcp-callback.js';

describe('callback verification guidance', () => {
  it('explains a 200 response that does not echo the challenge, without reflecting its body', async () => {
    const post = vi.fn(async () => new Response('private callback response', { status: 200 }));
    const verify = createCallbackVerifier({ fetch: post, validate: async () => {} });
    const error = await verify(
      'workspace:caller',
      new URL('https://callback.example/'),
      `whsec_${Buffer.alloc(32).toString('base64')}`,
      'sub_test',
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: -32015,
      data: { reason: 'challenge_failed' },
      message: expect.stringContaining('successful JSON response containing the same challenge'),
    });
    expect(String(error)).not.toContain('private callback response');
    expect(post).toHaveBeenCalledOnce();
  });
});
