import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { PageHeader } from '../ui/Shell.js';
import './outcomes.css';

type List = Json200<'list_signal_webhooks'>;
type Topic = List['hooks'][number]['topics'][number];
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
const label = (v: string) => friendly[v] ?? v.replaceAll('_', ' ').replace('.', ' ');
function useHooks(hook?: string, cursor?: string, state?: string) {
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
    onSuccess: () => void query.refetch(),
  });
  return { owner, query, action };
}
export function Webhooks() {
  const { issues } = useSearch({ from: '/destinations/webhooks' });
  const [ops, mode] = useState(Boolean(issues)),
    [name, rename] = useState(''),
    [url, endpoint] = useState(''),
    [topics, choose] = useState<Topic[]>([]),
    [service, scope] = useState(''),
    [source, area] = useState(''),
    [segment, group] = useState(''),
    [workflow, track] = useState(''),
    [activity, type] = useState('');
  const { query, owner, action } = useHooks();
  const workspace = useSession().data?.activeWorkspaceId;
  const options = useQuery({
    queryKey: ['outcomes', workspace, 60],
    enabled: owner && !ops,
    queryFn: async () => unwrap(await api.GET('/v1/outcomes', {})),
  });
  const [requestKey, resetKey] = useState(() => crypto.randomUUID());
  const create = useMutation({
    mutationFn: async () =>
      unwrap(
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
      ),
    onError: () => resetKey(crypto.randomUUID()),
    onSuccess: () => {
      resetKey(crypto.randomUUID());
      endpoint('');
      rename('');
      choose([]);
      void query.refetch();
    },
  });
  if (!owner) return <p className="p-6">Only workspace owners can manage webhooks.</p>;
  const list = query.data;
  return (
    <>
      <PageHeader
        title="Webhooks"
        parent={{ label: 'Destinations', to: '/destinations' }}
        actions={<Link to="/outbox/webhooks">Delivery history →</Link>}
      />
      <div className="oc">
        <div className="oc-inner">
          <h1 className="mb-4 text-title-m font-semibold md:hidden">Webhooks</h1>
          {create.data && (
            <div className="oc-note" role="status">
              <div>
                <b>Save the signing secret now</b>
                <p>You’ll only see it once. Verify incoming requests, then send a test.</p>
                <code>{create.data.signingSecret ?? 'Signing secret unavailable'}</code>
              </div>
              <button type="button" onClick={() => create.reset()}>
                I’ve saved it
              </button>
            </div>
          )}
          {list?.hooks.map((h) => (
            <div key={h.id} className="oc-row">
              <div>
                <b>{h.name}</b>
                <p>
                  {h.topics.length} events ·{' '}
                  {h.enabled ? 'Enabled' : h.tested ? 'Ready to enable' : 'Test required'}
                </p>
              </div>
              <Link to="/outbox/webhooks" search={{ hook: h.id }}>
                View deliveries
              </Link>
              <button
                type="button"
                disabled={action.isPending}
                onClick={() => action.mutate({ id: h.id, action: 'test' })}
              >
                Send test
              </button>
              <button
                type="button"
                disabled={!h.tested || action.isPending}
                onClick={() =>
                  action.mutate({ id: h.id, action: h.enabled ? 'disable' : 'enable' })
                }
              >
                {h.enabled ? 'Disable' : 'Enable'}
              </button>
            </div>
          ))}
          {action.data && (
            <p role="status">
              {action.data.state === 'queued'
                ? 'Test queued. Check delivery in Outbox.'
                : action.data.state}
            </p>
          )}
          {(action.error || query.error) && (
            <p role="alert">{(action.error ?? query.error)?.message}</p>
          )}
          <div className="oc-build">
            <div>
              <section>
                <h2>Add webhook</h2>
                <div className="oc-tabs">
                  {[false, true].map((v) => (
                    <button
                      type="button"
                      key={String(v)}
                      aria-pressed={ops === v}
                      onClick={() => {
                        mode(v);
                        choose([]);
                      }}
                    >
                      {v ? 'Needs attention' : 'Analytics events'}
                    </button>
                  ))}
                </div>
                <p>
                  {ops
                    ? 'Send shared issues to your ticketing system. Private requests, comments and member details stay in Datum.'
                    : 'Analyse activity and workflow results in your own tools. You don’t need an outcome plan.'}
                </p>
                <label className="oc-field">
                  Name
                  <input
                    value={name}
                    placeholder={ops ? 'Support desk' : 'Community analytics'}
                    onChange={(e) => rename(e.target.value)}
                  />
                </label>
                <label className="oc-field">
                  Endpoint URL
                  <input
                    type="url"
                    value={url}
                    placeholder="https://"
                    onChange={(e) => endpoint(e.target.value)}
                  />
                </label>
              </section>
              <section>
                <h2>Events to send</h2>
                {!ops && (
                  <p>
                    Choose both profile merges and account moves to keep member history in sync.
                    Account moves add a private account reference to linked events.
                  </p>
                )}
                {list?.topics
                  .filter((t) => t.startsWith('attention.') === ops)
                  .map((t) => (
                    <label className="oc-topic" key={t}>
                      <input
                        type="checkbox"
                        checked={topics.some((v) => v === t)}
                        onChange={(e) =>
                          choose(
                            e.target.checked
                              ? [...topics, t as Topic]
                              : topics.filter((k) => k !== t),
                          )
                        }
                      />
                      {label(t)} <code>{t}</code>
                    </label>
                  ))}
              </section>
            </div>
            <aside className="oc-card">
              <h2>Limit what’s sent</h2>
              {ops ? (
                <>
                  <label className="oc-field">
                    Service
                    <input
                      placeholder="All services"
                      value={service}
                      onChange={(e) => scope(e.target.value)}
                    />
                  </label>
                  <label className="oc-field">
                    Source
                    <select value={source} onChange={(e) => area(e.target.value)}>
                      <option value="">All sources</option>
                      <option value="source_connection">Source connections</option>
                      <option value="sink">Sinks</option>
                      <option value="workflow">Workflows</option>
                    </select>
                  </label>
                </>
              ) : (
                <>
                  <label className="oc-field">
                    Segment changes
                    <select value={segment} onChange={(e) => group(e.target.value)}>
                      <option value="">All segments</option>
                      {options.data?.segments.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="oc-field">
                    Workflow and action events
                    <select value={workflow} onChange={(e) => track(e.target.value)}>
                      <option value="">All workflows</option>
                      {options.data?.workflows.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="oc-field">
                    Activity events
                    <select value={activity} onChange={(e) => type(e.target.value)}>
                      <option value="">All activities</option>
                      {options.data?.activities.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p>
                    Each webhook gets its own member references. Filters apply only to the named
                    event family.
                  </p>
                </>
              )}
              <p>
                Outpost signs each delivery. The webhook stays off until a test succeeds and you
                enable it.
              </p>
              {create.error && <p role="alert">{create.error.message}</p>}
              <button
                type="button"
                className="oc-primary"
                disabled={
                  !name.trim() || !url || !topics.length || create.isPending || !!create.data
                }
                onClick={() => create.mutate()}
              >
                Create webhook
              </button>
            </aside>
          </div>
        </div>
      </div>
    </>
  );
}
export function WebhookHistory() {
  const search = useSearch({ from: '/outbox/webhooks' });
  const [hook, choose] = useState(search.hook ?? ''),
    [state, filter] = useState(''),
    [cursor, page] = useState<string>();
  const { query, owner, action } = useHooks(hook, cursor, state);
  if (!owner) return <p className="p-6">Only workspace owners can review these deliveries.</p>;
  const data = query.data;
  return (
    <>
      <PageHeader
        title="Webhook deliveries"
        parent={{ label: 'Outbox', to: '/outbox' }}
        summary="Analytics and shared issues · Last 14 days"
        actions={<Link to="/destinations/webhooks">Manage webhooks</Link>}
      />
      <div className="oc">
        <div className="oc-inner">
          <div className="mb-4 md:hidden">
            <h1 className="text-title-m font-semibold">Webhook deliveries</h1>
            <p>Analytics and shared issues · Last 14 days</p>
          </div>
          <div className="oc-line">
            <select
              aria-label="Webhook"
              value={hook}
              onChange={(e) => {
                choose(e.target.value);
                page(undefined);
              }}
            >
              <option value="">All webhooks</option>
              {data?.hooks.map((h) => (
                <option value={h.id} key={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Delivery status"
              value={state}
              onChange={(e) => {
                filter(e.target.value);
                page(undefined);
              }}
            >
              <option value="">All statuses</option>
              {['queued', 'waiting', 'delivered', 'failed', 'unknown', 'cancelled'].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            <button type="button" onClick={() => void query.refetch()}>
              Refresh
            </button>
          </div>
          {(query.error || action.error) && (
            <p role="alert">{(action.error ?? query.error)?.message}</p>
          )}
          {data && !data.deliveries.length && <p>No matching deliveries.</p>}
          {data?.deliveries.map((d) => (
            <div key={d.id} className="oc-row">
              <time>{new Date(d.created).toLocaleString()}</time>
              <span>{data.hooks.find((h) => h.id === d.hook)?.name}</span>
              <span>
                {d.test ? 'Test · ' : ''}
                {label(d.topic)}
              </span>
              <b>{d.state === 'waiting' ? 'Awaiting receipt' : d.state}</b>
              {d.state === 'failed' && (
                <button
                  type="button"
                  disabled={action.isPending}
                  onClick={() => action.mutate({ action: 'retry', id: d.id })}
                >
                  Retry
                </button>
              )}
            </div>
          ))}
          <div className="oc-line">
            {cursor && (
              <button type="button" onClick={() => page(undefined)}>
                First page
              </button>
            )}
            {data?.next && (
              <button type="button" onClick={() => page(data.next ?? undefined)}>
                Next page →
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
