import { microsecondBound } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { MigrationCutoverState } from './boundaries.js';

export const MigrationLiveEvidence = z.strictObject({
  prepared: z.boolean(),
  sources: z.array(
    z.strictObject({
      connectionId: z.uuid(),
      verified: z.boolean(),
      lastVerifiedAt: z.iso.datetime().nullable(),
    }),
  ),
  workflows: z.array(
    z.strictObject({ name: z.string(), verified: z.boolean(), deliveryId: z.uuid().nullable() }),
  ),
  blockers: z.array(z.string()),
});
export async function migrationLiveEvidence(
  tx: TenantTx,
  raw: unknown,
): Promise<z.infer<typeof MigrationLiveEvidence>> {
  const parsed = MigrationCutoverState.safeParse(raw);
  if (!parsed.success)
    return {
      prepared: false,
      sources: [],
      workflows: [],
      blockers: ['Cutover plan is not prepared.'],
    };
  const { plan, preparedAt } = parsed.data;
  const result: z.infer<typeof MigrationLiveEvidence> = {
    prepared: true,
    sources: [],
    workflows: [],
    blockers: [],
  };
  for (const source of plan.sources) {
    const [connection] = await tx
      .select()
      .from(schema.connections)
      .where(eq(schema.connections.id, source.connectionId));
    const verified = Boolean(
      connection?.status === 'active' &&
        connection.lastVerifyOk &&
        connection.lastVerifyAt &&
        connection.lastVerifyAt.getTime() >= Date.now() - 86400000,
    );
    result.sources.push({
      connectionId: source.connectionId,
      verified,
      lastVerifiedAt: connection?.lastVerifyAt?.toISOString() ?? null,
    });
    if (!verified)
      result.blockers.push(
        `Live connection ${source.connectionId} needs a successful verification within 24 hours.`,
      );
  }
  for (const workflow of plan.workflows) {
    const source = plan.sources.find((s) => s.connectionId === workflow.sourceConnectionId);
    const [rule] = await tx
      .select()
      .from(schema.routingRules)
      .where(eq(schema.routingRules.id, workflow.ruleId));
    const [destination] = rule
      ? await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, rule.destinationConnectionId))
      : [];
    const destinationVerified = Boolean(
      destination?.status === 'active' &&
        destination.lastVerifyOk &&
        destination.lastVerifyAt &&
        destination.lastVerifyAt.getTime() >= Date.now() - 86400000,
    );
    let deliveryId: string | null = null;
    if (
      source &&
      rule?.enabled &&
      !rule.deletedAt &&
      rule.destinationKind === 'channel' &&
      rule.destinationChannelId === workflow.destinationChannelId &&
      destinationVerified
    ) {
      const d = schema.deliveries,
        a = schema.activityEvents;
      const [delivered] = await tx
        .select({ id: d.id })
        .from(d)
        .innerJoin(a, eq(a.id, d.activityId))
        .where(
          and(
            eq(d.ruleId, workflow.ruleId),
            eq(d.status, 'sent'),
            eq(d.postedConnectionId, rule.destinationConnectionId),
            eq(d.channelId, workflow.destinationChannelId),
            sql`${d.slackTs} is not null`,
            gte(d.createdAt, rule.updatedAt),
            gte(d.createdAt, new Date(preparedAt)),
            gte(d.postedAt, destination?.lastVerifyAt ?? new Date(preparedAt)),
            eq(a.connectionId, workflow.sourceConnectionId),
            eq(a.type, workflow.eventType),
            // A strict lower bound must not round up to the first live Postgres tick.
            sql`${a.occurredAt}>${microsecondBound(source.liveAfter, 'floor')}::timestamptz`,
            sql`coalesce(${a.payload}->>'historical','false')!='true'`,
            workflow.categoryId
              ? sql`${a.payload}->>'category_id'=${workflow.categoryId}`
              : undefined,
          ),
        )
        .limit(1);
      deliveryId = delivered?.id ?? null;
    }
    result.workflows.push({ name: workflow.name, verified: deliveryId !== null, deliveryId });
    if (!deliveryId)
      result.blockers.push(
        `Workflow "${workflow.name}" needs a successful live event at its current Slack destination.`,
      );
  }
  return result;
}
