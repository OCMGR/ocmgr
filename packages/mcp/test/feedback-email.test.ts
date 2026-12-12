import { type FeedbackRecord, feedbackEmailText } from '@ocmgr/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FEEDBACK_EMAILS_PER_SENDER,
  FEEDBACK_EMAILS_PER_WORKSPACE,
  feedbackNotifier,
  list_feedback,
  submit_feedback,
} from '../src/tools/feedback.js';

afterEach(() => vi.restoreAllMocks());

describe('feedback email', () => {
  const record: FeedbackRecord = {
    id: '00000000-0000-4000-8000-000000000001',
    type: 'feature_request',
    impact: 'worked_around',
    message: 'No way to page list_activity backwards\nsecond line',
    task: 'Read last week',
    expected: null,
    actual: null,
    tools: ['list_activity'],
    agentName: 'claude-code',
    agentModel: null,
    surface: 'mcp',
    createdBy: { type: 'user', id: 'user-1' },
    clientId: 'client-1',
    createdAt: '2026-11-24T00:00:00.000Z',
  };

  it('names the workspace, the submission and the reader command', () => {
    const { subject, text } = feedbackEmailText(record, {
      workspaceId: 'ws-1',
      publicUrl: 'https://app.example',
    });
    expect(subject).toBe(
      'Datum feedback: feature request (worked around) No way to page list_activity backwards',
    );
    expect(text).toContain('Submission: 00000000-0000-4000-8000-000000000001');
    expect(text).toContain('Workspace: ws-1');
    expect(text).toContain('Agent: claude-code');
    expect(text).toContain('ocmgr feedback list --workspace ws-1');
  });

  it('is store-only without an address or a mailer, and never throws', async () => {
    const mailer = {
      sendAgentFeedback: async () => {
        throw new Error('smtp down');
      },
    };
    expect(feedbackNotifier(mailer, { to: undefined, publicUrl: 'x' })).toBeUndefined();
    expect(feedbackNotifier(mailer, { to: '  ', publicUrl: 'x' })).toBeUndefined();
    expect(feedbackNotifier(undefined, { to: 'a@b.example', publicUrl: 'x' })).toBeUndefined();
    const notify = feedbackNotifier(mailer, { to: 'a@b.example', publicUrl: 'x' });
    await expect(notify?.(record, 'ws-1')).resolves.toBe(false);
  });

  it('names the signed-in sender and replies to them, but only for a user', async () => {
    const sent: { text: string; replyTo?: string | undefined }[] = [];
    const looked: [string, string][] = [];
    const mailer = {
      sendAgentFeedback: async (input: { text: string; replyTo?: string | undefined }) => {
        sent.push(input);
        return { emailed: true };
      },
    };
    const notify = feedbackNotifier(mailer, {
      to: 'support@ocmgr.example',
      publicUrl: 'https://app.example',
      sender: async (userId, workspaceId) => {
        looked.push([userId, workspaceId]);
        return { name: 'Ada\nLovelace', email: 'ada@customer.example' };
      },
    });
    await expect(notify?.(record, 'ws-1')).resolves.toBe(true);
    expect(looked).toEqual([['user-1', 'ws-1']]);
    expect(sent[0]?.replyTo).toBe('ada@customer.example');
    expect(sent[0]?.text).toContain('From: Ada Lovelace <ada@customer.example>');

    // An API key has nobody behind it to reply to.
    await notify?.({ ...record, createdBy: { type: 'api', id: 'key-1' } }, 'ws-1');
    expect(looked).toHaveLength(1);
    expect(sent[1]?.replyTo).toBeUndefined();
    expect(sent[1]?.text).not.toContain('From:');

    // A lookup that fails still sends the feedback, without a reply address.
    const failing = feedbackNotifier(mailer, {
      to: 'support@ocmgr.example',
      publicUrl: 'https://app.example',
      sender: async () => {
        throw new Error('auth db down');
      },
    });
    await expect(failing?.(record, 'ws-1')).resolves.toBe(true);
    expect(sent[2]?.replyTo).toBeUndefined();
  });

  it('bounds each sender across notifier instances and isolates other senders and workspaces', async () => {
    // Read scope is enough to submit feedback, and on a live demo anybody with
    // a mailbox has read scope: one caller must not drive the shared SMTP.
    let sent = 0;
    const mailer = {
      sendAgentFeedback: async () => {
        sent += 1;
        return { emailed: true };
      },
    };
    const notify = feedbackNotifier(mailer, { to: 'support@ocmgr.example', publicUrl: 'x' });
    const visitor = { ...record, createdBy: { type: 'user' as const, id: 'visitor-cap' } };
    const results: boolean[] = [];
    for (let i = 0; i < FEEDBACK_EMAILS_PER_SENDER.limit + 5; i += 1)
      results.push((await notify?.(visitor, 'ws-cap')) ?? false);
    expect(sent).toBe(FEEDBACK_EMAILS_PER_SENDER.limit);
    expect(results.filter(Boolean)).toHaveLength(FEEDBACK_EMAILS_PER_SENDER.limit);
    expect(results.at(-1)).toBe(false);

    // A notifier is built per request; the bound must survive that.
    const again = feedbackNotifier(mailer, { to: 'support@ocmgr.example', publicUrl: 'x' });
    await expect(again?.(visitor, 'ws-cap')).resolves.toBe(false);
    expect(sent).toBe(FEEDBACK_EMAILS_PER_SENDER.limit);

    // Another sender, or the same person in another workspace, has their own.
    await expect(
      notify?.({ ...visitor, createdBy: { type: 'user', id: 'visitor-other' } }, 'ws-cap'),
    ).resolves.toBe(true);
    await expect(notify?.(visitor, 'ws-cap-2')).resolves.toBe(true);
    expect(sent).toBe(FEEDBACK_EMAILS_PER_SENDER.limit + 2);
  });

  it('shares the workspace cap across concurrent callers and newly built notifiers', async () => {
    const sendAgentFeedback = vi.fn(async () => ({ emailed: true }));
    const sender = vi.fn(async () => undefined);
    const results = await Promise.all(
      Array.from({ length: FEEDBACK_EMAILS_PER_WORKSPACE.limit + 5 }, (_, i) => {
        const notify = feedbackNotifier(
          { sendAgentFeedback },
          { to: 'support@example.org', publicUrl: 'x', sender },
        );
        return notify?.(
          { ...record, createdBy: { type: 'user', id: `visitor-${i}` } },
          'ws-concurrent',
        );
      }),
    );
    expect(results.filter(Boolean)).toHaveLength(100);
    expect(results.slice(100)).toEqual(Array(5).fill(false));
    expect(sendAgentFeedback).toHaveBeenCalledTimes(100);
    expect(sender).toHaveBeenCalledTimes(100);
    const notify = feedbackNotifier(
      { sendAgentFeedback },
      { to: 'support@example.org', publicUrl: 'x' },
    );
    await expect(notify?.(record, 'ws-concurrent-other')).resolves.toBe(true);
  });

  it('does not spend workspace budget on requests refused by the sender cap', async () => {
    const sendAgentFeedback = vi.fn(async () => ({ emailed: true }));
    const notify = feedbackNotifier(
      { sendAgentFeedback },
      { to: 'support@example.org', publicUrl: 'x' },
    );
    for (let i = 0; i < 110; i += 1) await notify?.(record, 'ws-denials');
    expect(sendAgentFeedback).toHaveBeenCalledTimes(10);
    for (let i = 0; i < 90; i += 1) {
      await expect(
        notify?.({ ...record, createdBy: { type: 'user', id: `fresh-${i}` } }, 'ws-denials'),
      ).resolves.toBe(true);
    }
    await expect(
      notify?.({ ...record, createdBy: { type: 'user', id: 'one-too-many' } }, 'ws-denials'),
    ).resolves.toBe(false);
    expect(sendAgentFeedback).toHaveBeenCalledTimes(100);
  });

  it.each(['sender', 'workspace'] as const)(
    'resets the %s budget at exactly one hour',
    async (scope) => {
      const start = scope === 'sender' ? 2_000_000_000_000 : 3_000_000_000_000;
      const clock = vi.spyOn(performance, 'now').mockReturnValue(start);
      const sendAgentFeedback = vi.fn(async () => ({ emailed: true }));
      const notify = feedbackNotifier(
        { sendAgentFeedback },
        { to: 'support@example.org', publicUrl: 'x' },
      );
      const workspace = `ws-expiry-${scope}`;
      const limit = scope === 'sender' ? 10 : 100;
      for (let i = 0; i < limit; i += 1) {
        const submission =
          scope === 'sender'
            ? record
            : { ...record, createdBy: { type: 'user', id: `expiry-${i}` } };
        await expect(notify?.(submission, workspace)).resolves.toBe(true);
      }
      clock.mockReturnValue(start + FEEDBACK_EMAILS_PER_SENDER.intervalMs - 1);
      await expect(notify?.(record, workspace)).resolves.toBe(false);
      clock.mockReturnValue(start + FEEDBACK_EMAILS_PER_SENDER.intervalMs);
      await expect(notify?.(record, workspace)).resolves.toBe(true);
      expect(sendAgentFeedback).toHaveBeenCalledTimes(limit + 1);
    },
  );

  it.each(['throw', 'false'] as const)('counts failed mail attempts (%s)', async (failure) => {
    const sendAgentFeedback = vi.fn(async () => {
      if (failure === 'throw') throw new Error('smtp down');
      return { emailed: false };
    });
    const notify = feedbackNotifier(
      { sendAgentFeedback },
      { to: 'support@example.org', publicUrl: 'x' },
    );
    for (let i = 0; i < 11; i += 1) {
      await expect(notify?.(record, `ws-failure-${failure}`)).resolves.toBe(false);
    }
    expect(sendAgentFeedback).toHaveBeenCalledTimes(10);
    for (let i = 0; i < 95; i += 1) {
      await expect(
        notify?.(
          { ...record, createdBy: { type: 'api', id: `failure-${i}` } },
          `ws-failure-${failure}`,
        ),
      ).resolves.toBe(false);
    }
    expect(sendAgentFeedback).toHaveBeenCalledTimes(100);
  });

  it('needs only read access and is never refused as a write', () => {
    expect(submit_feedback.write).toBe(false);
    expect(submit_feedback.adminOnly).not.toBe(true);
    expect(list_feedback.annotations.readOnlyHint).toBe(true);
  });
});
