import type { TenantTx } from '@ocmgr/db';
import { PieceInstallError } from '@ocmgr/pieces-host';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConnectorError, classifyError } from '../src/errors.js';
import { createGatewayServer, updateGatewayServer } from '../src/gateway.js';

/** What drizzle throws: the statement and its parameters, with Postgres' error as the cause. */
function failedQuery(cause: Record<string, unknown>, message: string) {
  return new Error('Failed query: insert into "t" values ($1)\nparams: ada@example.com', {
    cause: Object.assign(new Error(message), cause),
  });
}

describe('classifyError', () => {
  it('names the choices when a value matches no branch of a tagged union', () => {
    const input = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('a') }),
      z.object({ kind: z.literal('b') }),
    ]);
    const { message } = classifyError(input.safeParse({ kind: 'c' }).error);
    expect(message).toMatch(/^invalid input: kind: .+/);
  });

  it('names the field a union is in when no branch accepts it', () => {
    const input = z.object({ topics: z.union([z.literal('*'), z.array(z.string())]) });
    const { message } = classifyError(input.safeParse({ topics: 'a' }).error);
    expect(message).toMatch(/^invalid input: topics: /);
    expect(message).not.toContain('(root)');
  });

  it('says a value is taken without the statement when Postgres withholds the detail', () => {
    const error = failedQuery(
      { code: '23505', table: 'things', constraint: 'things_name_idx' },
      'duplicate key value violates unique constraint "things_name_idx"',
    );
    expect(classifyError(error)).toMatchObject({
      code: 'CONFLICT',
      message: 'the same value already exists in things (things_name_idx)',
    });
  });

  it.each([
    [{ code: '42P01' }, 'DATABASE', 'relation "jobs" does not exist'],
    [{ code: '42501' }, 'DATABASE', 'permission denied for table jobs'],
    [{ code: '57P01' }, 'DATABASE', 'terminating connection'],
    [{ code: '40001' }, 'DATABASE', 'could not serialize access'],
    [{ code: 'ECONNREFUSED' }, 'DATABASE', 'connect ECONNREFUSED'],
    [{}, 'INTERNAL', 'the driver gave up'],
  ])('reports what the database said, not the parameters (%j)', (cause, code, said) => {
    const result = classifyError(failedQuery(cause, said));
    expect(result).toMatchObject({ code, message: said });
  });

  it('calls a failed npm install a connector failure, with npm’s own code', () => {
    expect(classifyError(new PieceInstallError('postgres', 'E403'))).toMatchObject({
      code: 'CONNECTOR',
      message: 'npm could not install postgres (E403)',
      hint: expect.stringContaining('registry.npmjs.org'),
    });
  });

  it('keeps the caller’s own unique key and value', () => {
    const error = failedQuery(
      { code: '23505', table: 'things', detail: 'Key (name)=(example) already exists.' },
      'duplicate',
    );
    expect(classifyError(error)).toMatchObject({
      kind: 'unique_violation',
      message: 'name "example" already exists in things',
      details: { columns: 'name', value: 'example', table: 'things' },
    });
  });

  it('finds the driver through nested and prefixed statements and plain causes', () => {
    const driver = { code: '40001', message: 'could not serialize access' };
    const statement = 'Failed query: update jobs\nparams: private';
    const nested = new Error(statement, { cause: driver });
    for (const error of [
      nested,
      new Error(statement, { cause: nested }),
      new Error(`saving: ${statement}`, { cause: driver }),
    ]) {
      expect(classifyError(error)).toEqual({
        kind: 'database_unreachable',
        code: 'DATABASE',
        message: driver.message,
        details: { pgCode: '40001', retryAfterSeconds: 5 },
      });
    }
  });

  it('discards statements even without a usable cause', () => {
    const statement = 'Failed query: select secret\nparams: private';
    const cycle = new Error(statement);
    cycle.cause = cycle;
    for (const error of [
      cycle,
      statement,
      new AggregateError([], statement),
      new Error(statement, { cause: {} }),
    ]) {
      const result = classifyError(error);
      expect(result.code).toBe('INTERNAL');
      expect(result.message).not.toMatch(/Failed query|secret|private/);
    }
  });

  it.each(['22P02', '22003', '23502', '23503', '23514'])(
    'withholds stored values and driver hints for %s',
    (code) => {
      const message = 'invalid input syntax for type integer: "ada@example.test"';
      const pg = { code, hint: 'private hint', detail: 'private row' };
      for (const error of [failedQuery(pg, message), Object.assign(new Error(message), pg)]) {
        const result = classifyError(error);
        expect(result).toMatchObject({
          code: 'DATABASE',
          kind: 'database_unreachable',
          details: { pgCode: code },
        });
        expect(result.message).toContain(code);
        expect(JSON.stringify(result)).not.toMatch(/ada@|private|Failed query/);
      }
    },
  );

  it.each(['23001', '22003'])('keeps a provider refusal with code %s', (code) => {
    const cause = Object.assign(new Error('subscription suspended'), { code });
    expect(classifyError(new ConnectorError('github', 'verify', cause))).toMatchObject({
      code: 'CONNECTOR',
      message: 'github verify failed: subscription suspended',
    });
  });

  it('withholds a Postgres error from a connector without a query wrapper', () => {
    const cause = Object.assign(new Error('private'), {
      code: '23001',
      severity: 'ERROR',
      routine: 'ri_ReportViolation',
    });
    expect(classifyError(new ConnectorError('github', 'verify', cause)).message).toBe(
      'A database constraint was violated (23001).',
    );
  });

  it('preserves connector context without the query or stored value', () => {
    const cause = failedQuery({ code: '22P02' }, 'bad value "private"');
    const result = classifyError(new ConnectorError('github', 'backfill', cause));
    expect(result).toMatchObject({
      kind: 'connector_failed',
      code: 'CONNECTOR',
      details: { connector: 'github', stage: 'backfill' },
    });
    expect(result.message).not.toMatch(/Failed query|ada@|private/);
  });

  it.each(['create', 'update'])('names the conflicting gateway slug on %s', async (operation) => {
    const id = '7f74028a-35c2-45d4-843f-1dd784d72120';
    const actor = { type: 'operator' } as const;
    const constraint = 'gateway_servers_live_slug_idx';
    const fail = async () => {
      throw failedQuery({ code: '23505', table: 'gateway_servers', constraint }, 'duplicate');
    };
    const tx = {
      insert: () => ({ values: fail }),
      select: () => ({
        from: () => ({ where: () => ({ for: async () => [{ id, kind: 'mcp' }] }) }),
      }),
      update: () => ({ set: () => ({ where: fail }) }),
    } as unknown as TenantTx;
    const saved =
      operation === 'create'
        ? createGatewayServer(
            tx,
            { slug: 'vendor', display_name: 'Vendor', url: 'https://vendor.example/mcp' },
            actor,
          )
        : updateGatewayServer(tx, { id, slug: 'vendor' }, actor);
    expect(await saved.catch(classifyError)).toEqual({
      code: 'CONFLICT',
      kind: 'unique_violation',
      message: 'A gateway server with the slug "vendor" already exists.',
      hint: 'Choose another slug, or update that server.',
      details: { columns: 'slug', table: 'gateway_servers', constraint },
    });
  });

  it.each(['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS'])(
    'points at local storage for %s',
    (code) => {
      expect(classifyError(new PieceInstallError('postgres', code))).toMatchObject({
        kind: 'connector_failed',
        code: 'CONNECTOR',
        hint: expect.stringMatching(/disk|storage|permission/i),
      });
    },
  );

  it.each([
    ['timeout', /five.minute/i],
    ['SIGTERM', /SIGTERM/],
    ['missing', /npm was not found/i],
  ] as const)('explains why npm stopped (%s)', (reason, hint) => {
    expect(classifyError(new PieceInstallError('postgres', undefined, reason))).toMatchObject({
      kind: 'connector_failed',
      code: 'CONNECTOR',
      hint: expect.stringMatching(hint),
    });
  });
});
