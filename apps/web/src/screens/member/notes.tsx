import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api, unwrap } from '../../api/client.js';
import { useUpdateNote } from '../../api/notes.js';
import { useCanWrite } from '../../api/permissions.js';
import { activeWorkspace, useSession, useWorkspaceMembers } from '../../api/session.js';
import { dayMonthYear } from '../../lib/language.js';
import { mentionLabel, selectedMentionIds } from '../../lib/mention-label.js';
import { useEditForm } from '../../lib/use-edit-form.js';
import { useNoteAnchor } from '../../lib/use-note-anchor.js';
import { Confirm } from '../../ui/Confirm.js';
import { EditConflicts } from '../../ui/EditConflicts.js';
import { Field, Select, Textarea } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control } from '../../ui/primitives.js';
import { useToast } from '../../ui/Toast.js';
import { UserAvatar } from '../../ui/UserAvatar.js';
import { PanelHeader, panelAction, profileCard } from './parts.js';

type Author = { name: string; image?: string | null };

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
  useNoteAnchor(notes);
  const entries = notes.data?.pages.flatMap((page) => page.notes);
  const session = useSession();
  const workspace = activeWorkspace(session.data);
  // Only resolve people in the active workspace. Viewers cannot list teammates.
  const needsRoster =
    composing ||
    entries?.length === 0 ||
    entries?.some(
      ({ createdBy }) =>
        createdBy.type === 'user' &&
        createdBy.id !== null &&
        createdBy.id !== session.data?.user?.id,
    );
  const people = useWorkspaceMembers(canWrite && needsRoster ? workspace?.id : undefined);
  const authorOf = (createdBy: { type: string; id: string | null }): Author => {
    if (createdBy.type === 'operator') return { name: `${createdBy.id ?? 'Operator'} (terminal)` };
    if (createdBy.type === 'user') {
      const self = session.data?.user;
      if (self && createdBy.id === self.id)
        return { name: self.name.trim() || 'You', image: self.image ?? null };
      const person = people.data?.find((m) => m.userId === createdBy.id)?.user;
      // The roster has no photo digest. Request only the protected, same-origin
      // photo for a known teammate. Never use a provider URL from the roster.
      if (person && person.id === createdBy.id)
        return {
          name: person.name?.trim() || 'Team member',
          image: `/auth/avatar/${encodeURIComponent(person.id)}`,
        };
      return { name: 'Team member' };
    }
    return {
      name:
        createdBy.type === 'import'
          ? 'Import'
          : createdBy.type === 'system'
            ? 'Datum'
            : 'Integration',
    };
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
      toast({ message: 'Saved' });
      setComposing(false);
      setBody('');
      setMentions([]);
      setRequestId(crypto.randomUUID());
      await client.invalidateQueries({ queryKey: key });
    },
  });
  return (
    <section className={`${profileCard} flex flex-col gap-3`}>
      <PanelHeader
        title={entries ? `Notes · ${entries.length}${notes.hasNextPage ? '+' : ''}` : 'Notes'}
      >
        {canWrite && (
          <button
            type="button"
            className={panelAction}
            onClick={() => {
              setComposing(true);
              requestAnimationFrame(() => composer.current?.focus());
            }}
          >
            + Add note
          </button>
        )}
      </PanelHeader>
      {canWrite && (composing || entries?.length === 0) && (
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
            {add.isPending ? 'Saving…' : 'Save note'}
          </Control>
        </form>
      )}
      {notes.isPending && <p className="text-base text-muted">Loading notes…</p>}
      {notes.isError && (
        <LoadError what="notes" reason={notes.error.message} onRetry={() => void notes.refetch()} />
      )}
      {!canWrite && entries?.length === 0 && <p className="text-cell text-muted">No notes yet.</p>}
      {entries?.map((note) => (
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
  author: Author;
  own: boolean;
  onChanged: () => Promise<unknown>;
}) {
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
      id={`note-${note.id}`}
      className="min-w-0 [&+article]:border-t [&+article]:border-rule [&+article]:pt-3.5"
    >
      <header className="mb-2 flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <UserAvatar size={28} user={author} />
        <div className="min-w-[min(100%,8rem)] flex-1">
          <div
            className="text-cell font-semibold text-ink [overflow-wrap:anywhere]"
            data-testid="note-author"
          >
            {author.name}
          </div>
          <div className="flex flex-wrap gap-x-1 text-fine text-muted">
            <time className="whitespace-nowrap" dateTime={note.createdAt}>
              {dayMonthYear(note.createdAt)}
            </time>
            {note.editedAt && <span title={note.editedAt}>· edited</span>}
          </div>
        </div>
        {own && !editing && (
          <div className="ml-auto flex gap-3">
            <button
              type="button"
              className="min-h-7 text-fine text-muted hover:text-ink hover:underline"
              onClick={() => {
                setEditing(true);
              }}
            >
              Edit
            </button>
            <button
              type="button"
              className="min-h-7 text-fine text-muted hover:text-ink hover:underline"
              onClick={() => setDeleting(true)}
            >
              Delete
            </button>
          </div>
        )}
      </header>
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
      ) : (
        <p className="whitespace-pre-wrap text-cell leading-5 text-ink [overflow-wrap:anywhere]">
          {note.body}
        </p>
      )}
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
