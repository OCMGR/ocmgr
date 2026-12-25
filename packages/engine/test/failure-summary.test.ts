import { parseGenericPayload } from '@ocmgr/connector-generic';
import { ConnectorSetupError, IngestValidationError, MessageDeliveryError } from '@ocmgr/core';
import type { TenantDb } from '@ocmgr/db';
import { describe, expect, it, vi } from 'vitest';
import { MappingBudget } from '../../connectors/catalogue/src/budget.js';
import { applyJson, mappingById } from '../../connectors/catalogue/src/index.js';
import {
  PieceHttpError,
  PieceInvocationError,
  PieceReadError,
} from '../../pieces/host/src/runtime.js';
import { auditErasureRefusal } from '../src/erasure-audit.js';
import {
  BackfillJobError,
  ConnectorError,
  classifyError,
  failureIdentity,
  failureSummary,
  isPermanentJobError,
  LocalDeliveryError,
  MemberErasedError,
  RequestRefusedError,
  safeFailureReason,
} from '../src/errors.js';
import { recordSinkAudit } from '../src/sinks/runtime.js';

describe('permanent ingest validation', () => {
  const ctx = {
    connectionId: 'connection',
    ingestRunId: 'run',
    observedAt: new Date(0).toISOString(),
  };
  it.each([
    [{ users: [42] }, 'JSON stream contains a non-object record'],
    [{ users: [{ name: 'Private name' }] }, 'JSON record has no mapped external ID'],
    [
      { activities: [{ id: 'event', userId: 'actor', type: 'message', occurredAt: 'bad' }] },
      'JSON activity needs an actor, type and valid timestamp',
    ],
    [
      { users: [{ id: 'actor', name: { private: 'payload' } }] },
      'A mapped JSON field must be a scalar; arrays require split',
    ],
    [
      { users: Array.from({ length: 5001 }, (_, id) => ({ id })) },
      'JSON delivery exceeds 5000 mapped records; split it',
    ],
  ])(
    'preserves the validation message through connector and queue wrappers: %j',
    (payload, message) => {
      let failure: unknown;
      try {
        applyJson(mappingById('generic-users-activities'), payload, ctx);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(IngestValidationError);
      const wrapped = new ConnectorError('generic', 'backfill', failure);
      for (const error of [failure, wrapped, new BackfillJobError(wrapped)]) {
        expect(isPermanentJobError(error)).toBe(true);
        expect(failureSummary(error)).toMatchObject({
          kind: 'invalid_input',
          code: 'USAGE',
          message,
        });
        expect(safeFailureReason(error)).toBe(message);
      }
    },
  );
  it('retains safe malformed-JSON guidance without echoing source content', () => {
    let failure: unknown;
    try {
      parseGenericPayload('private-payload');
    } catch (error) {
      failure = error;
    }
    expect(isPermanentJobError(failure)).toBe(true);
    expect(failureSummary(failure)).toMatchObject({
      code: 'USAGE',
      message: 'Generic delivery must contain valid JSON',
    });
    expect(JSON.stringify(failureSummary(failure))).not.toContain('private-payload');
  });
  it('can mark a backfill failure permanent while preserving sanitized diagnostics', () => {
    const error = new ConnectorError('generic', 'backfill', new Error('secret-sentinel'));
    const ordinary = new BackfillJobError(error);
    const permanent = new BackfillJobError(error, { permanent: true });
    expect(isPermanentJobError(ordinary)).toBe(false);
    expect(isPermanentJobError(permanent)).toBe(true);
    expect(permanent.message).toBe(ordinary.message);
    expect(permanent.summary).toEqual(ordinary.summary);
    expect(JSON.stringify(permanent)).not.toContain('secret-sentinel');
    expect(
      new BackfillJobError(new IngestValidationError('invalid'), { permanent: false }).permanent,
    ).toBe(true);
  });
  it('treats mapping resource limits as permanent, but not unexpected or provider errors', () => {
    expect(() => new MappingBudget(1, 1).charge(2)).toThrow(IngestValidationError);
    for (const cause of [
      new TypeError('unexpected implementation failure'),
      new Error('JSON stream contains a non-object record'),
      new PieceHttpError(503, []),
    ]) {
      const wrapped = new ConnectorError('generic', 'backfill', cause);
      for (const error of [cause, wrapped, new BackfillJobError(wrapped)]) {
        expect(isPermanentJobError(error)).toBe(false);
      }
    }
  });
});

describe('failureIdentity', () => {
  it('tells a lock timeout from a bad credential and carries no message or frames', () => {
    const lock = Object.assign(new Error('Bearer secret-sentinel'), { code: '55P03' });
    const credential = new ConnectorError(
      'piece:hubspot',
      'backfill',
      new PieceHttpError(401, ['secret-sentinel']),
    );
    credential.message = 'Bearer secret-sentinel';
    expect(failureIdentity(lock)).toMatchObject({ error_class: 'Error', pg_code: '55P03' });
    expect(failureIdentity(credential)).toMatchObject({
      error_class: 'ConnectorError',
      code: 'CONNECTOR',
      provider_status: 401,
      cause_class: 'PieceHttpError',
    });
    for (const identity of [failureIdentity(lock), failureIdentity(credential)]) {
      expect(JSON.stringify(identity)).not.toContain('secret-sentinel');
      expect(identity).not.toHaveProperty('message');
      expect(identity).not.toHaveProperty('frames');
    }
  });
});

describe('failureSummary', () => {
  it('keeps source-neutral setup guidance actionable', () => {
    const error = new ConnectorSetupError('Check the Admin API v2 token and plan access.');
    expect(failureSummary(error)).toMatchObject({
      kind: 'connector_setup',
      code: 'USAGE',
      message: error.message,
    });
    expect(safeFailureReason(error)).toBe(error.message);
  });
  it('bounds cyclic cause chains before creating a queue-safe error', () => {
    const first = new Error('private-token');
    const second = new Error('private-token', { cause: first });
    first.cause = second;
    const queued = new BackfillJobError(first);
    expect(failureSummary(queued).code).toBe('INTERNAL');
    expect(JSON.stringify(queued)).not.toContain('private-token');
  });
  it('preserves safe piece diagnostics when a queued backfill discards its cause', () => {
    const provider = new PieceHttpError(403, ['quotaExceeded', 'secret-sentinel']);
    provider.message = 'Bearer secret-sentinel for private@example.test';
    const error = new ConnectorError(
      'piece:youtube',
      'backfill',
      new PieceReadError('children', provider),
    );
    const queued = new BackfillJobError(error);
    expect(queued.cause).toBeUndefined();
    expect(failureSummary(queued)).toMatchObject({
      code: 'CONNECTOR',
      provider_status: 403,
      piece: { stage: 'children', status: 403, reasons: ['quotaExceeded'] },
    });
    expect(failureSummary(queued).frames?.length).toBeGreaterThan(0);
    expect(safeFailureReason(queued)).toBe(
      'Piece children failed (HTTP 403): quotaExceeded. Verify the connection and retry the import.',
    );
    expect(JSON.stringify(queued)).not.toMatch(/secret-sentinel|private@example/);
  });

  it('distinguishes runner failures and reply stages without retaining stderr', () => {
    const failure = new PieceInvocationError('sandbox');
    Object.assign(failure, { detail: 'private stderr' });
    const queued = new BackfillJobError(
      new ConnectorError('piece:youtube', 'backfill', new PieceReadError('replies', failure)),
    );
    expect(failureSummary(queued).piece).toEqual({ stage: 'replies', failure: 'sandbox' });
    expect(JSON.stringify(queued)).not.toContain('private stderr');
  });

  it('retains the underlying runtime class and frames without its message', () => {
    const cause = new TypeError('private-token\n    at private-token (secret.ts:1:1)');
    const queued = new BackfillJobError(
      new ConnectorError('piece:youtube', 'backfill', new PieceReadError('children', cause)),
    );
    expect(failureSummary(queued).cause?.error_class).toBe('TypeError');
    expect(failureSummary(queued).cause?.frames?.[0]).toContain('failure-summary.test.ts');
    expect(JSON.stringify(queued)).not.toContain('private-token');
    expect(JSON.stringify(queued)).not.toContain('secret.ts');
  });
  it('keeps a driver failure diagnosable without its SQL parameters', () => {
    const driver = Object.assign(new Error('insert into x values ($1) -- params: ["hunter2"]'), {
      cause: Object.assign(new Error('invalid byte sequence "hunter2"'), { code: '22021' }),
    });
    const summary = failureSummary(driver);
    expect(summary).toMatchObject({ error_class: 'Error', pg_code: '22021' });
    expect(summary.frames?.length).toBeGreaterThan(0);
    expect(JSON.stringify(summary)).not.toContain('hunter2');
    const forged = new Error('value\n    at hunter2 (secret.ts:1:1)');
    expect(JSON.stringify(failureSummary(forged))).not.toContain('hunter2');
    expect(failureSummary(forged).frames?.length).toBeGreaterThan(0);
  });

  it('names a system error code and keeps OCMGR’s own words', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), {
      code: 'ECONNREFUSED',
    });
    expect(failureSummary(refused)).toMatchObject({ sys_code: 'ECONNREFUSED' });
    expect(JSON.stringify(failureSummary(refused))).not.toContain('10.0.0.1');
    expect(
      failureSummary(new RequestRefusedError('CONFIG', 'Set OCMGR_PUBLIC_URL.')),
    ).toMatchObject({
      code: 'CONFIG',
      message: 'Set OCMGR_PUBLIC_URL.',
      error_class: 'RequestRefusedError',
    });
  });
});

