import { type InfiniteData, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type Json200, unwrap } from './client.js';
import { useSessionScope } from './screen-request.js';

export function useUpdateNote(id: string, body: string, saved: () => void) {
  const client = useQueryClient();
  const current = useSessionScope();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.PATCH('/v1/notes/{note_id}', {
          params: { path: { note_id: id } },
          body: { body },
        }),
      ),
    onSuccess: (updated) => {
      if (!current()) return;
      client.setQueriesData<InfiniteData<Json200<'list_notes'>>>(
        { queryKey: ['notes'] },
        (data) =>
          data && {
            ...data,
            pages: data.pages.map((page) => ({
              ...page,
              notes: page.notes.map((note) =>
                note.id === id
                  ? { ...note, body: updated.body === undefined ? body : updated.body }
                  : note,
              ),
            })),
          },
      );
      saved();
    },
  });
}
