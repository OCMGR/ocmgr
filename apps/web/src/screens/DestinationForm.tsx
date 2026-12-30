import { hashKey, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, api, unwrap } from '../api/client.js';
import {
  type DestinationDetail,
  type DestinationRequest,
  type DestinationType,
  saveDestination,
  useDestinationTypes,
  useEventTopics,
} from '../api/destinations.js';
import { isConflict } from '../api/edit.js';
import { useAllTags } from '../api/queries/tags.js';
import type { operations } from '../api/schema.js';
import { useScreenScope } from '../api/screen-request.js';
import { useSegments } from '../api/segments.js';
import { counted } from '../lib/counted.js';
import { docsUrl } from '../lib/docs.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Confirm } from '../ui/Confirm.js';
import { Disclosure } from '../ui/Disclosure.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, Select, Textarea, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
import { Control, Panel, Pill } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';
import { Tooltip } from '../ui/Tooltip.js';
import { AutomationHelp, automationNames, Reporter } from './AutomationSetup.js';

const message = (err: unknown): string =>
  err instanceof ApiError && err.hint
    ? `${err.message} ${err.hint}`
    : err instanceof Error
      ? err.message
      : 'That did not go through.';

/** Header-map refusals name the header and never its value, so they can be shown beside secrets. */
const HEADER_PROBLEM = /^(?:Invalid webhook header map\.|The custom header ")/;

/** The one URL shape Claude issues for a routine; the server checks it again. */
const FIRE_URL =
  /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9_-]+\/fire$/;
const fireUrlProblem = (value: string | undefined): string | null =>
  value === undefined || value === '' || FIRE_URL.test(value.trim())
    ? null
    : 'Paste the Fire URL from Claude: https://api.anthropic.com/v1/claude_code/routines/trig_…/fire';

const ROUTINE_DOCS = docsUrl('events/claude-routine');
export function RoutineHelp({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Tooltip
      content={children}
      docsHref={ROUTINE_DOCS}
      docsLabel="Setup guide ↗"
      placement="bottom-end"
    >
      <span className="rounded-control text-fine text-muted">{label}</span>
    </Tooltip>
  );
}

