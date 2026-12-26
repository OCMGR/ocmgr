import { MemberErasedError } from '@ocmgr/engine';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { queueDeferredSegments } from '../src/commands/labels.js';
import { withOutput } from '../src/commands/shared.js';
import { toCliError } from '../src/errors.js';
import { Output } from '../src/output.js';
import { submitSegmentRefresh } from '../src/worker.js';

vi.mock('../src/context.js', () => ({
  requireWorkspace: () => 'workspace',
  openHandles: () => ({
    close: async () => {},
    db: {
      tenant: async () => {
        throw new Error('Failed query: insert into audit_events\nparams: private', {
          cause: Object.assign(new Error('permission denied for table audit_events'), {
            code: '42501',
          }),
        });
      },
    },
  }),
  databaseUrl: () => 'unused',
}));
vi.mock('../src/worker.js', () => ({ submitSegmentRefresh: vi.fn() }));

it('reports a failed refusal audit without printing the statement or parameters', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const previous = process.exitCode;
  try {
    await withOutput(async () => {
      throw new MemberErasedError('member', '2026-06-01');
    })({}, new Command('write'));
    expect(process.exitCode).toBe(6);
    const output = stderr.mock.calls.map(([text]) => text).join('');
    expect(output).toContain('permission denied for table audit_events');
    expect(output).not.toMatch(/Failed query|private/);
  } finally {
    process.exitCode = previous;
    stderr.mockRestore();
  }
});

it('keeps the hourly sweep warning without printing the failed statement', async () => {
  const stderr = vi.fn();
  const cause = Object.assign(new Error('permission denied for table jobs'), { code: '42501' });
  vi.mocked(submitSegmentRefresh).mockRejectedValueOnce(
    new Error('Failed query: insert into jobs\nparams: private', { cause }),
  );
  await queueDeferredSegments(new Output(false, { stdout: vi.fn(), stderr }), 'workspace');
  expect(stderr).toHaveBeenCalledWith(
    'warning: could not queue a segment refresh (permission denied for table jobs); the hourly sweep will walk it.\n',
  );
});

it('stops looking for a uuid cast when a database error is its own cause', () => {
  const error = Object.assign(new Error('connection lost'), { code: '08006' });
  let reads = 0;
  Object.defineProperty(error, 'cause', {
    get() {
      // A regression should fail the test without hanging the worker.
      if (++reads > 100) throw new Error('unbounded cause walk');
      return error;
    },
  });
  expect(toCliError(error).code).toBe('DATABASE');
});
