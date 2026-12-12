/**
 * `updateConnection`: the merge semantics a caller has to be able
 * to predict, and the two things it refuses.
 *
 * The connector is a stand-in rather than a real one on purpose. The engine
 * takes `connectorFor` injected — it does not know the connector packages exist
 * — and a hand-written schema is what lets this test say "an unknown key is
 * dropped by the schema" and "a secret is refused before the schema sees it"
 * without depending on which fields Slack happens to have this month. The real
 * registry and the real schemas are exercised end to end by the CLI smoke test.
 */

import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bettermodeConnector } from '../../connectors/bettermode/src/index.js';
import { HubSpotPropertyMap } from '../../connectors/catalogue/src/hubspot-properties.js';
import { CircleConfig } from '../../connectors/circle/src/config.js';
import { createCircleConnector } from '../../connectors/circle/src/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  ConnectionNeedsReconnectError,
  ConnectionNotFoundError,
  ConnectionScopeChangeError,
  classifyError,
  createConnection,
  mergeConfig,
  RequestRefusedError,
  SecretInConfigError,
  UnknownConnectorError,
  updateConnection,
} from '../src/index.js';

const Config = z.object({
  org: z.string().min(1),
  history: z.boolean().default(false),
  channels: z.array(z.string()).optional(),
  limits: z.object({ pages: z.number().default(1), perPage: z.number().default(10) }).optional(),
});

const fake = {
  name: 'github',
  source: 'github',
  runKind: 'backfill',
  configSchema: Config,
  setup: {
    inputs: [
      { name: 'org', label: 'Org', kind: 'string', required: true },
      { name: 'token', label: 'Token', kind: 'secret', required: true, env: 'GITHUB_TOKEN' },
    ],
    humanSteps: [],
    verify: { description: 'stand-in' },
  },
} as unknown as Connector;

