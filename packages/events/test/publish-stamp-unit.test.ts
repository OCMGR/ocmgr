import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOutpostClient } from '../src/outpost.js';
import {
  fixedPublicationTimestamp,
  publishStamped,
  skipFilter,
  withoutSkipFence,
} from '../src/publish-stamp.js';

afterEach(() => vi.restoreAllMocks());

describe('publication timestamp fence', () => {
  it('preserves microseconds and pads seconds and fractions to fixed width', () => {
    expect(fixedPublicationTimestamp('2001-02-03T04:05:06.123456Z')).toBe(
      '2001-02-03T04:05:06.123456Z',
    );
    expect(fixedPublicationTimestamp('2001-02-03T04:05:06.1Z')).toBe('2001-02-03T04:05:06.100000Z');
    expect(fixedPublicationTimestamp('2001-02-03T04:05:06Z')).toBe('2001-02-03T04:05:06.000000Z');
    expect(() => fixedPublicationTimestamp('2001-02-03T04:05:06.1234567Z')).toThrow();
    expect(() => fixedPublicationTimestamp('2001-02-03T04:05:06+00:00')).toThrow();
  });

  it('sorts chronologically across microseconds, seconds, minutes and years', () => {
    const times = [
      '1999-12-31T23:58:59.999999Z',
      '1999-12-31T23:59:00Z',
      '1999-12-31T23:59:00.000001Z',
      '1999-12-31T23:59:01Z',
      '1999-12-31T23:59:59.999999Z',
      '2000-01-01T00:00:00Z',
    ].map(fixedPublicationTimestamp);
    expect([...times].reverse().sort()).toEqual(times);
    for (let i = 1; i < times.length; i++) {
      const micros = (value: string) =>
        BigInt(Date.parse(`${value.slice(0, 19)}Z`)) * 1000n + BigInt(value.slice(20, 26));
      expect(micros(times[i] as string)).toBeGreaterThan(micros(times[i - 1] as string));
    }
  });

  it('stamps the SDK request separately from the source occurrence time', async () => {
    const publish = vi.fn().mockResolvedValue({ duplicate: false, destinationIds: ['one'] });
    await publishStamped(
      { publish },
      {
        id: 'test',
        workspaceId: 'workspace',
        topic: 'member.created',
        destinationId: 'one',
        occurredAt: new Date('1999-01-01T00:00:00Z'),
        data: {},
        createdAt: '2000-01-01T00:00:00.000001Z',
      },
    );
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { datum_created_at: '2000-01-01T00:00:00.000001Z' },
        destinationId: 'one',
      }),
    );
  });

  it('keeps the maximum fence, including a repeated decision', () => {
    const old = '2000-01-01T00:00:00.000001Z',
      next = '2000-01-01T00:00:00.000002Z';
    const filter = skipFilter(next, null);
    expect(skipFilter(old, filter)).toEqual(filter);
    expect(skipFilter(next, filter)).toEqual(filter);
    expect(skipFilter(next, skipFilter(old, null))).toEqual(filter);
  });

  it('ANDs a marked fence with a customer filter and removes only its own term', () => {
    const at = '2000-01-01T00:00:00.000002Z';
    const later = '2000-01-01T00:00:00.000003Z';
    const fence = (t: string) => ({
      metadata: { datum_created_at: { $gte: t }, datum_fence: { $exist: false } },
    });
    const customer = { data: { member_id: { $exist: true } } };
    const fenced = skipFilter(at, customer);
    expect(fenced).toEqual({ $and: [customer, fence(at)] });
    // Repeated skips keep the maximum; skip then deliver restores exactly.
    expect(skipFilter(later, fenced)).toEqual({ $and: [customer, fence(later)] });
    expect(skipFilter(at, skipFilter(later, customer))).toEqual({ $and: [customer, fence(later)] });
    expect(withoutSkipFence(fenced)).toEqual(customer);
    expect(withoutSkipFence(withoutSkipFence(fenced))).toEqual(customer);
    expect(withoutSkipFence(skipFilter(at, null))).toBeNull();
    expect(withoutSkipFence(null)).toBeNull();
  });

  it('never treats a customer condition as the fence, wherever edits move terms', () => {
    const at = '2000-01-01T00:00:00.000002Z';
    const later = '2000-01-01T00:00:00.000003Z';
    const fence = (t: string) => ({
      metadata: { datum_created_at: { $gte: t }, datum_fence: { $exist: false } },
    });
    // A customer's own bare $gte on the same key is theirs: kept through skip and deliver.
    const bare = { metadata: { datum_created_at: { $gte: at } } };
    expect(withoutSkipFence(bare)).toBe(bare);
    expect(withoutSkipFence(skipFilter(later, bare))).toEqual(bare);
    // A customer-authored $and, even one ending in an unmarked lookalike.
    const authored = { $and: [{ data: { a: 1 } }, bare] };
    expect(withoutSkipFence(authored)).toBe(authored);
    expect(withoutSkipFence(skipFilter(later, authored))).toEqual(authored);
    // A portal edit appends or reorders terms after a skip: deliver still finds the fence.
    const appended = { $and: [{ data: { a: 1 } }, fence(at), { data: { b: 2 } }] };
    expect(withoutSkipFence(appended)).toEqual({ $and: [{ data: { a: 1 } }, { data: { b: 2 } }] });
    const reordered = { $and: [fence(at), { data: { a: 1 } }] };
    expect(withoutSkipFence(reordered)).toEqual({ data: { a: 1 } });
    // A customer wraps the fenced filter in their own $and.
    const wrapped = { $and: [skipFilter(at, { data: { a: 1 } }), { data: { b: 2 } }] };
    expect(withoutSkipFence(wrapped)).toEqual({ $and: [{ data: { a: 1 } }, { data: { b: 2 } }] });
    expect(skipFilter(later, wrapped)).toEqual({
      $and: [{ $and: [{ data: { a: 1 } }, { data: { b: 2 } }] }, fence(later)],
    });
    // A portal replacement removed the fence: deliver leaves the new filter alone.
    const replaced = { data: { c: 3 } };
    expect(withoutSkipFence(replaced)).toBe(replaced);
  });

  it('removes a marked fence beside sibling keys, at the root and nested, keeping the siblings', () => {
    const at = '2000-01-01T00:00:00.000002Z';
    const later = '2000-01-01T00:00:00.000003Z';
    const fence = (t: string) => ({
      metadata: { datum_created_at: { $gte: t }, datum_fence: { $exist: false } },
    });
    // A portal edit adds a key beside Datum's $and.
    const root = { $and: [{ data: { a: 1 } }, fence(at)], topic: 'member.created' };
    expect(withoutSkipFence(root)).toEqual({ topic: 'member.created', $and: [{ data: { a: 1 } }] });
    const onlyFence = { $and: [fence(at)], topic: 'member.created' };
    expect(withoutSkipFence(onlyFence)).toEqual({ topic: 'member.created' });
    const nested = {
      $and: [{ $and: [fence(at), { data: { b: 2 } }], topic: 'x' }, { data: { a: 1 } }],
    };
    expect(withoutSkipFence(nested)).toEqual({
      $and: [{ topic: 'x', $and: [{ data: { b: 2 } }] }, { data: { a: 1 } }],
    });
    // A later skip keeps the siblings and the latest fence, never a second one.
    expect(skipFilter(later, root)).toEqual({
      $and: [{ topic: 'member.created', $and: [{ data: { a: 1 } }] }, fence(later)],
    });
    // Siblings with no marked fence are returned untouched.
    const customer = { $and: [{ data: { a: 1 } }], topic: 'member.created' };
    expect(withoutSkipFence(customer)).toBe(customer);
  });

  it("treats an unmarked fence as Datum's only when it is one of the destination's own skip times", () => {
    const at = '2000-01-01T00:00:00.000002Z';
    const later = '2000-01-01T00:00:00.000003Z';
    // The whole filter a PR 564 build wrote on skip.
    const legacy = { metadata: { datum_created_at: { $gte: at } } };
    expect(withoutSkipFence(legacy)).toBe(legacy);
    expect(withoutSkipFence(legacy, new Set([later]))).toBe(legacy);
    expect(withoutSkipFence(legacy, new Set([at]))).toBeNull();
    expect(skipFilter(later, legacy, new Set([at]))).toEqual({
      $and: [{ metadata: { datum_created_at: { $gte: later }, datum_fence: { $exist: false } } }],
    });
    // Beside a customer's term, only the owned one goes.
    const mixed = { $and: [{ data: { a: 1 } }, legacy] };
    expect(withoutSkipFence(mixed, new Set([at]))).toEqual({ data: { a: 1 } });
    // A customer condition with extra keys is never an owned fence.
    const extra = { metadata: { datum_created_at: { $gte: at, $lte: later } } };
    expect(withoutSkipFence(extra, new Set([at]))).toBe(extra);
  });

  it('serializes the fence and null clear through SDK 1.7.0 without changing disabled state', async () => {
    const destination = {
      id: 'one',
      type: 'webhook',
      topics: ['member.created'],
      config: { url: 'https://example.test/hook' },
      credentials: { secret: 'test' },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      disabled_at: new Date().toISOString(),
      filter: null as Record<string, unknown> | null,
    };
    const writes: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(new URL(request.url).pathname).toBe('/api/v1/tenants/workspace/destinations/one');
      if (request.method !== 'GET') {
        const body = (await request.json()) as Record<string, unknown>;
        writes.push(body);
        Object.assign(destination, body);
      }
      return Response.json(destination);
    });
    const client = createOutpostClient({ url: 'https://delivery.example', apiKey: 'test-key' });
    const fence = '2000-01-01T00:00:00.000002Z';
    await client.setDestinationFence('workspace', 'one', fence);
    await client.setDestinationFence('workspace', 'one', '2000-01-01T00:00:00.000001Z');
    await client.setDestinationFence('workspace', 'one', null);
    expect(writes).toEqual([
      { type: 'webhook', filter: skipFilter(fence, null) },
      { type: 'webhook', filter: skipFilter(fence, null) },
      { type: 'webhook', filter: null },
    ]);
    expect(destination.disabled_at).not.toBeNull();
  });
});
