import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, unwrap } from '../client.js';
import { SEGMENT_DERIVED_TOUCHES, TAG_TOUCHES } from './keys.js';
import { BULK_CHUNK } from './members.js';
import { invalidate } from './shared.js';

/** Screen-specific batches report progress without changing the other member tables. */
export function useMemberSelectionAction() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      ids: string[];
      target: string;
      kind: 'tag' | 'segment';
      remove?: boolean;
      progress: (done: number) => void;
    }) => {
      let changed = 0;
      let processed = 0;
      for (let offset = 0; offset < input.ids.length; offset += BULK_CHUNK) {
        const member_ids = input.ids.slice(offset, offset + BULK_CHUNK);
        try {
          if (input.kind === 'tag')
            changed += unwrap(
              await api.POST('/v1/tags/{id}/members', {
                params: { path: { id: input.target } },
                body: { member_ids, ...(input.remove ? { remove: true } : {}) },
              }),
            ).changed;
          else
            changed += unwrap(
              await api.POST('/v1/segments/{id}/members', {
                params: { path: { id: input.target } },
                body: { member_ids },
              }),
            ).added;
        } catch (error) {
          const action = input.kind === 'segment' ? 'Added' : input.remove ? 'Untagged' : 'Tagged';
          throw new Error(
            `${processed > 0 ? `${action} ${changed.toLocaleString('en-GB')} of ${input.ids.length.toLocaleString('en-GB')}. ` : ''}${error instanceof Error ? error.message : String(error)}`,
          );
        }
        processed += member_ids.length;
        input.progress(processed);
      }
      return { changed, unchanged: input.ids.length - changed };
    },
    onSettled: () =>
      invalidate(client, [
        ...TAG_TOUCHES,
        ...SEGMENT_DERIVED_TOUCHES,
        ['segment'],
        ['segments'],
        ['segment-history'],
      ]),
  });
}
export function useSendMemberCards() {
  return useMutation({
    mutationFn: async ({
      ids,
      connectionId,
      email,
    }: {
      ids: string[];
      connectionId: string;
      email: string;
    }) => {
      let sent = 0;
      let forbidden = false;
      const reasons: string[] = [];
      const skipped: string[] = [];
      for (const id of ids) {
        try {
          const result = unwrap(
            await api.POST('/v1/members/{id}/send-card', {
              params: { path: { id } },
              body: { connection_id: connectionId, user_email: email },
            }),
          );
          if (result.sent) sent += 1;
          else {
            skipped.push(id);
            reasons.push(result.reason ?? 'Card was not sent');
          }
        } catch (error) {
          skipped.push(id);
          reasons.push(error instanceof Error ? error.message : String(error));
          if (error && typeof error === 'object' && 'code' in error && error.code === 'FORBIDDEN')
            forbidden = true;
        }
      }
      return { sent, skipped, forbidden, reasons: [...new Set(reasons)] };
    },
  });
}