const SECRET = 'xoxb-secret-sentinel';

/*
 * Stored reasons and logs carry a provider's code and status, never its words
 * or a driver's SQL and parameters.
 */
describe('safeFailureReason', () => {
  it('keeps a provider code and the scopes it needs, and none of the provider text', () => {
    const refused = new MessageDeliveryError(
      'missing_scope',
      `Slack chat.postMessage failed: missing_scope (needs chat:write, token has ${SECRET})`,
      false,
    );
    expect(safeFailureReason(refused)).toBe(
      'missing_scope: the provider refused the request (needs chat:write)',
    );
    const unwell = new MessageDeliveryError('http_500', `Slack is unwell ${SECRET}`, true);
    expect(safeFailureReason(unwell)).toBe('http_500: the provider request failed');
    const transport = new MessageDeliveryError(
      'transport_error',
      `fetch failed https://hooks.example/?token=${SECRET}`,
      true,
    );
    expect(safeFailureReason(transport)).toBe('transport_error: the provider request failed');
    // A refusal OCMGR wrote keeps its words: they are the instructions.
    expect(
      safeFailureReason(new LocalDeliveryError('missing_scope', 'the app needs im:write', false)),
    ).toBe('missing_scope: the app needs im:write');
    const odd = new MessageDeliveryError(`Bearer ${SECRET}`, 'x', false);
    expect(safeFailureReason(odd)).toBe('provider_error: the provider refused the request');
  });

  it('reads an HTTP status and a system code off a cause chain', () => {
    const http = Object.assign(new Error(`HTTP 401 ${SECRET}`), { status: 401 });
    expect(safeFailureReason(new Error('wrapped', { cause: http }))).toBe(
      'http_401: the provider request failed',
    );
    const refused = Object.assign(new Error(`connect ECONNREFUSED 10.0.0.1:443 ${SECRET}`), {
      code: 'ECONNREFUSED',
    });
    expect(safeFailureReason(refused)).toBe('ECONNREFUSED: the provider request failed');
  });

  it('summarises a driver failure and keeps OCMGR’s own refusal', () => {
    const driver = (code: string) =>
      Object.assign(new Error(`insert into x values ($1) -- params: ["${SECRET}"]`), {
        cause: Object.assign(new Error(`refused ${SECRET}`), { code }),
      });
    expect(safeFailureReason(driver('23514'))).toBe('The database request failed. (23514)');
    // A character Postgres cannot store has a fix, so it is named; the value is not.
    expect(safeFailureReason(driver('22021'))).toMatch(/^A value contains a character/);
    expect(safeFailureReason(driver('22021'))).not.toContain(SECRET);
    expect(safeFailureReason(new Error(SECRET))).toBe(
      'Unexpected failure (Error); see the server log.',
    );
    expect(safeFailureReason(new RequestRefusedError('CONFIG', 'Connect Slack first.'))).toBe(
      'Connect Slack first.',
    );
  });
});

