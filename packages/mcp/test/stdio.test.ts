/**
 * The MCP smoke test: a real client, over a real stdio pipe, against a real
 * Postgres.
 *
 * It drives `node packages/cli/dist/bin.js mcp` — the exact command a client
 * config runs — with the official SDK client, because the things that break an
 * MCP server break below the level a unit test sees: a stray write to stdout, a
 * schema the SDK cannot convert, an annotation that never reaches the wire, a
 * write that a client is allowed to make when it should not be.
 *
 * What it proves, in order: the tools list with their annotations; that reads
 * return the compact projection and mask what they promise to mask; that a
 * write is refused with a message naming the switch when writes are off; and
 * that with writes on, `resolve_review_item` puts a link, an audit row and a
 * match decision in the database — the same rows the CLI would have written.
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { IdentityFragment, ObservationField } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  ingest,
  matchIdentities,
  rebuildKeys,
  recomputeProfiles,
  recordCrmAssertions,
  redactMember,
  refreshKeyCounts,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  MIGRATOR,
  MIGRATOR_PASSWORD,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { toolList } from '../src/tool-list.js';
import { TOOLS } from '../src/tools.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const BIN = join(ROOT, 'packages', 'cli', 'dist', 'bin.js');
const T0 = '2026-09-01T00:00:00.000Z';

interface ToolResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: { type: string; text?: string }[];
}

function textOf(result: ToolResult): string {
  return (result.content ?? []).map((c) => c.text ?? '').join('\n');
}

async function connect(
  env: Record<string, string>,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, 'mcp'],
    env: {
      PATH: process.env.PATH ?? '',
      ...(process.env.HOME !== undefined ? { HOME: process.env.HOME } : {}),
      ...env,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'ocmgr-smoke', version: '0.0.0' });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  return (await client.callTool({ name, arguments: args })) as unknown as ToolResult;
}

describe.skipIf(databaseUrl() === null)('ocmgr mcp over stdio', () => {
  let t: TestDatabase;
  let ws: string;
  let env: Record<string, string>;
  let memberIds: string[];
  let reviewItemId: string;

  beforeAll(async () => {
    expect(existsSync(BIN)).toBe(true);

    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    const url = new URL(databaseUrl() as string);
    url.pathname = `/${t.name}`;
    url.username = MIGRATOR;
    url.password = MIGRATOR_PASSWORD;
    env = { DATABASE_URL: url.toString(), OCMGR_WORKSPACE: ws };

    await t.db.tenant(ws, async (tx) => {
      const gh = await seedConnection(tx, 'github');
      const sl = await seedConnection(tx, 'slack');
      const ghRun = await seedIngestRun(tx, gh);
      const slRun = await seedIngestRun(tx, sl);
      const frag = (
        source: 'github' | 'slack',
        connectionId: string,
        externalId: string,
        field: ObservationField,
        value: string,
        ingestRunId: string,
        verified = false,
      ): IdentityFragment => ({
        source,
        connectionId,
        externalId,
        field,
        value,
        verified,
        observedAt: T0,
        ingestRunId,
      });
      // The same synthetic pair the review-export suite uses: one person on two
      // sources, agreeing on name and city but with no shared email, which is
      // exactly the shape that lands in the review band rather than auto-linking.
      await ingest(tx, {
        connectionId: gh,
        ingestRunId: ghRun,
        fragments: [
          frag('github', gh, '1003', 'handle', 'caroldanvers', ghRun),
          frag('github', gh, '1003', 'name', 'Carol Danvers', ghRun),
          frag('github', gh, '1003', 'location_city', 'Leeds', ghRun),
          frag('github', gh, '1003', 'commit_email', 'carol.d@corp.example', ghRun),
          frag('github', gh, '1003', 'profile_url', 'https://github.com/caroldanvers', ghRun),
        ],
        activities: [],
      });
      await ingest(tx, {
        connectionId: sl,
        ingestRunId: slRun,
        fragments: [
          frag('slack', sl, 'U3', 'name', 'Carol Danvers', slRun),
          frag('slack', sl, 'U3', 'email', 'carol.danvers@x.io', slRun, true),
          frag('slack', sl, 'U3', 'location_city', 'Leeds', slRun),
          frag('slack', sl, 'U3', 'company', 'Marvel', slRun),
        ],
        activities: [
          {
            source: 'slack',
            connectionId: sl,
            externalId: 'msg:1',
            identityExternalId: 'U3',
            type: 'message',
            occurredAt: T0,
            ref: '#general',
            payload: { text: 'never stored, never returned' },
            ingestRunId: slRun,
          },
        ],
      });
      // A second, unrelated member so search has something to filter.
      await ingest(tx, {
        connectionId: sl,
        ingestRunId: slRun,
        fragments: [
          frag('slack', sl, 'U9', 'name', 'Monica Rambeau', slRun),
          frag('slack', sl, 'U9', 'company', 'Sword', slRun),
        ],
        activities: [],
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      const report = await matchIdentities(tx, 'all');
      expect(report.review.created).toBe(1);
      await recomputeProfiles(tx, 'all');
      const items = await tx.select().from(schema.reviewItems);
      reviewItemId = items[0]?.id as string;
      const ms = await tx.select({ id: schema.members.id }).from(schema.members);
      memberIds = ms.map((m) => m.id);
    });
    expect(reviewItemId).toBeDefined();
    expect(memberIds.length).toBe(3);
  });

  afterAll(async () => {
    await t?.close();
  });
  it('creates native sources for an admin MCP context and preserves the stdio admin boundary', async () => {
    const { client, close } = await connect({ ...env, OCMGR_MCP_WRITE: '1' });
    try {
      const tool = TOOLS.find((t) => t.name === 'create_connection');
      if (!tool) throw new Error('Missing create_connection tool');
      const admin = directContext({
        db: t.db,
        workspaceId: ws,
        writeEnabled: true,
        adminEnabled: true,
      });
      for (const [kind, config] of [
        ['verint', { baseUrl: 'https://community.example', version: '13' }],
        ['bettermode', { networkId: 'network' }],
        ['circle', { communityId: '123', monthlyRequestBudget: 4000 }],
        ['flarum', { baseUrl: 'https://forum.example', version: '1.8', userId: '9' }],
      ] as const) {
        const result = await call(client, 'create_connection', { kind, config });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain('admin scope');
        const created = await tool.handler(admin, tool.input.parse({ kind, config }));
        expect(tool.output.parse(created)).toMatchObject({
          id: expect.any(String),
          kind,
          source: kind,
        });
      }
    } finally {
      await close();
    }
  });

  it('refuses analytics erasure confirmation over stdio with writes but no admin authority', async () => {
    const { client, close } = await connect({ ...env, OCMGR_MCP_WRITE: '1' });
    try {
      const result = await call(client, 'close_sink_erasure', {
        delivery_id: '00000000-0000-4000-8000-000000000001',
        action: 'confirm_vendor_deletion',
        confirm: true,
        reason: 'TICKET-1',
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('admin scope');
    } finally {
      await close();
    }
  });

  it('reports the release the binary was built from', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [BIN, '--version']);
    const { client, close } = await connect(env);
    try {
      expect(stdout).toContain(client.getServerVersion()?.version ?? 'no version');
    } finally {
      await close();
    }
  });

  it('opts into full discovery through the stdio environment', async () => {
    const { client, close } = await connect({ ...env, OCMGR_MCP_TOOLS: 'full' });
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    } finally {
      await close();
    }
  });

  it('lists compact tools with annotations and marks confirmed erasure and provider email clearing destructive', async () => {
    const { client, close } = await connect(env);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((x) => x.name).sort()).toEqual(
        toolList()
          .tools.map((t) => t.name)
          .sort(),
      );
      for (const tool of tools) {
        expect(tool.description ?? '').not.toBe('');
        expect(tool.annotations?.destructiveHint).toBe(
          ['close_sink_erasure', 'redact_member', 'resolve_hubspot_conflict'].includes(tool.name),
        );
        expect(typeof tool.annotations?.readOnlyHint).toBe('boolean');
        expect(tool.inputSchema).toBeDefined();
        expect(tool.outputSchema).toBeUndefined();
      }
      const search = tools.find((x) => x.name === 'search_members');
      expect(search?.annotations?.readOnlyHint).toBe(true);
      const decide = tools.find((x) => x.name === 'resolve_review_item');
      expect(decide?.annotations?.readOnlyHint).toBe(false);
      expect(decide?.annotations?.idempotentHint).toBe(true);
    } finally {
      await close();
    }
  });

  it('renders a tombstone write as CONFLICT with the erasure time over stdio', async () => {
    const tombstoneWorkspace = await seedWorkspace(t.system);
    const member = await t.db.tenant(tombstoneWorkspace, async (tx) =>
      seedIdentity(tx, await seedConnection(tx)),
    );
    const erased = await redactMember(t.db, tombstoneWorkspace, {
      memberId: member.memberId,
      reason: 'stdio tombstone test',
    });
    const { client, close } = await connect({
      ...env,
      OCMGR_WORKSPACE: tombstoneWorkspace,
      OCMGR_MCP_WRITE: '1',
    });
    try {
      const result = await call(client, 'add_identity_fragment', {
        member_id: member.memberId,
        fragment: { source: 'manual', field: 'name', value: 'No return' },
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('CONFLICT');
      expect(textOf(result)).toContain(
        `member ${member.memberId} was erased on ${erased.redactedAt}`,
      );
      const other = await t.db.tenant(tombstoneWorkspace, async (tx) =>
        seedIdentity(tx, await seedConnection(tx)),
      );
      for (const [name, args] of [
        [
          'merge_members',
          { member_id: member.memberId, other_member_id: other.memberId, reason: 'secret-reason' },
        ],
        ['tag_member', { member_id: member.memberId, tag: 'secret-tag' }],
        [
          'add_note',
          {
            targetType: 'member',
            targetId: member.memberId,
            body: 'secret-note',
            requestId: 'secret-request',
          },
        ],
        [
          'set_custom_field',
          { member_id: member.memberId, field: 'secret-field', value: 'secret-value' },
        ],
      ] as const) {
        const refused = await call(client, name, args);
        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toContain('CONFLICT');
      }
      const rows = await t.db.tenant(tombstoneWorkspace, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'member.write_refused')),
      );
      expect(rows).toHaveLength(5);
      for (const path of [
        'add_identity_fragment',
        'merge_members',
        'tag_member',
        'add_note',
        'set_custom_field',
      ]) {
        expect(rows.filter((r) => (r.subjects as { path: string }).path === path)).toEqual([
          expect.objectContaining({
            actorType: 'api',
            actorId: 'mcp',
            before: null,
            after: null,
            subjects: {
              memberId: member.memberId,
              erased_at: erased.redactedAt,
              surface: 'mcp',
              path,
            },
          }),
        ]);
      }
      expect(JSON.stringify(rows)).not.toMatch(/secret-|No return/);
      const audit = await call(client, 'list_audit', {
        action: 'member.write_refused',
        actor_type: 'api',
        since: erased.redactedAt,
      });
      expect(audit.isError).not.toBe(true);
      expect(JSON.parse(textOf(audit))).toMatchObject({ total: 5 });
    } finally {
      await close();
    }
  });

  it('serves the docs resources and the setup prompt', async () => {
    const { client, close } = await connect(env);
    try {
      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri).sort()).toEqual([
        'ocmgr://docs/api',
        'ocmgr://docs/connectors',
        'ocmgr://docs/setup',
        'ui://datum/chart.html',
      ]);
      const doc = await client.readResource({ uri: 'ocmgr://docs/setup' });
      const text = String((doc.contents[0] as { text?: string } | undefined)?.text ?? '');
      expect(text).toContain('ocmgr migrate');

      const { prompts } = await client.listPrompts();
      expect(prompts.map((p) => p.name)).toEqual([
        'setup_ocmgr',
        'workflow_chart',
        'workflow_welcome_members',
        'workflow_quiet_members',
        'workflow_tagged_activity',
        'workflow_organisation_threshold',
        'workflow_segment_review',
      ]);
      const prompt = await client.getPrompt({
        name: 'setup_ocmgr',
        arguments: { community: 'Test community' },
      });
      const body = prompt.messages
        .map((m) => String((m.content as { text?: string }).text ?? ''))
        .join('\n');
      expect(body).toContain('Test community');
      expect(body).toContain('ocmgr://docs/setup');
    } finally {
      await close();
    }
  });

  it('searches members and reveals addresses only when requested with write access', async () => {
    const { client, close } = await connect({ ...env, OCMGR_MCP_WRITE: '1' });
    try {
      const found = await call(client, 'search_members', { query: 'carol' });
      expect(found.isError).toBeFalsy();
      const members = found.structuredContent?.members as {
        memberId: string;
        name?: string;
        sources: string[];
      }[];
      // Two accounts, not yet merged: the queue below is where that is decided.
      expect(members).toHaveLength(2);
      // Both were seen at the same instant, so the tie breaks on member id:
      // the order between them is stable but arbitrary.
      expect(members.map((m) => m.sources.join()).sort()).toEqual(['github', 'slack']);
      expect(textOf(found)).not.toContain('carol.danvers@x.io');
      expect(textOf(found)).not.toContain('carol.d@corp.example');

      const filtered = await call(client, 'search_members', {
        filters: { source: 'github' },
      });
      const onGithub = filtered.structuredContent?.members as unknown[];
      expect(onGithub).toHaveLength(1);

      const slackSide = members.find((m) => m.sources.includes('slack'));
      const id = slackSide?.memberId as string;
      const compact = await call(client, 'get_member', { id });
      expect(compact.structuredContent?.emails).toBeUndefined();
      expect(textOf(compact)).not.toContain('carol.danvers@x.io');

      const reader = await connect(env);
      try {
        const masked = await call(reader.client, 'get_member', {
          id,
          fields: ['masked_emails', 'profile', 'provenance'],
        });
        expect(masked.structuredContent?.emails).toContain('c***@x.io');
        expect(textOf(masked)).not.toContain('carol.danvers@x.io');
        const refused = await call(reader.client, 'get_member', { id, fields: ['emails'] });
        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toContain('write scope');
      } finally {
        await reader.close();
      }
      const withEmails = await call(client, 'get_member', { id, fields: ['emails'] });
      expect(withEmails.structuredContent?.emails).toContain('carol.danvers@x.io');
      const explored = await call(client, 'explore', {
        code: `return await Promise.all([ocmgr.call('get_member', {id:${JSON.stringify(id)}}), ocmgr.call('get_member', {id:${JSON.stringify(id)},fields:['emails']})])`,
      });
      expect(explored.isError).toBeFalsy();
      expect(explored.structuredContent?.value).toEqual([
        compact.structuredContent,
        withEmails.structuredContent,
      ]);
    } finally {
      await close();
    }
  });

  it('lists activity without any payload text', async () => {
    const { client, close } = await connect(env);
    try {
      const result = await call(client, 'list_activity', {});
      const events = result.structuredContent?.events as { type: string; ref?: string }[];
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe('message');
      expect(events[0]?.ref).toBe('#general');
      expect(textOf(result)).not.toContain('never stored');
    } finally {
      await close();
    }
  });

  it('masks CRM facts over stdio and supports explicit authorized reveal over MCP and CLI', async () => {
    const workspaceId = await seedWorkspace(t.system);
    await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:hubspot' } })
        .where(eq(schema.connections.id, connectionId));
      await recordCrmAssertions(tx, connectionId, [
        {
          source: 'hubspot',
          objectType: 'company',
          externalId: '42',
          fetchedAt: T0,
          sourceUpdatedAt: null,
          archived: false,
          properties: { email: 'grace@例子.公司' },
          propertySources: {},
          companyIds: [],
          missingProperties: [],
        },
      ]);
    });
    const crmEnv = { ...env, OCMGR_WORKSPACE: workspaceId };
    const reader = await connect(crmEnv);
    const writer = await connect({ ...crmEnv, OCMGR_MCP_WRITE: '1' });
    try {
      const masked = await call(reader.client, 'list_crm_assertions', { includeData: true });
      expect(textOf(masked)).toContain('g***@例子.公司');
      expect(textOf(masked)).not.toContain('grace@例子.公司');
      const refused = await call(reader.client, 'list_crm_assertions', {
        includeData: true,
        unmask: 'emails',
      });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain('write scope');
      const revealed = await call(writer.client, 'list_crm_assertions', {
        includeData: true,
        unmask: 'emails',
      });
      expect(revealed.isError).toBeFalsy();
      expect(textOf(revealed)).toContain('grace@例子.公司');
      for (const unmask of [false, true]) {
        const { stdout } = await promisify(execFile)(
          process.execPath,
          [
            BIN,
            'crm',
            'list',
            '--include-data',
            '--json',
            ...(unmask ? ['--unmask', 'emails'] : []),
          ],
          { env: { ...process.env, ...crmEnv }, timeout: 30_000 },
        );
        const result = JSON.stringify(JSON.parse(stdout));
        expect(result).toContain(unmask ? 'grace@例子.公司' : 'g***@例子.公司');
        if (!unmask) expect(result).not.toContain('grace@例子.公司');
      }
    } finally {
      await reader.close();
      await writer.close();
    }
  });

  it('returns the review queue with masked emails and what each decision would do', async () => {
    const { client, close } = await connect(env);
    try {
      const queue = await call(client, 'get_review_queue', { min_score: 0.5 });
      const items = queue.structuredContent?.items as {
        id: string;
        score: number;
        gate: string[];
        a: { emails: string[] };
        actions: { merge: string; notSame: string; skip: string };
      }[];
      expect(items).toHaveLength(1);
      expect(items[0]?.id).toBe(reviewItemId);
      expect(items[0]?.score).toBeGreaterThan(0.5);
      expect(Array.isArray(items[0]?.gate)).toBe(true);
      expect(items[0]?.actions.merge).toContain('link');
      const serialised = textOf(queue);
      expect(serialised).toContain('***@');
      expect(serialised).not.toContain('carol.danvers@x.io');
      expect(serialised).not.toContain('carol.d@corp.example');
    } finally {
      await close();
    }
  });

  it('refuses a write when the server is read-only, and says how to enable it', async () => {
    const { client, close } = await connect(env);
    try {
      const result = await call(client, 'resolve_review_item', {
        id: reviewItemId,
        decision: 'merge',
        reason: 'smoke test: should not be applied',
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('OCMGR_MCP_WRITE=1');
      expect(textOf(result)).toContain('Nothing was written');
    } finally {
      await close();
    }
    const links = await t.db.tenant(ws, (tx) => tx.select().from(schema.links));
    expect(links).toHaveLength(0);
  });

  it('starts every tool error with the code the CLI and REST give it', async () => {
    const { client, close } = await connect({ ...env, OCMGR_MCP_WRITE: '1' });
    try {
      // A taken name must carry the same error code over the wire as other conflicts.
      for (const name of ['Stdio alpha', 'Stdio beta']) {
        expect((await call(client, 'create_tag', { name })).isError).toBeFalsy();
      }
      const taken = await call(client, 'update_tag', { tag: 'Stdio beta', name: 'Stdio alpha' });
      expect(taken.isError).toBe(true);
      expect(textOf(taken)).toMatch(/^CONFLICT: /);
      const missing = await call(client, 'get_member', {
        id: '00000000-0000-4000-8000-000000000000',
      });
      expect(missing.isError).toBe(true);
      expect(textOf(missing)).toMatch(/^NOT_FOUND: /);
    } finally {
      await close();
    }
    const readOnly = await connect(env);
    try {
      const refused = await call(readOnly.client, 'create_tag', { name: 'never' });
      expect(textOf(refused)).toMatch(/^FORBIDDEN: create_tag is a write tool/);
    } finally {
      await readOnly.close();
    }
  });

  it('local key issuance needs the write switch and never repeats the token', async () => {
    const readOnly = await connect(env);
    try {
      const refused = await call(readOnly.client, 'create_api_key', {
        name: 'local bootstrap',
        scopes: ['read'],
      });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain('OCMGR_MCP_WRITE=1');
    } finally {
      await readOnly.close();
    }
    const enabled = await connect({ ...env, OCMGR_MCP_WRITE: '1' });
    try {
      const created = await call(enabled.client, 'create_api_key', {
        name: 'local bootstrap',
        scopes: ['read'],
      });
      expect(created.isError, textOf(created)).not.toBe(true);
      const key = created.structuredContent as { id: string; token: string };
      expect(key.token).toMatch(/^ocmgr_live_/);
      const listed = await call(enabled.client, 'list_api_keys', {});
      expect(textOf(listed)).not.toContain(key.token);
      const revoked = await call(enabled.client, 'revoke_api_key', { id: key.id });
      expect(revoked.structuredContent).toMatchObject({ id: key.id, revoked: true });
    } finally {
      await enabled.close();
    }
  });

  it('with writes enabled, merges the pair and leaves the audit trail behind', async () => {
    const { client, close } = await connect({ ...env, OCMGR_MCP_WRITE: '1' });
    try {
      const decided = await call(client, 'resolve_review_item', {
        id: reviewItemId,
        decision: 'merge',
        reason: 'smoke test: same person on two sources',
      });
      expect(decided.isError).toBeFalsy();
      const body = decided.structuredContent as {
        status: string;
        linkId?: string;
        memberId?: string;
        alreadyDecided: boolean;
        auditIds: string[];
      };
      expect(body.status).toBe('accepted');
      expect(body.alreadyDecided).toBe(false);
      expect(body.linkId).toBeDefined();
      expect(body.auditIds.length).toBeGreaterThan(0);

      // Deciding it again is a no-op, not a second link.
      const again = await call(client, 'resolve_review_item', {
        id: reviewItemId,
        decision: 'merge',
        reason: 'smoke test: retry',
      });
      expect((again.structuredContent as { alreadyDecided: boolean }).alreadyDecided).toBe(true);

      const explained = await call(client, 'explain_link', { member_id: body.memberId as string });
      const links = explained.structuredContent?.links as {
        method: string;
        createdBy: { type: string; id?: string };
        evidence: string[];
      }[];
      expect(links).toHaveLength(1);
      expect(links[0]?.method).toBe('review');
      expect(links[0]?.createdBy.type).toBe('api');
      expect(links[0]?.createdBy.id).toBe('mcp');
      expect(JSON.stringify(links)).not.toContain('carol.danvers@x.io');
    } finally {
      await close();
    }

    await t.db.tenant(ws, async (tx) => {
      const links = await tx.select().from(schema.links);
      expect(links).toHaveLength(1);
      expect(links[0]?.method).toBe('review');
      expect(links[0]?.createdByType).toBe('api');
      const identities = await tx.select().from(schema.identities);
      const members = new Set(identities.map((i) => i.memberId));
      // Three identities, two of them now one person.
      expect(identities).toHaveLength(3);
      expect(members.size).toBe(2);
      const decisions = await tx.select().from(schema.matchDecisions);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]?.decision).toBe('accept');
      expect(decisions[0]?.actorType).toBe('api');
      const audit = await tx.select().from(schema.auditEvents);
      const actions = audit.map((a) => a.action);
      expect(actions).toContain('review.decided');
      expect(actions).toContain('member.merged');
      const item = await tx
        .select()
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.id, reviewItemId));
      expect(item[0]?.status).toBe('accepted');
    });
  });

  /**
   * The filter language over the wire (ADR 0025).
   *
   * The four read tools are the sequence an agent is told to follow — the
   * vocabulary, a preview, the segment, its history — and the point of driving
   * them through a real stdio pipe is that each hands the next one something:
   * a field id from `list_segment_fields` goes into a filter, that filter's
   * count has to be the count the saved segment reports, and the segment id has
   * to be one `segment_history` accepts.
   */
  it('offers the vocabulary, previews a filter, and agrees with the segment it saves', async () => {
    const { client, close } = await connect({ ...env, OCMGR_MCP_WRITE: '1' });
    try {
      const fields = await call(client, 'list_segment_fields', {});
      const list = fields.structuredContent?.fields as {
        id: string;
        group: string;
        type: string;
        operators: string[];
        example: Record<string, unknown>;
      }[];
      expect(list.length).toBeGreaterThan(20);
      const team = list.find((f) => f.id === 'contact.is_team');
      expect(team?.type).toBe('boolean');
      expect(team?.operators).toEqual(['is']);
      // The example is a condition, which is the point of shipping one.
      expect(team?.example).toMatchObject({ field: 'contact.is_team', op: 'is' });
      const grouped = await call(client, 'list_segment_fields', { group: 'organisation' });
      const only = grouped.structuredContent?.fields as { group: string }[];
      expect(new Set(only.map((f) => f.group))).toEqual(new Set(['organisation']));

      const filter = { field: team?.id as string, op: 'is', value: false };
      const preview = await call(client, 'preview_segment', { filter });
      const previewed = preview.structuredContent as {
        count: number;
        sample: { memberId: string; name?: string }[];
      };
      expect(previewed.count).toBeGreaterThan(0);
      expect(previewed.sample.length).toBe(Math.min(previewed.count, 10));
      // A preview is a read: no addresses, whatever the community holds.
      expect(textOf(preview)).not.toContain('@');

      const created = await call(client, 'create_segment', {
        name: 'Stdio community',
        definition: { filter },
      });
      expect(created.isError).toBeFalsy();
      const segmentId = (created.structuredContent as { id: string }).id;

      const status = await call(client, 'segment_status', { segment: 'Stdio community' });
      const body = status.structuredContent as {
        memberCount: number;
        evaluatedAt?: string;
        enteredLast7d: number;
        leftLast7d: number;
      };
      // One compiler, two callers: what the preview said and what the segment
      // reports are the same number.
      expect(body.memberCount).toBe(previewed.count);
      expect(body.evaluatedAt).toBeDefined();
      expect(body.enteredLast7d).toBe(previewed.count);
      expect(body.leftLast7d).toBe(0);

      const history = await call(client, 'segment_history', { segment: segmentId, limit: 5 });
      const transitions = (
        history.structuredContent as { transitions: { direction: string; at: string }[] }
      ).transitions;
      expect(transitions.length).toBeGreaterThan(0);
      expect(new Set(transitions.map((tr) => tr.direction))).toEqual(new Set(['entered']));
      const leftHistory = await call(client, 'segment_history', {
        segment: segmentId,
        direction: 'left',
        include: ['title', 'organisation'],
        limit: 1,
      });
      expect(leftHistory.structuredContent).toMatchObject({
        transitions: [],
        totals: { entered: previewed.count, left: 0 },
      });

      const refreshed = await call(client, 'refresh_segment', { segment: segmentId });
      const walked = refreshed.structuredContent as {
        status: string;
        memberCount: number;
        entered: number;
        left: number;
      };
      expect(walked.status).toBe('walked');
      expect(walked.memberCount).toBe(previewed.count);
      expect([walked.entered, walked.left]).toEqual([0, 0]);

      // And the language refuses what it cannot compile, with the path.
      const bad = await call(client, 'preview_segment', {
        filter: { all: [filter, { field: 'contact.compnay', op: 'contians' }] },
      });
      expect(bad.isError).toBe(true);
      expect(textOf(bad)).toContain('all[1]');
    } finally {
      await close();
    }
  });

  it('lists the segment writes on a read-only server and refuses them by name', async () => {
    const { client, close } = await connect(env);
    try {
      const { tools } = await client.listTools();
      // Listed, so an agent can tell "not permitted here" from "does not exist".
      expect(tools.map((x) => x.name)).toContain('update_segment');
      const refused = await call(client, 'update_segment', {
        segment: 'Stdio community',
        description: 'should not be applied',
      });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain('OCMGR_MCP_WRITE=1');
      // …and the reads beside them still answer on the same server.
      const fields = await call(client, 'list_segment_fields', {});
      expect(fields.isError).toBeFalsy();
    } finally {
      await close();
    }
  });

  it('records a manual fragment with its provenance, and repeats safely', async () => {
    const { client, close } = await connect({ ...env, OCMGR_MCP_WRITE: '1' });
    try {
      const found = await call(client, 'search_members', { query: 'Monica' });
      const monica = found.structuredContent?.members as { memberId: string }[];
      const memberId = monica[0]?.memberId as string;

      const added = await call(client, 'add_identity_fragment', {
        member_id: memberId,
        fragment: { source: 'manual', field: 'title', value: 'Community lead' },
      });
      expect(added.isError).toBeFalsy();
      const first = added.structuredContent as {
        observationsWritten: number;
        linked: boolean;
        identityId: string;
      };
      expect(first.observationsWritten).toBe(1);
      expect(first.linked).toBe(true);

      const repeat = await call(client, 'add_identity_fragment', {
        member_id: memberId,
        fragment: { source: 'manual', field: 'title', value: 'Community lead' },
      });
      const second = repeat.structuredContent as {
        observationsWritten: number;
        linked: boolean;
        identityId: string;
      };
      expect(second.observationsWritten).toBe(0);
      expect(second.linked).toBe(false);
      expect(second.identityId).toBe(first.identityId);

      // A fragment may not claim to come from a connector.
      const refused = await call(client, 'add_identity_fragment', {
        member_id: memberId,
        fragment: { source: 'slack', field: 'title', value: 'Impostor' },
      });
      expect(refused.isError).toBe(true);
    } finally {
      await close();
    }

    await t.db.tenant(ws, async (tx) => {
      const manual = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.name, 'manual'));
      expect(manual).toHaveLength(1);
      expect(manual[0]?.kind).toBe('self');
    });
  });

  it('exits cleanly when the client closes the pipe', async () => {
    // `StdioServerTransport` listens for `data` and `error` on stdin and
    // nothing else, so a client that stops by closing the pipe — the inspector
    // does — would otherwise leave the process holding an open pool until Node
    // gave up with exit 13.
    const child = spawn(process.execPath, [BIN, 'mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', ...env },
    });
    const exited = new Promise<number | null>((resolve) => {
      child.on('exit', (code) => resolve(code));
    });
    let stdout = '';
    child.stdout.on('data', (c) => {
      stdout += String(c);
    });
    await new Promise((r) => setTimeout(r, 300));
    child.stdin.end();
    // Allow for a cold CLI start and pool shutdown on a slow runner: the
    // assertion is that it exits with 0, not how fast.
    const timeout = new Promise<'timed out'>((r) => setTimeout(() => r('timed out'), 30_000));
    expect(await Promise.race([exited, timeout])).toBe(0);
    // Nothing but JSON-RPC may reach stdout, and there was no request to answer.
    expect(stdout).toBe('');
  });

  it('requires write access for member exports', async () => {
    const { client, close } = await connect(env);
    try {
      const result = await call(client, 'export_members', { format: 'csv' });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('OCMGR_MCP_WRITE=1');
    } finally {
      await close();
    }
  });

  it('exports members inline as CSV with write access', async () => {
    const { client, close } = await connect({ ...env, OCMGR_MCP_WRITE: '1' });
    try {
      const result = await call(client, 'export_members', { format: 'csv' });
      const body = result.structuredContent as {
        format: string;
        members: number;
        content?: string;
        truncated: boolean;
      };
      expect(body.format).toBe('csv');
      expect(body.truncated).toBe(false);
      expect(body.content?.split('\n')[0]).toContain('member_id,name,handle,email');
      expect(body.members).toBeGreaterThan(0);

      const filtered = await call(client, 'export_members', {
        format: 'json',
        filter: { company: 'Sword' },
      });
      expect((filtered.structuredContent as { members: number }).members).toBe(1);

      /*
       * The free-text search lives inside `filter` here and beside it on
       * `search_members`. Both spellings must narrow the export; ignoring the
       * nested `query` would silently export the whole workspace.
       */
      const searched = await call(client, 'export_members', {
        format: 'json',
        filter: { query: 'Sword' },
      });
      const searchedCount = (searched.structuredContent as { members: number }).members;
      expect(searchedCount).toBeGreaterThan(0);
      expect(searchedCount).toBeLessThan(body.members);
    } finally {
      await close();
    }
  });
});

/**
 * The smoke checklist is a document a person follows by hand, so it must stay
 * in step with the tool list. Each tool needs an inspector line.
 *
 * It needs no database and no server: it reads the tool list and the markdown.
 */
describe('docs/mcp-smoke.md', () => {
  const doc = readFileSync(join(ROOT, 'docs', 'mcp-smoke.md'), 'utf8');

  it('has an inspector line for every tool', () => {
    const missing = TOOLS.map((t) => t.name).filter((name) => !doc.includes(`--tool-name ${name}`));
    expect(missing, `add these to the inspector section: ${missing.join(', ')}`).toEqual([]);
  });

  it('names no tool that does not exist', () => {
    const known = new Set(TOOLS.map((t) => t.name));
    const named = [...doc.matchAll(/--tool-name ([a-z_]+)/g)].map((m) => m[1] as string);
    expect([...new Set(named)].filter((n) => !known.has(n))).toEqual([]);
  });

  it('states the tool count the server actually serves', () => {
    // The documented count must match the registry so readers can verify the list.
    expect(doc).toContain(`full catalogue contains **${TOOLS.length}** tools`);
    expect(doc).toContain(`full mode lists ${TOOLS.length} tools`);
  });
});
