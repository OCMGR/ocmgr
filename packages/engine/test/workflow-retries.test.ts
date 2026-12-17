import { MessageDeliveryError, type MessagePoster } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createRoutingRule, runRoutingTest, sendMemberCard } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('outward workflow retries', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const member = await run(async (tx) => seedIdentity(tx, await seedConnection(tx)));
    return { ws, run, member };
  }

  it.each(['ratelimited', 'timeout', 'http_503'])(
    'can retry a transient Slack %s with the same event after cooldown',
    async (code) => {
      const { run, member } = await fixture();
      const destination = await run((tx) => seedConnection(tx, 'slack'));
      const event = await run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: member.memberId, sources: [] },
        }),
      );
      const input = {
        event_id: event.id,
        memberId: member.memberId,
        connectionId: destination,
        channelId: 'CGENERAL',
        idempotency_key: 'retry-after-rate-limit',
      };
      let calls = 0;
      let healthy = false;
      const poster: MessagePoster = {
        openDirectMessage: async () => 'DGENERAL',
        update: async () => {},
        post: async () => {
          calls++;
          if (!healthy) throw new MessageDeliveryError(code, code, true);
          return { channelId: 'CGENERAL', ts: '1710000000.000001' };
        },
      };
      const at = new Date();
      const options = {
        run,
        actor: { type: 'user' as const, id: 'reviewer' },
        posterFor: async () => ({ poster }),
        now: () => at,
      };
      const first = await sendMemberCard(input, options);
      expect(first.sent).toBe(false);
      healthy = true;
      await expect(sendMemberCard(input, options)).rejects.toThrow(/just shared/);
      expect(calls).toBe(1);
      const second = await sendMemberCard(input, {
        ...options,
        now: () => new Date(at.getTime() + 600_000),
      });
      expect({ sent: second.sent, calls }).toEqual({ sent: true, calls: 2 });
      expect((await sendMemberCard(input, options)).replayed).toBe(true);
      expect(calls).toBe(2);
    },
  );

  it.each([true, false])(
    'routing test retries transient outcomes and retains terminal ones (retryable=%s)',
    async (retryable) => {
      const { run } = await fixture();
      const destination = await run((tx) => seedConnection(tx, 'slack'));
      const rule = await run((tx) =>
        createRoutingRule(tx, {
          name: 'Test',
          source: 'github',
          destinationConnectionId: destination,
          destinationChannelId: 'CGENERAL',
          checkDestination: async () => ({
            connector: 'slack',
            scopes: ['chat:write'],
            hasChatWrite: true,
            hasImWrite: false,
            joinChannels: false,
          }),
        }),
      );
      let calls = 0;
      const poster: MessagePoster = {
        update: async () => {},
        post: async () => {
          calls++;
          if (calls === 1)
            throw new MessageDeliveryError(
              retryable ? 'ratelimited' : 'missing_scope',
              'failure',
              retryable,
            );
          return { channelId: 'CGENERAL', ts: '1710000000.000001' };
        },
      };
      const runtime = {
        actor: { type: 'user' as const, id: 'reviewer' },
        idempotency_key: 'routing',
        connectorFor: () => undefined,
        posterFor: async () => ({ poster }),
      };
      expect((await runRoutingTest(run, { rule: rule.id }, runtime)).sent).toBe(false);
      if (retryable)
        await expect(runRoutingTest(run, { rule: rule.id }, runtime)).rejects.toThrow(/just sent/);
      await run((tx) =>
        tx
          .update(schema.routingRules)
          .set({ lastTestAt: new Date(0) })
          .where(eq(schema.routingRules.id, rule.id)),
      );
      const recovered = await runRoutingTest(run, { rule: rule.id }, runtime);
      expect(recovered.sent).toBe(retryable);
      expect(calls).toBe(retryable ? 2 : 1);
      expect((await runRoutingTest(run, { rule: rule.id }, runtime)).replayed).toBe(true);
    },
  );

  it.each(['missing_scope', 'channel_not_found'])(
    'records terminal member-card failure %s',
    async (code) => {
      const { run, member } = await fixture();
      const destination = await run((tx) => seedConnection(tx, 'slack'));
      let calls = 0;
      const poster: MessagePoster = {
        update: async () => {},
        post: async () => {
          calls++;
          throw new MessageDeliveryError(code, code, false);
        },
      };
      const options = { run, posterFor: async () => ({ poster }) };
      const input = {
        memberId: member.memberId,
        connectionId: destination,
        channelId: 'CGENERAL',
        idempotency_key: 'terminal',
      };
      expect((await sendMemberCard(input, options)).sent).toBe(false);
      expect(await sendMemberCard(input, options)).toMatchObject({ sent: false, replayed: true });
      expect(calls).toBe(1);
    },
  );

  it.each([
    ['Welcome', '  Welcome  '],
    [undefined, '  '],
    ['  ', undefined],
  ])('normalizes member-card notes %s and %s before hashing', async (note, equivalent) => {
    const { run, member } = await fixture();
    const destination = await run((tx) => seedConnection(tx, 'slack'));
    const input = {
      memberId: member.memberId,
      connectionId: destination,
      channelId: 'CGENERAL',
      idempotency_key: 'normalized-note',
      ...(note === undefined ? {} : { note }),
    };
    const poster: MessagePoster = {
      openDirectMessage: async () => 'DGENERAL',
      update: async () => {},
      post: async () => ({ channelId: 'CGENERAL', ts: '1710000000.000001' }),
    };
    const options = {
      run,
      actor: { type: 'user' as const, id: 'reviewer' },
      posterFor: async () => ({ poster }),
    };
    expect((await sendMemberCard(input, options)).sent).toBe(true);
    const replay = await sendMemberCard({ ...input, note: equivalent ?? '' }, options);
    expect(replay.replayed).toBe(true);
    expect(replay.input_differed).toBeUndefined();
    expect((await sendMemberCard({ ...input, note: 'Different' }, options)).input_differed).toBe(
      true,
    );
  });
});
