import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { useAttention } from '../api/attention.js';
import { api, type Json200, unwrap } from '../api/client.js';
import type { operations } from '../api/schema.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { useWorkspaceUsers } from '../api/two-factor.js';
import { agentSessionHref, originalRunHref, webHref } from '../lib/href.js';
import { Overlay } from '../ui/Overlay.js';
import { Control } from '../ui/primitives.js';
import { PageHeader } from '../ui/Shell.js';
import { NotificationSettings } from './NotificationSettings.js';
import { ReviewAccess } from './ProtectedActions.js';
import './attention.css';
import './outbox.css';

type Item = Json200<'get_attention_item'>['item'];
type Query = NonNullable<operations['list_attention_items']['parameters']['query']>;
const labels: Record<string, string> = {
  waiting_for_sync: 'Connection restored · Waiting for a successful sync',
  disconnected: 'Source disconnected',
  reconnect_required: 'Reconnect this source',
  email_scope_missing: 'Grant access for email matching',
  setup_incomplete: 'Finish source setup',
  delivery_failed: 'Check failed intake',
  run_failed: 'Imports failed',
  presence_failed: 'Presence checks failed',
  gateway_rotation_pending: 'Finish credential rotation',
  gateway_rotation_overdue: 'Credential rotation overdue',
  verify_failed: 'Source verification failed',
  slack_workflow: 'Slack workflow',
  journey_completed: 'Journey completed',
  milestone_completed: 'Milestone reached',
  award_given: 'Award received',
  event_registered: 'Registered for an event',
  event_unregistered: 'Registration cancelled',
  tightknit_activity: 'Tightknit activity log',
  workflow_execution_started: 'Workflow started',
  workflow_execution_result: 'Workflow result',
  workflow_step_execution_result: 'Step result',
  team_card: 'Team card',
  profile_sync: 'Profile sync',
  sync_queue: 'Queued for sync',
  'google-sheets_receipt': 'Google Sheets confirmed one row written',
  s3_receipt: 'S3 stored the export object',
  postgres_receipt: 'PostgreSQL confirmed one row written',
  snowflake_receipt: 'Snowflake confirmed one row written',
  bigquery_receipt: 'BigQuery confirmed one row written',
  tightknit_mirror: 'Tightknit recorded the same Slack post',
  slack_receipt: 'Slack confirmed the team post',
  teams_receipt: 'Microsoft Teams confirmed the team post',
  crm_queue: 'Queued for CRM',
  crm_receipt: 'CRM record saved',
  contact: 'CRM contact',
  reconnect: 'Reconnect',
  failed: 'Failed',
  workflow_failed: 'Workflow failed',
  rejected: 'Update rejected',
  uncertain: 'Check delivery',
  approval_required: 'Approval requested',
  input_required: 'Input needed',
  access_requested: 'Review access',
  timeout: 'Check outcome',
  connection: 'Check connection',
  blocked: 'Action blocked',
  no_update: 'No update',
  needs_input: 'Needs input',
  in_progress: 'In progress',
  opened: 'Opened',
  claim: 'Claimed',
  assign: 'Reassigned',
  resolve: 'Resolved',
  reopen: 'Reopened',
  comment: 'Commented',
};
export const wording = (s: string) =>
  labels[s] ??
  (/^workflow_step_(started|result)_\d+$/.test(s)
    ? `Step ${s.split('_').at(-1)} ${s.includes('started') ? 'started' : 'result'}`
    : s[0]?.toUpperCase() + s.slice(1).replaceAll('_', ' '));
const title = (i: Item) =>
  `${i.reason === 'failed' ? 'Delivery failed' : wording(i.reason)} · ${i.service}`;
