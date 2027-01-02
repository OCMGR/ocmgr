/**
 * Two-workspace isolation (ADR 0004): seed A and B, query as A, never see B;
 * `ocmgr_app` with no GUC reads zero rows; the non-superuser owner with no
 * GUC reads zero rows too (FORCE ROW LEVEL SECURITY).
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiKey, revokeApiKey } from '../src/api-keys.js';
import * as schema from '../src/schema/index.js';
import type { TenantTx } from '../src/tenant.js';
import {
  asAppRoleWithoutTenant,
  databaseUrl,
  expectDbError,
  freshDatabase,
  linkPair,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from './harness.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Populate the tenant tables for one workspace with a random amount of data. */
async function populate(tx: TenantTx, rnd: () => number): Promise<{ identityIds: string[] }> {
  await tx
    .insert(schema.organisationAliases)
    .values({ canonicalKey: 'domain:acme.io', aliasKey: 'github:acme' });
  await tx
    .insert(schema.organisationExclusions)
    .values({ key: 'domain:excluded.test', excludedByType: 'user' });
  await tx.insert(schema.employerDomainCounts).values({ domain: 'acme.com', n: 2 });
  const connectionId = await seedConnection(tx);
  // Current account snapshots need real rows in both tenants: otherwise the
  // generic RLS and missing-context sweeps only prove that an empty table is empty.
  const circleConnectionId = await seedConnection(tx, 'circle');
  const [circleMember] = await tx.insert(schema.members).values({}).returning();
  if (!circleMember) throw new Error('Missing Circle isolation member');
  await tx.insert(schema.memberActivityRanks).values({ memberId: circleMember.id, n: 2 });
  const [circleIdentity] = await tx
    .insert(schema.identities)
    .values({
      connectionId: circleConnectionId,
      sourceKind: 'circle',
      externalId: '42:user:7',
      memberId: circleMember.id,
    })
    .returning();
  if (!circleIdentity) throw new Error('Missing Circle isolation identity');
  await tx.insert(schema.nonPersonAccounts).values({
    connectionId: circleConnectionId,
    externalId: '42:user:7',
    evidence: 'bot',
    evidenceAt: new Date(Date.now() - 86400_000),
  });
  await tx.insert(schema.eventRsvpObservations).values({
    connectionId: circleConnectionId,
    identityId: circleIdentity.id,
    ingestRunId: await seedIngestRun(tx, circleConnectionId),
    threadRef: 'circle:event:30',
    rsvpStatus: 'withdrawn',
    basis: 'circle_roster_absent',
    observedAt: new Date(Date.now() - 86400_000),
  });
  await tx.insert(schema.attendanceObservations).values({
    connectionId: circleConnectionId,
    identityId: circleIdentity.id,
    ingestRunId: await seedIngestRun(tx, circleConnectionId),
    eventId: '30',
    spaceId: '20',
    // Age the receipt from the wall clock, leaving room for host/DB clock skew.
    observedAt: new Date(Date.now() - 86400_000),
    occurredAt: null,
    basis: 'circle_attended_live_event_workflow',
  });
  await tx.insert(schema.identityGamification).values({
    connectionId: circleConnectionId,
    identityId: circleIdentity.id,
    observedAt: new Date(),
    stats: {
      totalPoints: 10,
      currentLevel: 1,
      currentLevelName: 'Test level',
      pointsToNextLevel: 5,
      levelProgress: 50,
    },
  });
  await tx.insert(schema.identityQuizResults).values({
    connectionId: circleConnectionId,
    identityId: circleIdentity.id,
    courseId: '10',
    quizId: '20',
    attemptId: '30',
    attemptCreatedAt: new Date(Date.now() - 86400_000),
    result: 'passed',
    observedAt: new Date(),
  });
  await tx.insert(schema.agentFeedback).values({
    type: 'friction',
    impact: 'worked_around',
    message: 'Isolation feedback',
    surface: 'cli',
  });
  const [report] = await tx
    .insert(schema.reports)
    .values({
      name: 'Isolation report',
      sql: 'select count(*) from analytics.members',
      createdBy: 'system',
    })
    .returning({ id: schema.reports.id });
  if (!report) throw new Error('Missing isolation report');
  await tx.insert(schema.reportStars).values({ actor: 'user:isolation', reportId: report.id });
  await tx.insert(schema.presenceSources).values({ connectionId, mode: 'push' });
  const [gateway] = await tx
    .insert(schema.gatewayServers)
    .values({
      slug: 'isolation',
      displayName: 'Isolation vendor',
      url: 'https://vendor.example/mcp',
      authMode: 'none',
      createdByType: 'user',
    })
    .returning({ id: schema.gatewayServers.id });
  if (!gateway) throw new Error('Missing isolation gateway');
  await tx.insert(schema.ephemeralRefs).values({
    token: 'a'.repeat(32),
    serverId: gateway.id,
    kind: 'email',
    valueEnc: Buffer.from('ciphertext-fixture'),
    valueHash: 'b'.repeat(64),
  });
  await tx.insert(schema.actJournal).values({
    runKey: circleMember.id,
    ordinal: 1,
    callKey: 'a'.repeat(64),
    serverId: gateway.id,
    tool: 'isolation',
    memberIds: [circleMember.id],
    result: { ok: true, result: { tenant: tx.workspaceId } },
  });
  await tx.insert(schema.pieceStates).values({ connectionId });
  await tx
    .insert(schema.connectionRequestCounters)
    .values({ connectionId, period: '2026-11', attempts: 1 });
  await tx
    .insert(schema.providerWorkflows)
    .values({ connectionId, externalId: 'journey', name: 'Onboarding', steps: [] });
  await tx
    .insert(schema.pieceStore)
    .values({ connectionId, key: 'state', value: { cursor: tx.workspaceId } });
  await tx.insert(schema.inboundEvents).values({
    connectionId,
    providerEventId: 'isolation',
    verified: true,
    payload: { tenant: tx.workspaceId },
  });
  await tx.insert(schema.enrichmentCache).values({
    provider: 'pdl',
    keyKind: 'email',
    keyHash: 'a'.repeat(64),
    result: null,
    fetchedAt: new Date(),
  });
  await tx
    .insert(schema.enrichmentUsage)
    .values({ provider: 'pdl', month: '2026-09', calls: 1, cap: 10 });
  // Structural ciphertext fixtures: these tests exercise grants and RLS;
  // cryptographic validity and rotation are covered by the vault suite.
  await tx
    .insert(schema.workspaceKeys)
    .values({ masterKeyId: 'isolation', wrappedDek: Buffer.from(tx.workspaceId) });
  await tx.insert(schema.vaultCanary).values({ ciphertext: Buffer.from(tx.workspaceId) });
  await tx.insert(schema.oauthStates).values({
    connectionId,
    kind: 'test',
    stateHash: 'a'.repeat(32) + connectionId.replaceAll('-', ''),
    sessionId: `isolation-${tx.workspaceId}`,
    verifierEnc: Buffer.from(tx.workspaceId),
    expiresAt: new Date(Date.now() + 60_000),
  });
  // ADR 0026 amendment: one live binding per provider tenant, here one per workspace.
  await tx.insert(schema.instanceAppInstallations).values({
    connectionId,
    kind: 'github',
    tenantId: tx.workspaceId,
  });
  await tx.insert(schema.auditEvents).values({
    actorType: 'system',
    action: 'connection.app_suspended',
    subjects: { app: 'instance', kind: 'github', connectionId },
  });
  await tx.insert(schema.workspaceLogos).values([
    { source: 'upload', image: Buffer.from('uploaded'), contentDigest: 'a'.repeat(64) },
    {
      source: 'connection',
      image: Buffer.from('found'),
      contentDigest: 'b'.repeat(64),
      connectionId,
      connector: 'github',
      sourceVersion: 'c'.repeat(64),
      nextCheckAt: new Date(),
    },
  ]);
  const runId = await seedIngestRun(tx, connectionId);
  const n = 3 + Math.floor(rnd() * 5);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const seeded = await seedIdentity(tx, connectionId, { activity: Math.floor(rnd() * 4) });
    ids.push(seeded.id);
    await tx.insert(schema.entityImages).values({
      identityId: seeded.id,
      sourceDigest: 'a'.repeat(64),
      sourceVersion: 'a'.repeat(64),
      contentDigest: 'b'.repeat(64),
      image: Buffer.from('thumbnail'),
      kind: 'photo',
    });
    // A recorded clear belongs to one tenant's identity, like the facts below.
    await tx.insert(schema.crmFieldStates).values({
      connectionId,
      identityId: seeded.id,
      field: 'email',
      state: 'CLEARED',
      clearedAt: new Date(),
      fetchedAt: new Date(),
    });
    await tx.insert(schema.crmClearRebuilds).values({ connectionId, identityId: seeded.id });
    // CRM source facts must participate in the same cross-tenant sweep as
    // profiles and observations; an empty table would not exercise its RLS.
    await tx.insert(schema.crmAssertions).values({
      connectionId,
      identityId: seeded.id,
      objectType: 'contact',
      externalId: String(i),
      digest: `isolation-${i}`,
      fetchedAt: new Date(),
      data: {
        source: 'hubspot',
        objectType: 'contact',
        externalId: String(i),
        sourceUpdatedAt: null,
        fetchedAt: new Date().toISOString(),
        properties: { role: `Role ${tx.workspaceId}` },
        propertySources: {},
        companyIds: [],
        missingProperties: [],
        archived: false,
      },
    });
    await tx.insert(schema.crmConfirmations).values({
      connectionId,
      objectType: 'contact',
      externalId: String(i),
      digest: `isolation-${i}`,
      confirmedAt: new Date().toISOString(),
    });
    await tx
      .insert(schema.dataChecks)
      .values({ checkedAt: new Date(), broken: {} })
      .onConflictDoNothing();
    await tx.insert(schema.presenceDays).values({
      connectionId,
      identityId: seeded.id,
      day: '2026-09-01',
      basis: 'daily_active',
    });
    const [note] = await tx
      .insert(schema.notes)
      .values({
        memberId: seeded.memberId,
        body: `Note ${i}`,
        requestId: `note-${i}`,
        createdByType: 'user',
      })
      .returning();
    if (!note) throw new Error('No note');
    await tx.insert(schema.noteRevisions).values({ noteId: note.id, body: `Old ${i}` });
    await tx.insert(schema.enrichmentRequests).values({ memberId: seeded.memberId });
    await tx.insert(schema.observations).values({
      identityId: seeded.id,
      field: 'name',
      value: `Name ${i}`,
      valueNorm: `name ${i}`,
      observedAt: new Date(),
      ingestRunId: runId,
    });
    await tx
      .insert(schema.identityKeys)
      .values({ identityId: seeded.id, kind: 'name_key', value: `name${i}` });
    await tx
      .insert(schema.memberProfiles)
      .values({ memberId: seeded.memberId, attrs: { name: `Name ${i}` } });
    await tx.insert(schema.profileOverrides).values({
      memberId: seeded.memberId,
      field: 'name',
      value: 'Override',
      actorType: 'user',
    });
    const [tag] = await tx
      .insert(schema.tags)
      .values({ name: `champion ${i}`, createdByType: 'user' })
      .returning({ id: schema.tags.id });
    if (tag === undefined) throw new Error('no tag');
    await tx
      .insert(schema.memberTags)
      .values({ memberId: seeded.memberId, tagId: tag.id, createdByType: 'user' });
    const [segment] = await tx
      .insert(schema.segments)
      .values({ name: `Advocates ${i}`, definition: { query: 'ada' }, createdByType: 'user' })
      .returning({ id: schema.segments.id });
    if (segment === undefined) throw new Error('no segment');
    await tx
      .insert(schema.segmentMembers)
      .values({ segmentId: segment.id, memberId: seeded.memberId, createdByType: 'user' });
    await tx.insert(schema.segmentMemberships).values({
      segmentId: segment.id,
      memberId: seeded.memberId,
      kind: 'explicit',
    });
    const [field] = await tx
      .insert(schema.customFields)
      .values({ key: `1234${i}`, name: 'Language' })
      .returning({ id: schema.customFields.id });
    if (field === undefined) throw new Error('no custom field');
    await tx
      .insert(schema.memberCustomValues)
      .values({ memberId: seeded.memberId, fieldId: field.id, value: 'Python' });
    await tx.insert(schema.labelDuplicates).values({
      memberId: seeded.memberId,
      fieldId: field.id,
      label: { value: 'TypeScript' },
      fromMemberId: seeded.memberId,
      mergedAt: new Date(),
      rank: 1,
    });
    // The organisations aggregate. It is derived rather than ingested, but the
    // rows are as tenant-scoped as any other and this sweep counts every table
    // in `public` — so it has to be populated here or the sweep says a table
    // was never exercised.
    const [organisation] = await tx
      .insert(schema.organisations)
      .values({ key: `domain:acme${i}.io`, kind: 'email_domain', name: `Acme ${i}` })
      .returning({ id: schema.organisations.id });
    if (organisation === undefined) throw new Error('no organisation');
    const [organisationSet] = await tx
      .insert(schema.organisationSets)
      .values({
        name: `Set ${i}`,
        filter: { field: 'organisation.members', op: 'gte', value: 1 },
      })
      .returning({ id: schema.organisationSets.id });
    if (!organisationSet) throw new Error('no organisation set');
    await tx.insert(schema.organisationSetMemberships).values({
      setId: organisationSet.id,
      organisationId: organisation.id,
    });
    await tx
      .insert(schema.organisationCustomValues)
      .values({ organisationId: organisation.id, fieldId: field.id, value: 'Enterprise' });
    await tx
      .insert(schema.organisationMembers)
      .values({ organisationId: organisation.id, memberId: seeded.memberId });
    await tx
      .insert(schema.organisationTags)
      .values({ organisationId: organisation.id, tagId: tag.id, createdByType: 'user' });
  }
  await tx.insert(schema.identityKeyCounts).values({ kind: 'name_key', value: 'name0', n: 1 });
  // Two keys per workspace, one of them revoked: the isolation sweep below
  // counts rows per table, and a key is exactly the sort of row that must never
  // be visible from another tenant.
  await createApiKey(tx, { name: 'live', scopes: ['read', 'write'], createdBy: userActor });
  const spare = await createApiKey(tx, { name: 'spare', scopes: ['read'], createdBy: userActor });
  await revokeApiKey(tx, spare.id);
  await tx.insert(schema.avatarHashes).values([
    {
      urlDigest: 'a'.repeat(64),
      status: 'hashed',
      hash: '0f1e2d3c4b5a6978',
      kind: 'photo',
      width: 512,
      height: 512,
      byteLength: 1024,
    },
    { urlDigest: 'b'.repeat(64), status: 'placeholder', kind: 'default' },
  ]);
  await tx.insert(schema.communityEvents).values({
    connectionId,
    externalId: 'same-event',
    threadRef: 'fixture:event',
    title: 'Community gathering',
    startsAt: new Date(),
    venue: 'unknown',
    status: 'scheduled',
  });
  // One thread fact per tenant, on the same thread ref in both.
  await tx.insert(schema.threadFacts).values({
    connectionId,
    threadRef: 'slack:C0SAME:1790000000.000001',
    title: 'Isolation thread',
    origin: 'site',
    postedAt: new Date(),
    rootIdentityId: ids[0] ?? null,
    source: 'tightknit',
  });
  const [a, b, c] = ids as [string, string, string, ...string[]];
  // Populate every migration table so the generic isolation sweep exercises
  // source snapshots, cursor receipts and aliases for both tenants.
  const [migration] = await tx
    .insert(schema.migrationRuns)
    .values({
      connectionId,
      ingestRunId: runId,
      sourceWorkspace: 'shared-source-name',
    })
    .returning();
  if (!migration) throw new Error('no migration');
  await tx.insert(schema.migrationStreams).values({
    runId: migration.id,
    dataset: 'contacts',
    transport: 'bundle',
  });
  await tx.insert(schema.migrationPages).values({
    runId: migration.id,
    dataset: 'contacts',
    cursorKey: 'a'.repeat(64),
    digest: 'b'.repeat(64),
    payload: { tenant: tx.workspaceId },
  });
  const [snapshot] = await tx
    .insert(schema.migrationRecords)
    .values({
      runId: migration.id,
      connectionId,
      dataset: 'contacts',
      externalKey: 'c'.repeat(64),
      externalId: 'same-vendor-id',
      identityId: a,
      data: { tenant: tx.workspaceId },
    })
    .returning();
  if (!snapshot) throw new Error('no migration record');
  await tx
    .insert(schema.migrationRecordIdentities)
    .values({ recordId: snapshot.id, identityId: a });
  await tx.insert(schema.migrationAliases).values({
    runId: migration.id,
    dataset: 'contacts',
    aliasKey: 'd'.repeat(64),
    recordId: snapshot.id,
  });
  await linkPair(tx, a, b, { createdBy: userActor });
  const [x, y] = b < c ? [b, c] : [c, b];
  await tx.insert(schema.negativeAssertions).values({
    aIdentityId: x,
    bIdentityId: y,
    authorType: 'user',
    groupId: crypto.randomUUID(),
  });
  const [d, e] = a < c ? [a, c] : [c, a];
  const [review] = await tx
    .insert(schema.reviewItems)
    .values({
      aIdentityId: d,
      bIdentityId: e,
      score: 0.7,
      logit: 0.8,
      breakdown: {},
      activityValue: 2,
    })
    .returning({ id: schema.reviewItems.id });
  if (review === undefined) throw new Error('no review item');
  await tx.insert(schema.matchDecisions).values({
    reviewItemId: review.id,
    decision: 'skip',
    score: 0.7,
    breakdown: {},
    actorType: 'user',
  });
  // Routing. A rule points at a connection and a delivery at an activity event,
  // so both are as tenant-scoped as anything here — and a `deliveries` row
  // records a message that went into somebody's Slack, which is exactly the
  // sort of row that must never be readable from another tenant.
  const slackConnection = await seedConnection(tx, 'slack');
  const [rule] = await tx
    .insert(schema.routingRules)
    .values({
      name: 'Issues to #support',
      sourceKind: 'github',
      eventTypes: ['issue_opened'],
      destinationConnectionId: slackConnection,
      destinationChannelId: 'C0SUPPORT',
      createdByType: 'user',
    })
    .returning({ id: schema.routingRules.id });
  if (rule === undefined) throw new Error('no routing rule');
  const [activity] = await tx
    .select({ id: schema.activityEvents.id })
    .from(schema.activityEvents)
    .limit(1);
  if (activity === undefined) throw new Error('no activity event to deliver');
  // Deliberately equal hashes in both tenants: the ordinary tenant-table sweep
  // must exercise context RLS as well as the dedicated context constraint tests.
  await tx.insert(schema.activityContexts).values({
    activityEventId: activity.id,
    scopeHash: 'a'.repeat(64),
    contentHash: 'b'.repeat(64),
  });
  /*
   * Tracked links (ADR 0046). Hosts and slugs are unique across workspaces, so
   * each tenant gets its own; every row names this tenant's link, identity and
   * activity, which is what makes a leak here mean something.
   */
  const linkTag = Math.floor(rnd() * 2 ** 31).toString(36);
  const linkHost = `iso-${linkTag}.example`;
  await tx.insert(schema.linkHosts).values({ host: linkHost, verificationToken: `v-${linkTag}` });
  const [tracked] = await tx
    .insert(schema.trackedLinks)
    .values({
      host: linkHost,
      slug: `iso-${linkTag}`,
      targetUrl: 'https://example.com/spring',
      channel: 'email',
      source: 'ocmgr',
      utmSource: 'ocmgr',
      utmMedium: 'email',
      utmContent: `iso-${linkTag}`,
      createdByType: 'user',
    })
    .returning({ id: schema.trackedLinks.id });
  if (tracked === undefined) throw new Error('no tracked link');
  await tx.insert(schema.linkSlugs).values({
    host: linkHost,
    slug: `iso-${linkTag}`,
    linkId: tracked.id,
    kind: 'custom',
    createdByType: 'user',
  });
  const [recipient] = await tx
    .insert(schema.linkRecipients)
    .values({
      linkId: tracked.id,
      tokenHash: createHash('sha256').update(linkHost).digest('hex'),
      identityId: ids[0] as string,
      batchId: crypto.randomUUID(),
    })
    .returning({ id: schema.linkRecipients.id });
  if (recipient === undefined) throw new Error('no link recipient');
  const [click] = await tx
    .insert(schema.linkClicks)
    .values({
      linkId: tracked.id,
      via: 'link',
      recipientId: recipient.id,
      identityId: ids[0] as string,
      referrerHost: 'news.example',
      uaClass: 'browser',
    })
    .returning({ id: schema.linkClicks.id });
  if (click === undefined) throw new Error('no link click');
  await tx
    .insert(schema.activityAttributions)
    .values({ activityEventId: activity.id, utmSource: 'ocmgr', utmContent: `iso-${linkTag}` });
  await tx.insert(schema.conversionAttributions).values({
    activityEventId: activity.id,
    linkId: tracked.id,
    clickId: click.id,
    basis: 'utm_link',
    modelVersion: 1,
  });
  await tx.insert(schema.activityTone).values({
    activityEventId: activity.id,
    label: 'neutral',
    probability: 0.7,
    confidence: 0.8,
    provider: 'fake',
    model: 'fake-0',
    requestedModel: 'fake-0',
    textHash: 'a'.repeat(64),
  });
  const [activityTag] = await tx.select({ id: schema.tags.id }).from(schema.tags).limit(1);
  if (!activityTag) throw new Error('no activity tag');
  await tx
    .insert(schema.activityTags)
    .values({ activityEventId: activity.id, tagId: activityTag.id });
  await tx
    .insert(schema.deliveries)
    .values({ ruleId: rule.id, activityId: activity.id, channelId: 'C0SUPPORT' });
  /*
   * A sink and one delivery (ADR 0031). A sink holds the mapping and the
   * connection whose credential writes into a customer's CRM, and a
   * `sink_deliveries` row is the record that a copy of one of *this* workspace's
   * members reached somebody else's system — the row an erasure request is
   * answered from, and one whose `far_id` naming another tenant's record would
   * be a tenancy bug with a third party's database on the end of it.
   */
  const [sink] = await tx
    .insert(schema.sinks)
    .values({
      name: 'Champions to HubSpot',
      kind: 'crm',
      mapping: 'hubspot',
      connectionId: slackConnection,
      topics: ['member.updated'],
      enabled: true,
      createdByType: 'user',
    })
    .returning({ id: schema.sinks.id });
  if (sink === undefined) throw new Error('no sink');
  await tx
    .insert(schema.sinkEventReceipts)
    .values({ sinkId: sink.id, eventId: crypto.randomUUID() });
  const [sunk] = await tx.select({ id: schema.members.id }).from(schema.members).limit(1);
  if (sunk === undefined) throw new Error('no member to sink');
  await tx.insert(schema.sinkDeliveries).values({
    sinkId: sink.id,
    eventId: crypto.randomUUID(),
    memberId: sunk.id,
    action: 'upsert',
    status: 'sent',
    farId: `far-${tx.workspaceId}`,
    sentAt: new Date(),
  });
  // The conversation this workspace's app has with one person: a `D…` that is
  // meaningless in any other tenant, and a cooldown that must not be spendable
  // from one.
  await tx
    .insert(schema.dmChannels)
    .values({ connectionId: slackConnection, userId: 'U0ADA', channelId: 'D0ADA' });
  // The cooldown on sending one person's card. A counter rather than a record,
  // and one workspace spending another's minute would be the smallest possible
  // tenancy bug and the hardest to notice.
  const [carded] = await tx.select({ id: schema.members.id }).from(schema.members).limit(1);
  if (carded === undefined) throw new Error('no member to have sent a card about');
  await tx.insert(schema.cardSends).values({ memberId: carded.id, lastSentAt: new Date() });
  /*
   * One outbound event (ADR 0017). Written here as a raw row rather than
   * through `recordEvent`, because `@ocmgr/events` depends on this package
   * and cannot be depended on from it — and because what this file is testing
   * is the *policy*, not the recorder.
   *
   * It matters more than most rows here: an event payload is the one thing in
   * the database whose whole purpose is to leave the instance, so "workspace A
   * can read workspace B's event bodies" would be the worst version of a
   * tenancy bug rather than an inconvenient one.
   */
  const [outbound] = await tx
    .insert(schema.outboundEvents)
    .values({
      topic: 'member.updated',
      payload: {
        specversion: 'v1',
        workspace_id: tx.workspaceId,
        member_id: ids[0] ?? null,
        changed: ['tags'],
      },
    })
    .returning({ id: schema.outboundEvents.id });
  if (!outbound) throw new Error('Missing outbound fixture');
  const destinationId = `destination_${tx.workspaceId}`;
  const checkedAt = new Date();
  await tx.insert(schema.outboxScans).values({ tenant: tx.workspaceId, checkedAt });
  await tx.insert(schema.outboxDeliveries).values({
    tenant: tx.workspaceId,
    destinationId,
    eventKey: outbound.id,
    originalId: outbound.id,
    transportId: outbound.id,
    topic: 'member.updated',
    firstAt: checkedAt,
    lastAt: checkedAt,
    state: 'waiting',
  });
  const [hold] = await tx
    .insert(schema.destinationHolds)
    .values({
      destinationId,
      disabledAt: new Date(),
      since: new Date(),
      topics: ['member.updated'],
    })
    .returning({ id: schema.destinationHolds.id });
  if (!hold) throw new Error('Missing destination hold fixture');
  await tx.insert(schema.destinationHeldDeliveries).values({
    id: `hd_${tx.workspaceId}`,
    holdId: hold.id,
    destinationId,
    eventId: outbound.id,
    topic: 'member.updated',
    originalId: outbound.id,
  });
  // Local routine destinations and their durable receipts must join the same
  // two-tenant sweep as deliveries through the external events service.
  const routineId = `cr_${tx.workspaceId}`;
  await tx.insert(schema.routineDestinations).values({
    id: routineId,
    url: 'https://api.anthropic.com/v1/claude_code/routines/trig_isolation/fire',
    topics: ['member.updated'],
    tokenEnc: Buffer.from(tx.workspaceId),
  });
  await tx.insert(schema.routineEventReceipts).values({
    destinationId: routineId,
    eventId: outbound.id,
  });
  await tx.insert(schema.routineDeliveries).values({
    id: `rd_${tx.workspaceId}`,
    destinationId: routineId,
    eventId: outbound.id,
  });
  const principal = `api:${tx.workspaceId}`;
  await tx.insert(schema.mcpSubscriptions).values({
    id: `sub_${tx.workspaceId}`,
    principal,
    eventName: 'member.updated',
    arguments: {},
    callbackHash: 'fixture',
    expiresAt: new Date(Date.now() + 86400_000),
  });
  await tx.insert(schema.mcpSubscriptionMembers).values({
    subscriptionId: `sub_${tx.workspaceId}`,
    memberId: carded.id,
    eventId: outbound.id,
  });
  await tx.insert(schema.agentMemberSends).values({
    id: outbound.id,
    subscriptionId: `sub_${tx.workspaceId}`,
    principal,
    memberId: carded.id,
    note: 'fixture note',
  });
  await tx.insert(schema.toolIdempotency).values({
    tool: 'send_member_card',
    principal,
    keyHash: 'fixture',
    inputHash: 'fixture',
    result: { sent: true },
    completedAt: new Date(),
  });
  await tx.insert(schema.mcpEventDeliveries).values({ eventId: outbound.id, principal });
  await tx.insert(schema.mcpPrincipalTenants).values({ principal });
  /*
   * A shadow judgment and its monthly counter (ADR 0035). The row names two of
   * *this* workspace's identities and what a third party said about them, so
   * the isolation question it answers is the one that matters: a provider's
   * opinion about workspace A's people must not be readable by workspace B.
   */
  const [pa, pb] = [...ids].sort();
  if (pa !== undefined && pb !== undefined && pa !== pb) {
    await tx.insert(schema.judgments).values({
      aIdentityId: pa,
      bIdentityId: pb,
      provider: 'fake',
      model: 'fake-0',
      question: 'same_person',
      probability: 0.5,
      stateHash: 'a'.repeat(64),
    });
  }
  await tx
    .insert(schema.judgmentUsage)
    .values({ provider: 'jev', month: '2026-09', calls: 1, cap: 10 });
  /*
   * `polar_events` is deliberately *not* seeded here, and cannot be: this
   * transaction is `ocmgr_app`, which has SELECT on that table and nothing
   * else (migration 0036). `beforeAll` inserts the row instead.
   */
  return { identityIds: ids };
}

