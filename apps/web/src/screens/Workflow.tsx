import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useSession } from '../api/session.js';
import { agentSessionHref } from '../lib/href.js';
import { stamp, wording } from '../lib/workflow-labels.js';
import { Field, Select } from '../ui/Field.js';
import { HeldOption } from '../ui/HeldOption.js';
import { Control, panelStack, textLink } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { RunLink, runsKey } from './run-link.js';

const fine = 'block text-fine text-muted';
export function Workflow({ id }: { id: string }) {
  return <Run key={id} initial={id} />;
}
/** One automation run. `null` asks for nothing. */
export function useWorkflowRun(id: string | null) {
  const workspace = useSession().data?.activeWorkspaceId;
  return useQuery({
    queryKey: [...runsKey(workspace), id],
    enabled: id !== null,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/workflow-runs/{id}', { signal, params: { path: { id: id ?? '' } } }),
      ),
    refetchInterval: (q) =>
      ['waiting', 'running'].includes(q.state.data?.state ?? '') ? 30000 : false,
  });
}
function Run({ initial }: { initial: string }) {
  const [id, select] = useState(initial);
  const q = useWorkflowRun(id);
  if (!q.data)
    return <p className="text-muted">{q.isError ? 'Run unavailable' : 'Checking workflow…'}</p>;
  const r = q.data;
  const session = agentSessionHref(r.session_url);
  return (
    <section className={panelStack}>
      <SectionHeading level="card" title={`${r.name} · ${wording(r.state)}`} />
      {r.receipt_id && (
        <Link className={textLink} to="/outbox" search={{ delivery: r.receipt_id }}>
          Delivery receipt →
        </Link>
      )}
      <RunLink run={r} manage />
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
            <HeldOption
              value={id}
              choices={r.executions.map((e) => e.id)}
              unavailable="Earlier execution"
            />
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
      <Control className="self-start" onClick={() => void q.refetch()}>
        Check for updates
      </Control>
    </section>
  );
}
