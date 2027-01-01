import {
  commonRoomNumericId,
  defineCustomField,
  processInbound,
  setCustomField,
} from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nativeInboundPrepare } from '../src/native-webhooks.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('Common Room contact field round trips', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => h?.close());
  const catalogue = () =>
    h.json<{ id: number; name: string; type: string; multivalue: boolean }[]>(
      '/community/v1/members/customFields',
    );
  const push = async (id: string, customFields: unknown[]) => {
    const response = await h.request(
      '/community/v1/source/6001/user',
      post({ id, email: `${id}@example.test`, customFields }),
    );
    expect(response.status).toBe(202);
    return (await response.json()) as { memberId: string; inbound_event_id: string };
  };
  const read = async (id: string) => {
    const [row] = await h.json<{ custom_fields: { name: string; value: unknown }[] }[]>(
      `/community/v1/members?email=${id}@example.test`,
    );
    if (!row) throw Error('missing contact');
    return Object.fromEntries(row.custom_fields.map((f) => [f.name, f.value]));
  };
  const field = (id: string | number, value: unknown, type = 'string') => ({
    id,
    value: { type, value },
  });
  it('updates and clears through published IDs, reserving native integers even on collisions', async () => {
    const named = await h.t.db.tenant(h.workspaceId, (tx) =>
      defineCustomField(tx, { key: 'plan', name: 'Subscription' }),
    );
    const collision = commonRoomNumericId(named.id);
    // A native field can already have the number v1 would derive for plan.
    await h.t.db.tenant(h.workspaceId, (tx) => defineCustomField(tx, { key: String(collision) }));
    await push('ids', [
      field(8000, 'plain'),
      field('008000', 'padded'),
      field(-5, 'negative'),
      field(1.5, 'fraction'),
      field(collision, 'native'),
    ]);
    const before = await catalogue();
    const ids = Object.fromEntries(before.map((f) => [f.name, f.id]));
    expect(ids['8000']).toBe(8000);
    expect(ids[String(collision)]).toBe(collision);
    expect(new Set(before.map((f) => f.id)).size).toBe(before.length);
    const names = ['Subscription', '008000', '-5', '1.5'];
    const idFor = (name: string) => {
      const id = ids[name];
      if (id === undefined) throw new Error(`missing field ${name}`);
      return id;
    };
    await push(
      'ids',
      names.map((name) => field(idFor(name), name)),
    );
    expect(await read('ids')).toMatchObject({
      '8000': 'plain',
      [collision]: 'native',
      ...Object.fromEntries(names.map((name) => [name, name])),
    });
    expect(await catalogue()).toEqual(before);
    await push(
      'ids',
      names.map((name) => ({ id: idFor(name) })),
    );
    expect(await read('ids')).toEqual({ '8000': 'plain', [collision]: 'native' });
  });
  it('ignores an unknown clear while respecting the order of writes and clears in a batch', async () => {
    await push('first', [{ id: 41 }]);
    expect((await catalogue()).some((f) => f.id === 41)).toBe(false);
    const { memberId } = await push('second', [
      field(41, 42, 'int'),
      { id: 42 },
      field(42, true, 'boolean'),
      field(43, 'gone'),
      { id: 43 },
    ]);
    expect(await catalogue()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 41, type: 'int' }),
        expect.objectContaining({ id: 42, type: 'boolean' }),
      ]),
    );
    const item = await h.json<{ data: { customFields: Record<string, unknown> } }>(
      `/api/v2/contacts/c_${memberId}?cols=cf_*`,
    );
    expect(Object.values(item.data.customFields)).toEqual(
      expect.arrayContaining([
        { type: 'int', value: 42 },
        { type: 'boolean', value: true },
      ]),
    );
    expect(await read('second')).not.toHaveProperty('43');
  });
  it('keeps array boundaries on v1 and preserves scalar text', async () => {
    const one = ['A, B', 'C'],
      two = ['A', 'B, C'];
    const { memberId } = await push('lists', [
      field(51, one),
      field(52, []),
      field(53, [false, true], 'boolean'),
      field(54, JSON.stringify(one)),
      // Half an emoji, where a source cut its text.
      field(55, ['cut \ud83d', 'whole']),
    ]);
    expect(await read('lists')).toEqual({
      '51': one,
      '52': [],
      '53': [false, true],
      '54': JSON.stringify(one),
      '55': ['cut \ufffd', 'whole'],
    });
    expect((await catalogue()).find((f) => f.id === 51)?.multivalue).toBe(true);
    await push('lists', [field(51, two), field(54, one)]);
    expect(await read('lists')).toMatchObject({ '51': two, '54': one });
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setCustomField(tx, { memberId, field: '54', value: JSON.stringify(one) }),
    );
    expect((await read('lists'))['54']).toBe(JSON.stringify(one));
    await push('lists', [field(51, JSON.stringify(two))]);
    expect((await read('lists'))['51']).toBe(JSON.stringify(two));
    expect((await catalogue()).find((f) => f.id === 51)?.multivalue).toBe(false);
    // The same text with other items is another value, and so is the plain text.
    await push('lists', [field(51, one)]);
    await push('lists', [field(51, two)]);
    expect((await read('lists'))['51']).toEqual(two);
    await push('lists', [field(51, 'A, B, C')]);
    expect((await read('lists'))['51']).toBe('A, B, C');
  });
  it('shows, filters and sends an array as text everywhere but v1', async () => {
    const { memberId } = await push('texts', [
      field(61, ['Gold']),
      field(62, []),
      field(63, [5], 'int'),
      field(64, ['A', 'B']),
    ]);
    const { customFields } = await h.json<{ customFields: { key: string; value: string }[] }>(
      `/v1/members/${memberId}?fields=custom`,
    );
    expect(Object.fromEntries(customFields.map((f) => [f.key, f.value]))).toEqual({
      '61': 'Gold',
      '62': '',
      '63': '5',
      '64': 'A, B',
    });
    const matches = async (key: string, op: string, value?: unknown) => {
      const res = await h.json<{ count: number }>(
        '/v1/segments/preview',
        post({ filter: { all: [{ field: `contact.custom.${key}`, op, value }] } }),
      );
      return res.count;
    };
    expect(await matches('61', 'is', 'Gold')).toBe(1);
    expect(await matches('62', 'is_not_empty')).toBe(0);
    expect(await matches('63', 'eq', 5)).toBe(1);
    const v2 = await h.json<{ data: { customFields: Record<string, unknown> } }>(
      `/api/v2/contacts/c_${memberId}?cols=cf_61,cf_63,cf_64`,
    );
    expect(Object.values(v2.data.customFields)).toEqual(
      expect.arrayContaining([
        { type: 'string', value: 'Gold' },
        { type: 'int', value: 5 },
        { type: 'string', value: 'A, B' },
      ]),
    );
    // An older writer changes the text alone, and then the text is the value.
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.execute(sql`update member_custom_values set value = 'C' where value = 'A, B'
        and member_id = ${memberId}::uuid`),
    );
    expect((await read('texts'))['64']).toBe('C');
  });
  it('resolves a named field on inbound replay without creating a second field', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) => defineCustomField(tx, { key: 'clubs' }));
    const clubs = (await catalogue()).find((f) => f.name === 'clubs');
    if (!clubs) throw Error('missing field');
    const { inbound_event_id } = await push('replayed', [
      field(clubs.id, ['Book, club', 'Running']),
    ]);
    const copy = await h.json<{ inbound_event_id: string }>(
      `/v1/inbound/${inbound_event_id}/replay`,
      post({}),
    );
    await processInbound(
      h.t.db,
      h.workspaceId,
      copy.inbound_event_id,
      nativeInboundPrepare(h.t.db),
    );
    expect(await h.json(`/v1/inbound/${copy.inbound_event_id}`)).toMatchObject({
      status: 'processed',
    });
    expect(await read('replayed')).toEqual({ clubs: ['Book, club', 'Running'] });
    expect((await catalogue()).map((f) => f.name)).not.toContain(String(clubs.id));
  });
});
