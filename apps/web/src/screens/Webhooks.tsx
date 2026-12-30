import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { usePageTitle } from '../lib/page-title.js';
import { ActionMenu } from '../ui/ActionMenu.js';
import { Callout } from '../ui/Callout.js';
import { Card } from '../ui/Card.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Field, Select, TextInput } from '../ui/Field.js';
import { DoneLine, ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
import { LoadError } from '../ui/LoadError.js';
import { Segmented } from '../ui/LogTable.js';
import { Control, controlClass } from '../ui/primitives.js';
import { SecretOnce } from '../ui/SecretOnce.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';
import { Page, PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
import { type DotTone, ResultDot } from '../ui/StatusDot.js';
import { Switch } from '../ui/Switch.js';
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
import { Tooltip } from '../ui/Tooltip.js';
import { usePages, useShownPage } from '../ui/usePages.js';
import { useWidth } from '../ui/useWidth.js';
import { named } from './outcome-model.js';

type List = Json200<'list_signal_webhooks'>;
type Hook = List['hooks'][number];
type Topic = Hook['topics'][number];
const friendly: Record<string, string> = {
  'segment.member_entered': 'Member joins a segment',
  'segment.member_left': 'Member leaves a segment',
  'member.tagged': 'Tag added',
  'member.untagged': 'Tag removed',
  'member.merged': 'Member profiles merged',
  'member.split': 'Accounts moved to separate profiles',
  'activity.created': 'Activity recorded',
  'workflow.subject_linked': 'Run linked to a member',
  'attention.opened': 'Issue opened',
  'attention.reopened': 'Issue reopened',
  'attention.assigned': 'Issue assigned',
  'attention.resolved': 'Issue resolved',
  'attention.updated': 'Issue updated',
  'subject.erased': 'Member erased',
};
const sentence = (v: string) => v.charAt(0).toUpperCase() + v.slice(1).replaceAll('_', ' ');
const label = (v: string) => friendly[v] ?? sentence(v.replace('.', ' '));
const ISSUE_SOURCES = [
  { id: 'source_connection', name: 'Source connections' },
  { id: 'sink', name: 'Sinks' },
  { id: 'workflow', name: 'Workflows' },
];
const history = (
  <Link className={controlClass()} to="/outbox/webhooks">
    Delivery history
  </Link>
);
function useHooks(hook?: string, cursor?: string, state?: string) {
  const cache = useQueryClient();
  const session = useSession().data,
    owner = activeWorkspace(session)?.role === 'owner';
  const query = useQuery({
    queryKey: ['signal-hooks', session?.activeWorkspaceId, hook, cursor, state],
    enabled: owner,
    refetchInterval: 15000,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/signal-webhooks', {
          params: {
            query: {
              ...(hook ? { hook } : {}),
              ...(state ? { state } : {}),
              ...(cursor ? { cursor } : {}),
            },
          },
        }),
      ),
  });
  const action = useMutation({
    mutationFn: async (body: { id: string; action: 'test' | 'enable' | 'disable' | 'retry' }) =>
      unwrap(await api.POST('/v1/signal-webhooks/manage', { body })),
    // Every page and filter of the history can hold the row this changed.
    onSuccess: () =>
      cache.invalidateQueries({ queryKey: ['signal-hooks', session?.activeWorkspaceId] }),
  });
  return { owner, query, action };
}
export function Webhooks() {
  const { issues } = useSearch({ from: '/destinations/webhooks' });
  const navigate = useNavigate();
  const ops = !!issues;
  const [name, rename] = useState(''),
    [url, endpoint] = useState(''),
    [topics, choose] = useState<Topic[]>([]),
    [service, scope] = useState(''),
    [source, area] = useState(''),
    [segment, group] = useState(''),
    [workflow, track] = useState(''),
    [activity, type] = useState('');
  // A link can switch event families while this form stays mounted.
  if (topics.some((topic) => topic.startsWith('attention.') !== ops)) choose([]);
  const { query, owner, action } = useHooks();
  const [box, width] = useWidth();
  const compact = usePhone() || width < 660;
  const workspace = useSession().data?.activeWorkspaceId;
  const options = useQuery({
    queryKey: ['outcomes', workspace, 60],
    enabled: owner && !ops,
    queryFn: async () => unwrap(await api.GET('/v1/outcomes', {})),
  });
  const [requestKey, resetKey] = useState(() => crypto.randomUUID());
  const [secret, setSecret] = useState<string | null>(null);
  const create = useMutation({
    gcTime: 0,
    mutationFn: async () => {
      const { signingSecret } = unwrap(
        await api.POST('/v1/signal-webhooks', {
          body: {
            name,
            request_key: requestKey,
            url,
            topics,
            filters: ops
              ? { ...(service ? { service } : {}), ...(source ? { source } : {}) }
              : {
                  ...(segment ? { segment } : {}),
                  ...(workflow ? { workflow } : {}),
                  ...(activity ? { activity } : {}),
                },
          },
        }),
      );
      // Only this screen holds the credential. Never return it to the mutation cache.
      setSecret(signingSecret);
    },
    onError: () => resetKey(crypto.randomUUID()),
    onSuccess: () => {
      resetKey(crypto.randomUUID());
      endpoint('');
      rename('');
      choose([]);
      // A filter left behind would silently narrow the next webhook.
      for (const clear of [scope, area, group, track, type]) clear('');
      void query.refetch();
    },
  });
  usePageTitle(owner ? null : 'Webhooks', 'Destinations');
  if (!owner) return <p className="p-6">Only workspace owners can manage webhooks.</p>;
  const list = query.data;
  const filters = options.data;
  const activities = filters && named(filters).activities;
  const missing = (value: string, choices: readonly { id: string }[] | undefined) =>
    value !== '' && !choices?.some((choice) => choice.id === value);
  // A select without the selected option displays its first option ("All").
  // Keep the selection visible until the owner explicitly changes or clears it.
  const missingFilter =
    !ops &&
    (missing(segment, filters?.segments) ||
      missing(workflow, filters?.workflows) ||
      missing(activity, activities));
  const pick = (
    name: string,
    all: string,
    value: string,
    change: (value: string) => void,
    choices: readonly { id: string; name: string }[] | undefined,
  ) => (
    <Field label={name}>
      <Select value={value} disabled={create.isPending} onChange={(e) => change(e.target.value)}>
        <option value="">{all}</option>
        <HeldOption
          value={value}
          choices={choices?.map((v) => v.id) ?? []}
          loaded={options.isSuccess}
          unavailable="Selection unavailable"
        />
        {choices?.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name}
          </option>
        ))}
      </Select>
    </Field>
  );
  return (
    <>
      <SettingsLeaveGuard
        dirty={false}
        pending={create.isPending}
        secret={!!secret}
        onLeave={() => {
          setSecret(null);
          create.reset();
        }}
      />
      <PageHeader
        title="Webhooks"
        parent={{ label: 'Destinations', to: '/destinations' }}
        actions={history}
      />
      <Page className="gap-7">
        <h1 className="text-title-m font-semibold text-ink md:hidden">Webhooks</h1>
        {secret && (
          <SecretOnce
            title="Save the signing secret now"
            value={secret}
            onDone={() => {
              setSecret(null);
              create.reset();
            }}
          >
            You’ll only see it once. Verify incoming requests, then send a test.
          </SecretOnce>
        )}
        {query.isError && (
          <LoadError
            what={list ? 'the latest webhooks' : 'webhooks'}
            reason={query.error.message}
            onRetry={() => void query.refetch()}
          />
        )}
        {!!list?.hooks.length && (
          <div ref={box} className="flex flex-col gap-3 contain-inline-size">
            <Table label="Webhooks" framed className={phoneGutter}>
              {compact ? (
                <PhoneTableHead first="Webhook" second="Actions" secondWidth="w-[108px]" />
              ) : (
                <TableHead>
                  <Th>Webhook</Th>
                  <Th width="w-[160px]">Status</Th>
                  <Th width="w-[288px]">
                    <span className="sr-only">Actions</span>
                  </Th>
                </TableHead>
              )}
              <TableBody>
                {list.hooks.map((h) => (
                  <Hook key={h.id} hook={h} action={action} compact={compact} />
                ))}
              </TableBody>
            </Table>
            <DoneLine>
              {action.data &&
                (action.data.state === 'queued'
                  ? 'Test queued. Check delivery in Outbox.'
                  : sentence(action.data.state))}
            </DoneLine>
            <ErrorLine>{action.error?.message}</ErrorLine>
          </div>
        )}
        <div className="grid items-start gap-7 lg:grid-cols-[minmax(0,1.7fr)_minmax(280px,1fr)] lg:gap-10">
          <div className="flex min-w-0 flex-col gap-7">
            <section className="flex flex-col gap-4">
              <SectionHeading
                title="Add webhook"
                description={
                  ops
                    ? 'Send shared issues to your ticketing system. Private requests, comments and member details stay in Datum.'
                    : 'Analyze activity and workflow results in your own tools. You don’t need an outcome plan.'
                }
              />
              <Segmented
                label="Kind of event"
                disabled={create.isPending}
                value={ops ? 'issues' : 'analytics'}
                onChange={(v) => {
                  void navigate({
                    to: '/destinations/webhooks',
                    search: v === 'issues' ? { issues: true } : {},
                    replace: true,
                    // The form and a signing secret on screen both survive this.
                    ignoreBlocker: true,
                  });
                }}
                options={[
                  { value: 'analytics', label: 'Analytics events' },
                  { value: 'issues', label: 'Needs attention' },
                ]}
              />
              <Field label="Name">
                <TextInput
                  value={name}
                  disabled={create.isPending}
                  placeholder={ops ? 'Support desk' : 'Community analytics'}
                  onChange={(e) => rename(e.target.value)}
                />
              </Field>
              <Field label="Endpoint URL">
                <TextInput
                  type="url"
                  value={url}
                  disabled={create.isPending}
                  placeholder="https://"
                  onChange={(e) => endpoint(e.target.value)}
                />
              </Field>
            </section>
            <section className="flex flex-col gap-2">
              <SectionHeading
                title="Events to send"
                description={
                  ops
                    ? undefined
                    : 'Choose both profile merges and account moves to keep member history in sync. Account moves add a private account reference to linked events.'
                }
              />
              <div className="flex flex-col divide-y divide-rule">
                {list?.topics
                  .filter((t) => t.startsWith('attention.') === ops)
                  .map((t) => (
                    <Checkbox
                      key={t}
                      className="w-full py-2.5"
                      label={label(t)}
                      description={<code className="font-mono wrap-anywhere">{t}</code>}
                      checked={topics.some((v) => v === t)}
                      disabled={create.isPending}
                      onChange={(e) =>
                        choose(
                          e.target.checked
                            ? [...topics, t as Topic]
                            : topics.filter((k) => k !== t),
                        )
                      }
                    />
                  ))}
              </div>
            </section>
          </div>
          <Card
            className="lg:sticky lg:top-0"
            heading={<SectionHeading level="card" as="h2" title="Limit what’s sent" />}
            footer="Datum signs each delivery. The webhook stays off until a test succeeds and you enable it."
          >
            <div className="flex flex-col gap-4 pt-1">
              {ops ? (
                <>
                  <Field label="Service">
                    <TextInput
                      placeholder="All services"
                      value={service}
                      disabled={create.isPending}
                      onChange={(e) => scope(e.target.value)}
                    />
                  </Field>
                  {pick('Source', 'All sources', source, area, ISSUE_SOURCES)}
                </>
              ) : (
                <>
                  {pick('Segment changes', 'All segments', segment, group, filters?.segments)}
                  {pick(
                    'Workflow and action events',
                    'All workflows',
                    workflow,
                    track,
                    filters?.workflows,
                  )}
                  {pick('Activity events', 'All activities', activity, type, activities)}
                  <ErrorLine onRetry={() => void options.refetch()}>
                    {options.isError && `Couldn’t load the choices. ${options.error.message}`}
                  </ErrorLine>
                  <p className="text-fine text-muted">
                    Each webhook gets its own member references. Filters apply only to the named
                    event family.
                  </p>
                </>
              )}
              {create.isSuccess && !secret && (
                <Callout
                  title="Signing secret unavailable"
                  detail="Datum shows it only once, when the webhook is created."
                  action={<Control onClick={() => create.reset()}>Dismiss</Control>}
                />
              )}
              <ErrorLine>
                {missingFilter &&
                  options.isSuccess &&
                  'Choose a replacement for each unavailable filter or select the option for all events in that group.'}
              </ErrorLine>
              <ErrorLine>{create.error?.message}</ErrorLine>
              <Control
                variant="accent"
                disabled={
                  !name.trim() ||
                  !url ||
                  !topics.length ||
                  missingFilter ||
                  create.isPending ||
                  create.isSuccess
                }
                onClick={() => create.mutate()}
              >
                Create webhook
              </Control>
            </div>
          </Card>
        </div>
      </Page>
    </>
  );
}

