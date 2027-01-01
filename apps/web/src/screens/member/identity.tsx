import { useState } from 'react';
import type { LinkExplanation, Member } from '../../api/client.js';
import { docsUrl } from '../../lib/docs.js';
import { accountSource, accountSourceTitle } from '../../lib/language.js';
import { usePhone } from '../../ui/Shell.js';
import { Tooltip } from '../../ui/Tooltip.js';
import type { Confirmation } from './confirmation.js';
import { ConfirmDialog } from './confirmation.js';
import { linkOrigin } from './link-origin.js';
import {
  PanelHeader,
  PanelRow,
  panelAction,
  panelFooter,
  profileCard,
  Retry,
  Skeleton,
  SourceGlyph,
} from './parts.js';

function method(link: LinkExplanation | undefined, member: Member) {
  if (!link) return { label: 'anchor account', tip: 'The account the others were linked to.' };
  const origin = linkOrigin(link);
  // A merge through the API is pinned; undoing it needs the admin scope.
  const pinned = link.pinned ? ' This link is pinned. The matcher cannot undo it.' : '';
  if (origin === 'API')
    return {
      label: 'API',
      tip: `An API key or MCP server linked these accounts.${pinned}`,
    };
  if (origin === 'import')
    return { label: 'import', tip: `An import linked these accounts.${pinned}` };
  if (origin === 'manual')
    return {
      label: 'manual',
      tip: pinned.trim() || 'Select Explain to see the link details.',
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
    'deterministic:same_account': {
      label: 'same account',
      tip: 'Two connections to one Slack workspace read the same account.',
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
  onSplit: (() => void) | undefined;
}) {
  /*
   * Accounts only. A profile correction or a manual activity is held on a
   * carrier row of its own (`carrier: true`), which is how it stays apart from
   * source evidence — but it is not an account the person holds, so it is not
   * listed, not the anchor and not offered to Split.
   */
  const phone = usePhone();
  const accounts = member.identities.filter((identity) => identity.carrier !== true);
  const canSplit = onSplit !== undefined && accounts.length > 1;
  const carried = new Set(
    member.identities.filter((identity) => identity.carrier === true).map((i) => i.identityId),
  );
  const accountLinks = links.filter((l) => !carried.has(l.a) && !carried.has(l.b));
  const origins = new Set(accountLinks.map(linkOrigin));
  const summary =
    origins.has('automatic') && origins.has('manual')
      ? 'automatically and by hand'
      : origins.has('automatic')
        ? 'automatically'
        : 'by hand';
  // Links are undirected. Walk from the displayed anchor instead of assuming
  // every account was stored as the second endpoint of its link.
  const attachedLinks = new Map<string, LinkExplanation>();
  const visited = new Set<string>();
  const anchor = accounts[0]?.identityId;
  const queue = anchor ? [anchor] : [];
  if (anchor) visited.add(anchor);
  for (const identityId of queue) {
    for (const link of accountLinks) {
      const other = link.a === identityId ? link.b : link.b === identityId ? link.a : null;
      if (!other || visited.has(other)) continue;
      visited.add(other);
      attachedLinks.set(other, link);
      queue.push(other);
    }
  }
  return (
    <section className={`${profileCard} flex flex-col gap-3`}>
      <div>
        <PanelHeader title={phone ? `Linked accounts ${member.identityCount}` : 'Identity'}>
          <Tooltip
            content="Each link's evidence, method, score and who made it."
            docsHref={docsUrl('members/matching')}
          >
            <button type="button" className={panelAction} onClick={onExplain}>
              {phone && canSplit ? 'Explain or split' : 'Explain'}
            </button>
          </Tooltip>
        </PanelHeader>
        <p className="mt-1 hidden text-fine text-muted md:block">
          {member.identityCount} {member.identityCount === 1 ? 'account' : 'accounts'}
          {!pending &&
            !error &&
            origins.size > 0 &&
            [...origins].every((o) => o === 'automatic' || o === 'manual') &&
            ` · linked ${summary}`}
        </p>
      </div>
      {pending ? (
        <Skeleton rows={4} label="Loading identity links" />
      ) : (
        accounts.slice(0, 5).map((identity) => {
          const attached = attachedLinks.get(identity.identityId);
          const description =
            attached || identity.identityId === anchor ? method(attached, member) : null;
          return (
            <PanelRow
              key={identity.identityId}
              icon={
                <span title={accountSourceTitle(identity)}>
                  <SourceGlyph source={identity.source} />
                </span>
              }
              title={<span title={accountSourceTitle(identity)}>{accountSource(identity)}</span>}
            >
              {identity.externalId}
              {!error && accounts.length > 1 && description && (
                <>
                  {' · '}
                  <Tooltip content={description.tip} docsHref={docsUrl('members/matching')}>
                    <span>{description.label}</span>
                  </Tooltip>
                </>
              )}
            </PanelRow>
          );
        })
      )}
      {error && <Retry onRetry={onRetry}>Couldn't load links.</Retry>}
      {(canSplit || accounts.length > 5) && (
        <div className={panelFooter}>
          {accounts.length > 5 && (
            <button type="button" className={panelAction} onClick={onExplain}>
              +{accounts.length - 5} more
            </button>
          )}

          {canSplit && (
            <Tooltip
              content="Separates one account and records it is a different person. Needs a reason."
              docsHref={docsUrl('members/matching')}
            >
              <button type="button" className={panelAction} onClick={onSplit}>
                Split an account…
              </button>
            </Tooltip>
          )}
        </div>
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
          <label
            key={identity.identityId}
            className="flex min-w-0 items-center gap-2 text-base [overflow-wrap:anywhere]"
          >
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
