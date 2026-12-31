import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import type { operations } from '../api/schema.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { useWorkspaceUsers } from '../api/two-factor.js';
import { eventVerb } from '../lib/activity-types.js';
import { sourceName } from '../lib/language.js';
import { byDay, clock, localFormatter, localMidnight } from '../lib/since.js';
import { wording } from '../lib/workflow-labels.js';
import { DateFilterInput, Select } from '../ui/Field.js';
import { LoadError } from '../ui/LoadError.js';
import { MemberCondition } from '../ui/MemberCondition.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx, panelStack, textLink } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { usePhone } from '../ui/Shell.js';
import type { DotTone } from '../ui/StatusDot.js';
import { ResultDot } from '../ui/StatusDot.js';
import {
  CellAnchor,
  GroupHead,
  PhoneTableHead,
  phoneGutter,
  Table,
  TableBody,
  TableFooter,
  TableHead,
  TableLoadError,
  TableMessage,
  TableRow,
  Td,
  Th,
} from '../ui/Table.js';
import { Toolbar } from '../ui/Toolbar.js';
import { useRowLinks } from '../ui/useRowLinks.js';
import { useWidth } from '../ui/useWidth.js';
import { Workflow } from './Workflow.js';

type Query = NonNullable<operations['list_community_actions']['parameters']['query']>;
export type ActionChoices = { kind?: Query['kind']; state?: Query['state'] };
function resultLabel(kind: string, state: string) {
  if (kind === 'slack_workflow' && state === 'attempted') return 'No final result';
  if (kind === 'quiz_taken' && state === 'succeeded') return 'Passed';
  if (kind === 'quiz_taken' && state === 'unknown') return 'No result';
  return wording(state);
}
const otherReporter = 'Another teammate or agent';
/** Who told Datum: a person by name, an API key by its short ID, a source as it is. */
function useReporter() {
  const session = useSession().data;
  const owner = activeWorkspace(session)?.role === 'owner';
  const users = useWorkspaceUsers(owner && !!session?.workflows).data?.users;
  return (actor: string | undefined) => {
    if (!actor) return undefined;
    if (actor.startsWith('api:')) return `Agent ${actor.slice(4, 12)}`;
    if (actor.startsWith('operator:')) return `${actor.slice(9)} (terminal)`;
    if (!actor.startsWith('user:')) return actor;
    if (actor === `user:${session?.user?.id}`) return 'You';
    return users?.find((user) => `user:${user.userId}` === actor)?.name || 'A teammate';
  };
}
const tones: Record<string, DotTone> = {
  succeeded: 'healthy',
  approved: 'healthy',
  failed: 'attention',
  declined: 'attention',
  proposed: 'waiting',
};
const formatStamp = localFormatter('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const at = (v: string) => formatStamp(new Date(v));
/** A source that doesn't say when something happened: the time shown is when it told us. */
const received = (r: { dated_by?: string | undefined }, on: string) =>
  r.dated_by === 'received' ? `Confirmed on ${at(on)}` : undefined;
export function Actions({
  member,
  milestones,
  initial,
}: {
  member?: string;
  /** The Activity page's milestones, narrowed by the filters its other tabs share. */
  milestones?: {
    filter: Pick<Query, 'source' | 'team' | 'segment' | 'organisation' | 'actor_tags'>;
    controls: ReactNode;
    hideControlsOnPhone: boolean;
    since: string;
    /** The last day shown. */
    until: string;
    choices: ActionChoices;
    onChoicesChange: (choices: ActionChoices) => void;
    member: string;
    onMemberChange: (member: string) => void;
    onItemChange: (item: string) => void;
    note: string | undefined;
  };
  initial?: string | undefined;
}) {
  const outcomes = milestones !== undefined;
  const session = useSession().data;
  const navigate = useNavigate();
  const phone = usePhone();
  const [box, width] = useWidth();
  const rowLinks = useRowLinks();
  const reporter = useReporter();
  const [selected, select] = useState('');
  const id = member ? selected : (initial ?? '');
  function setId(next: string) {
    if (member) {
      select(next);
      return;
    }
    if (milestones) {
      milestones.onItemChange(next);
      return;
    }
    const choice = next ? { item: next } : {};
    void navigate({ to: '/automations', search: { view: 'actions', ...choice }, replace: !next });
  }
  const [localSince, setLocalSince] = useState('');
  const since = milestones?.since ?? localSince;
  const [actor, setActor] = useState('');
  const [localMember, setLocalMember] = useState('');
  const memberFilter = milestones?.member ?? localMember;
  const setMemberFilter = milestones?.onMemberChange ?? setLocalMember;
  const [localChoices, setLocalChoices] = useState<ActionChoices>({});
  const { kind, state } = milestones?.choices ?? localChoices;
  const setChoices = milestones?.onChoicesChange ?? setLocalChoices;
  const [evidence, source] = useState<Query['evidence']>();
  const filter = {
    record_type: outcomes ? ('member_event' as const) : ('intervention' as const),
    ...milestones?.filter,
    ...(since ? { since: localMidnight(since) } : {}),
    ...(milestones?.until ? { until: localMidnight(milestones.until, true) } : {}),
    ...(actor ? { actor } : {}),
    ...(!member && memberFilter ? { member_id: memberFilter } : {}),
    ...(member ? { member_id: member } : {}),
    ...(kind ? { kind } : {}),
    ...(state ? { state } : {}),
    ...(evidence ? { evidence } : {}),
  };
  // Leaving staff out is the default view, not a choice worth explaining.
  const narrowed = Object.entries(filter).some(
    ([name, value]) => name !== 'record_type' && value !== undefined && value !== false,
  );
  const list = useInfiniteQuery({
    queryKey: ['community-actions', session?.activeWorkspaceId, filter],
    initialPageParam: '',
    getNextPageParam: (p: Json200<'list_community_actions'>) => p.nextCursor,
    enabled: !!session?.workflows,
    queryFn: async ({ pageParam, signal }) =>
      unwrap(
        await api.GET('/v1/community-actions', {
          signal,
          params: { query: { ...filter, ...(pageParam ? { cursor: pageParam } : {}) } },
        }),
      ),
  });
  if (!session?.workflows) return null;
  const rows = list.data?.pages.flatMap((p) => p.actions) ?? [];
  // On a member page the table shares the window with the sidebar and the facts,
  // so its own width decides when the columns become two lanes.
  const compact = phone || width < (member ? 640 : 800);
  const columns = compact ? 2 : member ? 5 : 6;
  const noun = outcomes ? 'milestones and events' : 'actions';
  return (
    <div ref={box} className={cx('contain-inline-size', member && 'flex flex-col gap-3')}>
      <Toolbar
        label={outcomes ? 'Milestone filters' : 'Action filters'}
        gutter={!member}
        className={cx(
          member && 'border-b-0 py-0',
          milestones?.hideControlsOnPhone && 'max-md:hidden',
        )}
      >
        {milestones ? (
          milestones.controls
        ) : (
          <label className="flex items-center gap-2 text-fine text-muted">
            From
            <DateFilterInput value={since} onChange={setLocalSince} />
          </label>
        )}
        {!member && (
          <MemberCondition
            team={milestones ? (milestones.filter.team ?? 'all') : undefined}
            value={memberFilter}
            onChange={setMemberFilter}
            disabled={false}
            placeholder="All members"
            boxed
          />
        )}
        {!outcomes && (
          <Select
            label="Reported by"
            className="w-[140px]"
            value={actor}
            onChange={(e) => setActor(e.target.value)}
          >
            <option value="">All reporters</option>
            {[
              ...new Set(
                [...rows.filter((r) => !r.limited).map((r) => r.actor), actor].filter(
                  (v): v is string => !!v,
                ),
              ),
            ].map((a) => (
              <option key={a} value={a}>
                {reporter(a)}
              </option>
            ))}
          </Select>
        )}
        <Select
          label="Action type"
          className="w-[130px]"
          value={kind ?? ''}
          onChange={(e) =>
            setChoices({ kind: (e.target.value || undefined) as Query['kind'], state })
          }
        >
          <option value="">All types</option>
          {[
            ...(outcomes
              ? [
                  'journey_completed',
                  'milestone_completed',
                  'award_given',
                  'event_registered',
                  'event_unregistered',
                  'event_attended',
                  'event_checked_in',
                  'course_enrolled',
                  'course_completed',
                  'course_ended',
                  'certificate_issued',
                  'certificate_revoked',
                  'onboarding_completed',
                  'quiz_taken',
                ]
              : []),
            ...(outcomes
              ? []
              : [
                  'invitation',
                  'thanks',
                  'welcome',
                  'shortlist',
                  'team_card',
                  'profile_sync',
                  'resource',
                  'contact',
                  'decision',
                ]),
          ].map((s) => (
            <option key={s} value={s}>
              {wording(s)}
            </option>
          ))}
        </Select>
        <Select
          label="Action outcome"
          className="w-[130px]"
          value={state ?? ''}
          onChange={(e) =>
            setChoices({ kind, state: (e.target.value || undefined) as Query['state'] })
          }
        >
          <option value="">All outcomes</option>
          {(outcomes
            ? ['succeeded', 'failed', 'unknown']
            : ['succeeded', 'failed', 'unknown', 'proposed', 'attempted', 'approved', 'declined']
          ).map((s) => (
            <option key={s} value={s}>
              {outcomes && s === 'unknown' ? 'No result' : wording(s)}
            </option>
          ))}
        </Select>
        {!outcomes && (
          <Select
            label="Evidence"
            className="w-[130px]"
            value={evidence ?? ''}
            onChange={(e) => source((e.target.value || undefined) as Query['evidence'])}
          >
            <option value="">All evidence</option>
            <option value="confirmed">Confirmed</option>
            <option value="reported">Reported</option>
          </Select>
        )}
      </Toolbar>
      <p
        className={cx(
          'flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 text-base text-muted',
          !member && 'border-b border-rule px-4 py-2.5 md:px-6',
        )}
      >
        {outcomes
          ? 'These events come from your selected sources. Completing a journey doesn’t tell us which agent helped.'
          : 'Actions taken on behalf of the community are separate from member contributions.'}
        {outcomes && (
          <Link to="/automations" className={textLink} search={{ view: 'actions' }}>
            Agent actions →
          </Link>
        )}
      </p>
      {milestones?.note && (
        <p className="border-b border-rule px-4 py-2.5 text-base text-muted md:px-6">
          {milestones.note}
        </p>
      )}
      <Table
        label={outcomes ? 'Milestones and events' : 'Agent actions'}
        ref={rowLinks}
        framed={!!member}
        className={phoneGutter}
      >
        {compact ? (
          <PhoneTableHead first="Action" second="Outcome and time" />
        ) : (
          <TableHead sticky={!member}>
            <Th width="w-[132px]" sorted="descending">
              Time (local)
            </Th>
            <Th>{outcomes ? 'Milestone or event' : 'Action'}</Th>
            <Th width="w-[132px]">Outcome</Th>
            <Th width="w-[108px]">Evidence</Th>
            {!member && <Th width="w-[20%]">Member</Th>}
            <Th width="w-[17%]">Reported by</Th>
          </TableHead>
        )}
        {list.isError && !!rows.length && !list.isFetchNextPageError && (
          <TableLoadError
            colSpan={columns}
            what={`the latest ${noun}`}
            onRetry={() => void list.refetch()}
          />
        )}
        {!rows.length ? (
          <TableMessage colSpan={columns}>
            {list.isError ? (
              <LoadError what={noun} onRetry={() => void list.refetch()} />
            ) : list.isPending ? (
              outcomes ? (
                'Loading milestones and events…'
              ) : (
                'Loading actions…'
              )
            ) : outcomes && narrowed ? (
              'No milestones or events match these filters.'
            ) : milestones?.filter.team === false ? (
              'No milestones or events found for the community. Everyone includes the team. You can connect an events, course or community source in Settings → Sources.'
            ) : outcomes ? (
              'No milestones or events yet. Connect an events, course or community source in Settings → Sources, then run a sync.'
            ) : (
              'No recorded actions in this view.'
            )}
          </TableMessage>
        ) : (
          byDay(rows, (r) => r.occurred_at).map(([day, group]) => (
            <TableBody key={day}>
              <GroupHead label={day} colSpan={columns} />
              {group.map((r) => {
                const who = r.member_id
                  ? (r.member_name ?? `Member ${r.member_id.slice(0, 8)}`)
                  : undefined;
                const by = r.limited ? otherReporter : reporter(r.actor);
                const evidence = r.provider === 'slack-workflows' ? undefined : wording(r.evidence);
                const outcome = (
                  <ResultDot tone={tones[r.state] ?? 'quiet'}>
                    {resultLabel(r.kind, r.state)}
                  </ResultDot>
                );
                const time = (
                  <time className="whitespace-normal" dateTime={r.occurred_at}>
                    {clock(r.occurred_at)}
                  </time>
                );
                return (
                  <TableRow
                    key={r.id}
                    density={compact ? 'row' : 'compact'}
                    className={cx(!r.limited && 'cursor-pointer')}
                  >
                    {!compact && <Td kind="meta">{time}</Td>}
                    <Td kind="anchor" className="max-md:py-2.5">
                      <CellAnchor
                        secondary={
                          compact
                            ? [r.title, received(r, r.occurred_at), !member && who, by, evidence]
                                .filter(Boolean)
                                .join(' · ')
                            : [r.title, received(r, r.occurred_at)].filter(Boolean).join(' · ') ||
                              undefined
                        }
                      >
                        {r.limited ? (
                          wording(r.kind)
                        ) : (
                          <button
                            type="button"
                            data-row-link
                            className="cursor-pointer"
                            onClick={() => setId(r.id)}
                          >
                            {wording(r.kind)}
                          </button>
                        )}
                      </CellAnchor>
                    </Td>
                    {compact ? (
                      <Td align="right">
                        <span className="flex justify-end">{outcome}</span>
                        <span className="block text-fine tabular-nums text-muted">{time}</span>
                      </Td>
                    ) : (
                      <>
                        <Td>
                          <span className="flex">{outcome}</span>
                        </Td>
                        <Td>{evidence ?? '—'}</Td>
                        {!member && <Td title={who}>{who ?? '—'}</Td>}
                        <Td kind="meta" title={by}>
                          {by ?? '—'}
                        </Td>
                      </>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          ))
        )}
        {list.isFetchNextPageError && (
          <TableLoadError
            colSpan={columns}
            what={`more ${noun}`}
            onRetry={() => void list.fetchNextPage()}
          />
        )}
        {list.hasNextPage && (
          <TableFooter
            colSpan={columns}
            action={
              <Control disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                {outcomes ? 'Earlier events' : 'More actions'}
              </Control>
            }
          />
        )}
      </Table>
      <ActionDrawer id={id} setId={setId} />
    </div>
  );
}

/** A connected source by its brand name, a workflow step by what it reported. */
function evidenceSource(source: string): string {
  const name = sourceName(source);
  return name === source ? wording(source) : name;
}

type Journey = NonNullable<Json200<'get_community_action'>['journey']>;
const journeyStates = { running: 'In progress', stalled: 'Stalled', completed: 'Completed' };
function JourneyMilestones({ journey }: { journey: Journey }) {
  const { milestones, state } = journey;
  const done = milestones.filter((m) => m.completed_at).length;
  return (
    <>
      <SectionHeading
        level="card"
        title={`Milestones · ${done} of ${milestones.length}`}
        className="border-t border-rule pt-4"
      />
      {state === 'stalled' && (
        <p>
          No milestone reached lately. Tightknit doesn’t report stalled journeys, so Datum marks one
          after the number of days in this source’s settings.
        </p>
      )}
      <ul className="flex flex-col gap-2">
        {milestones.map((m) => (
          <li key={m.id} className="flex items-baseline justify-between gap-4">
            <span className="min-w-0 break-words">{m.name}</span>
            <span className="shrink-0 text-fine text-muted">
              {m.completed_at ? (
                <time dateTime={m.completed_at}>{at(m.completed_at)}</time>
              ) : state === 'completed' ? (
                'Not reached'
              ) : (
                'Not reached yet'
              )}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

export function ActionDrawer({ id, setId }: { id: string; setId: (v: string) => void }) {
  const session = useSession().data;
  const detail = useQuery({
    queryKey: ['community-action', session?.activeWorkspaceId, id],
    enabled: !!id,
    queryFn: async () =>
      unwrap(await api.GET('/v1/community-actions/{id}', { params: { path: { id } } })),
  });
  const reporter = useReporter();
  const journey = detail.data?.journey;
  return (
    <>
      {id && (
        <Overlay
          title={journey ? 'Journey details' : 'Action details'}
          side
          onClose={() => setId('')}
        >
          {detail.data ? (
            <div className={panelStack}>
              <SectionHeading
                title={
                  journey
                    ? `${journey.name} · ${journeyStates[journey.state]}`
                    : `${wording(detail.data.kind)} · ${resultLabel(detail.data.kind, detail.data.state)}`
                }
              />
              {detail.data.kind === 'slack_workflow' && detail.data.state === 'attempted' && (
                <p>Slack reported activity for this run. We haven’t received a final result yet.</p>
              )}
              {detail.data.member_id && (
                <Link className={textLink} to="/members/$id" params={{ id: detail.data.member_id }}>
                  {detail.data.member_name ?? 'View member'} →
                </Link>
              )}
              {detail.data.title && <p>{detail.data.title}</p>}
              {detail.data.dated_by === 'received' && (
                <p>
                  {received(detail.data, detail.data.occurred_at)}.{' '}
                  {sourceName(detail.data.source ?? '')} doesn’t say when this happened.
                </p>
              )}
              <p className="text-muted">Recorded by {reporter(detail.data.actor)}</p>
              {journey ? (
                <JourneyMilestones journey={journey} />
              ) : (
                <>
                  <SectionHeading
                    level="card"
                    title="Evidence"
                    className="border-t border-rule pt-4"
                  />
                  {detail.data.history.map((e) => (
                    <p key={e.source + e.at}>
                      {evidenceSource(e.source)} · {wording(e.state)} · {at(e.at)}
                    </p>
                  ))}
                </>
              )}
              {detail.data.evidence === 'reported' && (
                <p className="text-muted">
                  The reporter supplied this outcome. Datum hasn’t independently verified it.
                </p>
              )}
              {detail.data.run_id && <Workflow id={detail.data.run_id} />}
            </div>
          ) : (
            <p className="text-base text-muted">
              {detail.isError ? 'Action unavailable' : 'Loading…'}
            </p>
          )}
        </Overlay>
      )}
    </>
  );
}
export function MemberHistory({
  member,
  record,
}: {
  member: string;
  /** One type of record; everything when left out. */
  record?: 'member_event';
}) {
  const session = useSession().data;
  const rowLinks = useRowLinks();
  const [id, setId] = useState('');
  const drawerLink = (id: string, label: string) => (
    <button type="button" data-row-link className="cursor-pointer" onClick={() => setId(id)}>
      {label}
    </button>
  );
  const history = useInfiniteQuery({
    queryKey: ['community-actions', session?.activeWorkspaceId, 'timeline', member, record],
    initialPageParam: '',
    getNextPageParam: (p: Json200<'list_member_timeline'>) => p.nextCursor,
    queryFn: async ({ pageParam, signal }) =>
      unwrap(
        await api.GET('/v1/members/{id}/timeline', {
          signal,
          params: {
            path: { id: member },
            query: {
              limit: 25,
              ...(record ? { record_type: record } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
  });
  const rows = history.data?.pages.flatMap((p) => p.items) ?? [];
  const what = record ? 'milestones and events' : 'history';
  return (
    <>
      <Table
        label={record ? 'Milestones and events' : 'Member history'}
        framed
        ref={rowLinks}
        className={phoneGutter}
      >
        <TableHead>
          <Th>Entry</Th>
          <Th width="w-[132px]" align="right" sorted="descending">
            Time (local)
          </Th>
        </TableHead>
        {history.isError && !!rows.length && !history.isFetchNextPageError && (
          <TableLoadError
            colSpan={2}
            what={`the latest ${what}`}
            onRetry={() => void history.refetch()}
          />
        )}
        {!rows.length ? (
          <TableMessage colSpan={2}>
            {history.isPending ? (
              `Loading ${what}…`
            ) : history.isError ? (
              <LoadError what={what} onRetry={() => void history.refetch()} />
            ) : record ? (
              'No milestones or events.'
            ) : (
              'No visible contributions or actions.'
            )}
          </TableMessage>
        ) : (
          byDay(rows, (r) => r.at).map(([day, group]) => (
            <TableBody key={day}>
              <GroupHead label={day} colSpan={2} />
              {group.map((r) => (
                <TableRow
                  key={r.type + r.id}
                  className={cx((r.type === 'action' ? !r.limited : record) && 'cursor-pointer')}
                >
                  <Td kind="anchor">
                    {r.type === 'action' ? (
                      <CellAnchor
                        secondary={[
                          r.record_type === 'member_event' ? 'Milestone or event' : 'Action',
                          resultLabel(r.kind, r.state),
                          received(r, r.at) ?? wording(r.evidence),
                          r.limited && otherReporter,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      >
                        {r.limited ? wording(r.kind) : drawerLink(r.id, wording(r.kind))}
                      </CellAnchor>
                    ) : (
                      <CellAnchor
                        secondary={[
                          evidenceSource(r.source),
                          r.title && eventVerb(r.kind),
                          received(r, r.at),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      >
                        {record
                          ? drawerLink(r.id, r.title || eventVerb(r.kind))
                          : r.title || eventVerb(r.kind)}
                      </CellAnchor>
                    )}
                  </Td>
                  <Td kind="meta" align="right">
                    <time className="whitespace-normal" dateTime={r.at} title={at(r.at)}>
                      {clock(r.at)}
                    </time>
                  </Td>
                </TableRow>
              ))}
            </TableBody>
          ))
        )}
        {history.isFetchNextPageError && (
          <TableLoadError
            colSpan={2}
            what={`earlier ${what}`}
            onRetry={() => void history.fetchNextPage()}
          />
        )}
        {history.hasNextPage && (
          <TableFooter
            colSpan={2}
            action={
              <Control
                disabled={history.isFetchingNextPage}
                onClick={() => void history.fetchNextPage()}
              >
                Earlier history
              </Control>
            }
          />
        )}
      </Table>
      <ActionDrawer id={id} setId={setId} />
    </>
  );
}
