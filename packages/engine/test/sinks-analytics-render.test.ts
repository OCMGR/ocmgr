import type { TenantTx } from '@ocmgr/db';
import {
  AnalyticsErasure,
  AnalyticsSinkConfig,
  analyticsAdapter,
  sinkMappingById,
} from '@ocmgr/pieces-host';
import { describe, expect, it } from 'vitest';
import {
  analyticsActivityEvent,
  analyticsEventName,
  publicActivityLocator,
  analyticsUserKey as renderUserKey,
  workflowAnalyticsEvent,
} from '../src/sinks/analytics-render.js';
import { validateAnalyticsConfig } from '../src/sinks/configuration.js';

import {
  analyticsErasureWarning,
  type DeliveryRow,
  deliveryView,
  sinkPacedWaitSeconds,
} from '../src/sinks/shared.js';

const analyticsUserKey = (
  config: AnalyticsSinkConfig,
  subject: Parameters<typeof renderUserKey>[1],
  custom?: string,
  sticky?: string,
  adapter = analyticsAdapter('amplitude'),
) => renderUserKey(config, subject, adapter, true, custom, sticky);

const member = {
  member_id: '00000000-0000-4000-8000-000000000001',
  primary_email: 'Ada@Example.com',
  email_verified: true,
};
describe('workflow analytics', () => {
  const event = {
    time: 1,
    workflowName: 'Welcome',
    service: 'Claude',
    runId: 'private',
    actionId: 'private',
    format: 'descriptive' as const,
  };
  it.each(['Started', 'Completed', 'Failed', 'Skipped'])('names Workflow %s', (state) => {
    for (const adapter of ['amplitude', 'mixpanel', 'segment', 'posthog']) {
      const rendered = workflowAnalyticsEvent(adapter, {
        ...event,
        type: `workflow.${state.toLowerCase()}`,
      });
      expect(rendered.name).toBe(
        adapter === 'posthog'
          ? `community_workflow_${state.toLowerCase()}`
          : `Community: Workflow ${state}`,
      );
      expect(Object.values(rendered.properties)).toEqual([
        'workflow',
        state.toLowerCase(),
        'Welcome',
        'Claude',
      ]);
    }
  });
  it('uses only structural outreach properties and follows the adapter naming convention', () => {
    const type = 'outreach.welcome.succeeded';
    expect(workflowAnalyticsEvent('amplitude', { ...event, type })).toEqual({
      name: 'Community: Outreach Recorded',
      properties: {
        'Community Kind': 'welcome',
        'Community State': 'succeeded',
        'Community Workflow': 'Welcome',
        'Community Service': 'Claude',
      },
    });
    expect(workflowAnalyticsEvent('segment', { type, time: 1 })).toMatchObject({
      name: 'Community: Outreach welcome succeeded',
      properties: { kind: 'welcome', state: 'succeeded' },
    });
  });
});
describe('analytics renderer', () => {
  it('uses each adapter validation rule for preview and delivery keys', () => {
    const config = AnalyticsSinkConfig.parse({ user_key: 'custom_field:product_id' });
    expect(analyticsUserKey(config, member, 'x', undefined, analyticsAdapter('segment'))).toBe('x');
    expect(
      analyticsUserKey(config, member, 'anon', undefined, analyticsAdapter('mixpanel')),
    ).toBeUndefined();
    expect(
      analyticsUserKey(config, member, 'x'.repeat(201), undefined, analyticsAdapter('posthog')),
    ).toBeUndefined();
    expect(
      analyticsUserKey(
        { ...config, missing_key: 'member_id' },
        member,
        'x'.repeat(201),
        undefined,
        analyticsAdapter('posthog'),
      ),
    ).toBe(member.member_id);
  });
  it('retains the one-hour pacing cap outside analytics', () => {
    expect(sinkPacedWaitSeconds(86400)).toBe(3600);
    expect(sinkPacedWaitSeconds(86400, true)).toBe(86400);
    expect(sinkPacedWaitSeconds(0, true)).toBe(1);
  });
  it.each([
    ['github.issue_opened', 'Community: GitHub issue opened'],
    ['stackoverflow.answer_posted', 'Community: Stack Overflow answer posted'],
    ['dev.article_published', 'Community: DEV article published'],
    ['new_source.thing_done', 'Community: New Source thing done'],
  ])('humanises %s', (type, name) => expect(analyticsEventName(type)).toBe(name));
  it('uses verified primary email, lowercases by default, and preserves a sticky key', () => {
    const config = AnalyticsSinkConfig.parse({});
    expect(analyticsUserKey(config, member)).toBe('ada@example.com');
    expect(
      analyticsUserKey(
        config,
        { ...member, primary_email: 'new@example.com' },
        undefined,
        'ada@example.com',
      ),
    ).toBe('ada@example.com');
    expect(analyticsUserKey(AnalyticsSinkConfig.parse({ lowercase_email: false }), member)).toBe(
      'Ada@Example.com',
    );
    expect(analyticsUserKey(config, { ...member, email_verified: false })).toBeUndefined();
  });
  it('skips missing and short custom keys, with explicit UUID fallback', () => {
    const config = AnalyticsSinkConfig.parse({ user_key: 'custom_field:product_id' });
    expect(analyticsUserKey(config, member, 'abc')).toBeUndefined();
    expect(analyticsUserKey(config, member, 'product-123')).toBe('product-123');
    expect(analyticsUserKey({ ...config, missing_key: 'member_id' }, member)).toBe(
      member.member_id,
    );
  });
  it('copies only allowed metadata and gates titles twice, with stable IDs and numeric time', () => {
    const input = {
      sinkId: 'sink-id',
      activityId: 'activity-id',
      memberId: member.member_id,
      userId: 'ada@example.com',
      type: 'github.issue_opened',
      source: 'github',
      connectionId: 'connection-id',
      occurredAt: '2026-11-01T00:00:00Z',
      ref: 'acme/widgets#12',
      payload: {
        repo: 'acme/widgets',
        title: 'Title',
        text: 'never',
        body: 'never',
        private: 'never',
      },
      tags: ['helpful'],
      config: AnalyticsSinkConfig.parse({}),
      personal: true,
    };
    const result = analyticsActivityEvent(input);
    expect(result.properties).toEqual({
      source: 'github',
      connection_id: 'connection-id',
      ocmgr_member_id: member.member_id,
      ocmgr_activity_id: 'activity-id',
      ref: 'acme/widgets#12',
      container: 'acme/widgets',
      tags: ['helpful'],
    });
    expect(result.time).toBe(Date.parse(input.occurredAt));
    expect(analyticsActivityEvent(input).insertId).toBe(result.insertId);
    expect(
      analyticsActivityEvent({ ...input, config: { ...input.config, include_titles: true } })
        .properties?.title,
    ).toBe('Title');
    expect(
      analyticsActivityEvent({
        ...input,
        personal: false,
        config: { ...input.config, include_titles: true },
      }).properties?.title,
    ).toBeUndefined();
    expect(analyticsActivityEvent({ ...input, groups: ['org-id'] }).groups).toBeUndefined();
    expect(
      analyticsActivityEvent({
        ...input,
        groups: ['org-id'],
        config: { ...input.config, groups: true },
      }).groups,
    ).toEqual({ ocmgr_organisation: ['org-id'] });
  });
  it.each([
    'https://github.com/acme/widgets/issues/27',
    'https://github.com/acme/widgets',
    'https://dev.to/acme/release-notes',
    'https://forum.example.test/community/t/release-notes/42/3',
    'https://forum.example.test/d/21-release-notes/2',
    'https://stackoverflow.com/questions/100/release-notes',
    'https://acme.slack.com/archives/C123/p1234567890123456',
    'https://discord.com/channels/123/456/789',
  ])('retains activity and container permalink %s', (value) =>
    expect(publicActivityLocator(value)).toBe(value),
  );
  it('reads a permalink whose scheme is in capitals', () => {
    expect(publicActivityLocator('HTTPS://github.com/acme/widgets/issues/27')).toBe(
      'https://github.com/acme/widgets/issues/27',
    );
    expect(publicActivityLocator('HTTPS://github.com/ada')).toBeUndefined();
  });
  it.each([
    'https://github.com/ada',
    'https://dev.to/ada',
    'https://forum.example.test/community/u/ada',
    'https://example.test/people/ada',
    'https://example.test/ada',
    'u/ada',
    'https://example.com/users/ada',
    'https://example.com/x?email=ada%40example.com',
    'ada@example.com',
    'https://user:pass@example.com/path',
  ])('withholds personal locator %s', (value) =>
    expect(publicActivityLocator(value)).toBeUndefined(),
  );
});

