/**
 * ADR 0047's canary sweep: one community member carries unique values in every
 * identity field (name, a second display name, handle, address, external id,
 * profile URL, a private custom value, a one-person organisation), and every
 * tool in the catalogue is called on an agent channel. In pseudonymous mode no
 * canary may appear in any result or error; in masked mode the address may
 * not. Nothing may be written to the export directory.
 *
 * Every tool needs an entry in SWEEP, either an input or a reason it cannot be
 * called generically; a tool added without one fails this file. Inputs are
 * parsed with the tool's own schema, and a parse failure fails the sweep, so
 * an entry cannot silently stop exercising its tool.
 */
import { appendFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DestinationView, EventsClient } from '@ocmgr/events';
import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { invokeTool } from '../src/agent-privacy.js';
import { toolList } from '../src/tool-list.js';
import { TOOLS, TOOLS_BY_NAME } from '../src/tools/index.js';

import {
  CUSTOM,
  EMAIL,
  type Ids,
  MASKED_CANARIES,
  NAME,
  PSEUDONYMOUS_CANARIES,
  sweep,
  sweepTools,
  Z,
} from './tool-sweep-fixture.js';

describe.skipIf(databaseUrl() === null)('agent privacy canary sweep', { timeout: 300_000 }, () => {
  let t: TestDatabase;
  let exportDir: string;
  let context: ReturnType<typeof sweepTools>['context'];
  let call: ReturnType<typeof sweepTools>['call'];
  let fixture: ReturnType<typeof sweepTools>['fixture'];
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
    exportDir = await mkdtemp(join(tmpdir(), 'ocmgr-sweep-export-'));
    ({ context, call, fixture } = sweepTools(t, exportDir));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
    await rm(exportDir, { recursive: true, force: true });
  });

  it.each(['standard', 'masked', 'pseudonymous'] as const)(
    '%s keeps outreach visible without identifying the reporter',
    async (mode) => {
      const { ws, ids } = await fixture(mode);
      for (const [name, args, key] of [
        ['list_member_timeline', { id: ids.member }, 'items'],
        ['list_community_actions', { member_id: ids.member }, 'actions'],
      ] as const) {
        const result = await call(ws, name, args);
        expect(result).toMatchObject({
          [key]: expect.arrayContaining([
            expect.objectContaining({
              kind: 'contact',
              limited: true,
              // Pseudonymous mode withholds every actor on a row about a member.
              ...(mode === 'pseudonymous' && key === 'actions'
                ? {}
                : { actor: 'another_reporter' }),
              parent_id: null,
              run_id: null,
            }),
          ]),
        });
        expect(JSON.stringify(result)).not.toMatch(/private-reporter|private-client/);
        const explored = await call(ws, 'explore', {
          code: `return await ocmgr.call('${name}', ${JSON.stringify(args)})`,
        });
        expect(explored).toMatchObject({ value: result });
      }
    },
  );

  it('returns source names with the pick example advertised by Explore', async () => {
    const { ws } = await fixture('standard');
    const example = TOOLS_BY_NAME.get('explore')?.description.match(
      /await ocmgr\.call\("search_members".*?\)/,
    )?.[0];
    expect(example).toBeTruthy();
    const result = (await call(ws, 'explore', {
      code: `return ${example}`,
    })) as { value: { members: { sources: string[] }[] } };
    expect(result.value.members.flatMap((m) => m.sources)).toContain('github');
  });

  it.each(['workspace_stats', 'list_activity'] as const)(
    '%s scrubs personal source event IDs in pseudonymous mode',
    async (name) => {
      const { ws } = await fixture('pseudonymous');
      const args = name === 'workspace_stats' ? { pulse: true } : {};
      const plain = JSON.stringify(await call(ws, name, args, false));
      expect(plain).toContain(`signup:${NAME}:123`);
      const scrubbed = JSON.stringify(await call(ws, name, args, true));
      expect(scrubbed).not.toContain(NAME);
      expect(scrubbed).not.toContain(`signup:${NAME}:123`);
    },
  );

  it.each(['masked', 'pseudonymous'] as const)(
    'keeps preview bounds usable in %s mode',
    async (mode) => {
      const { ws, ids } = await fixture(mode);
      const { throughPosition } = (await call(ws, 'publish_events', { dry_run: true })) as {
        throughPosition: string;
      };
      expect(throughPosition).toEqual(expect.any(String));
      expect(
        await call(ws, 'publish_events', { dry_run: true, through_position: throughPosition }),
      ).toMatchObject({ throughPosition });
      const filter = { connection_id: ids.connection };
      const { until, scopeVersion } = (await call(ws, 'bulk_unmerge', {
        filter,
        reason: 'test',
        dry_run: true,
      })) as { until: string; scopeVersion: string };
      expect(scopeVersion).toMatch(/^[a-f0-9]{64}$/);
      expect(until).toMatch(/Z$/);
      expect(
        await call(ws, 'bulk_unmerge', {
          filter: { ...filter, until },
          reason: 'test',
          scope_version: scopeVersion,
        }),
      ).toMatchObject({ removed: 0 });
      const backfill = (await call(ws, 'backfill_sink', { sink: ids.sink, preview: true })) as {
        scopeVersion: string;
      };
      expect(backfill.scopeVersion).toMatch(/^[a-f0-9]{64}$/);
      await expect(
        call(ws, 'backfill_sink', { sink: ids.sink, scope_version: 'a'.repeat(64) }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    },
  );

  it('has exactly one entry per tool', () => {
    const entries = sweep({} as Ids);
    expect(Object.keys(entries).sort()).toEqual(TOOLS.map((tool) => tool.name).sort());
  });
  it('has an input every tool schema accepts', () => {
    const ids = Object.fromEntries(
      [
        'member',
        'other',
        'identity',
        'connection',
        'organisation',
        'segment',
        'review',
        'report',
        'activity',
        'event',
        'sink',
        'gateway',
      ].map((k) => [k, Z]),
    ) as unknown as Ids;
    const invalid = Object.entries(sweep(ids)).flatMap(([name, entry]) => {
      if ('skip' in entry) return [];
      try {
        TOOLS_BY_NAME.get(name)?.input.parse(entry);
        return [];
      } catch (error) {
        return [
          `${name}: ${String((error as Error).message)
            .replace(/\s+/g, ' ')
            .slice(0, 300)}`,
        ];
      }
    });
    expect(invalid).toEqual([]);
  });

  it.each([
    ['pseudonymous', PSEUDONYMOUS_CANARIES],
    ['masked', MASKED_CANARIES],
  ] as const)('%s: no canary reaches an agent from any tool', async (mode, canaries) => {
    const { ws, ids } = await fixture(mode);
    // Operational degradation survives projection without adding personal values.
    const degraded: DestinationView = {
      id: 'degraded',
      type: 'webhook',
      topics: ['member.created'],
      config: {},
      target: null,
      createdAt: null,
      disabledAt: null,
      recentFailures: null,
      lastAttemptStatus: null,
      deliveryDegraded: true,
    };
    const eventsClient = () =>
      ({
        destination: async () => degraded,
        destinations: async () => [degraded],
        attemptMetrics: async () => {
          throw new Error('unavailable');
        },
        lastDeliveredAt: async () => {
          throw new Error('unavailable');
        },
      }) as unknown as EventsClient;
    for (const name of ['get_destination', 'list_destinations'] as const) {
      const tool = TOOLS_BY_NAME.get(name);
      if (!tool) throw new Error(name);
      const result = await invokeTool(
        tool,
        { ...context(ws, true), eventsClient },
        tool.input.parse(name === 'get_destination' ? { id: degraded.id } : {}),
      );
      expect(JSON.stringify(result)).toContain('"deliveryDegraded":true');
      for (const canary of canaries) expect(JSON.stringify(result)).not.toContain(canary);
    }
    expect(JSON.stringify(await call(ws, 'list_routing_deliveries', {}, false))).toContain(NAME);
    // The fixture really holds the canaries for a non-agent caller.
    const plain = JSON.stringify(
      await call(ws, 'get_member', { id: ids.member, fields: ['emails', 'custom'] }, false),
    );
    expect(plain).toContain(NAME);
    expect(plain).toContain(EMAIL);
    const sinkPage = await call(ws, 'list_sink_deliveries', { member_id: ids.member }, false);
    expect(sinkPage).toMatchObject({
      deliveries: [{ farId: EMAIL, deletion: { userIds: [EMAIL, CUSTOM] } }],
      records: [{ farId: EMAIL }],
    });
    // Both direct tools and the explore allowlist must exercise populated titles.
    for (const [name, args] of [
      ['list_busy_threads', {}],
      ['get_tone_summary', { organisation: ids.organisation }],
    ] as const) {
      expect(JSON.stringify(await call(ws, name, args, false))).toContain(NAME);
      const projected = JSON.stringify(await call(ws, name, args));
      if (mode === 'pseudonymous') expect(projected).not.toContain(NAME);
      else expect(projected).toContain(NAME);
    }
    const explored = JSON.stringify(
      await call(ws, 'explore', {
        code: `return [await ocmgr.call('list_busy_threads', {}), await ocmgr.call('get_tone_summary', {organisation: '${ids.organisation}'})];`,
      }),
    );
    if (mode === 'pseudonymous') expect(explored).not.toContain(NAME);
    else expect(explored).toContain(NAME);
    expect(await call(ws, 'list_workspace_users', {})).toMatchObject({
      users: [{ twoFactorEnabled: true, passkeys: 2, lastSignInMethod: 'passkey' }],
    });
    await expect(call(ws, 'get_db_statements', {}, false)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(call(ws, 'get_db_statements', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await call(ws, 'get_usage', {})).toMatchObject({
      family: {
        eventsIn: 17,
        workspaces: expect.arrayContaining([
          expect.objectContaining({ name: 'Sweep sibling', eventsIn: 17 }),
        ]),
      },
    });
    const entries = sweep(ids);
    expect(await call(ws, 'preview_segment', entries.preview_segment)).toMatchObject({
      count: 1,
      sample: [{ memberId: ids.member }],
    });
    const leaks: string[] = [];
    const mismatches: string[] = [];
    const ajv = new Ajv({ strict: false });
    addFormats.default(ajv);
    const published = new Map(
      toolList(undefined, 'full').tools.flatMap(({ name, outputSchema }) =>
        outputSchema ? [[name, ajv.compile(outputSchema)] as const] : [],
      ),
    );
    const answered = new Set<string>();
    // Reads first, so no write changes what they see.
    for (const tool of [...TOOLS.filter((t) => !t.write), ...TOOLS.filter((t) => t.write)]) {
      const entry = entries[tool.name];
      if (!entry || 'skip' in entry) continue;
      // Parsed outside the catch: an entry that stops matching its schema fails loudly.
      const args = tool.input.parse(entry);
      let text: string;
      try {
        const result = await invokeTool(
          tool,
          {
            ...context(ws, true),
            ...(tool.name === 'get_usage' ? { managed: true } : {}),
          },
          args,
        );
        text = JSON.stringify(result);
        answered.add(tool.name);
        // An MCP client checks the answer against the listed schema and throws
        // away one with a key the schema does not name.
        const matches = published.get(tool.name);
        if (matches && !matches(JSON.parse(text)))
          mismatches.push(`${tool.name}: ${JSON.stringify(matches.errors?.slice(0, 3))}`);
      } catch (error) {
        const e = error as { message?: unknown; hint?: unknown; code?: unknown };
        text = JSON.stringify([e.code, e.message, e.hint]);
      }
      if (process.env.SWEEP_DEBUG)
        appendFileSync(process.env.SWEEP_DEBUG, `${mode} ${tool.name} ${text.slice(0, 200)}\n`);
      const lower = text.toLowerCase();
      for (const canary of canaries)
        if (lower.includes(canary.toLowerCase())) leaks.push(`${tool.name}: ${canary}`);
    }
    expect(leaks).toEqual([]);
    expect(mismatches).toEqual([]);
    // Most of the catalogue answers rather than refusing, or the sweep proves little.
    expect(answered.size).toBeGreaterThan(90);
    for (const name of [
      'resolve_review_item',
      'resolve_review_items',
      'add_identity_fragment',
      'list_event_subscriptions',
    ])
      expect(answered.has(name), name).toBe(true);
    expect(await readdir(exportDir)).toEqual([]);
  });
});
