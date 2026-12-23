import { describe, expect, it } from 'vitest';
import {
  advanceSourceField,
  CrmAssertion,
  contactProfileFieldStates,
  type SourceFieldRecord,
  sourceFieldStatesOf,
} from '../src/crm.js';
import { buildProfile } from '../src/survivorship.js';
import type { Identity } from '../src/types.js';

const at = (hour: number) => `2026-09-01T${String(hour).padStart(2, '0')}:00:00.000Z`;
const read = (state: 'VALUE' | 'CLEARED' | 'UNAVAILABLE', hour: number, fetchedHour = hour) => ({
  state,
  sourceUpdatedAt: at(hour),
  propertyUpdatedAt: null,
  fetchedAt: at(fetchedHour),
});
const cleared = (hour: number): SourceFieldRecord => ({
  state: 'CLEARED',
  clearedAt: at(hour),
  sourceUpdatedAt: at(hour),
  propertyUpdatedAt: null,
  fetchedAt: at(hour),
});

describe('advanceSourceField', () => {
  it('records a clear only when there is something to retract', () => {
    expect(advanceSourceField(undefined, read('CLEARED', 2), false)).toBeNull();
    expect(advanceSourceField(undefined, read('CLEARED', 2), true)).toMatchObject({
      state: 'CLEARED',
      clearedAt: at(2),
    });
  });
  it('writes nothing for an unavailable field, a value with no clear behind it, or a repeat', () => {
    expect(advanceSourceField(undefined, read('VALUE', 2), true)).toBeNull();
    expect(advanceSourceField(undefined, read('UNAVAILABLE', 2), true)).toBeNull();
    expect(advanceSourceField(cleared(2), read('UNAVAILABLE', 9), true)).toBeNull();
    expect(advanceSourceField(cleared(2), read('CLEARED', 2, 5), true)).toBeNull();
  });
  it('refuses a delayed older read, whichever state it carries', () => {
    expect(advanceSourceField(cleared(5), read('VALUE', 3), true)).toBeNull();
    const value = { ...cleared(5), state: 'VALUE' as const };
    expect(advanceSourceField(value, read('CLEARED', 3), true)).toBeNull();
  });
  it('refuses a delayed value from one microsecond before a clear', () => {
    const clear = '2026-09-01T02:00:00.000002Z';
    const previous = { ...cleared(2), clearedAt: clear, sourceUpdatedAt: clear };
    const late = { ...read('VALUE', 2, 3), sourceUpdatedAt: '2026-09-01T02:00:00.000001Z' };
    expect(advanceSourceField(previous, late, true)).toBeNull();
  });
  it('a newer value reinstates eligibility and keeps the clear it follows', () => {
    expect(advanceSourceField(cleared(2), read('VALUE', 3), true)).toMatchObject({
      state: 'VALUE',
      clearedAt: at(2),
    });
  });
  it('breaks a source-time tie on collection time, and only on a real change of state', () => {
    expect(advanceSourceField(cleared(2), read('VALUE', 2, 2), true)).toBeNull();
    expect(advanceSourceField(cleared(2), read('VALUE', 2, 3), true)?.state).toBe('VALUE');
  });
  it('a later clear moves the boundary forward, never back', () => {
    const value = { ...cleared(5), state: 'VALUE' as const };
    expect(advanceSourceField(value, read('CLEARED', 7), true)?.clearedAt).toBe(at(7));
    expect(advanceSourceField(cleared(5), read('CLEARED', 7), true)?.clearedAt).toBe(at(7));
  });
  it('orders by the property timestamp when it is the newer of the two', () => {
    const late = { ...read('CLEARED', 2), propertyUpdatedAt: at(6) };
    expect(advanceSourceField(undefined, late, true)?.clearedAt).toBe(at(6));
    expect(advanceSourceField(cleared(4), read('VALUE', 3), true)).toBeNull();
  });
});

const assertion = (extra: object) =>
  CrmAssertion.parse({
    source: 'hubspot',
    objectType: 'contact',
    externalId: '1',
    sourceUpdatedAt: at(1),
    fetchedAt: at(2),
    properties: {},
    propertySources: {},
    ...extra,
  });
const source = (property: string) => ({ property, updatedAt: null, sourceType: null });

