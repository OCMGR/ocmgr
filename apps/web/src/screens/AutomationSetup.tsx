import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import discourseWorkflow from '../../../../deploy/discourse/datum-workflow.json';
import errorWorkflow from '../../../../deploy/n8n/datum-error.json';
import workflow from '../../../../deploy/n8n/datum-workflow.json';
import { api, unwrap } from '../api/client.js';
import { useApiKeys } from '../api/session.js';
import { Field, Select, Textarea, TextInput } from '../ui/Field.js';
import { HeldOption } from '../ui/HeldOption.js';
import { Control, Panel } from '../ui/primitives.js';

export const automationNames: Record<string, string> = {
  chatgpt_workspace_agent: 'ChatGPT workspace agent',
  n8n: 'n8n',
  zapier: 'Zapier',
  discourse_workflows: 'Discourse Workflows',
};
export function Reporter({
  value,
  change,
  optional = false,
  disabled = false,
}: {
  value: string;
  change: (id: string) => void;
  optional?: boolean;
  disabled?: boolean;
}) {
  const keys = useApiKeys(true);
  const available = keys.data?.keys.filter((k) => !k.revokedAt && !k.scopes.length) ?? [];
  return (
    <label className="flex flex-col gap-1 text-fine text-muted">
      Reporting connection
      <Select
        value={value}
        disabled={disabled}
        required={!optional}
        onChange={(e) => change(e.target.value)}
      >
        <option value="">
          {optional ? 'No individual step reports' : 'Choose a report-only key'}
        </option>
        <HeldOption
          value={value}
          choices={available.map((k) => k.id)}
          loaded={keys.isSuccess}
          unavailable="Saved key unavailable"
        />
        {available.map((k) => (
          <option key={k.id} value={k.id}>
            {k.name}
          </option>
        ))}
      </Select>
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
      ) : kind === 'discourse_workflows' ? (
        <>
          A Discourse admin turns on Workflows in Admin → Upcoming changes. Import the template into
          a new workflow, change the webhook path and paste its production URL below. The workflow
          ID is the number in its page address. In Discourse, create a Header Auth credential named
          X-Datum-Secret for the webhook, and a Bearer Token credential with the report-only key for
          the Datum requests. Replace the code step with your action, then publish. The template
          also reports failed runs.
        </>
      ) : (
        <>
          Import the workflow in n8n, set the webhook path and paste its production URL below. Set
          X-Datum-Secret on the Webhook node. Use a separate Authorization header with the
          report-only bearer token for Datum requests. Attach the error workflow after saving.
          Optional status checks need an execution read key.
        </>
      )}
      <Templates kind={kind} />
      <p>
        Step labels are shown in order. Use step_1, step_2 and so on when reporting them. Only
        report actions the workflow actually observed.
      </p>
    </div>
  );
}
const templates: Record<string, { label: string; file: string; template: { name: string } }[]> = {
  n8n: [
    { label: 'Download n8n template', file: 'datum-workflow.json', template: workflow },
    { label: 'Download error workflow', file: 'datum-errors.json', template: errorWorkflow },
  ],
  discourse_workflows: [
    {
      label: 'Download Discourse template',
      file: 'datum-discourse-workflow.json',
      template: discourseWorkflow,
    },
  ],
};
function Templates({ kind, id }: { kind: string; id?: string }) {
  const files = templates[kind];
  if (!files) return null;
  return (
    <div className="flex flex-wrap gap-4">
      {files.map(({ label, file, template }) => (
        <a
          key={file}
          className="text-accent-text"
          download={file}
          href={
            'data:application/json;charset=utf-8,' +
            encodeURIComponent(
              JSON.stringify(template, null, 2)
                .replaceAll('https://datum.example.org', window.location.origin)
                .replaceAll('REPLACE_DESTINATION_ID', id ?? 'REPLACE_DESTINATION_ID'),
            )
          }
        >
          {label} ↓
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
      <Templates kind={type} id={id} />
      {type === 'zapier' && (
        <p className="text-fine">
          Use this ID in the Zapier connection. If the Zap stops before reporting, check Zap History
          before sending again.
        </p>
      )}
      <Link className="text-accent-text" to="/automations" search={{ workflow: name }}>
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
  // The server accepts only steps in the paired revision. Keep its instructions
  // separate from the live editor until a replacement has actually saved.
  const [paired, setPaired] = useState<{
    key: string;
    name: string;
    labels: string;
    steps: typeof steps;
  }>();
  const edited = paired && (paired.key !== key || paired.name !== name || paired.labels !== labels);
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
      setPaired(enabled ? { key, name, labels, steps } : undefined);
      setNotice(enabled ? '' : 'Reporting disabled for future sends.');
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
        <Reporter value={key} change={setKey} disabled={busy} />
        <Field label="Workflow name">
          <TextInput
            value={name}
            disabled={busy}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="Steps in order, separated by commas">
          <TextInput
            placeholder="Collect highlights, Prepare digest, Post to the team"
            value={labels}
            disabled={busy}
            onChange={(e) => setLabels(e.target.value)}
          />
        </Field>
        <div className="flex gap-3">
          <Control disabled={busy || !key || !name.trim()} onClick={() => void save(true)}>
            Save reporting plan
          </Control>
          <Control disabled={busy} onClick={() => void save(false)}>
            Disable reporting
          </Control>
        </div>
        <p role="status">
          {notice ||
            (paired &&
              (edited
                ? 'Unsaved changes. The instructions below use the last saved plan.'
                : 'Reporting paired. Add the instructions below to your routine.'))}
        </p>
        {paired && (
          <Field label="Instructions for your Claude routine">
            <Textarea
              readOnly
              rows={5}
              value={
                'Use the paired Datum reporter. Call start_workflow_run with the subscription and delivery in this event. Report observed progress with report_workflow_progress using increasing sequences and stable update IDs. Report waiting with approval_required if a decision is needed. Report a final outcome. Never include member details. ' +
                paired.steps.map((s) => `${s.key} = ${s.label}`).join(', ')
              }
            />
          </Field>
        )}
      </div>
    </details>
  );
}
