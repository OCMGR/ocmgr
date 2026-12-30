import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useAttention } from '../api/attention.js';
import { api, type Json200, unwrap } from '../api/client.js';
import { useDestinations } from '../api/queries.js';
import type { operations } from '../api/schema.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { useWorkspaceUsers } from '../api/two-factor.js';
import { counted } from '../lib/counted.js';
import { attentionService, serviceValue } from '../lib/destination-name.js';
import { stamp, wording } from '../lib/workflow-labels.js';
import { Disclosure } from '../ui/Disclosure.js';
import { Field, Select, Textarea, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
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
import { useToast } from '../ui/Toast.js';
import { Toolbar } from '../ui/Toolbar.js';
import { usePages, useShownPage } from '../ui/usePages.js';
import { useRowLinks } from '../ui/useRowLinks.js';
import { useWidth } from '../ui/useWidth.js';
import { NotificationSettings } from './NotificationSettings.js';
import { ReviewAccess } from './ProtectedActions.js';

type Item = Json200<'get_attention_item'>['item'];
type Query = NonNullable<operations['list_attention_items']['parameters']['query']>;
const problem = (i: Item) => (i.reason === 'failed' ? 'Delivery failed' : wording(i.reason));
const impact = (i: Item) =>
  i.connection_id
    ? 'Source connection'
    : i.kind === 'request'
      ? 'Decision'
      : counted(i.impact, 'update');
const tones: Record<string, DotTone> = {
  open: 'attention',
  needs_input: 'attention',
  in_progress: 'waiting',
  resolved: 'healthy',
};
function State({ item }: { item: Item }) {
  return <ResultDot tone={tones[item.state] ?? 'quiet'}>{wording(item.state)}</ResultDot>;
}
export function Attention() {
  const summary = useAttention().data,
    session = useSession().data;
  const destinations = useDestinations().data?.destinations;
  const service = (i: Item) => attentionService(i, destinations);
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
  const setPrefs = (open: boolean) =>
    void navigate({
      to: '/attention',
      search: { ...filter, ...(open ? { preferences: true } : {}) },
      replace: true,
    });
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
  // Resolve only typed names. A service in a saved URL is already a stored value.
  const [typed, setTyped] = useState<string>();
  // A navigation caused by the debounce can land after the next keystroke.
  // Keep editing the displayed name across that navigation only.
  const pendingService = useRef<string | undefined>(undefined);
  const filterKey = JSON.stringify(filter);
  useEffect(() => {
    if (pendingService.current !== filterKey) setTyped(undefined);
    pendingService.current = undefined;
  }, [filterKey]);
  function applyService(text: string) {
    const { service: _, ...rest } = filter;
    const value = serviceValue(text, page.data?.items ?? [], destinations);
    if (value === (filter.service ?? '')) return;
    const next = value ? { ...rest, service: value } : rest;
    pendingService.current = JSON.stringify(next);
    change(next);
  }
  const applyAfterPause = useEffectEvent(applyService);
  useEffect(() => {
    if (typed === undefined) return;
    const timer = setTimeout(() => applyAfterPause(typed), 300);
    return () => clearTimeout(timer);
  }, [typed]);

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
          <HeldOption
            value={filter.assignee ?? ''}
            choices={[
              'me',
              'unassigned',
              ...(users.data?.users ?? []).map((u) => `user:${u.userId}`),
            ]}
            loaded={users.isSuccess}
          />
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
          value={typed ?? filter.service ?? ''}
          onChange={(e) => setTyped(e.target.value)}
          onBlur={() => {
            if (typed !== undefined) applyService(typed);
            setTyped(undefined);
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
                    {Object.keys(filter).length > 0 && (
                      <Control onClick={() => change({})}>Clear filters</Control>
                    )}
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
                                {wording(i.kind)} · {service(i)}
                              </span>
                              <span className="block truncate">
                                {impact(i)} · {name(i.assignee)}
                              </span>
                            </>
                          ) : (
                            [
                              wording(i.kind),
                              service(i),
                              !wide && impact(i),
                              !medium && name(i.assignee),
                            ]
                              .filter(Boolean)
                              .join(' · ')
                          )
                        }
                      >
                        <Link to="/attention" search={{ ...filter, item: i.id }} data-row-link>
                          {problem(i)}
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
      {search.item && !search.preferences && (
        <Issue
          key={search.item}
          id={search.item}
          owner={owner}
          close={() => void navigate({ to: '/attention', search: { ...filter } })}
          name={name}
          service={service}
        />
      )}
      {search.preferences && <NotificationSettings owner={owner} close={() => setPrefs(false)} />}
    </>
  );
}
/** How many affected updates the panel lists before folding the rest away. */
const SHOWN_UPDATES = 5;
const fine = 'block text-fine text-muted';
function Issue({
  id,
  close,
  owner,
  name,
  service,
}: {
  id: string;
  close: () => void;
  owner: boolean;
  name: (p: string | null) => string;
  service: (i: Item) => string;
}) {
  const toast = useToast();
  const client = useQueryClient(),
    users = useWorkspaceUsers(owner);
  const assignees = (users.data?.users ?? []).filter((u) => u.role !== 'viewer');
  const ids = assignees.map((u) => `user:${u.userId}`);
  const workspace = useSession().data?.activeWorkspaceId;
  const [draft, setDraft] = useState({ comment: '', mention: '' });
  const { comment, mention } = draft;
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
      note,
    }: {
      action: operations['triage_issue']['requestBody']['content']['application/json']['action'];
      assignee?: string;
      occurrence?: string;
      note?: typeof draft;
    }) =>
      unwrap(
        await api.POST('/v1/attention/issues/{id}', {
          params: { path: { id } },
          body: {
            version: item?.version ?? 0,
            key: crypto.randomUUID(),
            action,
            ...(action === 'comment' && note?.mention ? { mention: note.mention } : {}),
            ...(occurrence ? { occurrence } : {}),
            ...(assignee ? { assignee } : {}),
            ...(note?.comment.trim() ? { comment: note.comment.trim() } : {}),
          },
        }),
      ),
    onSuccess: async (_, { action, note }) => {
      // These three leave nothing on the panel that shows they worked.
      if (action === 'follow') toast({ message: 'You follow this issue.' });
      if (action === 'unfollow') toast({ message: 'You no longer follow this issue.' });
      if (action === 'mute') toast({ message: 'Muted for 24 hours.' });
      if (note) setDraft((current) => (current === note ? { comment: '', mention: '' } : current));
      await client.invalidateQueries({ queryKey: ['attention'] });
      await client.invalidateQueries({ queryKey: ['outbox'] });
      if (item?.connection_id) await client.invalidateQueries({ queryKey: ['connections'] });
    },
  });
  const run = q.data?.occurrences.find((o) => o.runId)?.runId;
  type Update = NonNullable<typeof q.data>['occurrences'][number];
  const updates = (q.data?.occurrences ?? []).filter((o) => o.deliveryId || o.actionId);
  const update = (o: Update) =>
    item && (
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
        {o.state === 'open' && item.kind === 'issue' && (!item.connection_id || owner) && (
          <Control
            disabled={!comment.trim() || save.isPending}
            onClick={() => save.mutate({ action: 'review', note: draft, occurrence: o.id })}
          >
            Mark checked
          </Control>
        )}
      </div>
    );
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
            <SectionHeading title={`${problem(item)} · ${service(item)}`} />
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
                    {counted(item.impact, 'affected update')}.{' '}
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
                        <HeldOption
                          value={item.assignee ?? ''}
                          choices={ids}
                          loaded={users.isSuccess}
                        />
                        {assignees.map((u) => (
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
            {updates.slice(0, SHOWN_UPDATES).map(update)}
            {updates.length > SHOWN_UPDATES && (
              // The rest would push the note box, which marking one checked needs, off the panel.
              <Disclosure title={`${updates.length - SHOWN_UPDATES} more`}>
                <div className={panelStack}>{updates.slice(SHOWN_UPDATES).map(update)}</div>
              </Disclosure>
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
                      <Select
                        value={mention}
                        onChange={(e) => setDraft({ ...draft, mention: e.target.value })}
                      >
                        <option value="">No one else</option>
                        <HeldOption value={mention} choices={ids} loaded={users.isSuccess} />
                        {assignees.map((u) => (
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
                    onChange={(e) => setDraft({ ...draft, comment: e.target.value })}
                  />
                  <div className="flex gap-2">
                    <Control
                      disabled={!comment.trim() || save.isPending}
                      onClick={() => save.mutate({ action: 'comment', note: draft })}
                    >
                      Comment
                    </Control>
                    <Control
                      disabled={
                        (!!item.connection_id && !owner) || !comment.trim() || save.isPending
                      }
                      onClick={() => save.mutate({ action: 'resolve', note: draft })}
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
