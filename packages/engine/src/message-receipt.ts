import { createHash } from 'node:crypto';

// Slack timestamps are unique only within their conversation.
export function messageReceiptKey(connection: string, channel: string, message: string) {
  return createHash('sha256')
    .update(JSON.stringify([connection, channel, message]))
    .digest('hex');
}
