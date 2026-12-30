import { Link } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  type NetworkFilter,
  type NetworkView,
  useNetwork,
  useNetworkEvidence,
} from '../api/queries/network.js';
import { useConnections } from '../api/queries.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { counted } from '../lib/counted.js';
import { webHref } from '../lib/href.js';
import { sourceName as sourceLabel } from '../lib/language.js';
import { networkLabels, networkLayout } from '../lib/network-layout.js';
import { dayKey, localDayMonth } from '../lib/since.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Select } from '../ui/Field.js';
import { HeldOption } from '../ui/HeldOption.js';
import { Control, cx, Panel } from '../ui/primitives.js';
import { Page, PageHeader, usePhone } from '../ui/Shell.js';

type Ranking = 'connections' | 'bridges';
type Node = NetworkView['nodes'][number];
const textAction = 'text-base text-accent-text hover:underline';
const coverageNote =
  'Connections come from replies and answers. Missing source history may leave connections out.';
const bridgeNote =
  'Members whose connections link different parts of the community. Bridge scores describe network position, not influence.';
const memberName = (node: Node) => node.name ?? `Member ${node.memberId.slice(0, 8)}`;
const replyKind = (kind: string) =>
  kind === 'root_response'
    ? 'Response to opening post'
    : kind === 'answer'
      ? 'Answer'
      : 'Direct reply';

function evidenceDay(iso: string) {
  const day = dayKey(iso);
  return day === 'Today' || day === 'Yesterday' ? day : localDayMonth(new Date(iso));
}

type ReplyKind = NonNullable<NetworkFilter['kinds']>[number] | '';