/**
 * Every table this file is about: the tenant ones.
 *
 * `auth_*` is excluded because it is deliberately outside the tenant model —
 * one person spans the workspaces they belong to, and the session row is what
 * *names* a workspace, so it cannot be filtered by one. `migrations.test.ts`
 * holds that allowlist with a reason per table and checks the grants that stand
 * in for the policies; here they would only ever assert that an empty table is
 * empty.
 */
async function tenantTables(t: TestDatabase): Promise<string[]> {
  const { rows } = await t.superuser.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1",
  );
  const nonTenant = new Set<string>(schema.AUTH_TABLES);
  return rows.map((r) => r.table_name).filter((name) => !nonTenant.has(name));
}

describe.skipIf(databaseUrl() === null)('two-workspace isolation', () => {
  let t: TestDatabase;
  let wsA: string;
  let wsB: string;
  let idsA: string[];
  let idsB: string[];
  let tables: string[];

  beforeAll(async () => {
    t = await freshDatabase();
    wsA = await seedWorkspace(t.system);
    wsB = await seedWorkspace(t.system);
    const rnd = mulberry32(7);
    idsA = (await t.db.tenant(wsA, (tx) => populate(tx, rnd))).identityIds;
    idsB = (await t.db.tenant(wsB, (tx) => populate(tx, rnd))).identityIds;
    // Nothing writes this table any more; it is dropped in a later release.
    for (const ws of [wsA, wsB])
      await t.superuser.query(
        "insert into polar_events(workspace_id,event_id,type) values ($1,$2,'subscription.updated')",
        [ws, `evt_${ws}`],
      );
    for (const ws of [wsA, wsB]) {
      await t.superuser.query(
        "insert into usage_days(workspace_id,day,metric,count) values ($1,current_date,'events_in',1)",
        [ws],
      );
      // The app role may only read link_click_days; a later compaction job writes it.
      await t.superuser.query(
        'insert into link_click_days(workspace_id,link_id,day,clicks,unique_visitors,bots) select workspace_id,id,current_date,3,2,1 from tracked_links where workspace_id=$1 limit 1',
        [ws],
      );
      await t.superuser.query(
        "insert into destination_usage_receipts(workspace_id,event_id,destination_id,sent_at) select workspace_id,id,'test',now() from outbound_events where workspace_id=$1 limit 1",
        [ws],
      );
    }
    // Exercise every operations table with linked rows on both sides of the tenant boundary.
    for (const ws of [wsA, wsB]) {
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`with definition as (
           insert into workflow_definitions(principal,subscription_id,revision,enabled) values('user:test','sub_test',1,true) returning id
        ), dispatch as (
           insert into workflow_dispatches(definition_id,tenant,destination_id,event_key,transport_id) select id,'tenant','sub_test','event','transport' from definition returning id
        ), run as (
           insert into workflow_runs(principal,dispatch_id,execution_key) select 'user:test',id,'initial' from dispatch returning id
        ), step as (
           insert into workflow_steps(run_id,source,update_id,sequence,digest) select id,'reported','start',1,'digest' from run
        ), action as (
           insert into community_actions(principal,operation_key,kind,state,evidence,occurred_at,run_id) select 'user:test','test','welcome','attempted','reported',now(),id from run returning id
        ), subject as (
           insert into community_action_subjects(action_id,member_id,role,occurred_at) select action.id,members.id,'recipient',now() from action cross join members limit 1
        )
        insert into community_action_evidence(principal,action_id,source,evidence_key,state) select 'user:test',id,'reported','attempt','attempted' from action`);
        await tx.execute(sql`with item as (
          insert into attention_items(principal,kind,source,source_key,service,reason) values('workspace','issue','sink','case','Service','failed') returning id
        ), follower as (
          insert into attention_followers(item_id,recipient) select id,'user:test' from item
        ), history as (
          insert into attention_activity(item_id,actor,action,key) select id,'user:test','claim','claim' from item
        ), notice as (
          insert into attention_notifications(item_id,recipient,key,kind) select id,'user:test','open','opened' from item
        )
        insert into issue_occurrences(item_id,episode,operation) select id,1,'attempt' from item`);
        await tx.execute(sql`insert into attention_preferences(recipient) values('user:test')`);
        await tx.execute(
          sql`insert into agent_link_addresses(agent,address,allowed,decided_by) values('OpenClaw','https://gateway.example.com',true,'user:test')`,
        );
        await tx.execute(
          sql`insert into attention_signals(source,delivery,service,reason,state) values('sink','attempt','Service','failed','open')`,
        );
        await tx.execute(
          sql`insert into gateway_policy_requests(principal,server_id,generation,revision,digest,reason,expires_at) values('user:test',gen_random_uuid(),1,1,'test','setup',now()+interval '1 day')`,
        );
        await tx.execute(sql`with plan as (
          insert into outcome_plans(name,definition,state,request_key) values('test','{}','draft','test') returning id
        )
        insert into outcome_cases(plan_id,revision,definition,member_id,anchor_id,started_at,deadline) select plan.id,1,'{}',members.id,gen_random_uuid(),now(),now() from plan cross join members limit 1`);
        await tx.execute(sql`with hook as (
          insert into signal_webhooks(name,destination,topics,filters) values('test','test',array['member.tagged'],'{}') returning id
        )
        insert into signal_deliveries(hook_id,topic,data) select id,'member.tagged','{}' from hook`);
      });
    }
    tables = await tenantTables(t);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('every table is populated for both workspaces', async () => {
    for (const table of tables) {
      const column = table === 'workspaces' ? 'id' : 'workspace_id';
      for (const workspace of [wsA, wsB]) {
        const { rows } = await t.superuser.query<{ n: number }>(
          `select count(*)::int as n from "${table}" where ${column} = $1`,
          [workspace],
        );
        expect(rows[0]?.n, `${table} in ${workspace}`).toBeGreaterThan(0);
      }
    }
  });

  it('tenant counts equal the superuser count partitioned by workspace_id', async () => {
    const pairs: [string, string][] = [
      [wsA, wsB],
      [wsB, wsA],
    ];
    for (const [ws, other] of pairs) {
      for (const table of tables) {
        if (table === 'instance_app_lifecycle_receipts') continue; // Insert-only, checked below.
        const column = table === 'workspaces' ? 'id' : 'workspace_id';
        const expected = (
          await t.superuser.query<{ n: number }>(
            `select count(*)::int as n from "${table}" where ${column} = $1`,
            [ws],
          )
        ).rows[0]?.n;
        const seen = await t.db.tenant(ws, async (tx) => {
          const total = await tx.execute<{ n: number }>(
            sql.raw(`select count(*)::int as n from "${table}"`),
          );
          const leaked = await tx.execute<{ n: number }>(
            sql`select count(*)::int as n from ${sql.raw(`"${table}"`)} where ${sql.raw(column)} = ${other}`,
          );
          return { total: total.rows[0]?.n, leaked: leaked.rows[0]?.n };
        });
        expect(seen.total, `${table} as ${ws}`).toBe(expected);
        expect(seen.leaked, `${table} leak into ${ws}`).toBe(0);
      }
    }
  });

  it('grants only tenant-scoped insert on lifecycle receipt digests', async () => {
    const table = 'instance_app_lifecycle_receipts';
    const { rows } = await t.superuser.query<{ privilege_type: string }>(
      `select privilege_type from information_schema.role_table_grants
        where table_schema='public' and table_name=$1 and grantee='ocmgr_app'`,
      [table],
    );
    expect(rows).toEqual([{ privilege_type: 'INSERT' }]);
    await expectDbError(
      t.db.tenant(wsA, (tx) => tx.select().from(schema.instanceAppLifecycleReceipts)),
      /permission denied/,
    );
    await expectDbError(
      t.db.tenant(wsA, (tx) =>
        tx
          .insert(schema.instanceAppLifecycleReceipts)
          .values({ id: crypto.randomUUID(), workspaceId: wsB }),
      ),
      /row-level security/,
    );
  });

  it('A cannot read, update or claim B rows by id', async () => {
    const target = idsB[0] as string;
    await t.db.tenant(wsA, async (tx) => {
      const rows = await tx.select().from(schema.identities).where(sql`id = ${target}`);
      expect(rows).toEqual([]);
      const updated = await tx
        .update(schema.identities)
        .set({ lastSeen: new Date() })
        .where(sql`id = ${target}`)
        .returning({ id: schema.identities.id });
      expect(updated).toEqual([]);
    });
    await expectDbError(
      t.db.tenant(wsA, (tx) => tx.insert(schema.members).values({ workspaceId: wsB })),
      /row-level security/,
    );
    await expectDbError(
      t.db.tenant(wsA, (tx) => tx.insert(schema.workspaces).values({ name: 'x', slug: 'x-slug' })),
      /row-level security/,
    );
  });

  it('A cannot link, unlink or assert against B identities', async () => {
    const [a] = idsA as [string];
    const [b] = idsB as [string];
    await expectDbError(
      t.db.tenant(wsA, (tx) => linkPair(tx, a, b)),
      /unknown identity/,
    );
    await expectDbError(
      t.db.tenant(wsA, (tx) =>
        tx.insert(schema.negativeAssertions).values({
          aIdentityId: a < b ? a : b,
          bIdentityId: a < b ? b : a,
          authorType: 'user',
          groupId: crypto.randomUUID(),
        }),
      ),
      /foreign key|row-level security/,
    );
  });

  it('ocmgr_app with no GUC reads zero rows everywhere and cannot insert', async () => {
    await asAppRoleWithoutTenant(t.pool, async (client) => {
      for (const table of tables) {
        if (table === 'instance_app_lifecycle_receipts') continue; // No SELECT grant in any workspace.
        const { rows } = await client.query<{ n: number }>(
          `select count(*)::int as n from "${table}"`,
        );
        expect(rows[0]?.n, table).toBe(0);
      }
      await expect(client.query('insert into members default values')).rejects.toThrow(
        /null value in column "workspace_id"|row-level security/,
      );
    });
  });

  it('the non-superuser owner with no GUC reads zero rows (FORCE RLS)', async () => {
    for (const table of tables) {
      const { rows } = await t.pool.query<{ n: number }>(
        `select count(*)::int as n from "${table}"`,
      );
      expect(rows[0]?.n, table).toBe(0);
    }
  });

  it('the GUC and role do not leak out of a tenant transaction', async () => {
    await t.db.tenant(wsA, async (tx) => {
      const r = await tx.execute<{ u: string; ws: string }>(
        sql`select current_user as u, current_setting('app.workspace_id', true) as ws`,
      );
      expect(r.rows[0]).toEqual({ u: 'ocmgr_app', ws: wsA });
    });
    // Same pool, fresh checkout(s): no role, no tenant.
    for (let i = 0; i < 4; i++) {
      const { rows } = await t.pool.query<{ u: string; ws: string | null }>(
        "select current_user as u, nullif(current_setting('app.workspace_id', true), '') as ws",
      );
      expect(rows[0]).toEqual({ u: 'ocmgr_migrator', ws: null });
    }
  });

  /**
   * The rollback path is the one that matters: the GUC is set with
   * `set_config(..., is_local => true)`, and after a ROLLBACK
   * `current_setting('app.workspace_id', true)` reports '' rather than NULL on
   * that connection. That empty string is exactly what the `nullif` in every
   * policy exists for — without it the `::uuid` cast would raise, and a policy
   * that raises where it should return nothing is a policy nobody trusts.
   */
  it('a rolled-back tenant transaction leaves no readable tenant behind', async () => {
    const boom = new Error('rollback');
    await expect(
      t.db.tenant(wsA, async (tx) => {
        // Prove the tenant really was in scope before the rollback.
        const before = await tx.select().from(schema.identities);
        expect(before.length).toBeGreaterThan(0);
        throw boom;
      }),
    ).rejects.toBe(boom);

    // Every pooled connection, in case the rolled-back one is handed back out.
    for (let i = 0; i < 8; i++) {
      const client = await t.pool.connect();
      try {
        const state = await client.query<{ u: string; raw: string; ws: string | null }>(
          `select current_user as u,
                  current_setting('app.workspace_id', true) as raw,
                  nullif(current_setting('app.workspace_id', true), '') as ws`,
        );
        expect(state.rows[0]?.u).toBe('ocmgr_migrator');
        expect(state.rows[0]?.ws).toBeNull();
        expect(['', null]).toContain(state.rows[0]?.raw);
        for (const table of tables) {
          const { rows } = await client.query<{ n: number }>(
            `select count(*)::int as n from "${table}"`,
          );
          expect(rows[0]?.n, `${table} after rollback`).toBe(0);
        }
      } finally {
        client.release();
      }
    }
  });

  it('the app role releases its connection when the callback throws', async () => {
    const boom = new Error('boom');
    for (let i = 0; i < 12; i++) {
      await expect(t.db.tenant(wsA, () => Promise.reject(boom))).rejects.toBe(boom);
    }
    // The pool has max 4; if a throw leaked a client this would never resolve.
    const seen = await t.db.tenant(wsA, (tx) => tx.select().from(schema.identities));
    expect(seen.length).toBeGreaterThan(0);
  });
});
