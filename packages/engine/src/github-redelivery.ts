import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  brokerGitHub,
  type GitHubHookDelivery,
  githubAppCredentials,
  redeliverGitHubFailures,
} from '@ocmgr/connector-github';
import type { Actor } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { and, eq, gte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { readCredentialsForReceipt } from './credentials.js';
import { ConnectionNotFoundError, RequestRefusedError } from './errors.js';
import type { TenantRun } from './setup.js';

export const GitHubRedeliverInput = z.strictObject({
  id: z.uuid(),
  since: z.iso.datetime({ offset: true }),
  limit: z.number().int().min(1).max(50).default(25),
  dryRun: z.boolean().default(false),
});
export const GitHubRedeliverOutput = z.strictObject({
  scanned: z.number().int().nonnegative(),
  eligible: z.number().int().nonnegative(),
  requested: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  pages: z.number().int().nonnegative(),
  truncated: z.boolean(),
  dryRun: z.boolean(),
});
/** Deterministic audit UUID: durable at-most-once intent, including concurrent runs. */
export function githubRedeliveryClaimId(connection: string, app: string, guid: string): string {
  const hex = createHash('sha256')
    .update(`github.redelivery\0${connection.toLowerCase()}\0${app}\0${guid}`)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
export async function githubRedeliverFailed(
  run: TenantRun,
  input: z.input<typeof GitHubRedeliverInput>,
  actor: Actor = { type: 'system' },
  options: { fetch?: typeof fetch; now?: () => number } = {},
) {
  const args = GitHubRedeliverInput.parse(input);
  const now = options.now?.() ?? Date.now();
  if (Date.parse(args.since) < now - 86_400_000 || Date.parse(args.since) > now)
    throw new RequestRefusedError('USAGE', 'Use --since within the last 24 hours.');
  const target = await loadRedelivery(run, args.id, actor, now);
  if (!target.pem) {
    return GitHubRedeliverOutput.parse(
      await brokerGitHub(
        {
          op: 'github.redeliver',
          appId: target.appId,
          installationId: target.installationId,
          since: args.since,
          limit: args.limit,
          dryRun: args.dryRun,
        },
        options.fetch,
      ),
    );
  }
  return redeliverGitHubFailures({
    ...target,
    pem: target.pem,
    since: args.since,
    limit: args.limit,
    dryRun: args.dryRun,
    ...options,
  });
}

/** Credentials and claims stay bound to their owning tenant, even in an App-wide scan. */
export async function prepareGitHubRedelivery(
  run: TenantRun,
  connectionId: string,
  actor: Actor = { type: 'system' },
  now = Date.now(),
) {
  const target = await loadRedelivery(run, connectionId, actor, now);
  if (!target.pem)
    throw new RequestRefusedError('CONFIG', 'Control recovers shared GitHub App deliveries.');
  return { ...target, pem: target.pem };
}

async function loadRedelivery(run: TenantRun, connectionId: string, actor: Actor, now: number) {
  const loaded = await run(async (tx) => {
    const loaded = await readCredentialsForReceipt(tx, connectionId);
    if (!loaded.connection) throw new ConnectionNotFoundError(connectionId);
    if (loaded.connection.kind !== 'github' || loaded.connection.status !== 'active')
      throw new RequestRefusedError('CONFIG', 'An active GitHub App connection is required.');
    return loaded;
  });
  const installationId = loaded.connection?.config.installation_id;
  if (
    typeof installationId !== 'number' ||
    !Number.isSafeInteger(installationId) ||
    installationId <= 0
  )
    throw new RequestRefusedError(
      'CONFIG',
      'Verify the GitHub App connection to pin its installation first.',
    );
  const credentials = githubAppCredentials(loaded.credentials, connectionId, installationId);
  if (!credentials.app_id || (!credentials.pem && credentials.app_owner !== 'instance'))
    throw new RequestRefusedError(
      'CONFIG',
      'GitHub App credentials are required; a PAT cannot redeliver app hooks.',
    );
  const appId = credentials.app_id;
  return {
    appId,
    pem: credentials.pem,
    installationId,
    claim: async (
      delivery: GitHubHookDelivery,
      dryRun: boolean,
      readPayload: () => Promise<unknown>,
    ) => {
      const e = schema.inboundEvents;
      const id = githubRedeliveryClaimId(connectionId, appId, delivery.guid);
      const skip = await run(async (tx) => {
        const [prior] = await tx
          .select({ id: schema.auditEvents.id })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.id, id));
        if (prior) return true;
        const [received] = await tx
          .select({ id: e.id })
          .from(e)
          .where(and(eq(e.connectionId, connectionId), eq(e.providerEventId, delivery.guid)))
          .limit(1);
        return !!received;
      });
      if (skip) return false;
      // GUID headers are unsigned. A matching header alone cannot suppress a
      // real failed event: compare its GitHub-authenticated payload as well.
      // Separate the exact key lookup above from the bounded recent-header read.
      const received = await run((tx) =>
        tx
          .select({ payload: e.payload })
          .from(e)
          .where(
            and(
              eq(e.connectionId, connectionId),
              gte(e.receivedAt, new Date(now - 86_400_000)),
              sql`${e.headers}->>'x-github-delivery' = ${delivery.guid}`,
            ),
          )
          .limit(100),
      );
      if (received.length) {
        const payload = await readPayload();
        if (received.some((row) => row.payload !== null && isDeepStrictEqual(row.payload, payload)))
          return false;
      }
      return run(async (tx) => {
        const current = await readCredentialsForReceipt(tx, connectionId);
        if (
          current.connection.status !== 'active' ||
          JSON.stringify(current.connection.config) !== JSON.stringify(loaded.connection.config) ||
          JSON.stringify(current.credentials) !== JSON.stringify(loaded.credentials)
        )
          throw new RequestRefusedError(
            'CONFLICT',
            'The GitHub connection changed; retry recovery.',
          );
        if (dryRun) {
          const [prior] = await tx
            .select({ id: schema.auditEvents.id })
            .from(schema.auditEvents)
            .where(eq(schema.auditEvents.id, id));
          return !prior;
        }
        const claimed = await tx
          .insert(schema.auditEvents)
          .values({
            id,
            actorType: actor.type,
            actorId: actor.id ?? null,
            action: 'github.redelivery_requested',
            subjects: {
              connectionId,
              deliveryGuid: delivery.guid,
              deliveryId: delivery.id,
            },
          })
          .onConflictDoNothing()
          .returning({ id: schema.auditEvents.id });
        return claimed.length > 0;
      });
    },
  };
}

