import { devConnector } from '@ocmgr/connector-dev';
import { discordConnector } from '@ocmgr/connector-discord';
import { discourseConnector } from '@ocmgr/connector-discourse';
import { genericConnector } from '@ocmgr/connector-generic';
import { meetupConnector } from '@ocmgr/connector-meetup';
import { stackoverflowConnector } from '@ocmgr/connector-stackoverflow';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection, updateConnection } from '../src/connections.js';

const cases = [
  {
    connector: devConnector,
    config: { organization: 'org' },
    cursor: {
      stream: 'comments',
      page: 7,
      articles: [{ id: 1, title: 'Article', url: 'https://dev.to/a' }],
      commentOffset: 42,
      commentAfter: 'p',
    },
  },
  {
    connector: discordConnector,
    config: { guildId: '123' },
    cursor: { stream: 'messages', before: '999', channels: [{ id: '123', name: 'general' }] },
  },
  {
    connector: discourseConnector,
    config: { baseUrl: 'https://forum.example' },
    cursor: {
      stream: 'topics',
      page: 7,
      categories: [{ id: 1, slug: 'general', name: 'General' }],
    },
  },
  {
    connector: meetupConnector,
    config: { urlname: 'group' },
    cursor: {
      stream: 'rsvps',
      after: 'next-rsvp',
      events: [
        {
          id: '1',
          title: 'Event',
          dateTime: '2026-01-01T00:00:00Z',
          eventUrl: 'https://meetup.com/event',
        },
      ],
    },
  },
  {
    connector: stackoverflowConnector,
    config: { tags: ['typescript'] },
    cursor: {
      stream: 'answers',
      page: 7,
      answerPage: 2,
      questions: [{ id: 1, title: 'Question' }],
    },
  },
];

describe.skipIf(databaseUrl() === null)('strict stored connector config updates', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
  });
  it.each(cases)(
    'preserves $connector.name metadata and a valid saved cursor on merge and replace',
    async ({ connector, config, cursor }) => {
      const ws = await seedWorkspace(h.system);
      const row = await h.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: connector.name, config }, connector),
      );
      const savedCursor = connector.cursorSchema.parse(cursor);
      await h.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ backfillCursor: savedCursor })
          .where(eq(schema.connections.id, row.id)),
      );
      const state = () =>
        h.db.tenant(
          ws,
          async (tx) =>
            (
              await tx.select().from(schema.connections).where(eq(schema.connections.id, row.id))
            )[0],
        );
      for (const replace of [false, true]) {
        const result = await h.db.tenant(ws, (tx) =>
          updateConnection(tx, {
            connectionId: row.id,
            config,
            replace,
            connectorFor: () => connector,
          }),
        );
        expect(result.changed).toEqual([]);
        expect(result.config).toEqual(row.config);
        expect(result.config.connector).toBe(connector.name);
        expect((await state())?.backfillCursor).toEqual(savedCursor);
        expect(connector.cursorSchema.parse((await state())?.backfillCursor)).toEqual(savedCursor);
      }
      const change = connector.name === 'discourse' ? { pacing: 0 } : { pageSize: 5 };
      const changed = await h.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: row.id,
          config: change,
          connectorFor: () => connector,
        }),
      );
      expect(changed.changed).toEqual(Object.keys(change));
      expect(changed.config).toMatchObject({ ...change, connector: connector.name });
      expect((await state())?.backfillCursor).toEqual(savedCursor);
      const before = await state();
      for (const invalid of [{ baseURL: 'https://typo.example' }, { connector: 'other' }]) {
        await expect(
          h.db.tenant(ws, (tx) =>
            updateConnection(tx, {
              connectionId: row.id,
              config: invalid,
              connectorFor: () => connector,
            }),
          ),
        ).rejects.toMatchObject({
          issues: [
            expect.objectContaining({ code: 'unrecognized_keys', keys: Object.keys(invalid) }),
          ],
        });
        expect(await state()).toEqual(before);
      }
    },
  );

  it.each([{}, { trusted: false }])(
    'keeps a push source stored as %j and the source for activity added by hand apart',
    async (stored) => {
      const ws = await seedWorkspace(h.system);
      const create = (name: string, config: Record<string, unknown>) =>
        h.db.tenant(ws, (tx) =>
          createConnection(tx, { kind: 'generic', name, config }, genericConnector),
        );
      const update = (connectionId: string, config: Record<string, unknown>) =>
        h.db.tenant(ws, (tx) =>
          updateConnection(tx, { connectionId, config, connectorFor: () => genericConnector }),
        );
      const push = await create('Push', {});
      await h.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ config: stored })
          .where(eq(schema.connections.id, push.id)),
      );
      const byHand = await create('Manual', { manual: true });
      await expect(update(push.id, { manual: true })).rejects.toThrow(/^manual:/);
      await expect(update(byHand.id, { manual: false })).rejects.toThrow(/^manual:/);
      await expect(update(push.id, { trusted: true })).resolves.toMatchObject({
        changed: expect.arrayContaining(['trusted']),
      });
    },
  );
});
