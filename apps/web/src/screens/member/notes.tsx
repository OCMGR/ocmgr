import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { WorkspaceMember } from '../../api/auth.js';
import { api, unwrap } from '../../api/client.js';
import { useCanWrite } from '../../api/permissions.js';
import { activeWorkspace, useSession, useWorkspaceMembers } from '../../api/session.js';
import { dayMonthYear } from '../../lib/language.js';
import { Confirm } from '../../ui/Confirm.js';
import { Control } from '../../ui/primitives.js';
import { useToast } from '../../ui/Toast.js';
import { railHeading, railSection, textAction } from './parts.js';

// Edits resolve mentions from the text alone. Insert the same address shown in
// the picker when a teammate has no usable display name.
function mentionLabel(person: WorkspaceMember) {
  const name = person.user?.name;
  return name?.trim() ? name : person.user?.email;
}

export function MemberNotes({
  targetType,
  targetId,
  composeRequest,
}: {
  composeRequest: number;
  targetType: 'member' | 'segment' | 'organisation';
  targetId: string;
}) {
  const canWrite = useCanWrite();
  const client = useQueryClient();
  const toast = useToast();
  const composer = useRef<HTMLTextAreaElement>(null);
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    if (composeRequest > 0) {
      setComposing(true);
      requestAnimationFrame(() => composer.current?.focus());
    }
  }, [composeRequest]);
  const key = ['notes', targetType, targetId];
  const notes = useInfiniteQuery({
    queryKey: key,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/notes', {
          params: {
            query: { targetType, targetId, limit: 25, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
  /*
   * Who wrote a note, by name (ADR 0036, decision 10). The row already carries
   * its actor — `{type: 'user', id}` for a person signed in — and the people of
   * this workspace are one read the Members settings page already makes. A
   * person who has since left the workspace, or an integration, keeps the
   * generic word; nothing here guesses.
   */
  const session = useSession();
  const people = useWorkspaceMembers(
    activeWorkspace(session.data)?.role === 'owner' ? activeWorkspace(session.data)?.id : undefined,
  );
  const authorOf = (createdBy: { type: string; id: string | null }): string => {
    if (createdBy.type === 'operator') return `${createdBy.id ?? 'Operator'} (terminal)`;
    if (createdBy.type === 'user' && createdBy.id !== null) {
      const person = (people.data ?? []).find(
        (m) => m.userId === createdBy.id || m.user?.id === createdBy.id,
      );
      const name = person?.user?.name?.trim();
      if (name) return name;
    }
    return (
      (
        {
          user: 'Team member',
          api: 'Integration',
          import: 'Import',
          system: 'Datum',
        } as Record<string, string>
      )[createdBy.type] ?? 'Integration'
    );
  };
  const [body, setBody] = useState('');
  const [mentions, setMentions] = useState<{ id: string; label: string }[]>([]);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const add = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/v1/notes', {
          body: {
            targetType,
            targetId,
            body,
            requestId,
            mentions: mentions.filter((m) => body.includes(`@${m.label}`)).map((m) => m.id),
          },
        }),
      ),
    onSuccess: async () => {
      toast({ message: 'Saved' });
      setComposing(false);
      setBody('');
      setMentions([]);
      setRequestId(crypto.randomUUID());
      await client.invalidateQueries({ queryKey: key });
    },
  });
  return (
    <section className={railSection}>
      <header className="flex items-center justify-between">
        <h2 className={railHeading}>
          Notes{notes.data ? ` · ${notes.data.pages.flatMap((p) => p.notes).length}` : ''}
        </h2>
        {canWrite && (
          <button
            type="button"
            className={textAction}
            onClick={() => {
              setComposing(true);
              requestAnimationFrame(() => composer.current?.focus());
            }}
          >
            + Add note
          </button>
        )}
      </header>
      {canWrite && (composing || notes.data?.pages[0]?.notes.length === 0) && (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (body.trim() && !add.isPending) add.mutate();
          }}
        >
          <label className="flex flex-col gap-1 text-fine text-muted">
            Add a note
            <textarea
              ref={composer}
              value={body}
              required
              maxLength={8192}
              rows={3}
              disabled={add.isPending}
              className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink"
              onChange={(e) => {
                setBody(e.target.value);
                setRequestId(crypto.randomUUID());
              }}
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-fine text-muted">
            Mention a teammate
            <select
              aria-label="Mention a teammate"
              disabled={add.isPending}
              value=""
              className="w-full min-w-0 rounded-control border border-rule bg-ground px-2 py-1 text-ink"
              onChange={(event) => {
                const person = (people.data ?? []).find(
                  (p) => (p.userId ?? p.user?.id) === event.target.value,
                );
                const id = person?.userId ?? person?.user?.id;
                const label = person && mentionLabel(person);
                if (!id || !label) return;
                setBody((value) => `${value}${value ? ' ' : ''}@${label} `);
                setMentions((value) => [...value.filter((m) => m.id !== id), { id, label }]);
                setRequestId(crypto.randomUUID());
              }}
            >
              <option value="">Choose a workspace member…</option>
              {(people.data ?? []).map((person) => (
                <option
                  key={person.userId ?? person.user?.id}
                  value={person.userId ?? person.user?.id}
                >
                  {mentionLabel(person)}
                </option>
              ))}
            </select>
          </label>
          {add.isError && (
            <p role="alert" className="text-base text-ink">
              {add.error.message}
            </p>
          )}
          <Control className="self-end" type="submit" disabled={!body.trim() || add.isPending}>
            {add.isPending ? 'Saving…' : 'Save note'}
          </Control>
        </form>
      )}
      {notes.isPending && <p className="text-base text-muted">Loading notes…</p>}
      {notes.isError && (
        <p role="alert" className="text-base text-ink">
          {notes.error.message}
        </p>
      )}
      {notes.data?.pages
        .flatMap((page) => page.notes)
        .map((note) => (
          <NoteCard
            key={note.id}
            note={note}
            author={authorOf(note.createdBy)}
            own={
              canWrite &&
              note.createdBy.type === 'user' &&
              note.createdBy.id === session.data?.user?.id
            }
            onChanged={() => client.invalidateQueries({ queryKey: key })}
          />
        ))}
      {notes.hasNextPage && (
        <Control disabled={notes.isFetchingNextPage} onClick={() => void notes.fetchNextPage()}>
          Older notes
        </Control>
      )}
    </section>
  );
}

