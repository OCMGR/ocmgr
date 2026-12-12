/**
 * "Merge with…" (ADR 0036, decision 8): a person says two members are one.
 *
 * The same ⌘K palette, asked about members only (`scope: 'members'`), then a
 * dialog that says exactly what will happen and offers an optional reason the link
 * will carry. It is one control used from two places — a member's page, where
 * the first member is the one on screen, and the review queue, where both are
 * picked — so the two cannot drift apart.
 *
 * What it will not do quietly:
 *
 * - **Overrule a "not the same".** The dialog asks `merge_members` with
 *   `dry_run` as it opens, so when somebody has already said
 *   these two are different people, that decision — who, when, why — and a
 *   checkbox to overrule it are on screen before Merge is pressed. Only a
 *   ticked box sends `override_assertion` — the assertion is revoked, never
 *   deleted, and the reason goes with it. A refusal from the real call (the
 *   decision arrived after the dialog opened) still shows the same way.
 * - **Merge somebody who cannot be merged.** An erased member, or a member
 *   with no accounts, disables Merge with the reason the server gave.
 *
 * Undoing it is on History, with the admin role and a reason, like every
 * pinned merge.
 */
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { ApiError } from '../api/client.js';
import { useMember, useMergeMembers, useMergePreview } from '../api/queries.js';
import { Overlay } from './Overlay.js';
import { Control } from './primitives.js';
import { Search } from './Search.js';
import { useToast } from './Toast.js';

export function MergeWith({
  from,
  onClose,
}: {
  /** The member the control was opened from; absent on the review queue. */
  from?: { id: string; name: string } | undefined;
  onClose: () => void;
}) {
  const [first, setFirst] = useState<string | undefined>(from?.id);
  const [second, setSecond] = useState<string | undefined>(undefined);

  if (first === undefined) {
    return (
      <Search
        key="first"
        open
        scope="members"
        title="Merge: the first member"
        onClose={onClose}
        onPick={(pick) => {
          if (pick.kind === 'member') setFirst(pick.id);
        }}
      />
    );
  }
  if (second === undefined) {
    return (
      <Search
        key="second"
        open
        scope="members"
        title={from !== undefined ? `Merge ${from.name} with…` : 'Merge with…'}
        exclude={first}
        onClose={onClose}
        onPick={(pick) => {
          if (pick.kind === 'member') setSecond(pick.id);
        }}
      />
    );
  }
  return <ConfirmMerge a={first} b={second} onClose={onClose} />;
}