describe('mergeConfig', () => {
  it.each([
    {},
    { hubspotProperties: { contact: { title: 'custom_job_title' } } },
    { hubspotProperties: { company: { employees: 'custom_employees' } } },
  ])('accepts explicit HubSpot defaults when mapping objects were absent: %j', (base) => {
    const defaults = HubSpotPropertyMap.parse({});
    const effective = { ...defaults, contact: { ...defaults.contact, title: 'custom_job_title' } };
    const merged = mergeConfig(
      { hubspotPortalId: '123', ...base },
      { hubspotProperties: effective },
    );
    expect(HubSpotPropertyMap.parse(merged.hubspotProperties)).toEqual(effective);
    expect(merged.hubspotPortalId).toBe('123');
  });

  it('merges nested objects rather than replacing them', () => {
    expect(
      mergeConfig({ a: 1, limits: { pages: 2, perPage: 10 } }, { limits: { pages: 5 } }),
    ).toEqual({ a: 1, limits: { pages: 5, perPage: 10 } });
  });

  it('replaces an array whole: a list of what to read is not an accumulator', () => {
    expect(mergeConfig({ channels: ['a', 'b'] }, { channels: ['c'] })).toEqual({ channels: ['c'] });
  });

  it('removes a key on null, which is the only way to unset one without --replace', () => {
    expect(mergeConfig({ org: 'acme', history: true }, { history: null })).toEqual({ org: 'acme' });
  });

  it('a nested null unsets a stored key, and is dropped when the object is new', () => {
    const roomUuid = '78491644-48b5-4c66-9248-fb4287e5dcf9';
    const patch = { chatAccessCheck: { spaceId: '11', roomUuid, threadId: null } };
    const base = { communityId: '1', monthlyRequestBudget: 100, headlessMemberId: '2' };
    const cleared = mergeConfig(
      { ...base, chatAccessCheck: { spaceId: '11', roomUuid, threadId: '50' } },
      patch,
    );
    const inserted = mergeConfig(base, patch);
    const expected = { spaceId: '11', roomUuid };
    expect(cleared.chatAccessCheck).toEqual(expected);
    expect(inserted.chatAccessCheck).toEqual(expected);
    // The strict connector schema refuses a null threadId, so this is what lets it save.
    expect(CircleConfig.parse(cleared).chatAccessCheck).toEqual(expected);
    expect(CircleConfig.parse(inserted).chatAccessCheck).toEqual(expected);
  });

  /**
   * A config arrives as parsed JSON, where `__proto__` is an own property; and
   * `out[key] = value` for that key runs a setter rather than storing anything,
   * so a merge that carried one would report a config it had not written — and
   * leave the object it returns with a prototype somebody else chose.
   */
  it('a prototype key in a config is not a key', () => {
    const patch = JSON.parse('{"__proto__":{"polluted":true},"org":"acme"}') as Record<
      string,
      unknown
    >;
    const merged = mergeConfig({ org: 'old' }, patch);
    expect(merged).toEqual({ org: 'acme' });
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe.skipIf(databaseUrl() === null)('updateConnection', () => {
  let t: TestDatabase;
  let ws: string;
  let connectionId: string;

  const connectorFor = () => fake;
  const stored = async () => {
    return await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ config: schema.connections.config })
        .from(schema.connections)
        .where(eq(schema.connections.id, connectionId))
        .limit(1);
      return row?.config as Record<string, unknown>;
    });
  };

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      connectionId = await seedConnection(tx, 'github');
      await tx
        .update(schema.connections)
        .set({ config: { org: 'acme', history: true, channels: ['general'], connector: 'github' } })
        .where(eq(schema.connections.id, connectionId));
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('merges one key in, leaves the rest, and says what changed', async () => {
    const result = await t.db.tenant(ws, (tx) =>
      updateConnection(tx, { connectionId, config: { org: 'acme-io' }, connectorFor }),
    );
    expect(result.config).toMatchObject({
      org: 'acme-io',
      history: true,
      channels: ['general'],
      connector: 'github',
    });
    expect(result.previousConfig).toMatchObject({ org: 'acme' });
    expect(result.changed).toEqual(['org']);
    expect(await stored()).toMatchObject({ org: 'acme-io', channels: ['general'] });
  });

  it('preserves the exact Bettermode network pin through space selection edits', async () => {
    const connector = bettermodeConnector as unknown as Connector;
    const { id } = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'bettermode',
          config: { networkId: 'Community-Ab' },
        },
        connector,
      ),
    );
    const update = (config: Record<string, unknown>) =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: id,
          connectorFor: () => connector,
          config,
        }),
      );
    await expect(update({ networkId: 'community-ab' })).rejects.toBeInstanceOf(
      ConnectionScopeChangeError,
    );
    expect((await update({ spaceIds: ['selected'] })).config).toMatchObject({
      networkId: 'Community-Ab',
      spaceIds: ['selected'],
    });
  });

  it('reports an unchanged config as changing nothing, and still writes the parse', async () => {
    const result = await t.db.tenant(ws, (tx) =>
      updateConnection(tx, { connectionId, config: { org: 'acme-io' }, connectorFor }),
    );
    expect(result.changed).toEqual([]);
  });

  /**
   * Only a reconnect makes a connection that cannot authenticate active.
   * Allowing Pause then Resume on a needs_reauth connection would run
   * connectionActivated and release every held sink write, routing card
   * and inbound receipt against a dead credential.
   */
  it.each(['needs_reauth', 'disconnected'] as const)(
    'refuses to resume or pause a %s connection; only a reconnect activates it',
    async (stopped) => {
      const id = await t.db.tenant(ws, async (tx) => {
        const created = await seedConnection(tx, 'github');
        await tx
          .update(schema.connections)
          .set({ config: { org: 'acme', connector: 'github' }, status: stopped })
          .where(eq(schema.connections.id, created));
        return created;
      });
      for (const [status, action] of [
        ['active', 'resumed'],
        ['paused', 'paused'],
      ] as const) {
        const attempt = t.db.tenant(ws, (tx) =>
          updateConnection(tx, { connectionId: id, config: {}, status, connectorFor }),
        );
        await expect(attempt).rejects.toBeInstanceOf(ConnectionNeedsReconnectError);
        const error = await attempt.catch((e: unknown) => e);
        expect((error as Error).message).toContain(`cannot be ${action}`);
        expect(classifyError(error)).toMatchObject({
          code: 'USAGE',
          hint: expect.stringMatching(/^Reconnect it/),
        });
        expect(classifyError(error).hint).toContain('ocmgr connection setup github');
      }
      const [row] = await t.db.tenant(ws, (tx) =>
        tx
          .select({ status: schema.connections.status })
          .from(schema.connections)
          .where(eq(schema.connections.id, id)),
      );
      expect(row?.status).toBe(stopped);
      // A config edit without a status change is still allowed.
      await t.db.tenant(ws, (tx) =>
        updateConnection(tx, { connectionId: id, config: { org: 'acme-io' }, connectorFor }),
      );
    },
  );

  it('replaces the whole config on --replace, keeping the connector it was created with', async () => {
    const result = await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId,
        config: { org: 'acme-io' },
        replace: true,
        connectorFor,
      }),
    );
    expect(result.config).toEqual({ org: 'acme-io', history: false, connector: 'github' });
    expect(result.changed).toEqual(['channels', 'history']);
  });

  it('refuses a config the connector’s schema rejects, and stores nothing', async () => {
    const before = await stored();
    await expect(
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, { connectionId, config: { org: '' }, connectorFor }),
      ),
    ).rejects.toThrow(z.ZodError);
    expect(await stored()).toEqual(before);
  });

  it('refuses a secret rather than letting the schema drop it in silence', async () => {
    const before = await stored();
    await expect(
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, { connectionId, config: { token: 'ghp_secret' }, connectorFor }),
      ),
    ).rejects.toThrow(SecretInConfigError);
    // The value never reaches the message, and the row never changed.
    await expect(
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, { connectionId, config: { token: 'ghp_secret' }, connectorFor }),
      ),
    ).rejects.toThrow(/GITHUB_TOKEN|token/);
    expect(await stored()).toEqual(before);
  });

  /**
   * A credential nested inside an object the schema does not know is refused by
   * the schema rather than by name — `secretsInConfig` reads the connector's
   * top-level inputs, which is where a credential would ever be *named*. What
   * matters is that it is never stored, so the check is on the row: a caller who
   * hid a token in a sub-object gets a config that does not contain it.
   */
  it('a secret buried in an unknown object is not stored either', async () => {
    const after = await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId,
        config: { auth: { token: 'ghp_nested' }, credentials: { token: 'ghp_nested' } },
        connectorFor,
      }),
    );
    expect(JSON.stringify(after.config)).not.toContain('ghp_nested');
    expect(JSON.stringify(await stored())).not.toContain('ghp_nested');
  });

  it('is a NOT_FOUND for a connection in another workspace, and a CONFIG with no connector', async () => {
    await expect(
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: '00000000-0000-4000-8000-000000000000',
          config: {},
          connectorFor,
        }),
      ),
    ).rejects.toThrow(ConnectionNotFoundError);
    await expect(
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, { connectionId, config: {}, connectorFor: () => undefined }),
      ),
    ).rejects.toThrow(UnknownConnectorError);
  });

  describe('the admin that Circle attendance depends on', () => {
    const circle = createCircleConnector() as unknown as Connector;
    const events = [{ eventId: '30', spaceId: '20' }];
    const base = { communityId: '42', monthlyRequestBudget: 100 };
    const fixture = async (config: Record<string, unknown>, stored?: Record<string, unknown>) => {
      const created = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'circle', config: { ...base, ...config } }, circle),
      );
      // A retained legacy config containing a secret, which no surface accepts.
      if (stored)
        await t.db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({ config: { ...created.config, ...stored } })
            .where(eq(schema.connections.id, created.id)),
        );
      const update = (patch: Record<string, unknown>, replace = false) =>
        t.db.tenant(ws, (tx) =>
          updateConnection(tx, {
            connectionId: created.id,
            config: patch,
            ...(replace ? { replace } : {}),
            connectorFor: () => circle,
          }),
        );
      return update;
    };

    it('refuses an update clearing it while attendance events are selected', async () => {
      const update = await fixture({ headlessMemberId: '2', attendanceEvents: events });
      await expect(update({ headlessMemberId: null })).rejects.toBeInstanceOf(RequestRefusedError);
      await expect(update({ headlessMemberId: null })).rejects.toThrow(/headlessMemberId/);
      await expect(update({ ...base, attendanceEvents: events }, true)).rejects.toThrow(
        /headlessMemberId/,
      );
      await expect(update({ headlessMemberId: '3' })).resolves.toBeDefined();
      await expect(update({ headlessMemberId: null, attendanceEvents: [] })).resolves.toBeDefined();
    });

    it('refuses selecting events with no admin, but not another edit of an older config', async () => {
      const added = await fixture({});
      await expect(added({ attendanceEvents: events })).rejects.toThrow(/headlessMemberId/);
      await expect(
        added({ attendanceEvents: events, headlessMemberId: '2' }),
      ).resolves.toBeDefined();

      const older = await fixture(
        {},
        { attendanceEvents: [...events, { eventId: '31', spaceId: '20' }] },
      );
      await expect(older({ pageSize: 50 })).resolves.toBeDefined();
      await expect(older({ attendanceEvents: events })).resolves.toBeDefined();
    });

    it('refuses creating a connection with events and no admin: its probe could never pass', async () => {
      const ws = await seedWorkspace(t.system);
      const create = (config: Record<string, unknown>) =>
        t.db.tenant(ws, (tx) =>
          createConnection(
            tx,
            { kind: 'circle', name: 'Circle', config: { ...base, ...config } },
            circle,
          ),
        );
      await expect(create({ attendanceEvents: events })).rejects.toBeInstanceOf(
        RequestRefusedError,
      );
      await expect(create({ attendanceEvents: events })).rejects.toThrow(/headlessMemberId/);
      await expect(t.db.tenant(ws, (tx) => tx.select().from(schema.connections))).resolves.toEqual(
        [],
      );
      await expect(create({})).resolves.toMatchObject({ kind: 'circle' });
      await expect(
        create({ attendanceEvents: events, headlessMemberId: '2' }),
      ).resolves.toMatchObject({ config: { attendanceEvents: events, headlessMemberId: '2' } });
    });
  });
});
