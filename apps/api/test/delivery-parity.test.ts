import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import {
  createRoutingRule,
  getRoutingRule,
  listInbound,
  previewTransaction,
  recordInbound,
  replayInbound,
} from '@ocmgr/engine';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const slack = vi.hoisted(() => ({ post: vi.fn(), openDirectMessage: vi.fn() }));
vi.mock('@ocmgr/connectors', async (original) => ({
  ...(await original<typeof import('@ocmgr/connectors')>()),
  posterFor: () => ({ poster: slack }),
}));

describe.skipIf(databaseUrl() === null)('delivery API parity regressions', () => {
  let h: ApiHarness;
  let connection: string;
  let member: string;
  const enqueue = vi.fn();
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `delivery:${randomBytes(32).toString('base64')}`);
    h = await apiHarness({ enqueueInbound: enqueue });
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      connection = await seedConnection(tx, 'slack');
      member = (await seedIdentity(tx, connection)).memberId;
    });
  });
  afterAll(async () => {
    await h?.close();
    vi.unstubAllEnvs();
  });
  const post = (path: string, body: object = {}, method = 'POST') =>
    h.request(path, { method, token: h.adminToken, body: JSON.stringify(body) });
  const ctx = () =>
    directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      adminEnabled: true,
    });

  it('previews tests and member cards without Slack calls, cooldown claims or idempotency receipts', async () => {
    const rule = await h.t.db.tenant(h.workspaceId, (tx) =>
      createRoutingRule(tx, {
        name: 'preview',
        source: 'github',
        destinationConnectionId: connection,
        destinationChannelId: 'CPREVIEW',
        enabled: false,
      }),
    );
    for (let i = 0; i < 2; i++) {
      const response = await post(`/v1/routing-rules/${rule.id}/test`, {
        dryRun: true,
        idempotency_key: 'preview-key',
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        dryRun: true,
        sent: false,
        wouldSend: true,
        preview: { blocks: expect.any(Array) },
      });
      const card = await post(`/v1/members/${member}/send-card`, {
        dryRun: true,
        connection_id: connection,
        channel_id: 'CPREVIEW',
      });
      expect(card.status).toBe(200);
      expect(await card.json()).toMatchObject({
        dryRun: true,
        sent: false,
        preview: { blocks: expect.any(Array) },
      });
    }
    const organisation = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [row] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:preview.example',
          kind: 'email_domain',
          name: 'Preview',
          domain: 'preview.example',
          memberCount: 1,
        })
        .returning();
      if (!row) throw new Error('Missing organisation');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: row.id, memberId: member });
      return row.id;
    });
    for (let i = 0; i < 2; i++) {
      const response = await post(`/v1/organisations/${organisation}/send-card`, {
        connection_id: connection,
        channel_id: 'CPREVIEW',
        dryRun: true,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        sent: false,
        dryRun: true,
        preview: { blocks: expect.any(Array) },
      });
    }
    const tool = TOOL_DEFINITIONS.send_routing_test;
    expect(
      await tool.handler(ctx(), tool.input.parse({ rule: rule.id, dryRun: true })),
    ).toMatchObject({ dryRun: true, sent: false });
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.routingRules).where(eq(schema.routingRules.id, rule.id)),
    );
    expect(row?.lastTestAt).toBeNull();
    expect(slack.post).not.toHaveBeenCalled();
    expect(slack.openDirectMessage).not.toHaveBeenCalled();
  });

  it('reads lifetime counts, returns unknown-type warnings, refuses impossible filters and freezes archived rules', async () => {
    const response = await post('/v1/routing-rules', {
      name: 'archive',
      source: 'generic',
      event_types: ['talkz'],
      destination_connection_id: connection,
      destination_channel_id: 'CARCHIVE',
      enabled: false,
    });
    expect(response.status).toBe(201);
    const rule = (await response.json()) as { id: string; warnings: string[] };
    expect(rule.warnings.join(' ')).toContain('talkz');
    const detail = await h.json(`/v1/routing-rules/${rule.id}`);
    expect(detail).toMatchObject({ deliveries: { sent: 0, pending: 0, failed: 0, skipped: 0 } });
    expect(await h.t.db.tenant(h.workspaceId, (tx) => getRoutingRule(tx, rule.id))).toEqual(detail);
    expect(
      (await post(`/v1/routing-rules/${rule.id}`, { filter: { repo_names: ['a/b'] } }, 'PATCH'))
        .status,
    ).toBe(400);
    const archived = await (await post(`/v1/routing-rules/${rule.id}/delete`)).json();
    expect(await (await post(`/v1/routing-rules/${rule.id}/delete`)).json()).toEqual(archived);
    for (const body of [
      { name: 'rename' },
      { enabled: true },
      { destination_user_email: 'team@example.com' },
    ])
      expect((await post(`/v1/routing-rules/${rule.id}`, body, 'PATCH')).status).toBe(409);
    expect((await post(`/v1/routing-rules/${rule.id}/test`)).status).toBe(409);
  });

  it('does not replay for real when dryRun is present, and rejects misspelled flags', async () => {
    const receipt = await h.t.db.tenant(h.workspaceId, async (tx) =>
      recordInbound(tx, {
        connectionId: await seedConnection(tx, 'generic'),
        raw: Buffer.from('{"users":[]}'),
        verified: true,
      }),
    );
    const before = await h.t.db.tenant(h.workspaceId, (tx) => listInbound(tx));
    const response = await post(`/v1/inbound/${receipt.inbound_event_id}/replay`, { dryRun: true });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ dryRun: true });
    expect(await h.t.db.tenant(h.workspaceId, (tx) => listInbound(tx))).toEqual(before);
    expect(enqueue).not.toHaveBeenCalled();
    expect(
      (await post(`/v1/inbound/${receipt.inbound_event_id}/replay`, { dryRnu: true })).status,
    ).toBe(400);
    await previewTransaction(ctx().run, (tx) => replayInbound(tx, receipt.inbound_event_id));
    expect(await h.t.db.tenant(h.workspaceId, (tx) => listInbound(tx))).toEqual(before);
  });

  it('returns enrichment projections without durable requests and exposes connection detail metadata', async () => {
    const response = await post(`/v1/members/${member}/enrich`, { dryRun: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ dryRun: true, projected: expect.any(Array) });
    const batch = await post('/v1/enrichment/batch', { limit: 2, dryRun: true });
    expect(batch.status).toBe(202);
    expect(await batch.json()).toMatchObject({ dryRun: true, results: expect.any(Array) });
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.enrichmentRequests)),
    ).toHaveLength(0);
    expect(await h.json(`/v1/connections/${connection}`, { token: h.adminToken })).toMatchObject({
      createdAt: expect.any(String),
      lastVerify: null,
    });
  });

  it('keeps archived sinks visible by id and opt-in list, and refuses Snowflake collisions before vendor I/O', async () => {
    const c = (await (
      await post('/v1/connections', {
        kind: 'piece:snowflake',
        config: { account: 'example', database: 'COMMUNITY', warehouse: 'COMPUTE_WH' },
      })
    ).json()) as { id: string };
    expect(c.id).toBeTruthy();
    expect(
      (
        await post(
          `/v1/connections/${c.id}`,
          { config: { organisations_table: 'OCMGR_MEMBERS' } },
          'PATCH',
        )
      ).status,
    ).toBe(400);
    const s = (await (
      await post('/v1/sinks', { name: 'archive sink', mapping: 'snowflake', connection_id: c.id })
    ).json()) as { id: string };
    const archive = await (await post(`/v1/sinks/${s.id}/delete`)).json();
    expect(archive).toMatchObject({ archived: true, archivedAt: expect.any(String) });
    expect(await (await post(`/v1/sinks/${s.id}/delete`)).json()).toEqual(archive);
    expect(await h.json(`/v1/sinks/${s.id}`)).toMatchObject({
      archivedAt: expect.any(String),
      enabled: false,
    });
    expect(await h.json('/v1/sinks?include_archived=true')).toMatchObject({
      sinks: expect.arrayContaining([
        expect.objectContaining({ id: s.id, archivedAt: expect.any(String) }),
      ]),
    });
  });
  it('verifies all configured sources in sequence and exposes the routing templates', async () => {
    const response = await post('/v1/connections/verify', { dryRun: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      results: expect.arrayContaining([
        expect.objectContaining({ id: connection, result: expect.objectContaining({ ok: false }) }),
      ]),
    });
    expect(await h.json('/v1/routing-templates')).toMatchObject({
      templates: expect.arrayContaining([
        expect.objectContaining({ id: 'customer-issue' }),
        expect.objectContaining({ id: 'champions-entered' }),
      ]),
    });
  });
});
