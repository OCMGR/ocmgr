import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { Output } from '../src/output.js';

// Drive the entry point with a staged command so cleanup is visible on the other pipe.
function pipe(stream: 'stdout' | 'stderr' | 'export', fail = false) {
  const script = `
    import { registrations } from './registrations.ts';
    import { withOutput } from './commands/shared.ts';
    import { CliError } from './errors.ts';
    import { writeExportOutput } from './commands/export-output.ts';
    const status = process.${stream === 'stderr' ? 'stdout' : 'stderr'};
    const data = 'x'.repeat(1024 * 1024);
    async function* chunks() {
      try {
        yield { text: data, rows: 1 };
        status.write('next page\\n');
      } finally {
        status.write('iterator closed\\n');
      }
    }
    registrations.registerLabels = async () => program => {
      program.command('segments').command('fields').action(withOutput(async out => {
        try {
          if ('${stream}' === 'export') {
            await writeExportOutput(chunks(), out, {});
            return;
          }
          for (let i = 0; i < 2; i++) {
            out.${stream === 'stderr' ? 'note' : 'result'}(data);
            await new Promise(resolve => setImmediate(resolve));
            status.write('batch finished\\n');
          }
          if (${fail}) throw new CliError('USAGE', 'failed');
        } finally {
          status.write('closed\\n');
        }
      }));
    };
    await import('./bin.ts');
  `;
  return spawnSync(
    'bash',
    [
      '-c',
      `exec 3>&1; set -o pipefail; "$0" --import tsx --input-type=module -e "$1" bin.ts segments fields ${stream === 'stderr' ? '2>&1 >&3' : ''} | head -c 1 >/dev/null`,
      process.execPath,
      script,
    ],
    {
      cwd: fileURLToPath(new URL('../src/', import.meta.url)),
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 120000,
    },
  );
}

it.each([false, true])('finishes both batches with closed stderr (failure=%s)', (fail) => {
  const result = pipe('stderr', fail);
  expect(result.status, result.stderr).toBe(fail ? 2 : 0);
  expect(result.stdout).toBe('batch finished\nbatch finished\nclosed\n');
});

it('keeps the command failure and closes handles after losing stdout', () => {
  const result = pipe('stdout', true);
  expect(result.status, result.stderr).toBe(2);
  expect(result.stderr).toBe('batch finished\nbatch finished\nclosed\nerror (USAGE): failed\n');
});

it('closes a backpressured export without fetching another page', () => {
  const result = pipe('export');
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe('iterator closed\nclosed\n');
});

it('surfaces other export write failures', async () => {
  const failure = Object.assign(new Error('write failed'), { code: 'EIO' });
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((_data, callback: unknown) => {
    if (typeof callback === 'function') callback(failure);
    return false;
  });
  try {
    await expect(new Output(false).rawAsync('data')).rejects.toBe(failure);
  } finally {
    write.mockRestore();
  }
});

it('closes MCP when the reader leaves mid-response with stdin still open', async () => {
  const script = `
    import assert from 'node:assert/strict';
    import pg from 'pg';
    import { registrations } from './registrations.ts';
    import { startStdioServer } from '../../mcp/src/stdio.ts';
    pg.Pool.prototype.connect = async () => { throw new Error('offline'); };
    registrations.registerMcp = async () => program => {
      program.command('mcp').action(async () => {
        const errors = process.stdout.listeners('error');
        const drains = process.stdout.listeners('drain');
        const server = await startStdioServer({
          env: { DATABASE_URL: 'unused', OCMGR_WORKSPACE: '00000000-0000-4000-8000-000000000001' },
          createRelabel: () => ({ close: async () => process.stderr.write('closed\\n') }),
        });
        setTimeout(() => { throw new Error('still serving'); }, 5000).unref();
        await server.closed;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(process.stdin.readableEnded, false);
        assert.deepEqual(process.stdout.listeners('error'), errors);
        assert.deepEqual(process.stdout.listeners('drain'), drains);
      });
    };
    await import('./bin.ts');
  `;
  const child = spawn(
    'bash',
    [
      '-c',
      'set -o pipefail; "$0" --import tsx --input-type=module -e "$1" bin.ts mcp | head -c 1 >/dev/null',
      process.execPath,
      script,
    ],
    {
      cwd: fileURLToPath(new URL('../src/', import.meta.url)),
      env: { ...process.env, LC_ALL: 'C', OCMGR_WORKSPACE: '' },
    },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  // Echo a request id larger than the pipe buffer.
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: 'x'.repeat(1024 * 1024) })}\n`,
  );
  const [status] = await once(child, 'close');
  expect(status, stderr).toBe(0);
  expect(stderr).toContain('closed\n');
});
