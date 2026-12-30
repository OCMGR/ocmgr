/**
 * A Slack channel, as somebody reading it sees it: cards that stay where they
 * were posted and say what they were last edited to.
 */
import type { MessagePost, MessagePoster, MessagePostResult, MessageRef } from '@ocmgr/core';

export interface Card {
  ts: string;
  /** Everything on it, as sent. */
  said: string;
  /** Slack has it and nobody was told: posting it again is all a worker can do. */
  lost: boolean;
}

export class FarSlack implements MessagePoster {
  readonly cards: Card[] = [];

  /**
   * `call` runs around each request: it may take a while, fail before Slack
   * has the message, or lose Slack's answer.
   */
  constructor(private readonly call: (said: string, accept: () => void) => Promise<void>) {}

  async post(post: MessagePost): Promise<MessagePostResult> {
    const card = { ts: `171.${this.cards.length + 1}`, said: JSON.stringify(post), lost: true };
    await this.call(card.said, () => {
      card.ts = `171.${this.cards.push(card)}`;
    });
    card.lost = false;
    return { channelId: post.channelId, ts: card.ts };
  }

  async update(ref: MessageRef, post: MessagePost): Promise<void> {
    const card = this.cards.find(({ ts }) => ts === ref.ts);
    if (!card) throw new Error(`No card ${ref.ts}`);
    const said = JSON.stringify(post);
    await this.call(said, () => {
      card.said = said;
    });
  }
}