describe('descriptive analytics events', () => {
  const input = {
    sinkId: 'sink',
    activityId: 'activity',
    memberId: member.member_id,
    userId: member.member_id,
    connectionId: 'source',
    occurredAt: '2026-11-01T00:00:00Z',
    type: 'message',
    source: 'slack',
    ref: '#help',
    payload: { channel: 'C321', thread_ts: '123', text: 'never', title: 'private' },
    tags: ['Question'],
    config: AnalyticsSinkConfig.parse({ event_format: 'descriptive', include_titles: true }),
    personal: false,
  };
  it.each([
    ['github', 'pr', 'Pull Request Opened', 'GitHub', 'Development'],
    ['github', 'issue', 'Issue Opened', 'GitHub', 'Development'],
    ['github', 'star', 'Repository Starred', 'GitHub', 'Reaction'],
    ['discourse', 'post_created', 'Reply Posted', 'Discourse', 'Conversation'],
    ['circle', 'post_created', 'Post Created', 'Circle', 'Conversation'],
    [
      'gainsight-cc',
      'gainsight-cc.productUpdate.created',
      'Product Update Created',
      'Gainsight Customer Communities',
      'Content',
    ],
    ['generic', 'event_attended', 'Event Attended', 'Zoom', 'Event'],
    ['gradual', 'gradual.event_attended', 'Event Attended', 'Gradual', 'Event'],
    ['stackoverflow', 'answer', 'Answer Posted', 'Stack Overflow', 'Conversation'],
  ])('labels %s %s', (source, type, action, label, category) => {
    const event = analyticsActivityEvent({
      ...input,
      type,
      source,
      connector: source === 'generic' ? 'piece:zoom' : source,
      ref: null,
      payload: {},
    });
    expect(event.name).toBe(`Community: ${action}`);
    expect(event.properties).toMatchObject({
      'Community Source': label,
      'Community Activity Category': category,
      'Community Is Contribution': true,
    });
  });
  const equivalents: [action: string, types: [source: string, type: string][]][] = [
    [
      'Post Created',
      [
        ['circle', 'post_created'],
        ['bettermode', 'bettermode.post.published'],
        ['generic', 'post'],
        ['gradual', 'gradual.forum_post_created'],
      ],
    ],
    [
      'Comment Posted',
      [
        ['vanilla', 'vanilla.comment.created'],
        ['circle', 'comment_created'],
        ['gradual', 'gradual.forum_comment_created'],
      ],
    ],
    [
      'Article Published',
      [
        ['dev', 'article'],
        ['gainsight-cc', 'gainsight-cc.article.created'],
      ],
    ],
    [
      'Member Joined',
      [
        ['bevy', 'community_joined'],
        ['bettermode', 'bettermode.member.created'],
        ['flarum', 'member_joined'],
      ],
    ],
    [
      'Account Created',
      [
        ['generic', 'created_account'],
        ['generic', 'user_created'],
      ],
    ],
    ['Account Deleted', [['bevy', 'community_account_deleted']]],
    [
      'Account Activated',
      [
        ['generic', 'activated'],
        ['gradual', 'gradual.user_activated'],
      ],
    ],
    [
      'Onboarding Completed',
      [
        ['generic', 'completed_onboarding'],
        ['gradual', 'gradual.user_onboarded'],
      ],
    ],
    [
      'Member Signed In',
      [
        ['generic', 'signed_in'],
        ['generic', 'logged_in'],
      ],
    ],
  ];
  it.each(equivalents)('gives equivalent connector types one %s event', (action, types) => {
    for (const [source, type] of types)
      expect(
        analyticsActivityEvent({ ...input, source, type, ref: null, payload: {} }).name,
        `${source} ${type}`,
      ).toBe(`Community: ${action}`);
  });
  it('names the channel of a live Slack webhook row like a backfilled one', () => {
    const live = analyticsActivityEvent({
      ...input,
      ref: 'C321',
      payload: { channel: 'C321', channel_name: 'help' },
    });
    expect(live.properties).toMatchObject({
      'Community Channel': '#help',
      'Community Channel ID': 'C321',
      'Community Is Reply': false,
    });
    expect(live.properties).not.toHaveProperty('Community Reference');
    expect(analyticsActivityEvent(input).properties).toMatchObject({
      'Community Channel': live.properties?.['Community Channel'],
      'Community Channel ID': live.properties?.['Community Channel ID'],
    });
  });
  it.each(['café', '日本語', 'equipo-ñ'])(
    'keeps the same Slack channel label for %s in history and live events',
    (name) => {
      const history = analyticsActivityEvent({ ...input, ref: `#${name}` });
      const live = analyticsActivityEvent({
        ...input,
        ref: 'C321',
        payload: { ...input.payload, channel_name: name },
      });
      expect(history.properties?.['Community Channel']).toBe(`#${name}`);
      expect(history.properties).toEqual(live.properties);
      expect(
        analyticsActivityEvent({ ...input, ref: '#private name' }).properties,
      ).not.toHaveProperty('Community Channel');
      expect(publicActivityLocator(`#${name}`)).toBeUndefined();
    },
  );
  it('recognises numeric Slack reply parents without classifying roots as replies', () => {
    for (const parent of [1750062131.125, '1750062131.125', undefined, null, 0, '']) {
      const event = analyticsActivityEvent({
        ...input,
        payload: { channel: 'C321', thread_ts: parent },
      });
      expect(event.properties?.['Community Is Reply']).toBe(Boolean(parent));
    }
  });
  it('keeps data out of event names and honours the title gate', () => {
    const event = analyticsActivityEvent({
      ...input,
      type: 'custom.ada@example.com',
      source: 'generic',
      connector: 'private',
      ref: 'https://example.test/u/ada',
      payload: {
        title: 'private',
        channel_name: 'never',
        url: 'https://example.test/u/ada',
        body: 'never',
      },
    });
    expect(event.name).toBe('Community: Other Activity Recorded');
    expect(JSON.stringify(event)).not.toMatch(/ada|private|never/);
    expect(
      analyticsActivityEvent({ ...input, personal: true }).properties?.['Community Title'],
    ).toBe('private');
    expect(
      analyticsActivityEvent({
        ...input,
        personal: true,
        config: { ...input.config, include_titles: false },
      }).properties,
    ).not.toHaveProperty('Community Title');
  });
  it('exports a badge as learning without counting a contribution', () => {
    expect(analyticsActivityEvent({ ...input, type: 'badge_granted' }).properties).toMatchObject({
      'Community Activity Category': 'Learning',
      'Community Is Contribution': false,
    });
  });
  it('uses channel labels across sources without disclosing Discord thread titles', () => {
    const discord = {
      ...input,
      source: 'discord',
      ref: null,
      payload: { channel_id: '123', channel_name: 'support' },
    };
    const event = analyticsActivityEvent(discord);
    expect(event.name).toBe(analyticsActivityEvent(input).name);
    expect(event.properties).toMatchObject({
      'Community Channel': '#support',
      'Community Is Reply': false,
    });
    expect(
      analyticsActivityEvent({ ...discord, payload: { ...discord.payload, thread_id: '123' } })
        .properties,
    ).not.toHaveProperty('Community Channel');
    expect(analyticsActivityEvent({ ...input, type: 'membership' }).properties).toMatchObject({
      'Community Activity Category': 'Membership and Account',
      'Community Is Contribution': false,
    });
  });
  it('separates useful locations from opaque IDs and preserves stable inserts across formats', () => {
    const issue = {
      ...input,
      type: 'issue',
      source: 'github',
      ref: 'acme/widgets#12',
      payload: { repo: 'acme/widgets' },
    };
    const event = analyticsActivityEvent(issue);
    expect(event.properties).toMatchObject({
      'Community Repository': 'acme/widgets',
      'Community Reference': 'acme/widgets#12',
    });
    expect(event.insertId).toBe(
      analyticsActivityEvent({ ...issue, config: AnalyticsSinkConfig.parse({}) }).insertId,
    );
    expect(analyticsActivityEvent({ ...input, adapter: 'posthog' })).toMatchObject({
      name: 'community_message_sent',
      properties: { community_source: 'Slack', community_channel: '#help' },
    });
  });
  it.each([
    ['discourse', 'topic_created', false],
    ['discourse', 'post_created', true],
    ['flarum', 'post_created', true],
    ['circle', 'post_created', false],
    ['gradual', 'gradual.forum_comment_created', true],
  ] as const)(
    'distinguishes %s %s without exporting restricted categories',
    (source, type, reply) => {
      const event = analyticsActivityEvent({
        ...input,
        source,
        type,
        ref: null,
        personal: true,
        payload: { category: 'staff-only', category_id: 634 },
      });
      expect(event.properties?.['Community Is Reply']).toBe(reply);
      expect(JSON.stringify(event)).not.toContain('staff-only');
      expect(event.properties).not.toHaveProperty('Community Forum Category');
    },
  );
  it.each(['classic', 'descriptive'] as const)(
    'reserves every %s event property as a Mixpanel group type',
    async (event_format) => {
      const payloads = [
        { source: 'slack', payload: { channel: 'C321', channel_name: 'help', thread_ts: '1' } },
        { source: 'github', type: 'issue', payload: { repo: 'acme/widgets' } },
        { source: 'discourse', type: 'post_created', payload: { channel: 'support' } },
      ];
      const keys = new Set(
        payloads.flatMap(({ payload, ...activity }) =>
          Object.keys(
            analyticsActivityEvent({
              ...input,
              ...activity,
              adapter: 'mixpanel',
              ref: 'acme/widgets#12',
              payload: { ...payload, url: 'https://github.com/acme/widgets', title: 'Title' },
              personal: true,
              config: AnalyticsSinkConfig.parse({ event_format, include_titles: true }),
            }).properties ?? {},
          ),
        ),
      );
      expect(keys.size).toBe(event_format === 'classic' ? 9 : 15);
      for (const group_type of keys)
        await expect(
          validateAnalyticsConfig({} as TenantTx, sinkMappingById('mixpanel'), {
            user_key: 'member_id',
            groups: true,
            group_type,
            event_format,
          }),
          group_type,
        ).rejects.toThrow(/group_type/);
    },
  );
  it('sends chart dimensions and vendor identifiers through Mixpanel strict import', async () => {
    const event = analyticsActivityEvent({ ...input, adapter: 'mixpanel' });
    let sent: unknown;
    const [outcome] = await analyticsAdapter('mixpanel').track(
      {
        credentials: { projectToken: 'test' },
        config: {},
        now: () => new Date('2026-11-02T00:00:00Z'),
        fetch: async (_url, init) => {
          sent = JSON.parse(String(init?.body));
          return Response.json({ code: 200, status: 'OK', num_records_imported: 1 });
        },
      },
      [event],
      { batch: false },
    );
    expect(outcome?.status).toBe('ok');
    expect(sent).toEqual([
      {
        event: 'Community: Message Sent',
        properties: {
          'Community Source': 'Slack',
          'Community Channel': '#help',
          'Community Channel ID': 'C321',
          'Community Activity Category': 'Conversation',
          'Community Is Reply': true,
          'Community Is Contribution': true,
          'Community Activity Tags': ['Question'],
          connection_id: 'source',
          ocmgr_member_id: member.member_id,
          ocmgr_activity_id: 'activity',
          ip: 0,
          time: Date.parse(input.occurredAt),
          distinct_id: member.member_id,
          $insert_id: event.insertId,
        },
      },
    ]);
  });
});

