import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { type Gateway, useGateways } from '../api/gateways.js';
import { useApiKeys, useSession } from '../api/session.js';
import { CONTACT_FIELDS } from '../lib/gateway-fields.js';
import { Control } from '../ui/primitives.js';
import './attention.css';

type Rules = Json200<'get_gateway_request'>['rules'];
function Actions({ rules }: { rules: Rules }) {
  return (
    <>
      {rules.map((r) => (
        <div key={r.tool} className="rounded-panel bg-wash p-3">
          <strong>{r.tool}</strong>
          {Object.entries(r.inputs).map(([path, fields]) => (
            <p key={path}>
              {fields.join(', ')} → {path.slice(1)}
            </p>
          ))}
          {!Object.keys(r.inputs).length && <p>No protected fields</p>}
        </div>
      ))}
      {!rules.length && <p>No actions allowed</p>}
    </>
  );
}
export function ReviewAccess({ id, owner }: { id: string; owner: boolean }) {
  const client = useQueryClient();
  const session = useSession().data;
  const request = useQuery({
    queryKey: ['attention', session?.activeWorkspaceId, session?.user?.id, 'request', id],
    queryFn: async () =>
      unwrap(await api.GET('/v1/gateway-requests/{id}', { params: { path: { id } } })),
  });
  const r = request.data;
  const gateway = useGateways(owner).data?.servers.find((g) => g.id === r?.server);
  const save = useMutation({
    mutationFn: async (decision: 'approved' | 'declined') =>
      unwrap(
        await api.POST('/v1/gateway-requests/{id}/decision', {
          params: { path: { id } },
          body: { decision, digest: r?.digest ?? '' },
        }),
      ),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['attention'] });
      await client.invalidateQueries({ queryKey: ['gateway-servers'] });
    },
  });
  if (!r) return <p>{request.isError ? 'Request unavailable' : 'Loading request…'}</p>;
  const removed = (gateway?.policy.rules ?? []).flatMap((rule) => {
    const proposed = r.rules.find((p) => p.tool === rule.tool);
    if (!proposed) return [rule.tool];
    return Object.entries(rule.inputs).flatMap(([path, fields]) =>
      fields
        .filter((field) => !proposed.inputs[path]?.includes(field))
        .map((field) => `${rule.tool} · ${field} → ${path.slice(1)}`),
    );
  });
  const stale = !gateway?.connected || gateway.policy_revision !== r.revision;
  return (
    <div className="work-panel">
      <p>
        {r.requester} · {r.state} · expires {new Date(r.expires).toLocaleString()}
      </p>
      {gateway && (
        <>
          <h3>Current access · {gateway.display_name}</h3>
          <p>
            {gateway.url ? new URL(gateway.url).host : gateway.mapping} ·{' '}
            {gateway.policy.max_members_per_call} members per call
          </p>
          {gateway.policy.version === 2 ? (
            <Actions rules={gateway.policy.rules ?? []} />
          ) : (
            <p>
              Shared field list · {gateway.policy.fields?.join(', ') || 'No fields'} ·{' '}
              {gateway.policy.tools?.join(', ') ?? 'All tools'}
            </p>
          )}
        </>
      )}
      {removed.length > 0 && (
        <>
          <h3>Access that will be removed</h3>
          <ul>
            {removed.map((v) => (
              <li key={v}>{v}</li>
            ))}
          </ul>
        </>
      )}
      <h3>Proposed replacement</h3>
      <Actions rules={r.rules} />
      <p>
        Everyone using this connection gets these permissions across workflows. Other actions and
        fields will be removed. Approval won’t run the workflow.
      </p>
      {r.state === 'pending' && owner && (
        <>
          {stale && <p>Reconnect or refresh the request before approving.</p>}
          <div className="flex gap-2">
            <Control disabled={save.isPending} onClick={() => save.mutate('declined')}>
              Decline
            </Control>
            <Control disabled={save.isPending || stale} onClick={() => save.mutate('approved')}>
              Approve access
            </Control>
          </div>
        </>
      )}
      {save.isError && (
        <p role="alert">
          The request could not be applied. Check for connection or schema changes.
        </p>
      )}
    </div>
  );
}
export const proposalKey = (id: string) => ['gateway-proposal', id] as const;

