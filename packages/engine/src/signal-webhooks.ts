import { createHash, randomUUID } from 'node:crypto';
import { movementPaused, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { type EventsClient, SIGNAL_TOPICS } from '@ocmgr/events';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { conflict, operationKey, pageInput, unavailable } from './operations-access.js';
import { deterministicId } from './sinks/shared.js';

const hooks = schema.signalWebhooks,
  deliveries = schema.signalDeliveries;
const text = z.string().trim().min(1).max(160);
const topics = z.array(z.enum(SIGNAL_TOPICS)).nonempty().max(SIGNAL_TOPICS.length);
const filters = z.strictObject({
  service: text.optional(),
  source: text.optional(),
  workflow: text.optional(),
  segment: z.uuid().optional(),
  activity: text.optional(),
});
export const webhookInput = z
  .strictObject({
    name: text,
    request_key: operationKey.optional(),
    url: z
      .url({ protocol: /^https$/ })
      .max(2048)
      .refine((s) => {
        // Refinements still run on a string `z.url()` has refused.
        const u = URL.parse(s);
        return u !== null && !(u.username || u.password || u.hash);
      }, 'Use an https:// address without credentials or a fragment.'),
    topics,
    filters: filters.default({}),
  })
  .superRefine((v, c) => {
    const ops = v.topics.some((t) => t.startsWith('attention.'));
    if (
      v.topics.some((t) => t.startsWith('attention.') !== ops) ||
      Object.keys(v.filters).some((k) => ops !== ['service', 'source'].includes(k))
    )
      c.addIssue({
        code: 'custom',
        message: 'Use separate subscriptions for analytics and workspace issues.',
      });
  });
const hook = z.object({
  id: z.uuid(),
  name: text,
  topics,
  filters,
  enabled: z.boolean(),
  tested: z.boolean(),
});
export const webhookCreated = z.object({ hook, signingSecret: z.string().nullable() });
export const webhookQuery = z.strictObject({
  ...pageInput,
  hook: z.uuid().optional(),
  state: text.optional(),
});
export const webhookOutput = z.object({
  topics: z.array(z.string()),
  hooks: z.array(hook),
  next: z.string().nullable(),
  deliveries: z.array(
    z.object({
      id: z.uuid(),
      hook: z.uuid(),
      topic: text,
      created: z.string(),
      state: text,
      attempts: z.number(),
      test: z.boolean(),
    }),
  ),
});
export const webhookActionInput = z.strictObject({
  id: z.uuid(),
  action: z.enum(['test', 'enable', 'disable', 'retry']),
});
export const webhookActionOutput = z.object({ id: z.uuid(), state: z.string() });
// Every property a receiver may need to map, as sent for a person in a group.
function outcomeSample(topic: string) {
  const plan = randomUUID();
  const start = new Date(Date.now() - 86_400_000).toISOString();
  const end = new Date().toISOString();
  const met = topic !== 'outcome.enrolled';
  return {
    subject_ref: signalSubject(randomUUID(), randomUUID()),
    case_id: randomUUID(),
    plan_id: plan,
    revision: 1,
    anchor_id: randomUUID(),
    eligible_at: start,
    deadline: end,
    as_of: met ? end : start,
    state: met ? 'met' : 'pending',
    ...(met ? { observed_id: randomUUID(), observed_at: end } : {}),
    outcome_name: 'Example outcome',
    experiment_id: `${plan}-1`,
    experiment_name: 'Example outcome',
    variation_id: 'B',
    variation_name: 'Example workflow',
    variation_workflow_id: `cr_${randomUUID()}`,
  };
}
const tenant = (id: string) => 'signal_' + id.replaceAll('-', '');
type Run = <T>(f: (tx: TenantTx) => Promise<T>) => Promise<T>;
export async function createSignalWebhook(
  run: Run,
  client: EventsClient | null | undefined,
  q: z.infer<typeof webhookInput>,
) {
  if (!client) return conflict('Webhook delivery is not configured on this instance.');
  const id = await run(async (tx) => {
    const id = q.request_key
      ? deterministicId('signal', tx.workspaceId, q.request_key)
      : randomUUID();
    const [reserved] = await tx
      .insert(hooks)
      .values({
        id,
        name: q.name,
        destination: '',
        topics: [...new Set(q.topics)],
        filters: q.filters,
      })
      .onConflictDoNothing()
      .returning({ id: hooks.id });
    if (!reserved)
      return conflict(
        'This setup was already requested. Check the webhook list before trying again.',
      );
    return id;
  });
  const created = await client.createDestination(tenant(id), {
    type: 'webhook',
    topics: '*',
    config: { url: q.url },
  });
  try {
    return await run(async (tx) => {
      const [row] = await tx
        .update(hooks)
        .set({ destination: created.destination.id })
        .where(eq(hooks.id, id))
        .returning();
      return { hook: hook.parse(row), signingSecret: created.signingSecret ?? null };
    });
  } catch (error) {
    await client.deleteDestination(tenant(id), created.destination.id).catch(() => undefined);
    throw error;
  }
}
export async function listSignalWebhooks(tx: TenantTx, q: z.infer<typeof webhookQuery>) {
  const items = await tx
    .select()
    .from(hooks)
    .where(sql`destination<>''`)
    .orderBy(desc(hooks.createdAt));
  const rows = await tx
    .select()
    .from(deliveries)
    .where(
      and(
        q.hook ? eq(deliveries.hookId, q.hook) : undefined,
        q.state ? eq(deliveries.state, q.state) : undefined,
        sql`created_at>now()-interval '14 days' and state<>'erased'`,
        q.cursor
          ? sql`(created_at,id)<(select created_at,id from signal_deliveries where id=${q.cursor})`
          : undefined,
      ),
    )
    .orderBy(desc(deliveries.createdAt), desc(deliveries.id))
    .limit(q.limit + 1);
  return {
    topics: [...SIGNAL_TOPICS],
    hooks: items.map((h) => hook.parse(h)),
    next: rows.length > q.limit ? (rows[q.limit - 1]?.id ?? null) : null,
    deliveries: rows.slice(0, q.limit).map((d) => ({
      id: d.id,
      hook: d.hookId,
      topic: d.topic,
      created: d.createdAt.toISOString(),
      state: d.state,
      attempts: d.attempts,
      test: d.test,
    })),
  };
}
export async function changeSignalWebhook(tx: TenantTx, q: z.infer<typeof webhookActionInput>) {
  if (q.action === 'retry') {
    const [d] = await tx
      .update(deliveries)
      .set({ state: 'retry', attempts: 0, nextTry: new Date() })
      .where(
        and(
          eq(deliveries.id, q.id),
          sql`state='failed' and created_at>now()-interval '14 days' and (test or exists(select from signal_webhooks where id=hook_id and enabled))`,
        ),
      )
      .returning();
    if (!d) return unavailable();
    return { id: d.id, state: d.state };
  }
  const [h] = await tx.select().from(hooks).where(eq(hooks.id, q.id)).for('update');
  if (!h?.destination) return unavailable();
  if (q.action === 'test') {
    const topic = h.topics[0] ?? unavailable();
    const [d] = await tx
      .insert(deliveries)
      .values({
        hookId: h.id,
        topic,
        test: true,
        data: topic.startsWith('attention.')
          ? {
              item_id: randomUUID(),
              kind: 'issue',
              episode: 1,
              revision: 1,
              source: 'connection',
              service: 'example',
              state: 'open',
              affected_count: 1,
            }
          : topic.startsWith('outcome.')
            ? outcomeSample(topic)
            : { example: true },
      })
      .returning();
    return { id: d?.id ?? unavailable(), state: 'queued' };
  }
  const enabled = q.action === 'enable';
  if (enabled && !h.tested)
    return conflict('Wait for a successful test in Outbox before enabling.');
  await tx.update(hooks).set({ enabled }).where(eq(hooks.id, h.id));
  if (!enabled)
    await tx
      .update(deliveries)
      .set({ nextTry: null, state: 'cancelled' })
      .where(sql`hook_id=${h.id} and next_try is not null and not test and state<>'waiting'`);
  return { id: h.id, state: enabled ? 'enabled' : 'disabled' };
}

export function signalSubject(hook: string, member: string) {
  return createHash('sha256')
    .update(hook + ':' + member)
    .digest('hex');
}
// Claim a short lease, release the transaction, then check the permission
// again at the point of publication. Outpost owns downstream retries.
export async function drainSignals(
  db: TenantDb,
  ws: string,
  client: EventsClient,
  limit = 25,
  hosted = false,
) {
  const run: Run = (fn) => db.tenant(ws, fn);
  const jobs = await run(async (tx) => {
    const paused = await movementPaused(tx, hosted);
    return tx
      .update(deliveries)
      .set({ nextTry: sql`now()+interval '5 minutes'`, attempts: sql`attempts+1` })
      .where(
        sql`id in(select id from signal_deliveries where workspace_id=${ws} and next_try<=now() and created_at>now()-interval '14 days'
          ${paused ? sql`and topic='subject.erased'` : sql``}
          order by next_try,id limit ${limit} for update skip locked)`,
      )
      .returning();
  });
  async function deliver(job: (typeof jobs)[number]) {
    const read = () =>
      run(async (tx) => {
        const [r] = await tx
          .select()
          .from(deliveries)
          .innerJoin(hooks, eq(hooks.id, deliveries.hookId))
          .where(
            sql`signal_deliveries.id=${job.id} and next_try is not null and attempts=${job.attempts} and (enabled or test or signal_deliveries.state='waiting') and topic=any(topics)`,
          );
        if (!r) return null;
        const h = r.signal_webhooks,
          d = r.signal_deliveries;
        return {
          id: d.id,
          workspaceId: tenant(h.id),
          destinationId: h.destination,
          topic: d.topic,
          createdAt: d.createdAt.toISOString(),
          occurredAt: d.createdAt,
          data: {
            ...d.data,
            event_id: d.id,
            workspace_id: ws,
            schema_version: 1,
            recorded_at: d.createdAt.toISOString(),
            test: d.test,
            ...(d.memberId ? { subject_ref: signalSubject(h.id, d.memberId) } : {}),
          },
        };
      });
    let state = job.state;
    try {
      const input = await read();
      if (!input) {
        await run((tx) =>
          tx
            .update(deliveries)
            .set({ state: 'cancelled', nextTry: null })
            .where(sql`id=${job.id} and next_try is not null and attempts=${job.attempts}`),
        );
        return;
      }
      if (state === 'waiting') {
        const page = await client.attempts(input.workspaceId, {
          destinationId: input.destinationId,
          eventId: input.id,
          pageLimit: 1,
        });
        const attempts = page.attempts.filter(
          (a) => a.eventId === job.id && a.destinationId === input.destinationId,
        );
        if (attempts.some((a) => a.status === 'success')) state = 'delivered';
        else if (job.attempts >= 10) state = attempts.length ? 'failed' : 'unknown';
      } else {
        if (state === 'retry') {
          const history = await client.attempts(input.workspaceId, {
            eventId: job.id,
            destinationId: input.destinationId,
          });
          if (history.attempts.some((a) => a.status === 'success')) state = 'delivered';
          else if (history.attempts.length) {
            await client.retry(input.workspaceId, job.id, input.destinationId, async () => {
              if (!(await read())) return unavailable();
            });
            state = 'waiting';
          }
        }
        if (state !== 'waiting' && state !== 'delivered') {
          if (client.publishCurrent) await client.publishCurrent(input.workspaceId, read);
          else await client.publish(input);
          state = 'waiting';
        }
      }
    } catch {
      if (job.attempts >= 10) state = job.state === 'waiting' ? 'unknown' : 'failed';
    }
    await run(async (tx) => {
      const [done] = await tx
        .update(deliveries)
        .set({
          state,
          nextTry: ['failed', 'delivered', 'unknown'].includes(state)
            ? null
            : sql`now()+make_interval(secs=>${Math.min(900, 15 * 2 ** job.attempts)}::int)`,
        })
        .where(sql`id=${job.id} and attempts=${job.attempts} and next_try is not null`)
        .returning();
      if (done?.test && state === 'delivered')
        await tx.update(hooks).set({ tested: true }).where(eq(hooks.id, done.hookId));
    });
  }
  for (let i = 0; i < jobs.length; i += 6) await Promise.all(jobs.slice(i, i + 6).map(deliver));
  return jobs.length;
}
