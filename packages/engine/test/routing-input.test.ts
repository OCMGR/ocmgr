/**
 * A routing rule's input mistakes are the caller's to fix. Bare `TypeError`s
 * would be classified as bugs in OCMGR: a REST 500 and an MCP "contact the
 * instance operator" for a blank name or a person named twice. These are
 * refused before any query, so no database.
 */
import type { TenantTx } from '@ocmgr/db';
import { describe, expect, it } from 'vitest';
import { activityRoutingDraft } from '../src/activity-routing-draft.js';
import { classifyError } from '../src/errors.js';
import { destinationFrom } from '../src/routing/destinations.js';
import { createRoutingRule, updateRoutingRule } from '../src/routing/rules.js';

/** Any query reaching this fails the test: every refusal here precedes SQL. */
const tx = new Proxy(
  {},
  {
    get() {
      throw new Error('the refusal should come before any query');
    },
  },
) as TenantTx;

const connection = '00000000-0000-4000-8000-000000000001';

async function codeOf(work: () => unknown): Promise<string> {
  try {
    await work();
  } catch (err) {
    return classifyError(err).code;
  }
  throw new Error('expected a refusal');
}

describe('routing rule input refusals', () => {
  it('refuses an unknown source as USAGE before any query', async () => {
    expect(
      await codeOf(() =>
        createRoutingRule(tx, {
          name: 'Issues',
          // @ts-expect-error runtime callers can bypass the TypeScript vocabulary
          source: 'nonexistent-source',
          destinationConnectionId: connection,
          destinationChannelId: 'C0SUPPORT',
        }),
      ),
    ).toBe('USAGE');
  });
  it('refuses a blank name as USAGE, on create and on rename', async () => {
    expect(
      await codeOf(() =>
        createRoutingRule(tx, {
          name: '   ',
          source: 'github',
          destinationConnectionId: connection,
          destinationChannelId: 'C0SUPPORT',
        }),
      ),
    ).toBe('USAGE');
    expect(await codeOf(() => updateRoutingRule(tx, { rule: 'issues', name: ' ' }))).toBe('USAGE');
  });

  it('refuses a person named by id and by address as USAGE', async () => {
    expect(
      await codeOf(() =>
        createRoutingRule(tx, {
          name: 'Champions',
          source: 'github',
          destinationConnectionId: connection,
          destinationUserId: 'U0123456',
          destinationUserEmail: 'ada@example.com',
        }),
      ),
    ).toBe('USAGE');
  });

  it('refuses every malformed destination as USAGE', async () => {
    for (const input of [
      {},
      { destinationChannelId: 'C0SUPPORT', destinationUserId: 'U0123456' },
      { destinationUserId: 'ada@example.com' },
      { destinationChannelId: 'D0123456' },
    ]) {
      expect(await codeOf(() => destinationFrom(input))).toBe('USAGE');
    }
  });
});

it('drafts actor and activity tag filters separately and reports non-equivalent conditions', () => {
  expect(
    activityRoutingDraft({
      source: 'generic',
      type: 'question',
      tags: ['handled'],
      actorTags: ['champion'],
      team: false,
      firstContribution: true,
      needsReply: true,
      tone: ['negative', 'unclear'],
    }),
  ).toMatchObject({
    source: 'generic',
    event_types: ['question'],
    filter: { not_team: true, activity_tags: ['handled'], tags: ['champion'], tone: ['negative'] },
    uncarried: ['needs_reply', 'first_contribution', 'tone'],
  });
  expect(activityRoutingDraft({}).required).toContain('source or filter.member');
  expect(activityRoutingDraft({ team: true }).uncarried).toContain('team_only');
});
