import type { Digest } from '../src/api/queries/digest.js';

export function digestFixture(): Digest {
  return {
    as_of: '2026-10-20T10:00:00Z',
    period: { kind: 'week', start: '2026-10-12T00:00:00Z', end: '2026-10-19T00:00:00Z' },
    previous: { start: '2026-10-05T00:00:00Z', end: '2026-10-12T00:00:00Z' },
    team_excluded: 12,
    kpis: {
      active_members: { value: 412, previous: 389 },
      new_members: { value: 23, previous: 19 },
      returning_members: { value: 389, previous: 389 },
      contributions: { value: 1204, previous: 1241 },
      median_first_reply: {
        seconds: 19200,
        previous_seconds: 19500,
        known_threads: 38,
        answered_threads: 31,
      },
      last_event_at: '2026-10-18T10:00:00Z',
    },
    needs_you: {
      open: 4,
      items: [
        {
          kind: 'review',
          open: true,
          count: 143,
          high_confidence: 37,
          oldest_open_at: '2026-10-01T00:00:00Z',
        },
        {
          kind: 'unanswered',
          open: true,
          count: 14,
          capped: false,
          window_days: 90,
          reply_sla_hours: 24,
          by_source: { discourse: 9, slack: 5 },
          oldest: {
            activity_id: 'activity-1',
            title: 'Retry backoff for webhook deliveries',
            at: '2026-10-17T00:00:00Z',
          },
        },
        {
          kind: 'newcomers',
          open: true,
          count: 23,
          at_known_organisations: 6,
          top_organisation: { key: 'domain:acme.test', name: 'Acmelabs', count: 2 },
        },
        {
          kind: 'routing',
          open: true,
          connection_id: 'c-slack',
          can_post: false,
          can_dm: false,
          enabled_rules: 0,
          delivered: 0,
          skipped: 0,
        },
        {
          kind: 'sources',
          open: false,
          total: 6,
          needing_attention: 0,
          oldest_success_at: '2026-10-20T09:48:00Z',
          problems: [],
        },
      ],
    },
    text: 'Community, 12–18 Oct (excludes 12 team)\nActive members 412\nNeeds you: 4 items',
  };
}
