import { expect, it } from 'vitest';
import { deliveryLabel, messageLink } from '../src/lib/messaging.js';

it('resolves historical recipients only from the original connection and never prefixes DMs with #', () => {
  const d = {
    id: '1',
    ruleId: 'rule',
    ruleName: 'Watch',
    status: 'sent' as const,
    attempts: 1,
    createdAt: '',
    updatedAt: '',
    channelId: 'DSECRET',
    userId: 'U123',
    postedConnectionId: 'first',
  };
  const discovery = {
    connectionId: 'first',
    connector: 'slack',
    kind: 'slack',
    details: {},
    targets: [{ kind: 'user', name: 'Gareth', id: 'U123', selectable: true }],
  };
  expect(deliveryLabel(d, discovery)).toBe('DM · Gareth');
  expect(deliveryLabel({ ...d, destinationName: 'Ada' })).toBe('DM · Ada');
  expect(deliveryLabel(d, { ...discovery, connectionId: 'other' })).toBe('Slack direct message');
  expect(deliveryLabel({ ...d, channelId: 'teams-dm:private' })).toBe('Teams direct message');
});

it('opens the posted card on the provider that issued the receipt', () => {
  expect(messageLink({ channelId: 'C123', slackTs: '123.456' })).toBe(
    'https://slack.com/archives/C123/p123456',
  );
  const channel = { channelId: '19:general@thread.tacv2', slackTs: '123' };
  expect(messageLink(channel)).toBeUndefined();
  expect(messageLink(channel, { tenantId: 'org', teamId: 'team' })).toBe(
    'https://teams.microsoft.com/l/message/19%3Ageneral%40thread.tacv2/123?tenantId=org&groupId=team&parentMessageId=123',
  );
  const dm = messageLink({
    channelId: 'teams-dm:00000000-0000-4000-8000-000000000001:19:private@unq.gbl.spaces',
    slackTs: '456',
  });
  expect(dm).toBe(
    'https://teams.microsoft.com/l/message/19%3Aprivate%40unq.gbl.spaces/456?context=%7B%22contextType%22%3A%22chat%22%7D',
  );
});
