/** Opt-in signed delivery through a disposable Outpost instance and the built web UI. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import {
  drainSignals,
  enrolActivities,
  evaluateOutcomes,
  openAttention,
  recoverAttention,
} from '@ocmgr/engine';
import { createOutpostClient, type EventsClient, recordEvent } from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { apiHarness } from './harness.js';
import { liveStack, NEW_OUTPOST, waitFor } from './outpost-live-stack.js';

it.runIf(process.env.OCMGR_OUTCOMES_LIVE === '1')(
  'verifies signed corrections, outcomes, shared alerts and their Outbox receipts',
  async () => {
    const { checkOutcomes } = await import('../../web/scripts/outcomes-live.js');
    let client: EventsClient;
    const h = await apiHarness({
      auth: true,
      webRoot: join(import.meta.dirname, '../../web/dist'),
      eventsClient: () => client,
    });
    const stack = liveStack(),
      ws = h.workspaceId,
      dir = mkdtempSync(join(tmpdir(), 'datum-outcomes-'));
    const secrets = new Map<string, string>();
    const received = new Map<string, Record<string, unknown>>();
    let invalid = 0;
    const receiver = createServer(async (req, res) => {
      const parts: Buffer[] = [];
      for await (const chunk of req) parts.push(chunk);
      const body = Buffer.concat(parts);
      const secret = secrets.get(req.url ?? '');
      const sig = createHmac('sha256', Buffer.from(secret?.replace(/^whsec_/, '') ?? '', 'base64'))
        .update(`${req.headers['webhook-id']}.${req.headers['webhook-timestamp']}.`)
        .update(body)
        .digest('base64');
      if (
        !secret ||
        !String(req.headers['webhook-signature'])
          .split(' ')
          .includes('v1,' + sig)
      ) {
        invalid++;
        res.writeHead(401).end();
        return;
      }
      const data = JSON.parse(body.toString());
      received.set(data.event_id, data);
      res.writeHead(200).end('accepted');
    });
    try {
      assert(h.signIn);
      const cookies = await h.signIn('outcomes@example.test', { workspaceId: ws, role: 'owner' });
      const post = async <T = unknown>(path: string, input: unknown): Promise<T> => {
        const r = await h.request('/v1/' + path, {
          cookies,
          method: 'POST',
          body: JSON.stringify(input),
        });
        assert.equal(r.status, 200, path + ' status ' + r.status);
        return (await r.json()) as T;
      };
      execFileSync('sh', [join(import.meta.dirname, 'host-reporting/certificates.sh')], {
        cwd: dir,
        stdio: 'ignore',
      });
      receiver.setSecureContext({
        cert: readFileSync(join(dir, 'leaf.pem')),
        key: readFileSync(join(dir, 'key.pem')),
      });
      await stack.prepare(h.t);
      receiver.listen(0, stack.callbackAddress());
      await once(receiver, 'listening');
      const addr = receiver.address();
      assert(addr && typeof addr !== 'string');
      Object.assign(stack.env, {
        SSL_CERT_FILE: '/receiver-ca.pem',
        LOG_BATCH_THRESHOLD_SECONDS: '1',
        TELEMETRY_DISABLED: 'true',
        OTEL_TRACES_EXPORTER: 'none',
        OTEL_LOGS_EXPORTER: 'none',
      });
      stack.migrate(NEW_OUTPOST);
      await stack.serve('allow', '', NEW_OUTPOST, [
        '-v',
        join(dir, 'cert.pem') + ':/receiver-ca.pem:ro',
      ]);
      client = createOutpostClient({ url: stack.url, apiKey: stack.apiKey });
      const settle = async (n: number) => {
        await drainSignals(h.t.db, ws, client);
        await waitFor(async () => {
          assert.equal(invalid, 0, 'Invalid signature');
          if (received.size < n) return false;
          // Advance just the worker lease between receipt polls.
          await h.t.db.tenant(ws, (tx) =>
            tx.execute(sql`update signal_deliveries set next_try=now() where state='waiting'`),
          );
          await drainSignals(h.t.db, ws, client);
          const list = await h.json<{ deliveries: { state: string }[] }>('/v1/signal-webhooks', {
            cookies,
          });
          return (
            list.deliveries.length === n && list.deliveries.every((d) => d.state === 'delivered')
          );
        });
      };
      const hooks = [];
      for (const [name, topics] of Object.entries({
        Analytics: [
          'activity.created',
          'member.merged',
          'member.split',
          'outcome.enrolled',
          'outcome.evaluated',
        ],
        Operations: ['attention.opened', 'attention.resolved'],
      })) {
        const result = await post<{ hook: { id: string }; signingSecret: string | null }>(
          'signal-webhooks',
          {
            name,
            url: `https://host.docker.internal:${addr.port}/${name}`,
            topics,
            request_key: randomUUID(),
          },
        );
        assert(result.signingSecret);
        secrets.set('/' + name, result.signingSecret);
        hooks.push(result.hook.id);
        await post('signal-webhooks/manage', { id: result.hook.id, action: 'test' });
      }
      await settle(2);
      for (const id of hooks) await post('signal-webhooks/manage', { id, action: 'enable' });
      const { tag, k, m, other } = await h.t.db.tenant(ws, async (tx) => {
        const k = await seedConnection(tx),
          m = await seedIdentity(tx, k),
          other = await seedIdentity(tx, k, { activity: 3 });
        const [tag] = await tx.insert(schema.tags).values({ name: 'Champions' }).returning();
        assert(tag);
        await tx.insert(schema.memberTags).values({ memberId: m.memberId, tagId: tag.id });
        return { tag, k, m, other };
      });
      const definition = {
        start: 'activity',
        startActivity: 'message',
        goal: 'contribution',
        hours: 24,
        audience: [{ type: 'tag', id: tag.id }],
      };
      const plan = await post<{ id: string }>('outcomes', {
        definition,
        name: 'Champion return',
        state: 'active',
        request_key: randomUUID(),
      });
      await h.t.db.tenant(ws, async (tx) => {
        const [a] = await tx
          .insert(schema.activityEvents)
          .values({
            identityId: m.id,
            connectionId: k,
            // The event must fall between plan activation and tag removal,
            // both timestamped by Postgres, even when Docker's clock differs.
            occurredAt: sql`clock_timestamp()`,
            type: 'message',
            externalId: 'first',
          })
          .returning();
        assert(a);
        await recordEvent(tx, {
          topic: 'activity.created',
          data: {
            member_id: m.memberId,
            identity_id: m.id,
            connection_id: k,
            activity_id: a.id,
            activity_at: a.occurredAt.toISOString(),
            source: 'github',
            type: 'message',
            ref: null,
          },
        });
        await tx.execute(sql`delete from member_tags where tag_id=${tag.id}`);
        await enrolActivities(tx, [a.id]);
        const cases = await tx.execute(
          sql`select id from outcome_cases where plan_id=${plan.id} and activity_id=${a.id}`,
        );
        expect(cases.rows).toHaveLength(1);
      });
      expect(await post('outcomes/preview', { definition })).toMatchObject({
        eligible: 1,
        candidates: 4,
      });
      await h.t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`update outcome_cases set started_at=now()-interval '2 days',deadline=now()-interval '1 day',next_check=now()`,
        );
        await tx.execute(
          sql`insert into activity_events(connection_id,identity_id,type,external_id,occurred_at) select connection_id,identity_id,type,'return',now()-interval '36 hours' from activity_events where identity_id=${m.id} limit 1`,
        );
        expect(await evaluateOutcomes(tx)).toBe(1);
      });
      for (const [timing, total] of [
        ['unreported', 1],
        ['before', 0],
      ] as const) {
        const response = await h.request(`/v1/outcomes/${plan.id}?measured=yes&timing=${timing}`, {
          cookies,
        });
        expect(response.status).toBe(200);
        expect(((await response.json()) as { entries: unknown[] }).entries).toHaveLength(total);
      }
      const merged = await post<{ memberId: string }>(`members/${other.memberId}/merge`, {
        other_member_id: m.memberId,
        reason: 'Test duplicate',
      });
      // The post belongs to the old profile at event time, although its
      // account now points to the merged profile, which never had the tag.
      expect(await post('outcomes/preview', { definition })).toMatchObject({ eligible: 1 });
      const split = await post<{ members: string[] }>(`members/${merged.memberId}/split`, {
        identity_id: m.id,
        reason: 'Test separate accounts',
      });
      expect(split.members).toHaveLength(2);
      await h.t.db.tenant(ws, async (tx) => {
        const issue = {
          source: 'source_connection',
          principal: 'workspace',
          service: 'slack',
          client: '',
          reason: 'access_required',
          key: 'shared',
        };
        await openAttention(tx, issue, { operation: 'one' });
        await openAttention(
          tx,
          { ...issue, key: 'private', principal: 'user:1' },
          { operation: 'two' },
        );
        await recoverAttention(tx, sql`operation='one'`);
      });
      await settle(9);
      const data = [...received.values()].filter((d) => !d.test);
      expect(data).toHaveLength(7);
      const ref = data.find((d) => d.activity_type === 'message')?.identity_ref;
      expect(ref).toEqual(expect.any(String));
      expect(data).toContainEqual(
        expect.objectContaining({ state: 'met', identity_ref: ref, plan_id: plan.id }),
      );
      expect(data).toContainEqual(
        expect.objectContaining({
          graph_revision: 2,
          moves: [expect.objectContaining({ identity_ref: ref })],
        }),
      );
      for (const raw of [m.id, m.memberId, other.memberId, 'user:1'])
        expect(JSON.stringify(data)).not.toContain(raw);
      await h.t.db.tenant(ws, async (tx) => {
        const tk = await seedConnection(tx, 'generic');
        await tx.execute(
          sql`update connections set config='{"connector":"tightknit"}' where id=${tk}`,
        );
        await tx.execute(sql`insert into provider_workflows(connection_id,external_id,name,steps)
          values(${tk},'jour_123456789012','Onboarding for new community organisers',
            '[{"id":"mile_123456789012","name":"Set up your first community event and invite the team"}]')`);
      });
      await checkOutcomes((path, init) => h.request(path, { ...init, cookies }));
    } finally {
      receiver.close();
      stack.close();
      rmSync(dir, { recursive: true, force: true });
      await h.close();
    }
  },
  300000,
);
