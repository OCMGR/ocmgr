import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api, unwrap } from '../../api/client.js';
import { localInstant } from '../../lib/since.js';
import { Field, TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { Control } from '../../ui/primitives.js';

/** "Conference talk" as the stored type `conference_talk`; empty when it has no letters to use. */
function typeKey(typed: string) {
  const key = typed.trim();
  if (/^[a-z][a-z0-9_]{0,79}$/.test(key)) return key;
  return key
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+|_+$/g, '');
}

export function AddActivity({ memberId }: { memberId: string }) {
  const [open, setOpen] = useState(false);
  // Empty, with "talk" as the hint: a pre-filled value is one nobody chose.
  const [type, setType] = useState('');
  const [title, setTitle] = useState('');
  const [ref, setRef] = useState('');
  const [date, setDate] = useState('');
  const occurredAt = localInstant(date);
  const invalidDate = !!date && !occurredAt;
  // A failed response may follow an accepted push: retry its exact payload.
  const submission = useRef<{ draft: string; id: string; occurredAt: string } | null>(null);
  const [receipt, setReceipt] = useState(false);
  const client = useQueryClient();
  const rereads = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => rereads.current.forEach(clearTimeout), []);
  function clearDraft() {
    setOpen(false);
    setType('');
    setTitle('');
    setRef('');
    setDate('');
    submission.current = null;
  }
  const mutation = useMutation({
    mutationFn: async (body: {
      member_id: string;
      id: string;
      type: string;
      title: string;
      ref?: string;
      occurred_at: string;
    }) => {
      return unwrap(
        await api.POST('/v1/sources/{id}/push', {
          params: { path: { id: 'manual' } },
          // The body is the payload: the route binds it as `payload`, so
          // wrapping it would create a nested payload the manual schema
          // refuses.
          body,
        }),
      );
    },
    onSuccess: async () => {
      clearDraft();
      setReceipt(true);
      const reread = () =>
        Promise.all([
          client.invalidateQueries({ queryKey: ['activity-feed'] }),
          // The daily calendar and key facts count the same events.
          client.invalidateQueries({ queryKey: ['activity', memberId] }),
          client.invalidateQueries({ queryKey: ['member', memberId] }),
          client.invalidateQueries({ queryKey: ['connections'] }),
        ]);
      // The push is processed after it is accepted, so the first read can miss it.
      rereads.current.forEach(clearTimeout);
      rereads.current = [2000, 5000, 15000].map((wait) => setTimeout(() => void reread(), wait));
      await reread();
    },
  });
  return (
    <div className="space-y-2">
      <Control
        disabled={mutation.isPending}
        onClick={() => {
          setOpen(!open);
          setReceipt(false);
        }}
      >
        + Add activity
      </Control>
      {receipt && (
        <p role="status" className="text-fine text-muted">
          Activity accepted. It will appear when processing finishes.
        </p>
      )}
      {open && (
        <form
          className="flex flex-wrap items-end gap-2 rounded-panel border border-rule p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (invalidDate || !typeKey(type)) return;
            const draft = JSON.stringify([memberId, type, title, ref, date]);
            if (submission.current?.draft !== draft) {
              submission.current = {
                draft,
                id: crypto.randomUUID(),
                occurredAt: occurredAt ?? new Date().toISOString(),
              };
            }
            mutation.mutate({
              member_id: memberId,
              id: submission.current.id,
              type: typeKey(type),
              title,
              ...(ref ? { ref } : {}),
              occurred_at: submission.current.occurredAt,
            });
          }}
        >
          <Field label="Type">
            <TextInput
              disabled={mutation.isPending}
              aria-label="Activity type"
              required
              maxLength={80}
              value={type}
              placeholder="talk"
              onChange={(e) => setType(e.target.value)}
            />
          </Field>
          <Field label="Title">
            <TextInput
              disabled={mutation.isPending}
              aria-label="Activity title"
              required
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </Field>
          <Field label="Reference">
            <TextInput
              disabled={mutation.isPending}
              aria-label="Activity reference"
              type="url"
              value={ref}
              onChange={(e) => setRef(e.target.value)}
            />
          </Field>
          <Field label="Date">
            <TextInput
              disabled={mutation.isPending}
              aria-label="Activity date"
              aria-invalid={invalidDate}
              type="datetime-local"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          </Field>
          <Control
            type="submit"
            disabled={!typeKey(type) || !title.trim() || invalidDate || mutation.isPending}
          >
            Add activity
          </Control>
          <Control
            disabled={mutation.isPending}
            onClick={() => {
              clearDraft();
              mutation.reset();
            }}
          >
            Cancel
          </Control>
          <ErrorLine>
            {invalidDate
              ? 'Choose a valid local date and time.'
              : type.trim() && !typeKey(type)
                ? 'Use a type that has a letter from A to Z.'
                : mutation.error?.message}
          </ErrorLine>
        </form>
      )}
    </div>
  );
}
