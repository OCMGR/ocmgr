import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import { useConnections, useDiscoveredTargets } from '../api/queries.js';
import { useSession } from '../api/session.js';
import { isMessagingConnection, provider } from '../lib/messaging.js';
import { sameZone } from '../lib/since.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Field, Select, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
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
    mutationFn: async (body: Settings) =>
      unwrap(await api.PUT('/v1/attention-notifications', { body })),
    onSuccess: (value) => {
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
            key={target}
            target={target}
            saved={prefs.data.settings}
            onSave={(body) => save.mutate(body, { onSuccess: close })}
            failed={save.isError}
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
}: {
  target: Settings['target'];
  saved: Settings | null;
  onSave: (body: Settings) => void;
  failed: boolean;
}) {
  const personal = target === 'personal';
  const connections = useConnections();
  const services = connections.data?.connections.filter(isMessagingConnection) ?? [];
  const [chosen, setChosen] = useState(saved?.connection ?? '');
  const connection = chosen || services[0]?.id || '';
  const targets = useDiscoveredTargets(connection || undefined);
  const [dest, setDest] = useState(saved?.destination ?? '');
  const [events, setEvents] = useState<Settings['events']>(
    saved?.events ?? ['opened', 'reopened', 'assign', 'resolved', 'resolve'],
  );
  const [enabled, setEnabled] = useState(saved?.enabled ?? false);
  const [first, setFirst] = useState(saved?.first_failure ?? false);
  const [daily, setDaily] = useState<NonNullable<Settings['daily']>>(saved?.daily ?? []);
  const [summary, setSummary] = useState(saved?.summary ?? false);
  const savedTime = saved?.time ?? '09:00';
  const [time, setTime] = useState(savedTime);
  const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time);
  const timeError = personal && enabled && summary && !validTime;
  const timeErrorId = useId();
  const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const savedZone = saved?.timezone ?? deviceZone;
  // The saved zone stays until the reader picks another: they may be travelling.
  const [chosenZone, setChosenZone] = useState<string>();
  const offerDevice = !sameZone(savedZone, deviceZone);
  const timezone = offerDevice && chosenZone === deviceZone ? deviceZone : savedZone;
  const submit = () =>
    onSave({
      target,
      connection,
      destination: dest,
      enabled,
      events,
      daily: personal && summary ? daily : [],
      first_failure: !personal && first,
      summary,
      time: validTime ? time : savedTime,
      timezone,
    });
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
        onChange={(e) => setEnabled(e.target.checked)}
      />
      {!services.length ? (
        <p className="text-muted">Connect Slack or Microsoft Teams to get started.</p>
      ) : (
        <>
          <Field label="Send to">
            <Select
              value={connection}
              onChange={(e) => {
                setChosen(e.target.value);
                setDest('');
              }}
            >
              {services.map((c) => (
                <option value={c.id} key={c.id}>
                  {provider(c)} · {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={personal ? 'My account' : 'Channel'}>
            <Select value={dest} onChange={(e) => setDest(e.target.value)}>
              <option value="">Choose…</option>
              {targets.data?.targets
                .filter((t) => t.kind === (personal ? 'user' : 'channel') && t.selectable)
                .map((t) => (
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
                onChange={(e) => setFirst(e.target.value === 'first')}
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
          {(
            [
              ['opened', personal ? 'A request needs my input' : 'An issue opens'],
              ['reopened', 'An issue reopens'],
              ['assign', 'An issue is assigned'],
              ['claim', 'A teammate takes ownership'],
              ...(personal ? [['mention', 'A teammate asks me to review an issue'] as const] : []),
              ['comment', 'A teammate comments'],
              ['review', 'A teammate checks an update'],
              ['resolved', 'Updates recover automatically'],
              ['resolve', 'A teammate resolves an issue'],
            ] as const
          ).map(([key, label]) =>
            personal && (key === 'opened' || key === 'assign') ? (
              <Field key={key} label={label}>
                <Select
                  value={
                    events.includes(key) ? 'now' : summary && daily.includes(key) ? 'daily' : 'off'
                  }
                  onChange={(e) => {
                    const mode = e.target.value;
                    setEvents((prev) =>
                      mode === 'now'
                        ? [...prev.filter((k) => k !== key), key]
                        : prev.filter((k) => k !== key),
                    );
                    setDaily((prev) =>
                      mode === 'daily'
                        ? [...prev.filter((k) => k !== key), key]
                        : prev.filter((k) => k !== key),
                    );
                    if (mode === 'daily') setSummary(true);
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
                checked={events.includes(key)}
                onChange={(e) =>
                  setEvents(e.target.checked ? [...events, key] : events.filter((v) => v !== key))
                }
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
                  onChange={(e) => setSummary(e.target.checked)}
                />
                <TextInput
                  type="time"
                  aria-label="Summary time"
                  aria-invalid={timeError}
                  aria-describedby={timeError ? timeErrorId : undefined}
                  value={time}
                  onChange={(e) => setTime(e.target.value)}
                />
                {!offerDevice ? (
                  <span className="text-muted">{savedZone}</span>
                ) : (
                  <Select
                    aria-label="Summary time zone"
                    value={timezone}
                    onChange={(e) => setChosenZone(e.target.value)}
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
          {failed && <ErrorLine>Check your account, connection and permissions.</ErrorLine>}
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
