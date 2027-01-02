import type { BackfillPage, Connector, ConnectorSetup } from '@ocmgr/core';
import { ConnectorCheckpointError, verificationFailure } from '@ocmgr/core';
import { z } from 'zod';
import { BettermodeClient, type Fetch } from './client.js';
import { BettermodeConfig, BettermodeCursor, scope, type Task } from './config.js';
import {
  assertNetwork,
  type Ctx,
  event,
  MEMBER_FIELDS,
  PAGE_INFO,
  POST_FIELDS,
  post,
  profile,
} from './parse.js';
import { postThread } from './thread-ref.js';
import { decode, parseWebhook, verifyWebhook, webhookIntake } from './webhook.js';

export * from './client.js';
export * from './config.js';
export * from './webhook.js';
export const bettermodeSetup: ConnectorSetup = {
  ownApp: {
    vendor: 'Bettermode',
    connectLabel: 'Save and verify app',
    steps: [
      {
        title: 'Create and install your app',
        instruction:
          'Create, publish and install the app on your network. Select its US or EU region.',
        values: [],
        link: {
          url: 'https://developers.bettermode.com/docs/guide/graphql/authentication/app/',
          label: 'Open Bettermode app guide',
        },
      },
      {
        title: 'Save the app credentials',
        instruction:
          'Copy the app credentials, network ID and signing secret. Datum keeps secrets encrypted.',
        values: [],
        inputs: ['networkId', 'region', 'clientId', 'clientSecret', 'signingSecret'],
      },
      {
        title: 'Add the webhook',
        instruction:
          'Prepare the webhook URL in Datum after saving. Register these eight subscriptions. The portal also sends a signed TEST challenge, which Datum answers automatically. Validate private spaces and inactive members before production use.',
        values: [
          {
            label: 'Webhook URL',
            kind: 'after_connect',
            note: 'Shown after saving. Choose Webhook URL in Datum to get the exact connection URL.',
          },
          {
            label: 'Subscriptions',
            kind: 'events',
            value: [
              'member.created',
              'member.verified',
              'member.updated',
              'post.published',
              'reaction.added',
              'reaction.removed',
              'space_membership.created',
              'space_membership.deleted',
            ],
          },
        ],
        afterConnect: true,
        link: {
          url: 'https://developers.bettermode.com/docs/guide/webhooks/getting-started/',
          label: 'Open Bettermode webhook guide',
        },
      },
    ],
  },
  auth: { kind: 'secret' },
  inputs: [
    { name: 'networkId', label: 'Bettermode network ID', kind: 'string', required: true },
    { name: 'region', label: 'API region (us or eu)', kind: 'string', required: false },
    { name: 'clientId', label: 'App client ID', kind: 'secret', required: true },
    { name: 'clientSecret', label: 'App client secret', kind: 'secret', required: true },
    { name: 'signingSecret', label: 'App signing secret', kind: 'secret', required: false },
    {
      name: 'spaceIds',
      label: 'Optional post space scope (JSON array)',
      kind: 'json',
      required: false,
    },
    { name: 'pageSize', label: 'Page size (1–20)', kind: 'json', required: false },
    {
      name: 'discoveryAfter',
      label: 'Continue space discovery after cursor',
      kind: 'string',
      required: false,
      description:
        'Optional nextCursor from a previous discovery response. Discovery reads at most 10 pages; omit this setting to start again.',
    },
  ],
  humanSteps: [
    {
      human_url: 'https://developers.bettermode.com/docs/guide/graphql/authentication/app/',
      what_to_say:
        'Create, publish and install your app on the network. Store clientId and clientSecret in the connection vault; select its US or EU region.',
    },
    {
      human_url: 'https://developers.bettermode.com/docs/guide/webhooks/getting-started/',
      what_to_say:
        'Store the app signingSecret and register the Datum webhook URL. Subscribe to member.created/verified/updated, post.published, reaction.added/removed, and space_membership.created/deleted. Validate private spaces and inactive members in a tenant pilot before production use.',
    },
  ],
  verify: {
    description:
      'Authenticate the installed app, confirm network identity and probe member/post/space GraphQL reads.',
  },
};
const warning =
  'Tenant acceptance is pending: default member visibility, private spaces and webhook delivery require validation. Historical reaction dates and removed memberships are unavailable from the selected public read schema; no automatic polling is enabled.';
