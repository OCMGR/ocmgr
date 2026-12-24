import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import type { operations } from '../api/schema.js';
import { useSession } from '../api/session.js';
import { localMidnight } from '../lib/since.js';
import { MemberCondition } from '../ui/MemberCondition.js';
import { Overlay } from '../ui/Overlay.js';
import { Control } from '../ui/primitives.js';
import { Workflow, wording } from './Attention.js';
import './attention.css';
import './outbox.css';

type Query = NonNullable<operations['list_community_actions']['parameters']['query']>;
function resultLabel(kind: string, state: string) {
  return kind === 'slack_workflow' && state === 'attempted' ? 'No final result' : wording(state);
}
const at = (v: string) =>
  new Date(v).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
export function Actions({
  member,
  outcomes = false,
  initial,
}: {
  member?: string;
  outcomes?: boolean;
  initial?: string | undefined;
}) {
  const session = useSession().data;
  const navigate = useNavigate();
  const [selected, select] = useState('');
  const id = member ? selected : (initial ?? '');
  function setId(next: string) {
    if (member) {
      select(next);
      return;
    }
    const choice = next ? { item: next } : {};
    if (outcomes)
      void navigate({ to: '/activity', search: { view: 'milestones', ...choice }, replace: !next });
    else
      void navigate({ to: '/automations', search: { view: 'actions', ...choice }, replace: !next });
  }
  const [since, setSince] = useState('');
  const [actor, setActor] = useState('');
  const [memberFilter, setMemberFilter] = useState('');
  const [kind, choose] = useState<Query['kind']>();
  const [state, set] = useState<Query['state']>();
  const [evidence, source] = useState<Query['evidence']>();
  const filter = {
    record_type: outcomes ? ('member_event' as const) : ('intervention' as const),
    ...(since ? { since: localMidnight(since) } : {}),
    ...(actor ? { actor } : {}),
    ...(!member && memberFilter ? { member_id: memberFilter } : {}),
    ...(member ? { member_id: member } : {}),
    ...(kind ? { kind } : {}),
    ...(state ? { state } : {}),
    ...(evidence ? { evidence } : {}),
  };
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
  return (
    <div className="work-panel">
      <div className="flex items-center gap-2 flex-wrap">
        <strong>{outcomes ? 'Milestones & events' : 'Agent actions'}</strong>
        <label>
          From <input type="date" value={since} onChange={(e) => setSince(e.target.value)} />
        </label>
        {!member && (
          <MemberCondition
            value={memberFilter}
            onChange={setMemberFilter}
            disabled={false}
            placeholder="All members"
          />
        )}
        {!outcomes && (
          <select aria-label="Reported by" value={actor} onChange={(e) => setActor(e.target.value)}>
            <option value="">All reporters</option>
            {[...new Set([...rows.map((r) => r.actor), actor].filter((v): v is string => !!v))].map(
              (a) => (
                <option key={a} value={a}>
                  {a.startsWith('api:') ? `Agent ${a.slice(4, 12)}` : a}
                </option>
              ),
            )}
          </select>
        )}
        <select
          aria-label="Action type"
          value={kind ?? ''}
          onChange={(e) => choose((e.target.value || undefined) as Query['kind'])}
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
        </select>
        <select
          aria-label="Action outcome"
          value={state ?? ''}
          onChange={(e) => set((e.target.value || undefined) as Query['state'])}
        >
          <option value="">All outcomes</option>
          {(outcomes
            ? ['succeeded', 'failed', 'attempted']
            : ['succeeded', 'failed', 'unknown', 'proposed', 'attempted', 'approved', 'declined']
          ).map((s) => (
            <option key={s} value={s}>
              {outcomes ? resultLabel('slack_workflow', s) : wording(s)}
            </option>
          ))}
        </select>
        {!outcomes && (
          <select
            aria-label="Evidence"
            value={evidence ?? ''}
            onChange={(e) => source((e.target.value || undefined) as Query['evidence'])}
          >
            <option value="">All evidence</option>
            <option value="confirmed">Confirmed</option>
            <option value="reported">Reported</option>
          </select>
        )}
      </div>
      <p className="text-muted">
        {outcomes
          ? 'These events come from your selected sources. Completing a journey doesn’t tell us which agent helped.'
          : 'Actions taken on behalf of the community are separate from member contributions.'}
      </p>
      {list.isError ? (
        <Control onClick={() => void list.refetch()}>Couldn’t load actions. Retry</Control>
      ) : list.isPending ? (
        <p>Loading actions…</p>
      ) : !rows.length ? (
        <p>
          {outcomes
            ? 'No matching outcomes yet. Connect Tightknit in Settings → Sources, then run a sync.'
            : 'No recorded actions in this view.'}
        </p>
      ) : (
        rows.map((r) => (
          <button
            type="button"
            className="flex items-center flex-wrap gap-3 border-b border-rule py-2 text-left"
            key={r.id}
            onClick={() => setId(r.id)}
          >
            <strong>{wording(r.kind)}</strong>
            <span>{resultLabel(r.kind, r.state)}</span>
            {r.provider !== 'slack-workflows' && (
              <span className="work-state">{wording(r.evidence)}</span>
            )}
            {r.provider && <span className="text-muted">{r.actor}</span>}
            {!member && r.member_id && (
              <span className="text-muted">
                {r.member_name ?? `Member ${r.member_id.slice(0, 8)}`}
              </span>
            )}
            <span className="ml-auto text-muted">{at(r.occurred_at)} ›</span>
          </button>
        ))
      )}
      {list.hasNextPage && (
        <Control onClick={() => void list.fetchNextPage()}>More actions</Control>
      )}
      <ActionDrawer id={id} setId={setId} />
    </div>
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
  return (
    <>
      {' '}
      {id && (
        <Overlay title="Action details" mobile="fullscreen" side onClose={() => setId('')}>
          {detail.data ? (
            <div className="work-panel">
              <h2>
                {wording(detail.data.kind)} · {resultLabel(detail.data.kind, detail.data.state)}
              </h2>
              {detail.data.kind === 'slack_workflow' && detail.data.state === 'attempted' && (
                <p>Slack reported activity for this run. We haven’t received a final result yet.</p>
              )}
              {detail.data.member_id && (
                <Link to="/members/$id" params={{ id: detail.data.member_id }}>
                  {detail.data.member_name ?? 'View member'} →
                </Link>
              )}
              <p>Recorded by {detail.data.actor}</p>
              <h3>Evidence</h3>
              {detail.data.history.map((e) => (
                <p key={e.source + e.at}>
                  {wording(e.source)} · {wording(e.state)} · {at(e.at)}
                </p>
              ))}
              {detail.data.evidence === 'reported' && (
                <p>The reporter supplied this outcome. Datum hasn’t independently verified it.</p>
              )}
              {detail.data.run_id && <Workflow id={detail.data.run_id} />}
            </div>
          ) : (
            <p>{detail.isError ? 'Action unavailable' : 'Loading…'}</p>
          )}
        </Overlay>
      )}
    </>
  );
}
export function MemberHistory({ member }: { member: string }) {
  const session = useSession().data;
  const [id, setId] = useState('');
  const [record, setRecord] = useState<'' | 'member_event' | 'intervention' | 'contribution'>('');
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
  return (
    <div className="work-panel">
      <div className="ob-tabs">
        {(
          [
            ['', 'All'],
            ['contribution', 'Contributions'],
            ['member_event', 'Milestones & events'],
            ['intervention', 'Actions'],
          ] as const
        ).map(([value, label]) => (
          <button
            type="button"
            key={value}
            aria-pressed={record === value}
            onClick={() => setRecord(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {history.isPending ? (
        <p>Loading history…</p>
      ) : history.isError ? (
        <Control onClick={() => void history.refetch()}>Couldn’t load history. Retry</Control>
      ) : !rows.length ? (
        <p>No visible contributions or actions.</p>
      ) : null}
      {rows.map((r) =>
        r.type === 'action' ? (
          <button
            key={`a${r.id}`}
            type="button"
            className="flex items-center flex-wrap gap-3 border-b border-rule py-2 text-left"
            onClick={() => setId(r.id)}
          >
            <span className="work-state">
              {r.record_type === 'member_event' ? 'Milestone or event' : 'Action'}
            </span>
            <strong>{wording(r.kind)}</strong>
            <span>
              {wording(r.state)} · {wording(r.evidence)}
            </span>
            <time className="ml-auto text-muted" dateTime={r.at}>
              {at(r.at)} ›
            </time>
          </button>
        ) : (
          <div
            className="flex items-center flex-wrap gap-3 border-b border-rule py-2"
            key={`c${r.id}`}
          >
            <span className="text-muted">{wording(r.source)}</span>
            <span>{wording(r.kind)}</span>
            <strong className="truncate">{r.title}</strong>
            <time className="ml-auto text-muted" dateTime={r.at}>
              {at(r.at)}
            </time>
          </div>
        ),
      )}
      {history.hasNextPage && (
        <Control disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
          Earlier history
        </Control>
      )}
      <ActionDrawer id={id} setId={setId} />
    </div>
  );
}