function NoteCard({
  note,
  author,
  own,
  onChanged,
}: {
  note: {
    id: string;
    body: string | null;
    createdAt: string;
    editedAt?: string | null;
    createdBy: { type: string; id: string | null };
  };
  author: string;
  own: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [body, setBody] = useState(note.body ?? '');
  const save = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.PATCH('/v1/notes/{note_id}', {
          params: { path: { note_id: note.id } },
          body: { body },
        }),
      ),
    onSuccess: async () => {
      setEditing(false);
      await onChanged();
    },
  });
  const remove = useMutation({
    mutationFn: async () =>
      unwrap(await api.DELETE('/v1/notes/{note_id}', { params: { path: { note_id: note.id } } })),
    onSuccess: async () => {
      setDeleting(false);
      await onChanged();
    },
  });
  return (
    <article id={`note-${note.id}`} className="border-b border-rule pb-3">
      {editing ? (
        <form
          className="surface-enter flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <textarea
            aria-label="Edit note"
            disabled={save.isPending}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            maxLength={8192}
            rows={3}
            className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink"
          />
          <div className="flex justify-end gap-2">
            <Control disabled={save.isPending} onClick={() => setEditing(false)}>
              Cancel
            </Control>
            <Control type="submit" disabled={!body.trim() || save.isPending}>
              Save note
            </Control>
          </div>
        </form>
      ) : (
        <p className="whitespace-pre-wrap break-words text-fine text-ink">{note.body}</p>
      )}
      <div className="mt-1 flex items-center gap-2 text-fine text-muted">
        <time dateTime={note.createdAt}>{dayMonthYear(note.createdAt)}</time> ·{' '}
        <span title={note.createdBy.id ?? undefined} data-testid="note-author">
          {author}
        </span>
        {note.editedAt && <span title={note.editedAt}>· edited</span>}
        {own && !editing && (
          <>
            <Control
              variant="ghost"
              onClick={() => {
                setBody(note.body ?? '');
                setEditing(true);
              }}
            >
              Edit
            </Control>
            <Control variant="ghost" onClick={() => setDeleting(true)}>
              Delete
            </Control>
          </>
        )}
      </div>
      {(save.error || remove.error) && (
        <p role="alert">{save.error?.message ?? remove.error?.message}</p>
      )}
      {deleting && (
        <Confirm
          title="Delete this note?"
          action="Delete note"
          busy={remove.isPending}
          onClose={() => setDeleting(false)}
          onConfirm={() => remove.mutate()}
        >
          The note will disappear from this page. Its history is retained.
        </Confirm>
      )}
    </article>
  );
}
