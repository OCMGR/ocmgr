import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, unwrap } from '../../api/client.js';
import { Control } from '../../ui/primitives.js';

export function AddActivity({ memberId }: { memberId: string }) {
  const [open, setOpen] = useState(false);
  // Empty, with "talk" as the hint: a pre-filled value is one nobody chose.
  const [type, setType] = useState('');
  const [title, setTitle] = useState('');
  const [ref, setRef] = useState('');
  const [date, setDate] = useState('');
  // A failed response may follow an accepted push: retry its exact payload.
  const submission = useRef<{ draft: string; id: string; occurredAt: string } | null>(null);
  const [receipt, setReceipt] = useState(false);
  const client = useQueryClient();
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
      setOpen(false);
      setType('');
      setTitle('');
      setRef('');
      setDate('');
      submission.current = null;
      setReceipt(true);
      await client.invalidateQueries({ queryKey: ['activity-feed'] });
      // The daily calendar and key facts count the same events.
      await client.invalidateQueries({ queryKey: ['activity', memberId] });
      await client.invalidateQueries({ queryKey: ['connections'] });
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
            const draft = JSON.stringify([memberId, type, title, ref, date]);
            if (submission.current?.draft !== draft) {
              submission.current = {
                draft,
                id: crypto.randomUUID(),
                occurredAt: date ? new Date(date).toISOString() : new Date().toISOString(),
              };
            }
            mutation.mutate({
              member_id: memberId,
              id: submission.current.id,
              type,
              title,
              ...(ref ? { ref } : {}),
              occurred_at: submission.current.occurredAt,
            });
          }}
        >
          <label className="text-fine text-muted">
            Type
            <input
              disabled={mutation.isPending}
              aria-label="Activity type"
              required
              pattern="[a-z][a-z0-9_]*"
              maxLength={80}
              value={type}
              placeholder="talk"
              onChange={(e) => setType(e.target.value)}
              className="block rounded-control border border-rule bg-panel px-2 text-ink"
            />
          </label>
          <label className="text-fine text-muted">
            Title
            <input
              disabled={mutation.isPending}
              aria-label="Activity title"
              required
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="block rounded-control border border-rule bg-panel px-2 text-ink"
            />
          </label>
          <label className="text-fine text-muted">
            Reference
            <input
              disabled={mutation.isPending}
              aria-label="Activity reference"
              type="url"
              value={ref}
              onChange={(e) => setRef(e.target.value)}
              className="block rounded-control border border-rule bg-panel px-2 text-ink"
            />
          </label>
          <label className="text-fine text-muted">
            Date
            <input
              disabled={mutation.isPending}
              aria-label="Activity date"
              type="datetime-local"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="block rounded-control border border-rule bg-panel px-2 text-ink"
            />
          </label>
          <Control type="submit" disabled={!type.trim() || !title.trim() || mutation.isPending}>
            Add activity
          </Control>
          <Control disabled={mutation.isPending} onClick={() => setOpen(false)}>
            Cancel
          </Control>
          {mutation.isError && <p role="alert">{mutation.error.message}</p>}
        </form>
      )}
    </div>
  );
}
