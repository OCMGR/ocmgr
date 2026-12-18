import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useSendSinkTest } from '../api/queries.js';
import type { operations } from '../api/schema.js';
import { docsUrl } from '../lib/docs.js';
import { Confirm } from '../ui/Confirm.js';
import { Control } from '../ui/primitives.js';

type Preview =
  operations['resolve_hubspot_conflict']['responses'][200]['content']['application/json'];

/** A deliberate owner action; the server independently proves every supplied ID. */
export function HubspotConflictRecovery({ sinkId }: { sinkId: string }) {
  const cache = useQueryClient();
  const [delivery, setDelivery] = useState('');
  const [retiredMember, setRetiredMember] = useState('');
  const [contact, setContact] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [confirming, setConfirming] = useState(false);
  const [confirmSend, setConfirmSend] = useState(false);
  const [cleared, setCleared] = useState<Preview>();
  const send = useSendSinkTest();
  const deliveryId = delivery.trim();
  const retiredMemberId = retiredMember.trim();
  const contactId = contact.trim();
  // The server answers from its receipt until then, so this only saves a click.
  const [retryReady, setRetryReady] = useState(false);
  const retryAfter = preview?.status === 'retry' ? (preview.retryAfterSeconds ?? 60) : undefined;
  useEffect(() => {
    setRetryReady(false);
    if (retryAfter === undefined) return;
    const timer = setTimeout(() => setRetryReady(true), retryAfter * 1000);
    return () => clearTimeout(timer);
  }, [retryAfter]);
  const resolve = useMutation({
    mutationFn: async (confirmed: boolean) => {
      const result = unwrap(
        await api.POST('/v1/sink-deliveries/{id}/resolve-hubspot-conflict', {
          params: { path: { id: deliveryId } },
          body: {
            expected_sink_id: sinkId,
            retired_member_id: retiredMemberId,
            retired_contact_id: contactId,
            dry_run: !confirmed,
            confirm: confirmed,
            ...(confirmed && preview ? { expected_updated_at: preview.providerUpdatedAt } : {}),
          },
        }),
      );
      if (result.sinkId !== sinkId)
        throw new Error(
          'This delivery belongs to another destination. Open that destination before continuing.',
        );
      return result;
    },
    onSuccess: (result) => {
      setPreview(result);
      if (result.status === 'cleared' || result.status === 'already_clear') setCleared(result);
      void cache.invalidateQueries({ queryKey: ['sink-deliveries', sinkId] });
    },
    // A refusal is shown behind the dialog, so the dialog must not stay over it.
    onSettled: () => setConfirming(false),
  });
  const busy = resolve.isPending || send.isPending;
  const change = (set: (value: string) => void, value: string) => {
    set(value);
    setPreview(undefined);
    setCleared(undefined);
    resolve.reset();
    send.reset();
  };
  return (
    <details className="text-base">
      <summary className="cursor-pointer text-accent-text">
        Resolve a retired HubSpot contact conflict
      </summary>
      <div className="mt-3 flex flex-col gap-3">
        <p className="text-fine text-muted">
          Find the original delivery and retired contact IDs in{' '}
          <Link
            to="/outbox"
            search={{ view: 'skipped', destination: sinkId }}
            className="text-accent-text hover:underline"
          >
            skipped deliveries in Outbox
          </Link>
          . Preview checks the account lineage and current HubSpot record before any change.
        </p>
        <label className="flex flex-col gap-1.5">
          Skipped delivery ID
          <input
            className="rounded-control border border-rule bg-ground px-3 py-2 font-mono"
            value={delivery}
            disabled={busy}
            onChange={(event) => change(setDelivery, event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1.5">
          Retired Datum member ID
          <input
            className="rounded-control border border-rule bg-ground px-3 py-2 font-mono"
            value={retiredMember}
            disabled={busy}
            onChange={(event) => change(setRetiredMember, event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1.5">
          Retired HubSpot contact ID
          <input
            className="rounded-control border border-rule bg-ground px-3 py-2 font-mono"
            value={contact}
            disabled={busy}
            onChange={(event) => change(setContact, event.target.value)}
          />
        </label>
        <Control
          disabled={busy || !deliveryId || !retiredMemberId || !contactId}
          onClick={() => {
            setCleared(undefined);
            setPreview(undefined);
            resolve.mutate(false);
          }}
        >
          Preview recovery
        </Control>
        {preview && (
          <div role="status" className="flex flex-col gap-2">
            <p>{preview.message}</p>
            {preview.status === 'preview' && (
              <>
                <p className="text-fine">
                  Contact {preview.retiredContactId} has retired key {preview.retiredMemberId},
                  merged into {preview.mergedIntoMemberId}. The current member is {preview.memberId}
                  .
                </p>
                <Control disabled={busy} onClick={() => setConfirming(true)}>
                  Review email clear
                </Control>
              </>
            )}
            {preview.status === 'retry' && (
              <>
                <p>Retry after {retryAfter} seconds.</p>
                <Control disabled={busy || !retryReady} onClick={() => resolve.mutate(true)}>
                  Retry email clear
                </Control>
              </>
            )}
          </div>
        )}
        {cleared && (
          <Control disabled={busy} onClick={() => setConfirmSend(true)}>
            Send current member
          </Control>
        )}
        {resolve.error && <p role="alert">{resolve.error.message}</p>}
        {send.error && (
          <p role="alert">Retired email is clear. Sending failed: {send.error.message}</p>
        )}
        {send.data && <p role="status">Current member delivery: {send.data.status}.</p>}
        <a
          href={docsUrl('sinks/crm-and-warehouse', 'hubspot-contact-conflicts')}
          target="_blank"
          rel="noreferrer"
          className="text-fine text-accent-text"
        >
          Recovery guide ↗
        </a>
      </div>
      {confirmSend && cleared && (
        <Confirm
          title="Send current member to HubSpot?"
          action="Send current member"
          busy={send.isPending}
          onClose={() => setConfirmSend(false)}
          onConfirm={() =>
            send.mutate(
              { id: sinkId, subject: 'member', subjectId: cleared.memberId },
              { onSettled: () => setConfirmSend(false) },
            )
          }
        >
          This writes current member {cleared.memberId} to HubSpot under its Datum ID. The original
          skipped delivery remains in history.
        </Confirm>
      )}
      {confirming && preview && (
        <Confirm
          title={`Clear email from retired HubSpot contact ${preview.retiredContactId}?`}
          action="Clear retired email"
          busy={resolve.isPending}
          onClose={() => setConfirming(false)}
          onConfirm={() => resolve.mutate(true)}
        >
          Confirm that you reviewed this retired contact and want its matching email cleared. Its
          other properties, Datum key and merge marker stay. Then send current member{' '}
          {preview.memberId} using its new Datum ID. Avoid editing this HubSpot contact during
          recovery.
        </Confirm>
      )}
    </details>
  );
}