const stamp = (iso: string) =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
function Kind({ item }: { item: Item }) {
  return (
    <span role="img" className="work-icon" data-kind={item.kind} aria-label={wording(item.kind)}>
      {item.kind === 'issue' ? '!' : '?'}
    </span>
  );
}
function State({ item }: { item: Item }) {
  return (
    <span className="work-state" data-state={item.state}>
      {wording(item.state)}
    </span>
  );
}
export function HomeAttention() {
  const q = useAttention(),
    data = q.data;
  if (!data)
    return q.isError ? (
      <Control onClick={() => void q.refetch()}>Couldn’t check for issues. Retry</Control>
    ) : null;
  const total = data.issues + data.requests;
  if (!total && !q.isError) return null;
  return (
    <section aria-label="Needs attention" className="work-summary">
      <header>
        <strong>Needs attention</strong>
        {q.isError ? (
          <Control onClick={() => void q.refetch()}>Counts may be out of date. Retry</Control>
        ) : null}
        <span>
          {data.issues} {data.issues === 1 ? 'issue' : 'issues'} · {data.requests}{' '}
          {data.requests === 1 ? 'request' : 'requests'} · {data.mine} assigned to me
        </span>
        <Link className="ml-auto text-accent" to="/attention">
          View all {total} →
        </Link>
      </header>
    </section>
  );
}
export function Attention() {
  const summary = useAttention().data,
    session = useSession().data;
  const owner = activeWorkspace(session)?.role === 'owner';
  const search = useSearch({ from: '/attention' }),
    navigate = useNavigate();
  const filter: Query = {
    ...(search.area ? { area: search.area as NonNullable<Query['area']> } : {}),
    ...(search.connection_id ? { connection_id: search.connection_id } : {}),
    ...(search.kind ? { kind: search.kind as NonNullable<Query['kind']> } : {}),
    ...(search.state ? { state: search.state as NonNullable<Query['state']> } : {}),
    ...(search.assignee ? { assignee: search.assignee } : {}),
    ...(search.service ? { service: search.service } : {}),
  };
  const [prefs, setPrefs] = useState(!!search.preferences);
  const [pages, setPages] = useState<string[]>([]);
  const change = (v: Query) => {
    setPages([]);
    void navigate({ to: '/attention', search: { ...v }, replace: true });
  };
  const users = useWorkspaceUsers(owner);
  const name = (p: string | null) =>
    !p
      ? 'Unassigned'
      : (users.data?.users.find((u) => `user:${u.userId}` === p)?.name ??
        (p === `user:${session?.user?.id}` ? 'Me' : 'Teammate'));
  const cursor = pages.at(-1);
  const q = useQuery({
    queryKey: ['attention', session?.activeWorkspaceId, 'list', filter, cursor],
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/attention', {
          signal,
          params: { query: { ...filter, ...(cursor ? { cursor } : {}) } },
        }),
      ),
    refetchInterval: cursor ? false : 60000,
  });
  const total = summary ? summary.issues + summary.requests : undefined;
  const closed = filter.state === 'closed';
  const next = q.data?.nextCursor;
  return (
    <>
      <PageHeader
        title="Needs attention"
        summary={summary ? `${summary.issues} issues · ${summary.requests} requests` : undefined}
        actions={
          <div className="flex gap-4 items-center">
            <Link to="/">Home</Link>
            <Control onClick={() => setPrefs(true)}>Notifications</Control>
          </div>
        }
      />
      <div className="ob work">
        <div className="ob-tools">
          <div className="ob-tabs">
            {(
              [
                ['All', undefined, total],
                ['Issues', 'issue', summary?.issues],
                ['Requests', 'request', summary?.requests],
                ['Assigned to me', 'me', summary?.mine],
              ] as const
            ).map(([text, value, n]) => (
              <button
                type="button"
                key={text}
                aria-pressed={(filter.kind ?? filter.assignee) === value}
                onClick={() =>
                  change({
                    ...(closed ? { state: 'closed' } : {}),
                    ...(value === 'me' ? { assignee: 'me' } : value ? { kind: value } : {}),
                  })
                }
              >
                {text} {closed ? '' : n}
              </button>
            ))}
          </div>
          <select
            aria-label="Area"
            value={filter.area ?? ''}
            onChange={(e) => {
              const { area: _, connection_id: _id, ...rest } = filter;
              change(
                e.target.value
                  ? { ...rest, area: e.target.value as NonNullable<Query['area']> }
                  : rest,
              );
            }}
          >
            <option value="">All areas</option>
            {['sources', 'deliveries', 'automations', 'access'].map((x) => (
              <option key={x} value={x}>
                {wording(x)}
              </option>
            ))}
          </select>
          <select
            aria-label="State"
            value={filter.state ?? 'active'}
            onChange={(e) =>
              change({ ...filter, state: e.target.value as NonNullable<Query['state']> })
            }
          >
            {['active', 'open', 'in_progress', 'needs_input', 'closed'].map((s) => (
              <option key={s} value={s}>
                {s === 'closed' ? 'Resolved' : wording(s)}
              </option>
            ))}
          </select>
          <select
            aria-label="Assigned to"
            value={filter.assignee ?? ''}
            onChange={(e) => {
              const { assignee: _, ...rest } = filter;
              change(e.target.value ? { ...rest, assignee: e.target.value } : rest);
            }}
          >
            <option value="">Assignee</option>
            <option value="me">Me</option>
            <option value="unassigned">Unassigned</option>
            {users.data?.users.map((u) => (
              <option key={u.userId} value={`user:${u.userId}`}>
                {u.name}
              </option>
            ))}
          </select>
          <input
            className="ob-find"
            placeholder="Service"
            aria-label="Service"
            value={filter.service ?? ''}
            onChange={(e) => {
              const { service: _, ...rest } = filter;
              change(e.target.value ? { ...rest, service: e.target.value } : rest);
            }}
          />
        </div>
        <div className="work-grid work-heading">
          <span>Issue or request</span>
          <span>Impact</span>
          <span>Status</span>
          <span>Assigned to</span>
          <span>Updated ↓</span>
        </div>
        <div className="ob-scroll">
          {q.isPending ? (
            <p className="p-6">Checking for work…</p>
          ) : q.isError ? (
            <Control onClick={() => void q.refetch()}>Couldn’t load work. Retry</Control>
          ) : !q.data.items.length ? (
            <p className="p-6">
              No items in this view.{' '}
              <button type="button" className="text-accent" onClick={() => change({})}>
                Clear filters
              </button>
            </p>
          ) : (
            q.data.items.map((i) => (
              <Link
                className="work-grid"
                key={i.id}
                to="/attention"
                search={{ ...filter, item: i.id }}
              >
                <span className="flex items-center gap-3">
                  <Kind item={i} />
                  <span>
                    <strong>{wording(i.reason)}</strong>
                    <small className="block text-muted">{i.service}</small>
                  </span>
                </span>
                <span>
                  {i.connection_id
                    ? 'Source connection'
                    : i.kind === 'request'
                      ? 'Decision'
                      : `${i.impact} updates`}
                </span>
                <State item={i} />
                <span>{name(i.assignee)}</span>
                <span className="text-muted">{stamp(i.updatedAt)}</span>
              </Link>
            ))
          )}
          <div className="ob-tools">
            {pages.length > 0 && (
              <Control onClick={() => setPages((p) => p.slice(0, -1))}>Previous</Control>
            )}
            {next && <Control onClick={() => setPages([...pages, next])}>Next</Control>}
            <button
              type="button"
              className="ml-auto text-accent"
              onClick={() => change(closed ? {} : { state: 'closed' })}
            >
              {closed ? 'View active items' : 'View resolved items'} →
            </button>
          </div>
        </div>
        {search.item && (
          <Issue
            key={search.item}
            id={search.item}
            owner={owner}
            close={() => void navigate({ to: '/attention', search: { ...filter } })}
            name={name}
          />
        )}
        {prefs && <NotificationSettings owner={owner} close={() => setPrefs(false)} />}
      </div>
    </>
  );
}
export function Workflow({ id }: { id: string }) {
  return <Run key={id} initial={id} />;
}
/** One automation run. `null` asks for nothing. */
export function useWorkflowRun(id: string | null) {
  const workspace = useSession().data?.activeWorkspaceId;
  return useQuery({
    queryKey: ['attention', workspace, 'run', id],
    enabled: id !== null,
    refetchInterval: (q) =>
      ['waiting', 'running'].includes(q.state.data?.state ?? '') ? 30000 : false,
    queryFn: async () =>
      unwrap(await api.GET('/v1/workflow-runs/{id}', { params: { path: { id: id ?? '' } } })),
  });
}
function Run({ initial }: { initial: string }) {
  const [id, select] = useState(initial);
  const q = useWorkflowRun(id);
  if (!q.data) return <p>{q.isError ? 'Run unavailable' : 'Checking workflow…'}</p>;
  const r = q.data;
  const session = agentSessionHref(r.session_url);
  // The server builds n8n execution links from the workspace's own webhook host, so
  // any explicit web address is kept as a link, as before; other schemes are not.
  const original = originalRunHref(r.link) ?? webHref(r.link);
  return (
    <section className="work-panel">
      <strong>
        {r.name} · {wording(r.state)}
      </strong>
      {r.receipt_id && (
        <Link className="text-accent" to="/outbox" search={{ delivery: r.receipt_id }}>
          Delivery receipt →
        </Link>
      )}
      {session ? (
        <a className="text-accent-text" target="_blank" rel="noopener noreferrer" href={session}>
          {session.startsWith('https://chatgpt.com/')
            ? 'Open conversation in ChatGPT ↗'
            : 'Open session in Claude ↗'}
        </a>
      ) : r.session_url ? (
        <p>Session link unavailable.</p>
      ) : null}
      {r.executions && r.executions.length > 1 && (
        <label>
          Execution
          <select value={id} onChange={(e) => select(e.target.value)}>
            {!r.executions.some((e) => e.id === id) && (
              <option value={id}>Earlier execution</option>
            )}
            {r.executions.map((e) => (
              <option key={e.id} value={e.id}>
                {e.latest ? 'Latest · ' : ''}
                {stamp(e.at)} · {wording(e.state)}
              </option>
            ))}
          </select>
        </label>
      )}
      {r.updates.map((u) => (
        <div key={u.sequence + u.source + u.at}>
          <small>
            {stamp(u.at)} · {wording(u.source)} {u.tool && <> · {u.tool}</>}{' '}
            {u.duration !== undefined && <> · {u.duration} ms</>}
          </small>
          {u.source === 'provider' && (
            <p>
              Run status · {wording(u.state)}
              {u.state === 'completed' ? ' · Individual actions need separate confirmation.' : ''}
            </p>
          )}
          {u.steps.map((s) => (
            <p key={s.key}>
              {r.plan.find((p) => p.key === s.key)?.label ?? wording(s.key)} · {wording(s.state)}{' '}
              {s.reason && wording(s.reason)}
            </p>
          ))}
        </div>
      ))}
      {r.actions?.length ? (
        <>
          <strong>Member actions</strong>
          {r.actions.map((action) => (
            <div key={action.id}>
              <p>
                {wording(action.kind)} · {wording(action.state)} · {wording(action.evidence)}
              </p>
              <small>
                {stamp(action.at)}
                {action.receipts
                  .map(wording)
                  .map((text) => ` · ${text}`)
                  .join('')}
              </small>
            </div>
          ))}
          {r.more_actions && <small>Showing the latest 20 actions.</small>}
        </>
      ) : null}
      {original ? (
        <a href={original} target="_blank" rel="noopener noreferrer">
          Open original run ↗
        </a>
      ) : r.link ? (
        <p>{r.link}</p>
      ) : null}
      <Control onClick={() => void q.refetch()}>Check for updates</Control>
    </section>
  );
}
function Issue({
  id,
  close,
  owner,
  name,
}: {
  id: string;
  close: () => void;
  owner: boolean;
  name: (p: string | null) => string;
}) {
  const client = useQueryClient(),
    users = useWorkspaceUsers(owner);
  const workspace = useSession().data?.activeWorkspaceId;
  const [mention, notify] = useState('');
  const [comment, setComment] = useState('');
  const q = useQuery({
    queryKey: ['attention', workspace, 'item', id],
    queryFn: async () => unwrap(await api.GET('/v1/attention/{id}', { params: { path: { id } } })),
  });
  const item = q.data?.item;
  const save = useMutation({
    mutationFn: async ({
      action,
      assignee,
      occurrence,
    }: {
      action: operations['triage_issue']['requestBody']['content']['application/json']['action'];
      assignee?: string;
      occurrence?: string;
    }) =>
      unwrap(
        await api.POST('/v1/attention/issues/{id}', {
          params: { path: { id } },
          body: {
            version: item?.version ?? 0,
            key: crypto.randomUUID(),
            action,
            ...(action === 'comment' && mention ? { mention } : {}),
            ...(occurrence ? { occurrence } : {}),
            ...(assignee ? { assignee } : {}),
            ...(comment.trim() && ['comment', 'review', 'resolve'].includes(action)
              ? { comment: comment.trim() }
              : {}),
          },
        }),
      ),
    onSuccess: async () => {
      setComment('');
      notify('');
      await client.invalidateQueries({ queryKey: ['attention'] });
      await client.invalidateQueries({ queryKey: ['outbox'] });
      if (item?.connection_id) await client.invalidateQueries({ queryKey: ['connections'] });
    },
  });
  const run = q.data?.occurrences.find((o) => o.runId)?.runId;
  return (
    <Overlay
      side
      mobile="fullscreen"
      title={item ? wording(item.kind) : 'Needs attention'}
      onClose={close}
    >
      <div className="work-panel">
        {!item ? (
          <p>{q.isError ? 'This item is unavailable.' : 'Checking…'}</p>
        ) : (
          <>
            <h2>{title(item)}</h2>
            <div className="flex flex-wrap items-center gap-3">
              <State item={item} />
              <span>{name(item.assignee)}</span>
            </div>
            {item.kind === 'request' ? (
              item.source === 'gateway' ? (
                <ReviewAccess id={item.sourceKey} owner={owner} />
              ) : (
                <p>
                  Review this in the original agent conversation. Datum will update when the agent
                  reports a decision.
                </p>
              )
            ) : (
              <>
                {item.connection_id ? (
                  <div className="work-panel">
                    <span>Detected {stamp(item.detectedAt)}</span>
                    {q.data?.connection?.last_success_at && (
                      <p>Last successful sync {stamp(q.data.connection.last_success_at)}</p>
                    )}
                    {item.state !== 'resolved' && (
                      <p>
                        {item.reason === 'email_scope_missing'
                          ? 'Matching by email may be incomplete.'
                          : item.reason === 'presence_failed'
                            ? 'Presence data may be incomplete.'
                            : item.reason.startsWith('gateway_rotation')
                              ? 'An owner needs to finish credential rotation.'
                              : 'New activity may be missing until the source catches up.'}
                      </p>
                    )}
                    <Link
                      className="text-accent"
                      to="/sources/$id"
                      params={{ id: item.connection_id }}
                      search={{
                        tab: q.data?.connection?.action ?? 'overview',
                        ...(q.data?.connection?.intake_id
                          ? { intake: q.data.connection.intake_id }
                          : {}),
                      }}
                    >
                      {q.data?.connection?.action === 'settings'
                        ? 'Open source settings'
                        : q.data?.connection?.action === 'intake'
                          ? 'Check intake'
                          : q.data?.connection?.action === 'runs'
                            ? 'Check sync history'
                            : 'View source'}{' '}
                      →
                    </Link>
                  </div>
                ) : (
                  <p>
                    {item.impact} affected updates.{' '}
                    {item.source === 'slack_workflow'
                      ? 'Check the failed step in Slack before repeating any actions.'
                      : item.reason === 'reconnect'
                        ? 'Reconnect the account in Settings, then check the remaining deliveries.'
                        : 'Check the outcome before retrying a delivery.'}
                  </p>
                )}
                {item.state !== 'resolved' && (
                  <div className="flex flex-wrap gap-2">
                    <Control onClick={() => save.mutate({ action: 'claim' })}>Assign to me</Control>
                    {owner && item.shared && (
                      <select
                        aria-label="Assign to"
                        value={item.assignee ?? ''}
                        onChange={(e) =>
                          save.mutate({ action: 'assign', assignee: e.target.value })
                        }
                      >
                        <option disabled value="">
                          Assign…
                        </option>
                        {users.data?.users
                          .filter((u) => u.role !== 'viewer')
                          .map((u) => (
                            <option key={u.userId} value={`user:${u.userId}`}>
                              {u.name}
                            </option>
                          ))}
                      </select>
                    )}
                    <Control onClick={() => save.mutate({ action: 'follow' })}>Follow</Control>
                    <Control onClick={() => save.mutate({ action: 'unfollow' })}>Unfollow</Control>
                    <Control onClick={() => save.mutate({ action: 'mute' })}>Mute for 24h</Control>
                  </div>
                )}
              </>
            )}
            {run && (
              <Link to="/automations" className="text-accent" search={{ run }}>
                View automation →
              </Link>
            )}
            {q.data?.occurrences.map(
              (o) =>
                (o.deliveryId || o.actionId) && (
                  <div key={o.id} className="flex flex-wrap items-center gap-2">
                    {o.actionId ? (
                      <Link className="text-accent" to="/automations" search={{ item: o.actionId }}>
                        Check Slack workflow →
                      </Link>
                    ) : (
                      o.deliveryId && (
                        <Link
                          className="text-accent"
                          to="/outbox"
                          search={{ delivery: o.deliveryId }}
                        >
                          Check delivery · {o.deliveryId.slice(0, 8)} · {wording(o.state)} →
                        </Link>
                      )
                    )}
                    {o.state === 'open' &&
                      item.kind === 'issue' &&
                      (!item.connection_id || owner) && (
                        <Control
                          disabled={!comment.trim() || save.isPending}
                          onClick={() => save.mutate({ action: 'review', occurrence: o.id })}
                        >
                          Mark checked
                        </Control>
                      )}
                  </div>
                ),
            )}
            <h3>Activity</h3>
            {q.data?.activity.map((a) => (
              <div key={a.at + a.action}>
                <small className="text-muted">
                  {stamp(a.at)} · {a.actor === 'system' ? 'Datum' : name(a.actor)}
                </small>
                <p>{wording(a.action)}</p>
                {a.comment && <p className="rounded-panel bg-wash p-3">{a.comment}</p>}
              </div>
            ))}
            {item.kind === 'issue' &&
              (item.state === 'resolved' ? (
                <Control onClick={() => save.mutate({ action: 'reopen' })}>Reopen issue</Control>
              ) : (
                <>
                  {owner && item.shared && (
                    <label>
                      Notify with comment
                      <select value={mention} onChange={(e) => notify(e.target.value)}>
                        <option value="">No one else</option>
                        {users.data?.users
                          .filter((u) => u.role !== 'viewer')
                          .map((u) => (
                            <option key={u.userId} value={`user:${u.userId}`}>
                              {u.name}
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                  <textarea
                    placeholder="Add a note before marking an update checked or resolving the issue"
                    aria-label="Comment"
                    maxLength={1000}
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                  />
                  <div className="flex gap-2">
                    <Control
                      disabled={!comment.trim() || save.isPending}
                      onClick={() => save.mutate({ action: 'comment' })}
                    >
                      Comment
                    </Control>
                    <Control
                      disabled={
                        (!!item.connection_id && !owner) || !comment.trim() || save.isPending
                      }
                      onClick={() => save.mutate({ action: 'resolve' })}
                    >
                      Resolve with note
                    </Control>
                  </div>
                </>
              ))}
            {save.isError && (
              <p role="alert">Couldn’t apply this change. Refresh and check your access.</p>
            )}
          </>
        )}
      </div>
    </Overlay>
  );
}
