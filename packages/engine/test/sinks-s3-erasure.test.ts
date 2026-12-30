import { randomBytes, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { configureEgress } from '@ocmgr/egress';
import { setEventsIncludePersonalData } from '@ocmgr/events';
import { createPieceConnector, pieceMapping, sinkMappingById } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { redactMember } from '../src/redact.js';
import { sinkConnectorName } from '../src/sinks/configuration.js';
import {
  createSink,
  deliverSink,
  enqueueSinkDeliveries,
  type SinkRuntime,
  sweepSinkEvents,
  sweepWorkflowEvents,
  verifySink,
} from '../src/sinks.js';

const connector = createPieceConnector(pieceMapping('s3'), {}) as unknown as Connector;
it.each(['s3', 's3-organisations', 's3-activities'])(
  'names the registered connection in %s setup guidance',
  (id) => {
    expect(sinkConnectorName(sinkMappingById(id))).toBe('piece:s3');
  },
);

function decode(body?: Buffer) {
  if (!body) throw new Error('Expected an uploaded object');
  return JSON.parse(gunzipSync(body).toString());
}

describe.skipIf(databaseUrl() === null)('S3 historical erasure', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `s3:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
    configureEgress('deny');
  });
  afterAll(async () => {
    configureEgress('allow');
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(mapping = 's3') {
    const ws = await seedWorkspace(t.system);
    const { sink, person, control, connection } = await t.db.tenant(ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      const connection = await createConnection(
        tx,
        {
          kind: 'piece:s3',
          config: { bucket: 'test-exports', region: 'eu-west-1', prefix: 'private/test' },
          credentials: { accessKeyId: 'EXAMPLEKEY', secretAccessKey: 'test-secret' },
        },
        connector,
      );
      const sink = await createSink(tx, {
        name: 'Export',
        mapping,
        connectionId: connection.id,
        ...(mapping === 's3-activities' ? { config: { include_titles: true } } : {}),
      });
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      const person = await seedIdentity(tx, connection.id);
      const control = await seedIdentity(tx, connection.id);
      await tx.insert(schema.memberProfiles).values(
        [person, control].map(({ memberId }) => ({
          memberId,
          attrs: { name: 'Synthetic', email: 'same@example.test' },
        })),
      );
      return { sink, person, control, connection };
    });
    // Exercise the hosted adapter through signing. Intercept only the final PUT.
    const objects = new Map<string, Buffer>();
    const puts: string[] = [];
    const runtime = {
      connectorFor: () => connector,
      s3Fetch: async (input, init) => {
        const url = new URL(String(input));
        expect(url.origin).toBe('https://test-exports.s3.eu-west-1.amazonaws.com');
        expect(init?.method).toBe('PUT');
        expect(init?.redirect).toBe('error');
        expect(new Headers(init?.headers).has('x-amz-acl')).toBe(false);
        const key = decodeURIComponent(url.pathname.slice(1));
        puts.push(key);
        objects.set(key, Buffer.from(init?.body as Buffer));
        return new Response(null, { status: 200 });
      },
    } satisfies SinkRuntime;
    const run = (id: string, overrides: Partial<SinkRuntime> = {}) =>
      deliverSink(t.db, ws, id, { ...runtime, ...overrides });
    const send = async (memberId: string, activityId?: string) => {
      const [d] = await t.db.tenant(ws, (tx) =>
        enqueueSinkDeliveries(tx, {
          eventId: randomUUID(),
          topic: activityId ? 'activity.created' : 'member.updated',
          payload: { member_id: memberId, activity_id: activityId },
        }),
      );
      if (!d) throw new Error('Missing upsert');
      expect(await run(d.deliveryId)).toMatchObject({ status: 'sent' });
      return puts.at(-1) as string;
    };
    const erase = async () => {
      await redactMember(t.db, ws, { memberId: person.memberId, reason: 'Synthetic S3 erasure' });
      const ds = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
      const d = ds.find((r) => r.action === 'redact' && r.sinkId === sink.id);
      if (!d) throw new Error('Missing erasure');
      return d.deliveryId;
    };
    return { ws, person, control, sink, connection, objects, puts, run, send, erase, runtime };
  }

  it('checks the configuration under deny without claiming write access or leaving a probe object', async () => {
    const f = await fixture();
    const s3Fetch = vi.fn<typeof fetch>();
    const result = await verifySink(t.db, f.ws, f.sink.id, { ...f.runtime, s3Fetch });
    expect(result).toMatchObject({
      ok: true,
      message: expect.stringContaining('Write access is untested'),
    });
    expect(s3Fetch).not.toHaveBeenCalled();
  });

  it('protects the address after a possible write, even when archived, while allowing key rotation', async () => {
    const f = await fixture();
    const update = (config: Record<string, string>, credentials?: Record<string, string>) =>
      t.db.tenant(f.ws, (tx) =>
        updateConnection(tx, {
          connectionId: f.connection.id,
          config,
          connectorFor: () => connector,
          ...(credentials ? { credentials } : {}),
        }),
      );
    await update({ prefix: 'corrected' });
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.sinkDeliveries).values({
        eventId: randomUUID(),
        sinkId: f.sink.id,
        memberId: f.person.memberId,
        action: 'upsert',
        attempts: 1,
        status: 'failed',
      });
      await tx
        .update(schema.sinks)
        .set({ enabled: false, deletedAt: new Date() })
        .where(eq(schema.sinks.id, f.sink.id));
    });
    await expect(update({ bucket: 'other-bucket' })).rejects.toThrow(/original bucket and prefix/);
    await expect(update({ prefix: 'other' })).rejects.toThrow(/original bucket and prefix/);
    // The same name can refer to an unrelated bucket in another partition.
    for (const region of ['cn-north-1', 'us-gov-west-1']) {
      await expect(update({ region })).rejects.toThrow(/AWS partition/);
    }
    // An incorrect signing region is repairable within the same namespace.
    expect(await update({ region: 'eu-north-1' })).toMatchObject({
      config: { bucket: 'test-exports', prefix: 'corrected', region: 'eu-north-1' },
    });
    expect(await update({}, { secretAccessKey: 'rotated-test-secret' })).toMatchObject({
      config: { bucket: 'test-exports', prefix: 'corrected' },
      changedCredentials: ['secretAccessKey'],
    });
  });

  it('resumes at the failed key, preserves original sequences and leaves a same-email control intact', async () => {
    const f = await fixture();
    const a = await f.send(f.person.memberId);
    const b = await f.send(f.person.memberId);
    const control = await f.send(f.control.memberId);
    const before = new Map(f.objects);
    expect(decode(before.get(a))).toMatchObject({ email: 'same@example.test', redacted: false });
    const id = await f.erase();
    const failed = await f.run(id, {
      s3Fetch: async (input, init) =>
        decodeURIComponent(new URL(String(input)).pathname.slice(1)) === b
          ? new Response(null, { status: 403 })
          : f.runtime.s3Fetch(input, init),
    });
    expect(failed).toMatchObject({ status: 'retry_after' });
    expect(decode(f.objects.get(a)).redacted).toBe(true);
    expect(f.objects.get(b)).toEqual(before.get(b));
    const [pending] = await t.db.tenant(f.ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
    );
    expect(pending).toMatchObject({
      status: 'pending',
      attempts: 0,
      s3Cleanup: { through: decode(before.get(a)).delivery_sequence },
    });
    expect(await f.run(id, { now: () => new Date(Date.now() + 3700000) })).toMatchObject({
      status: 'sent',
    });
    expect(f.puts.filter((k) => k === a)).toHaveLength(2);
    expect(f.objects.size).toBe(4);
    expect(f.objects.get(control)).toEqual(before.get(control));
    for (const key of [a, b]) {
      const prior = decode(before.get(key));
      expect(decode(f.objects.get(key))).toMatchObject({
        member_id: f.person.memberId,
        version: prior.version,
        delivery_sequence: prior.delivery_sequence,
        redacted: true,
        name: null,
        email: null,
      });
    }
    const marker = [...f.objects.keys()].find((k) => k.endsWith(`${id}.jsonl.gz`));
    if (!marker) throw new Error('Missing tombstone');
    expect(decode(f.objects.get(marker)).redacted).toBe(true);
  });

  it('overwrites the original outreach object even after the evidence loses its member', async () => {
    const f = await fixture('s3-activities');
    const actionId = randomUUID();
    await t.db.tenant(f.ws, async (tx) => {
      await tx.execute(sql`update sinks set config='{"workflow_events":true}'`);
      await tx.insert(schema.communityActions).values({
        id: actionId,
        principal: 'user',
        operationKey: 'welcome',
        kind: 'welcome',
        state: 'succeeded',
        evidence: 'reported',
        occurredAt: new Date(),
      });
      await tx.insert(schema.communityActionSubjects).values({
        actionId,
        memberId: f.person.memberId,
        role: 'recipient',
        occurredAt: new Date(),
      });
      await tx.insert(schema.communityActionEvidence).values({
        principal: 'user',
        actionId,
        source: 'reported',
        evidenceKey: 'sent',
        state: 'succeeded',
        memberId: f.person.memberId,
      });
    });
    const {
      created: [delivery],
    } = await t.db.tenant(f.ws, (tx) => sweepWorkflowEvents(tx));
    if (!delivery) throw new Error('Missing outreach');
    expect(await f.run(delivery.deliveryId)).toMatchObject({ status: 'sent' });
    const key = f.puts[0] as string;
    expect(decode(f.objects.get(key))).toMatchObject({
      activity_id: delivery.farId,
      ref: actionId,
      connection_id: null,
      redacted: false,
    });
    await t.db.tenant(f.ws, (tx) => tx.update(schema.sinks).set({ enabled: false }));
    expect(await f.run(await f.erase())).toMatchObject({ status: 'sent' });
    expect(f.puts.at(-1)).toBe(key);
    expect(f.objects.size).toBe(2);
    for (const body of f.objects.values())
      expect(decode(body)).toMatchObject({
        activity_id: delivery.farId,
        type: 'outreach.welcome.succeeded',
        ref: null,
        redacted: true,
      });
  });

  it('overwrites an activity with the same safe structural fields as its tombstone', async () => {
    const f = await fixture('s3-activities');
    const activityId = randomUUID();
    await t.db.tenant(f.ws, (tx) =>
      tx.insert(schema.activityEvents).values({
        id: activityId,
        connectionId: f.connection.id,
        identityId: f.person.id,
        externalId: activityId,
        type: 'github.issue_opened',
        occurredAt: new Date(),
        ref: 'org/secret#1',
        payload: { title: 'Sensitive title', repo: 'org/secret' },
      }),
    );
    const key = await f.send(f.person.memberId, activityId);
    expect(decode(f.objects.get(key)).title).toBe('Sensitive title');
    expect(await f.run(await f.erase())).toMatchObject({ status: 'sent' });
    expect(f.objects.size).toBe(2);
    for (const body of f.objects.values()) {
      expect(decode(body)).toMatchObject({
        activity_id: activityId,
        member_id: f.person.memberId,
        redacted: true,
        ref: null,
        title: null,
        container: null,
      });
    }
  });

  it('pages through a shared key and limits overwrites to the erased membership window', async () => {
    const f = await fixture();
    const memberId = f.person.memberId;
    const sinkId = f.sink.id;
    const id = randomUUID();
    const prior = await t.db.tenant(f.ws, async (tx) => {
      const rows = await tx
        .insert(schema.sinkDeliveries)
        .values(
          Array.from({ length: 35 }, (_, i) => {
            const at = new Date(Date.UTC(2025, 0, i + 1));
            return {
              memberId,
              sinkId,
              eventId: randomUUID(),
              action: 'upsert',
              status: 'sent',
              sentAt: at,
              createdAt: at,
            };
          }),
        )
        .returning({ id: schema.sinkDeliveries.id });
      await tx.insert(schema.sinkDeliveries).values({
        id,
        memberId,
        sinkId,
        eventId: randomUUID(),
        action: 'redact',
        s3Cleanup: {
          through: 0,
          windows: [{ from: '2025-01-02T00:00:00Z', to: '2025-02-03T00:00:00Z' }],
        },
      });
      return rows;
    });
    expect(await f.run(id)).toMatchObject({ status: 'retry_after' });
    expect(f.objects.size).toBe(33); // Marker and first 32 prior keys.
    expect(await f.run(id, { now: () => new Date(Date.now() + 120000) })).toMatchObject({
      status: 'sent',
    });
    const keys = f.puts.map((k) => k.split('/').at(-1)).filter((k) => k !== `${id}.jsonl.gz`);
    expect(keys).toEqual(prior.slice(1, -1).map((r) => `${r.id}.jsonl.gz`));
  });

  it('scrubs a personal organisation on dissolution and preserves the original UTC key', async () => {
    const f = await fixture('s3-organisations');
    const organisationId = randomUUID();
    const priorId = randomUUID();
    const id = randomUUID();
    const common = { sinkId: f.sink.id, subjectKind: 'organisation', organisationId };
    await t.db.tenant(f.ws, async (tx) => {
      await tx.insert(schema.sinkDeliveries).values({
        ...common,
        id: priorId,
        action: 'upsert',
        eventId: randomUUID(),
        status: 'sent',
        organisationHeadcount: 1,
        createdAt: new Date('2025-12-01T23:30:00-02:00'),
      });
      await tx
        .insert(schema.sinkDeliveries)
        .values({ ...common, id, eventId: randomUUID(), action: 'dissolve' });
    });
    expect(await f.run(id)).toMatchObject({ status: 'sent' });
    const key = `private/test/sink=${f.sink.id}/dt=2025-12-02/${priorId}.jsonl.gz`;
    expect(decode(f.objects.get(key))).toMatchObject({
      organisation_id: organisationId,
      dissolved: true,
      name: null,
      domain: null,
    });
  });

  it.each([
    ['its replacement', true],
    ['nobody', false],
  ])(
    'K3: an archived sink’s cleanup scrubs its own object when %s wrote the company again',
    async (_l, replaced) => {
      const f = await fixture('s3-organisations');
      const organisationId = randomUUID();
      const prior = randomUUID();
      const cleanup = randomUUID();
      const common = { subjectKind: 'organisation', organisationId } as const;
      await t.db.tenant(f.ws, async (tx) => {
        await tx.insert(schema.organisations).values({
          id: organisationId,
          key: 'domain:acme.io',
          kind: 'email_domain',
          name: 'Acme',
          domain: 'acme.io',
          memberCount: 1,
        });
        const own = { ...common, sinkId: f.sink.id, eventId: randomUUID() };
        await tx.insert(schema.sinkDeliveries).values([
          {
            ...own,
            id: prior,
            action: 'upsert',
            status: 'sent',
            organisationHeadcount: 1,
            createdAt: new Date('2025-12-02T01:30:00Z'),
          },
          { ...own, id: cleanup, eventId: randomUUID(), action: 'dissolve' },
        ]);
        await tx
          .update(schema.sinks)
          .set({ enabled: false, deletedAt: new Date() })
          .where(eq(schema.sinks.id, f.sink.id));
        if (!replaced) return;
        const next = await createSink(tx, {
          name: 'Export 2',
          mapping: 's3-organisations',
          connectionId: f.connection.id,
        });
        await tx
          .update(schema.sinks)
          .set({ enabled: true, verifiedAt: new Date() })
          .where(eq(schema.sinks.id, next.id));
        await tx.insert(schema.sinkDeliveries).values({
          ...common,
          sinkId: next.id,
          eventId: randomUUID(),
          action: 'upsert',
          status: 'sent',
          sentAt: new Date(Date.now() + 60_000),
          organisationHeadcount: 1,
        });
      });
      const result = await f.run(cleanup);
      const key = `private/test/sink=${f.sink.id}/dt=2025-12-02/${prior}.jsonl.gz`;
      expect([result.status, f.puts.includes(key)]).toEqual(['sent', true]);
    },
  );
});
