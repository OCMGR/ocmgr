import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { useAttention } from '../api/attention.js';
import { api, type Json200, unwrap } from '../api/client.js';
import type { operations } from '../api/schema.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { useWorkspaceUsers } from '../api/two-factor.js';
import { agentSessionHref, originalRunHref, webHref } from '../lib/href.js';
import { Callout } from '../ui/Callout.js';
import { Field, Select, Textarea, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { LoadError } from '../ui/LoadError.js';
import { Segmented } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, controlClass, cx, panelStack, textLink } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
import type { DotTone } from '../ui/StatusDot.js';
import { ResultDot } from '../ui/StatusDot.js';
import {
  CellAnchor,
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
import { usePages, useShownPage } from '../ui/usePages.js';
import { useRowLinks } from '../ui/useRowLinks.js';
import { useWidth } from '../ui/useWidth.js';
import { NotificationSettings } from './NotificationSettings.js';
import { ReviewAccess } from './ProtectedActions.js';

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
const impact = (i: Item) =>
  i.connection_id
    ? 'Source connection'
    : i.kind === 'request'
      ? 'Decision'
      : `${i.impact} ${i.impact === 1 ? 'update' : 'updates'}`;
const tones: Record<string, DotTone> = {
  open: 'attention',
  needs_input: 'attention',
  in_progress: 'waiting',
  resolved: 'healthy',
};
function State({ item }: { item: Item }) {
  return <ResultDot tone={tones[item.state] ?? 'quiet'}>{wording(item.state)}</ResultDot>;
}
export function HomeAttention() {
  const q = useAttention(),
    data = q.data;
  if (!data)
    return q.isError ? (
      <LoadError what="issues and requests" onRetry={() => void q.refetch()} />
    ) : null;
  const total = data.issues + data.requests;
  if (!total && !q.isError) return null;
  return (
    <section aria-label="Needs attention" className="shrink-0">
      <Callout
        title="Needs attention"
        detail={`${data.issues} ${data.issues === 1 ? 'issue' : 'issues'} · ${data.requests} ${
          data.requests === 1 ? 'request' : 'requests'
        } · ${data.mine} assigned to me`}
        action={
          <span className="flex flex-wrap items-center justify-end gap-3">
            {q.isError && (
              <Control onClick={() => void q.refetch()}>Counts may be out of date. Retry</Control>
            )}
            <Link className={textLink} to="/attention">
              View all {total} →
            </Link>
          </span>
        }
      />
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
  const paging = usePages(JSON.stringify([session?.activeWorkspaceId, filter]));
  const { cursor } = paging;
  const phone = usePhone();
  const rowLinks = useRowLinks();
  const change = (v: Query) => {
    paging.reset();
    void navigate({ to: '/attention', search: { ...v }, replace: true });
  };
  const users = useWorkspaceUsers(owner);
  const name = (p: string | null) =>
    !p
      ? 'Unassigned'
      : (users.data?.users.find((u) => `user:${u.userId}` === p)?.name ??
        (p === `user:${session?.user?.id}` ? 'Me' : 'Teammate'));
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
  const page = useShownPage(paging, q);
  const { pages } = page;
  const total = summary ? summary.issues + summary.requests : undefined;
  const closed = filter.state === 'closed';
  const next = page.data?.nextCursor;
  // The columns that go first in a narrow window.
  const [box, width] = useWidth();
  const wide = width > 900,
    medium = width > 700;
  const columns = phone ? 2 : 3 + Number(medium) + Number(wide);
  const view = filter.kind ?? (filter.assignee === 'me' ? 'me' : filter.assignee ? 'other' : 'all');
  const tab = (value: string, text: string, n: number | undefined) => ({
    value,
    label: (
      <>
        {text}{' '}
        {!closed && n !== undefined && (
          <span className="font-normal tabular-nums text-muted">{n}</span>
        )}
      </>
    ),
  });
  return (
    <>
      <PageHeader
        title="Needs attention"
        summary={
          summary
            ? `${summary.issues} ${summary.issues === 1 ? 'issue' : 'issues'} · ${summary.requests} ${
                summary.requests === 1 ? 'request' : 'requests'
              }`
            : undefined
        }
        actions={
          <>
            <Link className={controlClass('ghost')} to="/">
              Home
            </Link>
            <Control onClick={() => setPrefs(true)}>Notifications</Control>
          </>
        }
      />
      <Toolbar>
        <Segmented
          label="Items shown"
          className="max-w-full overflow-x-auto"
          options={[
            tab('all', 'All', total),
            tab('issue', 'Issues', summary?.issues),
            tab('request', 'Requests', summary?.requests),
            tab('me', 'Assigned to me', summary?.mine),
          ]}
          value={view}
          onChange={(value) =>
            change({
              ...(closed ? { state: 'closed' } : {}),
              ...(value === 'me'
                ? { assignee: 'me' }
                : value === 'issue' || value === 'request'
                  ? { kind: value }
                  : {}),
            })
          }
        />
        <Select
          label="Area"
          className="w-[126px]"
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
        </Select>
        <Select
          label="State"
          className="w-[126px]"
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
        </Select>
        <Select
          label="Assigned to"
          className="w-[126px]"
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
        </Select>
        <TextInput
          className="w-[126px]"
          placeholder="Service"
          aria-label="Service"
          value={filter.service ?? ''}
          onChange={(e) => {
            const { service: _, ...rest } = filter;
            change(e.target.value ? { ...rest, service: e.target.value } : rest);
          }}
        />
      </Toolbar>
      <ScrollPage>
        <div ref={box} className="contain-inline-size" aria-busy={page.waiting}>
          <Table
            label="Needs attention"
            ref={rowLinks}
            className={cx(phoneGutter, page.waiting && 'opacity-55')}
          >
            {phone ? (
              <PhoneTableHead first="Issue or request" second="Status and time" />
            ) : (
              <TableHead sticky>
                <Th>Issue or request</Th>
                {wide && <Th width="w-[150px]">Impact</Th>}
                <Th width="w-[130px]">Status</Th>
                {medium && <Th width="w-[150px]">Assigned to</Th>}
                <Th width="w-[134px]" sorted="descending">
                  Updated
                </Th>
              </TableHead>
            )}
            {q.isError && !!page.data?.items.length && page.failed !== 'older' && (
              <TableLoadError
                colSpan={columns}
                what={page.failed ? 'the previous page' : 'the latest issues and requests'}
                onRetry={() => void q.refetch()}
              />
            )}
            {!page.data?.items.length ? (
              <TableMessage colSpan={columns}>
                {q.isPending ? (
                  'Checking for work…'
                ) : q.isError ? (
                  <LoadError what="issues and requests" onRetry={() => void q.refetch()} />
                ) : (
                  <span className="flex items-center gap-2.5">
                    No items in this view.
                    <Control onClick={() => change({})}>Clear filters</Control>
                  </span>
                )}
              </TableMessage>
            ) : (
              <TableBody>
                {page.data.items.map((i) => (
                  <TableRow key={i.id} className="cursor-pointer" selected={i.id === search.item}>
                    <Td kind="anchor" className="max-md:py-2.5">
                      <CellAnchor
                        secondary={
                          // A fact with no column of its own reads under the name.
                          phone ? (
                            <>
                              <span className="block truncate">
                                {wording(i.kind)} · {i.service}
                              </span>
                              <span className="block truncate">
                                {impact(i)} · {name(i.assignee)}
                              </span>
                            </>
                          ) : (
                            [
                              wording(i.kind),
                              i.service,
                              !wide && impact(i),
                              !medium && name(i.assignee),
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          )
                        }
                      >
                        <Link to="/attention" search={{ ...filter, item: i.id }} data-row-link>
                          {wording(i.reason)}
                        </Link>
                      </CellAnchor>
                    </Td>
                    {phone ? (
                      <Td align="right">
                        <span className="flex justify-end">
                          <State item={i} />
                        </span>
                        <span className="block text-fine tabular-nums text-muted">
                          {stamp(i.updatedAt)}
                        </span>
                      </Td>
                    ) : (
                      <>
                        {wide && <Td>{impact(i)}</Td>}
                        <Td>
                          <span className="flex">
                            <State item={i} />
                          </span>
                        </Td>
                        {medium && <Td>{name(i.assignee)}</Td>}
                        <Td kind="meta">{stamp(i.updatedAt)}</Td>
                      </>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            )}
            {page.failed === 'older' && !!page.data?.items.length && (
              <TableLoadError
                colSpan={columns}
                what="the next page"
                onRetry={() => void q.refetch()}
              />
            )}
            <TableFooter
              colSpan={columns}
              action={
                (pages.length > 0 || next) && (
                  <span className="flex items-center gap-2">
                    {pages.length > 0 && (
                      <Control onClick={() => page.go(pages.slice(0, -1))}>Previous</Control>
                    )}
                    {next && <Control onClick={() => page.go([...pages, next])}>Next</Control>}
                  </span>
                )
              }
            >
              <button
                type="button"
                className={textLink}
                onClick={() => change(closed ? {} : { state: 'closed' })}
              >
                {closed ? 'View active items' : 'View resolved items'} →
              </button>
            </TableFooter>
          </Table>
        </div>
      </ScrollPage>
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
    </>
  );
}
const fine = 'block text-fine text-muted';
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
  if (!q.data)
    return <p className="text-muted">{q.isError ? 'Run unavailable' : 'Checking workflow…'}</p>;
  const r = q.data;
  const session = agentSessionHref(r.session_url);
  // The server builds n8n execution links from the workspace's own webhook host, so
  // any explicit web address is kept as a link, as before; other schemes are not.
  const original = originalRunHref(r.link) ?? webHref(r.link);
  return (
    <section className={panelStack}>
      <SectionHeading level="card" title={`${r.name} · ${wording(r.state)}`} />
      {r.receipt_id && (
        <Link className={textLink} to="/outbox" search={{ delivery: r.receipt_id }}>
          Delivery receipt →
        </Link>
      )}
      {session ? (
        <a className={textLink} target="_blank" rel="noopener noreferrer" href={session}>
          {session.startsWith('https://chatgpt.com/')
            ? 'Open conversation in ChatGPT ↗'
            : 'Open session in Claude ↗'}
        </a>
      ) : r.session_url ? (
        <p className="text-muted">Session link unavailable.</p>
      ) : null}
      {r.executions && r.executions.length > 1 && (
        <Field label="Execution">
          <Select value={id} onChange={(e) => select(e.target.value)}>
            {!r.executions.some((e) => e.id === id) && (
              <option value={id}>Earlier execution</option>
            )}
            {r.executions.map((e) => (
              <option key={e.id} value={e.id}>
                {e.latest ? 'Latest · ' : ''}
                {stamp(e.at)} · {wording(e.state)}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {r.updates.map((u) => (
        <div key={u.sequence + u.source + u.at}>
          <small className={fine}>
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
          <SectionHeading level="card" title="Member actions" />
          {r.actions.map((action) => (
            <div key={action.id}>
              <p>
                {wording(action.kind)} · {wording(action.state)} · {wording(action.evidence)}
              </p>
              <small className={fine}>
                {stamp(action.at)}
                {action.receipts
                  .map(wording)
                  .map((text) => ` · ${text}`)
                  .join('')}
              </small>
            </div>
          ))}
          {r.more_actions && <small className={fine}>Showing the latest 20 actions.</small>}
        </>
      ) : null}
      {original ? (
        <a className={textLink} href={original} target="_blank" rel="noopener noreferrer">
          Open original run ↗
        </a>
      ) : r.link ? (
        <p className="text-muted">{r.link}</p>
      ) : null}
      <Control className="self-start" onClick={() => void q.refetch()}>
        Check for updates
      </Control>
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
      <div className={panelStack}>
        {!item ? (
          <p className="text-muted">{q.isError ? 'This item is unavailable.' : 'Checking…'}</p>
        ) : (
          <>
            <SectionHeading title={title(item)} />
            <div className="flex flex-wrap items-center gap-3">
              <State item={item} />
              <span className="text-muted">{name(item.assignee)}</span>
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
                  <div className="flex flex-col gap-2">
                    <span className="text-muted">Detected {stamp(item.detectedAt)}</span>
                    {q.data?.connection?.last_success_at && (
                      <p className="text-muted">
                        Last successful sync {stamp(q.data.connection.last_success_at)}
                      </p>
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
                      className={textLink}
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
                    {item.impact} affected {item.impact === 1 ? 'update' : 'updates'}.{' '}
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
                      <Select
                        label="Assign to"
                        className="w-[150px]"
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
                      </Select>
                    )}
                    <Control onClick={() => save.mutate({ action: 'follow' })}>Follow</Control>
                    <Control onClick={() => save.mutate({ action: 'unfollow' })}>Unfollow</Control>
                    <Control onClick={() => save.mutate({ action: 'mute' })}>Mute for 24h</Control>
                  </div>
                )}
              </>
            )}
            {run && (
              <Link to="/automations" className={textLink} search={{ run }}>
                View automation →
              </Link>
            )}
            {q.data?.occurrences.map(
              (o) =>
                (o.deliveryId || o.actionId) && (
                  <div key={o.id} className="flex flex-wrap items-center gap-3">
                    {o.actionId ? (
                      <Link className={textLink} to="/automations" search={{ item: o.actionId }}>
                        Check Slack workflow →
                      </Link>
                    ) : (
                      o.deliveryId && (
                        <Link className={textLink} to="/outbox" search={{ delivery: o.deliveryId }}>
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
            <SectionHeading level="card" title="Activity" className="border-t border-rule pt-4" />
            {q.data?.activity.map((a) => (
              <div key={a.at + a.action}>
                <small className={fine}>
                  {stamp(a.at)} · {a.actor === 'system' ? 'Datum' : name(a.actor)}
                </small>
                <p>{wording(a.action)}</p>
                {a.comment && <p className="mt-1.5 rounded-panel bg-panel p-3">{a.comment}</p>}
              </div>
            ))}
            {item.kind === 'issue' &&
              (item.state === 'resolved' ? (
                <Control className="self-start" onClick={() => save.mutate({ action: 'reopen' })}>
                  Reopen issue
                </Control>
              ) : (
                <>
                  {owner && item.shared && (
                    <Field label="Notify with comment">
                      <Select value={mention} onChange={(e) => notify(e.target.value)}>
                        <option value="">No one else</option>
                        {users.data?.users
                          .filter((u) => u.role !== 'viewer')
                          .map((u) => (
                            <option key={u.userId} value={`user:${u.userId}`}>
                              {u.name}
                            </option>
                          ))}
                      </Select>
                    </Field>
                  )}
                  <Textarea
                    rows={4}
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
              <ErrorLine>Couldn’t apply this change. Refresh and check your access.</ErrorLine>
            )}
          </>
        )}
      </div>
    </Overlay>
  );
}