const pageSchema = z.object({
  nodes: z.array(z.unknown()).max(100),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
});
export function readPage(value: unknown, after: string | null) {
  const page = pageSchema.parse(value);
  const next = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  if (page.pageInfo.hasNextPage && (!next || next === after || !page.nodes.length))
    throw new Error('Bettermode pagination did not advance.');
  return { nodes: page.nodes, next: next ?? null };
}
const MEMBERS = `query OcmgrMembers($limit:Int!,$after:String) { members(limit:$limit,after:$after) { nodes { ${MEMBER_FIELDS} } ${PAGE_INFO} } }`;
const SPACES = `query OcmgrSpaces($limit:Int!,$after:String) { spaces(limit:$limit,after:$after) { nodes { id name } ${PAGE_INFO} } }`;
function task(stream: Task['stream'], extra: Partial<Task> = {}): Task {
  return { stream, after: null, ancestors: [], seenCursors: [], ...extra };
}
/**
 * How many recently used page cursors the cycle guard remembers. The guard is a
 * set-membership test, so a window catches every cycle shorter than it and an
 * unbounded list would bloat the stored cursor.
 */
const SEEN_CURSOR_WINDOW = 200;

/** The cursor schema's own bound on pending work, enforced before it is parsed. */
const MAX_TASKS = 10000;

