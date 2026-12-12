import type { ActivityEvent, ConnectorContext } from '@ocmgr/core';
import { z } from 'zod';
import { CircleChatAccess } from './chat-access.js';
import {
  CircleHttpError,
  CircleOptionalScopeError,
  CircleScopeRefusal,
  circleRecordGone,
} from './client.js';
import type { CircleConfig } from './config.js';
import {
  id,
  identity,
  optionalId,
  optionalRow,
  optionalTimestamp,
  type Row,
  row,
} from './parse.js';

type Ctx = ConnectorContext<CircleConfig>;
const refused = (message: string) => new CircleScopeRefusal(message, 'chat-selection');
const Messages = z.object({
  has_previous_page: z.boolean(),
  records: z.array(z.record(z.string(), z.unknown())).max(101),
});
export interface ChatBatch {
  records: Row[];
  threads: Array<{ threadId: string; rootId: string }>;
  nextReference: string | null;
  warnings: string[];
}

const visible = (record: Row) => record.in_review !== true && record.deleted_at == null;

/** Every bounded content read proves the selected room again; nothing enumerates an inbox. */
export class CircleChat extends CircleChatAccess {
  private async bound(): Promise<string> {
    if (!this.ctx.config.chatEnabled || !this.ctx.config.chatAccessCheck)
      throw new Error('Circle chat collection is not enabled for a selected space.');
    this.api.requireBudget(this.ctx.config.chatAccessCheck.threadId ? 7 : 6);
    const result = await this.binding().catch((error: unknown) => {
      // The space, room or check thread proves the binding on every read. If it
      // has gone, no read in this room can be proved, so this is not one record.
      if (
        error instanceof CircleHttpError &&
        !(error instanceof CircleOptionalScopeError) &&
        circleRecordGone(error)
      )
        throw new CircleOptionalScopeError(error, 'chat-selection');
      throw error;
    });
    if (result.status !== 'verified')
      throw refused(
        'Circle chat collection refused: selected room/community/space binding is missing or mismatched.',
      );
    return this.access();
  }

  async messages(reference?: string): Promise<ChatBatch> {
    const token = await this.bound();
    const parsed = Messages.safeParse(await this.api.chatMessages(token, reference));
    if (!parsed.success) throw new Error('Circle returned invalid chat pagination metadata.');
    const { records, has_previous_page: more } = parsed.data;
    if (records.length > this.ctx.config.pageSize + 1)
      throw new Error('Circle exceeded the selected chat page size.');
    const ids = records.map((record) => id(record.id));
    if (new Set(ids).size !== ids.length)
      throw new Error('Circle repeated chat message IDs on one page.');
    for (const record of records) this.room(record);
    // The reference record may be included again. Only older records advance a
    // backwards walk; newer records wait for the next daily reconciliation.
    const older = reference
      ? records.filter((record) => Number(id(record.id)) < Number(reference))
      : records;
    const first = older.reduce<string | null>((value, record) => {
      const key = id(record.id);
      return value === null || Number(key) < Number(value) ? key : value;
    }, null);
    if (more && first === null)
      throw new Error('Circle chat pagination did not advance; restart the reconciliation.');
    const warnings: string[] = [];
    const threads = new Map<string, { threadId: string; rootId: string }>();
    for (const record of older) {
      const threadId = optionalId(record.chat_thread_id);
      const rootId =
        record.parent_message_id === null ? id(record.id) : optionalId(record.parent_message_id);
      if (threadId && rootId && visible(record)) {
        const previous = threads.get(threadId);
        if (previous && previous.rootId !== rootId)
          throw new Error('Circle returned contradictory chat thread roots.');
        threads.set(threadId, { threadId, rootId });
      } else if (Number(record.replies_count) > 0 || record.parent_message_id != null) {
        warnings.push('Circle omitted a usable chat thread reference; reply coverage is partial.');
      }
    }
    return {
      // A message moderated away is not a record to import, nor one with no usable identity.
      records: older.filter((record) => record.parent_message_id === null && visible(record)),
      threads: [...threads.values()],
      nextReference: more ? first : null,
      warnings: [...new Set(warnings)],
    };
  }

