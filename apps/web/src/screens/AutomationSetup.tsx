import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import errorWorkflow from '../../../../deploy/n8n/datum-error.json';
import workflow from '../../../../deploy/n8n/datum-workflow.json';
import { api, unwrap } from '../api/client.js';
import { useApiKeys } from '../api/session.js';
import { Control, Panel } from '../ui/primitives.js';

export const automationNames: Record<string, string> = {
  chatgpt_workspace_agent: 'ChatGPT workspace agent',
  n8n: 'n8n',
  zapier: 'Zapier',
};
export function Reporter({
  value,
  change,
  optional = false,
}: {
  value: string;
  change: (id: string) => void;
  optional?: boolean;
}) {
  const keys = useApiKeys(true);
  return (
    <label className="flex flex-col gap-1 text-fine text-muted">
      Reporting connection
      <select
        value={value}
        required={!optional}
        onChange={(e) => change(e.target.value)}
        className="rounded-control border border-rule bg-surface p-2 text-ink"
      >
        <option value="">
          {optional ? 'No individual step reports' : 'Choose a report-only key'}
        </option>
        {keys.data?.keys
          .filter((k) => !k.revokedAt && !k.scopes.length)
          .map((k) => (
            <option key={k.id} value={k.id}>
              {k.name}
            </option>
          ))}
      </select>
      Create a dedicated “Workflow reports only” key in Settings → Access. Store the token in the
      workflow’s credentials.
    </label>
  );
}
export function AutomationHelp({ kind }: { kind: string }) {
  return (
    <div className="flex flex-col gap-2 rounded-control bg-wash p-4 text-fine">
      {kind === 'chatgpt_workspace_agent' ? (
        <>
          Publish your agent with an API channel in ChatGPT. Each event starts a new conversation
          and may use credits. Check existing MCP subscriptions to avoid duplicate runs. Run status
          only confirms execution. Pair a reporter to follow individual steps.
        </>
      ) : kind === 'zapier' ? (
        <>
          Save this destination, then use its ID and report-only token for a new Zapier connection.
          Select New Datum Event. Add Report Workflow Progress after each important action and
          Finish Workflow on each path. The destination starts when you enable the Zap.
        </>
      ) : (
        <>
          Import the workflow in n8n, set the webhook path and paste its production URL below. Set
          X-Datum-Secret on the Webhook node. Use a separate Authorization header with the
          report-only bearer token for Datum requests. Attach the error workflow after saving.
          Optional status checks need an execution read key.
        </>
      )}
      {kind === 'n8n' && <Templates />}
      <p>
        Step labels are shown in order. Use step_1, step_2 and so on when reporting them. Only
        report actions the workflow actually observed.
      </p>
    </div>
  );
}
function Templates({ id }: { id?: string }) {
  return (
    <div className="flex flex-wrap gap-4">
      {[workflow, errorWorkflow].map((template, i) => (
        <a
          key={template.name}
          className="text-accent"
          download={i ? 'datum-errors.json' : 'datum-workflow.json'}
          href={
            'data:application/json;charset=utf-8,' +
            encodeURIComponent(
              JSON.stringify(template, null, 2)
                .replaceAll('https://datum.example.org', window.location.origin)
                .replaceAll('REPLACE_DESTINATION_ID', id ?? 'REPLACE_DESTINATION_ID'),
            )
          }
        >
          {i ? 'Download error workflow' : 'Download n8n template'} ↓
        </a>
      ))}
    </div>
  );
}
export function AutomationLinks({ id, type, name }: { id: string; type: string; name?: string }) {
  return (
    <Panel className="gap-3 p-4">
      <strong>{name ?? automationNames[type]}</strong>
      <p className="text-fine">
        Destination ID · <code className="break-all">{id}</code>
      </p>
      {type === 'n8n' && <Templates id={id} />}
      {type === 'zapier' && (
        <p className="text-fine">
          Use this ID in the Zapier connection. If the Zap stops before reporting, check Zap History
          before sending again.
        </p>
      )}
      <Link className="text-accent" to="/automations" search={{ workflow: name }}>
        View workflow runs →
      </Link>
    </Panel>
  );
}
export function ClaudeReporting({ id }: { id: string }) {
  const [key, setKey] = useState(''),
    [name, setName] = useState(''),
    [labels, setLabels] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  const steps = labels
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
    .map((label, i) => ({ label, key: `step_${i + 1}` }));
  async function save(enabled: boolean) {
    setBusy(true);
    try {
      await unwrap(
        await api.PUT('/v1/events/subscriptions/{id}/reporting', {
          params: { path: { id } },
          body: {
            enabled,
            plan: {
              name: name || 'Claude routine',
              agent: 'Claude',
              steps,
              ...(key ? { webhook_key: key } : {}),
            },
          },
        }),
      );
      setNotice(
        enabled
          ? 'Reporting paired. Add the instructions below to your routine.'
          : 'Reporting disabled for future sends.',
      );
    } catch {
      setNotice('Could not save reporting. Check the connection, workflow name and step labels.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="rounded-control border border-rule p-4">
      <summary className="cursor-pointer font-medium">Claude workflow reporting</summary>
      <div className="mt-4 flex flex-col gap-3 text-fine">
        <p>
          Claude returns a session link. To see progress, enable a separate Datum reporter in the
          routine. Saving replaces the plan for future sends and stops reports for earlier runs.
        </p>
        <Reporter value={key} change={setKey} />
        <label>
          Workflow name
          <input
            className="mt-1 block w-full rounded-control border border-rule bg-surface p-2"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          Steps in order, separated by commas
          <input
            className="mt-1 block w-full rounded-control border border-rule bg-surface p-2"
            placeholder="Collect highlights, Prepare digest, Post to the team"
            value={labels}
            onChange={(e) => setLabels(e.target.value)}
          />
        </label>
        <div className="flex gap-3">
          <Control disabled={busy || !key || !name.trim()} onClick={() => void save(true)}>
            Save reporting plan
          </Control>
          <Control disabled={busy} onClick={() => void save(false)}>
            Disable reporting
          </Control>
        </div>
        <p role="status">{notice}</p>
        <label>
          Instructions for your Claude routine
          <textarea
            readOnly
            rows={5}
            className="mt-1 block w-full rounded-control bg-wash p-3"
            value={
              'Use the paired Datum reporter. Call start_workflow_run with the subscription and delivery in this event. Report observed progress with report_workflow_progress using increasing sequences and stable update IDs. Report waiting with approval_required if a decision is needed. Report a final outcome. Never include member details. ' +
              steps.map((s) => `${s.key} = ${s.label}`).join(', ')
            }
          />
        </label>
      </div>
    </details>
  );
}
