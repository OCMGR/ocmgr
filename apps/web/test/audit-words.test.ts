import { describe, expect, it } from 'vitest';
import { AUDIT_ACTIONS } from '../../../packages/engine/src/audit-actions.js';
import { ACTION_WORDS, actionWords } from '../src/lib/audit-words.js';

describe('History wording', () => {
  it('has words for every action Datum records', () => {
    expect(AUDIT_ACTIONS.filter((action) => ACTION_WORDS[action] === undefined)).toEqual([]);
  });

  it('reads an action it does not know as words', () => {
    expect(actionWords('widget.turned_on')).toBe('widget turned on');
  });
});

it.each(
  Object.entries({
    'member.labels_adopted': 'reconciled details between member records',
    'destination.enabled': 'turned on or restored a destination',
    'destination.test_sent': 'queued a test event for a destination',
    'destination.member_sent': 'recorded a member send attempt to an agent',
    'destination.organisation_sent': 'recorded an organization send attempt to an agent',
    'destination.delivery_retried': 'requested a delivery retry',
    'destination.portal_created': 'created a link to the destinations portal',
    'tracked_link.recipients_minted': 'started making personal links for a segment',
    'member.labels_not_carried': 'left tags, segments or custom fields behind in a split',
    'member.fields_resolved': 'resolved references for a gateway call',
    'csv_upload.accepted': 'accepted a CSV upload',
    'slack_export.accepted': 'accepted a batch from a Slack export',
    'destination.held_delivery_requested': 'requested delivery of held events',
    'sink.send_requested': 'requested a send to a sync destination',
    'sink.erasure_confirmed': 'authorized deletion by the vendor',
    'routing.card_sent': 'sent a card',
    'routing.organisation_card_claim': 'claimed or released an organization card',
    'usage.alert': 'marked a usage alert for sending',
  }),
)('says only what %s records', (action, words) => {
  expect(actionWords(action)).toBe(words);
});

it('offers filters and words for lifecycle and generated actions', () => {
  for (const action of [
    'custom_field.archived',
    'custom_field.restored',
    'connection.app_suspended',
    'connection.tokens_revoked',
    'migration.cancel',
    'migration.resume',
    'migration.cutover.prepare',
    'migration.cutover.complete',
    'db.statements.reset_requested',
    'db.statements.reset',
    'scim.connection.created',
    'scim.token.issued',
    'scim.token.rotated',
    'scim.token.revoked',
  ]) {
    expect.soft(AUDIT_ACTIONS).toContain(action);
    expect.soft(ACTION_WORDS[action]).toBeDefined();
  }
});

it('offers recorded History actions as filters before the first occurrence', () => {
  // Testing single sign-on is a read and writes no audit row.
  const known = new Set<string>(AUDIT_ACTIONS);
  expect(
    Object.keys(ACTION_WORDS).filter(
      (action) => action !== 'sso.test_sso_provider' && !known.has(action),
    ),
  ).toEqual([]);
});
