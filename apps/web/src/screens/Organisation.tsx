import { Link, useNavigate, useParams, useRouterState, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type OrganisationDetail, type SinkList } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import {
  useOrganisationActivity,
  useOrganisationExclusion,
  useOrganisationPeople,
  useOrganisationSync,
} from '../api/queries/organisation-brief.js';
import {
  type MembersFilter,
  membersExportHref,
  useAllTags,
  useMembersTable,
  useOrganisation,
  useOrganisationAlias,
  useOrganisations,
  useSendOrganisationCard,
  useSendOrganisationToAgent,
  useSinks,
  useTagOrganisation,
} from '../api/queries.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { docsUrl } from '../lib/docs.js';
import { errorCopy } from '../lib/error-copy.js';
import { sourceName } from '../lib/language.js';
import { memberTotalLabel } from '../lib/member-total.js';
import { receiptProvider } from '../lib/messaging.js';
import { shortAgo } from '../lib/since.js';
import { Confirm } from '../ui/Confirm.js';
import { Fact, FactStrip } from '../ui/Facts.js';
import { viaLabel } from '../ui/LinkVia.js';
import { SelectionBar, useMemberSelection } from '../ui/MemberBulk.js';
import { MEMBER_COLUMNS, MemberTable, memberInclude, useColumns } from '../ui/MemberTable.js';
import { OrganisationCleanup } from '../ui/OrganisationCleanup.js';
import { Overlay } from '../ui/Overlay.js';
import {
  Avatar,
  Control,
  cx,
  Menu,
  MenuItem,
  MoreMenu,
  SourceChip,
  Tag,
} from '../ui/primitives.js';
import { Scope, ScopeStatus } from '../ui/Scope.js';
import { grouped, PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import { Sparkline } from '../ui/Sparkline.js';
import { useToast } from '../ui/Toast.js';
import { ToneSummary } from '../ui/ToneSummary.js';
import { Tooltip } from '../ui/Tooltip.js';
import { eventVerb } from './Activity.js';
import { CrmFacts } from './CrmFacts.js';
import { agentSendToast, SendCard } from './member/send-card.js';
import { Notes } from './Notes.js';
import { OrganisationCustomFields } from './OrganisationCustomFields.js';
import { monthYear } from './Organisations.js';

export const ORGANISATION_TABS = ['people', 'activity', 'notes', 'about'] as const;
const sectionLabel = 'text-section-m md:text-base font-semibold text-ink';
const actionLink = 'text-base font-semibold text-accent-text hover:underline';

export function Organisation() {
  const { key } = useParams({ from: '/organisations/$key' });
  return <OrganisationPage key={key} />;
}

function OrganisationPage() {
  const phone = usePhone();
  const hash = useRouterState({ select: (state) => state.location.hash });
  const { key } = useParams({ from: '/organisations/$key' });
  const search = useSearch({ from: '/organisations/$key' });
  const navigate = useNavigate();
  // In the URL, so a reload or Back keeps the scope somebody chose.
  const everyone = search.team === true;
  const teamSearch = everyone ? { team: true as const } : {};
  const setEveryone = (on: boolean) =>
    void navigate({
      to: '/organisations/$key',
      params: { key },
      search: {
        ...(search.tab ? { tab: search.tab } : {}),
        ...(on ? { team: true as const } : {}),
      },
    });
  const [compose, setCompose] = useState(0);
  const [details, setDetails] = useState(false);
  const [allNotes, setAllNotes] = useState(false);
  useEffect(() => {
    if (search.tab && search.tab !== 'people') {
      void navigate({
        to: '/organisations/$key',
        params: { key },
        search: search.team ? { team: true as const } : {},
        replace: true,
      });
    }
  }, [key, navigate, search.tab, search.team]);
  const [aliasing, setAliasing] = useState(false);
  const [aliasUndo, setAliasUndo] = useState<{ key: string; remove: boolean }>();
  const [excluding, setExcluding] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState(false);
  const sendCard = useSendOrganisationCard();
  const sendToAgent = useSendOrganisationToAgent();
  const query = useOrganisation(key, { team: false });
  const o = query.data;
  const session = useSession();
  const owner = activeWorkspace(session.data)?.role === 'owner';
  useEffect(() => {
    if (!owner) return;
    if (hash === 'alias') setAliasing(true);
    if (hash === 'exclude') setExcluding(true);
    if (hash === 'alias' || hash === 'exclude')
      void navigate({
        to: '/organisations/$key',
        params: { key },
        search,
        hash: '',
        replace: true,
      });
  }, [hash, owner, navigate, key, search]);
  const canWrite = useCanWrite();
  const sinks = useSinks();
  const organisationSinks =
    sinks.data?.sinks.filter((s) => s.subject === 'organisation' && s.enabled) ?? [];
  const exclusion = useOrganisationExclusion();
  const toast = useToast();
  const restore = () => {
    if (!o) return;
    exclusion.mutate(
      { id: o.key ?? o.id, restore: true },
      {
        onSuccess: () => {
          setRestoring(false);
          toast({ message: 'Restored' });
        },
      },
    );
  };
  const requestRestore = () => {
    if (organisationSinks.length) setRestoring(true);
    else restore();
  };
  const addNote = () => {
    setCompose((v) => v + 1);
    if (search.tab)
      void navigate({ to: '/organisations/$key', params: { key }, search: teamSearch });
  };
  const cleanup = o && owner && !o.exclusion && (
    <section className="space-y-3 py-5 md:px-6">
      <h3 className="text-section-m font-semibold md:text-base">
        {phone ? 'Wrong company?' : 'Admin · reversible'}
      </h3>
      <div className="flex flex-col rounded-sheet bg-panel md:flex-row md:flex-wrap md:rounded-none md:bg-transparent gap-2 max-md:[&_button]:w-full max-md:[&_button]:justify-between max-md:[&_button]:border-0 max-md:[&_button]:bg-transparent max-md:[&_button]:py-4">
        <Tooltip
          content={`Fold another domain or GitHub org into ${o.name ?? o.id}. Reversible from this page.`}
          docsHref={docsUrl('members/organisations', 'merge-two-names-for-one-company')}
        >
          <Control
            onClick={() => {
              setAliasUndo(undefined);
              setAliasing(true);
            }}
          >
            {phone ? 'Alias another organization here ›' : 'Alias…'}
          </Control>
        </Tooltip>
        <Tooltip
          content={`Remove ${o.name ?? o.id} from Organizations and every count, e.g. a freemail or agency domain. Reversible.`}
          docsHref={docsUrl('members/organisations', 'not-an-organisation')}
        >
          <Control
            onClick={() => {
              exclusion.reset();
              setExcluding(true);
            }}
          >
            {phone ? 'Not an organization ›' : 'Not an organization…'}
          </Control>
        </Tooltip>
      </div>
      {phone && <p className="text-fine text-muted">Both can be undone here.</p>}
    </section>
  );
  const notFound = query.error instanceof ApiError && query.error.code === 'NOT_FOUND';
  return (
    <>
      <PageHeader
        parent={{ label: 'Organizations', to: '/organisations' }}
        title={o?.name ?? key}
        phoneActions={
          <MoreMenu label="Organization actions">
            {(close) => (
              <>
                <MenuItem
                  onClick={() => {
                    setEveryone(!everyone);
                    close();
                  }}
                >
                  {everyone ? 'Community only' : 'Include team'}
                </MenuItem>
                {/* The same gate and resets as the desktop buttons in `cleanup`. */}
                {owner && o && !o.exclusion && (
                  <>
                    <MenuItem
                      onClick={() => {
                        setAliasUndo(undefined);
                        setAliasing(true);
                        close();
                      }}
                    >
                      Alias…
                    </MenuItem>
                    <MenuItem
                      onClick={() => {
                        exclusion.reset();
                        setExcluding(true);
                        close();
                      }}
                    >
                      Not an organization…
                    </MenuItem>
                  </>
                )}
              </>
            )}
          </MoreMenu>
        }
        actions={
          <>
            <Scope
              value={everyone ? 'everyone' : 'community'}
              options={['community', 'everyone']}
              onChange={(v) => setEveryone(v === 'everyone')}
            />
            <a
              href={membersExportHref({
                organisation: o?.key ?? key,
                team: everyone ? undefined : false,
              })}
              className="pressable rounded-control border border-input-rule px-2.5 py-1.5 text-base"
            >
              Export CSV
            </a>
            {owner && (
              <Tooltip
                content="Posts this organization's card to Slack or Teams, or sends it to an agent. Your own staff are left out; no emails, no message text."
                docsHref={docsUrl('routing/member-card', 'send-an-organizations-card')}
              >
                <Control disabled={!o} onClick={() => setSending(true)}>
                  Send to…
                </Control>
              </Tooltip>
            )}
            {canWrite && (
              <Control variant="accent" disabled={!o} onClick={addNote}>
                Add note
              </Control>
            )}
          </>
        }
      />
      <ScrollPage>
        {query.isPending && (
          <div
            role="status"
            aria-label="Loading organization"
            className="grid grow md:grid-cols-[minmax(0,1fr)_340px]"
          >
            <div className="space-y-6 p-6">
              <div className="h-7 w-64 animate-pulse bg-wash" />
              <div className="h-24 animate-pulse bg-wash" />
              {['a', 'b', 'c', 'd', 'e'].map((id) => (
                <div key={id} className="h-row-compact animate-pulse bg-wash" />
              ))}
            </div>
            <div className="border-l border-rule p-6">
              <div className="h-40 animate-pulse bg-wash" />
            </div>
          </div>
        )}
        {query.isError && (
          <div role="alert" className="space-y-3 px-6 py-6 text-base">
            <p>
              {notFound
                ? `No organization ${key} in this workspace`
                : "Couldn't load this organization. Try again."}
            </p>
            {notFound ? (
              <Link to="/organisations" className={actionLink}>
                Back to Organizations
              </Link>
            ) : (
              <Control onClick={() => void query.refetch()}>Retry</Control>
            )}
          </div>
        )}
        {o && (
          <>
            {search.tab === 'people' && (
              <nav className="flex gap-5 border-b border-rule px-6 py-3 text-base">
                <Link
                  to="/organisations/$key"
                  params={{ key }}
                  search={teamSearch}
                  className={actionLink}
                >
                  Overview
                </Link>
                <span className="font-semibold capitalize">{search.tab}</span>
                <Link
                  to="/members"
                  search={{
                    organisation: o.key ?? o.id,
                    ...(everyone ? { team: true as const } : {}),
                  }}
                  className="ml-auto text-accent-text"
                >
                  View in Members
                </Link>
              </nav>
            )}
            <div className="flex min-h-0 grow flex-col xl:flex-row">
              <div className="min-w-0 grow space-y-6 px-4 py-4 md:px-6 md:py-6 xl:px-8">
                <div className="flex flex-wrap items-center gap-3">
                  <Avatar
                    name={o.name ?? o.id}
                    organisationId={o.id}
                    hasLogo={o.hasLogo}
                    className="max-md:size-16! max-md:rounded-sheet"
                    size={40}
                  />
                  <div className="min-w-0 flex-1 space-y-1 md:space-y-0 md:contents">
                    <h2 className="text-hero md:text-head font-semibold text-ink">
                      {o.name ?? o.id}
                    </h2>
                    <Tooltip
                      content={`Worked out by Datum from ${o.domain ? `work-email domain @${o.domain}` : ''}${o.domain && o.githubLogin ? ' and ' : ''}${o.githubLogin ? `GitHub org ${o.githubLogin}` : ''}.`}
                      docsHref={docsUrl('members/organisations')}
                    >
                      <span className="text-base text-muted">
                        {o.domain ?? `github.com/${o.githubLogin ?? ''}`}
                      </span>
                    </Tooltip>
                  </div>
                  <OrganisationTags key={o.id} id={o.id} tags={o.tags} />
                  {o.employees !== undefined && (
                    <span className="text-fine text-muted">~{grouped(o.employees)} employees</span>
                  )}
                </div>
                {phone && canWrite && (
                  <div className="flex flex-wrap gap-2">
                    <Control variant="accent" onClick={addNote}>
                      Add note
                    </Control>
                    {owner && <Control onClick={() => setSending(true)}>Send to…</Control>}
                  </div>
                )}
                {o.exclusion ? (
                  <section
                    className="space-y-3 border-y border-rule py-4"
                    aria-label="Excluded organization"
                  >
                    <p className="text-base">
                      Marked not an organization by{' '}
                      {o.exclusion.excludedBy.type === 'user'
                        ? 'a team member'
                        : o.exclusion.excludedBy.type}{' '}
                      on {new Date(o.exclusion.excludedAt).toLocaleDateString('en-GB')}
                    </p>
                    {o.exclusion.reason && (
                      <p className="text-fine text-muted">{o.exclusion.reason}</p>
                    )}
                    {owner && (
                      <Control
                        disabled={exclusion.isPending || sinks.isPending || sinks.isError}
                        onClick={requestRestore}
                      >
                        Restore
                      </Control>
                    )}
                    {exclusion.error && <p role="alert">{errorCopy(exclusion.error).message}</p>}
                    {sinks.isError && (
                      <p role="alert">
                        Couldn't check CRM records.{' '}
                        <Control onClick={() => void sinks.refetch()}>Retry</Control>
                      </p>
                    )}
                  </section>
                ) : (
                  <>
                    <div
                      className="space-y-2 max-md:[&_dl]:grid-cols-3 max-md:[&_dl>div:nth-child(3)]:hidden max-md:[&_dl>div:nth-child(5)]:hidden max-md:[&_dl>div:first-child]:order-3"
                      data-testid="organisation-summary"
                    >
                      {phone && (
                        <p className="flex justify-between text-base text-muted">
                          <span>Last 90 days</span>
                          <span>Team left out</span>
                        </p>
                      )}
                      <FactStrip label="Key facts" columns="auto">
                        <Kpi
                          value={grouped(o.members)}
                          label={phone ? 'Members' : 'Community members'}
                          tip={`People at ${o.name ?? o.id} in your community. Your own team is left out.`}
                          docsHref={docsUrl('members/organisations', 'your-team-is-left-out')}
                        />
                        {o.activeMembers90d !== undefined && (
                          <Kpi
                            value={grouped(o.activeMembers90d)}
                            label={phone ? 'Active' : 'Active 90d'}
                            tip="Community members here with at least one contribution in the last 90 days."
                          />
                        )}
                        <Kpi
                          value={`${o.growth12w > 0 ? '+' : ''}${grouped(o.growth12w)}`}
                          positive={o.growth12w > 0}
                          label="New in 12 weeks"
                          tip="Community members here first seen in the last twelve weeks."
                        />
                        <Kpi
                          value={grouped(o.activity90d)}
                          label={phone ? 'Activity' : 'Activity events 90d'}
                          tip="All community activity in the last 90 days, including lifecycle and membership events."
                        />
                        <Kpi
                          value={monthYear(o.firstSeen)}
                          label="First seen"
                          tip="When the first community member here appeared. Compare it with when your CRM created the account."
                          docsHref={docsUrl('members/organisations', 'browse-organisations')}
                        />
                      </FactStrip>
                      {!!o.teamExcluded && <ScopeStatus compact teamExcluded={o.teamExcluded} />}
                    </div>
                    {phone && !!o.activeTrend12w?.length && (
                      <div className="space-y-2">
                        <div className="[&>span]:w-full [&_[role=img]]:w-full [&_[role=img]>span]:flex-1">
                          <Sparkline
                            values={o.activeTrend12w}
                            label="Active community members per week, last 12 weeks"
                            height={60}
                            barWidth={20}
                            gap={5}
                            quiet
                          />
                        </div>
                        <div className="flex justify-between font-mono text-cap text-muted">
                          {trendMonths().map((month) => (
                            <span key={month}>{month}</span>
                          ))}
                        </div>
                        <p className="text-fine text-muted">
                          Active community members per week · last 12 weeks. {grouped(o.growth12w)}{' '}
                          new members in that time.
                        </p>
                      </div>
                    )}
                    {o.members === 0 && o.teamExcluded > 0 && !everyone && (
                      <p className="text-base text-muted">
                        Only your team works here{' '}
                        <button
                          type="button"
                          className={actionLink}
                          onClick={() => setEveryone(true)}
                        >
                          Show everyone
                        </button>
                      </p>
                    )}
                    {search.tab !== 'people' && (
                      <>
                        <KeyPeople organisation={o} everyone={everyone} />
                        {phone && cleanup}
                        <RecentActivity organisation={o} everyone={everyone} />
                        <LinksThatBroughtPeople organisation={o} everyone={everyone} />
                      </>
                    )}
                    {search.tab === 'people' && (
                      <People
                        organisationKey={o.key ?? o.id}
                        withTeam={everyone}
                        onTeamChange={setEveryone}
                      />
                    )}
                    {details && (
                      <>
                        <ToneSummary organisation={o.key ?? o.id} />
                        <OrganisationCustomFields key={`fields:${o.id}`} organisation={o} />
                        {o.domain && <CrmFacts domain={o.domain} inline />}
                        {!!o.sourceAssertions?.length && (
                          <section className="space-y-2 text-fine text-muted">
                            <Tooltip
                              content="Matched by exact domain; community counts remain derived from your graph."
                              docsHref={docsUrl('members/organisations')}
                            >
                              <h3 className="font-medium text-ink">
                                Imported Common Room assertions
                              </h3>
                            </Tooltip>
                            {o.sourceAssertions.map((a) => (
                              <p key={`${a.migrationId}:${a.sourceId}`}>
                                {a.name ?? a.domain} · snapshot {a.extractedAt.slice(0, 10)}
                                {a.reportedEmployees !== null
                                  ? ` · ${grouped(a.reportedEmployees)} reported employees`
                                  : ''}
                                {a.reportedContacts !== null
                                  ? ` · ${grouped(a.reportedContacts)} reported contacts`
                                  : ''}
                              </p>
                            ))}
                          </section>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
              <aside className="shrink-0 border-t border-rule xl:w-[340px] xl:border-t-0 xl:border-l">
                <Notes
                  key={o.id}
                  compact
                  compose={compose}
                  targetType="organisation"
                  targetId={o.id}
                  allNotes={
                    <button type="button" onClick={() => setAllNotes(true)} className={actionLink}>
                      All notes
                    </button>
                  }
                />
                <section className="space-y-3 border-b border-rule px-6 py-5">
                  <h3 className={sectionLabel}>About</h3>
                  <dl className="space-y-3 text-base">
                    {o.domain && <AboutRow label="Domain">{o.domain}</AboutRow>}
                    {o.githubLogin && <AboutRow label="GitHub org">{o.githubLogin}</AboutRow>}
                    {(o.aliases ?? []).map((alias) => (
                      <AboutRow
                        key={alias}
                        label={alias.startsWith('domain:') ? 'Domain' : 'GitHub org'}
                      >
                        {alias.replace(/^(domain:|github:)/, '')}
                      </AboutRow>
                    ))}
                    {sinks.isPending && <AboutRow label="CRM sync">—</AboutRow>}
                    {sinks.isError && (
                      <AboutRow label="CRM sync">
                        Couldn't read sync status{' '}
                        <Control onClick={() => void sinks.refetch()}>Retry</Control>
                      </AboutRow>
                    )}
                    {organisationSinks.map((sink) => (
                      <OrganisationSync key={sink.id} id={o.id} sink={sink} />
                    ))}
                    <AboutRow label="Sources">
                      {Object.entries(o.sources)
                        .filter(([, n]) => n > 0)
                        .map(([s]) => sourceName(s))
                        .join(', ') || '—'}
                    </AboutRow>
                  </dl>
                  <button
                    type="button"
                    aria-expanded={details}
                    onClick={() => setDetails((value) => !value)}
                    className={actionLink}
                  >
                    {details ? 'Fewer details' : 'More details'}
                  </button>
                </section>
                {!phone && cleanup}
              </aside>
            </div>
            {allNotes && (
              <Overlay title="All notes" onClose={() => setAllNotes(false)}>
                <Notes targetType="organisation" targetId={o.id} />
              </Overlay>
            )}
            {aliasing && (
              <OrganisationAliases
                key={aliasUndo ? `${aliasUndo.key}:${aliasUndo.remove}` : 'new'}
                {...(aliasUndo ? { undo: aliasUndo } : {})}
                onUndo={(key, remove) => {
                  setAliasUndo({ key, remove });
                  setAliasing(true);
                }}
                canonical={o.key ?? o.id}
                name={o.name ?? o.id}
                aliases={o.aliases ?? []}
                sinks={organisationSinks}
                sinksReady={sinks.isSuccess}
                onClose={() => setAliasing(false)}
              />
            )}
            {excluding && (
              <Overlay
                title="Not an organization?"
                onClose={() => !exclusion.isPending && setExcluding(false)}
                width="max-w-[480px]"
              >
                <p className="text-base">
                  {o.name ?? o.id} will leave Organizations, saved organization sets and every
                  count. {o.members} people keep their profiles.
                </p>
                <OrganisationCleanup />
                {sinks.isError && (
                  <p role="alert">
                    Couldn't check CRM records.{' '}
                    <Control onClick={() => void sinks.refetch()}>Retry</Control>
                  </p>
                )}
                <label className="flex flex-col gap-2 text-base">
                  Reason (optional)
                  <textarea
                    maxLength={500}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    className="rounded-control border border-input-rule bg-ground p-2"
                  />
                </label>
                {exclusion.error && <p role="alert">{errorCopy(exclusion.error).message}</p>}
                <div className="flex justify-end gap-2">
                  <Control disabled={exclusion.isPending} onClick={() => setExcluding(false)}>
                    Cancel
                  </Control>
                  <Control
                    disabled={exclusion.isPending || !sinks.isSuccess}
                    onClick={() =>
                      exclusion.mutate(
                        { id: o.key ?? o.id, ...(reason.trim() ? { reason: reason.trim() } : {}) },
                        {
                          onSuccess: () => {
                            setExcluding(false);
                            toast({
                              message: 'Marked not an organization',
                              action: { label: 'Undo', run: requestRestore },
                            });
                          },
                        },
                      )
                    }
                  >
                    Exclude organization
                  </Control>
                </div>
              </Overlay>
            )}
            {owner && sending && (
              <SendCard
                name={o.name ?? o.id}
                subject="organisation"
                busy={sendCard.isPending}
                agentBusy={sendToAgent.isPending}
                onClose={() => setSending(false)}
                onSendToAgent={async (destination) => {
                  const result = await sendToAgent.mutateAsync({
                    organisation: o.id,
                    ...destination,
                  });
                  setSending(false);
                  toast(agentSendToast(o.name ?? o.id, destination.destinationId, result));
                }}
                onSend={async (destination) => {
                  const result = await sendCard.mutateAsync({ organisation: o.id, ...destination });
                  setSending(false);
                  toast(
                    result.sent
                      ? {
                          message: `${o.name ?? o.id}’s card is in ${receiptProvider(result.channelId)}.`,
                          ...(result.reason
                            ? { detail: result.reason, tone: 'error' as const }
                            : {}),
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
            {restoring && (
              <Confirm
                title={`Restore ${o.name ?? o.id}?`}
                action="Restore organization"
                busy={exclusion.isPending}
                onClose={() => setRestoring(false)}
                onConfirm={restore}
              >
                Re-create the company record in {organisationSinks.map((s) => s.name).join(', ')}.
                {exclusion.error && <span role="alert"> {errorCopy(exclusion.error).message}</span>}
              </Confirm>
            )}
          </>
        )}
      </ScrollPage>
    </>
  );
}

function Kpi({
  value,
  label,
  tip,
  docsHref,
  positive,
}: {
  value: string;
  label: string;
  tip: string;
  docsHref?: string;
  positive?: boolean;
}) {
  return (
    <Fact
      value={value}
      {...(positive ? { positive } : {})}
      label={
        <Tooltip content={tip} docsHref={docsHref ?? docsUrl('members/organisations')} mark="none">
          <span>{label}</span>
        </Tooltip>
      }
    />
  );
}
function AboutRow({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[84px_minmax(0,1fr)] gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className="break-words text-ink">{children}</dd>
    </div>
  );
}
function OrganisationSync({ id, sink }: { id: string; sink: SinkList['sinks'][number] }) {
  const query = useOrganisationSync(id, sink.id);
  const delivery = query.data?.deliveries[0];
  return (
    <AboutRow
      label={
        <Tooltip
          content={`Written by the ${sink.name} sink. The time is the last successful write.`}
          docsHref={docsUrl('sinks/organisations', 'what-each-company-carries')}
        >
          CRM sync
        </Tooltip>
      }
    >
      <Link to="/settings" search={{ section: 'destinations' }} className="text-accent-text">
        {sink.name}
      </Link>
      <div
        className={cx(
          'mt-0.5 text-fine',
          delivery?.status === 'failed' || delivery?.status === 'skipped'
            ? 'text-danger'
            : 'text-muted',
        )}
      >
        {query.isPending
          ? '—'
          : query.isError
            ? "Couldn't read sync status"
            : delivery?.status === 'failed' || delivery?.status === 'skipped'
              ? 'Sync failed'
              : delivery?.status === 'pending'
                ? 'Syncing…'
                : delivery?.sentAt
                  ? `synced ${shortAgo(delivery.sentAt)} ago`
                  : 'Not synced yet'}
      </div>
    </AboutRow>
  );
}
function KeyPeople({
  organisation: o,
  everyone,
}: {
  organisation: OrganisationDetail;
  everyone: boolean;
}) {
  const phone = usePhone();
  const tags = useAllTags('champion');
  const hasChampion = tags.data?.some((t) => t.name.toLowerCase() === 'champion') ?? false;
  const top = useOrganisationPeople(o.key ?? o.id, everyone);
  const champions = useOrganisationPeople(o.key ?? o.id, everyone, true, hasChampion);
  // Load every page so every champion is listed.
  useEffect(() => {
    if (hasChampion && champions.hasNextPage && !champions.isFetching && !champions.isError)
      void champions.fetchNextPage();
  }, [
    hasChampion,
    champions.hasNextPage,
    champions.isFetching,
    champions.isError,
    champions.fetchNextPage,
  ]);
  const leaders = top.data?.pages[0]?.members ?? [];
  const topPage = top.data?.pages[0];
  const peopleTotal = topPage?.total === undefined ? undefined : memberTotalLabel(topPage);
  const people = [
    ...new Map(
      [
        ...leaders,
        ...(hasChampion ? (champions.data?.pages.flatMap((p) => p.members) ?? []) : []),
      ].map((p) => [p.memberId, p]),
    ).values(),
  ];
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className={sectionLabel}>
          Key people{' '}
          <span className="text-fine font-normal text-muted">
            {phone ? peopleTotal : `· 5 most active${hasChampion ? ' and champions' : ''}`}
          </span>
        </h3>
        <Link
          to="/organisations/$key"
          params={{ key: o.key ?? o.id }}
          search={{ tab: 'people', ...(everyone ? { team: true as const } : {}) }}
          className={actionLink}
        >
          {phone ? 'See all' : <>People{peopleTotal !== undefined && ` (${peopleTotal})`} →</>}
        </Link>
      </div>
      {(top.isError || (hasChampion && champions.isError) || tags.isError) && (
        <p role="alert" className="text-base">
          Couldn't load key people{' '}
          <Control
            onClick={() => {
              void top.refetch();
              void tags.refetch();
              if (hasChampion) void champions.refetch();
            }}
          >
            Retry
          </Control>
        </p>
      )}
      <table className="w-full table-fixed border-collapse text-cell">
        <caption className="sr-only">Key people</caption>
        <thead className="hidden md:table-header-group">
          <tr className="h-7 border-b border-rule text-left text-fine font-normal text-muted">
            <th className="w-[37%] font-normal">Person</th>
            <th className="w-[21%] font-normal">
              <Tooltip
                content="The five most active here over twelve weeks, plus everyone tagged champion."
                docsHref={docsUrl('members/organisations')}
              >
                Why
              </Tooltip>
            </th>
            <th className="w-[24%] font-normal">Accounts</th>
            <th className="w-[8%] text-right font-normal">12 wk</th>
            <th className="w-[10%] text-right font-normal">Last seen</th>
          </tr>
        </thead>
        <tbody>
          {top.isPending &&
            ['a', 'b', 'c', 'd', 'e'].map((id) => (
              <tr key={id} className="h-16 md:h-row-compact border-b border-rule">
                <td colSpan={5}>
                  <span className="block h-4 animate-pulse bg-wash" />
                </td>
              </tr>
            ))}
          {!top.isPending && !top.isError && people.length === 0 && (
            <tr>
              <td colSpan={5} className="py-4 text-muted">
                Nobody here has been active yet.
              </td>
            </tr>
          )}
          {people.map((p) => {
            const rank = leaders.findIndex((l) => l.memberId === p.memberId);
            const championTag = p.tags?.find((name) => name.toLowerCase() === 'champion');
            const sources = [...new Set(p.accounts?.map((a) => a.source) ?? [])];
            return (
              <tr key={p.memberId} className="h-16 md:h-row-compact border-b border-rule">
                <td className="py-1.5 pr-2">
                  <Link
                    to="/members/$id"
                    params={{ id: p.memberId }}
                    className="flex items-center gap-2.5"
                  >
                    <span
                      aria-hidden="true"
                      className="flex size-7 shrink-0 items-center justify-center rounded-full bg-clay text-fine font-semibold text-solid-ink"
                    >
                      {p.name?.slice(0, 1)}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-row font-medium">
                        {p.name ?? 'Unnamed member'}
                      </span>
                      {p.title && (
                        <span className="block truncate text-fine text-muted">
                          {p.title}
                          {phone && championTag ? ` · ${championTag}` : ''}
                        </span>
                      )}
                    </span>
                  </Link>
                </td>
                <td className="hidden md:table-cell pr-2 text-fine text-muted">
                  {championTag && <Tag>{championTag}</Tag>} {rank >= 0 && `#${rank + 1} active`}
                </td>
                <td className="hidden md:table-cell">
                  <span className="flex flex-wrap gap-1">
                    {sources.slice(0, 2).map((s) => (
                      <SourceChip key={s} kind={s}>
                        {sourceName(s)}
                      </SourceChip>
                    ))}
                    {sources.length > 2 && (
                      <span className="text-fine text-muted">+{sources.length - 2}</span>
                    )}
                  </span>
                </td>
                <td className="w-16 md:w-auto text-right text-base tabular-nums">
                  {p.activityCount === undefined || p.activityCount === null
                    ? '—'
                    : grouped(p.activityCount)}
                  {phone && (
                    <span className="block text-fine text-muted">{shortAgo(p.lastSeen)}</span>
                  )}
                </td>
                <td className="hidden md:table-cell text-right text-muted">
                  {shortAgo(p.lastSeen)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
function RecentActivity({
  organisation: o,
  everyone,
}: {
  organisation: OrganisationDetail;
  everyone: boolean;
}) {
  const query = useOrganisationActivity(o.key ?? o.id, everyone);
  return (
    <section>
      <div className="flex items-center justify-between border-b border-rule pb-2">
        <Tooltip
          content="Titles only. Datum never stores message text."
          docsHref={docsUrl('getting-started/concepts', 'activity')}
        >
          <h3 className={sectionLabel}>Recent activity</h3>
        </Tooltip>
        <Link
          to="/activity"
          search={{
            view: 'all',
            organisation: o.key ?? o.id,
            ...(everyone ? { team: true as const } : {}),
          }}
          className={actionLink}
        >
          All activity →
        </Link>
      </div>
      {query.isPending &&
        ['a', 'b', 'c', 'd', 'e'].map((id) => (
          <div key={id} className="h-row-compact animate-pulse bg-wash" />
        ))}
      {query.isError && (
        <p role="alert" className="text-base">
          Couldn't load activity <Control onClick={() => void query.refetch()}>Retry</Control>
        </p>
      )}
      {query.data?.events.length === 0 && (
        <p className="text-base text-muted">No activity from {o.name ?? o.id} yet.</p>
      )}
      {query.data?.events.map((event) => (
        <article
          key={event.id}
          className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 py-3 md:py-0 md:h-row-compact md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,2fr)_minmax(0,1fr)_40px] items-center md:gap-3 border-b border-rule text-cell"
        >
          <Link to="/members/$id" params={{ id: event.memberId }} className="truncate font-medium">
            {event.actorName ?? 'Member'}
          </Link>
          <span className="hidden md:block truncate text-muted">{eventVerb(event.type)}</span>
          <div className="col-start-1 row-start-2 flex min-w-0 items-center gap-2 md:col-auto md:row-auto">
            <span className="truncate">{event.title ?? ''}</span>
            {event.needsReply && (
              <Tooltip
                content="A question from outside the team, unanswered past your reply window."
                docsHref={docsUrl('activity', 'read-the-status-on-a-row')}
                mark="none"
              >
                <span className="shrink-0 rounded-chip bg-wash px-1.5 py-0.5 text-fine whitespace-nowrap">
                  Needs a reply
                </span>
              </Tooltip>
            )}
          </div>
          <span className="col-start-1 row-start-3 truncate text-muted md:col-auto md:row-auto">
            <SourceIcon decorative kind={event.source} size={12} /> {sourceName(event.source)}
            {event.ref?.startsWith('#') ? ` · ${event.ref}` : ''}
          </span>
          <span className="col-start-2 row-start-1 text-right whitespace-nowrap text-muted md:col-auto md:row-auto">
            {shortAgo(event.occurredAt)}
          </span>
        </article>
      ))}
    </section>
  );
}
/**
 * The tracked links that brought this organisation's people in (ADR 0046):
 * people here who clicked each, and their conversions credited to it. On
 * `get_organisation` while links are on; nothing renders otherwise. "Everyone"
 * reads the same rollup with your team counted.
 */
function LinksThatBroughtPeople({
  organisation: o,
  everyone,
}: {
  organisation: OrganisationDetail;
  everyone: boolean;
}) {
  const withTeam = useOrganisation(
    everyone && o.links !== undefined ? (o.key ?? o.id) : undefined,
    {
      team: true,
    },
  );
  const links = everyone ? withTeam.data?.links : o.links;
  if (!links || links.length === 0) return null;
  return (
    <section className="space-y-2">
      <h3 className={sectionLabel}>Links that brought people in</h3>
      <table className="w-full table-fixed border-collapse text-cell">
        <caption className="sr-only">Links that brought people in</caption>
        <thead>
          <tr className="h-7 border-b border-rule text-left text-fine font-normal text-muted">
            <th className="font-normal">Link</th>
            <th className="w-[18%] text-right font-normal">People</th>
            <th className="w-[18%] text-right font-normal">Conversions</th>
          </tr>
        </thead>
        <tbody>
          {links.map((link) => (
            <tr key={link.linkId} className="h-9 border-b border-rule">
              <td className="truncate pr-2">
                <Link
                  to="/links/$id"
                  params={{ id: link.linkId }}
                  className="hover:text-accent-text hover:underline"
                >
                  {viaLabel(link)}
                </Link>
              </td>
              <td className="text-right text-base tabular-nums">{grouped(link.people)}</td>
              <td className="text-right text-base tabular-nums">{grouped(link.conversions)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
function OrganisationTags({ id, tags }: { id: string; tags: readonly string[] }) {
  const phone = usePhone();
  const canWrite = useCanWrite();
  const tagging = useTagOrganisation();
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const input = useRef<HTMLInputElement>(null);
  // Focus follows the click that opened the field, not the page load.
  useEffect(() => {
    if (adding) input.current?.focus();
  }, [adding]);
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="organisation-tags">
      {tags.map((t) => (
        <Tag
          key={t}
          onRemove={
            canWrite
              ? () =>
                  /*
                   * Use each call's promise: `mutate`'s per-call callbacks
                   * belong to the latest call only, so concurrent removals
                   * would otherwise lose earlier toasts and refusals.
                   */
                  tagging.mutateAsync({ organisation: id, tag: t, remove: true }).then(
                    () =>
                      toast({
                        message: `Removed “${t}”.`,
                        action: {
                          label: 'Undo',
                          run: async () => {
                            try {
                              await tagging.mutateAsync({ organisation: id, tag: t });
                            } catch (error) {
                              toast({ message: errorCopy(error).message, tone: 'error' });
                            }
                          },
                        },
                      }),
                    (e: unknown) =>
                      toast({ message: e instanceof Error ? e.message : String(e), tone: 'error' }),
                  )
              : undefined
          }
        >
          {t}
        </Tag>
      ))}
      {canWrite &&
        (adding ? (
          <form
            className="inline-flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              const tag = draft.trim();
              if (tag === '') return;
              // Per-call handling keeps a concurrent chip removal from taking
              // this call's toast and close.
              tagging.mutateAsync({ organisation: id, tag }).then(
                () => {
                  toast({ message: `Tagged “${tag}”.` });
                  if (draftRef.current.trim() === tag) {
                    setDraft('');
                    setAdding(false);
                  }
                },
                // Explain a refusal while keeping the field open for
                // correction.
                (e: unknown) =>
                  toast({ message: e instanceof Error ? e.message : String(e), tone: 'error' }),
              );
            }}
          >
            <input
              aria-label="Tag this organization"
              value={draft}
              ref={input}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setAdding(false);
              }}
              placeholder="customer"
              className="w-[140px] rounded-control border border-input-rule bg-ground px-2 py-[3px] text-badge text-ink outline-none focus:border-accent"
            />
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="pressable rounded-control border border-input-rule px-3 py-2 text-base text-ink md:rounded-chip md:border-dashed md:border-faint md:px-[7px] md:py-[2px] md:text-badge md:text-muted hover:text-ink"
          >
            {phone ? 'Tag' : '+ tag'}
          </button>
        ))}
    </div>
  );
}

/** The people who work there: the Members table, narrowed by organisation. */
function People({
  organisationKey,
  withTeam,
  onTeamChange,
}: {
  organisationKey: string;
  withTeam: boolean;
  onTeamChange: (value: boolean) => void;
}) {
  const columns = useColumns(
    'ocmgr.columns.organisation-people',
    MEMBER_COLUMNS.map((c) => c.key),
    ['organisation'],
  );
  const filter: MembersFilter = useMemo(
    () => ({
      organisation: organisationKey,
      team: withTeam ? undefined : false,
      sort: 'last_seen',
    }),
    [organisationKey, withTeam],
  );
  const query = useMembersTable(filter, memberInclude(columns));
  const pages = query.data?.pages ?? [];
  const members = pages.flatMap((p) => p.members);
  const firstPage = pages[0];
  const totalLabel = firstPage?.total === undefined ? undefined : memberTotalLabel(firstPage);
  const selection = useMemberSelection();
  const clearSelection = selection.clear;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new scope is a new list.
  useEffect(() => clearSelection(), [organisationKey, withTeam]);
  return (
    <>
      <div className="flex min-h-toolbar shrink-0 flex-wrap items-center gap-2 border-b border-rule px-6 py-2.5">
        <p className="text-base text-muted">
          {totalLabel === undefined ? (
            'Reading…'
          ) : (
            <>
              <span className="font-semibold text-ink">{totalLabel}</span>{' '}
              {withTeam ? 'people, your team included' : 'people from the community'}
            </>
          )}
        </p>
        <Scope
          value={withTeam ? 'everyone' : 'community'}
          options={['community', 'everyone']}
          onChange={(v) => onTeamChange(v === 'everyone')}
        />
        <div className="grow" />
        <a
          href={membersExportHref(filter)}
          className="pressable inline-flex items-center rounded-control border border-rule px-2.5 py-[7px] text-base text-ink hover:bg-wash"
        >
          Export CSV
        </a>
        <Menu label="Columns">
          {() =>
            MEMBER_COLUMNS.map((c) => (
              <MenuItem
                key={c.key}
                selected={columns.shown(c.key)}
                onClick={() => columns.toggle(c.key)}
              >
                {c.label}
              </MenuItem>
            ))
          }
        </Menu>
      </div>
      <MemberTable
        members={members}
        columns={columns}
        segmentIds={new Map()}
        pending={query.isPending}
        error={query.error}
        caption="The people in this organization."
        selection={selection}
        empty={withTeam ? 'Nobody in this organization.' : 'Nobody from the community here.'}
      />
      {query.hasNextPage && (
        <div className="flex shrink-0 items-center gap-3 border-t border-rule px-6 py-3">
          <button
            type="button"
            onClick={() => void query.fetchNextPage()}
            disabled={query.isFetching}
            className="pressable rounded-control border border-rule px-2.5 py-[7px] text-base text-ink hover:bg-wash disabled:opacity-45"
          >
            {query.isFetching ? 'Loading…' : 'Show more'}
          </button>
          <span className="text-fine text-muted">
            {grouped(members.length)} of {totalLabel ?? grouped(members.length)} loaded
          </span>
        </div>
      )}
      <SelectionBar
        selection={selection}
        filter={filter}
        total={firstPage?.total}
        totalCapped={firstPage?.totalCapped ?? false}
      />
    </>
  );
}

function OrganisationAliases({
  canonical,
  name,
  aliases,
  sinks,
  sinksReady,
  onClose,
  undo,
  onUndo,
}: {
  canonical: string;
  name: string;
  aliases: string[];
  sinks: SinkList['sinks'];
  sinksReady: boolean;
  onClose: () => void;
  undo?: { key: string; remove: boolean };
  onUndo: (key: string, remove: boolean) => void;
}) {
  const [alias, setAlias] = useState('');
  const [confirmedAlias, setConfirmedAlias] = useState<string | undefined>(
    undo && !undo.remove ? undo.key : undefined,
  );
  const [removing, setRemoving] = useState<string | undefined>(undo?.remove ? undo.key : undefined);
  const [shapeError, setShapeError] = useState(false);
  const mutation = useOrganisationAlias();
  const matches = useOrganisations({ query: alias }, !!alias.trim());
  const toast = useToast();
  const perform = (key: string, remove = false) =>
    mutation.mutate(
      { canonical, alias: key, remove },
      {
        onSuccess: () => {
          setConfirmedAlias(undefined);
          setRemoving(undefined);
          if (!remove) setAlias((current) => (current === key ? '' : current));
          toast({
            message: remove ? `Removed alias ${key}` : `Aliased ${key} to ${name}`,
            action: {
              label: 'Undo',
              run: async () => {
                if (remove || sinks.length > 0) {
                  onUndo(key, !remove);
                  return;
                }
                try {
                  await mutation.mutateAsync({ canonical, alias: key, remove: !remove });
                } catch (error) {
                  toast({ message: errorCopy(error).message, tone: 'error' });
                }
              },
            },
          });
        },
      },
    );
  return (
    <Overlay
      title={`Alias to ${name}`}
      onClose={() => !mutation.isPending && onClose()}
      width="max-w-[480px]"
    >
      {aliases.map((key) => (
        <div key={key} className="flex items-center justify-between gap-2 text-base">
          <span>{key}</span>
          <Control
            disabled={mutation.isPending || !sinksReady}
            onClick={() => (sinks.length ? setRemoving(key) : perform(key, true))}
          >
            Remove
          </Control>
        </div>
      ))}
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          mutation.reset();
          if (!ALIAS_KEY.test(alias.trim())) {
            setShapeError(true);
            return;
          }
          setConfirmedAlias(alias.trim());
        }}
      >
        <label className="flex flex-col gap-2 text-base">
          Organization to fold in
          <input
            aria-label="Alternate organization key"
            list="alias-organisations"
            value={alias}
            aria-invalid={shapeError || undefined}
            aria-describedby={shapeError ? 'alias-key-shape' : undefined}
            onChange={(e) => {
              setAlias(e.target.value);
              // A confirmation (or a failed save) was about the old value; an
              // edit asks again rather than resending what was confirmed.
              setShapeError(false);
              if (!removing) setConfirmedAlias(undefined);
              if (mutation.error) mutation.reset();
            }}
            className="rounded-control border border-input-rule bg-ground p-2"
          />
        </label>
        <datalist id="alias-organisations">
          {matches.data?.pages
            .flatMap((p) => p.organisations)
            .filter((o) => (o.key ?? o.id) !== canonical)
            .map((o) => (
              <option key={o.key ?? o.id} value={o.key ?? o.id}>
                {o.name ?? o.id}
              </option>
            ))}
        </datalist>
        {shapeError && (
          <p id="alias-key-shape" role="alert" className="text-base">
            Enter a key like domain:acme.io or github:acme.
          </p>
        )}
        {matches.isError && (
          <p role="alert">
            Couldn't search organizations.{' '}
            <Control onClick={() => void matches.refetch()}>Retry</Control>
          </p>
        )}
        {!confirmedAlias && (
          <Control type="submit" disabled={!alias.trim() || mutation.isPending || !sinksReady}>
            Add alias
          </Control>
        )}
      </form>
      {(confirmedAlias || removing) && (
        <>
          <p className="text-base">
            {removing
              ? `${removing} will count separately from ${name}.`
              : `${confirmedAlias} will count as ${name}.`}
            {removing &&
              sinks.length > 0 &&
              ` The CRM records in ${sinks.map((s) => s.name).join(', ')} will be updated.`}
          </p>
          {!removing && <OrganisationCleanup alias />}
          <div className="flex justify-end gap-2">
            <Control
              disabled={mutation.isPending}
              onClick={() => {
                setConfirmedAlias(undefined);
                setRemoving(undefined);
              }}
            >
              Cancel
            </Control>
            <Control
              disabled={mutation.isPending || !sinksReady}
              onClick={() => perform(removing ?? confirmedAlias ?? '', !!removing)}
            >
              {mutation.isPending ? 'Saving…' : removing ? 'Remove alias' : 'Alias company'}
            </Control>
          </div>
        </>
      )}
      {!sinksReady && <p className="text-fine text-muted">CRM status unavailable.</p>}
      {mutation.error && <p role="alert">{aliasErrorMessage(mutation.error, name)}</p>}
    </Overlay>
  );
}

/** What the API accepts as an organisation key (`organisationKeyOf`, then this shape). */
const ALIAS_KEY = /^(domain|github):[^\s:]+$/i;

/** The engine's alias refusals, in the dialog's words rather than the API's. */
function aliasErrorMessage(error: unknown, name: string): string {
  if (error instanceof ApiError && error.code === 'USAGE') {
    const message = error.message;
    if (/expected domain:/i.test(message)) return 'Enter a key like domain:acme.io or github:acme.';
    if (/to itself/i.test(message)) return `That is ${name}'s own key.`;
    if (/already an alias/i.test(message))
      return `${name} is itself an alias of another organization, so it can't take aliases.`;
    if (/already canonical/i.test(message))
      return 'That organization has aliases of its own. Remove them first.';
    if (/already linked/i.test(message))
      return 'That key is already an alias of another organization.';
    return `Not saved: ${message.replace(/^(alias|canonical):\s*/, '').replace(/[.!?]+$/, '')}.`;
  }
  if (error instanceof ApiError && error.code === 'NOT_FOUND')
    return 'No organization in this workspace has that key.';
  return errorCopy(error).message;
}

/** The API's twelve buckets end at the current Monday UTC. */
function trendMonths() {
  const monday = new Date();
  monday.setUTCHours(0, 0, 0, 0);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return [
    ...new Set(
      Array.from({ length: 12 }, (_, index) =>
        new Date(monday.getTime() - (11 - index) * 7 * 86400000).toLocaleDateString('en-GB', {
          month: 'short',
          timeZone: 'UTC',
        }),
      ),
    ),
  ];
}