export function createBettermodeConnector(
  options: { fetch?: Fetch } = {},
): Connector<BettermodeConfig, BettermodeCursor> {
  const client = (ctx: Ctx) => new BettermodeClient(ctx, options.fetch);
  return {
    name: 'bettermode',
    source: 'bettermode',
    durableState: true,
    identityScopeKeys: ['networkId', 'region'],
    webhookSecretKey: 'signingSecret',
    setup: bettermodeSetup,
    configSchema: BettermodeConfig,
    cursorSchema: BettermodeCursor,
    verifyWebhook,
    webhookIntake,
    async handleWebhook(ctx, req) {
      if (!ctx.webhookVerified) verifyWebhook(ctx, req);
      // Apply space scope and publication/anonymous checks before optional network enrichment.
      const output = parseWebhook(ctx, req);
      const envelope = decode(ctx, req);
      const object = envelope.data.object;
      let parent: unknown;
      if (
        output.activities.length > 0 &&
        envelope.data.name === 'post.published' &&
        object &&
        typeof object === 'object' &&
        'repliedToId' in object &&
        typeof object.repliedToId === 'string' &&
        !('repliedTo' in object) &&
        !('isAnonymous' in object && object.isAnonymous === true)
      ) {
        const result = await client(ctx).query(
          'query OcmgrParent($id: ID!) { post(id: $id) { id networkId spaceId createdById isAnonymous repliedToId } }',
          { id: object.repliedToId },
        );
        // A nullable parent can have been removed since publication. The signed reply
        // still has its own author/time/parent ID; unknown API errors must still fail.
        if (result.post === null) return output;
        const parsed = z
          .object({
            id: z.string(),
            networkId: z.string(),
            spaceId: z.string().nullish(),
            createdById: z.string(),
            isAnonymous: z.boolean(),
            repliedToId: z.string().nullish(),
          })
          .parse(result.post);
        assertNetwork(ctx, parsed.networkId);
        if (parsed.id !== object.repliedToId) throw new Error('Bettermode parent post mismatch.');
        // Apply the same space scope as the backfill: attributing a parent in
        // an excluded space would leak its author's account id. The reply is
        // ingested without the parent's author when that space is out of scope.
        if (
          ctx.config.spaceIds.length &&
          (parsed.spaceId == null || !ctx.config.spaceIds.includes(parsed.spaceId))
        )
          return output;
        parent = parsed;
      }
      const result = parent ? parseWebhook(ctx, req, parent) : output;
      for (const event of result.activities) {
        const id = event.payload.postId;
        if (typeof id !== 'string') continue;
        const thread = await postThread(
          ctx,
          id,
          async (id) =>
            (
              await client(ctx).query(
                'query OcmgrThreadParent($id: ID!) { post(id: $id) { id networkId spaceId repliedToId } }',
                { id },
              )
            ).post,
          envelope.data.name === 'post.published'
            ? [
                {
                  id,
                  networkId: envelope.networkId,
                  spaceId: event.payload.spaceId,
                  repliedToId: event.payload.parentPostId,
                },
                ...(parent ? [parent] : []),
              ]
            : [],
        );
        if (thread) event.payload.thread_ref = thread;
      }
      return result;
    },
    async logo(ctx) {
      const image = z.object({ url: z.string().trim().nullish() }).nullish();
      const network = z
        .object({ id: z.string(), favicon: image, logo: image })
        .parse(
          (
            await client(ctx).query(
              'query OcmgrLogo { network { id favicon { ... on Image { url } } logo { ... on Image { url } } } }',
            )
          ).network,
        );
      assertNetwork(ctx, network.id);
      // The favicon is the square one; the logo is usually a wide wordmark.
      const url = network.favicon?.url || network.logo?.url;
      return url ? { url } : null;
    },
    async verify(ctx) {
      try {
        const api = client(ctx);
        const network = z
          .object({ id: z.string(), name: z.string().optional() })
          .parse((await api.query('query OcmgrNetwork { network { id name } }')).network);
        assertNetwork(ctx, network.id);
        const members = readPage((await api.query(MEMBERS, { limit: 1 })).members, null);
        for (const member of members.nodes) profile(ctx, member);
        readPage((await api.query(SPACES, { limit: 1 })).spaces, null);
        const posts = readPage(
          (
            await api.query(
              `query OcmgrPostProbe { posts(limit:1) { nodes { ${POST_FIELDS} } ${PAGE_INFO} } }`,
            )
          ).posts,
          null,
        );
        for (const item of posts.nodes) post(ctx, item);
        return {
          ok: true,
          message: 'Bettermode network and read queries verified. Full coverage was not checked.',
          details: { networkId: network.id, coverageVerified: false, warnings: [warning] },
        };
      } catch (error) {
        return {
          ok: false,
          message: verificationFailure('bettermode', error),
          details: {},
        };
      }
    },
    async discover(ctx) {
      const api = client(ctx);
      let after: string | null = ctx.config.discoveryAfter ?? null;
      const seen = new Set<string>(after ? [after] : []);
      const spaces: unknown[] = [];
      let pages = 0;
      do {
        const p = readPage(
          (await api.query(SPACES, { limit: ctx.config.pageSize, after })).spaces,
          after,
        );
        spaces.push(...p.nodes.map((n) => z.object({ id: z.string(), name: z.string() }).parse(n)));
        after = p.next;
        if (after && seen.has(after)) throw new Error('Bettermode space cursor repeated.');
        if (after) seen.add(after);
        pages++;
      } while (after && pages < 10);
      return {
        spaces,
        hasMore: Boolean(after),
        nextCursor: after,
        warnings: [
          warning,
          ...(after
            ? [
                'Space discovery stopped after 10 pages. Set discoveryAfter to nextCursor and discover again.',
              ]
            : []),
        ],
      };
    },
    async backfill(ctx, input) {
      const current = input
        ? BettermodeCursor.parse(input)
        : {
            version: 1 as const,
            scope: scope(ctx.config),
            tasks: [task('members'), task('posts')],
          };
      if (current.scope !== scope(ctx.config))
        throw new ConnectorCheckpointError(
          'Bettermode scope changed; explicitly restart with a null cursor.',
        );
      const [work, ...remaining] = current.tasks;
      if (!work) throw new Error('Missing Bettermode task.');
      const api = client(ctx);
      if (
        ctx.config.spaceIds.length &&
        (work.stream === 'replies' || work.stream === 'reactions')
      ) {
        if (!work.postId) throw new Error('Missing Bettermode parent post.');
        const raw = (
          await api.query(
            'query OcmgrPostSpace($id: ID!) { post(id: $id) { id networkId spaceId } }',
            { id: work.postId },
          )
        ).post;
        const parent = z
          .object({ id: z.string(), networkId: z.string(), spaceId: z.string().nullish() })
          .nullable()
          .parse(raw);
        if (parent) {
          assertNetwork(ctx, parent.networkId);
          if (parent.id !== work.postId) throw new Error('Bettermode parent post mismatch.');
        }
        if (!parent?.spaceId || !ctx.config.spaceIds.includes(parent.spaceId)) {
          return {
            fragments: [],
            activities: [],
            stats: { skipped: 1 },
            nextCursor: remaining.length ? { ...current, tasks: remaining } : null,
            ...(remaining.length
              ? {}
              : { pieceStore: { ...ctx.pieceStore, 'bettermode:lastBackfillAt': ctx.now() } }),
          };
        }
      }
      let result: unknown;
      const variables: Record<string, unknown> = { limit: ctx.config.pageSize, after: work.after };
      if (work.stream === 'members') result = (await api.query(MEMBERS, variables)).members;
      else if (work.stream === 'reactions') {
        if (!work.postId || !work.reaction) throw new Error('Invalid Bettermode reaction cursor.');
        result = (
          await api.query(
            `query OcmgrReactions($limit:Int!,$after:String,$postId:ID!,$reaction:ID!) { postReactionParticipants(limit:$limit,after:$after,postId:$postId,reaction:$reaction) { nodes { participant { ${MEMBER_FIELDS} } } ${PAGE_INFO} } }`,
            { ...variables, postId: work.postId, reaction: work.reaction },
          )
        ).postReactionParticipants;
      } else if (work.stream === 'replies') {
        if (!work.postId) throw new Error('Invalid Bettermode reply cursor.');
        result = (
          await api.query(
            `query OcmgrReplies($limit:Int!,$after:String,$postId:ID!) { replies(limit:$limit,after:$after,postId:$postId,orderBy:createdAt) { nodes { ${POST_FIELDS} } ${PAGE_INFO} } }`,
            { ...variables, postId: work.postId },
          )
        ).replies;
      } else
        result = (
          await api.query(
            `query OcmgrPosts($limit:Int!,$after:String,$spaceIds:[ID!]) { posts(limit:$limit,after:$after,spaceIds:$spaceIds,orderBy:createdAt) { nodes { ${POST_FIELDS} } ${PAGE_INFO} } }`,
            {
              ...variables,
              ...(ctx.config.spaceIds.length ? { spaceIds: ctx.config.spaceIds } : {}),
            },
          )
        ).posts;
      const page = readPage(result, work.after);
      if (page.next && work.seenCursors.includes(page.next))
        throw new Error('Bettermode cursor cycle detected.');
      const children: Task[] = [];
      const output: BackfillPage<BettermodeCursor> = {
        fragments: [],
        activities: [],
        nextCursor: null,
        stats: { records: page.nodes.length },
        warnings: [warning],
      };
      // Unusable nodes, such as a member with no `updatedAt` or an unreadable
      // reaction participant, are counted rather than thrown. The cursor only
      // advances on a page that returns; throwing would replay the page forever.
      let skipped = 0;
      let skippedAuthors = 0;
      for (const node of page.nodes) {
        if (work.stream === 'members') {
          const fragments = profile(ctx, node);
          const m = z.object({ id: z.string(), createdAt: z.string() }).safeParse(node).data;
          if (!fragments || !m) {
            skipped++;
            continue;
          }
          output.fragments.push(...fragments);
          output.activities.push(event(ctx, 'member.created', m.id, m.createdAt, m.id, {}));
        } else if (work.stream === 'reactions') {
          const m = z.object({ participant: z.unknown().nullable() }).safeParse(node)
            .data?.participant;
          const fragments = m ? profile(ctx, m) : [];
          if (fragments === null) skipped++;
          else output.fragments.push(...fragments);
        } else {
          const parsed = post(ctx, node, work.stream === 'replies' ? work.postId : undefined);
          if (!parsed) {
            skipped++;
            continue;
          }
          if (parsed.skippedAuthor) skippedAuthors++;
          output.fragments.push(...parsed.fragments);
          output.activities.push(...parsed.activities);
          const p = parsed.row;
          if (p.status !== 'PUBLISHED' || !p.publishedAt) continue;
          const thread =
            !ctx.config.spaceIds.length && work.threadRootId !== undefined
              ? work.threadRootId
                ? `bettermode:post:${work.threadRootId}`
                : undefined
              : await postThread(
                  ctx,
                  p.id,
                  async (id) =>
                    (
                      await api.query(
                        'query OcmgrThreadParent($id: ID!) { post(id: $id) { id networkId spaceId repliedToId } }',
                        { id },
                      )
                    ).post,
                  [p],
                );
          if (thread) for (const event of parsed.activities) event.payload.thread_ref = thread;
          if (work.ancestors.includes(p.id))
            throw new Error('Bettermode reply graph contains a cycle.');
          const ancestors = [...work.ancestors, p.id];
          if (ancestors.length > 100)
            throw new Error('Bettermode reply depth exceeds supported bound.');
          if (p.repliesCount)
            children.push(
              task('replies', {
                postId: p.id,
                ancestors,
                threadRootId: thread?.slice('bettermode:post:'.length) ?? null,
              }),
            );
          for (const reaction of p.reactions ?? [])
            if (reaction.count)
              children.push(
                task('reactions', { postId: p.id, reaction: reaction.reaction, ancestors }),
              );
        }
      }
      if (skipped || skippedAuthors) output.stats.skipped = skipped + skippedAuthors;
      if (skipped)
        output.warnings?.push(
          `Bettermode skipped ${skipped} ${work.stream} record(s) with no usable identity or timestamp.`,
        );
      if (skippedAuthors)
        output.warnings?.push(
          `Bettermode skipped ${skippedAuthors} incomplete author profile(s) and kept the associated posts.`,
        );
      const tasks = [
        ...children,
        ...(page.next
          ? [
              {
                ...work,
                after: page.next,
                // Bound the cycle guard's stored history. The schema accepts
                // longer lists for compatibility; they shrink to the window
                // on their next write.
                seenCursors: [...work.seenCursors, page.next].slice(-SEEN_CURSOR_WINDOW),
              },
            ]
          : []),
        ...remaining,
      ];
      // A page can add more tasks than it removes. Without a bound, a large
      // network could exceed the cursor schema's limit and fail parsing on
      // every retry of the same page.
      //
      // Shed reaction lookups first: they contribute identity fragments, not
      // activity, so dropping one costs reactor coverage without losing a
      // record of what happened. The oldest deferred ones go first, and the
      // run says how many.
      if (tasks.length > MAX_TASKS) {
        let shed = 0;
        for (let i = tasks.length - 1; i >= 0 && tasks.length > MAX_TASKS; i -= 1) {
          if (tasks[i]?.stream !== 'reactions') continue;
          tasks.splice(i, 1);
          shed += 1;
        }
        if (shed) {
          output.stats.skippedReactionTasks = shed;
          output.warnings = [
            ...(output.warnings ?? []),
            `Bettermode's pending work exceeded ${MAX_TASKS} tasks; ${shed} reaction lookup(s) were dropped, so some reactors may be missing from the identity graph. Narrow spaceIds to cover them.`,
          ];
        }
        if (tasks.length > MAX_TASKS)
          throw new Error(
            `Bettermode pending work is ${tasks.length} tasks, over the bound of ${MAX_TASKS}, with no reaction lookups left to shed; narrow spaceIds and restart with a null cursor.`,
          );
      }
      output.nextCursor = tasks.length ? BettermodeCursor.parse({ ...current, tasks }) : null;
      output.pieceStore = {
        ...(ctx.pieceStore ?? {}),
        ...(!tasks.length ? { 'bettermode:lastBackfillAt': ctx.now() } : {}),
      };
      return output;
    },
  };
}
export const bettermodeConnector = createBettermodeConnector();