export function Network() {
  const [days, setDays] = useState(90);
  const [connection, setConnection] = useState('');
  const [kind, setKind] = useState<ReplyKind>('');
  const [includeTeam, setIncludeTeam] = useState(false);
  const [rankBy, setRankBy] = useState<Ranking>('connections');
  const [selected, setSelected] = useState<string>();
  const [peer, setPeer] = useState<string>();
  const [allMembers, setAllMembers] = useState(false);
  const [coverage, setCoverage] = useState<boolean>();
  const mobile = usePhone();
  const [showMap, setShowMap] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const rankings = useRef<HTMLElement>(null);
  const [focusRankings, setFocusRankings] = useState(false);
  const [about, setAbout] = useState(false);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const connections = useConnections();
  const session = useSession();
  // When the selected source leaves the list, the picker falls back to All
  // sources. Reset the query and any drill-down from the previous graph too.
  useLayoutEffect(() => {
    if (
      connection &&
      connections.isSuccess &&
      !connections.data.connections.some((c) => c.id === connection)
    ) {
      setConnection('');
      setSelected(undefined);
      setPeer(undefined);
    }
  }, [connection, connections.isSuccess, connections.data]);
  const filter = useMemo<NetworkFilter>(() => {
    const until = new Date();
    return {
      since: new Date(until.getTime() - days * 86400_000).toISOString(),
      until: until.toISOString(),
      includeTeam,
      rankBy,
      limit: 100,
      ...(connection ? { connectionIds: [connection] } : {}),
      ...(kind ? { kinds: [kind] } : {}),
    };
  }, [days, connection, kind, includeTeam, rankBy]);
  const network = useNetwork(filter);
  const data = network.data;
  const repliesWithoutConnections =
    data !== undefined && data.coverage.responses > 0 && data.totalEdges === 0;
  const coverageOpen = coverage ?? data?.nodes.length === 0;
  const peers =
    data?.edges
      .filter((edge) => edge.source === selected || edge.target === selected)
      .map((edge) => (edge.source === selected ? edge.target : edge.source)) ?? [];
  const selectedNode = data?.nodes.find((node) => node.memberId === selected);
  const name = (id: string) =>
    data?.nodes.find((node) => node.memberId === id)?.name ?? `Member ${id.slice(0, 8)}`;
  const sourceName = (id: string, fallback: string) =>
    connections.data?.connections.find((c) => c.id === id)?.name ?? sourceLabel(fallback);
  const resetSelection = () => {
    setSelected(undefined);
    setPeer(undefined);
  };
  const choose = (id: string) => {
    setSelected(id);
    setPeer(undefined);
    setAllMembers(false);
    setCoverage(false);
  };
  const changeRanking = (ranking: Ranking) => {
    setRankBy(ranking);
    resetSelection();
  };
  const toggleCoverage = () => {
    resetSelection();
    setAllMembers(false);
    setCoverage(!coverageOpen);
  };
  useEffect(() => {
    if (selected) detailHeading.current?.focus();
  }, [selected]);
  useEffect(() => {
    if (focusRankings) {
      rankings.current?.focus();
      setFocusRankings(false);
    }
  }, [focusRankings]);
  const evidence = useNetworkEvidence(filter, selectedNode?.memberId, peer);
  const events = useMemo(() => {
    const rows = evidence.data?.pages.flatMap((page) => page.events) ?? [];
    // Older pages can arrive in UUID order. Compare UTC timestamps without the
    // trailing Z so fractional seconds sort correctly at either precision.
    return rows.sort((a, b) => {
      const left = a.occurredAt.slice(0, -1);
      const right = b.occurredAt.slice(0, -1);
      return left > right ? -1 : left < right ? 1 : 0;
    });
  }, [evidence.data]);
  const bridges = rankBy === 'bridges' && data?.bridges.status === 'exact';
  const graphPanel =
    data &&
    (data.nodes.length > 0 ? (
      <Panel className="min-w-0 overflow-hidden bg-panel">
        <div className="flex min-h-[60px] flex-wrap items-center justify-between gap-2 p-5">
          <h2 className="text-section font-semibold">Community connections</h2>
          <span className="text-fine text-muted">
            {data.nodes.length} of {counted(data.totalNodes, 'member')} shown
          </span>
        </div>
        <NetworkGraph
          data={data}
          selected={selectedNode?.memberId}
          onSelect={choose}
          mobile={mobile}
        />
        <div className="flex min-h-[70px] flex-wrap items-center justify-between gap-3 border-t border-rule px-5 py-4 text-fine text-muted">
          <span className="flex items-center gap-2">
            <span aria-hidden="true" className="flex items-center gap-1">
              <span className="size-1.5 rounded-full bg-muted" />
              <span className="size-3.5 rounded-full bg-muted" />
            </span>
            Size = distinct connections
          </span>
          <span>
            {selectedNode
              ? 'Highlighted replies involve this member'
              : 'Select a member to explore'}
          </span>
        </div>
      </Panel>
    ) : (
      <Panel className="min-h-[420px] items-center justify-center gap-5 bg-panel px-6 py-12 text-center xl:min-h-[580px]">
        <svg
          width="100"
          height="64"
          viewBox="0 0 100 64"
          fill="none"
          className="text-faint"
          aria-hidden="true"
        >
          <path d="M18 42 48 16 82 42 18 42 48 16" stroke="currentColor" strokeDasharray="4 4" />
          <circle cx="18" cy="42" r="7" fill="currentColor" />
          <circle cx="48" cy="16" r="10" fill="currentColor" />
          <circle cx="82" cy="42" r="7" fill="currentColor" />
        </svg>
        <h2 className="text-head font-semibold">
          {repliesWithoutConnections
            ? 'Replies collected, no connections yet'
            : 'No connections to show yet'}
        </h2>
        <p className="max-w-[400px] text-row leading-[22px] text-muted">
          {repliesWithoutConnections
            ? `${data.coverage.responses.toLocaleString()} ${data.coverage.responses === 1 ? 'reply has' : 'replies have'} context, but none connect two different members for these filters. Replies to yourself, including between accounts merged into one member, do not create connections.`
            : 'Connections appear when your sources collect public replies between different members. Try a wider period or check source coverage.'}
        </p>
        {repliesWithoutConnections && !includeTeam && (
          <p className="max-w-[400px] text-base leading-5 text-muted">
            Team interactions are excluded while Include team is off.
          </p>
        )}
        <div className="flex flex-wrap justify-center gap-2.5">
          {days !== 365 && (
            <Control
              variant="accent"
              onClick={() => {
                setDays(365);
                resetSelection();
              }}
            >
              Try last year
            </Control>
          )}
          <Link
            to="/sources"
            className="pressable rounded-control border border-rule px-3.5 py-2 text-base hover:bg-wash"
          >
            View sources ↗
          </Link>
        </div>
      </Panel>
    ));
  return (
    <>
      <PageHeader
        title="Network"
        summary={
          <>
            <span className="md:hidden">Who replies to whom, last {days} days</span>
            <span className="hidden md:inline">{activeWorkspace(session.data)?.name}</span>
          </>
        }
      />
      <Page className="gap-3! py-0! md:gap-6! md:py-6!">
        {mobile && (
          <fieldset className="flex min-w-0 items-center gap-2 md:hidden" aria-label="Network view">
            <div className="flex min-w-0 grow gap-2 overflow-x-auto [scrollbar-width:none]">
              {(['connections', 'bridges', 'map'] as const).map((view) => (
                <button
                  key={view}
                  type="button"
                  aria-pressed={view === 'map' ? showMap : !showMap && rankBy === view}
                  className={cx(
                    'h-9 shrink-0 rounded-full px-3.5 text-row font-medium',
                    (view === 'map' ? showMap : !showMap && rankBy === view)
                      ? 'bg-ink text-ground'
                      : 'bg-wash text-ink',
                  )}
                  onClick={() => {
                    setShowMap(view === 'map');
                    setAllMembers(false);
                    setCoverage(false);
                    resetSelection();
                    if (view !== 'map') changeRanking(view);
                  }}
                >
                  {view === 'connections' ? 'Connectors' : view === 'bridges' ? 'Bridges' : 'Map'}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="text-fine text-muted"
              aria-expanded={showFilters}
              aria-controls="network-filters"
              onClick={() => setShowFilters(!showFilters)}
            >
              Filters
            </button>
          </fieldset>
        )}
        <div
          id="network-filters"
          className={cx(
            'shrink-0 flex-wrap items-center justify-between gap-3 md:flex',
            showFilters ? 'flex' : 'hidden',
          )}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Select
              aria-label="Network period"
              value={days}
              onChange={(e) => {
                setDays(Number(e.target.value));
                resetSelection();
              }}
            >
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
              <option value={365}>Last year</option>
            </Select>
            <Select
              aria-label="Network source"
              value={connection}
              onChange={(e) => {
                setConnection(e.target.value);
                resetSelection();
              }}
            >
              <option value="">All sources</option>
              <HeldOption
                value={connection}
                choices={connections.data?.connections.map((c) => c.id) ?? []}
                loaded={connections.isSuccess}
              />
              {connections.data?.connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
            <Select
              aria-label="Relationship kind"
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as ReplyKind);
                resetSelection();
              }}
            >
              <option value="">All reply types</option>
              <option value="reply">Direct replies</option>
              <option value="root_response">Responses to opening posts</option>
              <option value="answer">Answers</option>
            </Select>
            <Checkbox
              label="Include team"
              checked={includeTeam}
              onChange={(e) => {
                setIncludeTeam(e.target.checked);
                resetSelection();
              }}
              className="px-2"
            />
          </div>
          <button
            type="button"
            className="text-base text-muted hover:text-ink"
            aria-expanded={about}
            aria-controls="network-about"
            onClick={() => setAbout(!about)}
          >
            About this view <span aria-hidden="true">ⓘ</span>
          </button>
        </div>
        {about && (
          <div id="network-about" className="max-w-3xl space-y-2 text-base leading-5 text-muted">
            <p>
              A connection comes from a source-reported reply, answer or response to an opening
              post. Node size shows distinct connections. Rankings use the full filtered network,
              including members outside the displayed map.
            </p>
            <p>{bridgeNote}</p>
          </div>
        )}
        {network.isPending && <p role="status">Reading community connections…</p>}
        {network.isError && (
          <div role="alert" className="space-y-3">
            <p>Could not load the network: {network.error.message}</p>
            <Control onClick={() => void network.refetch()}>Try again</Control>
          </div>
        )}
        {data && (
          <>
            <div
              className={cx(
                'shrink-0 flex-wrap items-center gap-x-10 gap-y-5 md:flex',
                showFilters ? 'flex' : 'hidden',
              )}
            >
              <Metric value={data.totalNodes} label="Connected members" />
              <Metric value={data.totalEdges} label="Connected pairs" />
              <Metric value={data.coverage.resolved} label="Replies between members" />
              <div className="flex flex-col items-start gap-2 sm:ml-auto sm:items-end">
                <button
                  type="button"
                  className={textAction}
                  aria-expanded={coverageOpen}
                  aria-controls="network-coverage"
                  onClick={toggleCoverage}
                >
                  Source coverage <span aria-hidden="true">→</span>
                </button>
                <span className="text-fine text-muted">
                  {data.coverage.unresolved.toLocaleString()} unresolved responses
                </span>
              </div>
            </div>
            {data.bridges.reason && (
              <p role="status" className="text-base text-muted">
                {data.bridges.reason} Rankings currently use connections.
              </p>
            )}
            {allMembers && !mobile && data.nodes.length > 0 ? (
              <section aria-label="Member rankings" className="min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule">
                  <RankingTabs rankBy={rankBy} onChange={changeRanking} />
                  <button type="button" className={textAction} onClick={() => setAllMembers(false)}>
                    ← Back to map
                  </button>
                </div>
                <p className="py-5 text-base text-muted">
                  {bridges
                    ? bridgeNote
                    : 'Members with the most distinct connections in the community.'}
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[700px] text-left text-row tabular-nums">
                    <caption className="sr-only">
                      {bridges ? 'Community bridges' : 'Most connected members'}
                    </caption>
                    <thead className="border-y border-rule text-fine text-muted">
                      <tr>
                        <th scope="col" className="px-6 py-3 font-normal">
                          Member
                        </th>
                        {['Connections', 'Received', 'Sent', 'Two-way', 'Bridge score'].map(
                          (label) => (
                            <th
                              key={label}
                              scope="col"
                              className="px-4 py-3 text-right font-normal"
                              aria-sort={
                                (bridges ? label === 'Bridge score' : label === 'Connections')
                                  ? 'descending'
                                  : undefined
                              }
                            >
                              {label}
                            </th>
                          ),
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {data.nodes.map((node) => (
                        <tr key={node.memberId} className="border-b border-rule hover:bg-panel">
                          <td className="px-6 py-3">
                            <button
                              type="button"
                              className="flex items-center gap-3 text-left hover:text-accent-text"
                              onClick={() => choose(node.memberId)}
                            >
                              <MemberAvatar name={memberName(node)} />
                              <span>{memberName(node)}</span>
                            </button>
                          </td>
                          <td className="px-4 text-right">{node.connections.toLocaleString()}</td>
                          <td className="px-4 text-right">{node.incoming.toLocaleString()}</td>
                          <td className="px-4 text-right">{node.outgoing.toLocaleString()}</td>
                          <td className="px-4 text-right">{node.reciprocal.toLocaleString()}</td>
                          <td className="px-4 text-right">
                            {node.betweenness === null
                              ? 'Unavailable'
                              : node.betweenness.toFixed(3)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="flex flex-wrap justify-between gap-2 px-6 py-5 text-fine text-muted">
                  <span>
                    Showing the top {data.nodes.length} of {data.totalNodes.toLocaleString()}{' '}
                    members
                  </span>
                  <span>Scores use the full filtered network</span>
                </div>
              </section>
            ) : (
              <div className="relative grid shrink-0 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
                {data.nodes.length > 0 && (
                  // biome-ignore lint/a11y/useValidAnchor: This skip link restores its destination before moving keyboard focus there.
                  <a
                    href="#network-rankings"
                    className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-10 focus:rounded-control focus:bg-ground focus:p-3 focus:text-accent-text"
                    onClick={(event) => {
                      event.preventDefault();
                      resetSelection();
                      setShowMap(false);
                      setCoverage(false);
                      setFocusRankings(true);
                    }}
                  >
                    Skip to rankings
                  </a>
                )}
                {!mobile && graphPanel}
                {coverageOpen ? (
                  <aside
                    id="network-coverage"
                    aria-label="Source coverage"
                    className="min-w-0 space-y-5 border-l border-rule px-4 xl:max-h-[580px] xl:overflow-y-auto"
                  >
                    <div className="flex items-center justify-between">
                      <h2 className="text-title font-semibold">Source coverage</h2>
                      <button
                        type="button"
                        aria-label="Close source coverage"
                        className="px-2 py-1 text-muted hover:text-ink"
                        onClick={() => setCoverage(false)}
                      >
                        ×
                      </button>
                    </div>
                    <p className="text-base leading-5 text-muted">
                      {days === 365 ? 'Last year' : `Last ${days} days`} ·{' '}
                      {connection ? sourceName(connection, 'Selected source') : 'All sources'}
                    </p>
                    <p className="text-base leading-5 text-muted">
                      These counts show collected activity and reply context, not connections. The
                      overview counts replies between different members after applying your filters.
                    </p>
                    {data.sources.map((source) => (
                      <div
                        key={source.connectionId}
                        className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-rule pb-4 text-base"
                      >
                        <Link
                          to="/sources/$id"
                          params={{ id: source.connectionId }}
                          className={textAction}
                        >
                          {sourceName(source.connectionId, source.source)}
                        </Link>
                        <span className="text-muted">
                          {source.responses > 0
                            ? `${source.responses.toLocaleString()} ${source.responses === 1 ? 'reply' : 'replies'} with context`
                            : source.kinds.length > 0 &&
                                ['not_started', 'in_progress', 'failed'].includes(
                                  source.collection.state,
                                )
                              ? "Collection hasn't completed"
                              : 'No reply context collected'}
                        </span>
                      </div>
                    ))}
                    {data.sources.length === 0 && (
                      <p className="text-base text-muted">
                        No source activity collected for these filters.
                      </p>
                    )}
                    <p className="text-fine leading-[18px] text-muted">
                      New imports collect reply context where supported. Older imports are not
                      backfilled automatically.
                    </p>
                  </aside>
                ) : selectedNode ? (
                  <aside
                    aria-label={`Connections for ${name(selectedNode.memberId)}`}
                    className="min-w-0 space-y-5 border-l border-rule px-4 xl:max-h-[580px] xl:overflow-y-auto"
                  >
                    <button
                      type="button"
                      className="text-base text-muted hover:text-ink"
                      onClick={resetSelection}
                    >
                      ← All members
                    </button>
                    <div className="flex items-center gap-3">
                      <MemberAvatar name={memberName(selectedNode)} selected />
                      <div className="min-w-0 space-y-1">
                        <h2
                          ref={detailHeading}
                          tabIndex={-1}
                          className="break-words text-head font-semibold"
                        >
                          {memberName(selectedNode)}
                        </h2>
                        <Link
                          to="/members/$id"
                          params={{ id: selectedNode.memberId }}
                          className={textAction}
                        >
                          Open member profile ↗
                        </Link>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-6 border-b border-rule pb-5">
                      <Metric value={selectedNode.connections} label="Connections" small />
                      <Metric value={selectedNode.reciprocal} label="Two-way connections" small />
                    </div>
                    <Select
                      aria-label="Connection peer"
                      className="w-full"
                      value={peer ?? ''}
                      onChange={(e) => setPeer(e.target.value || undefined)}
                    >
                      <option value="">All connected members</option>
                      <HeldOption value={peer ?? ''} choices={peers} loaded={network.isSuccess} />
                      {peers.map((id) => (
                        <option key={id} value={id}>
                          {name(id)}
                        </option>
                      ))}
                    </Select>
                    <h3 className="text-base font-semibold">Recent replies</h3>
                    {evidence.isPending && (
                      <p role="status" className="text-base text-muted">
                        Reading evidence…
                      </p>
                    )}
                    {evidence.isError && (
                      <div role="alert" className="space-y-2 text-base">
                        <p>Could not load evidence: {evidence.error.message}</p>
                        <Control onClick={() => void evidence.refetch()}>Try again</Control>
                      </div>
                    )}
                    {evidence.isSuccess && events.length === 0 && (
                      <p className="text-base text-muted">No replies found for this selection.</p>
                    )}
                    {events.map((event) => {
                      const href = webHref(event.ref);
                      return (
                        <div
                          key={event.activityId}
                          className="space-y-2 border-b border-rule pb-4 text-base"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <p className="min-w-0 break-words font-medium">
                              {name(event.authorMemberId)} → {name(event.targetMemberId)}
                            </p>
                            {href && (
                              <a
                                href={href}
                                target="_blank"
                                rel="noreferrer"
                                aria-label="Open source activity"
                                className={`${textAction} shrink-0`}
                              >
                                ↗
                              </a>
                            )}
                          </div>
                          <p className="text-fine text-muted">
                            {replyKind(event.kind)} · {sourceLabel(event.source)}
                          </p>
                          <p className="text-fine text-muted">
                            <time dateTime={event.occurredAt}>{evidenceDay(event.occurredAt)}</time>
                          </p>
                        </div>
                      );
                    })}
                    {evidence.hasNextPage && (
                      <button
                        type="button"
                        className={`${textAction} disabled:opacity-45`}
                        disabled={evidence.isFetchingNextPage}
                        onClick={() => void evidence.fetchNextPage()}
                      >
                        {evidence.isFetchingNextPage ? 'Loading replies…' : 'More replies →'}
                      </button>
                    )}
                  </aside>
                ) : data.nodes.length > 0 ? (
                  <section
                    id="network-rankings"
                    ref={rankings}
                    tabIndex={-1}
                    aria-label="Network rankings"
                    className={cx('min-w-0', showMap && 'hidden md:block')}
                  >
                    <div className="hidden border-b border-rule md:block">
                      <RankingTabs rankBy={rankBy} onChange={changeRanking} />
                    </div>
                    {bridges && (
                      <p className="py-4 text-fine leading-[18px] text-muted">{bridgeNote}</p>
                    )}
                    <div className="-mx-4 flex h-9 items-center justify-between border-y border-rule bg-panel px-4 text-base text-muted md:mx-0 md:h-auto md:border-0 md:bg-transparent md:py-5 md:text-fine">
                      <span>
                        <span className="md:hidden">
                          {bridges ? 'Community bridges' : 'Most connected'}
                        </span>
                        <span className="hidden md:inline">Member</span>
                      </span>
                      <span>{bridges ? 'Bridge score' : 'Connections'} ↓</span>
                    </div>
                    <ol>
                      {data.nodes
                        .slice(0, mobile && allMembers ? undefined : 6)
                        .map((node, index) => (
                          <li key={node.memberId} className="border-b border-rule">
                            <button
                              type="button"
                              className="flex min-h-16 w-full items-center gap-3 px-0 py-3 text-left text-row-m hover:bg-panel md:min-h-16 md:px-4 md:text-row"
                              onClick={() => choose(node.memberId)}
                            >
                              <span className="w-4.5 shrink-0 font-mono text-badge text-muted md:hidden">
                                {index + 1}
                              </span>
                              <MemberAvatar name={memberName(node)} />
                              <span className="min-w-0 grow">
                                <span className="block truncate font-medium md:font-normal">
                                  {memberName(node)}
                                </span>
                                <span className="mt-1 block text-base text-muted md:hidden">
                                  {node.incoming.toLocaleString()} received ·{' '}
                                  {node.outgoing.toLocaleString()} sent
                                </span>
                              </span>
                              <span className="shrink-0 text-right font-semibold tabular-nums md:font-normal">
                                {bridges
                                  ? (node.betweenness?.toFixed(3) ?? 'Unavailable')
                                  : node.connections.toLocaleString()}
                              </span>
                              <span
                                className="hidden w-4 shrink-0 text-right text-muted md:block"
                                aria-hidden="true"
                              >
                                ›
                              </span>
                            </button>
                          </li>
                        ))}
                    </ol>
                    <div className="space-y-4 px-0 py-4 md:px-4 md:py-5">
                      <button
                        type="button"
                        className={cx(textAction, mobile && allMembers && 'hidden')}
                        onClick={() => setAllMembers(true)}
                      >
                        View top {data.nodes.length} members →
                      </button>
                      <p className="text-fine text-muted">
                        <span className="md:hidden">
                          Tap a person to see who they talk with and the threads behind it.
                        </span>
                        <span className="hidden md:inline">
                          Rankings use the full filtered network.
                        </span>
                      </p>
                    </div>
                  </section>
                ) : null}
                {mobile && (showMap || data.nodes.length === 0) && graphPanel}
              </div>
            )}
            <p className="shrink-0 text-fine leading-[18px] text-muted">{coverageNote}</p>
          </>
        )}
      </Page>
    </>
  );
}

function Metric({
  value,
  label,
  small = false,
}: {
  value: number;
  label: string;
  small?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <div className={cx('font-semibold tabular-nums', small ? 'text-head' : 'text-figure')}>
        {value.toLocaleString()}
      </div>
      <div className={cx('text-muted', small ? 'text-fine' : 'text-base')}>{label}</div>
    </div>
  );
}

const graphemes =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : undefined;
function nameCharacters(name: string, limit: number) {
  const characters: string[] = [];
  for (const part of graphemes?.segment(name) ?? name) {
    characters.push(typeof part === 'string' ? part : part.segment);
    if (characters.length === limit) break;
  }
  return characters;
}
function graphLabel(name: string) {
  if (name.length <= 24) return name;
  const characters = nameCharacters(name, 25);
  return characters.length > 24 ? `${characters.slice(0, 23).join('')}…` : name;
}

function MemberAvatar({ name, selected = false }: { name: string; selected?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-full text-cap',
        selected
          ? 'size-[42px] bg-accent-wash text-accent-text'
          : 'size-9 bg-wash text-muted md:size-8',
      )}
    >
      {name
        .trim()
        .split(/\s+/, 2)
        .map((part) => nameCharacters(part, 1)[0])
        .join('')
        .toUpperCase()}
    </span>
  );
}

function RankingTabs({
  rankBy,
  onChange,
}: {
  rankBy: Ranking;
  onChange: (ranking: Ranking) => void;
}) {
  return (
    <fieldset className="flex gap-6" aria-label="Network ranking">
      {(['connections', 'bridges'] as const).map((ranking) => (
        <button
          key={ranking}
          type="button"
          aria-pressed={rankBy === ranking}
          onClick={() => onChange(ranking)}
          className={cx(
            'min-h-11 border-b-2 text-row',
            rankBy === ranking
              ? 'border-accent font-semibold text-ink'
              : 'border-transparent text-muted hover:text-ink',
          )}
        >
          {ranking === 'connections' ? 'Most connected' : 'Bridges'}
        </button>
      ))}
    </fieldset>
  );
}

function NetworkGraph({
  data,
  selected,
  onSelect,
  mobile,
}: {
  data: NetworkView;
  selected: string | undefined;
  onSelect: (id: string) => void;
  mobile: boolean;
}) {
  const [active, setActive] = useState<string>();
  const [focused, setFocused] = useState<string>();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const activeId = data.nodes.some((node) => node.memberId === active)
    ? active
    : data.nodes[0]?.memberId;
  const hitSize = mobile ? 72 : 40;
  const positions = useMemo(
    () =>
      networkLayout(
        data.nodes.map((n) => n.memberId),
        data.edges,
        mobile ? { width: 480, height: 640 } : undefined,
      ),
    [data.nodes, data.edges, mobile],
  );
  const labelNodes = (mobile ? [] : [...data.nodes])
    .sort((a, b) => Number(b.memberId === selected) - Number(a.memberId === selected))
    .slice(0, 6);
  const labels = networkLabels(
    labelNodes.map((node) => ({ memberId: node.memberId, name: memberName(node) })),
    positions,
  );
  const neighbours = new Set(
    data.edges
      .filter((edge) => edge.source === selected || edge.target === selected)
      .flatMap((edge) => [edge.source, edge.target]),
  );
  return (
    <svg
      viewBox={mobile ? '0 0 480 640' : '0 0 800 480'}
      className={mobile ? 'h-auto w-full aspect-[3/4]' : 'h-auto min-h-[280px] w-full xl:h-[448px]'}
      aria-label="Community interaction graph"
    >
      <title>Community interaction graph. Select a node to inspect its replies.</title>
      <desc>
        Use arrow keys to move through members in rank order, then Enter to inspect replies.
      </desc>
      {data.edges.map((edge) => {
        const a = positions.get(edge.source),
          b = positions.get(edge.target);
        if (!a || !b) return null;
        const highlighted = edge.source === selected || edge.target === selected;
        return (
          <line
            key={`${edge.source}:${edge.target}`}
            x1={a.x}
            y1={a.y}
            x2={b.x}
            y2={b.y}
            stroke="currentColor"
            className={highlighted ? 'text-accent' : 'text-muted'}
            opacity={highlighted ? 0.7 : selected ? 0.1 : 0.2}
            strokeWidth={Math.max(1, Math.min(4, Math.sqrt(edge.interactions)))}
          />
        );
      })}
      {data.nodes.map((node) => {
        const p = positions.get(node.memberId);
        if (!p) return null;
        const label = memberName(node),
          chosen = selected === node.memberId;
        const dimmed = selected && !neighbours.has(node.memberId) && !chosen;
        return (
          <g
            key={node.memberId}
            className={chosen ? 'text-accent-text' : 'text-muted'}
            opacity={dimmed && focused !== node.memberId ? 0.25 : 1}
          >
            <circle
              cx={p.x}
              cy={p.y}
              r={Math.min(16, 5 + Math.sqrt(node.connections))}
              fill="currentColor"
            />
            {chosen && (
              <circle
                cx={p.x}
                cy={p.y}
                r={Math.min(16, 5 + Math.sqrt(node.connections)) + 6}
                fill="none"
                stroke="var(--color-accent)"
                strokeWidth={4}
                vectorEffect="non-scaling-stroke"
              />
            )}
            <foreignObject
              x={p.x - hitSize / 2}
              y={p.y - hitSize / 2}
              width={hitSize}
              height={hitSize}
            >
              <button
                type="button"
                className="h-full w-full rounded-full bg-transparent focus:outline-none"
                ref={(button) => {
                  if (button) buttons.current.set(node.memberId, button);
                  else buttons.current.delete(node.memberId);
                }}
                tabIndex={node.memberId === activeId ? 0 : -1}
                onFocus={() => {
                  setActive(node.memberId);
                  setFocused(node.memberId);
                }}
                onBlur={() => setFocused(undefined)}
                onKeyDown={(event) => {
                  const step =
                    event.key === 'ArrowRight' || event.key === 'ArrowDown'
                      ? 1
                      : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                        ? -1
                        : 0;
                  if (!step) return;
                  event.preventDefault();
                  const index = data.nodes.findIndex((n) => n.memberId === node.memberId);
                  const next = data.nodes[(index + step + data.nodes.length) % data.nodes.length];
                  if (next) buttons.current.get(next.memberId)?.focus();
                }}
                aria-label={`${label}, ${node.connections} connections`}
                aria-pressed={chosen}
                onClick={() => onSelect(node.memberId)}
              >
                <span className="sr-only">{label}</span>
              </button>
            </foreignObject>
            {focused === node.memberId && (
              <circle
                className="pointer-events-none text-ink"
                cx={p.x}
                cy={p.y}
                r={hitSize / 2 + 4}
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            )}
            <title>
              {label}: {node.connections} connections
            </title>
          </g>
        );
      })}
      {labelNodes.map((node) => {
        const placement = labels.get(node.memberId);
        if (!placement) return null;
        const label = memberName(node);
        const chosen = node.memberId === selected;
        return (
          <text
            key={node.memberId}
            x={placement.x}
            y={placement.y}
            textAnchor={placement.anchor}
            fill="currentColor"
            fontSize={12}
            opacity={selected && !chosen && !neighbours.has(node.memberId) ? 0.25 : 1}
            className={cx('pointer-events-none', chosen ? 'text-accent-text' : 'text-muted')}
            style={{ paintOrder: 'stroke', stroke: 'var(--color-panel)', strokeWidth: 4 }}
          >
            {graphLabel(label)}
          </text>
        );
      })}
    </svg>
  );
}
