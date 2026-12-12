import { useState } from 'react';
import type { LinkExplanation, Member } from '../../api/client.js';
import { docsUrl } from '../../lib/docs.js';
import { accountSource, accountSourceTitle } from '../../lib/language.js';
import { usePhone } from '../../ui/Shell.js';
import { Tooltip } from '../../ui/Tooltip.js';
import type { Confirmation } from './confirmation.js';
import { ConfirmDialog } from './confirmation.js';
import { Retry, railHeading, railSection, Skeleton, SourceGlyph, textAction } from './parts.js';

function method(link: LinkExplanation | undefined, member: Member) {
  if (!link) return { label: 'anchor account', tip: 'The account the others were linked to.' };
  if (link.method === 'manual' || link.createdBy.type !== 'system')
    return {
      label: 'manual',
      tip: link.pinned
        ? 'Linked by a person; pinned, so the matcher will not undo it.'
        : 'Linked by a person. Explain shows who made the decision and why.',
    };
  if (link.method === 'probabilistic')
    return {
      label: `probabilistic ${link.confidence.toFixed(2)}`,
      tip: `Linked on matching signals scoring ${link.confidence.toFixed(2)}. Explain shows the evidence and decision.`,
    };
  const csv = member.identities.some(
    (identity) =>
      (identity.identityId === link.a || identity.identityId === link.b) &&
      identity.source === 'csv',
  );
  const rules: Record<string, { label: string; tip: string }> = {
    'deterministic:verified_email': csv
      ? {
          label: 'CSV email match',
          tip: 'The imported CSV address matches a verified address on the other account; the CSV address is not verified.',
        }
      : {
          label: 'verified email',
          tip: 'Linked automatically: both accounts share an address the source verified.',
        },
    'deterministic:commit_email': {
      label: 'commit email',
      tip: 'The commit-author address matches a verified profile address; the commit address itself need not be verified.',
    },
    'deterministic:registration_email': {
      label: 'registration email',
      tip: 'Repeated registrations on one connection share an address. This does not verify ownership of the address.',
    },
    'deterministic:self_verified': {
      label: 'verified account',
      tip: 'One account verified ownership of the other account.',
    },
    'deterministic:xref': {
      label: 'profile reference',
      tip: 'One profile references the other account.',
    },
    'deterministic:sso': {
      label: 'same sign-in',
      tip: 'Both accounts share an identity-provider identifier.',
    },
  };
  const rule = rules[link.method];
  if (rule) return rule;
  return { label: link.method, tip: 'Explain shows the evidence, method and who made this link.' };
}
export function Identity({
  member,
  links,
  pending,
  error,
  onRetry,
  onExplain,
  onSplit,
}: {
  member: Member;
  links: LinkExplanation[];
  pending: boolean;
  error: Error | null;
  onRetry: () => void;
  onExplain: () => void;
  onSplit: () => void;
}) {
  /*
   * Accounts only. A profile correction or a manual activity is held on a
   * carrier row of its own (`carrier: true`), which is how it stays apart from
   * source evidence — but it is not an account the person holds, so it is not
   * listed, not the anchor and not offered to Split.
   */
  const phone = usePhone();
  const accounts = member.identities.filter((identity) => identity.carrier !== true);
  const carried = new Set(
    member.identities.filter((identity) => identity.carrier === true).map((i) => i.identityId),
  );
  const accountLinks = links.filter((l) => !carried.has(l.a) && !carried.has(l.b));
  const automatic = accountLinks.some((l) => l.createdBy.type === 'system');
  const manual = accountLinks.some((l) => l.createdBy.type !== 'system');
  // Links are undirected. Walk from the displayed anchor instead of assuming
  // every account was stored as the second endpoint of its link.
  const attachedLinks = new Map<string, LinkExplanation>();
  const visited = new Set<string>();
  const anchor = accounts[0]?.identityId;
  const queue = anchor ? [anchor] : [];
  if (anchor) visited.add(anchor);
  for (const identityId of queue) {
    for (const link of links) {
      const other = link.a === identityId ? link.b : link.b === identityId ? link.a : null;
      if (!other || visited.has(other)) continue;
      visited.add(other);
      attachedLinks.set(other, link);
      queue.push(other);
    }
  }
  return (
    <section className={railSection}>
      <header className="flex items-center justify-between">
        <h2 className={railHeading}>
          {phone ? (
            <span className="text-section-m">
              Linked accounts{' '}
              <span className="text-base font-normal text-muted">{member.identityCount}</span>
            </span>
          ) : (
            'Identity'
          )}
        </h2>
        <Tooltip
          content="Each link's evidence, method, score and who made it."
          docsHref={docsUrl('members/matching')}
        >
          <button type="button" className={textAction} onClick={onExplain}>
            {phone ? 'Explain or split' : 'Explain'}
          </button>
        </Tooltip>
      </header>
      <p className="hidden text-base font-semibold md:block">
        {member.identityCount} {member.identityCount === 1 ? 'account' : 'accounts'}
        {!pending && !error && accountLinks.length > 0
          ? ` · linked ${automatic ? (manual ? 'automatically and by hand' : 'automatically') : 'by hand'}`
          : ''}
      </p>
      {pending ? (
        <Skeleton rows={4} label="Loading identity links" />
      ) : (
        accounts.slice(0, 5).map((identity) => {
          const attached = attachedLinks.get(identity.identityId);
          const description = method(attached, member);
          return (
            <div
              key={identity.identityId}
              className="flex min-h-12 items-center gap-2 border-b border-rule text-fine md:min-h-0 md:border-0"
            >
              {/* The kind in words beside its icon: "Push API · Meetup RSVPs (webhook)". */}
              <span className="inline-flex shrink-0" title={accountSourceTitle(identity)}>
                <SourceGlyph phoneCode source={identity.source} />
              </span>
              <span
                className="min-w-0 flex-1 truncate font-mono md:w-28 md:flex-none md:shrink-0"
                title={identity.externalId}
              >
                {identity.externalId}
              </span>
              {error ? (
                <span className="text-muted" title={accountSourceTitle(identity)}>
                  {accountSource(identity)}
                </span>
              ) : (
                <Tooltip content={description.tip} docsHref={docsUrl('members/matching')}>
                  <span className="truncate text-muted">
                    {accountSource(identity)} · {description.label}
                  </span>
                </Tooltip>
              )}
            </div>
          );
        })
      )}
      {error && <Retry onRetry={onRetry}>Couldn't load links.</Retry>}
      {accounts.length > 5 && (
        <button type="button" className={`${textAction} self-start`} onClick={onExplain}>
          +{accounts.length - 5} more
        </button>
      )}
      {accounts.length > 1 && (
        <Tooltip
          content="Separates one account and records it is a different person. Needs a reason."
          docsHref={docsUrl('members/matching')}
        >
          <button type="button" className={`${textAction} self-start`} onClick={onSplit}>
            Split an account…
          </button>
        </Tooltip>
      )}
    </section>
  );
}

/** Account choice and the reason share one confirmation, so splitting takes two clicks. */
export function SplitAccount({
  member,
  busy,
  onClose,
  onRun,
}: {
  member: Member;
  busy: boolean;
  onClose: () => void;
  onRun: (
    identityId: string,
    reason: string,
    neverAgain: boolean,
    dryRun?: boolean,
  ) => Promise<void>;
}) {
  // Carrier rows (corrections, manual activity) are not accounts to split off.
  const accounts = member.identities.filter((identity) => identity.carrier !== true);
  const [identityId, setIdentityId] = useState(accounts[0]?.identityId ?? '');
  const chosen = accounts.find((i) => i.identityId === identityId);
  const confirmation: Confirmation = { kind: 'split', identityId, label: chosen?.label ?? '' };
  return (
    <ConfirmDialog
      confirmation={confirmation}
      busy={busy}
      onClose={onClose}
      onRun={(reason, neverAgain, dryRun) => onRun(identityId, reason, neverAgain, dryRun)}
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-base text-muted">Account</legend>
        {accounts.map((identity) => (
          <label key={identity.identityId} className="flex items-center gap-2 text-base">
            <input
              type="radio"
              name="split-account"
              value={identity.identityId}
              checked={identityId === identity.identityId}
              disabled={busy}
              onChange={() => setIdentityId(identity.identityId)}
            />
            {accountSource(identity)} · {identity.externalId}
          </label>
        ))}
      </fieldset>
    </ConfirmDialog>
  );
}