function Hook({
  hook: h,
  action,
  compact,
}: {
  hook: Hook;
  action: ReturnType<typeof useHooks>['action'];
  compact: boolean;
}) {
  const navigate = useNavigate();
  const test = () => action.mutate({ id: h.id, action: 'test' });
  const deliveries = () => void navigate({ to: '/outbox/webhooks', search: { hook: h.id } });
  const events = `${h.topics.length} ${h.topics.length === 1 ? 'event' : 'events'}`;
  const status = (
    <ResultDot tone={h.enabled ? 'healthy' : h.tested ? 'waiting' : 'empty'}>
      {h.enabled ? 'Enabled' : h.tested ? 'Ready to enable' : 'Test required'}
    </ResultDot>
  );
  return (
    <TableRow>
      <Td kind="anchor" wrap={compact}>
        {compact ? (
          <span className="flex flex-col gap-0.5">
            <span className="wrap-anywhere">{h.name}</span>
            <span className="text-fine font-normal text-muted">{events}</span>
            {status}
          </span>
        ) : (
          <CellAnchor secondary={events}>{h.name}</CellAnchor>
        )}
      </Td>
      {!compact && <Td>{status}</Td>}
      <Td>
        <span className="flex items-center justify-end gap-2">
          {!compact && (
            <>
              <Link className={controlClass('ghost')} to="/outbox/webhooks" search={{ hook: h.id }}>
                View deliveries
              </Link>
              <Control disabled={action.isPending} onClick={test}>
                Send test
              </Control>
            </>
          )}
          <Tooltip
            content={
              h.enabled
                ? 'Stop sending to this webhook.'
                : h.tested
                  ? 'Start sending to this webhook.'
                  : 'Send a test first. You can turn it on after the test succeeds.'
            }
            disabledReason={!h.tested}
          >
            <Switch
              on={h.enabled}
              aria-label={`Enabled ${h.name}`}
              disabled={!h.tested || action.isPending}
              onChange={() => action.mutate({ id: h.id, action: h.enabled ? 'disable' : 'enable' })}
            />
          </Tooltip>
          {compact && (
            <ActionMenu
              name={h.name}
              items={[
                { label: 'Send test', onSelect: test, disabled: action.isPending },
                { label: 'View deliveries', onSelect: deliveries },
              ]}
            />
          )}
        </span>
      </Td>
    </TableRow>
  );
}