  async thread(threadId: string, rootId: string): Promise<ChatBatch> {
    const token = await this.bound();
    const thread = row(await this.api.chatThread(token, threadId));
    const parent = row(thread.parent_message),
      room = row(thread.chat_room);
    if (
      id(thread.id) !== threadId ||
      id(parent.id) !== rootId ||
      parent.parent_message_id !== null ||
      optionalId(parent.chat_thread_id) !== threadId ||
      room.kind !== 'group_chat' ||
      room.lesson != null ||
      optionalId(optionalRow(room.embedded_space)?.id) !== this.ctx.config.chatAccessCheck?.spaceId
    )
      throw refused('Circle returned a chat thread outside the selected space or root.');
    this.room(parent);
    if (!Array.isArray(thread.replies) || thread.replies.length > 1000)
      throw new Error('Circle returned invalid or excessive chat thread replies.');
    const replies = thread.replies.map(row);
    const seen = new Set<string>([rootId]);
    for (const reply of replies) {
      this.room(reply);
      const key = id(reply.id);
      if (
        seen.has(key) ||
        optionalId(reply.parent_message_id) !== rootId ||
        optionalId(reply.chat_thread_id) !== threadId
      )
        throw refused('Circle returned a reply outside the selected chat thread.');
      seen.add(key);
    }
    const count = parent.replies_count;
    const complete =
      typeof count === 'number' &&
      Number.isSafeInteger(count) &&
      count >= 0 &&
      count === replies.length;
    return {
      records: visible(parent) ? [parent, ...replies.filter(visible)] : [],
      threads: [],
      nextReference: null,
      warnings: complete
        ? []
        : [
            'Circle returns a bounded thread reply snapshot without a documented reply-pagination endpoint. Reply coverage is partial or unknown.',
          ],
    };
  }
  private room(record: Row): void {
    if (record.chat_room_uuid !== this.ctx.config.chatAccessCheck?.roomUuid)
      throw refused('Circle returned a message from another chat room.');
  }
}

/** Source IDs, time and reply relationships only; no text, previews, reactions or sender profile. */
export function chatActivity(ctx: Ctx, record: Row, userId: string): ActivityEvent | null {
  const selected = ctx.config.chatAccessCheck;
  if (!ctx.config.chatEnabled || !selected || record.chat_room_uuid !== selected.roomUuid)
    throw new Error('Circle chat activity is outside the selected room.');
  const messageId = optionalId(record.id),
    occurredAt = optionalTimestamp(record.sent_at);
  const parentId =
    record.parent_message_id === null ? undefined : optionalId(record.parent_message_id);
  if (
    !messageId ||
    !occurredAt ||
    Date.parse(occurredAt) > Date.parse(ctx.now()) ||
    record.in_review === true ||
    record.deleted_at != null ||
    (record.parent_message_id !== null && !parentId)
  )
    return null;
  const contentKey = `chat-message:${messageId}`;
  return {
    source: 'circle',
    connectionId: ctx.connectionId,
    externalId: `${ctx.config.communityId}:${contentKey}`,
    identityExternalId: identity(ctx, userId),
    type: parentId ? 'reply' : 'message',
    occurredAt,
    payload: {
      spaceId: selected.spaceId,
      roomUuid: selected.roomUuid,
      messageId,
      ...(parentId ? { parentMessageId: parentId } : {}),
      thread_ref: `circle:chat:${parentId ?? messageId}`,
    },
    context: {
      version: 1,
      contentKey,
      visibility: 'restricted',
      ...(parentId
        ? { response: { kind: 'reply' as const, targetContentKey: `chat-message:${parentId}` } }
        : {}),
    },
  };
}
