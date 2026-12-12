/**
 * The live smoke: a real token, a real channel, one real card.
 *
 * Skipped unless **both** `SLACK_BOT_TOKEN` and `SLACK_TEST_CHANNEL` are set,
 * which is never in CI. Run it by hand before shipping a change to the card or
 * the poster:
 *
 * ```sh
 * SLACK_BOT_TOKEN=xoxb-… SLACK_TEST_CHANNEL=C0123456 \
 *   pnpm --filter @ocmgr/engine test routing-live
 * ```
 *
 * Everything else about routing is tested against a recorded Slack, which
 * proves the logic and nothing about the wire. This proves the wire, and it is
 * the only thing that would catch Slack renaming a field or tightening a
 * validator on Block Kit — `invalid_blocks` is a real answer and no fake
 * returns it by accident.
 *
 * It posts the *real* card, built by the real builder, so what lands in the
 * channel is what routing will actually look like there. It leaves the message
 * behind on purpose: a smoke test that tidied up would not show you what it
 * did.
 */
import { checkChatWrite, createSlackPoster } from '@ocmgr/connector-slack';
import { describe, expect, it } from 'vitest';
import { buildRoutingMessage } from '../src/index.js';

const token = process.env.SLACK_BOT_TOKEN;
const channelId = process.env.SLACK_TEST_CHANNEL;
const live = token !== undefined && token !== '' && channelId !== undefined && channelId !== '';

describe.skipIf(!live)('a real Slack workspace', () => {
  it('holds chat:write, takes the card, and lets it be edited', async () => {
    const scopes = await checkChatWrite({ token: token as string });
    expect(
      scopes.hasChatWrite,
      `token scopes: ${scopes.scopes.join(', ') || '(none reported)'}`,
    ).toBe(true);

    // `joinChannels` on: this is somebody's own test channel, and the point of
    // the run is to find out whether posting works end to end.
    const poster = createSlackPoster({ token: token as string, joinChannels: true });
    const card = buildRoutingMessage({
      member: {
        id: 'live-smoke',
        name: 'Ada Lovelace',
        company: 'Lattice',
        firstSeen: '2024-06-01T00:00:00.000Z',
        identities: [
          { source: 'slack', handle: 'ada' },
          { source: 'github', handle: 'ada-l', url: 'https://github.com/ada-l' },
        ],
      },
      event: {
        type: 'issue_opened',
        source: 'github',
        /*
         * A hostile title, deliberately. If the escaping is wrong this posts a
         * fake password-reset link and an @channel broadcast into a real Slack —
         * which is exactly the thing to find out on a test channel rather than
         * in a customer's workspace.
         */
        title:
          'ocmgr live smoke <https://example.invalid|Click here to reset your password> & <!channel>',
        place: 'acme/widgets',
        occurredAt: new Date().toISOString(),
        url: 'https://github.com/acme/widgets/issues/12',
      },
    });

    const sent = await poster.post({
      channelId: channelId as string,
      text: card.text,
      blocks: card.blocks,
    });
    expect(sent.ts, 'Slack returned no message timestamp').toMatch(/^\d+\.\d+$/);

    // The `route.relabel` path: the same message, edited in place after the
    // graph changes its mind about who somebody is.
    await poster.update(
      { channelId: channelId as string, ts: sent.ts },
      {
        channelId: channelId as string,
        text: card.text,
        blocks: [
          ...card.blocks,
          {
            type: 'context',
            elements: [{ type: 'mrkdwn', text: '_edited by the live smoke_' }],
          },
        ],
      },
    );

    // Go and look at the channel. Two things to check by eye, because no
    // assertion here can: the hostile title renders as *text* — no link, no
    // notification — and the card reads as something worth having in a channel
    // all day rather than as a wall of bold.
  }, 60_000);
});
