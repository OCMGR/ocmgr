/**
 * The hints, which are the half of the error contract written for a person at a
 * terminal: `classifyError` in `@ocmgr/engine` decides *what* went wrong and
 * `src/errors.ts` decides what to do about it.
 *
 * A filter is the case where one `kind` covers two unrelated mistakes, so it is
 * the case worth pinning.
 */
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { parseSegmentFilter } from '@ocmgr/core';
import {
  InboundPayloadError,
  KeysBehindError,
  parseConnectorConfig,
  ReportId,
  SegmentCycleError,
} from '@ocmgr/engine';
import { describe, expect, it } from 'vitest';
import { connectorByName } from '../src/connectors.js';
import { toCliError } from '../src/errors.js';

describe('toCliError', () => {
  it('says a port is taken rather than that Datum is broken', async () => {
    const first = createServer().listen(0, '127.0.0.1');
    await once(first, 'listening');
    const { port } = first.address() as AddressInfo;
    const second = createServer().listen(port, '127.0.0.1');
    const [busy] = await once(second, 'error');
    first.close();
    const error = toCliError(busy);
    expect(error.code).toBe('CONFIG');
    expect(error.message).toBe(
      `Could not listen on 127.0.0.1 port ${port}: another program is already using it.`,
    );
    expect(error.hint).toContain('choose another port');
  });

  /**
   * A workspace mid key-rebuild is an expected state, not an internal error.
   */
  it('says a workspace whose keys are being rebuilt is worth retrying, and when', () => {
    const error = toCliError(new KeysBehindError());
    expect(error.code).toBe('DATABASE');
    expect(error.exitCode).toBe(4);
    expect(error.hint).toContain('ocmgr jobs status');
    expect(error.hint).toContain('.keys.behind');
  });

  it('sends a bad --filter to `segments fields` and names the path', () => {
    const thrown = ((): unknown => {
      try {
        parseSegmentFilter({
          all: [{ field: 'contact.tags', op: 'contian', value: ['champion'] }],
        });
        return undefined;
      } catch (err) {
        return err;
      }
    })();
    const error = toCliError(thrown);
    expect(error.code).toBe('USAGE');
    expect(error.exitCode).toBe(2);
    // The coordinate the strict language exists to give, on the message itself.
    expect(error.message).toContain('all[0].op');
    expect(error.hint).toContain('ocmgr segments fields');
    expect(error.hint).toContain('path in the filter');
    // An invalid filter needs a filter hint, not a connector-setup hint.
    expect(error.hint).not.toContain('connection setup');
  });

  it('gives a segment that would contain itself the same filter hint', () => {
    const error = toCliError(new SegmentCycleError(['Champions', 'Champions']));
    expect(error.code).toBe('USAGE');
    expect(error.hint).toContain('ocmgr segments fields');
  });

  /*
   * `ocmgr export --out members.csv` run twice, or `sources push --file` with
   * a typo, concerns a path the caller named: USAGE (exit 2), not a bug to
   * report (exit 1).
   */
  it.each([
    ['ENOENT', 'open', 'does not exist'],
    ['EEXIST', 'open', 'already exists'],
    ['EACCES', 'mkdir', 'permissions'],
  ])('classifies a filesystem %s on a named path as USAGE', async (code, syscall, hint) => {
    const { open } = await import('node:fs/promises');
    const dir = await import('node:os').then((os) => os.tmpdir());
    const real = await open(`${dir}/ocmgr-${code}-missing/x.json`, 'r').catch((e: unknown) => e);
    const err =
      code === 'ENOENT'
        ? real
        : Object.assign(new Error(`${code}: refused, ${syscall} '/some/path'`), {
            code,
            syscall,
            path: '/some/path',
            errno: -1,
          });
    const error = toCliError(err);
    expect(error.code).toBe('USAGE');
    expect(error.exitCode).toBe(2);
    expect(error.hint).toContain(hint);
  });

  it('leaves a network error to the shared classifier', () => {
    const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
      code: 'ECONNREFUSED',
      syscall: 'connect',
      address: '127.0.0.1',
      port: 1,
    });
    expect(toCliError(err).code).not.toBe('USAGE');
  });

  const thrownBy = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (err) {
      return err;
    }
    throw new Error('expected a throw');
  };

  it('sends a --config the connector refused to its setup descriptor', () => {
    const github = connectorByName('github');
    const error = toCliError(thrownBy(() => parseConnectorConfig(github, { org: 42 })));
    expect(error.code).toBe('USAGE');
    expect(error.hint).toContain('ocmgr connection setup');
  });

  /*
   * An invalid report id needs an argument hint, not a connector's
   * setup descriptor.
   */
  it('gives every other invalid input a hint about the arguments, not about connectors', () => {
    for (const thrown of [
      thrownBy(() => ReportId.parse({ id: 'not-a-uuid' })),
      new InboundPayloadError('payload is not JSON'),
    ]) {
      const error = toCliError(thrown);
      expect(error.code).toBe('USAGE');
      expect(error.hint).toContain('--help');
      expect(error.hint).not.toContain('connection setup');
    }
  });

  /*
   * An unchecked id can reach a uuid column as a bound parameter. Postgres
   * refuses the cast, but the caller needs USAGE rather than a DATABASE hint
   * telling them to check DATABASE_URL.
   */
  it('reports a uuid cast failure as the caller’s typo, without the SQL', () => {
    // What Postgres sends when a *bound parameter* is not a uuid.
    const cast = Object.assign(new Error('invalid input syntax for type uuid: "not-an-id"'), {
      code: '22P02',
      where: "unnamed portal parameter $1 = '...'",
    });
    const thrown = new Error(
      'Failed query: select "id" from "connections" where "id" = $1\nparams: not-an-id',
      { cause: cast },
    );
    const error = toCliError(thrown);
    expect(error.code).toBe('USAGE');
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain('invalid input syntax for type uuid: "not-an-id"');
    expect(error.message).not.toContain('Failed query');

    // Any other SQLSTATE is still the database's.
    const other = Object.assign(new Error('invalid input syntax for type integer: "x"'), {
      code: '22P02',
    });
    expect(toCliError(new Error('Failed query', { cause: other })).code).toBe('DATABASE');
  });

  /*
   * A 22P02 on stored uuid data is not a caller typo that an argument can
   * fix. A bound parameter is named in the error's `where`; a stored value
   * is not, and stays the database's.
   */
  it('leaves a uuid cast of stored data to the database', () => {
    const stored = Object.assign(new Error('invalid input syntax for type uuid: "legacy"'), {
      code: '22P02',
    });
    expect(toCliError(new Error('Failed query', { cause: stored })).code).toBe('DATABASE');
  });

  /*
   * `spawn pg_dump ENOENT` carries `code`, `syscall` and `path`, but means a
   * program is missing from the operator's environment, not a mistyped path.
   */
  it('says a spawned program is missing rather than blaming a path', async () => {
    const { spawn } = await import('node:child_process');
    const err = await new Promise<unknown>((resolve) => {
      const child = spawn('ocmgr-no-such-program-for-a-test', ['--version']);
      child.on('error', resolve);
    });
    const error = toCliError(err);
    expect(error.code).toBe('CONFIG');
    expect(error.message).toContain('ocmgr-no-such-program-for-a-test was not found');
    expect(error.hint).toContain('PATH');
    expect(error.hint).not.toContain('Check the path');
  });

  it('still reads a path error from a call that opens a named path', () => {
    const err = Object.assign(new Error("ENOENT: no such file or directory, scandir '/x'"), {
      code: 'ENOENT',
      syscall: 'scandir',
      path: '/x',
    });
    expect(toCliError(err).code).toBe('USAGE');
  });
});

