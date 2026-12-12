import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mapCsvUpload } from '@ocmgr/connectors';
import { sendCsvUploadBatch, WebhookResult } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { importCsvBatch, processInbound, replayInbound } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

/**
 * A hosted workspace cannot put a file in the import directory. A browser
 * upload takes CSV rows in batches, as a Slack export ZIP does, and the worker
 * ingests them through the common path.
 */
describe.skipIf(databaseUrl() === null)('browser CSV upload', () => {
  let h: ApiHarness;
  const headers = ['Email or Identifier (Required)', 'First Name', 'Last Name', 'Company Name'];
  const batch = (rows: string[][], file = 'members.csv') => ({
    batchId: randomBytes(32).toString('hex'),
    observedAt: '2026-11-07T10:00:00.000Z',
    file,
    headers,
    rows,
  });
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `csv:${randomBytes(32).toString('base64')}`);
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  const create = async (config: Record<string, unknown>) =>
    h.request('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ kind: 'csv', name: 'Uploaded members', config }),
    });
  const upload = (id: string, body: unknown, token = h.adminToken) =>
    h.request(`/v1/connections/${id}/csv-upload`, {
      method: 'POST',
      token,
      body: JSON.stringify(body),
    });

  it('creates a source with no server path, imports uploaded rows, and verifies without a file', async () => {
    const created = await create({ browserUpload: true });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const verified = await h.request(`/v1/connections/${id}/verify`, {
      method: 'POST',
      token: h.adminToken,
    });
    expect(await verified.json()).toMatchObject({ ok: true, message: 'Ready for a CSV upload.' });

    const before = await h.t.db.tenant(h.workspaceId, async (tx) => ({
      inbound: await tx.select().from(schema.inboundEvents),
      audit: await tx.select().from(schema.auditEvents),
    }));
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) =>
        importCsvBatch(
          tx,
          {
            ...batch([['shared@example.test', 'Shared', 'Preview', 'Example']]),
            id,
            dry_run: true,
          },
          { type: 'user' },
          mapCsvUpload,
        ),
      ),
    ).toMatchObject({ dryRun: true, rows: 1, accounts: 1 });
    const preview = await upload(id, {
      ...batch([['preview@example.test', 'Preview', 'Person', 'Example']]),
      dry_run: true,
    });
    expect(preview.status).toBe(202);
    const predicted = await preview.json();
    expect(predicted).toMatchObject({ dryRun: true, rows: 1, accounts: 1 });
    expect(predicted).not.toHaveProperty('inbound_event_id');
    expect(
      await h.t.db.tenant(h.workspaceId, async (tx) => ({
        inbound: await tx.select().from(schema.inboundEvents),
        audit: await tx.select().from(schema.auditEvents),
      })),
    ).toEqual(before);
    const accepted = await upload(
      id.toUpperCase(),
      batch([
        ['rosa@example.test', 'Rosa', 'Quint', 'Northwind'],
        ['tomas@example.test', 'Tomas', 'Ek', 'Contoso'],
      ]),
    );
    expect(accepted.status).toBe(202);
    const receipt = (await accepted.json()) as {
      inbound_event_id: string;
      rows: number;
      accounts: number;
    };
    expect(receipt).toMatchObject({
      rows: 2,
      accounts: 2,
      duplicate: false,
      columns: [
        {
          file: 'members.csv',
          mapping: 'commonroom-upload',
          stream: 'contacts',
          assignments: expect.any(Array),
        },
      ],
    });
    await processInbound(h.t.db, h.workspaceId, receipt.inbound_event_id);
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ status: schema.inboundEvents.status })
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
    );
    expect(row?.status).toBe('processed');
    const accounts = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, id)),
    );
    expect(accounts.map((a) => a.externalId).sort()).toEqual([
      'email:rosa@example.test',
      'email:tomas@example.test',
    ]);

    // Run now has no file to read: refused before a run exists.
    const run = await h.request(`/v1/connections/${id}/backfill`, {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({}),
    });
    expect(run.status).toBe(400);
    expect(JSON.stringify(await run.json())).toContain('uploaded in the browser');
  });

  it('proposes a plan over REST, validates create/update, and verifies legacy invalid plans', async () => {
    const proposed = await h.request('/v1/csv/propose', {
      method: 'POST',
      body: JSON.stringify({ file: 'members.csv', headers }),
    });
    expect(proposed.status).toBe(200);
    const { columns } = (await proposed.json()) as { columns: { mapping: string }[] };
    const created = await create({ browserUpload: true, columns });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    if (!columns[0]) throw new Error('Expected a plan');
    columns[0].mapping = 'auto';
    expect((await create({ browserUpload: true, columns })).status).toBe(400);
    const edited = await h.request(`/v1/connections/${id}`, {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ config: { columns } }),
    });
    expect(edited.status).toBe(400);
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'csv', browserUpload: true, columns } })
        .where(eq(schema.connections.id, id)),
    );
    const verified = await h.request(`/v1/connections/${id}/verify`, {
      method: 'POST',
      token: h.adminToken,
    });
    expect(await verified.json()).toMatchObject({ ok: false });
  });

  it('deduplicates reopened files across read times, including retained legacy receipts', async () => {
    const { id } = (await (await create({ browserUpload: true })).json()) as { id: string };
    const input = batch([['rosa@example.test', 'Rosa', 'Quint', 'Northwind']]);
    const later = { ...input, observedAt: '2026-11-08T10:00:00.000Z' };
    const accepted = (await (await upload(id.toUpperCase(), input)).json()) as {
      inbound_event_id: string;
    };
    expect(accepted).toMatchObject({ duplicate: false });
    expect(await (await upload(id, later)).json()).toMatchObject({
      duplicate: true,
      inbound_event_id: accepted.inbound_event_id,
    });
    const legacy = {
      ...input,
      batchId: randomBytes(32).toString('hex'),
      observedAt: '2026-11-07T10:00:00.123456Z',
    };
    const page = WebhookResult.parse(
      mapCsvUpload({ browserUpload: true }, legacy, {
        connectionId: id.toUpperCase(),
        ingestRunId: 'upload',
        observedAt: legacy.observedAt,
      }),
    );
    const digest = createHash('sha256').update(JSON.stringify(page)).digest('hex');
    const [old] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .insert(schema.inboundEvents)
        .values({
          connectionId: id,
          adapter: 'csv-upload',
          verified: true,
          providerEventId: `csv-upload:${legacy.batchId}:${digest}`,
          payload: page,
          observedAt: new Date(legacy.observedAt),
        })
        .returning({ id: schema.inboundEvents.id }),
    );
    expect(await (await upload(id, { ...later, batchId: legacy.batchId })).json()).toMatchObject({
      duplicate: true,
      inbound_event_id: old?.id,
    });
    if (!old) throw new Error('Missing historical receipt');
    await h.t.db.redactor(h.workspaceId, (tx) =>
      tx
        .update(schema.inboundEvents)
        .set({ payload: null, rawPayload: null, redactedAt: new Date() })
        .where(eq(schema.inboundEvents.id, old.id)),
    );
    expect(await (await upload(id, { ...later, batchId: legacy.batchId })).json()).toMatchObject({
      duplicate: true,
      inbound_event_id: old.id,
    });
    const [erased] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ payload: schema.inboundEvents.payload })
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, old.id)),
    );
    expect(erased?.payload).toBeNull();
    expect(
      await (
        await upload(id, { ...later, rows: [['rosa@example.test', 'Rosa', 'Quint', 'Contoso']] })
      ).json(),
    ).toMatchObject({ duplicate: false });
    // An erased current receipt still answers for its own content, but it must
    // not swallow a different mapping of the same batch: its ID is a content
    // hash, so only the legacy format needs the erased-receipt fallback.
    await h.t.db.redactor(h.workspaceId, (tx) =>
      tx
        .update(schema.inboundEvents)
        .set({ payload: null, rawPayload: null, redactedAt: new Date() })
        .where(eq(schema.inboundEvents.id, accepted.inbound_event_id)),
    );
    expect(await (await upload(id, later)).json()).toMatchObject({
      duplicate: true,
      inbound_event_id: accepted.inbound_event_id,
    });
    expect(
      await (
        await upload(id, { ...later, rows: [['rosa@example.test', 'Rosa', 'Quint', 'Fabrikam']] })
      ).json(),
    ).toMatchObject({ duplicate: false });
  });

  it('recognises an old mixed-case v2 receipt and ingests its retained payload on replay', async () => {
    const { id } = (await (await create({ browserUpload: true })).json()) as { id: string };
    const input = {
      ...batch(
        [
          [
            'ct_0001',
            'retained@example.test',
            'Retained User',
            '2026-08-01T10:04:00.000Z',
            'github_star',
            'github',
            'https://example.test/repo',
          ],
        ],
        'activities.csv',
      ),
      headers: [
        'contact_token',
        'primary_email',
        'full_name',
        'activity_timestamp',
        'activity_type',
        'service_name',
        'url',
      ],
    };
    const stored = WebhookResult.parse(
      mapCsvUpload({ browserUpload: true }, input, {
        connectionId: id.toUpperCase(),
        ingestRunId: 'upload',
        observedAt: input.observedAt,
      }),
    );
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          ...stored,
          fragments: stored.fragments.map((f) => ({ ...f, observedAt: '' })),
        }),
      )
      .digest('hex');
    const [old] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .insert(schema.inboundEvents)
        .values({
          connectionId: id,
          adapter: 'csv-upload',
          verified: true,
          providerEventId: `csv-upload-v2:${input.batchId}:${digest}`,
          payload: stored,
          observedAt: new Date(input.observedAt),
        })
        .returning({ id: schema.inboundEvents.id }),
    );
    if (!old) throw new Error('Missing historical receipt');
    const replay = await h.t.db.tenant(h.workspaceId, (tx) => replayInbound(tx, old.id));
    await processInbound(h.t.db, h.workspaceId, replay.inbound_event_id);
    const identities = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, id)),
    );
    expect(identities).toEqual([{ externalId: 'contact_token:ct_0001' }]);
    const activity = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ type: schema.activityEvents.type })
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.connectionId, id)),
    );
    expect(activity).toEqual([{ type: 'github_star' }]);
    expect(await (await upload(id, input)).json()).toMatchObject({
      duplicate: true,
      inbound_event_id: old.id,
    });
  });

  it('submits expanded batches under the mapped limit and preserves split receipts on retry', async () => {
    const { id } = (await (await create({ browserUpload: true })).json()) as { id: string };
    const input = batch(
      Array.from({ length: 1000 }, (_, n) => [
        `member${n}@example.test`,
        'Ada',
        'Quint',
        'Northwind',
        'Community director',
        'Berlin',
      ]),
    );
    input.headers = [...headers, 'Job Title', 'Location'];
    const ingest = async (observedAt: string) => {
      const receipts: Array<{ id: string; duplicate: boolean }> = [];
      await sendCsvUploadBatch(input.rows, input.batchId, async (rows, batchId) => {
        const response = await upload(id, { ...input, rows, batchId, observedAt });
        if (!response.ok) {
          const { error } = (await response.json()) as {
            error: { message: string; hint?: string };
          };
          throw Object.assign(new Error(error.message), error);
        }
        const body = (await response.json()) as { inbound_event_id: string; duplicate: boolean };
        receipts.push({ id: body.inbound_event_id, duplicate: body.duplicate });
      });
      return receipts;
    };
    const accepted = await ingest(input.observedAt);
    expect(accepted).toHaveLength(2);
    expect(accepted.every((receipt) => !receipt.duplicate)).toBe(true);
    expect(await ingest('2026-11-08T10:00:00.000Z')).toEqual(
      accepted.map((receipt) => ({ ...receipt, duplicate: true })),
    );
  });

  it('refuses rows that fit no mapping, a server-path source, and a write-only key', async () => {
    const { id } = (await (await create({ browserUpload: true })).json()) as { id: string };
    const unmapped = await upload(id, { ...batch([['x']]), headers: ['Favourite colour'] });
    expect(unmapped.status).toBe(400);
    expect(JSON.stringify(await unmapped.json())).toContain('matches no CSV mapping');

    const write = await upload(
      id,
      batch([['ada@example.test', 'Ada', 'Vint', 'Fabrikam']]),
      h.token,
    );
    expect(write.status).toBe(403);

    const missing = await upload(randomUUID(), batch([['a@example.test', 'A', 'B', 'C']]));
    expect(missing.status).toBe(404);
  });
});
