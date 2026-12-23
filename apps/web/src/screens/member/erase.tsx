import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, unwrap } from '../../api/client.js';
import { clearSessionData } from '../../api/session-cache.js';
import { Field, TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';

export function EraseMember({
  memberId,
  name,
  onClose,
  onErased,
}: {
  memberId: string;
  name: string;
  onClose: () => void;
  onErased: () => void;
}) {
  const client = useQueryClient();
  const [typedId, setTypedId] = useState('');
  const [confirmedVersion, setConfirmedVersion] = useState<string>();
  const [reason, setReason] = useState('');
  const preview = useQuery({
    queryKey: ['member-erasure-preview', memberId],
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () =>
      unwrap(
        await api.POST('/v1/members/{id}/erase', {
          params: { path: { id: memberId } },
          body: { confirm: false },
        }),
      ),
  });
  const scope = preview.data?.status === 'preview' ? preview.data.preview : undefined;
  const scopeVersion = scope?.scopeVersion;
  // A refetch or cache update must never carry typed consent onto a new scope.
  // The version comparison disables confirmation synchronously, before this
  // effect clears the visible text.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Scope changes must invalidate typed consent even though the reset does not read the version.
  useEffect(() => {
    setTypedId('');
    setConfirmedVersion(undefined);
  }, [scopeVersion]);
  const confirmed = !!scope && typedId === scope.memberId && confirmedVersion === scopeVersion;
  const erase = useMutation({
    mutationFn: async () => {
      if (!scope || !confirmed || preview.isFetching || !reason.trim())
        throw new Error('Review the preview and enter its member ID and request reference.');
      const result = await unwrap(
        await api.POST('/v1/members/{id}/erase', {
          params: { path: { id: scope.memberId } },
          body: { confirm: true, scope_version: scope.scopeVersion, reason: reason.trim() },
        }),
      );
      if (result.status !== 'erased') throw new Error('Erasure was not confirmed.');
      return result;
    },
    onSuccess: async () => {
      // Remove cached personal views, including in-flight reads, before leaving.
      await client.cancelQueries();
      clearSessionData(client);
      onErased();
    },
  });
  return (
    <Overlay
      title="Erase personal data"
      onClose={() => {
        if (!erase.isPending) onClose();
      }}
      width="max-w-[560px]"
    >
      <div className="flex flex-col gap-4">
        <p className="text-base">
          Permanently erase personal data for {name}. Structural IDs and audit records remain. Sinks
          that hold a copy receive erasure requests, including disabled and archived sinks. Disabled
          event destinations receive nothing. This cannot be undone and does not erase data at the
          original sources.
        </p>
        <p className="text-base">
          This also clears the text of every Needs attention note in this workspace, because any of
          them could name this person.
        </p>
        {preview.isPending && <p role="status">Checking the member’s erasure scope…</p>}
        <ErrorLine>{preview.error?.message}</ErrorLine>
        {scope && (
          <>
            <p className="text-base">
              This includes {scope.ownIdentities} linked account(s), {scope.twinIdentities}{' '}
              duplicate source account(s), and {scope.tombstonedMembers} additional duplicate member
              record(s). Attributed history touches {scope.historicalMembers} member record(s).
            </p>
            {scope.alreadyErased && (
              <p role="status" className="text-base">
                This member’s erasure is already recorded. Confirming runs it again, which finishes
                any cleanup that did not complete and requests erasure of downstream copies again.
              </p>
            )}
            <p className="font-mono text-fine break-all">{scope.memberId}</p>
            <Field label="Type the member ID to confirm">
              <TextInput
                value={typedId}
                disabled={erase.isPending}
                autoComplete="off"
                onChange={(event) => {
                  setTypedId(event.target.value);
                  setConfirmedVersion(scopeVersion);
                }}
              />
            </Field>
            <Field label="Request or ticket reference (no personal details)">
              <TextInput
                value={reason}
                maxLength={500}
                disabled={erase.isPending}
                onChange={(event) => setReason(event.target.value)}
              />
            </Field>
          </>
        )}
        <ErrorLine>{erase.error?.message}</ErrorLine>
        {(preview.error || erase.error) && (
          <Control
            disabled={erase.isPending}
            onClick={() => {
              erase.reset();
              setTypedId('');
              setConfirmedVersion(undefined);
              void preview.refetch();
            }}
          >
            Refresh preview
          </Control>
        )}
        <div className="flex justify-end gap-2">
          <Control variant="ghost" disabled={erase.isPending} onClick={onClose}>
            Cancel
          </Control>
          <Control
            variant="solid"
            disabled={
              !confirmed || preview.isFetching || !reason.trim() || erase.isPending || !!erase.error
            }
            onClick={() => erase.mutate()}
          >
            {erase.isPending ? 'Erasing…' : 'Permanently erase personal data'}
          </Control>
        </div>
      </div>
    </Overlay>
  );
}