// Warehouses share the locator rules but have an explicit nullable schema.
import { warehouseActivityRow } from '../src/sinks/warehouse-activity.js';

it('warehouse activity rows gate titles, refuse unsafe locators and retain tombstone structure', () => {
  const input = {
    sinkId: 's',
    activityId: 'a',
    memberId: 'm',
    userId: 'm',
    type: 'github.issue_opened',
    source: 'github',
    connectionId: 'c',
    occurredAt: '2026-11-09T12:00:00Z',
    version: 'v',
    ref: 'https://example.com/users/ada',
    payload: {
      title: 'Private title',
      text: 'Never copy',
      repo: 'org/repo',
      url: 'https://example.com/?email=ada',
    },
    tags: ['a'],
    groups: ['org'],
    config: AnalyticsSinkConfig.parse({ include_titles: true }),
    personal: false,
  };
  for (const size of [1022, 1023, 1024]) {
    const prefix = 'x'.repeat(size);
    const expected = size === 1022 ? `${prefix}🎲` : prefix;
    const long = { ...input, personal: true, payload: { title: `${prefix}🎲 review` } };
    expect(warehouseActivityRow(long).title).toBe(expected);
    expect(
      analyticsActivityEvent({
        ...long,
        adapter: 'segment',
        config: { ...long.config, event_format: 'descriptive' },
      }).properties?.community_title,
    ).toBe(expected);
  }
  const publicRow = warehouseActivityRow(input);
  expect(publicRow).toMatchObject({
    activity_id: 'a',
    member_id: 'm',
    title: null,
    ref: null,
    url: null,
    container: 'org/repo',
    redacted: false,
  });
  expect(warehouseActivityRow({ ...input, personal: true })).toMatchObject({
    title: 'Private title',
  });
  expect(
    warehouseActivityRow({ ...input, personal: true, config: AnalyticsSinkConfig.parse({}) }),
  ).toMatchObject({ title: null });
  const tomb = warehouseActivityRow({ ...input, personal: true, redacted: true });
  expect(tomb).toMatchObject({
    activity_id: 'a',
    member_id: 'm',
    type: 'github.issue_opened',
    occurred_at: '2026-11-09T12:00:00.000Z',
    version: 'v',
    title: null,
    container: null,
    ref: null,
    url: null,
    tags: [],
    organisation_ids: [],
    redacted: true,
  });
  expect(JSON.stringify(tomb)).not.toMatch(/Private title|Never copy/);
});

