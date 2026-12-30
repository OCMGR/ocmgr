import { Link, useParams, useRouterState } from '@tanstack/react-router';
import { useState } from 'react';
import { ApiError } from '../../api/client.js';
import { transientReadFailure } from '../../api/edit.js';
import { useCanTag, useCanWrite } from '../../api/permissions.js';
import type { SourceKind } from '../../api/queries.js';
import { activeWorkspace, useSession } from '../../api/session.js';
import { counted } from '../../lib/counted.js';
import { docsUrl } from '../../lib/docs.js';
import { errorCopy } from '../../lib/error-copy.js';
import { dayMonthYear, percent, sourceName } from '../../lib/language.js';
import { receiptProvider } from '../../lib/messaging.js';
import { isAuthError, Refused } from '../../ui/Boundary.js';
import { useCopy } from '../../ui/Copy.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { MergeWith } from '../../ui/MergeWith.js';
import { Overlay } from '../../ui/Overlay.js';
import {
  Avatar,
  Control,
  controlClass,
  cx,
  Menu,
  MenuItem,
  More,
  SourceChip,
  Tag,
} from '../../ui/primitives.js';
import { Page, PageHeader, ScrollPage, usePhone } from '../../ui/Shell.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { WriteAccess } from '../../ui/WriteAccess.js';
import { AccountsTab, reviewLink } from './accounts.js';
import { ActivityTab } from './activity.js';
import { AddTag } from './add-tag.js';
import { ConfirmDialog } from './confirmation.js';
import { Contributions } from './contributions.js';
import { EraseMember } from './erase.js';
import { Glance } from './glance.js';
import { HistoryTab } from './history.js';
import { Identity, SplitAccount } from './identity.js';
import { KeyFacts } from './key-facts.js';
import { FirstVia } from './link-clicks.js';
import { MemberNotes } from './notes.js';
import { NotifyMember } from './notify.js';
import { Organisations } from './organisations.js';
import { railHeading, railSection, Skeleton, textAction } from './parts.js';
import { headline, memberPlace, Profile } from './profile.js';
import { MemberDeliveryHistory, MemberEnrichment, MemberRouting } from './routing.js';
import { MemberSegments } from './segments.js';
import { agentSendToast, SendCard } from './send-card.js';
import { MemberSinks } from './sinks.js';
import { useMemberScreen } from './use-screen.js';

/** The context rail: a faint panel the property cards sit on (DESIGN.md rule 4). */
const rail =
  'max-md:contents flex min-w-0 flex-col gap-3 border-l border-rule bg-rail p-5 max-lg:border-t max-lg:border-l-0';

