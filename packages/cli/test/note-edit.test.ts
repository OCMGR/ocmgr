import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { noteResponseError, registerNotes } from '../src/commands/notes.js';

vi.mock('node:fs/promises', () => ({ readFile: vi.fn(async () => 'session=private-value') }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.exitCode = 0;
});
function program() {
  const p = new Command()
    .exitOverride()
    .option('--json')
    .option('--workspace <id>')
    .option('--dry-run');
  p.command('segments');
  registerNotes(p);
  return p;
}
it('uses authenticated REST with a workspace precondition and dry run, never prints the cookie', async () => {
  const fetch = vi.fn(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(
        JSON.stringify({ note_id: '11111111-1111-4111-8111-111111111111', deleted: true }),
        { status: 200 },
      ),
  );
  vi.stubGlobal('fetch', fetch);
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  await program().parseAsync(
    [
      'notes',
      'delete',
      '11111111-1111-4111-8111-111111111111',
      '--url',
      'https://community.example',
      '--session-cookie-file',
      'cookie',
      '--workspace',
      '22222222-2222-4222-8222-222222222222',
      '--dry-run',
      '--json',
    ],
    { from: 'user' },
  );
  expect(String(fetch.mock.calls[0]?.[0])).toContain('dry_run=true');
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({
    method: 'DELETE',
    redirect: 'error',
    headers: {
      cookie: 'session=private-value',
      'x-ocmgr-workspace': '22222222-2222-4222-8222-222222222222',
    },
  });
  expect(JSON.stringify(stdout.mock.calls)).toContain('deleted');
  expect(JSON.stringify([...stdout.mock.calls, ...stderr.mock.calls])).not.toContain(
    'private-value',
  );
});
it('preserves FORBIDDEN and refuses to send a session over public HTTP', async () => {
  const fetch = vi.fn(
    async (_input: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Only the author' } }), {
        status: 403,
      }),
  );
  vi.stubGlobal('fetch', fetch);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const args = [
    'notes',
    'update',
    '11111111-1111-4111-8111-111111111111',
    '--body',
    'Edited',
    '--session-cookie-file',
    'cookie',
    '--workspace',
    '22222222-2222-4222-8222-222222222222',
    '--json',
  ];
  await program().parseAsync([...args, '--url', 'https://community.example'], { from: 'user' });
  expect(JSON.stringify(stderr.mock.calls)).toContain('FORBIDDEN');
  expect(process.exitCode).toBe(2);
  await program().parseAsync([...args, '--url', 'http://community.example'], { from: 'user' });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('maps every refusal to the exit code it means, whatever body came with it', () => {
  const json = (code: string, message: string) => JSON.stringify({ error: { code, message } });
  expect(noteResponseError(404, json('NOT_FOUND', 'No such note')).code).toBe('NOT_FOUND');
  expect(noteResponseError(404, '<html>Not Found</html>')).toMatchObject({
    code: 'NOT_FOUND',
    message: 'note request refused with HTTP 404',
  });
  expect(noteResponseError(409, json('CONFLICT', 'erased')).code).toBe('CONFLICT');
  expect(noteResponseError(400, json('USAGE', 'body: too long')).code).toBe('USAGE');
  expect(noteResponseError(401, '').code).toBe('FORBIDDEN');
  expect(noteResponseError(401, '').hint).toContain('--session-cookie-file');
  // The instance failing, or limiting: worth a retry, not a mistake in the call.
  expect(noteResponseError(500, json('INTERNAL', 'boom')).code).toBe('CONNECTOR');
  expect(noteResponseError(502, 'Bad Gateway').code).toBe('CONNECTOR');
  expect(noteResponseError(429, json('RATE_LIMITED', 'slow down')).code).toBe('CONNECTOR');
  expect(noteResponseError(404, '').exitCode).toBe(3);
});
it('answers a non-JSON error page with the status it came with, not an internal error', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('<html>gateway timeout</html>', { status: 504 })),
  );
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  await program().parseAsync(
    [
      'notes',
      'delete',
      '11111111-1111-4111-8111-111111111111',
      '--url',
      'https://community.example',
      '--session-cookie-file',
      'cookie',
      '--workspace',
      '22222222-2222-4222-8222-222222222222',
      '--json',
    ],
    { from: 'user' },
  );
  expect(JSON.stringify(stderr.mock.calls)).toContain('CONNECTOR');
  expect(process.exitCode).toBe(5);
});

it.each([
  { operation: 'delete', status: 200, code: 'CONNECTOR', exit: 5, aborted: false },
  { operation: 'update', status: 200, code: 'CONNECTOR', exit: 5, aborted: true },
  { operation: 'delete', status: 403, code: 'FORBIDDEN', exit: 2, aborted: false },
  { operation: 'update', status: 429, code: 'CONNECTOR', exit: 5, aborted: false },
])('classifies an interrupted $status $operation response body', async (test) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(
                test.aborted
                  ? new DOMException('The operation was aborted.', 'AbortError')
                  : new TypeError('terminated'),
              );
            },
          }),
          { status: test.status },
        ),
    ),
  );
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  await program().parseAsync(
    [
      'notes',
      test.operation,
      '11111111-1111-4111-8111-111111111111',
      ...(test.operation === 'update' ? ['--body', 'Edited'] : []),
      '--url',
      'https://community.example',
      '--session-cookie-file',
      'cookie',
      '--workspace',
      '22222222-2222-4222-8222-222222222222',
      '--json',
    ],
    { from: 'user' },
  );
  expect(stdout).not.toHaveBeenCalled();
  expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toMatchObject({
    error: { code: test.code },
  });
  expect(process.exitCode).toBe(test.exit);
  expect(JSON.stringify(stderr.mock.calls)).not.toContain('private-value');
});
