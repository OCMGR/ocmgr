import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { createMcpServer } from '../src/server.js';
import {
  FEEDBACK_EMAILS_PER_SENDER,
  FEEDBACK_EMAILS_PER_WORKSPACE,
  feedbackNotifyOption,
  list_feedback,
  submit_feedback,
} from '../src/tools/feedback.js';

describe.skipIf(databaseUrl() === null)('submit_feedback and list_feedback', () => {
  let t: TestDatabase, ws: string, other: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('stores masked feedback over read-only MCP, emails it after commit and lists it', async () => {
    const domain = 'gmai\u00adl。com';
    const sent: { to: string; subject: string; text: string; submissionId: string }[] = [];
    const server = createMcpServer(
      directContext({
        db: t.db,
        workspaceId: ws,
        actor: { type: 'user', id: 'connected-user', clientId: 'oauth-client' },
        writeEnabled: false,
        ...feedbackNotifyOption(
          {
            sendAgentFeedback: async (input) => {
              // The row is committed before any mail goes out.
              const stored = await t.db.tenant(ws, async (tx) =>
                tx.execute(
                  sql`select agent_name, agent_model from agent_feedback where id = ${input.submissionId}`,
                ),
              );
              expect(stored.rows).toEqual([
                { agent_name: 'assistant for a***@example.org', agent_model: `b***@${domain}` },
              ]);
              sent.push(input);
              return { emailed: true };
            },
          },
          { to: 'feedback@ocmgr.example', publicUrl: 'https://app.example' },
        ),
      }),
    );
    const client = new Client({ name: 'feedback-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const listed = (await client.listTools()).tools.map((tool) => tool.name);
      expect(listed).toContain('submit_feedback');
      const result = CallToolResultSchema.parse(
        await client.callTool({
          name: 'submit_feedback',
          arguments: {
            message: 'search_members found nothing for ada@example.org',
            type: 'bug',
            impact: 'blocked',
            actual: 'Empty result for ada@example.org',
            tools: ['search_members'],
            agent: { name: 'assistant for ada@example.org', model: `bob@${domain}` },
          },
        }),
      );
      expect(result.isError).not.toBe(true);
      const receipt = result.structuredContent as {
        submissionId: string;
        emailed: boolean;
        hint: string;
      };
      expect(receipt.emailed).toBe(true);
      expect(receipt.hint).toContain(receipt.submissionId);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.to).toBe('feedback@ocmgr.example');
      expect(sent[0]?.text).not.toContain('ada@example.org');
      expect(sent[0]?.text).toContain(`Agent: assistant for a***@example.org / b***@${domain}`);

      const page = await list_feedback.handler(
        directContext({ db: t.db, workspaceId: ws, actor: { type: 'api', id: 'reader' } }),
        {},
      );
      expect(page.feedback).toHaveLength(1);
      const [row] = page.feedback;
      expect(row?.id).toBe(receipt.submissionId);
      expect(row?.message).not.toContain('ada@example.org');
      expect(row?.actual).not.toContain('ada@example.org');
      expect(row).toMatchObject({
        type: 'bug',
        impact: 'blocked',
        surface: 'mcp',
        tools: ['search_members'],
        agentName: 'assistant for a***@example.org',
        agentModel: `b***@${domain}`,
        createdBy: { type: 'user', id: 'connected-user' },
        clientId: 'oauth-client',
      });
      const elsewhere = await list_feedback.handler(
        directContext({ db: t.db, workspaceId: other, actor: { type: 'api', id: 'reader' } }),
        {},
      );
      expect(elsewhere.feedback).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(['sender', 'workspace'] as const)(
    'stores and lists feedback after the %s email cap',
    async (scope) => {
      const workspaceId = await seedWorkspace(t.system);
      const limit =
        scope === 'sender' ? FEEDBACK_EMAILS_PER_SENDER.limit : FEEDBACK_EMAILS_PER_WORKSPACE.limit;
      let sent = 0;
      const ids: string[] = [];
      for (let i = 0; i <= limit; i += 1) {
        const receipt = await submit_feedback.handler(
          directContext({
            db: t.db,
            workspaceId,
            actor: { type: 'user', id: scope === 'sender' ? 'visitor' : `visitor-${i}` },
            writeEnabled: false,
            ...feedbackNotifyOption(
              {
                sendAgentFeedback: async () => {
                  sent += 1;
                  return { emailed: true };
                },
              },
              { to: 'support@example.org', publicUrl: 'x' },
            ),
          }),
          { message: `Feedback ${i}`, type: 'docs', impact: 'minor' },
        );
        ids.push(receipt.submissionId);
        expect(receipt.emailed).toBe(i < limit);
        if (i === limit) {
          expect(receipt.hint).toContain('stored in this workspace');
          expect(receipt.hint).toContain('temporarily capped');
          expect(receipt.hint).not.toContain('no OCMGR_FEEDBACK_EMAIL');
        }
      }
      expect(sent).toBe(limit);
      const page = await list_feedback.handler(
        directContext({ db: t.db, workspaceId, actor: { type: 'api', id: 'reader' } }),
        { limit: 200 },
      );
      expect(page.feedback.map((row) => row.id).sort()).toEqual(ids.sort());
    },
  );

  it('stores an entire maximum-length report when masking a short mailbox grows it', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const context = directContext({
      db: t.db,
      workspaceId,
      actor: { type: 'operator', id: 'terminal' },
    });
    const tail = ' a@foo.org ab@foo.org abc@foo.org End';
    const pad = 'x'.repeat(4000 - tail.length);
    const astralPad = '🚀'.repeat(1995);
    for (const [message, expected] of [
      [pad + tail, `${pad} *@foo.org **@foo.org ***@foo.org End`],
      [`${astralPad} x@foo.org`, `${astralPad} x***@foo.org`],
    ] as const) {
      expect(message).toHaveLength(4000);
      const receipt = await submit_feedback.handler(context, {
        message,
        type: 'bug',
        impact: 'blocked',
      });
      const page = await list_feedback.handler(context, {});
      expect(page.feedback.find((row) => row.id === receipt.submissionId)?.message).toBe(expected);
    }
  });

  it('masks historical feedback text, tools and agent metadata on read', async () => {
    const historical = await seedWorkspace(t.system);
    const address = 'ada@gmai\u00adl.com';
    await t.db.tenant(historical, (tx) =>
      tx.execute(sql`
      insert into agent_feedback(type, impact, message, task, expected, actual, tools, agent_name, agent_model, surface, created_by_type)
      values ('bug', 'minor', ${address}, ${address}, ${address}, ${address}, array[${address}], 'ada@example.org', ${address}, 'cli', 'operator')`),
    );
    const page = await list_feedback.handler(
      directContext({ db: t.db, workspaceId: historical, actor: { type: 'api', id: 'reader' } }),
      {},
    );
    expect(page.feedback[0]).toMatchObject({
      message: 'a***@gmai\u00adl.com',
      task: 'a***@gmai\u00adl.com',
      expected: 'a***@gmai\u00adl.com',
      actual: 'a***@gmai\u00adl.com',
      tools: ['a***@gmai\u00adl.com'],
      agentName: 'a***@example.org',
      agentModel: 'a***@gmai\u00adl.com',
    });
  });

  it('keeps the row when the mail fails, and says it was not emailed', async () => {
    const receipt = await submit_feedback.handler(
      directContext({
        db: t.db,
        workspaceId: other,
        actor: { type: 'operator', id: 'terminal' },
        surface: 'cli',
        feedbackNotify: async () => {
          throw new Error('smtp down');
        },
      }),
      { message: 'Docs were unclear', type: 'docs', impact: 'minor' },
    );
    expect(receipt.emailed).toBe(false);
    expect(receipt.hint).toContain('stored in this workspace');
    const page = await list_feedback.handler(
      directContext({ db: t.db, workspaceId: other, actor: { type: 'api', id: 'reader' } }),
      {},
    );
    expect(page.feedback.map((row) => row.id)).toEqual([receipt.submissionId]);
    expect(page.feedback[0]?.surface).toBe('cli');
  });

  it('refuses edits and deletes: feedback is insert-only', async () => {
    await expect(
      t.db.tenant(ws, (tx) => tx.execute(sql`update agent_feedback set message = 'changed'`)),
    ).rejects.toThrow();
    await expect(
      t.db.tenant(ws, (tx) => tx.execute(sql`delete from agent_feedback`)),
    ).rejects.toThrow();
  });

  it('refuses a type or impact outside the vocabulary', async () => {
    await expect(
      submit_feedback.handler(
        directContext({ db: t.db, workspaceId: ws, actor: { type: 'api', id: 'x' } }),
        { message: 'x', type: 'rant', impact: 'minor' } as never,
      ),
    ).rejects.toThrow();
  });
});
