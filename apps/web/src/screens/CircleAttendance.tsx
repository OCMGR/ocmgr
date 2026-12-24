import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

const MAX_EVENTS = 25;
type EventPair = { eventId: string; spaceId: string };
type EventChoice = EventPair & { name: string; startsAt: string };
const positiveId = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
const pair = (value: unknown): value is EventPair =>
  typeof value === 'object' &&
  value !== null &&
  'eventId' in value &&
  'spaceId' in value &&
  positiveId(value.eventId) &&
  positiveId(value.spaceId);

/** Event selection uses provider discovery; the only copied ID is the admin Circle's setup probe names. No credentials in this form. */
export function CircleAttendance({
  connectionId,
  config,
  onScopeChange,
}: {
  connectionId: string;
  config: Record<string, unknown>;
  onScopeChange?: () => void;
}) {
  const client = useQueryClient();
  const initial = Array.isArray(config.attendanceEvents)
    ? config.attendanceEvents.filter(pair)
    : [];
  const [selected, setSelected] = useState<EventPair[]>(initial);
  const [choices, setChoices] = useState<EventChoice[]>([]);
  const [eventId, setEventId] = useState(initial[0]?.eventId ?? '');
  const initialMember = typeof config.headlessMemberId === 'string' ? config.headlessMemberId : '';
  const [member, setMember] = useState(initialMember);
  // History stays after an event is deselected, so the picker cannot be the only way in.
  const [retained, setRetained] = useState(false);
  const [retainedEvent, setRetainedEvent] = useState('');
  const rosterEvent = retained ? retainedEvent.trim() : eventId;
  // Courses and the chat check read as this admin, so this form cannot move or clear it for them.
  const memberShared =
    Boolean(config.chatAccessCheck) ||
    (Array.isArray(config.courseIds) && config.courseIds.length > 0);
  const memberNext = selected.length ? member : memberShared ? initialMember : '';
  const dirty =
    JSON.stringify(selected) !== JSON.stringify(initial) || memberNext !== initialMember;
  const discover = useMutation({
    mutationFn: async (page: number) => {
      try {
        const result = await unwrap(
          await api.GET('/v1/connections/{id}/discover', {
            headers: { 'X-OCMGR-Evaluation-Intent': 'evaluate' },
            params: {
              path: { id: connectionId },
              query: { resource_id: 'attendance-events', page },
            },
          }),
        );
        const events = result.details.events;
        if (result.ok === false || !Array.isArray(events)) throw new Error('Unavailable');
        const projected: EventChoice[] = events.map((raw: unknown) => {
          if (
            !pair(raw) ||
            !('name' in raw) ||
            typeof raw.name !== 'string' ||
            !('startsAt' in raw) ||
            typeof raw.startsAt !== 'string'
          )
            throw new Error('Invalid event');
          return {
            eventId: raw.eventId,
            spaceId: raw.spaceId,
            name: raw.name,
            startsAt: raw.startsAt,
          };
        });
        return {
          events: projected,
          nextPage: typeof result.details.nextPage === 'number' ? result.details.nextPage : null,
        };
      } catch {
        throw new Error('Could not load Circle events. Verify this connection and try again.');
      }
    },
    onSuccess: (data) =>
      setChoices((old) => [
        ...new Map([...old, ...data.events].map((event) => [event.eventId, event])).values(),
      ]),
  });
  const save = useMutation({
    mutationFn: async () => {
      if (selected.length && !positiveId(member))
        throw new Error('Enter the numeric community member ID of the admin saving the workflows.');
      try {
        await unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: connectionId } },
            body: {
              config: {
                attendanceEvents: selected,
                ...(memberNext === initialMember ? {} : { headlessMemberId: memberNext || null }),
              },
            },
          }),
        );
      } catch {
        throw new Error('Could not save attendance events. Refresh the connection and try again.');
      }
    },
    onSuccess: () => {
      if (memberNext !== initialMember) onScopeChange?.();
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
    },
  });
  const roster = useMutation({
    mutationFn: async (cursor?: string) => {
      try {
        return await unwrap(
          await api.GET('/v1/event-attendance', {
            params: {
              query: {
                connection: connectionId,
                event_id: rosterEvent,
                ...(cursor ? { cursor } : {}),
              },
            },
          }),
        );
      } catch {
        throw new Error('Could not read attendance. Try again.');
      }
    },
  });
  const pending = save.isPending || discover.isPending;
  return (
    <details className="rounded-control border border-rule p-4">
      <summary className="cursor-pointer text-base font-semibold">
        Live-event attendance (optional)
      </summary>
      <SettingsLeaveGuard dirty={dirty} pending={pending} />
      <div className="mt-3 flex flex-col items-start gap-3">
        <p className="text-base text-muted">
          Select events here, then use Prepare webhook. In each Circle “Attended live event”
          workflow, select the same event in the “Which event?” selector. Datum limits accepted
          confirmations to your selection; it does not configure Circle. This collects future
          confirmations only, without attendance times.
        </p>
        {config.events === false && (
          <p role="alert">Enable event import before collecting attendance.</p>
        )}
        <Control disabled={pending} onClick={() => discover.mutate(1)}>
          Load events from Circle
        </Control>
        {discover.error && <p role="alert">{discover.error.message}</p>}
        {selected.length >= MAX_EVENTS && (
          <p role="status" className="text-fine text-muted">
            {MAX_EVENTS} events is the limit. Clear one to choose another.
          </p>
        )}
        {choices.map((event) => (
          <label key={event.eventId} className="flex gap-2 text-base">
            <input
              type="checkbox"
              checked={selected.some((item) => item.eventId === event.eventId)}
              disabled={
                pending ||
                config.events === false ||
                (selected.length >= MAX_EVENTS &&
                  !selected.some((item) => item.eventId === event.eventId))
              }
              onChange={(change) =>
                setSelected((old) =>
                  change.target.checked
                    ? old.length < MAX_EVENTS
                      ? [...old, { eventId: event.eventId, spaceId: event.spaceId }]
                      : old
                    : old.filter((item) => item.eventId !== event.eventId),
                )
              }
            />
            {event.name} · {new Date(event.startsAt).toLocaleString()}
          </label>
        ))}
        {selected
          .filter((item) => !choices.some((event) => event.eventId === item.eventId))
          .map((item) => (
            <p key={item.eventId} className="text-fine">
              Saved event {item.eventId}{' '}
              <Control
                disabled={pending}
                onClick={() =>
                  setSelected((old) => old.filter((event) => event.eventId !== item.eventId))
                }
              >
                Remove
              </Control>
            </p>
          ))}
        {discover.data?.nextPage && (
          <Control
            disabled={pending}
            onClick={() => {
              if (discover.data?.nextPage) discover.mutate(discover.data.nextPage);
            }}
          >
            Load more events
          </Control>
        )}
        {selected.length > 0 && (
          <label className="w-full text-base">
            Admin community member ID
            <input
              value={member}
              inputMode="numeric"
              disabled={pending || (memberShared && Boolean(initialMember))}
              onChange={(event) => setMember(event.target.value)}
              className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
            />
            <span className="mt-1 block text-fine text-muted">
              The admin who saves each Circle workflow. Circle sends a test delivery naming this
              member, and Datum refuses it from anyone else.
            </span>
          </label>
        )}
        <Control disabled={!dirty || pending} onClick={() => save.mutate()}>
          Save attendance events
        </Control>
        {save.error && <p role="alert">{save.error.message}</p>}
        {save.isSuccess && (
          <p role="status">
            Attendance selection saved. Select the matching event in each Circle workflow, then save
            and activate it.
          </p>
        )}
        {initial.length > 0 && !retained && (
          <label className="text-base">
            Attendance for{' '}
            <select
              value={eventId}
              disabled={roster.isPending}
              onChange={(event) => {
                setEventId(event.target.value);
                roster.reset();
              }}
            >
              <option value="">Select an event</option>
              {initial.map((event) => (
                <option key={event.eventId} value={event.eventId}>
                  {choices.find((item) => item.eventId === event.eventId)?.name ??
                    `Saved event ${event.eventId}`}
                </option>
              ))}
            </select>
          </label>
        )}
        <Control
          disabled={roster.isPending}
          onClick={() => {
            setRetained((value) => !value);
            roster.reset();
          }}
        >
          {retained ? 'Back to selected events' : 'Read a deselected event'}
        </Control>
        {retained && (
          <label className="w-full text-base">
            Event ID
            <input
              value={retainedEvent}
              inputMode="numeric"
              disabled={roster.isPending}
              onChange={(event) => {
                setRetainedEvent(event.target.value);
                roster.reset();
              }}
              className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
            />
            <span className="mt-1 block text-fine text-muted">
              Deselecting an event keeps the confirmations already collected for it.
            </span>
          </label>
        )}
        {(initial.length > 0 || retained) && (
          <>
            <Control
              disabled={!positiveId(rosterEvent) || roster.isPending}
              onClick={() => roster.mutate(undefined)}
            >
              Read attendance
            </Control>
            {roster.error && <p role="alert">{roster.error.message}</p>}
            {roster.data && (
              <>
                <p className="text-fine text-muted">
                  Observation time is when Datum received confirmation. Occurrence time and duration
                  are unavailable. Repeated joins do not add rows.
                </p>
                {roster.data.records.length === 0 ? (
                  <p>No attendance confirmations collected for this event.</p>
                ) : (
                  <table className="w-full text-left text-fine">
                    <thead>
                      <tr>
                        <th>Member</th>
                        <th>Attendance observed</th>
                      </tr>
                    </thead>
                    <tbody>
                      {roster.data.records.map((record) => (
                        <tr key={record.id}>
                          <td>
                            <a href={`/members/${record.memberId}`}>
                              {record.name ?? 'View member'}
                            </a>
                          </td>
                          <td>{new Date(record.observedAt).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {roster.data.nextCursor && (
                  <Control
                    disabled={roster.isPending}
                    onClick={() => {
                      if (roster.data?.nextCursor) roster.mutate(roster.data.nextCursor);
                    }}
                  >
                    Next page
                  </Control>
                )}
              </>
            )}
          </>
        )}
      </div>
    </details>
  );
}