function RoutineFilterControl({
  topic,
  field,
  value,
  busy,
  onChange,
}: {
  topic: string;
  field: string;
  value: string;
  busy: boolean;
  onChange: (value: string) => void;
}) {
  if (field === 'tag_id' || field === 'tag')
    return (
      <RoutineTagControl
        topic={topic}
        field={field}
        value={value}
        busy={busy}
        onChange={onChange}
      />
    );
  if (field === 'segment_id')
    return (
      <RoutineSegmentControl
        topic={topic}
        field={field}
        value={value}
        busy={busy}
        onChange={onChange}
      />
    );
  return (
    <TextInput
      id={`routine-${topic}-${field}`}
      aria-label={`${topic} ${field}`}
      disabled={busy}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
type RoutineFilterProps = Parameters<typeof RoutineFilterControl>[0];
function RoutineTagControl({ topic, field, value, busy, onChange }: RoutineFilterProps) {
  const tags = useAllTags();
  return (
    <Select
      id={`routine-${topic}-${field}`}
      aria-label={`${topic} ${field}`}
      disabled={busy || tags.isPending}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">Any tag</option>
      <HeldOption
        value={value}
        choices={(tags.data ?? []).map((tag) => (field === 'tag' ? tag.name : tag.id))}
        loaded={tags.isSuccess}
        unavailable="Saved tag unavailable"
      />
      {tags.data?.map((tag) => (
        <option key={tag.id} value={field === 'tag' ? tag.name : tag.id}>
          {tag.name}
        </option>
      ))}
    </Select>
  );
}
function RoutineSegmentControl({ topic, field, value, busy, onChange }: RoutineFilterProps) {
  const segments = useSegments();
  return (
    <Select
      id={`routine-${topic}-${field}`}
      aria-label={`${topic} ${field}`}
      disabled={busy || segments.isPending}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">Any segment</option>
      <HeldOption
        value={value}
        choices={(segments.data?.segments ?? []).map((s) => s.id)}
        loaded={segments.isSuccess}
        unavailable="Saved segment unavailable"
      />
      {segments.data?.segments.map((segment) => (
        <option key={segment.id} value={segment.id}>
          {segment.name}
        </option>
      ))}
    </Select>
  );
}

// Topic order and empty filter groups are not edits.
const topicsKey = (topics: string[]) => hashKey([...topics].sort());
function filtersKey(filters: DestinationDetail['filters']) {
  return hashKey([
    Object.fromEntries(
      Object.entries(filters ?? {}).filter(([, fields]) => Object.keys(fields).length),
    ),
  ]);
}

export function DestinationForm({
  existing,
  type,
  onClose,
  onSaved,
}: {
  existing?: DestinationDetail;
  /** The type picked from "Add destination"; an edit keeps the existing one. */
  type?: string;
  onClose: () => void;
  onSaved: (secret?: string) => void;
}) {
  const currentScreen = useScreenScope();
  const client = useQueryClient();
  const types = useDestinationTypes();
  const topics = useEventTopics();
  const kind = existing?.type ?? type ?? 'webhook';
  const routine = kind === 'claude_routine';
  const automation = Object.hasOwn(automationNames, kind);
  const native = automation || routine;
  const [busy, setBusy] = useState(false);
  const schema = types.data?.types.find((t) => t.type === kind);
  const id = existing?.id ?? `new:${kind}`;
  const defaults = Object.fromEntries(
    (schema?.configFields ?? []).map((field) => [
      field.key,
      field.type === 'checkbox' ? 'false' : '',
    ]),
  );
  const settings = useEditForm<Record<string, string>>(
    id,
    { ...defaults, ...existing?.config },
    { pending: busy },
  );
  const config = settings.values;
  const secrets = useEditForm<Record<string, string>>(id, {}, { pending: busy });
  const credentials = secrets.values;
  const triggers = useQuery({
    queryKey: ['event-triggers'],
    enabled: native,
    queryFn: async () => unwrap(await api.GET('/v1/events/subscriptions/triggers', {})),
  });
  // A new Claude routine starts on demand only: pre-selecting `member.created`
  // would spend the owner's plan on every new member without an explicit
  // choice. A webhook keeps the two common topics.
  const form = useEditForm(
    id,
    {
      topics: existing?.topics ?? (native ? [] : ['member.created', 'activity.created']),
      filters: existing?.filters ?? {},
    },
    {
      pending: busy,
      equal: {
        topics: (a, b) => topicsKey(a) === topicsKey(b),
        filters: (a, b) => filtersKey(a) === filtersKey(b),
      },
    },
  );
  const { topics: selected, filters } = form.values;
  const setSelected = form.field('topics').setValue;
  const needsTopic = !routine && !(automation && existing) && !selected.length;
  const selection = {
    topics: (selected.includes('*')
      ? '*'
      : selected) as operations['get_destination_volume']['requestBody']['content']['application/json']['topics'],
    filters,
  };
  const volume = useQuery({
    queryKey: ['destination-volume', selection],
    enabled: native && selected.length > 0,
    queryFn: async () => unwrap(await api.POST('/v1/destinations/volume', { body: selection })),
  });
  const [error, setError] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const conflicts = [...form.conflicts, ...settings.conflicts];
  const dirty =
    form.dirty || settings.dirty || Object.values(credentials).some((value) => value !== '');
  const urlProblem = routine ? fireUrlProblem(config.url) : null;
  const fields = (group: 'config' | 'credentials', definitions: DestinationType['configFields']) =>
    definitions.map((field) => {
      const fieldId = `destination-${group}-${field.key}`;
      const values = group === 'config' ? config : credentials;
      const change = (value: string) =>
        (group === 'config' ? settings : secrets).change(field.key, value);
      if (automation && field.key === 'reporter_key')
        return (
          <Reporter
            key={field.key}
            optional={!field.required}
            disabled={busy}
            value={values[field.key] ?? ''}
            change={change}
          />
        );
      if (field.type === 'checkbox')
        return (
          <Checkbox
            key={field.key}
            id={fieldId}
            label={field.label}
            disabled={busy}
            checked={values[field.key] === 'true'}
            onChange={(e) => change(String(e.target.checked))}
          />
        );
      return (
        <Field
          as="div"
          key={`${group}-${field.key}`}
          label={
            <label htmlFor={fieldId} id={`${fieldId}-label`}>
              {field.label}
              {field.required && !existing ? ' *' : ''}
              {field.sensitive ? ' · write-only' : ''}
            </label>
          }
          hint={
            !routine && existing && field.sensitive
              ? 'Leave blank to keep the existing value.'
              : undefined
          }
        >
          {routine && field.key === 'instructions' ? (
            <Textarea
              id={fieldId}
              aria-labelledby={`${fieldId}-label`}
              maxLength={4000}
              disabled={busy}
              value={values[field.key] ?? ''}
              onChange={(e) => change(e.target.value)}
            />
          ) : field.type === 'select' ? (
            <Select
              disabled={busy}
              id={fieldId}
              aria-labelledby={`${fieldId}-label`}
              value={values[field.key] ?? ''}
              onChange={(e) => change(e.target.value)}
              required={field.required && !existing}
            >
              <option value="">Choose…</option>
              <HeldOption
                value={values[field.key] ?? ''}
                choices={field.options?.map((o) => o.value) ?? []}
                loaded={true}
                unavailable="Saved option unavailable"
              />
              {field.options?.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          ) : field.type === 'key_value_map' ? (
            <Textarea
              disabled={busy}
              id={fieldId}
              aria-labelledby={`${fieldId}-label`}
              autoComplete="off"
              spellCheck={false}
              value={values[field.key] ?? ''}
              placeholder='{"Header-Name":"value"}'
              onChange={(e) => change(e.target.value)}
            />
          ) : (
            <TextInput
              disabled={busy}
              id={fieldId}
              aria-labelledby={`${fieldId}-label`}
              type={field.sensitive ? 'password' : field.key === 'url' ? 'url' : 'text'}
              autoComplete="off"
              required={field.required && (!existing || !field.sensitive)}
              value={values[field.key] ?? ''}
              onChange={(e) => change(e.target.value)}
              {...(routine && field.key === 'url' && urlProblem !== null
                ? { 'aria-invalid': true, 'aria-describedby': `${fieldId}-problem` }
                : {})}
            />
          )}
          {routine && field.key === 'url' && urlProblem !== null && (
            <ErrorLine id={`${fieldId}-problem`} as="span">
              {urlProblem}
            </ErrorLine>
          )}
          {routine && (
            <RoutineHelp label={`About ${field.label}`}>
              {field.key === 'token'
                ? 'Paste the API trigger token, not a Claude API key. Leave blank when editing to keep it. It is never shown again.'
                : field.key === 'instructions'
                  ? 'Optional instructions, up to 4000 characters, prepended to each event. Your saved Claude prompt must allow acting on the routine-fire-payload.'
                  : 'Paste the Fire URL copied from Claude’s API trigger settings. Research preview.'}
            </RoutineHelp>
          )}
        </Field>
      );
    });
  return (
    <Panel className="gap-4 p-4">
      <SettingsLeaveGuard dirty={dirty} pending={busy} />
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (busy || !schema || needsTopic || urlProblem !== null) return;
          if (conflicts.length) return;
          setBusy(true);
          setError(null);
          const nonEmptyCredentials = Object.fromEntries(
            Object.entries(credentials).filter(([, value]) => value !== ''),
          );
          const topics: DestinationRequest['topics'] = selected.includes('*')
            ? '*'
            : (selected as Exclude<DestinationRequest['topics'], '*'>);
          const input = {
            config: Object.fromEntries(
              Object.entries(config).filter(
                ([k, v]) =>
                  Object.hasOwn(settings.patch, k) &&
                  (v !== '' ||
                    (routine && k === 'instructions') ||
                    (automation &&
                      !!existing &&
                      ['steps', 'reporter_key', 'instructions'].includes(k))),
              ),
            ),
            ...(Object.keys(nonEmptyCredentials).length
              ? { credentials: nonEmptyCredentials }
              : {}),
          };
          const expected =
            existing && native
              ? {
                  ...(Object.keys(input.config).length ? { config: existing.config } : {}),
                  ...(form.patch.topics ? { topics: existing.topics as typeof topics } : {}),
                  ...(form.patch.filters ? { filters: existing.filters ?? {} } : {}),
                }
              : {};
          void saveDestination(
            client,
            existing
              ? {
                  id: existing.id,
                  ...input,
                  ...(Object.keys(expected).length ? { expected } : {}),
                  ...(form.patch.topics ? { topics } : {}),
                  ...(native && form.patch.filters ? { filters } : {}),
                }
              : { type: schema.type, ...input, topics, ...(native ? { filters } : {}) },
          )
            .then((result) => {
              if (!currentScreen()) return;
              if (existing) {
                const { config, topics, filters = {} } = result.destination;
                client.setQueryData<DestinationDetail>(
                  ['destination', existing.id],
                  (data) => data && { ...data, config, topics, filters },
                );
              }
              settings.clearSubmitted();
              form.clearSubmitted();
              secrets.clearSubmitted();
              onSaved('signingSecret' in result ? result.signingSecret : undefined);
            })
            .catch((err) => {
              if (!currentScreen()) return;
              const sensitive =
                input.credentials ||
                schema.configFields.some((field) => field.sensitive && input.config[field.key]);
              if (!sensitive || isConflict(err)) setError(message(err));
              else if (
                routine &&
                err instanceof ApiError &&
                err.message === 'The routine token is missing or malformed.'
              )
                setError(
                  'Paste the API trigger token Claude showed when you added the trigger, not a Claude API key.',
                );
              else if (err instanceof ApiError && HEADER_PROBLEM.test(err.message))
                setError(
                  err.message === 'Invalid webhook header map.'
                    ? 'Enter the custom headers as a JSON object of names and text values, such as {"X-Team": "community"}.'
                    : err.message,
                );
              else
                setError(
                  'Could not save the destination. Check the settings and credentials and retry.',
                );
            })
            .finally(() => setBusy(false));
        }}
      >
        <h3 className="text-cell font-semibold">
          {existing ? 'Edit destination' : `New ${automationNames[kind] ?? schema?.label ?? kind}`}
        </h3>
        {automation && <AutomationHelp kind={kind} />}
        {types.error && <ErrorLine>{message(types.error)}</ErrorLine>}
        {schema && (
          <div className="grid gap-3">
            {fields('config', schema.configFields)}
            {fields('credentials', schema.credentialFields)}
          </div>
        )}
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-cell font-semibold">Topics</legend>
          <p className="text-fine text-muted" hidden={routine}>
            Personal data is {topics.data?.includePersonalData ? 'included' : 'held back'} in event
            bodies.
          </p>
          {topics.error && <ErrorLine>{message(topics.error)}</ErrorLine>}
          {routine && (
            <Checkbox
              label="Only when a teammate sends someone (no automatic events)"
              disabled={busy}
              checked={selected.length === 0}
              onChange={(e) => {
                setSelected(e.target.checked ? [] : ['member.created']);
              }}
            />
          )}
          <Checkbox
            label="All topics, including future additions"
            disabled={busy}
            checked={selected.includes('*')}
            onChange={(e) => {
              setSelected(e.target.checked ? ['*'] : []);
            }}
          />
          <div className="max-h-72 overflow-y-auto rounded-control border border-rule">
            {topics.data?.topics
              .filter((t) => !native || !t.topic.startsWith('commonroom.'))
              .map((t) => (
                <div key={t.topic} className="border-b border-rule p-3 last:border-0">
                  <Checkbox
                    label={<span className="font-mono text-fine font-semibold">{t.topic}</span>}
                    description={routine ? undefined : t.description}
                    disabled={busy || selected.includes('*')}
                    checked={selected.includes('*') || selected.includes(t.topic)}
                    onChange={({ target: { checked } }) => {
                      setSelected((current) =>
                        checked ? [...current, t.topic] : current.filter((x) => x !== t.topic),
                      );
                    }}
                  />
                  {routine && (
                    <div className="ml-5.5">
                      <RoutineHelp label={`About ${t.topic}`}>{t.description}</RoutineHelp>
                    </div>
                  )}
                  {!native && (
                    <Disclosure title="Sample payload" inset={false} className="ml-5.5">
                      <pre className="mt-1 overflow-auto rounded-control bg-wash p-2 text-fine text-muted">
                        {JSON.stringify(t.sample, null, 2)}
                      </pre>
                    </Disclosure>
                  )}
                  {native &&
                    (selected.includes('*') || selected.includes(t.topic)) &&
                    Object.keys(
                      (triggers.data?.events.find((e) => e.name === t.topic)?.inputSchema
                        .properties ?? {}) as Record<string, unknown>,
                    )
                      .filter(
                        (key) =>
                          key !== 'skip_self' && key !== 'once_per_member' && key !== 'purpose',
                      )
                      .map((key) => (
                        <Field key={key} label={key.replace(/_id$/, '').replaceAll('_', ' ')}>
                          <RoutineFilterControl
                            topic={t.topic}
                            field={key}
                            busy={busy}
                            value={filters[t.topic]?.[key] ?? ''}
                            onChange={(value) => {
                              form.change('filters', (current) => ({
                                ...current,
                                [t.topic]: Object.fromEntries(
                                  Object.entries({
                                    ...current[t.topic],
                                    [key]: value,
                                  }).filter(([, value]) => value !== ''),
                                ),
                              }));
                            }}
                          />
                        </Field>
                      ))}
                </div>
              ))}
          </div>
        </fieldset>
        {native && (
          <div className="flex items-center gap-2 text-fine" role="status">
            {volume.isFetching
              ? 'Counting…'
              : volume.error
                ? 'Could not estimate volume.'
                : `${counted(volume.data?.eventsLast7Days ?? 0, 'matching event')} in the last 7 days`}
            {volume.data?.highVolume && <Pill dim>High volume</Pill>}
            {routine ? (
              <RoutineHelp label="About routine volume">
                Each matching event starts a cloud run and uses your Claude plan. High volume means
                more than 1,000 events in seven days. Filters reduce runs; Datum does not
                rate-limit. No email addresses or message text are sent. Names require personal data
                to be enabled.
              </RoutineHelp>
            ) : (
              <span>Each matching event can start a paid run.</span>
            )}
          </div>
        )}
        <EditConflicts
          subject="This destination"
          conflicts={conflicts}
          labels={
            {
              topics: 'Topics',
              filters: 'Filters',
              ...Object.fromEntries((schema?.configFields ?? []).map((f) => [f.key, f.label])),
            } satisfies Record<keyof typeof form.values, string>
          }
          disabled={busy}
          reset={() => {
            form.resetConflicts();
            settings.resetConflicts();
          }}
        />
        {error && <ErrorLine>{error}</ErrorLine>}
        <div className="flex justify-end gap-2">
          <Control
            type="button"
            disabled={busy}
            variant="ghost"
            onClick={() => (dirty ? setDiscarding(true) : onClose())}
          >
            Cancel
          </Control>
          <Control
            type="submit"
            variant="accent"
            disabled={
              busy ||
              conflicts.length > 0 ||
              !schema ||
              needsTopic ||
              !topics.data ||
              urlProblem !== null
            }
          >
            {busy
              ? 'Saving…'
              : existing
                ? 'Save changes'
                : routine
                  ? 'Create routine'
                  : 'Create destination'}
          </Control>
        </div>
      </form>
      {discarding && (
        <Confirm
          title="Discard changes?"
          action="Discard changes"
          onClose={() => setDiscarding(false)}
          onConfirm={onClose}
        >
          Your destination draft will be discarded.
        </Confirm>
      )}
    </Panel>
  );
}