describe('failure logs', () => {
  const driverFailure = () =>
    Object.assign(new Error(`insert into audit_events values ($1) -- params: ["${SECRET}"]`), {
      cause: Object.assign(new Error('duplicate'), { code: '23505' }),
    });

  it('logs a sink audit failure as structure', async () => {
    const log = vi.fn();
    const db = { tenant: () => Promise.reject(driverFailure()) } as unknown as TenantDb;
    await recordSinkAudit(
      db,
      '00000000-0000-4000-8000-000000000001',
      { action: 'sink.verified', actor: undefined, subjects: {}, after: {}, now: new Date() },
      log,
    );
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain(SECRET);
    expect(log.mock.calls[0]?.[1]).toMatchObject({
      action: 'sink.verified',
      failure: { pg_code: '23505', error_class: 'Error' },
    });
  });

  it('reports a failed erasure-refusal audit on stderr without the driver message', async () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const written = await auditErasureRefusal(
        () => Promise.reject(driverFailure()),
        new MemberErasedError('00000000-0000-4000-8000-000000000002', '2026-09-01T00:00:00Z'),
        { actor: { type: 'system' }, surface: 'cli', path: 'tags add' },
      );
      expect(written).toBe(false);
      const output = write.mock.calls.map((call) => String(call[0])).join('');
      expect(output).toContain('member.write_refused');
      expect(output).toContain('"pg_code":"23505"');
      expect(output).not.toContain(SECRET);
    } finally {
      write.mockRestore();
    }
  });
});

it('erased-member writes explain that retries cannot restore data', () => {
  const error = classifyError(new MemberErasedError('member', '2026-11-01T00:00:00.000Z'));
  expect(error.hint).toContain('Choose an active member');
  expect(error.hint).not.toContain('new external ID');
});

it('preserves a safe missing-file cause without exposing its path', () => {
  const result = safeFailureReason(
    new ConnectorError(
      'csv',
      'backfill',
      new ConnectorSetupError(
        'No file or folder at /private/customer-file.csv on the Datum server.',
        true,
      ),
    ),
  );
  expect(result).toContain('server import file or folder is missing');
  expect(result).not.toContain('/private/');
});
