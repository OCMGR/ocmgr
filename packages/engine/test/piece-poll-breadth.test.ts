/**
 * The poll loop: several recipe-poll walks keep their own cursor and
 * cadence (Zoom), poll pages carry community events, and a
 * webhook trigger is enabled with the connection's reviewed config as its props
 * (Typeform subscribes to the form named there).
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping, typeformSubscriptionStatus } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { createConnection, setCredentials, updateConnection } from '../src/connections.js';
import { runDiscover } from '../src/discover.js';
import { getInbound, processInbound, recordInbound } from '../src/inbound.js';
import {
  acknowledgePieceEffects,
  type PieceJobRuntime,
  pieceJobs,
  pollPiece,
} from '../src/piece-jobs.js';
import { readPieceStore, writePieceStore } from '../src/piece-store.js';
import { setupStatus } from '../src/setup.js';

const ok = (body: unknown, store: Record<string, unknown> = {}) => ({
  ok: true as const,
  result: { status: 200, headers: {}, body },
  store,
});

describe.skipIf(databaseUrl() === null)('piece polling for the breadth pieces', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `poll:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function webhookFixture(kind: 'calendly' | 'typeform', allForms = false) {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping(kind);
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const credentials: Record<string, string> & { secret: string; webhookSigningKey: string } = {
      ...(kind === 'calendly' ? { apiKey: 'test-token' } : { access_token: 'test-token' }),
      secret: 'g'.repeat(40),
      webhookSigningKey: 's'.repeat(40),
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: `piece:${kind}`,
          config:
            kind === 'calendly'
              ? {
                  user: 'https://api.calendly.com/users/test-user',
                  organization: 'https://api.calendly.com/organizations/test-org',
                  scope: 'user',
                }
              : allForms
                ? { form_mode: 'all' }
                : { form_id: 'FormAA' },
          credentials,
        },
        connector,
      ),
    );
    const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
    const forms = [{ id: 'FormAA', title: 'First survey' }];
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      mappingFor: () => mapping,
      publicUrl: 'https://ocmgr.test',
      dispatch: async () => {},
      invoke: async (_mapping, input) => {
        const path = String((input.propsValue.url as { url: string }).url);
        const method = String(input.propsValue.method);
        calls.push({
          method,
          path,
          body:
            (input.propsValue.body as { data?: Record<string, unknown> } | undefined)?.data ?? {},
        });
        if (path === '/forms') return ok({ items: forms, page_count: 1 }, input.store);
        if (method === 'POST')
          return ok(
            {
              resource: { uri: 'https://api.calendly.com/webhook_subscriptions/test-subscription' },
            },
            input.store,
          );
        return ok({}, input.store);
      },
    };
    const tick = async () => {
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
      const effects = await pollPiece(t.db, ws, connection.id, runtime);
      if (effects) await acknowledgePieceEffects(t.db, ws, connection.id, effects.id);
    };
    const cycle = async () => {
      for (let index = 0; index < (allForms ? 4 : 1); index++) await tick();
    };
    const gatewayUrl = `https://gateway.example/e/source/${credentials.secret}`;
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    const gateway = {
      url: gatewayUrl,
      connectionId: 'gateway-connection',
      sourceId: 'gateway-source',
      destinationId: 'gateway-destination',
      receiverConnectionId: connection.id,
      receiverKind: `piece:${kind}`,
      sourceType: kind === 'calendly' ? 'CALENDLY' : 'TYPEFORM',
      sourceAuthDigest: digest(credentials.webhookSigningKey),
      urlSecretDigest: digest(credentials.secret),
    };
    const saveGateway = (value = JSON.stringify(gateway)) =>
      t.db.tenant(ws, (tx) =>
        setCredentials(tx, connection.id, { ...credentials, hookdeckState: value }),
      );
    const disable = () =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: connection.id,
          config: { enabled: false },
          connectorFor: () => connector,
        }),
      );
    return {
      ws,
      connector,
      connection,
      calls,
      forms,
      gateway,
      gatewayUrl,
      directUrl: `https://ocmgr.test/webhooks/piece/${connection.id}/${credentials.secret}`,
      saveGateway,
      tick,
      cycle,
      disable,
    };
  }

  it.each(['calendly', 'typeform'] as const)(
    'moves an existing %s subscription from direct delivery to its prepared gateway exactly once',
    async (kind) => {
      const fixture = await webhookFixture(kind);
      await fixture.cycle();
      expect(fixture.calls).toHaveLength(1);
      expect(fixture.calls[0]?.body.url).toBe(fixture.directUrl);
      await fixture.saveGateway();
      await fixture.tick();
      expect(fixture.calls.map((call) => call.method)).toEqual([
        kind === 'calendly' ? 'POST' : 'PUT',
        'DELETE',
        kind === 'calendly' ? 'POST' : 'PUT',
      ]);
      expect(fixture.calls[1]?.path).toBe(
        kind === 'calendly'
          ? '/webhook_subscriptions/test-subscription'
          : `/forms/FormAA/webhooks/ocmgr-${fixture.connection.id}`,
      );
      expect(fixture.calls[2]?.body.url).toBe(fixture.gatewayUrl);
      // Matching URL/key fingerprints must not churn the subscription on the next sync.
      await fixture.tick();
      expect(fixture.calls).toHaveLength(3);
    },
  );

  it('counts an all-forms poll as a read only once reconciliation finishes', async () => {
    const { ws, cycle } = await webhookFixture('typeform', true);
    await cycle();
    const runs = await t.db.tenant(ws, (tx) => tx.select().from(schema.ingestRuns));
    expect(runs).toHaveLength(4);
    expect(runs.filter((r) => r.counts.partialRead === 1)).toHaveLength(3);
  });

  it('moves all Typeform forms to the gateway and uses it for later discoveries without replacing unchanged tags', async () => {
    const fixture = await webhookFixture('typeform', true);
    await fixture.cycle();
    expect(
      fixture.calls.filter((call) => call.method === 'PUT').map((call) => call.body.url),
    ).toEqual([fixture.directUrl]);
    await fixture.saveGateway();
    await fixture.cycle();
    fixture.forms.push({ id: 'FormBB', title: 'Later survey' });
    await fixture.cycle();
    expect(
      fixture.calls
        .filter((call) => call.method === 'PUT')
        .map((call) => ({ path: call.path, url: call.body.url })),
    ).toEqual([
      { path: `/forms/FormAA/webhooks/ocmgr-${fixture.connection.id}`, url: fixture.directUrl },
      { path: `/forms/FormAA/webhooks/ocmgr-${fixture.connection.id}`, url: fixture.gatewayUrl },
      { path: `/forms/FormBB/webhooks/ocmgr-${fixture.connection.id}`, url: fixture.gatewayUrl },
    ]);
    expect(fixture.calls.some((call) => call.method === 'DELETE')).toBe(false);
    const { store } = await t.db.tenant(fixture.ws, (tx) =>
      readPieceStore(tx, fixture.connection.id),
    );
    expect(store['typeform:all']).toMatchObject({
      complete: true,
      subscriptions: {
        FormAA: { active: true, pending: false },
        FormBB: { active: true, pending: false },
      },
    });
  });

  it('suspends all-form eligibility on token removal while retaining remote cleanup identifiers', async () => {
    const { ws, connection, connector, cycle } = await webhookFixture('typeform', true);
    await cycle();
    const payload = { form_response: { form_id: 'FormAA' } };
    const state = () => t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id));
    expect(typeformSubscriptionStatus((await state()).store, payload)).toBe('active');
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: connection.id,
        config: {},
        credentials: { access_token: null },
        connectorFor: () => connector,
      }),
    );
    const after = await state();
    expect(typeformSubscriptionStatus(after.store, payload)).toBe('unavailable');
    expect(after.store['typeform:all']).toMatchObject({
      subscriptions: { FormAA: { active: true, recheckGrant: true } },
    });
  });

  it.each([
    { kind: 'calendly' as const, allForms: false, damage: 'stale' },
    { kind: 'calendly' as const, allForms: false, damage: 'malformed' },
    { kind: 'typeform' as const, allForms: false, damage: 'stale' },
    { kind: 'typeform' as const, allForms: false, damage: 'malformed' },
    { kind: 'typeform' as const, allForms: true, damage: 'stale' },
    { kind: 'typeform' as const, allForms: true, damage: 'malformed' },
  ])(
    'disables $kind (all forms: $allForms) with $damage gateway state',
    async ({ kind, allForms, damage }) => {
      const fixture = await webhookFixture(kind, allForms);
      await fixture.saveGateway();
      await fixture.cycle();
      const before = fixture.calls.length;
      await fixture.saveGateway(
        damage === 'malformed'
          ? '{invalid gateway state'
          : JSON.stringify({ ...fixture.gateway, sourceAuthDigest: 'stale' }),
      );
      await fixture.disable();
      await fixture.tick();
      await fixture.tick();
      expect(
        fixture.calls.slice(before).map((call) => ({ method: call.method, path: call.path })),
      ).toEqual([
        {
          method: 'DELETE',
          path:
            kind === 'calendly'
              ? '/webhook_subscriptions/test-subscription'
              : `/forms/FormAA/webhooks/ocmgr-${fixture.connection.id}`,
        },
      ]);
      const { store, state } = await t.db.tenant(fixture.ws, (tx) =>
        readPieceStore(tx, fixture.connection.id),
      );
      expect(state?.enabled).toBe(false);
      if (allForms)
        expect(store['typeform:all']).toMatchObject({ subscriptions: {}, complete: true });
      else expect(store['ocmgr:webhook']).toBeUndefined();
    },
  );

  it('waits for Typeform selection before any provider call', async () => {
    const ws = await seedWorkspace(t.system);
    const connector = createPieceConnector(pieceMapping('typeform')) as unknown as Connector;
    const invoke = vi.fn();
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'piece:typeform', config: {} }, connector),
    );
    expect(
      await pollPiece(t.db, ws, connection.id, {
        connectorFor: () => connector,
        invoke,
        dispatch: async () => {},
      }),
    ).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('retains all-form subscription tracking when a concurrent disable races the provider PUT', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('typeform');
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:typeform',
          config: { form_mode: 'all' },
          credentials: {
            access_token: 'token',
            secret: 'g'.repeat(32),
            webhookSigningKey: 's'.repeat(32),
          },
        },
        connector,
      ),
    );
    const calls: string[] = [];
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      mappingFor: () => mapping,
      publicUrl: 'https://ocmgr.example',
      dispatch: async () => {},
      invoke: async (_mapping, input) => {
        const path = String((input.propsValue.url as { url?: string }).url);
        const method = String(input.propsValue.method);
        calls.push(`${method} ${path}`);
        if (path === '/forms')
          return ok({ items: [{ id: 'FormAA', title: 'Survey' }], page_count: 1 });
        if (method === 'PUT') {
          await t.db.tenant(ws, (tx) =>
            updateConnection(tx, {
              connectionId: connection.id,
              config: { enabled: false },
              connectorFor: () => connector,
            }),
          );
        }
        return ok({});
      },
    };
    const due = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
    // Census and durable pending intent must precede any provider PUT.
    for (let i = 0; i < 2; i++) {
      const effects = await pollPiece(t.db, ws, connection.id, runtime);
      if (effects) await acknowledgePieceEffects(t.db, ws, connection.id, effects.id);
      await due();
    }
    expect(calls).toEqual(['GET /forms']);
    await expect(pollPiece(t.db, ws, connection.id, runtime)).rejects.toThrow();
    const after = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id));
    expect(after.store['typeform:all']).toMatchObject({
      subscriptions: { FormAA: { active: true } },
    });
    await due();
    const effects = await pollPiece(t.db, ws, connection.id, runtime);
    if (effects) await acknowledgePieceEffects(t.db, ws, connection.id, effects.id);
    expect(calls.at(-1)).toBe(`DELETE /forms/FormAA/webhooks/ocmgr-${connection.id}`);
    const cleaned = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id));
    expect(cleaned.store['typeform:all']).toMatchObject({ subscriptions: {} });
  });

  it('walks Zoom registrants and attendance with their own cursors and keeps their events', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('piece:zoom');
    const connector = createPieceConnector(mapping, {}) as unknown as Connector;
    const urls: string[] = [];
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      invoke: async (_m, input) => {
        const url = String((input.propsValue.url as { url?: string } | undefined)?.url);
        urls.push(url);
        if (url === '/users/me/webinars')
          return ok(
            {
              next_page_token: '',
              webinars: [{ id: 85746065432, topic: 'Call', start_time: '2026-09-10T17:00:00Z' }],
            },
            input.store,
          );
        if (url.endsWith('/registrants'))
          return ok(
            {
              next_page_token: '',
              registrants: [
                { id: 'r1', email: 'a@example.com', create_time: '2026-09-01T00:00:00Z' },
              ],
            },
            input.store,
          );
        return ok(
          {
            next_page_token: '',
            participants: [{ registrant_id: 'r1', name: 'A', join_time: '2026-09-10T17:01:00Z' }],
          },
          input.store,
        );
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:zoom', config: {}, credentials: { access_token: 'k' } },
        connector,
      ),
    );
    const due = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
    // Each poll is one step of each walk: parents, then the one webinar's page.
    for (let i = 0; i < 2; i++) {
      const effects = await pollPiece(t.db, ws, connection.id, runtime);
      if (effects) await acknowledgePieceEffects(t.db, ws, connection.id, effects.id);
      await due();
    }
    const { store } = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id));
    // Both walks finished, each on its own key, each due an hour out.
    expect(store['ocmgr:cursor'] ?? null).toBeNull();
    expect(store['ocmgr:cursor:webinar-attendance'] ?? null).toBeNull();
    expect(typeof store['ocmgr:due:webinar-registrants']).toBe('string');
    expect(typeof store['ocmgr:due:webinar-attendance']).toBe('string');
    expect(urls.filter((u) => u.endsWith('/registrants'))).toHaveLength(1);
    expect(urls.filter((u) => u.endsWith('/participants'))).toHaveLength(1);
    const rows = await t.db.tenant(ws, async (tx) => ({
      events: await tx.select().from(schema.communityEvents),
      activity: await tx.select().from(schema.activityEvents),
    }));
    expect(rows.events.map((e) => e.threadRef)).toEqual(['zoom:event:85746065432']);
    expect(rows.activity.map((a) => [a.type, a.threadRef]).sort()).toEqual([
      ['event_attended', 'zoom:event:85746065432'],
      ['event_registered', 'zoom:event:85746065432'],
    ]);
    // A finished walk is not restarted while it is not yet due.
    const before = urls.length;
    await pollPiece(t.db, ws, connection.id, runtime);
    expect(urls.length).toBe(before);
  });

  /*
   * The all-occurrences walk is an opt-in on top of registrants and latest
   * attendance. All poll triggers commit together, so its failure must stay its
   * own: a token granted before the opt-in, a series Zoom answers 404 for, or a
   * checkpoint bound must not stop the required walks.
   */
  async function occurrencesFixture(credentials: Record<string, string>) {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('piece:zoom');
    const connector = createPieceConnector(mapping, {}) as unknown as Connector;
    const urls: string[] = [];
    const answers: {
      instances: (store: Record<string, unknown>, url: string) => unknown;
      webinars: unknown[];
    } = {
      instances: (store) => ok({ webinars: [] }, store),
      webinars: [{ id: 85746065432, type: 9, topic: 'Call', start_time: '2026-09-10T17:00:00Z' }],
    };
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      invoke: async (_m, input) => {
        const url = String((input.propsValue.url as { url?: string } | undefined)?.url);
        urls.push(url);
        if (url.endsWith('/instances')) return answers.instances(input.store, url) as never;
        if (url === '/users/me/webinars')
          return ok({ next_page_token: '', webinars: answers.webinars }, input.store);
        if (url.endsWith('/registrants'))
          return ok(
            {
              next_page_token: '',
              registrants: [
                { id: 'r1', email: 'a@example.com', create_time: '2026-09-01T00:00:00Z' },
              ],
            },
            input.store,
          );
        return ok(
          {
            next_page_token: '',
            participants: [{ registrant_id: 'r1', name: 'A', join_time: '2026-09-10T17:01:00Z' }],
          },
          input.store,
        );
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:zoom',
          config: { webinar_attendance: 'all-occurrences' },
          credentials,
        },
        connector,
      ),
    );
    const poll = async () => {
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
      const effects = await pollPiece(t.db, ws, connection.id, runtime);
      if (effects) await acknowledgePieceEffects(t.db, ws, connection.id, effects.id);
    };
    const read = () =>
      t.db.tenant(ws, async (tx) => ({
        ...(await readPieceStore(tx, connection.id)),
        activity: await tx.select().from(schema.activityEvents),
        connection: (
          await tx.select().from(schema.connections).where(eq(schema.connections.id, connection.id))
        )[0],
      }));
    const warnings = async () => {
      const status = await t.db.tenant(ws, (tx) =>
        setupStatus(tx, {
          connectorFor: () => connector,
          credentialsFor: (_connector, stored) => stored,
          publicUrl: 'https://ocmgr.test',
        }),
      );
      return status.connections.find((row) => row.id === connection.id)?.warnings ?? [];
    };
    return { ws, connector, connection, urls, answers, poll, read, warnings, runtime };
  }
  const THREE_SCOPES =
    'webinar:read:list_webinars webinar:read:list_registrants webinar:read:list_past_participants';

  it('does not count an optional walk warning as a failed poll', async () => {
    const f = await occurrencesFixture({ access_token: 'k', scope: THREE_SCOPES });
    await f.poll();
    expect((await f.read()).state?.lastError).toMatch(/Reconnect Zoom/);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.pieceStates)
        .set({ nextPollAt: new Date(0) })
        .where(eq(schema.pieceStates.connectionId, f.connection.id)),
    );
    const { poll } = pieceJobs({
      ...f.runtime,
      invoke: async () => {
        throw new Error('required walk failed');
      },
    });
    const now = new Date();
    await expect(
      poll.run({ workspaceId: f.ws, connectionId: f.connection.id }, {
        db: t.db,
        now: () => now,
        log: () => {},
      } as never),
    ).rejects.toThrow('Piece polling failed');
    expect((await f.read()).state?.nextPollAt.getTime()).toBe(now.getTime() + 300_000);
  });

  it('still commits registrants with a three-scope token, and walks once reconnected', async () => {
    const f = await occurrencesFixture({ access_token: 'k', scope: THREE_SCOPES });
    await f.poll();
    await f.poll();
    const held = await f.read();
    expect(held.activity.map((a) => a.type).sort()).toEqual(['event_attended', 'event_registered']);
    expect(held.store['ocmgr:cursor'] ?? null).toBeNull();
    expect(typeof held.store['ocmgr:due:webinar-registrants']).toBe('string');
    expect(held.store['ocmgr:cursor:webinar-past-occurrences'] ?? null).toBeNull();
    // Refused before any request: nothing is spent asking Zoom for what the
    // grant cannot read, and registrants and attendance listed once each.
    expect(f.urls.filter((u) => u === '/users/me/webinars')).toHaveLength(2);
    expect(f.urls.some((u) => u.endsWith('/instances'))).toBe(false);
    // Said where the owner reads it, rather than leaving the saved setting to
    // look as if it were working.
    expect(held.state?.lastError).toMatch(/Reconnect Zoom with webinar:read:list_past_instances/);
    expect(await f.warnings()).toEqual([
      expect.stringMatching(/Reconnect Zoom with webinar:read:list_past_instances/),
    ]);
    await t.db.tenant(f.ws, (tx) =>
      updateConnection(tx, {
        connectionId: f.connection.id,
        config: {},
        credentials: { scope: `${THREE_SCOPES} webinar:read:list_past_instances` },
        connectorFor: () => f.connector,
      }),
    );
    await f.poll();
    await f.poll();
    const after = await f.read();
    expect(f.urls.filter((u) => u.endsWith('/instances'))).toHaveLength(1);
    expect(after.state?.lastError).toBeNull();
    expect(await f.warnings()).toEqual([]);
  });

  it('holds a persistently failing occurrence walk apart, then recovers it', async () => {
    const f = await occurrencesFixture({ access_token: 'k' });
    f.answers.instances = () => ({ ok: false, error: 'http', httpStatus: 500 });
    // A real result the walk has no say over: health, cutover evidence and the
    // setup steps all read it.
    const verified = {
      lastVerifyAt: new Date('2026-11-01T00:00:00.000Z'),
      lastVerifyOk: true,
      lastVerifyDetail: {
        ok: true,
        message: 'Pinned piece and credentials accepted.',
        details: {},
      },
    };
    await t.db.tenant(f.ws, (tx) =>
      tx.update(schema.connections).set(verified).where(eq(schema.connections.id, f.connection.id)),
    );
    await f.poll();
    await f.poll();
    const failed = await f.read();
    expect(failed.activity.map((a) => a.type).sort()).toEqual([
      'event_attended',
      'event_registered',
    ]);
    expect(failed.store['ocmgr:cursor'] ?? null).toBeNull();
    // The walk keeps its place, to resume from when Zoom answers again.
    expect(failed.store['ocmgr:cursor:webinar-past-occurrences']).toMatchObject({
      stage: 'instances',
      webinars: [{ id: '85746065432' }],
    });
    expect(failed.state?.lastError).toMatch(/HTTP 500/);
    expect(failed.connection).toMatchObject(verified);
    expect(await f.warnings()).toEqual([expect.stringMatching(/HTTP 500/)]);
    expect(f.urls.filter((u) => u.endsWith('/instances'))).toHaveLength(1);
    // Not asked again every poll while it is held, and the failure stays visible.
    await f.poll();
    const held = await f.read();
    expect(f.urls.filter((u) => u.endsWith('/instances'))).toHaveLength(1);
    expect(held.state?.lastError).toMatch(/HTTP 500/);
    expect(held.connection).toMatchObject(verified);
    // The hold has passed and Zoom answers: the walk finishes and the record clears.
    const key = 'ocmgr:due:webinar-past-occurrences:held';
    await t.db.tenant(f.ws, (tx) =>
      writePieceStore(tx, f.connection.id, held.revision, {
        ...held.store,
        [key]: { until: '2020-01-01T00:00:00.000Z', error: 'old' },
      }),
    );
    f.answers.instances = (store) => ok({ webinars: [] }, store);
    await f.poll();
    const recovered = await f.read();
    expect(f.urls.filter((u) => u.endsWith('/instances'))).toHaveLength(2);
    expect(recovered.store[key] ?? null).toBeNull();
    expect(recovered.store['ocmgr:cursor:webinar-past-occurrences'] ?? null).toBeNull();
    expect(recovered.state?.lastError).toBeNull();
    expect(recovered.connection).toMatchObject(verified);
    expect(await f.warnings()).toEqual([]);
  });

  it('skips a series Zoom no longer has, says so, and keeps saying so past the cycle', async () => {
    const f = await occurrencesFixture({ access_token: 'k' });
    f.answers.instances = () => ({ ok: false, error: 'http', httpStatus: 404 });
    await f.poll();
    await f.poll();
    const after = await f.read();
    expect(after.store['ocmgr:cursor:webinar-past-occurrences'] ?? null).toBeNull();
    expect(after.activity.map((a) => a.type)).not.toContain('session_attended');
    expect(after.state?.lastError).toMatch(/1 past webinar/);
    // Not due again for an hour: the registrants' next poll must not erase it.
    await f.poll();
    expect(f.urls.filter((u) => u.endsWith('/instances'))).toHaveLength(1);
    expect(await f.warnings()).toEqual([expect.stringMatching(/1 past webinar/)]);
  });

  describe('a series Zoom refuses', () => {
    const second = {
      id: 85746065433,
      type: 9,
      topic: 'Second',
      start_time: '2026-09-10T17:00:00Z',
    };
    const verified = {
      lastVerifyAt: new Date('2026-11-01T00:00:00.000Z'),
      lastVerifyOk: true,
      lastVerifyDetail: {
        ok: true,
        message: 'Pinned piece and credentials accepted.',
        details: {},
      },
    };
    const refused = { ok: false, error: 'http', httpStatus: 403 };
    const walk = async (f: Awaited<ReturnType<typeof occurrencesFixture>>, polls = 8) => {
      for (let i = 0; i < polls; i++) await f.poll();
    };
    const dueAgain = async (f: Awaited<ReturnType<typeof occurrencesFixture>>) => {
      const held = await f.read();
      await t.db.tenant(f.ws, (tx) =>
        writePieceStore(tx, f.connection.id, held.revision, {
          ...held.store,
          'ocmgr:due:webinar-past-occurrences': '2020-01-01T00:00:00.000Z',
        }),
      );
    };

    it('walks the series behind a refused one, warns, and leaves last-verify alone', async () => {
      const f = await occurrencesFixture({ access_token: 'k' });
      f.answers.webinars = [
        { id: 85746065432, type: 9, topic: 'Call', start_time: '2026-09-10T17:00:00Z' },
        second,
      ];
      f.answers.instances = (store, url) =>
        url.includes('85746065432')
          ? refused
          : ok(
              { webinars: [{ uuid: 'second+uuid==', start_time: '2026-09-10T17:00:00Z' }] },
              store,
            );
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.connections)
          .set(verified)
          .where(eq(schema.connections.id, f.connection.id)),
      );
      await walk(f);
      const after = await f.read();
      expect(f.urls.filter((u) => u.endsWith('/instances'))).toEqual([
        '/past_webinars/85746065432/instances',
        '/past_webinars/85746065433/instances',
      ]);
      expect(after.store['ocmgr:cursor:webinar-past-occurrences'] ?? null).toBeNull();
      expect(
        after.activity
          .filter((a) => a.type === 'session_attended')
          .map((a) => (a.payload as { event_id: string }).event_id),
      ).toEqual(['85746065433']);
      expect(after.state?.lastError).toMatch(/1 past webinar .*refused.*HTTP 403/);
      expect(after.state?.lastError).not.toMatch(/lost access/);
      expect(after.connection).toMatchObject(verified);
      expect(await f.warnings()).toEqual([expect.stringMatching(/1 past webinar .*HTTP 403/)]);
    });

    it('keeps a grant-wide refusal visible across cycles, and clears it once a read succeeds', async () => {
      const f = await occurrencesFixture({ access_token: 'k' });
      f.answers.webinars = [
        { id: 85746065432, type: 9, topic: 'Call', start_time: '2026-09-10T17:00:00Z' },
        second,
      ];
      f.answers.instances = () => refused;
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.connections)
          .set(verified)
          .where(eq(schema.connections.id, f.connection.id)),
      );
      await walk(f);
      const after = await f.read();
      // Both asked, so a series a later listing adds is reached too.
      expect(f.urls.filter((u) => u.endsWith('/instances'))).toHaveLength(2);
      expect(after.store['ocmgr:cursor:webinar-past-occurrences'] ?? null).toBeNull();
      expect(after.state?.lastError).toMatch(/every .*HTTP 403.*lost access/);
      expect(after.connection).toMatchObject(verified);
      expect(await f.warnings()).toEqual([expect.stringMatching(/lost access/)]);
      // Between cycles the registrants' polls must not erase it.
      await f.poll();
      expect((await f.read()).state?.lastError).toMatch(/lost access/);

      // The next cycle is refused too: still said, and asks each series again.
      await dueAgain(f);
      await walk(f);
      expect(f.urls.filter((u) => u.endsWith('/instances'))).toHaveLength(4);
      expect((await f.read()).state?.lastError).toMatch(/lost access/);

      // Access returns: the walk finishes clean and the warning goes.
      f.answers.instances = (store) => ok({ webinars: [] }, store);
      await dueAgain(f);
      await walk(f);
      expect((await f.read()).state?.lastError).toBeNull();
      expect(await f.warnings()).toEqual([]);
    });
  });

  it('skips a Zoom Events report that is refused and says so through the same route', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('piece:zoom');
    const connector = createPieceConnector(mapping, {}) as unknown as Connector;
    const event = (id: string) => ({
      event_id: id,
      name: `Event ${id}`,
      start_time: '2026-09-10T17:00:00Z',
    });
    const urls: string[] = [];
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      invoke: async (_m, input) => {
        const url = String((input.propsValue.url as { url?: string } | undefined)?.url);
        urls.push(url);
        if (url === '/zoom_events/events')
          return ok(
            {
              events:
                (input.propsValue.queryParams as { event_status_type?: string })
                  .event_status_type === 'past'
                  ? [event('E1'), event('E2')]
                  : [],
            },
            input.store,
          );
        if (url.includes('/E1/')) return { ok: false, error: 'http', httpStatus: 403 } as never;
        return ok({ registrations: [], attendees: [] }, input.store);
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:zoom', config: { product: 'events' }, credentials: { access_token: 'k' } },
        connector,
      ),
    );
    for (let i = 0; i < 12; i++) {
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: new Date(0) })
          .where(eq(schema.pieceStates.connectionId, connection.id)),
      );
      const effects = await pollPiece(t.db, ws, connection.id, runtime);
      if (effects) await acknowledgePieceEffects(t.db, ws, connection.id, effects.id);
    }
    expect(urls.some((u) => u.includes('/E2/reports/event_attendance'))).toBe(true);
    const [state] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.pieceStates)
        .where(eq(schema.pieceStates.connectionId, connection.id)),
    );
    expect(state?.lastError).toMatch(/2 Zoom Events reports .*HTTP 403/);
  });

  it('waits out a rate limit on the occurrence walk without reporting a failure', async () => {
    const f = await occurrencesFixture({ access_token: 'k' });
    f.answers.instances = (store) => ({
      ok: true,
      result: { status: 429, headers: { 'retry-after': '120' }, body: {} },
      store,
    });
    await f.poll();
    await f.poll();
    const limited = await f.read();
    expect(limited.activity.map((a) => a.type)).toContain('event_registered');
    expect(limited.state?.lastError).toBeNull();
    await f.poll();
    expect(f.urls.filter((u) => u.endsWith('/instances'))).toHaveLength(1);
  });

  it('stores the form as the thread of an ingested all-form response', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('typeform');
    const connector = createPieceConnector(mapping, {
      invoke: async (_m, input) => {
        const path = String((input.propsValue.url as { url: string }).url);
        if (path === '/forms')
          return ok({ items: [{ id: 'FormAA', title: 'Survey' }], page_count: 1 }, input.store);
        return ok(
          { items: [{ token: 'response-1', submitted_at: '2026-10-31T12:00:00Z' }] },
          input.store,
        );
      },
    }) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:typeform',
          config: { form_mode: 'all' },
          credentials: {
            access_token: 'k',
            secret: 'g'.repeat(32),
            webhookSigningKey: 's'.repeat(32),
          },
        },
        connector,
      ),
    );
    await runBackfill(t.db, ws, connection.id, connector, {
      access_token: 'k',
      secret: 'g'.repeat(32),
      webhookSigningKey: 's'.repeat(32),
    });
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents));
    expect(rows.map((a) => [a.type, a.threadRef])).toEqual([
      ['form_submitted', 'typeform:form:FormAA'],
    ]);
  });

  it('defers a delivery that beats its subscription commit, then processes it', async () => {
    const fixture = await webhookFixture('typeform', true);
    // Census only: the form is known and its subscription is not yet committed.
    await fixture.tick();
    const raw = Buffer.from(
      JSON.stringify({
        event_type: 'form_response',
        form_response: {
          form_id: 'FormAA',
          token: 'response-1',
          submitted_at: '2026-10-31T12:00:00Z',
          definition: { title: 'First survey' },
        },
      }),
    );
    const received = await t.db.tenant(fixture.ws, (tx) =>
      recordInbound(tx, { connectionId: fixture.connection.id, verified: true, headers: {}, raw }),
    );
    const connector = createPieceConnector(pieceMapping('typeform'));
    const process = (now: Date) =>
      processInbound(
        t.db,
        fixture.ws,
        received.inbound_event_id,
        async ({ connection, runId, pieceStore }) => ({
          page: await (connector.handleWebhook as NonNullable<typeof connector.handleWebhook>)(
            {
              connectionId: connection.id,
              ingestRunId: runId,
              config: connector.configSchema.parse(connection.config),
              credentials: {},
              now: () => now.toISOString(),
              webhookVerified: true,
              ...(pieceStore ? { pieceStore } : {}),
            },
            {
              method: 'POST',
              url: 'https://ocmgr.test/webhooks/piece/c/s',
              headers: {},
              rawBody: raw.toString('utf8'),
            },
          ),
        }),
        () => now,
      );
    const row = async () =>
      (
        await t.db.tenant(fixture.ws, (tx) =>
          tx
            .select()
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.id, received.inbound_event_id)),
        )
      )[0];
    const now = new Date();
    await expect(process(now)).resolves.toBeNull();
    const deferred = await row();
    expect(deferred?.status).toBe('received');
    expect(deferred?.processedAt).toBeNull();
    expect(deferred?.nextAttemptAt?.getTime()).toBe(now.getTime() + 60_000);
    await fixture.cycle();
    await process(new Date(now.getTime() + 61_000));
    expect((await row())?.status).toBe('processed');
  });

  it.each(['disabled source', 'legacy removed token'])(
    'keeps only eligible all-form bodies before inspection and processing for a %s',
    async (change) => {
      const fixture = await webhookFixture('typeform', true);
      await fixture.cycle();
      const receive = async (form_id: string) =>
        (
          await t.db.tenant(fixture.ws, (tx) =>
            recordInbound(tx, {
              connectionId: fixture.connection.id,
              verified: true,
              raw: Buffer.from(
                JSON.stringify({
                  form_response: {
                    form_id,
                    token: 'submission',
                    submitted_at: '2026-10-31T12:00:00Z',
                  },
                }),
              ),
            }),
          )
        ).inbound_event_id;
      const detail = (id: string) => t.db.tenant(fixture.ws, (tx) => getInbound(tx, id));
      const active = await receive('FormAA');
      expect(await detail(active)).toMatchObject({ status: 'received', redacted: false });
      expect(await detail(await receive('FormBB'))).toMatchObject({
        status: 'ignored',
        redacted: true,
      });
      if (change === 'disabled source') {
        await fixture.disable();
        await fixture.tick();
      } else {
        await t.db.tenant(fixture.ws, async (tx) => {
          const id = fixture.connection.id;
          const former = await readPieceStore(tx, id);
          await updateConnection(tx, {
            connectionId: id,
            config: {},
            credentials: { access_token: null },
            connectorFor: () => fixture.connector,
          });
          // A pre-upgrade worker left this previously active subscription intact.
          const current = await readPieceStore(tx, id);
          await writePieceStore(tx, id, current.revision, former.store);
        });
      }
      expect(await detail(active)).toMatchObject({ sizeBytes: null, payloadVisible: false });
      await processInbound(t.db, fixture.ws, active);
      expect(await detail(active)).toMatchObject({ status: 'ignored', redacted: true });
    },
  );

  it('reports all-form coverage from discover once the source has reconciled', async () => {
    const fixture = await webhookFixture('typeform', true);
    await fixture.cycle();
    const { store } = await t.db.tenant(fixture.ws, (tx) =>
      readPieceStore(tx, fixture.connection.id),
    );
    const [row] = await t.db.tenant(fixture.ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, fixture.connection.id)),
    );
    if (!row) throw new Error('no connection');
    const connector = createPieceConnector(pieceMapping('typeform'), {
      discoveryFetch: async () =>
        new Response(JSON.stringify({ items: [{ id: 'FormAA', title: 'First' }], page_count: 1 })),
    }) as unknown as Connector;
    const discovered = await runDiscover(
      row,
      connector,
      { access_token: 'k' },
      { pieceStore: store },
    );
    expect(discovered.details.coverage).toEqual({
      coverageAvailable: true,
      formsDiscovered: 1,
      formsSubscribed: 1,
      formsUnavailable: 0,
      discoveryComplete: true,
    });
  });

  /*
   * Typeform's pinned trigger subscribes with no secret, so the host subscribes
   * itself, signed. A rotated gateway secret or signing key changes the URL or
   * the key Typeform must use, so it resubscribes; without a key it subscribes
   * nothing and says what to store.
   */
  it('subscribes a signed webhook, and resubscribes when its secret rotates', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('piece:typeform');
    const connector = createPieceConnector(mapping, {}) as unknown as Connector;
    const asked: { method: unknown; url: unknown; body: unknown }[] = [];
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: async () => {},
      publicUrl: 'https://ocmgr.test',
      invoke: async (_m, input) => {
        // The pinned trigger is never enabled: the host makes the request.
        expect(input.kind).toBe('action');
        asked.push({
          method: input.propsValue.method,
          url: (input.propsValue.url as { url?: string } | undefined)?.url,
          body: (input.propsValue.body as { data?: unknown } | undefined)?.data,
        });
        return { ok: true, result: { status: 200, body: {} }, store: input.store };
      },
    };
    const key = 'a'.repeat(40);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:typeform',
          config: { form_id: 'lT4Z3j' },
          credentials: { access_token: 'k' },
        },
        connector,
      ),
    );
    // Model an older connection without auto-generated setup secrets.
    await t.db.tenant(ws, (tx) => setCredentials(tx, connection.id, { access_token: 'k' }));
    // No signing key yet: nothing is subscribed, and the refusal names the repair.
    await expect(pollPiece(t.db, ws, connection.id, runtime)).rejects.toThrow(/webhookSigningKey/);
    expect(asked).toEqual([]);
    const update = (credentials: Record<string, string>) =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: connection.id,
          config: {},
          credentials,
          connectorFor: () => connector,
        }),
      );
    const poll = async () => {
      const effects = await pollPiece(t.db, ws, connection.id, runtime);
      if (effects) await acknowledgePieceEffects(t.db, ws, connection.id, effects.id);
    };
    await update({ secret: 'first-gateway-secret-of-32-characters', webhookSigningKey: key });
    await poll();
    expect(asked).toEqual([
      {
        method: 'PUT',
        url: `/forms/lT4Z3j/webhooks/ocmgr-${connection.id}`,
        body: {
          url: `https://ocmgr.test/webhooks/piece/${connection.id}/first-gateway-secret-of-32-characters`,
          enabled: true,
          secret: key,
          verify_ssl: true,
        },
      },
    ]);
    // Nothing changed: nothing is asked again.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.pieceStates)
        .set({ nextPollAt: new Date(0) })
        .where(eq(schema.pieceStates.connectionId, connection.id)),
    );
    await poll();
    expect(asked).toHaveLength(1);
    // A rotated gateway secret: unsubscribe, then subscribe the new URL.
    await update({ secret: 'second-gateway-secret-of-32-characters' });
    await poll();
    expect(asked.slice(1).map((a) => a.method)).toEqual(['DELETE', 'PUT']);
    expect(asked[2]?.body).toMatchObject({
      url: `https://ocmgr.test/webhooks/piece/${connection.id}/second-gateway-secret-of-32-characters`,
    });
  });
});
