/**
 * The client bounds api.github.com bodies with the shared reader and a
 * 64 MiB limit, then hands Octokit one buffer for its unbounded body read.
 */
import { expect, it, vi } from 'vitest';
import { GITHUB_MAX_RESPONSE_BYTES, GitHubClient } from '../src/client.js';

const json = { headers: { 'content-type': 'application/json; charset=utf-8' } };

it('reads a fragmented body into one response', async () => {
  const text = JSON.stringify({ login: 'octocat', bio: 'x'.repeat(10_000) });
  let offset = 0;
  const client = new GitHubClient({
    token: 'fixture',
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (offset === text.length) c.close();
            else c.enqueue(Uint8Array.of(text.charCodeAt(offset++)));
          },
        }),
        json,
      ),
  });
  const { data } = await client.request<{ login: string; bio: string }>('GET /user');
  expect(data.login).toBe('octocat');
  expect(data.bio).toHaveLength(10_000);
});

/** A JSON object padded to `mib` MiB, streamed 1 MiB at a time. */
function padded(mib: number, state: { pulled: number; cancelled: boolean }) {
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        state.pulled += 1;
        if (state.pulled === 1) c.enqueue(new TextEncoder().encode('{"login":"octocat","pad":"'));
        else if (state.pulled > mib + 1) {
          c.enqueue(new TextEncoder().encode('"}'));
          c.close();
        } else c.enqueue(new Uint8Array(1024 * 1024).fill(0x61));
      },
      cancel() {
        state.cancelled = true;
      },
    }),
    json,
  );
}

/*
 * Large REST pages share this client, so its response ceiling must allow
 * more than the shared reader's default.
 */
it('reads a page past the shared 8 MiB provider default', async () => {
  const state = { pulled: 0, cancelled: false };
  const client = new GitHubClient({ token: 'fixture', fetch: async () => padded(12, state) });
  const { data } = await client.request<{ login: string; pad: string }>('POST /graphql');
  expect(data.login).toBe('octocat');
  expect(data.pad).toHaveLength(12 * 1024 * 1024);
});

it('refuses a body over its bound, stops reading it and does not retry it', async () => {
  const mib = GITHUB_MAX_RESPONSE_BYTES / (1024 * 1024);
  const state = { pulled: 0, cancelled: false };
  const sleep = vi.fn(async () => {});
  const fetcher = vi.fn(async () => padded(mib + 8, state));
  const client = new GitHubClient({ token: 'fixture', fetch: fetcher, sleep });
  await expect(client.request('GET /user')).rejects.toThrow('byte limit');
  expect(state.pulled).toBeLessThan(mib + 8);
  expect(state.cancelled).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(sleep).not.toHaveBeenCalled();
});
