import { expect, it } from 'vitest';
import {
  GradualConfig,
  parseFeedRow,
  parseGradualEvent,
} from '../../connectors/gradual/src/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';

it.skipIf(databaseUrl() === null)(
  'recognises old Gradual URL keys without hiding a second registration at the same instant',
  async () => {
    const db = await freshDatabase();
    try {
      const ws = await seedWorkspace(db.system);
      await db.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'gradual');
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const at = '2026-09-15T11:50:00.000Z';
        const baseUrl = 'https://community.example.com';
        const ctx = {
          connectionId,
          ingestRunId,
          config: GradualConfig.parse({ baseUrl }),
          credentials: {},
          now: () => at,
        };
        const poll = (selector: string) =>
          parseFeedRow(ctx, 'event-attendees', {
            id: 'a',
            userId: 'u',
            updatedAt: at,
            registeredAt: at,
            eventUrl: `${baseUrl}/events?${selector}`,
          });
        const hook = (selector: string) =>
          parseGradualEvent(ctx, {
            type: 'userRegistersForEvent',
            userId: 'u',
            dateOfRegistration: at,
            eventUrl: `${baseUrl}/events?${selector}`,
          });
        const old = hook('eventId=A');
        const campaign = hook('id=B&utm_source=mail');
        const write = (activities: typeof old.activities) =>
          ingest(tx, { connectionId, ingestRunId, activities, fragments: old.fragments });
        // Legacy hashes are opaque. Only the stored reference disambiguates them.
        expect(
          (
            await write(
              [...old.activities, ...campaign.activities].map((a, i) => ({
                ...a,
                externalId: `legacy-${i}`,
              })),
            )
          ).activityEvents,
        ).toBe(2);
        const batch = ['eventId=A', 'id=B', 'eventId=C'].flatMap((q) => poll(q)?.activities ?? []);
        expect(await write(batch)).toMatchObject({ activityEvents: 1, activityEventsSkipped: 2 });
        expect(await write(hook('eventId=C&utm_campaign=spring').activities)).toMatchObject({
          activityEvents: 0,
          activityEventsSkipped: 1,
        });
      });
    } finally {
      await db.close();
    }
  },
);