export function ProtectedActions({
  gateway,
  enabled,
  rules: draft,
  setRules: updateDraft,
  dirty,
  sending,
  onSubmitted,
}: {
  gateway: Gateway;
  enabled: boolean;
  rules: Rules;
  setRules: (rules: Rules) => void;
  dirty: boolean;
  sending: boolean;
  onSubmitted: () => void;
}) {
  const [editing, setOpen] = useState(dirty);
  const open = editing || gateway.policy.version === 2;
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['catalogue', gateway.id, gateway.policy_revision],
    enabled: enabled && open && gateway.connected,
    retry: false,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/gateway-servers/{id}/actions', { params: { path: { id: gateway.id } } }),
      ),
  });
  const send = useMutation({
    mutationKey: proposalKey(gateway.id),
    mutationFn: async ({ rules, revision }: { rules: Rules; revision: number }) =>
      unwrap(
        await api.POST('/v1/gateway-servers/{id}/requests', {
          params: { path: { id: gateway.id } },
          body: { revision, rules, reason: gateway.policy.version ? 'setup' : 'migration' },
        }),
      ),
    // Capture the draft at submission. Hook callbacks also run after a tab switch.
    onMutate: () => onSubmitted,
    onSuccess: (_, _variables, clearSubmitted) => {
      clearSubmitted?.();
      return client.invalidateQueries({ queryKey: ['attention'] });
    },
  });
  // Keep the submitted selection visible only for this review.
  const rules =
    !dirty && send.data && send.data.revision === gateway.policy_revision ? send.data.rules : draft;
  function setRules(next: Rules) {
    if (send.data) send.reset();
    updateDraft(next);
  }
  const revision = gateway.policy_revision;
  const current = revision !== undefined && list.data?.revision === revision;
  if (!enabled)
    return gateway.policy.version ? (
      <p>Protected access is enforced. Editing is disabled.</p>
    ) : null;
  if (!open)
    return (
      <div className="work-panel">
        <strong>Shared field list</strong>
        <Control onClick={() => setOpen(true)}>Choose actions and protected inputs</Control>
      </div>
    );
  return (
    <section className="work-panel">
      <h2>Protected actions</h2>
      <p>
        Select only the actions and fields you want this service to receive. Each field can be used
        only in the selected input.
      </p>
      {!gateway.connected ? (
        <p>Connect this service to discover actions.</p>
      ) : list.isError ? (
        <Control onClick={() => void list.refetch()}>Couldn’t load actions. Retry</Control>
      ) : !list.data ? (
        <p>Checking available actions…</p>
      ) : !list.data.actions.length ? (
        <p>No actions available.</p>
      ) : (
        list.data.actions.map((t) => {
          const rule = rules.find((r) => r.tool === t.tool);
          return (
            <div key={t.tool} className="work-panel">
              <label>
                <input
                  type="checkbox"
                  disabled={!t.supported}
                  checked={!!rule}
                  onChange={(e) =>
                    setRules(
                      e.target.checked
                        ? [
                            ...rules,
                            {
                              tool: t.tool,
                              fingerprint: t.fingerprint,
                              inputs: Object.fromEntries(
                                t.inputs.flatMap((i) =>
                                  i.suggested ? [[i.path, [i.suggested]]] : [],
                                ),
                              ),
                            },
                          ]
                        : rules.filter((r) => r.tool !== t.tool),
                    )
                  }
                />
                {t.tool} {!t.supported && '· Unsupported input schema'}
              </label>
              {rule &&
                t.inputs
                  .filter((i) => i.type === 'string')
                  .map((i) => (
                    <label key={i.path}>
                      {i.path.slice(1)}
                      {i.required ? ' (required)' : ''}
                      <select
                        value={rule.inputs[i.path]?.[0] ?? ''}
                        onChange={(e) => {
                          const inputs = { ...rule.inputs };
                          if (e.target.value) inputs[i.path] = [e.target.value];
                          else delete inputs[i.path];
                          setRules(rules.map((r) => (r === rule ? { ...rule, inputs } : r)));
                        }}
                      >
                        <option value="">No member data</option>
                        {CONTACT_FIELDS.map((f) => (
                          <option key={f.field} value={f.field}>
                            {f.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
            </div>
          );
        })
      )}
      {send.data && !dirty ? (
        <ReviewAccess id={send.data.id} owner />
      ) : (
        <>
          <h3>Preview · sample member</h3>
          <Actions rules={rules} />
          <p>Only the fields listed above can be filled from Datum. No sample data will be sent.</p>
          <Control
            disabled={!current || sending}
            onClick={() => {
              if (current) send.mutate({ rules, revision });
            }}
          >
            Review replacement
          </Control>
          {list.data && !current && (
            <Control
              onClick={() => void client.invalidateQueries({ queryKey: ['gateway-servers'] })}
            >
              Refresh gateway
            </Control>
          )}
          {send.isError && (
            <p role="alert">Couldn’t prepare this request. Refresh the action list.</p>
          )}
        </>
      )}
    </section>
  );
}
/** A link to this panel arrives before the list has loaded, so the browser cannot scroll to it. */
const reveal = (panel: HTMLDetailsElement | null) => panel?.scrollIntoView?.({ block: 'center' });
export function Reporting({
  id,
  webhook = false,
  linked = false,
}: {
  id: string;
  webhook?: boolean;
  /** Opened by a link to this panel. */
  linked?: boolean;
}) {
  const cache = useQueryClient();
  const [key, setKey] = useState('');
  const [executionLink, setLink] = useState('');
  const [trace, trust] = useState(false);
  const [executor, pair] = useState('');
  const [delegated, select] = useState<string[]>([]);
  const enabled = useSession().data?.workflows;
  const workspace = useSession().data?.activeWorkspaceId;
  const keys =
    useApiKeys(!!enabled).data?.keys.filter((k) => !k.revokedAt && k.scopes?.length === 0) ?? [];
  const [name, setName] = useState('Community workflow');
  const [steps, setSteps] = useState('Prepare draft, Review, Send');
  const save = useMutation({
    mutationFn: async (on: boolean) =>
      unwrap(
        await api.PUT('/v1/events/subscriptions/{id}/reporting', {
          params: { path: { id } },
          body: {
            enabled: on,
            plan: {
              name,
              ...(webhook && key ? { webhook_key: key } : {}),
              ...(on && trace ? { allow_trace_links: true } : {}),
              ...(on && executionLink ? { link: executionLink } : {}),
              ...(on && executor ? { executor: { key_id: executor, steps: delegated } } : {}),
              steps: steps.split(',').map((s, i) => ({ key: `step_${i + 1}`, label: s.trim() })),
            },
          },
        }),
      ),
    onSuccess: () => cache.invalidateQueries({ queryKey: ['event-subscriptions'] }),
  });
  if (!enabled) return null;
  return (
    <details open={linked || undefined} ref={linked ? reveal : undefined}>
      <summary>Workflow reporting</summary>
      <div className="work-panel">
        {webhook ? (
          <>
            <label>
              Reporting key
              <select value={key} onChange={(e) => setKey(e.target.value)}>
                <option value="">Choose a key</option>
                {keys.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.name}
                  </option>
                ))}
              </select>
            </label>
            <p>
              Create a workflow reports only key in Settings → Access. Give it to this destination
              only. Use the delivery reference{' '}
              <code>
                webhook.{workspace}.{'{event_id}'}.{id}
              </code>{' '}
              after the webhook arrives.
            </p>
          </>
        ) : (
          <p>
            Reporting applies to future deliveries. Ask the agent to start a run using the full
            delivery ID and report each step so you can follow its progress in Automations.
          </p>
        )}
        <label>
          Workflow name
          <input value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Steps, separated by commas
          <input value={steps} onChange={(e) => setSteps(e.target.value)} />
        </label>
        <label>
          External run link (optional)
          <input
            value={executionLink}
            placeholder="https://example.org/runs/{id}"
            onChange={(e) => setLink(e.target.value)}
          />
        </label>
        <label>
          <input type="checkbox" checked={trace} onChange={(e) => trust(e.target.checked)} /> Allow
          this reporter to link its traces when tracing is enabled
        </label>
        <label>
          Let another service report selected steps
          <select
            value={executor}
            onChange={(e) => {
              pair(e.target.value);
              select([]);
            }}
          >
            <option value="">No other service</option>
            {keys
              .filter((k) => k.id !== key)
              .map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}
                </option>
              ))}
          </select>
        </label>
        {executor && (
          <fieldset>
            <legend>Only this service can report these steps</legend>
            {steps.split(',').map((s, i) => {
              const k = `step_${i + 1}`;
              return (
                <label key={k}>
                  <input
                    type="checkbox"
                    checked={delegated.includes(k)}
                    onChange={(e) =>
                      select(
                        e.target.checked ? [...delegated, k] : delegated.filter((t) => t !== k),
                      )
                    }
                  />
                  {s.trim()}
                </label>
              );
            })}
            <p>
              The main reporter requests a handoff and sends its ID to this service. It expires in
              15 minutes.
            </p>
          </fieldset>
        )}
        <div className="flex gap-2">
          <Control
            disabled={save.isPending || (webhook && !key) || (!!executor && !delegated.length)}
            onClick={() => save.mutate(true)}
          >
            Enable reporting
          </Control>
          <Control disabled={save.isPending} onClick={() => save.mutate(false)}>
            Stop reporting
          </Control>
        </div>
        {save.data && (
          <p>
            {save.data.enabled
              ? 'Reporting enabled. Use step_1, step_2 and so on in order.'
              : 'Reporting disabled.'}
          </p>
        )}
        {save.isError && <p role="alert">Check the steps and subscription access.</p>}
      </div>
    </details>
  );
}
