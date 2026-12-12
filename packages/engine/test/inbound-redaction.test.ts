import { expect, it } from 'vitest';
import { redactStandardPush, standardPushAccountKeys } from '../src/inbound-redaction.js';

it('removes only the erased account and its activities from a standard batch', () => {
  const other = { id: 'other', name: 'Other Person' };
  const activity = { id: 'b', userId: 'other', title: 'Other title' };
  expect(
    redactStandardPush(
      {
        users: [{ id: ' 1 ', name: 'Erase' }, other],
        activities: [{ id: 'a', userId: 1 }, activity],
        metadata: { name: 'Erase' },
      },
      new Set(['id:1']),
    ),
  ).toEqual({ users: [other], activities: [activity] });
});
it('clears malformed, opaque and entirely erased deliveries without guessing', () => {
  for (const payload of [
    null,
    { users: {} },
    { users: [{ name: 'No ID' }] },
    { users: [{ id: 'erase' }] },
    { activities: [{ user_id: 'erase' }] },
    { unknown: 'erase' },
  ])
    expect(redactStandardPush(payload, new Set(['id:erase']))).toBeNull();
});
it('repeated erasure cannot remove a different account', () => {
  const payload = { users: [{ id: 'other' }] };
  expect(redactStandardPush(payload, new Set(['id:erase']))).toEqual(payload);
});

it('scopes cleanup lookups to distinct account keys carried by standard records', () => {
  expect(
    standardPushAccountKeys({
      users: [{ id: ' 1 ' }, { id: 'other' }, { id: {} }, null],
      activities: [{ userId: 1 }, { userId: 'other' }, { user_id: 'unattributed' }],
      metadata: { id: 'unattributed' },
    }),
  ).toEqual(['id:1', 'id:other']);
  expect(standardPushAccountKeys({ users: { id: 'unknown' } })).toEqual([]);
  expect(standardPushAccountKeys(null)).toEqual([]);
});