describe('sourceFieldStatesOf', () => {
  it('derives states for a snapshot stored before the connector stated them', () => {
    const states = sourceFieldStatesOf(
      assertion({
        properties: { email: null, title: '  ', city: 'London', country: null },
        propertySources: {
          email: source('email'),
          title: source('jobtitle'),
          city: source('city'),
          country: source('country'),
        },
        missingProperties: ['country'],
      }),
    );
    expect(states.email?.state).toBe('CLEARED');
    expect(states.title?.state).toBe('CLEARED');
    expect(states.city?.state).toBe('VALUE');
    expect(states.country).toMatchObject({ state: 'UNAVAILABLE', reason: 'omitted' });
  });
  it('an archived record says nothing about any field', () => {
    const states = sourceFieldStatesOf(
      assertion({
        archived: true,
        properties: { email: null },
        propertySources: { email: source('email') },
      }),
    );
    expect(states.email).toMatchObject({ state: 'UNAVAILABLE', reason: 'archived' });
  });
});

describe('contactProfileFieldStates', () => {
  const name = (first: string, last: string) =>
    contactProfileFieldStates(
      assertion({
        fieldStates: Object.fromEntries(
          [
            ['firstName', first],
            ['lastName', last],
          ].map(([key, state]) => [
            key,
            { state, property: String(key), reason: null, propertyUpdatedAt: null },
          ]),
        ),
      }),
    ).get('name')?.state;
  it('clears a name only when both halves are confirmed clear', () => {
    expect(name('CLEARED', 'CLEARED')).toBe('CLEARED');
    expect(name('CLEARED', 'VALUE')).toBe('VALUE');
    expect(name('CLEARED', 'UNAVAILABLE')).toBe('UNAVAILABLE');
  });
});

describe('buildProfile retractions', () => {
  const identity = (id: string, observations: [string, string, string][]): Identity =>
    ({
      id,
      connectionId: `c-${id}`,
      sourceKind: 'generic',
      externalId: `id:${id}`,
      memberId: 'm',
      observations: observations.map(([field, value, observedAt], i) => ({
        id: `${id}-${i}`,
        identityId: id,
        field,
        value,
        valueNorm: value.toLowerCase(),
        verified: false,
        observedAt,
      })),
    }) as Identity;
  const retract = (id: string, field: string, hour: number) =>
    new Map([[id, new Map([[field, at(hour)]])]]) as never;

  it('with no retractions the record is exactly what it always was', () => {
    const identities = [identity('a', [['email', 'a@x.com', at(1)]])];
    expect(buildProfile({ memberId: 'm', identities })).toEqual(
      buildProfile({ memberId: 'm', identities, retractions: new Map() }),
    );
  });
  it('drops the value, and keeps the history in why', () => {
    const profile = buildProfile({
      memberId: 'm',
      identities: [identity('a', [['title', 'CEO', at(1)]])],
      retractions: retract('a', 'title', 2),
    });
    expect(profile.attrs.title).toBeUndefined();
    expect(profile.why.title).toMatchObject({
      value: [],
      rule: 'source_cleared',
      considered: [{ value: 'CEO', lost_on: 'source_cleared' }],
    });
  });
  it('keeps a value observed after the clear', () => {
    const profile = buildProfile({
      memberId: 'm',
      identities: [
        identity('a', [
          ['title', 'CEO', at(1)],
          ['title', 'CTO', at(3)],
        ]),
      ],
      retractions: retract('a', 'title', 2),
    });
    expect(profile.attrs.title).toBe('CTO');
    expect(profile.why.title?.considered.map((c) => c.lost_on)).toEqual(['won']);
  });
  it('scopes a multi-valued retraction to the clearing identity', () => {
    const profile = buildProfile({
      memberId: 'm',
      identities: [
        identity('a', [['email', 'same@x.com', at(1)]]),
        identity('b', [['email', 'same@x.com', at(1)]]),
      ],
      retractions: retract('a', 'email', 2),
    });
    expect(profile.attrs.email).toEqual(['same@x.com']);
    expect(profile.why.email?.chosen_obs).toEqual(['b-0']);
    expect(profile.why.email?.considered.map((c) => c.lost_on)).toEqual(['won', 'source_cleared']);
  });
  it('an override still wins, and another source can still supply the value', () => {
    const overridden = buildProfile({
      memberId: 'm',
      identities: [identity('a', [['title', 'CEO', at(1)]])],
      overrides: [
        { memberId: 'm', field: 'title', value: 'Chair', actor: { type: 'user', id: 'u' } },
      ],
      retractions: retract('a', 'title', 2),
    });
    expect(overridden.attrs.title).toBe('Chair');
    expect(overridden.why.title?.rule).toBe('override');
    const other = buildProfile({
      memberId: 'm',
      identities: [
        identity('a', [['title', 'CEO', at(1)]]),
        identity('b', [['title', 'Founder', at(1)]]),
      ],
      retractions: retract('a', 'title', 2),
    });
    expect(other.attrs.title).toBe('Founder');
  });
});