it.each(['Amplitude', 'Segment', 'Mixpanel', 'PostHog'])(
  'exposes %s hold IDs and warning without claiming a vendor receipt',
  (vendor) => {
    const deletion = AnalyticsErasure.parse({
      state: 'awaiting_admin_confirmation',
      userIds: ['ada@example.com'],
      vendorStatus: 'unknown',
      confirmation: { userIds: ['ada@example.com'] },
    });
    const row = {
      id: 'delivery',
      status: 'pending',
      action: 'redact',
      lastError: 'awaiting_admin_confirmation',
      deletion,
      createdAt: new Date(),
      updatedAt: new Date(),
      sentAt: null,
    } as DeliveryRow;
    const view = deliveryView(row, undefined, vendor);
    expect(view.hint).toBe(
      `Confirming asks ${vendor} to delete everything it holds for this user ID, including your own product data that Datum never sent. Close instead if you only want Datum to stop sending.`,
    );
    expect(view.deletion?.confirmation?.userIds).toEqual(['ada@example.com']);
    expect(deliveryView({ ...row, status: 'skipped' }).hint).toBeUndefined();
    expect(analyticsErasureWarning('Vendor')).toContain('asks Vendor to delete');
  },
);

it('retains vendor references and counts alongside admin confirmation', () => {
  const receipt = {
    state: 'requested',
    userIds: ['ada@example.com'],
    vendorStatus: 'partially_queued',
    references: ['reg-123', 'task-123'],
    counts: { persons_queued_for_deletion: 1 },
    confirmation: { userIds: ['ada@example.com'], confirmedAt: '2026-11-09T12:00:00Z' },
  };
  expect(AnalyticsErasure.parse(receipt)).toEqual(receipt);
});