/** Tags shown in the hero before `+N`; the Segments & tags card lists them all. */
const HERO_TAGS = 3;
export function Member() {
  const { id } = useParams({ from: '/members/$id' });
  return <MemberScreen key={id} />;
}
function MemberScreen() {
  const phone = usePhone();
  const rawSource = useRouterState({ select: (s) => s.location.search.source });
  const [allTags, setAllTags] = useState(false);
  const {
    id,
    navigate,
    tab,
    member,
    explain,
    review,
    toast,
    unmerge,
    split,
    tagging,
    confirm,
    setConfirm,
    addingTag,
    setAddingTag,
    sending,
    setSending,
    merging,
    setMerging,
    sendCard,
    sendToAgent,
  } = useMemberScreen();
  const [composeRequest, setComposeRequest] = useState(0);
  const [splitting, setSplitting] = useState(false);
  const [erasing, setErasing] = useState(false);
  const canWrite = useCanWrite();
  const canTag = useCanTag();
  const session = useSession();
  const isOwner = activeWorkspace(session.data)?.role === 'owner';
  const copy = useCopy();
  if (member.isError && (!member.data || !transientReadFailure(member.error))) {
    const code = member.error instanceof ApiError ? member.error.code : undefined;
    return (
      <>
        <PageHeader parent={{ label: 'Members', to: '/members' }} title="Member" />
        <Page>
          {isAuthError(member.error) ? (
            <Refused error={member.error} />
          ) : (
            <>
              <ErrorLine>
                {code === 'NOT_FOUND'
                  ? 'No member with this id in this workspace.'
                  : code === 'CONFLICT' && /eras|redact/i.test(member.error.message)
                    ? 'This person was erased.'
                    : code === 'DATABASE'
                      ? "Can't reach the database. Try again."
                      : errorCopy(member.error).message}
              </ErrorLine>
              {code !== 'CONFLICT' && (
                <Link to="/members" className={textAction}>
                  Back to members
                </Link>
              )}
              {code !== 'NOT_FOUND' && code !== 'CONFLICT' && (
                <Control onClick={() => void member.refetch()}>Retry</Control>
              )}
            </>
          )}
        </Page>
      </>
    );
  }
  const data = member.data;
  const source = data?.identities.find((i) => i.source === rawSource)?.source as
    | SourceKind
    | undefined;
  /*
   * An erased member's record stays, empty, so history adds up. It must not
   * look like a live profile or offer to add to it: no notify,
   * send, note, tag, merge or second erasure, only its id.
   */
  const erased = data?.erasedAt !== undefined;
  const name = erased ? 'Erased member' : (data?.name ?? data?.handle ?? 'Member');
  const company = data?.organisations?.[0];
  const role = headline(data);
  const place = memberPlace(data);
  const links = explain.data?.links ?? [];
  const open = links.filter((l) => l.removedAt === undefined);
  const removed = links.filter((l) => l.removedAt !== undefined);
  const pending = review.data?.items ?? [];
  const closeExplain = () =>
    void navigate({
      to: '/members/$id',
      params: { id },
      search: (old) => ({ ...old, tab: 'overview' }),
    });
  const memberMenu =
    data && !erased ? (
      <Menu
        label={
          <>
            <span aria-hidden="true">⋯</span>
            <span className="sr-only">Member actions</span>
          </>
        }
      >
        {(close) => (
          <>
            <WriteAccess>
              <MenuItem
                onClick={() => {
                  close();
                  setMerging(true);
                }}
              >
                Merge with…
              </MenuItem>
            </WriteAccess>
            <WriteAccess>
              <MenuItem
                onClick={() => {
                  close();
                  setAddingTag(true);
                }}
              >
                Add tag
              </MenuItem>
            </WriteAccess>
            {/* Desktop has its own Send to… button; phones replace the header with this menu. */}
            {phone && isOwner && (
              <MenuItem
                onClick={() => {
                  close();
                  setSending(true);
                }}
              >
                Send to…
              </MenuItem>
            )}
            <MenuItem
              onClick={() => {
                close();
                void copy(data.memberId, {
                  what: 'Member ID',
                  failed: "Couldn't copy the member ID.",
                });
              }}
            >
              Copy id
            </MenuItem>
            {isOwner && (
              <MenuItem
                onClick={() => {
                  close();
                  setErasing(true);
                }}
              >
                Erase personal data…
              </MenuItem>
            )}
          </>
        )}
      </Menu>
    ) : null;
  return (
    <>
      <PageHeader
        parent={{ label: 'Members', to: '/members' }}
        phoneActions={memberMenu}
        title={member.isPending ? '…' : name}
        actions={
          data &&
          (erased ? (
            <Control
              onClick={() =>
                void copy(data.memberId, {
                  what: 'Member ID',
                  failed: "Couldn't copy the member ID.",
                })
              }
            >
              Copy id
            </Control>
          ) : (
            <>
              <Link
                className={controlClass('ghost')}
                to="/outcomes"
                search={{ member: data.memberId }}
              >
                Outcomes
              </Link>
              <NotifyMember memberId={data.memberId} memberName={name} />
              {isOwner && (
                <Tooltip
                  content="Posts this person's card to Slack or Teams, or starts a Claude routine about them. No emails, no message text."
                  docsHref={docsUrl('routing/member-card', 'send-a-card')}
                >
                  <Control onClick={() => setSending(true)}>Send to…</Control>
                </Tooltip>
              )}
              {memberMenu}
              <WriteAccess>
                <Control variant="accent" onClick={() => setComposeRequest((n) => n + 1)}>
                  Add note
                </Control>
              </WriteAccess>
            </>
          ))
        }
      />
      <ScrollPage>
        {data ? (
          <>
            <div className="daily-member-hero flex shrink-0 flex-col gap-5 border-b border-rule px-4 pt-4 pb-6 md:px-8 md:pt-7">
              <div className="flex flex-col items-start justify-between gap-4 md:flex-row md:gap-6">
                {/* The name owns the row: it takes the width, and the chips on
                    the right are capped (DESIGN.md rule 9), so a member
                    with twenty candidates still has a readable hero. */}
                <div className="flex min-w-0 flex-1 items-center gap-4 max-md:w-full">
                  <Avatar
                    name={name}
                    size={56}
                    className="max-md:!size-16"
                    memberId={data.memberId}
                    hasAvatar={data.hasAvatar}
                  />
                  <div className="flex min-w-0 flex-col gap-1">
                    <h2 className="truncate text-hero font-semibold">{name}</h2>
                    {(role || place) && (
                      // It wraps on a phone, which has no tooltip to read a cut line in.
                      <p
                        className={cx(
                          'text-row text-ink/80 max-md:[overflow-wrap:anywhere] md:truncate',
                          !role && 'md:hidden',
                        )}
                        title={role || place}
                      >
                        <span className="hidden md:inline">{role}</span>
                        <span className="md:hidden">
                          {company?.name && role.endsWith(company.name) ? (
                            <>
                              {role.slice(0, -company.name.length)}
                              <Link
                                to="/organisations/$key"
                                params={{ key: company.key ?? company.id }}
                                className="text-accent-text"
                              >
                                {company.name}
                              </Link>
                            </>
                          ) : (
                            role
                          )}
                          {role && place ? ' · ' : ''}
                          {place}
                        </span>
                      </p>
                    )}
                    {erased ? (
                      <p className="text-base text-muted" data-testid="member-erased">
                        Personal data erased {dayMonthYear(data.erasedAt as string)}. The empty
                        record stays so counts and history add up; nothing can be added to it.
                      </p>
                    ) : (
                      <>
                        {/* Tenure and last activity live in the key facts below. */}
                        <p className="text-base text-muted">
                          {data.team ? 'Team member' : 'Community member'}
                        </p>
                        <FirstVia first={data.firstCameVia} />
                      </>
                    )}
                  </div>
                </div>
                <div className="flex max-w-full shrink-0 flex-col gap-2 md:max-w-[45%] md:items-end">
                  {pending[0] && (
                    <div className="hidden md:block">
                      <SourceChip
                        kind={pending[0].candidateSource}
                        lead
                        as="button"
                        onClick={() =>
                          void navigate({
                            to: '/review',
                            search: reviewLink(pending[0] as (typeof pending)[number]),
                          })
                        }
                      >
                        {pending.length === 1
                          ? `${sourceName(pending[0].candidateSource)} · ${percent(pending[0].score)} match`
                          : `${pending.length} possible matches`}
                      </SourceChip>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-1.5 md:justify-end">
                    {(allTags ? data.tags : data.tags.slice(0, HERO_TAGS)).map((tag, index) => (
                      <span
                        // biome-ignore lint/suspicious/noArrayIndexKey: two masked tags can read the same.
                        key={`${index}:${tag}`}
                        className={!allTags && index >= 2 ? 'hidden md:contents' : 'contents'}
                      >
                        <Tag
                          onRemove={
                            !canTag(tag)
                              ? undefined
                              : () =>
                                  tagging
                                    .mutateAsync({ memberId: data.memberId, tag, remove: true })
                                    .then(
                                      () => toast({ message: `Removed “${tag}”.` }),
                                      (e: Error) => toast({ message: e.message, tone: 'error' }),
                                    )
                          }
                        >
                          {tag}
                        </Tag>
                      </span>
                    ))}
                    {!allTags && data.tags.length > 2 && (
                      <span className="md:hidden">
                        <More
                          count={data.tags.length - 2}
                          names={data.tags.slice(2)}
                          onClick={() => setAllTags(true)}
                        />
                      </span>
                    )}
                    {!allTags && data.tags.length > HERO_TAGS && (
                      <span className="hidden md:contents">
                        <More
                          count={data.tags.length - HERO_TAGS}
                          names={data.tags.slice(HERO_TAGS)}
                          onClick={() => setAllTags(true)}
                        />
                      </span>
                    )}
                    {!erased && (
                      <WriteAccess>
                        <button
                          type="button"
                          onClick={() => setAddingTag(true)}
                          className="pressable rounded-chip border border-dashed border-faint px-2 py-0.5 text-fine text-muted hover:text-ink"
                        >
                          + tag
                        </button>
                      </WriteAccess>
                    )}
                  </div>
                </div>
              </div>
              {!erased && phone && (
                <div className="daily-member-buttons flex gap-2 md:hidden">
                  <WriteAccess>
                    <Control
                      variant="accent"
                      className="h-11 flex-1 justify-center"
                      onClick={() => setComposeRequest((n) => n + 1)}
                    >
                      Add note
                    </Control>
                    <Control
                      className="h-11 flex-1 justify-center"
                      onClick={() => setAddingTag(true)}
                    >
                      Tag
                    </Control>
                  </WriteAccess>
                  <Link
                    className={cx(controlClass(), 'h-11 flex-1 justify-center')}
                    to="/outcomes"
                    search={{ member: data.memberId }}
                  >
                    Outcomes
                  </Link>
                  <NotifyMember memberId={data.memberId} memberName={name} />
                </div>
              )}
              {!erased && <KeyFacts member={data} pending={pending.length} />}
              {!erased && phone && tab !== 'activity' && (
                <Glance key={data.memberId} member={data} source={source} phone />
              )}
            </div>
            {data.requestedMemberId && (
              <p className="border-b border-rule bg-wash px-6 py-3 text-base">
                The id you opened was merged into this member.
              </p>
            )}
            <div className="daily-member-body flex min-h-0 flex-col gap-6 px-4 py-5 md:grid md:grid-cols-[minmax(0,1fr)_400px] md:gap-0 md:p-0 md:max-lg:grid-cols-1">
              <div className="order-2 min-w-0 md:order-none md:p-6">
                {tab === 'activity' ? (
                  <ActivityTab key={id} memberId={data.memberId} erased={!!data.erasedAt} />
                ) : (
                  <Contributions member={data} source={source} />
                )}
              </div>
              {erased ? (
                <aside className={rail} aria-label="Member context">
                  <section className={railSection}>
                    <h2 className={railHeading}>Identity</h2>
                    <p className="text-base">
                      {data.identityCount} {data.identityCount === 1 ? 'account' : 'accounts'} kept,
                      with names, addresses and profile details erased.
                    </p>
                    <p className="text-fine text-muted">
                      Datum keeps each account's source and ID so a later import can't bring the
                      person back. The ID isn't shown here.
                    </p>
                  </section>
                  <div className="flex flex-col gap-2 py-2">
                    <MemberSinks memberId={data.memberId} />
                  </div>
                </aside>
              ) : (
                <aside className={rail} aria-label="Member context">
                  <div className="order-first md:contents">
                    <Identity
                      member={data}
                      links={open}
                      pending={explain.isPending}
                      error={explain.error}
                      onRetry={() => void explain.refetch()}
                      onExplain={() =>
                        void navigate({
                          to: '/members/$id',
                          params: { id },
                          search: (old) => ({ ...old, tab: 'accounts' }),
                        })
                      }
                      onSplit={canWrite ? () => setSplitting(true) : undefined}
                    />
                    {pending[0] && (
                      <Link
                        to="/review"
                        search={reviewLink(pending[0])}
                        className="mt-3 flex items-center justify-between gap-3 rounded-sheet bg-accent-wash p-3 text-base md:hidden"
                      >
                        <span>
                          Possible match on {sourceName(pending[0].candidateSource)}
                          <span className="block text-fine text-muted">
                            {percent(pending[0].score)} match
                          </span>
                        </span>
                        <span className="font-medium text-accent-text">Review</span>
                      </Link>
                    )}
                  </div>
                  <Organisations member={data} />
                  <MemberSegments member={data} onAddTag={() => setAddingTag(true)} />
                  <div className="order-3 md:contents">
                    <MemberNotes
                      key={`notes-${data.memberId}`}
                      targetType="member"
                      targetId={data.memberId}
                      composeRequest={composeRequest}
                    />
                  </div>
                  <Profile key={data.memberId} member={data} revision={member.dataUpdatedAt} />
                  <div className="flex flex-col gap-2 py-2">
                    <MemberEnrichment member={data} />
                    <MemberRouting memberId={data.memberId} />
                    <MemberDeliveryHistory memberId={data.memberId} />
                    <MemberSinks memberId={data.memberId} />
                  </div>
                </aside>
              )}
            </div>
          </>
        ) : (
          <div role="status" aria-label="Loading member">
            <div className="flex items-center gap-4 border-b border-rule p-6">
              <span className="size-16 rounded-full bg-wash" />
              <div className="flex flex-col gap-2">
                <span className="h-6 w-60 bg-wash" />
                <span className="h-3 w-50 bg-wash" />
                <span className="h-3 w-80 bg-wash" />
              </div>
            </div>
            <div className="grid grid-cols-1 gap-6 p-4 md:grid-cols-[minmax(0,1fr)_420px] md:gap-12 md:p-6">
              <Skeleton />
              <Skeleton rows={4} label="Loading member context" />
            </div>
          </div>
        )}
      </ScrollPage>
      {data && (tab === 'accounts' || tab === 'history') && (
        <Overlay
          title={tab === 'history' ? 'Identity history' : 'Explain identity'}
          onClose={closeExplain}
          width="fixed right-0 top-0 h-dvh max-w-[720px] overflow-y-auto rounded-none"
        >
          {tab === 'accounts' && (
            <AccountsTab
              data={data}
              open={open}
              pending={pending}
              explainPending={explain.isPending}
              explainError={explain.error}
              setConfirm={setConfirm}
            />
          )}
          {(tab === 'history' || removed.length > 0) && (
            <HistoryTab
              open={tab === 'history' ? open : []}
              removed={removed}
              pending={explain.isPending}
              error={explain.error}
            />
          )}
        </Overlay>
      )}
      {canWrite && data && splitting && (
        <SplitAccount
          member={data}
          busy={split.isPending}
          onClose={() => setSplitting(false)}
          onRun={async (identityId, reason, neverAgain, dryRun) => {
            const result = await split.mutateAsync({
              memberId: data.memberId,
              identityId,
              reason,
              neverAgain,
              ...(dryRun ? { dryRun: true } : {}),
            });
            if (dryRun) {
              toast({
                message: `Would remove ${counted(result.linksRemoved, 'merge')}. Nothing saved.`,
              });
              return;
            }
            setSplitting(false);
            toast({ message: `${result.label} is on its own.` });
          }}
        />
      )}
      {canWrite && addingTag && (
        <AddTag
          busy={tagging.isPending}
          onClose={() => setAddingTag(false)}
          onAdd={async (tag) => {
            await tagging.mutateAsync({ memberId: id, tag });
            toast({ message: `Tagged “${tag}”.` });
            setAddingTag(false);
          }}
        />
      )}

      {erasing && data && isOwner && (
        <EraseMember
          key={data.memberId}
          memberId={data.memberId}
          name={name}
          onClose={() => setErasing(false)}
          onErased={() => {
            setErasing(false);
            toast({ message: 'Personal data erased.' });
            void navigate({ to: '/members' });
          }}
        />
      )}
      {canWrite && merging && <MergeWith from={{ id, name }} onClose={() => setMerging(false)} />}
      {isOwner && sending && (
        <SendCard
          name={name}
          busy={sendCard.isPending}
          agentBusy={sendToAgent.isPending}
          onClose={() => setSending(false)}
          onSendToAgent={async (destination) => {
            const result = await sendToAgent.mutateAsync({ memberId: id, ...destination });
            setSending(false);
            toast(agentSendToast(name, destination.destinationId, result));
          }}
          onSend={async (destination) => {
            const result = await sendCard.mutateAsync({ memberId: id, ...destination });
            setSending(false);
            toast(
              result.sent
                ? {
                    message: `${name}’s card is in ${receiptProvider(result.channelId)}.`,
                    ...(result.reason ? { detail: result.reason, tone: 'error' as const } : {}),
                  }
                : {
                    message: 'The card could not be sent.',
                    detail: result.reason ?? 'No reason given.',
                    tone: 'error',
                  },
            );
          }}
        />
      )}

      {canWrite && confirm !== null && (
        <ConfirmDialog
          confirmation={confirm}
          busy={unmerge.isPending || split.isPending}
          onClose={() => setConfirm(null)}
          onRun={async (reason, neverAgain, dryRun) => {
            if (confirm.kind === 'undo') {
              const result = await unmerge.mutateAsync({ linkId: confirm.linkId, reason });
              toast({
                message: result.removed ? 'Merge undone.' : 'That merge was already undone.',
                detail:
                  result.members.length > 1
                    ? `${confirm.label} are two people again.`
                    : 'Still one person — other merges are holding these accounts together.',
              });
            } else {
              const result = await split.mutateAsync({
                memberId: id,
                identityId: confirm.identityId,
                reason,
                neverAgain,
                ...(dryRun ? { dryRun: true } : {}),
              });
              if (dryRun) {
                toast({
                  message: `Would remove ${counted(result.linksRemoved, 'merge')}. Nothing saved.`,
                });
                return;
              }
              toast({
                message: `${result.label} is on its own.`,
                detail: `${result.linksRemoved} merge${result.linksRemoved === 1 ? '' : 's'} removed${
                  result.negativeGroupId === undefined
                    ? '.'
                    : ', and it will not be proposed against its former siblings again.'
                }`,
              });
            }
            setConfirm(null);
          }}
        />
      )}
    </>
  );
}