it('translates shared MCP guidance for terminal users', async () => {
  const { CliError } = await import('../src/errors.js');
  const err = toCliError(
    new CliError(
      'CONFIG',
      'Call verify_connection',
      'Use list_connections and describe_connector with kind piece:salesforce; connect_connection with scopes: "sinks".',
    ),
  );
  expect(err.message).toContain('ocmgr connection verify <id>');
  expect(err.hint).toContain('ocmgr connection list');
  expect(err.hint).toContain('--for sinks');
  expect(err.hint).not.toContain('describe_connector');
});
it('preserves MCP not-found errors instead of classifying them as internal', async () => {
  const { ToolAccessError } = await import('@ocmgr/mcp');
  const err = toCliError(new ToolAccessError('NOT_FOUND', 'Event context is unavailable.'));
  expect(err.exitCode).toBe(3);
  expect(err.hint).toContain('ocmgr events list');
});
it('describes erasure inputs without API field names or regexes', async () => {
  const { z } = await import('zod');
  const parsed = z
    .object({ member_id: z.uuid(), scope_version: z.string().regex(/^[a-f0-9]{64}$/) })
    .safeParse({ member_id: 'partial', scope_version: 'deadbeef' });
  if (parsed.success) throw new Error('expected invalid input');
  const err = toCliError(parsed.error);
  expect(err.message).toContain('--scope-version');
  expect(err.message).toContain('full UUID');
  expect(err.message).not.toContain('regex');
  expect(err.message).not.toContain('member_id');
});
it('names report flags for missing parameters and pin limits', async () => {
  const { AnalyticsQueryError } = await import('@ocmgr/engine');
  expect(toCliError(new AnalyticsQueryError('Missing parameter 1')).hint).toContain(
    '--params \'{"1":null}\'',
  );
  expect(
    toCliError(
      new AnalyticsQueryError(
        'Home allows at most six pinned reports',
        'Unpin one of the six first (pinned: false), then pin this one.',
      ),
    ).hint,
  ).toContain('ocmgr reports update <id> --unpin');
});
