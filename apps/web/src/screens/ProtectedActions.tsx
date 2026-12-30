import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { type Gateway, useGateways } from '../api/gateways.js';
import { useApiKeys, useSession } from '../api/session.js';
import { useWorkspaceUsers } from '../api/two-factor.js';
import { CONTACT_FIELDS } from '../lib/gateway-fields.js';
import { stamp, wording } from '../lib/workflow-labels.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Disclosure } from '../ui/Disclosure.js';
import { Field, Select, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
import { LoadError } from '../ui/LoadError.js';
import { Control, panelStack } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';

type Rules = Json200<'get_gateway_request'>['rules'];
function Actions({ rules }: { rules: Rules }) {
  return (
    <>
      {rules.map((r) => (
        <div key={r.tool} className="flex flex-col gap-1 rounded-panel bg-panel p-3">
          <span className="font-semibold">{r.tool}</span>
          {Object.entries(r.inputs).map(([path, fields]) => (
            <p key={path}>
              {fields.join(', ')} → {path.slice(1)}
            </p>
          ))}
          {!Object.keys(r.inputs).length && <p className="text-muted">No protected fields</p>}
        </div>
      ))}
      {!rules.length && <p className="text-muted">No actions allowed</p>}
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
  const users = useWorkspaceUsers(owner).data?.users;
  const requester = r?.requester?.startsWith('user:')
    ? (users?.find((u) => `user:${u.userId}` === r.requester)?.name ?? 'A teammate')
    : r?.requester;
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
  if (!r)
    return (
      <p className="text-base text-muted">
        {request.isError ? 'Request unavailable' : 'Loading request…'}
      </p>
    );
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
    <div className={panelStack}>
      <p className="text-muted">
        {requester} · {wording(r.state)}
        {r.state === 'pending' && ` · expires ${stamp(r.expires)}`}
      </p>
      {gateway && (
        <>
          <SectionHeading level="card" title={`Current access · ${gateway.display_name}`} />
          <p className="text-muted">
            {gateway.url ? new URL(gateway.url).host : gateway.mapping} ·{' '}
            {gateway.policy.max_members_per_call} members per call
          </p>
          {gateway.policy.version === 2 ? (
            <Actions rules={gateway.policy.rules ?? []} />
          ) : (
            <p>
              Shared field list · {gateway.policy.fields?.join(', ') || 'No fields'} ·{' '}
              {gateway.policy.tools?.join(', ') || 'No tools'}
            </p>
          )}
        </>
      )}
      {removed.length > 0 && (
        <>
          <SectionHeading level="card" title="Access that will be removed" />
          <ul className="flex list-disc flex-col gap-1 pl-4">
            {removed.map((v) => (
              <li key={v}>{v}</li>
            ))}
          </ul>
        </>
      )}
      <SectionHeading level="card" title="Proposed replacement" />
      <Actions rules={r.rules} />
      <p className="text-muted">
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
            <Control
              variant="solid"
              disabled={save.isPending || stale}
              onClick={() => save.mutate('approved')}
            >
              Approve access
            </Control>
          </div>
        </>
      )}
      {save.isError && (
        <ErrorLine>
          The request could not be applied. Check for connection or schema changes.
        </ErrorLine>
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
      <p className="text-base text-muted">Protected access is enforced. Editing is disabled.</p>
    ) : null;
  if (!open)
    return (
      <div className={panelStack}>
        <SectionHeading level="card" title="Shared field list" />
        <Control className="self-start" onClick={() => setOpen(true)}>
          Choose actions and protected inputs
        </Control>
      </div>
    );
  return (
    <section className={panelStack}>
      <SectionHeading
        title="Protected actions"
        description="Select only the actions and fields you want this service to receive. Each field can be used only in the selected input."
      />
      {!gateway.connected ? (
        <p className="text-muted">Connect this service to discover actions.</p>
      ) : list.isError ? (
        <LoadError what="actions" onRetry={() => void list.refetch()} />
      ) : !list.data ? (
        <p className="text-muted">Checking available actions…</p>
      ) : !list.data.actions.length ? (
        <p className="text-muted">No actions available.</p>
      ) : (
        list.data.actions.map((t) => {
          const rule = rules.find((r) => r.tool === t.tool);
          return (
            <div key={t.tool} className="flex flex-col gap-3">
              <Checkbox
                label={
                  <>
                    {t.tool} {!t.supported && '· Unsupported input schema'}
                  </>
                }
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
              {rule &&
                t.inputs
                  .filter((i) => i.type === 'string')
                  .map((i) => (
                    <Field
                      key={i.path}
                      className="pl-[22px]"
                      label={`${i.path.slice(1)}${i.required ? ' (required)' : ''}`}
                    >
                      <Select
                        value={rule.inputs[i.path]?.[0] ?? ''}
                        onChange={(e) => {
                          const inputs = { ...rule.inputs };
                          if (e.target.value) inputs[i.path] = [e.target.value];
                          else delete inputs[i.path];
                          setRules(rules.map((r) => (r === rule ? { ...rule, inputs } : r)));
                        }}
                      >
                        <option value="">No member data</option>
                        <HeldOption
                          value={rule.inputs[i.path]?.[0] ?? ''}
                          choices={CONTACT_FIELDS.map((f) => f.field)}
                          loaded={true}
                          unavailable="Saved field unavailable"
                        />
                        {CONTACT_FIELDS.map((f) => (
                          <option key={f.field} value={f.field}>
                            {f.label}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  ))}
            </div>
          );
        })
      )}
      {send.data && !dirty ? (
        <ReviewAccess id={send.data.id} owner />
      ) : (
        <>
          <SectionHeading level="card" title="Preview · sample member" />
          <Actions rules={rules} />
          <p className="text-muted">
            Only the fields listed above can be filled from Datum. No sample data will be sent.
          </p>
          <Control
            className="self-start"
            disabled={!current || sending}
            onClick={() => {
              if (current) send.mutate({ rules, revision });
            }}
          >
            Review replacement
          </Control>
          {list.data && !current && (
            <Control
              className="self-start"
              onClick={() => void client.invalidateQueries({ queryKey: ['gateway-servers'] })}
            >
              Refresh gateway
            </Control>
          )}
          {send.isError && (
            <ErrorLine>Couldn’t prepare this request. Refresh the action list.</ErrorLine>
          )}
        </>
      )}
    </section>
  );
}
/** A link to this panel arrives before the list has loaded, so the browser cannot scroll to it. */
const reveal = (panel: HTMLElement | null) => panel?.scrollIntoView?.({ block: 'center' });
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
  const keyList = useApiKeys(!!enabled);
  const keys = keyList.data?.keys.filter((k) => !k.revokedAt && k.scopes?.length === 0) ?? [];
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
    <div ref={linked ? reveal : undefined}>
      <Disclosure title="Workflow reporting" defaultOpen={linked}>
        <fieldset disabled={save.isPending} className={panelStack}>
          {webhook ? (
            <>
              <Field label="Reporting key">
                <Select value={key} onChange={(e) => setKey(e.target.value)}>
                  <option value="">Choose a key</option>
                  <HeldOption
                    value={key}
                    choices={keys.map((k) => k.id)}
                    loaded={keyList.isSuccess}
                    unavailable="Saved key unavailable"
                  />
                  {keys.map((k) => (
                    <option key={k.id} value={k.id}>
                      {k.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <p className="text-muted">
                Create a workflow reports only key in Settings → Access. Give it to this destination
                only. Use the delivery reference{' '}
                <code className="font-mono text-fine">
                  webhook.{workspace}.{'{event_id}'}.{id}
                </code>{' '}
                after the webhook arrives.
              </p>
            </>
          ) : (
            <p className="text-muted">
              Reporting applies to future deliveries. Ask the agent to start a run using the full
              delivery ID and report each step so you can follow its progress in Automations.
            </p>
          )}
          <Field label="Workflow name">
            <TextInput value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Steps, separated by commas">
            <TextInput value={steps} onChange={(e) => setSteps(e.target.value)} />
          </Field>
          <Field label="External run link (optional)">
            <TextInput
              value={executionLink}
              placeholder="https://example.org/runs/{id}"
              onChange={(e) => setLink(e.target.value)}
            />
          </Field>
          <Checkbox
            label="Allow this reporter to link its traces when tracing is enabled"
            checked={trace}
            onChange={(e) => trust(e.target.checked)}
          />
          <Field label="Let another service report selected steps">
            <Select
              value={executor}
              onChange={(e) => {
                pair(e.target.value);
                select([]);
              }}
            >
              <option value="">No other service</option>
              <HeldOption
                value={executor}
                choices={keys.filter((k) => k.id !== key).map((k) => k.id)}
                loaded={keyList.isSuccess}
                unavailable="Saved key unavailable"
              />
              {keys
                .filter((k) => k.id !== key)
                .map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.name}
                  </option>
                ))}
            </Select>
          </Field>
          {executor && (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-fine font-medium text-muted">
                Only this service can report these steps
              </legend>
              {steps.split(',').map((s, i) => {
                const k = `step_${i + 1}`;
                return (
                  <Checkbox
                    key={k}
                    label={s.trim()}
                    checked={delegated.includes(k)}
                    onChange={(e) =>
                      select(
                        e.target.checked ? [...delegated, k] : delegated.filter((t) => t !== k),
                      )
                    }
                  />
                );
              })}
              <p className="text-muted">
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
            <p role="status" className="text-muted">
              {save.data.enabled
                ? 'Reporting enabled. Use step_1, step_2 and so on in order.'
                : 'Reporting disabled.'}
            </p>
          )}
          {save.isError && <ErrorLine>Check the steps and subscription access.</ErrorLine>}
        </fieldset>
      </Disclosure>
    </div>
  );
}