/** One App feed; installations dispatch to tenant-bound claims, never shared credentials. */
export async function redeliverGitHubAppFailures(
  targets: Awaited<ReturnType<typeof prepareGitHubRedelivery>>[],
  since: string,
  options: { fetch?: typeof fetch; now?: () => number; cursor?: string | undefined } = {},
) {
  const first = targets[0];
  if (!first) return;
  if (targets.some((target) => target.appId !== first.appId))
    throw new Error('GitHub recovery targets must belong to one App');
  const installations = new Map<number, typeof targets>();
  for (const target of targets) {
    const owners = installations.get(target.installationId) ?? [];
    owners.push(target);
    installations.set(target.installationId, owners);
  }
  const counts = new Map<(typeof targets)[number], number>();
  const truncationReasons = new Set<'connection_intents' | 'requests' | 'pages' | 'time'>();
  let nextCursor: string | undefined;
  const result = await redeliverGitHubFailures({
    appId: first.appId,
    pem: first.pem,
    since,
    limit: 50,
    dryRun: false,
    ...options,
    onTruncated: (reason, cursor) => {
      truncationReasons.add(reason);
      nextCursor = cursor;
    },
    claim: async (delivery, dryRun, readPayload) => {
      let claimed = false;
      // Multiple org connections may share an installation. Persist each owner's
      // intent, then request the delivery only once from the App endpoint.
      const owners = installations.get(delivery.installation_id ?? -1) ?? [];
      // Do not leave a capped co-owner without an intent for a delivery another
      // owner requests: its continuation would otherwise request that GUID again.
      if (owners.some((target) => (counts.get(target) ?? 0) >= 25)) {
        truncationReasons.add('connection_intents');
        return false;
      }
      for (const target of owners) {
        const count = counts.get(target) ?? 0;
        if (await target.claim(delivery, dryRun, readPayload)) {
          counts.set(target, count + 1);
          claimed = true;
        }
      }
      return claimed;
    },
  });
  // A capped owner left work on earlier pages: revisit this pass's starting
  // page before advancing. Durable intents make those revisits harmless.
  if (truncationReasons.has('connection_intents')) nextCursor = options.cursor;
  return {
    ...result,
    truncated: result.truncated || truncationReasons.size > 0,
    truncationReasons: [...truncationReasons],
    nextCursor,
  };
}
