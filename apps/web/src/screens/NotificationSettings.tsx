import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { useConnections, useDiscoveredTargets } from '../api/queries.js';
import { useSession } from '../api/session.js';
import { isMessagingConnection, provider } from '../lib/messaging.js';
import { Overlay } from '../ui/Overlay.js';
import { Control } from '../ui/primitives.js';
import './attention.css';
import './outbox.css';

type Settings = NonNullable<Json200<'get_attention_preferences'>['settings']>;
export function NotificationSettings({ owner, close }: { owner: boolean; close: () => void }) {
  const [target, set] = useState<Settings['target']>('personal');
  const session = useSession().data;
  const enabled = session?.attentionAlerts;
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
  return (
    <Overlay side mobile="fullscreen" title="Needs attention notifications" onClose={close}>
      <div className="work-panel">
        {owner && (
          <div className="ob-tabs">
            <button
              type="button"
              aria-pressed={target === 'personal'}
              onClick={() => set('personal')}
            >
              My notifications
            </button>
            <button
              type="button"
              aria-pressed={target === 'workspace'}
              onClick={() => set('workspace')}
            >
              Workspace alerts
            </button>
          </div>
        )}
        {owner && target === 'workspace' && (
          <Link to="/destinations/webhooks" search={{ issues: true }} className="text-accent">
            Send shared issues to a webhook →
          </Link>
        )}
        {!enabled ? (
          <p>
            Slack and Teams notifications are disabled on this instance. You can still review issues
            and requests in Needs attention.
          </p>
        ) : prefs.data ? (
          <Preferences
            key={target}
            target={target}
            saved={prefs.data.settings}
            onSaved={(value) => {
              client.setQueryData(queryKey, value);
              close();
            }}
          />
        ) : (
          <p>{prefs.isError ? 'Unable to load preferences.' : 'Checking settings…'}</p>
        )}
      </div>
    </Overlay>
  );
}
function Preferences({
  target,
  saved,
  onSaved,
}: {
  target: Settings['target'];
  saved: Settings | null;
  onSaved: (value: Json200<'get_attention_preferences'>) => void;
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
  const [time, setTime] = useState(saved?.time ?? '09:00');
  const timezone = saved?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const save = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.PUT('/v1/attention-notifications', {
          body: {
            target,
            connection,
            destination: dest,
            enabled,
            events,
            daily: personal && summary ? daily : [],
            first_failure: !personal && first,
            summary,
            time,
            timezone,
          },
        }),
      ),
    onSuccess: onSaved,
  });
  return (
    <>
      <h2>{personal ? 'Private updates' : 'Team alerts'}</h2>
      <p>
        {personal
          ? 'Choose your own verified team account. Messages omit member details and comments.'
          : 'One channel alert per shared issue. Private requests stay with their reviewer.'}
      </p>
      <label>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        Send notifications
      </label>
      {!services.length ? (
        <p>Connect Slack or Microsoft Teams to get started.</p>
      ) : (
        <>
          <label>
            Send to
            <select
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
            </select>
          </label>
          <label>
            {personal ? 'My account' : 'Channel'}
            <select value={dest} onChange={(e) => setDest(e.target.value)}>
              <option value="">Choose…</option>
              {targets.data?.targets
                .filter((t) => t.kind === (personal ? 'user' : 'channel') && t.selectable)
                .map((t) => (
                  <option value={t.id} key={t.id}>
                    {t.name}
                  </option>
                ))}
            </select>
          </label>
          {!personal && (
            <label>
              Open issues for sink and routine retries
              <select
                value={first ? 'first' : 'final'}
                onChange={(e) => setFirst(e.target.value === 'first')}
              >
                <option value="final">After the last failed attempt</option>
                <option value="first">After the first failed attempt</option>
              </select>
            </label>
          )}
          <h3>Notify me when</h3>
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
          ).map(([key, label]) => (
            <label key={key} htmlFor={`alert-${key}`}>
              {personal && (key === 'opened' || key === 'assign') ? (
                <select
                  id={`alert-${key}`}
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
                </select>
              ) : (
                <input
                  type="checkbox"
                  id={`alert-${key}`}
                  checked={events.includes(key)}
                  onChange={(e) =>
                    setEvents(e.target.checked ? [...events, key] : events.filter((v) => v !== key))
                  }
                />
              )}
              {label}
            </label>
          ))}
          {personal && (
            <>
              <h3>Morning summary</h3>
              <p>
                One reminder for any open assignments and requests you can review. Items resolved
                before the reminder are left out.
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={summary}
                  onChange={(e) => setSummary(e.target.checked)}
                />
                Weekdays at{' '}
                <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
                {timezone}
              </label>
            </>
          )}
          <div className="bg-wash rounded-panel p-4">
            <small>Preview</small>
            <p>There is an update in Datum · View in Needs attention →</p>
          </div>
          {save.isError && <p role="alert">Check your account, connection and permissions.</p>}
          <Control disabled={!dest || save.isPending} onClick={() => save.mutate()}>
            Save preferences
          </Control>
        </>
      )}
    </>
  );
}
