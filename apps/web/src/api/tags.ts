/**
 * Tags (ADR 0023), as TanStack Query hooks over the generated client.
 *
 * A tag is the community's own label on a person — "champion", "speaker",
 * "at risk". It is an opinion, never evidence: the matcher does not read it.
 * The list route carries `memberCount` on every row, so the screen is one
 * request; creating a name that already exists returns the existing tag, and
 * deleting one archives it (every member loses it, the row keeps its id) rather
 * than removing it, which is what lets audit rows that name it still resolve.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type Json200, type Json201, unwrap } from './client.js';
import { TAG_TOUCHES } from './queries/keys.js';

export type TagList = Json200<'list_tags'>;
export type TagRow = TagList['tags'][number];
export type CreatedTag = Json201<'create_tag'>;
export type DeletedTag = Json200<'delete_tag'>;

// The list is exported by queries/index.ts beside the tagging mutations, so
// the filter builder and this screen read one cache; re-exported for callers
// that think of tags as a screen rather than a query.
export { useAllTags, useTags } from './queries.js';

export interface CreateTagInput {
  name: string;
  description?: string;
  entityTypes?: string[];
}

export function useCreateTag() {
  const client = useQueryClient();
  return useMutation<CreatedTag, Error, CreateTagInput>({
    mutationFn: async (input) =>
      unwrap(
        await api.POST('/v1/tags', {
          body: {
            name: input.name,
            ...(input.description !== undefined && input.description !== ''
              ? { description: input.description }
              : {}),
            ...(input.entityTypes !== undefined && input.entityTypes.length > 0
              ? { entity_types: input.entityTypes }
              : {}),
          },
        }),
      ),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['tags'] });
    },
  });
}

export function useDeleteTag() {
  const client = useQueryClient();
  return useMutation<DeletedTag, Error, { id: string }>({
    mutationFn: async ({ id }) =>
      unwrap(await api.POST('/v1/tags/{id}/delete', { params: { path: { id } }, body: {} })),
    onSuccess: () => {
      // An archived tag leaves every member and organisation it was on, and
      // every segment whose filter named it is re-evaluated with it.
      for (const key of TAG_TOUCHES) void client.invalidateQueries({ queryKey: key });
    },
  });
}
