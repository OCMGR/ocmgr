import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useUpdateNote } from '../api/notes.js';
import { useCanWrite } from '../api/permissions.js';
import { activeWorkspace, useSession, useWorkspaceMembers } from '../api/session.js';
import { mentionLabel, selectedMentionIds } from '../lib/mention-label.js';
import { ago } from '../lib/since.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { useNoteAnchor } from '../lib/use-note-anchor.js';
import { Confirm } from '../ui/Confirm.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, Select, Textarea } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { LoadError } from '../ui/LoadError.js';
import { Control } from '../ui/primitives.js';
import { Skeleton } from '../ui/Skeleton.js';
import { useToast } from '../ui/Toast.js';

export function Notes({
  targetType,
  targetId,
  compact = false,
  compose = 0,
  allNotes,
}: {
  targetType: 'member' | 'segment' | 'organisation';
  targetId: string;
  compact?: boolean;
  compose?: number;
  allNotes?: { open: boolean; show: () => void };
}) {
  const [composing, setComposing] = useState(!compact);
  const composer = useRef<HTMLTextAreaElement>(null);
  const toast = useToast();
  useEffect(() => {
    if (compose > 0) setComposing(true);
  }, [compose]);
  useEffect(() => {
    if (compact && (composing || compose > 0)) composer.current?.focus();
  }, [compact, composing, compose]);
  const canWrite = useCanWrite();
  const client = useQueryClient();
  const key = ['notes', targetType, targetId, compact ? 3 : 25];
  const notes = useInfiniteQuery({
    queryKey: key,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/notes', {
          params: {
            query: {
              targetType,
              targetId,
              limit: compact ? 3 : 25,
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
  useNoteAnchor(notes, allNotes);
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
      const name = person?.user?.name?.trim() || person?.user?.email;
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
            mentions: selectedMentionIds(body, mentions, people.data),
          },
        }),
      ),
    onSuccess: async () => {
      setBody('');
      setMentions([]);
      if (compact) setComposing(false);
      toast({ message: 'Note added' });
      setRequestId(crypto.randomUUID());
      await client.invalidateQueries({ queryKey: ['notes', targetType, targetId] });
    },
  });
  return (
    <section
      className={
        compact
          ? 'flex flex-col gap-3 border-b border-rule px-6 py-6'
          : 'flex flex-col gap-3 rounded-panel border border-rule p-4'
      }
    >
      <div className="flex items-center justify-between">
        <h2
          className={
            compact ? 'text-base font-semibold text-ink' : 'text-nav font-semibold text-ink'
          }
        >
          {compact
            ? `Notes · ${notes.data?.pages[0]?.notes.length ?? '—'}${notes.hasNextPage ? '+' : ''}`
            : 'Notes'}
        </h2>
        {canWrite && compact && targetType !== 'organisation' && (
          <button
            type="button"
            className="text-base text-accent-text"
            onClick={() => setComposing(true)}
          >
            Add
          </button>
        )}
      </div>
      {notes.isPending &&
        (compact ? (
          <div aria-label="Loading notes" role="status" className="space-y-3">
            {['a', 'b'].map((id) => (
              <Skeleton key={id} className="h-16" />
            ))}
          </div>
        ) : (
          <p className="text-base text-muted">Loading notes…</p>
        ))}
      {notes.isError && (
        <LoadError what="notes" reason={notes.error.message} onRetry={() => void notes.refetch()} />
      )}
      {notes.data?.pages[0]?.notes.length === 0 && (
        <p className="text-base text-muted">No notes yet.</p>
      )}
      {notes.data?.pages
        .flatMap((page) => page.notes)
        .map((note) => (
          <NoteCard
            key={note.id}
            compact={compact}
            anchorActive={!allNotes?.open}
            note={note}
            author={authorOf(note.createdBy)}
            own={
              canWrite &&
              note.createdBy.type === 'user' &&
              note.createdBy.id === session.data?.user?.id
            }
            onChanged={() =>
              client.invalidateQueries({ queryKey: ['notes', targetType, targetId] })
            }
          />
        ))}
      {notes.hasNextPage &&
        (compact ? (
          allNotes && (
            <button
              type="button"
              onClick={allNotes.show}
              className="text-base font-semibold text-accent-text hover:underline"
            >
              All notes
            </button>
          )
        ) : (
          <Control disabled={notes.isFetchingNextPage} onClick={() => void notes.fetchNextPage()}>
            Older notes
          </Control>
        ))}
      {canWrite && composing && (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (body.trim() && !add.isPending) add.mutate();
          }}
        >
          <Field label="Add a note">
            <Textarea
              ref={composer}
              value={body}
              required
              maxLength={8192}
              disabled={add.isPending}
              onChange={(e) => {
                setBody(e.target.value);
                setRequestId(crypto.randomUUID());
              }}
            />
          </Field>
          <Field label="Mention a teammate">
            <Select
              disabled={add.isPending}
              value=""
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
            </Select>
          </Field>
          <ErrorLine>{add.error?.message}</ErrorLine>
          <Control className="self-end" type="submit" disabled={!body.trim() || add.isPending}>
            {add.isPending ? 'Saving…' : 'Add note'}
          </Control>
        </form>
      )}
    </section>
  );
}

function NoteCard({
  note,
  author,
  own,
  onChanged,
  compact = false,
  anchorActive,
}: {
  note: {
    id: string;
    body: string | null;
    createdAt: string;
    editedAt?: string | null;
    createdBy: { type: string; id: string | null };
  };
  compact?: boolean;
  anchorActive: boolean;
  author: string;
  own: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const form = useEditForm(editing ? note.id : '', { body: note.body ?? '' });
  const { value: body, setValue: setBody } = form.field('body');
  const save = useUpdateNote(note.id, body, { body: note.body ?? null }, () => {
    setEditing(false);
    void onChanged();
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
    <article
      id={anchorActive ? `note-${note.id}` : undefined}
      className="border-b border-rule pb-3"
    >
      {editing ? (
        <form
          className="surface-enter flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Textarea
            aria-label="Edit note"
            disabled={save.isPending}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            maxLength={8192}
          />
          <div className="flex justify-end gap-2">
            <EditConflicts
              conflicts={form.conflicts}
              labels={{ body: 'Note' }}
              disabled={save.isPending}
              reset={form.resetConflicts}
              overwrite
            />
            <Control disabled={save.isPending} onClick={() => setEditing(false)}>
              Cancel
            </Control>
            <Control type="submit" disabled={!body.trim() || save.isPending}>
              Save note
            </Control>
          </div>
        </form>
      ) : compact ? (
        <button
          type="button"
          aria-expanded={expanded}
          className={`w-full whitespace-pre-wrap break-words text-left text-cell text-ink ${expanded ? '' : 'line-clamp-4'}`}
          onClick={() => setExpanded(!expanded)}
        >
          {note.body}
        </button>
      ) : (
        <p className="whitespace-pre-wrap break-words text-base text-ink">{note.body}</p>
      )}
      <div className="mt-1 flex items-center gap-2 text-fine text-muted">
        <time dateTime={note.createdAt}>{ago(note.createdAt)}</time> ·{' '}
        <span title={note.createdBy.id ?? undefined} data-testid="note-author">
          {author}
        </span>
        {note.editedAt && <span title={note.editedAt}>· edited</span>}
        {own && !editing && (
          <>
            <Control
              variant="ghost"
              onClick={() => {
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
        <ErrorLine>{save.error?.message ?? remove.error?.message}</ErrorLine>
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
