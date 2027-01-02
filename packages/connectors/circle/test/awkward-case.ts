import {
  type Case,
  collect,
  context,
  now,
  page,
  request,
  transport,
} from '../../registry/test/awkward.js';
import { CircleConfig, createCircleConnector } from '../src/index.js';
export default [
  {
    kind: 'circle',
    gaps: {
      refuses: /empty non-terminal page/,
      reason: 'An empty page that promises more looks like a source that is not moving on.',
    },
    repeatStops: [
      {
        inputs: ['twice', 'pages', 'overlap'],
        error:
          'Error: Circle returned duplicate or overlapping page IDs; restart with cursor null and reconcile counts.',
        reason:
          'Circle refuses duplicate members and repeated pages. Posts are oldest first so a partial overlap can hide a gap.',
      },
    ],

    name: true,
    title: true,
    fallback: true,
    unrelatedHook: 'Live event attendance observations carry no activity ID',
    read({ rows, size }) {
      const members = rows.map((r) => ({
        id: Number(r.author),
        user_id: Number(r.author),
        community_id: 42,
        name: r.name,
        first_name: r.fallback,
        headline: r.title,
        profile_url: r.url,
        member_since: r.time,
        created_at: r.time,
        updated_at: now,
        active: true,
      }));
      const posts = rows.map((r) => ({
        id: Number(r.id),
        user_id: Number(r.author),
        community_id: 42,
        user_name: r.name,
        space_id: 4,
        status: 'published',
        created_at: r.time,
        published_at: r.time,
        url: r.url,
        body: { body: r.text },
      }));
      const fetch = transport((u) => {
        if (u.pathname.endsWith('/community')) return { id: 42 };
        if (u.pathname.endsWith('/events/30'))
          return {
            id: 30,
            name: 'Event',
            space: { id: 20, community_id: 42 },
            starts_at: now,
            location_type: 'live_room',
          };
        const member = members.find((m) => u.pathname.endsWith(`/community_members/${m.id}`));
        if (member) return member;
        const n = Number(u.searchParams.get('page') ?? 1);
        const list = u.pathname.endsWith('/community_members')
          ? members
          : u.pathname.endsWith('/posts')
            ? posts
            : [];
        return {
          page: n,
          per_page: size,
          has_next_page: n * size < list.length,
          records: page<unknown>(list, size, n),
        };
      });
      let clock = Date.parse(now);
      const ctx = context(
        CircleConfig.parse({
          communityId: '42',
          monthlyRequestBudget: 100,
          pageSize: size,
          attendanceEvents: [{ eventId: '30', spaceId: '20' }],
        }),
        { token: 'token' },
      );
      ctx.processingNow = () => {
        clock += 2000;
        return new Date(clock).toISOString();
      };
      return collect(
        createCircleConnector({ fetch }),
        ctx,
        members.map((m) =>
          request({
            type: 'live_event_ended',
            data: { event_id: 30, space_id: 20, community_id: 42, community_member_id: m.id },
          }),
        ),
      );
    },
  },
  {
    kind: 'circle',
    gaps: {
      refuses: /empty non-terminal page/,
      reason: 'An empty page that promises more looks like a source that is not moving on.',
    },
    repeatStops: [
      {
        inputs: ['twice', 'pages'],
        error:
          'Error: Circle returned duplicate or overlapping page IDs; restart with cursor null and reconcile counts.',
        reason:
          'Circle checks RSVP page IDs before checkpointing a roster. A repeated whole page cannot advance it.',
      },
    ],

    variant: 'rsvp',
    unrelatedHook: 'Circle live attendance does not report RSVP activity',
    newest: true,
    name: true,
    title: true,
    read({ rows, size }) {
      const answers = rows.map((r) => ({
        id: Number(r.id),
        event_id: 30,
        community_member_id: 10,
        contact_type: 'CommunityMember',
        rsvp_date: r.time,
        rsvp_status: r.id === '101' ? 'yes' : 'no',
        member_name: r.name,
        member_headline: r.title,
        member_avatar_url: r.url,
      }));
      const fetch = transport((u) => {
        if (u.pathname.endsWith('/community')) return { id: 42 };
        const n = Number(u.searchParams.get('page') ?? 1);
        const list = u.pathname.endsWith('/community_members')
          ? [{ id: 10, user_id: 77, community_id: 42, created_at: now, updated_at: now }]
          : u.pathname.endsWith('/events')
            ? [{ id: 30, name: 'Event', space: { id: 20, community_id: 42 }, starts_at: now }]
            : u.pathname.endsWith('/event_attendees')
              ? answers
              : [];
        return {
          page: n,
          per_page: size,
          count: list.length,
          has_next_page: n * size < list.length,
          records: page<unknown>(list, size, n),
        };
      });
      let clock = Date.parse(now);
      const ctx = context(
        CircleConfig.parse({
          communityId: '42',
          monthlyRequestBudget: 100,
          pageSize: size,
          posts: false,
          comments: false,
        }),
        { token: 'token' },
      );
      ctx.processingNow = () => {
        clock += 2000;
        return new Date(clock).toISOString();
      };
      return collect(createCircleConnector({ fetch }), ctx);
    },
  },
] satisfies Case[];
