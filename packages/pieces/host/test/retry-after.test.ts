import { afterEach, describe, expect, it, vi } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector, runRecipe } from '../src/connector.js';
import { pollHubSpot } from '../src/hubspot.js';
import {
  callPiece,
  isPieceCancelledError,
  isPieceCapacityError,
  PIECE_BUSY_MESSAGE,
  PieceCapacityError,
} from '../src/runtime.js';

const now = Date.parse('2026-10-02T12:00:00Z');
const ctx = {
  connectionId: 'c',
  ingestRunId: 'r',
  config: { enabled: true, projectId: '1', region: 'us' },
  credentials: { apiKey: 'key', access_token: 'key' },
  now: () => new Date(now).toISOString(),
};

afterEach(() => vi.restoreAllMocks());

describe.each(['recipe', 'hubspot'])('%s HTTP rate limits', (kind) => {
  it.each([
    [{ 'retry-after': '123' }, 123],
    [{ 'Retry-After': '123' }, 123],
    [{ 'retry-after': '1.2' }, 2],
    [{ 'Retry-After': 'Fri, 02 Oct 2026 12:02:03 GMT' }, 123],
    [{ 'retry-after': 'Fri, 02 Oct 2026 11:59:00 GMT' }, 60],
    [{ 'retry-after': '-1' }, 60],
    [{ 'retry-after': Number.POSITIVE_INFINITY }, 60],
    [{ 'retry-after': 'Infinity' }, 60],
    [{ 'retry-after': 'invalid' }, 60],
    [{ 'retry-after': '' }, 60],
    [{ 'retry-after': '0' }, 60],
    [{ 'retry-after': '9999999999' }, 86400],
    [{}, 60],
  ])('honors a bounded delay for %j', async (headers, expected) => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const runtime = {
      invoke: async () => ({ ok: true as const, result: { status: 429, headers }, store: {} }),
    };
    const mapping = pieceMapping(kind === 'recipe' ? 'posthog' : 'hubspot');
    const recipe = mapping.piece.backfill[0];
    if (!recipe) throw new Error('Missing recipe');
    await expect(
      kind === 'recipe'
        ? runRecipe(mapping, recipe, ctx, null, runtime)
        : pollHubSpot(mapping, ctx, runtime),
    ).rejects.toMatchObject({ retryAfterSeconds: expected });
  });
});

it('classifies local admission pressure as transient capacity, without claiming a vendor rate limit', async () => {
  const mapping = pieceMapping('hubspot');
  await expect(
    callPiece(
      mapping,
      ctx,
      { kind: 'describe' },
      {
        invoke: async () => ({ ok: false, error: 'capacity' }),
      },
    ),
  ).rejects.toBeInstanceOf(PieceCapacityError);
  await expect(
    callPiece(
      mapping,
      ctx,
      { kind: 'describe' },
      {
        invoke: async () => ({ ok: false, error: 'capacity' }),
      },
    ),
  ).rejects.toMatchObject({
    retryAfterSeconds: expect.any(Number),
    message: expect.stringContaining('worker is busy'),
  });
});

it('jitters the delay local pressure asks for, well past a tight retry loop', () => {
  const delays = Array.from({ length: 200 }, () => new PieceCapacityError().retryAfterSeconds);
  expect(Math.min(...delays)).toBeGreaterThanOrEqual(30);
  expect(Math.max(...delays)).toBeLessThanOrEqual(60);
  expect(new Set(delays).size).toBeGreaterThan(1);
});

it('does not send anyone to their credentials when verify could not run', async () => {
  const connector = createPieceConnector(pieceMapping('hubspot'), {
    invoke: async () => ({ ok: false, error: 'capacity' }),
  });
  expect(await connector.verify(ctx as never)).toEqual({
    ok: false,
    message: PIECE_BUSY_MESSAGE,
    details: { retryable: true },
  });
});

describe('a cancelled piece call', () => {
  const mapping = pieceMapping('hubspot');
  it('never reaches the piece once the signal has fired', async () => {
    const invoke = vi.fn();
    const error = await callPiece(
      mapping,
      { ...ctx, signal: AbortSignal.abort() },
      { kind: 'describe' },
      { invoke },
    ).catch((e: unknown) => e);
    expect(invoke).not.toHaveBeenCalled();
    expect(isPieceCancelledError(error)).toBe(true);
  });
  it('is typed apart from capacity, while deferring wherever capacity defers', async () => {
    const signal = new AbortController().signal;
    const error = await callPiece(
      mapping,
      { ...ctx, signal },
      { kind: 'describe' },
      { invoke: (async () => ({ ok: false, error: 'cancelled' })) as never },
    ).catch((e: unknown) => e);
    expect(isPieceCancelledError(error)).toBe(true);
    expect(isPieceCapacityError(error)).toBe(true);
    expect((error as Error).message).not.toBe(PIECE_BUSY_MESSAGE);
    expect((error as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThanOrEqual(30);
    // Walks causes, because connectors and the engine wrap what they catch.
    expect(isPieceCancelledError(new Error('wrapped', { cause: error }))).toBe(true);
    expect(isPieceCancelledError(new PieceCapacityError())).toBe(false);
  });
  it('gives a call with a grace that long before killing it', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let kill: AbortSignal | undefined;
      const call = callPiece(
        mapping,
        { ...ctx, signal: controller.signal, pieceCancelGraceMs: 1000 },
        { kind: 'describe' },
        {
          invoke: (async (_m: unknown, _i: unknown, _t: unknown, signal: AbortSignal) => {
            kill = signal;
            await new Promise((resolve) => signal.addEventListener('abort', resolve));
            return { ok: false, error: 'cancelled' };
          }) as never,
        },
      ).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await vi.advanceTimersByTimeAsync(999);
      expect(kill?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(kill?.aborted).toBe(true);
      expect(isPieceCancelledError(await call)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