const TONE: Record<string, DotTone> = {
  delivered: 'healthy',
  failed: 'attention',
  unknown: 'attention',
  queued: 'waiting',
  retry: 'waiting',
  waiting: 'waiting',
  cancelled: 'quiet',
};
const STATES = ['queued', 'retry', 'waiting', 'delivered', 'failed', 'unknown', 'cancelled'];
const stateLabel = (s: string) =>
  s === 'waiting' ? 'Awaiting receipt' : s === 'retry' ? 'Retry queued' : sentence(s);

function Delivery({
  delivery: d,
  hook,
  compact,
  narrow,
  retry,
}: {
  delivery: List['deliveries'][number];
  hook: string | undefined;
  compact: boolean;
  narrow: boolean;
  retry: ReactNode;
}) {
  const event = `${d.test ? 'Test · ' : ''}${label(d.topic)}`;
  const time = <time dateTime={d.created}>{new Date(d.created).toLocaleString()}</time>;
  const result = <ResultDot tone={TONE[d.state] ?? 'waiting'}>{stateLabel(d.state)}</ResultDot>;
  return compact ? (
    <TableRow>
      <Td kind="anchor" wrap>
        <span className="flex flex-col gap-0.5 wrap-anywhere">
          <span>{event}</span>
          <span className="text-fine font-normal text-muted">{hook}</span>
          <span className="text-fine font-normal text-muted tabular-nums">{time}</span>
        </span>
      </Td>
      <Td align="right" wrap>
        <span className="flex flex-col items-end gap-1.5">
          {result}
          {retry}
        </span>
      </Td>
    </TableRow>
  ) : (
    <TableRow density={narrow ? 'row' : 'compact'}>
      <Td kind="meta" wrap>
        {time}
      </Td>
      <Td kind="anchor" title={event}>
        {narrow ? <CellAnchor secondary={hook}>{event}</CellAnchor> : event}
      </Td>
      {!narrow && <Td title={hook}>{hook ?? '—'}</Td>}
      <Td>{result}</Td>
      <Td align="right">{retry}</Td>
    </TableRow>
  );
}

