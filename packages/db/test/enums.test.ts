import {
  Actor,
  BlockingKeyKind,
  Member,
  ObservationField,
  ReviewStatus,
  SourceKind,
} from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  ACTOR_TYPES,
  BLOCKING_KEY_KINDS,
  MEMBER_STATUSES,
  OBSERVATION_FIELDS,
  REVIEW_STATUSES,
  SOURCE_KINDS,
} from '../src/schema/enums.js';

/** The pg enums are copied from core (so drizzle-kit needs no build); keep them identical. */
describe('pg enums mirror @ocmgr/core', () => {
  it('source_kind', () => expect([...SOURCE_KINDS]).toEqual(SourceKind.options));
  it('observation_field', () => expect([...OBSERVATION_FIELDS]).toEqual(ObservationField.options));
  it('blocking_key_kind', () => expect([...BLOCKING_KEY_KINDS]).toEqual(BlockingKeyKind.options));
  it('review_status', () => expect([...REVIEW_STATUSES]).toEqual(ReviewStatus.options));
  it('actor_type', () => expect([...ACTOR_TYPES]).toEqual(Actor.shape.type.options));
  it('member_status', () =>
    expect([...MEMBER_STATUSES]).toEqual(Member.shape.status.unwrap().options));
});
