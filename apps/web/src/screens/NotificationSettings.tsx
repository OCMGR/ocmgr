import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { expectedFor, isConflict, unwrapEdit } from '../api/edit.js';
import { useCanWrite } from '../api/permissions.js';
import { useConnections, useDiscoveredTargets } from '../api/queries.js';
import { useSessionScope } from '../api/screen-request.js';
import { useSession } from '../api/session.js';
import { isMessagingConnection, provider } from '../lib/messaging.js';
import { sameZone } from '../lib/since.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Checkbox } from '../ui/Checkbox.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, Select, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
import { LoadError } from '../ui/LoadError.js';
import { Segmented } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx, panelStack, textLink } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';

type Settings = NonNullable<Json200<'get_attention_preferences'>['settings']>;
export function NotificationSettings({ owner, close }: { owner: boolean; close: () => void }) {
  const [target, set] = useState<Settings['target']>('personal');
  const session = useSession().data;
  const enabled = session?.attentionAlerts;
  const canWrite = useCanWrite();
  const client = useQueryClient();
  const currentSession = useSessionScope();
  const queryKey = [
    'attention',
    session?.activeWorkspaceId,
    session?.user?.id,
    'preferences',
    target,
  ];
  const prefs = useQuery({
    queryKey,
    queryFn: async () =>
      unwrap(await api.GET('/v1/attention-notifications', { params: { query: { target } } })),
  });
  const save = useMutation({
    mutationFn: async ({ target, ...fields }: Settings) =>
      unwrapEdit(
        client,
        queryKey,
        await api.PUT('/v1/attention-notifications', {
          body: { target, ...fields, ...expectedFor(fields, prefs.data?.settings ?? {}) },
        }),
      ),
    onSuccess: (value) => {
      if (!currentSession()) return;
      client.setQueryData(queryKey, value);
    },
  });
  return (
    <Overlay side mobile="fullscreen" title="Needs attention notifications" onClose={close}>
      <fieldset className={cx(panelStack, 'min-w-0')} disabled={save.isPending}>
        {owner && (
          <Segmented
            label="Notification settings"
            options={[
              { value: 'personal', label: 'My notifications' },
              { value: 'workspace', label: 'Workspace alerts' },
            ]}
            value={target}
            onChange={(next) => {
              set(next);
              // Switching back opens the saved settings, so an earlier failure no longer applies.
              save.reset();
            }}
          />
        )}
        {owner && target === 'workspace' && (
          <Link to="/destinations/webhooks" search={{ issues: true }} className={textLink}>
            Send shared issues to a webhook →
          </Link>
        )}
        {!enabled ? (
          <p className="text-muted">
            Slack and Teams notifications are disabled on this instance. You can still review issues
            and requests in Needs attention.
          </p>
        ) : !canWrite ? (
          <p className="text-muted">
            Your role can read issues but not set up notifications. Ask an owner for access.
          </p>
        ) : prefs.data ? (
          <Preferences
            pending={save.isPending}
            target={target}
            saved={prefs.data.settings}
            onSave={(body) => save.mutate(body, { onSuccess: close })}
            failed={save.error}
          />
        ) : prefs.isError ? (
          <LoadError what="preferences" onRetry={() => void prefs.refetch()} />
        ) : (
          <p className="text-muted">Checking settings…</p>
        )}
      </fieldset>
    </Overlay>
  );
}
function Preferences({
  target,
  saved,
  onSave,
  failed,
  pending,
}: {
  target: Settings['target'];
  saved: Settings | null;
  onSave: (body: Settings) => void;
  pending: boolean;
  failed: Error | null;
}) {
  const personal = target === 'personal';
  const connections = useConnections();
  const services = connections.data?.connections.filter(isMessagingConnection) ?? [];
  const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const savedZone = saved?.timezone ?? deviceZone;
  const savedTime = saved?.time ?? '09:00';
  const choices = [
    ['opened', personal ? 'A request needs my input' : 'An issue opens'],
    ['reopened', 'An issue reopens'],
    ['assign', 'An issue is assigned'],
    ['claim', 'A teammate takes ownership'],
    ...(personal ? [['mention', 'A teammate asks me to review an issue'] as const] : []),
    ['comment', 'A teammate comments'],
    ['review', 'A teammate checks an update'],
    ['resolved', 'Updates recover automatically'],
    ['resolve', 'A teammate resolves an issue'],
  ] as const;
  const events =
    saved?.events ??
    (['opened', 'reopened', 'assign', 'resolved', 'resolve'] as Settings['events']);
  const daily = saved?.daily ?? [];
  // One selection per event, even though the API splits them across two lists.
  const modes = useEditForm(
    target,
    Object.fromEntries(
      choices.map(([key]) => [
        key,
        events.includes(key) ? 'now' : daily.some((k) => k === key) ? 'daily' : 'off',
      ]),
    ),
    { pending },
  );
  const form = useEditForm(
    target,
    {
      delivery: { connection: saved?.connection ?? '', dest: saved?.destination ?? '' },
      enabled: saved?.enabled ?? false,
      first: saved?.first_failure ?? false,
      summary: saved?.summary ?? false,
      time: savedTime,
      timezone: savedZone,
    },
    { pending },
  );
  const { delivery, enabled, first, summary, time, timezone } = form.values;
  const { dest } = delivery;
  const connection = delivery.connection || services[0]?.id || '';
  const targets = useDiscoveredTargets(connection || undefined);
  const options =
    targets.data?.targets.filter(
      (t) => t.kind === (personal ? 'user' : 'channel') && t.selectable,
    ) ?? [];
  const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
  const timeError = personal && enabled && summary && !validTime;
  const timeErrorId = useId();
  const offerDevice = !sameZone(savedZone, deviceZone);
  const submit = () => {
    const immediate = new Set(events);
    const reminders = new Set(daily);
    for (const [key] of choices) {
      const mode = modes.patch[key];
      if (!mode) continue;
      if (mode === 'now') immediate.add(key);
      else immediate.delete(key);
      if (key === 'opened' || key === 'assign') {
        if (mode === 'daily') reminders.add(key);
        else reminders.delete(key);
      }
    }
    onSave({
      ...saved,
      target,
      connection,
      destination: dest,
      enabled,
      events: [...immediate],
      daily: personal && summary ? [...reminders] : [],
      first_failure: !personal && first,
      summary: personal && summary,
      time: validTime ? time : savedTime,
      timezone,
    });
  };
  return (
    <>
      <SectionHeading
        title={personal ? 'Private updates' : 'Team alerts'}
        description={
          personal
            ? 'Choose your own verified team account. Messages omit member details and comments.'
            : 'One channel alert per shared issue. Private requests stay with their reviewer.'
        }
      />
      <Checkbox
        label="Send notifications"
        checked={enabled}
        onChange={(e) => form.change('enabled', e.target.checked)}
      />
      {!services.length && !connection ? (
        <p className="text-muted">Connect Slack or Microsoft Teams to get started.</p>
      ) : (
        <>
          <Field label="Send to">
            <Select
              value={connection}
              onChange={(e) => {
                form.change('delivery', { connection: e.target.value, dest: '' });
              }}
            >
              <HeldOption
                value={connection}
                choices={services.map((c) => c.id)}
                loaded={connections.isSuccess}
                unavailable="Saved connection unavailable"
              />
              {services.map((c) => (
                <option value={c.id} key={c.id}>
                  {provider(c)} · {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={personal ? 'My account' : 'Channel'}>
            <Select
              value={dest}
              onChange={({ target: { value } }) =>
                form.change('delivery', (current) => ({
                  connection: current.connection || services[0]?.id || '',
                  dest: value,
                }))
              }
            >
              <option value="">Choose…</option>
              <HeldOption
                value={dest}
                choices={options.map((t) => t.id)}
                loaded={targets.isSuccess}
                unavailable="Saved destination unavailable"
              />
              {options.map((t) => (
                <option value={t.id} key={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </Field>
          {!personal && (
            <Field label="Open issues for sink and routine retries">
              <Select
                value={first ? 'first' : 'final'}
                onChange={(e) => form.change('first', e.target.value === 'first')}
              >
                <option value="final">After the last failed attempt</option>
                <option value="first">After the first failed attempt</option>
              </Select>
            </Field>
          )}
          <SectionHeading
            level="card"
            title="Notify me when"
            className="border-t border-rule pt-4"
          />
          {choices.map(([key, label]) =>
            personal && (key === 'opened' || key === 'assign') ? (
              <Field key={key} label={label}>
                <Select
                  value={!summary && modes.values[key] === 'daily' ? 'off' : modes.values[key]}
                  onChange={(e) => {
                    const mode = e.target.value;
                    modes.change(key, mode);
                    if (mode === 'daily') form.change('summary', true);
                  }}
                >
                  <option value="now">Immediately</option>
                  <option value="daily">Weekday summary</option>
                  <option value="off">No alert</option>
                </Select>
              </Field>
            ) : (
              <Checkbox
                key={key}
                label={label}
                checked={modes.values[key] === 'now'}
                onChange={(e) => modes.change(key, e.target.checked ? 'now' : 'off')}
              />
            ),
          )}
          {personal && (
            <>
              <SectionHeading
                level="card"
                title="Morning summary"
                description="One reminder for any open assignments and requests you can review. Items resolved before the reminder are left out."
                className="border-t border-rule pt-4"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Checkbox
                  label="Weekdays at"
                  checked={summary}
                  onChange={(e) => form.change('summary', e.target.checked)}
                />
                <TextInput
                  type="time"
                  aria-label="Summary time"
                  aria-invalid={timeError}
                  aria-describedby={timeError ? timeErrorId : undefined}
                  value={time}
                  onChange={(e) => form.change('time', e.target.value)}
                />
                {!offerDevice ? (
                  <span className="text-muted">{savedZone}</span>
                ) : (
                  <Select
                    aria-label="Summary time zone"
                    value={timezone}
                    onChange={(e) => form.change('timezone', e.target.value)}
                  >
                    <option value={savedZone}>{savedZone}</option>
                    <option value={deviceZone}>{deviceZone} (this device)</option>
                  </Select>
                )}
              </div>
              <ErrorLine id={timeErrorId}>
                {timeError && 'Choose a time for the weekday summary.'}
              </ErrorLine>
            </>
          )}
          <div className="flex flex-col gap-1 rounded-panel bg-panel p-3">
            <span className="text-fine text-muted">Preview</span>
            <p>There is an update in Datum · View in Needs attention →</p>
          </div>
          <EditConflicts
            conflicts={[...form.conflicts, ...modes.conflicts.map(String)]}
            labels={
              {
                ...Object.fromEntries(choices),
                enabled: 'Send notifications',
                first: 'Open issues for sink and routine retries',
                summary: 'Morning summary',
                time: 'Summary time',
                delivery: personal ? 'Send to / My account' : 'Send to / Channel',
                timezone: 'Summary time zone',
              } satisfies Record<keyof typeof form.values, string>
            }
            disabled={pending}
            reset={() => {
              form.resetConflicts();
              modes.resetConflicts();
            }}
            overwrite
          />
          {failed && (
            <ErrorLine>
              {isConflict(failed)
                ? failed.message
                : 'Check your account, connection and permissions.'}
            </ErrorLine>
          )}
          <Control
            variant="solid"
            className="self-start"
            disabled={!dest || timeError}
            onClick={submit}
          >
            Save preferences
          </Control>
        </>
      )}
    </>
  );
}