function ConfirmMerge({ a, b, onClose }: { a: string; b: string; onClose: () => void }) {
  const merge = useMergeMembers();
  const preview = useMergePreview(a, b);
  const toast = useToast();
  const navigate = useNavigate();
  const one = useMember(a, []);
  const other = useMember(b, []);
  const [reason, setReason] = useState('');
  const [overrule, setOverrule] = useState(false);
  const refusal = merge.error instanceof ApiError ? merge.error : undefined;
  const ahead = preview.data?.preview;
  const notSame = ahead?.refusal?.reason === 'not_same';
  const asserted =
    notSame || (refusal?.code === 'CONFLICT' && /not the same person/.test(refusal.message));
  // Refused for a reason no checkbox lifts: an erased member, or no accounts.
  const blocked = ahead?.refusal !== undefined && !notSame ? ahead.refusal : undefined;
  const accounts = ahead?.accounts;
  const nameOf = (m: typeof one) => m.data?.name ?? m.data?.handle ?? 'this member';
  const accountsOf = (m: typeof one) => {
    const accounts = (m.data?.identities ?? []).filter((identity) => identity.carrier !== true);
    if (accounts.length === 0) return m.isPending ? 'reading accounts…' : 'no accounts';
    const shown = accounts.slice(0, 2).map((identity) => identity.label);
    return `${shown.join(', ')}${accounts.length > 2 ? ` and ${accounts.length - 2} more` : ''}`;
  };

  return (
    <Overlay
      title="Merge two members"
      onClose={() => {
        if (!merge.isPending) onClose();
      }}
      width="max-w-[560px]"
    >
      <p className="text-nav text-ink" data-testid="merge-summary">
        <span className="font-semibold">{nameOf(one)}</span> and{' '}
        <span className="font-semibold">{nameOf(other)}</span> become one member.
      </p>
      {/*
       * Which is which. Two duplicates usually share a name —
       * that is why they are being merged — so the sentence above can read
       * "Ada Okafor and Ada Okafor". Their accounts are what tell them apart.
       */}
      <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="The two members">
        {[one, other].map((m, index) => (
          <li key={index === 0 ? a : b} className="text-fine text-muted">
            <span className="text-ink">{nameOf(m)}</span>
            {' · '}
            {accountsOf(m)}
          </li>
        ))}
      </ul>
      {preview.isPending && (
        <p className="text-fine text-muted" data-testid="merge-checking">
          Checking for earlier decisions…
        </p>
      )}
      {preview.data?.alreadyMerged === true && (
        <p className="text-fine text-muted">
          They are already one member. Merging writes nothing and pins nothing.
        </p>
      )}
      {notSame && !merge.isError && ahead?.refusal !== undefined && (
        <div role="note" aria-label="Earlier decision" className="flex flex-col gap-1">
          <p className="text-base text-ink">{capitalise(ahead.refusal.message)}.</p>
          {ahead.notSame.length > 1 && (
            <p className="text-fine text-muted">
              {ahead.notSame.length} earlier “not the same” decisions stand between them. Overruling
              revokes them all; the history keeps them.
            </p>
          )}
        </div>
      )}
      {blocked !== undefined && (
        <div role="alert" className="flex flex-col gap-1 text-base text-ink">
          <p>
            {blocked.reason === 'erased'
              ? 'One of them was erased. Erasure is permanent, so they cannot be merged.'
              : 'One of them has no accounts to link, so there is nothing to merge.'}
          </p>
        </div>
      )}
      {accounts !== undefined &&
        accounts.after > accounts.matcherCap &&
        preview.data?.alreadyMerged !== true && (
          <p className="text-fine text-muted">
            Together they hold {accounts.after} accounts, more than the {accounts.matcherCap} the
            matcher links by itself. A merge you confirm is not capped, but the matcher will send
            any further match for this member to review.
          </p>
        )}
      <label className="flex flex-col gap-1">
        <span className="text-fine text-muted">Why are they one person? (optional)</span>
        <textarea
          disabled={merge.isPending}
          aria-label="Why are they one person? (optional)"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
          placeholder="Same person — confirmed on a call"
          className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
        />
      </label>
      {merge.isError && (
        <div role="alert" className="flex flex-col gap-1 text-base text-ink">
          <p>{merge.error.message}</p>
          {refusal?.hint !== undefined && !asserted && (
            <p className="text-fine text-muted">{refusal.hint}</p>
          )}
        </div>
      )}
      {asserted && (
        <label className="flex items-center gap-2 text-base text-ink">
          <input
            disabled={merge.isPending}
            type="checkbox"
            checked={overrule}
            onChange={(e) => setOverrule(e.target.checked)}
          />
          They are the same person: overrule that
        </label>
      )}
      <p className="text-fine text-muted">
        The link is pinned: the matcher and imports cannot undo it. An owner can, from History, with
        a reason.
      </p>
      <div className="flex items-center gap-2">
        <Control
          variant="solid"
          disabled={
            merge.isPending || preview.isPending || blocked !== undefined || (asserted && !overrule)
          }
          onClick={() =>
            merge.mutate(
              {
                memberId: a,
                otherMemberId: b,
                ...(reason.trim() === '' ? {} : { reason: reason.trim() }),
                ...(asserted && overrule ? { overrideAssertion: true } : {}),
              },
              {
                onSuccess: (result) => {
                  toast({ message: 'Merged. The link is pinned; undo it from History.' });
                  onClose();
                  void navigate({ to: '/members/$id', params: { id: result.memberId } });
                },
              },
            )
          }
        >
          {merge.isPending ? 'Merging…' : 'Merge'}
        </Control>
        <Control variant="ghost" disabled={merge.isPending} onClick={onClose}>
          Cancel
        </Control>
      </div>
    </Overlay>
  );
}

/** The engine's sentences start lower case so they can follow "refused:"; here they lead. */
function capitalise(sentence: string): string {
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}