export function WebhookHistory() {
  const toast = useToast();
  const search = useSearch({ from: '/outbox/webhooks' });
  const workspace = useSession().data?.activeWorkspaceId;
  const navigate = useNavigate();
  const hook = search.hook ?? '';
  const [state, filter] = useState('');
  const [box, width] = useWidth();
  const paging = usePages(JSON.stringify([workspace, hook, state]));
  const { query, owner, action } = useHooks(hook, paging.cursor, state);
  const page = useShownPage(paging, query);
  // Kept while a new filter loads, or the picker would forget its own choice.
  const [hooks, keep] = useState<Hook[]>([]);
  if (query.data && query.data.hooks !== hooks) keep(query.data.hooks);
  const data = page.data;
  const next = data?.next;
  // Narrow, the webhook goes under the event instead of cutting its name.
  const compact = usePhone() || width < 680;
  const narrow = width < 860;
  usePageTitle(owner ? null : 'Webhook deliveries', 'Outbox');
  if (!owner) return <p className="p-6">Only workspace owners can review these deliveries.</p>;
  const columns = compact ? 2 : narrow ? 4 : 5;
  const summary = 'Analytics and shared issues · Last 14 days';
  return (
    <>
      <PageHeader
        title="Webhook deliveries"
        parent={{ label: 'Outbox', to: '/outbox' }}
        summary={summary}
        actions={
          <Link className={controlClass()} to="/destinations/webhooks">
            Manage webhooks
          </Link>
        }
      />
      <div className="flex flex-col gap-1 px-4 py-3 md:hidden">
        <h1 className="text-title-m font-semibold text-ink">Webhook deliveries</h1>
        <p className="text-base text-muted">{summary}</p>
      </div>
      <Toolbar
        label="Delivery filters"
        end={
          <Control disabled={query.isFetching} onClick={() => void query.refetch()}>
            Refresh
          </Control>
        }
      >
        <Select
          label="Webhook"
          className="w-[180px] max-md:w-[132px]"
          value={hook}
          onChange={(e) => {
            const hook = e.target.value;
            void navigate({ to: '/outbox/webhooks', search: hook ? { hook } : {}, replace: true });
          }}
        >
          <option value="">All webhooks</option>
          <HeldOption value={hook} choices={hooks.map((h) => h.id)} loaded={query.isSuccess} />
          {hooks.map((h) => (
            <option value={h.id} key={h.id}>
              {h.name}
            </option>
          ))}
        </Select>
        <Select
          label="Delivery status"
          className="w-[160px] max-md:w-[124px]"
          value={state}
          onChange={(e) => filter(e.target.value)}
        >
          <option value="">All statuses</option>
          {STATES.map((s) => (
            <option key={s} value={s}>
              {stateLabel(s)}
            </option>
          ))}
        </Select>
      </Toolbar>
      <ScrollPage>
        <ErrorLine className="px-4 py-3 md:px-6">{action.error?.message}</ErrorLine>
        <div ref={box} className="contain-inline-size">
          <Table label="Webhook deliveries" className={phoneGutter}>
            {compact ? (
              <PhoneTableHead first="Event" second="Status" />
            ) : (
              <TableHead sticky>
                <Th width="w-[220px]" sorted="descending">
                  Time
                </Th>
                <Th>Event</Th>
                {!narrow && <Th width="w-[24%]">Webhook</Th>}
                <Th width="w-[140px]">Status</Th>
                <Th width="w-[110px]">
                  <span className="sr-only">Actions</span>
                </Th>
              </TableHead>
            )}
            {query.isError && data && page.failed !== 'older' && (
              <TableLoadError
                colSpan={columns}
                what={page.failed ? 'newer deliveries' : 'the latest deliveries'}
                reason={query.error.message}
                onRetry={() => void query.refetch()}
              />
            )}
            {!data?.deliveries.length ? (
              <TableMessage colSpan={columns}>
                {data ? (
                  'No matching deliveries.'
                ) : query.isError ? (
                  <LoadError
                    what="deliveries"
                    reason={query.error.message}
                    onRetry={() => void query.refetch()}
                  />
                ) : (
                  'Checking for deliveries…'
                )}
              </TableMessage>
            ) : (
              <TableBody aria-busy={page.waiting}>
                {data.deliveries.map((d) => (
                  <Delivery
                    key={d.id}
                    delivery={d}
                    hook={hooks.find((h) => h.id === d.hook)?.name}
                    compact={compact}
                    narrow={narrow}
                    retry={
                      d.state === 'failed' && (
                        <Control
                          // Rows kept while a page loads, or after a failed read, can be out of date.
                          disabled={action.isPending || query.data === undefined || query.isError}
                          onClick={() =>
                            action.mutate(
                              { action: 'retry', id: d.id },
                              { onSuccess: () => toast({ message: 'Retry queued.' }) },
                            )
                          }
                        >
                          Retry
                        </Control>
                      )
                    }
                  />
                ))}
              </TableBody>
            )}
            {page.failed === 'older' && (
              <TableLoadError
                colSpan={columns}
                what="older deliveries"
                reason={query.error?.message}
                onRetry={() => void query.refetch()}
              />
            )}
            {(!!page.pages.length || next) && (
              <TableFooter
                colSpan={columns}
                action={
                  <span className="flex items-center gap-2">
                    {!!page.pages.length && (
                      <Control disabled={page.waiting} onClick={() => page.go([])}>
                        First page
                      </Control>
                    )}
                    {next && (
                      <Control
                        disabled={page.waiting}
                        onClick={() => page.go([...page.pages, next])}
                      >
                        Next page
                      </Control>
                    )}
                  </span>
                }
              >
                Page {page.pages.length + 1}
              </TableFooter>
            )}
          </Table>
        </div>
      </ScrollPage>
    </>
  );
}
