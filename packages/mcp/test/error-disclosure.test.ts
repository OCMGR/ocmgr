import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PartialRecipientMintError, RequestRefusedError } from '@ocmgr/engine';
import { describe, expect, it } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { publicError } from '../src/public-error.js';
import { createMcpServer, type ErrorDisclosure, renderError } from '../src/server.js';

const SECRET = 'insert into notes values ($1) -- params: ["hunter2"]';

/** Enough of a context for tools that refuse, or fail in `run`, before any query. */
function fakeContext(): ToolContext {
  return {
    workspaceId: '00000000-0000-4000-8000-000000000001',
    writeEnabled: true,
    adminEnabled: true,
    actor: { type: 'system', id: 'test' },
    run: async () => {
      throw new Error(SECRET);
    },
  } as unknown as ToolContext;
}

async function call(
  disclosure: ErrorDisclosure,
  name: string,
  args: Record<string, unknown>,
  onToolFailure?: (tool: string, error: unknown) => void,
) {
  const server = createMcpServer(fakeContext(), {
    errorDisclosure: disclosure,
    ...(onToolFailure ? { onToolFailure } : {}),
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    return { isError: result.isError, text: content.map((c) => c.text).join('\n') };
  } finally {
    await client.close();
    await server.close();
  }
}

describe('tool failure disclosure', () => {
  it.each(['22P02', '23503', '23505'])('withholds the local driver hint for %s', (code) => {
    const error = Object.assign(new Error(SECRET), { code, hint: SECRET });
    expect(renderError(error)).not.toHaveProperty('hint');
  });

  it('keeps the input guidance for an unencodable value', () => {
    const error = Object.assign(new Error(SECRET), { code: '22021', hint: SECRET });
    expect(renderError(error).hint).toBe('Remove that character and send the request again.');
  });

  it.each([
    [new Error(SECRET), 'INTERNAL'],
    [Object.assign(new Error(SECRET), { code: '08006' }), 'DATABASE'],
  ])('returns the confirmed mint receipt while hiding the underlying failure', (failure, code) => {
    const batchId = '00000000-0000-4000-8000-000000000002';
    const result = publicError(new PartialRecipientMintError(failure, batchId, 1000, 1001));
    expect(result).toMatchObject({
      code,
      message: expect.stringContaining(`${batchId} stopped with 1000 of 1001`),
      hint: expect.stringContaining('tracked_link.recipients_committed'),
      details: { batchId, confirmed: 1000, requested: 1001 },
    });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it.each([
    [
      'a lost session drizzle reports as a failed rollback',
      new Error(SECRET, {
        cause: new Error('Client has encountered a connection error and is not queryable'),
      }),
    ],
    ['an administrator shutdown', Object.assign(new Error(SECRET), { code: '57P01' })],
    ['a write after failover', Object.assign(new Error(SECRET), { code: '25006' })],
  ])('tells a remote caller when to retry %s, and nothing else', (_name, failure) => {
    const result = publicError(failure);
    expect(result).toEqual({
      kind: 'database_unreachable',
      code: 'DATABASE',
      message: 'The database request failed. Retry shortly or contact the instance operator.',
      details: { retryAfterSeconds: 5 },
    });
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('gives no retry delay to a database failure waiting cannot fix', () => {
    expect(publicError(Object.assign(new Error(SECRET), { code: '42P01' }))).not.toHaveProperty(
      'details',
    );
  });

  it('keeps a refusal OCMGR wrote on every surface', async () => {
    expect(publicError(new RequestRefusedError('CONFIG', 'Set OCMGR_PUBLIC_URL first.'))).toEqual({
      kind: 'invalid_input',
      code: 'CONFIG',
      message: 'Set OCMGR_PUBLIC_URL first.',
    });
    const refused = await call('public', 'bulk_unmerge', { filter: {}, reason: 'test' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^USAGE: bulk_unmerge needs at least one filter/);
  });

  it('hides an unclassified failure remotely and shows it to the local operator', async () => {
    const seen: string[] = [];
    const remote = await call('public', 'list_tags', {}, (tool, error) =>
      seen.push(`${tool}:${error instanceof Error ? error.constructor.name : ''}`),
    );
    expect(remote.text).toMatch(/^INTERNAL: /);
    // The hosted server still hears about the bug it will not describe.
    expect(seen).toEqual(['list_tags:Error']);
    expect(remote.text).not.toContain('hunter2');
    const local = await call('local', 'list_tags', {});
    expect(local.text).toContain('hunter2');
  });
});
