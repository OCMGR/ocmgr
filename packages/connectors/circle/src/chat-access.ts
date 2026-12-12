import { CircleScopeRefusal } from './client.js';
import { CircleHeadless } from './headless.js';
import { optionalId, optionalRow, requireCommunity, row } from './parse.js';

/** IDs are the user's selection; every other output is a fixed discriminator or boolean. */
export interface CircleChatAccessResult {
  spaceId: string;
  roomUuid: string;
  status: 'verified' | 'unsupported' | 'mismatch';
  roomMatches: boolean;
  communityMatches: boolean;
  spaceMatches: boolean;
  embedded: boolean;
  groupChat: boolean;
  threadId?: string;
  threadMatches?: boolean;
  bindingSource?: 'thread';
}

/**
 * Room-metadata readiness check; never calls a message-list or inbox endpoint.
 * Circle's conceptual model documents bindings omitted from the current
 * Headless operation schema. Absence must stay explicitly unsupported.
 */
export class CircleChatAccess extends CircleHeadless {
  async check(): Promise<CircleChatAccessResult> {
    return this.binding();
  }

  protected async binding(): Promise<CircleChatAccessResult> {
    const selected = this.ctx.config.chatAccessCheck;
    if (!selected) throw new Error('Select one Circle chat space and room for the access check.');
    this.api.requireBudget(selected.threadId ? 6 : 5);
    const token = await this.access();
    const space = row(await this.api.headlessGet(`spaces/${selected.spaceId}`, token));
    requireCommunity(this.ctx, space.community_id, 'chat-selection');
    if (optionalId(space.id) !== selected.spaceId || space.space_type !== 'chat')
      throw new CircleScopeRefusal(
        'Selected Circle space is not the expected chat space.',
        'chat-selection',
      );
    const response = row(await this.api.headlessGet(`messages/${selected.roomUuid}`, token));
    const room = row(response.chat_room);
    // The response can include previews. Never return or retain them, even if
    // the room proves to be a community space. No message-list endpoint is called.
    const checks = {
      roomMatches: room.uuid === selected.roomUuid,
      communityMatches: optionalId(room.community_id) === this.ctx.config.communityId,
      spaceMatches: room.parent_type === 'Space' && optionalId(room.parent_id) === selected.spaceId,
      embedded: room.is_embedded === true,
      groupChat: room.chat_room_kind === 'group_chat',
    };
    const missing = [
      'uuid',
      'community_id',
      'is_embedded',
      'parent_type',
      'parent_id',
      'chat_room_kind',
    ].some((field) => room[field] === undefined);
    // The documented thread-detail schema has embedded_space even where the
    // room-detail schema omits its parent. Use only an explicitly selected
    // thread, and never let it override contradictory room evidence.
    if (missing && selected.threadId) {
      const contradicted = [
        ['uuid', checks.roomMatches],
        ['chat_room_kind', checks.groupChat],
        ['community_id', checks.communityMatches],
        ['parent_type', room.parent_type === 'Space'],
        ['parent_id', optionalId(room.parent_id) === selected.spaceId],
        ['is_embedded', checks.embedded],
      ].some(([field, matches]) => room[String(field)] !== undefined && !matches);
      if (contradicted)
        return {
          spaceId: selected.spaceId,
          roomUuid: selected.roomUuid,
          status: 'mismatch',
          ...checks,
        };
      // UUID and group kind must be independently present on the room itself.
      if (checks.roomMatches && checks.groupChat) {
        const thread = row(await this.api.headlessGet(`chat_threads/${selected.threadId}`, token));
        const parent = optionalRow(thread.parent_message);
        const threadRoom = optionalRow(thread.chat_room);
        const embeddedSpace = optionalRow(threadRoom?.embedded_space);
        const threadChecks = {
          threadMatches: optionalId(thread.id) === selected.threadId,
          roomMatches: parent?.chat_room_uuid === selected.roomUuid,
          spaceMatches: optionalId(embeddedSpace?.id) === selected.spaceId,
          groupChat: threadRoom?.kind === 'group_chat',
          embedded: !!embeddedSpace && threadRoom?.lesson == null,
          // Community comes from the independently authenticated space lookup.
          communityMatches: optionalId(embeddedSpace?.id) === selected.spaceId,
        };
        const incomplete =
          thread.id === undefined ||
          parent?.chat_room_uuid === undefined ||
          threadRoom?.kind === undefined ||
          threadRoom?.embedded_space === undefined ||
          (!!embeddedSpace && embeddedSpace.id === undefined);
        return {
          spaceId: selected.spaceId,
          roomUuid: selected.roomUuid,
          threadId: selected.threadId,
          bindingSource: 'thread',
          status: incomplete
            ? 'unsupported'
            : Object.values(threadChecks).every(Boolean)
              ? 'verified'
              : 'mismatch',
          ...threadChecks,
        };
      }
    }
    return {
      spaceId: selected.spaceId,
      roomUuid: selected.roomUuid,
      status: missing
        ? 'unsupported'
        : Object.values(checks).every(Boolean)
          ? 'verified'
          : 'mismatch',
      ...checks,
    };
  }
}
