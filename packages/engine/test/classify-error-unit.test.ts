import { PieceInstallError } from '@ocmgr/pieces-host';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { classifyError } from '../src/errors.js';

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
    [{ code: '22003' }, 'DATABASE', 'integer out of range'],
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
});
