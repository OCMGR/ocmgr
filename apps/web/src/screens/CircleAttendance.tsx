import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { saveConnectionSettings } from '../api/edit.js';
import { useRecordConnectionSettings } from '../api/queries/connections.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Disclosure } from '../ui/Disclosure.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, Select, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';
import { Table, TableBody, TableHead, TableRow, Td, Th } from '../ui/Table.js';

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
  const record = useRecordConnectionSettings();
  const initial = Array.isArray(config.attendanceEvents)
    ? config.attendanceEvents.filter(pair)
    : [];

  const [choices, setChoices] = useState<EventChoice[]>([]);
  const [eventId, setEventId] = useState(initial[0]?.eventId ?? '');
  const initialMember = typeof config.headlessMemberId === 'string' ? config.headlessMemberId : '';
  const form = useEditForm(connectionId, { selected: initial, member: initialMember });
  const { selected } = form.values;
  // History stays after an event is deselected, so the picker cannot be the only way in.
  const [retained, setRetained] = useState(false);
  const [retainedEvent, setRetainedEvent] = useState('');
  const rosterEvent = retained ? retainedEvent.trim() : eventId;
  // Courses and the chat check read as this admin, so this form cannot move or clear it for them.
  const memberShared =
    Boolean(config.chatAccessCheck) ||
    (Array.isArray(config.courseIds) && config.courseIds.length > 0);
  const memberLocked = memberShared && Boolean(initialMember);
  const member = memberLocked ? initialMember : form.values.member;
  const memberNext = selected.length ? member : memberShared ? initialMember : '';
  const dirty = form.field('selected').dirty || memberNext !== initialMember;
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

      return saveConnectionSettings(
        client,
        connectionId,
        config,
        {
          attendanceEvents: selected,
          ...(memberNext === initialMember ? {} : { headlessMemberId: memberNext || null }),
        },
        {
          failure: 'Could not save attendance events. Refresh the connection and try again.',
          dependencies: selected.length
            ? ['headlessMemberId']
            : ['headlessMemberId', 'chatAccessCheck', 'courseIds'],
        },
      );
    },
    onSuccess: (updated) => {
      setChoices([]);
      record(updated, connectionId);
      form.clearSubmitted();
      if (memberNext !== initialMember) onScopeChange?.();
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
    <Disclosure
      title="Live-event attendance"
      meta="Optional"
      inset={false}
      className="rounded-sheet border border-rule px-4 py-2.5"
    >
      <SettingsLeaveGuard dirty={dirty} pending={pending} />
      <div className="mt-3 flex flex-col items-start gap-3">
        <p className="text-base text-muted">
          Select events here, then use Prepare webhook. In each Circle “Attended live event”
          workflow, select the same event in the “Which event?” selector. Datum limits accepted
          confirmations to your selection; it does not configure Circle. This collects future
          confirmations only, without attendance times.
        </p>
        {config.events === false && (
          <ErrorLine>Enable event import before collecting attendance.</ErrorLine>
        )}
        <Control disabled={pending} onClick={() => discover.mutate(1)}>
          Load events from Circle
        </Control>
        <ErrorLine>{discover.error?.message}</ErrorLine>
        {selected.length >= MAX_EVENTS && (
          <p role="status" className="text-fine text-muted">
            {MAX_EVENTS} events is the limit. Clear one to choose another.
          </p>
        )}
        {choices.map((event) => (
          <Checkbox
            key={event.eventId}
            label={
              <>
                {event.name} · {new Date(event.startsAt).toLocaleString()}
              </>
            }
            checked={selected.some((item) => item.eventId === event.eventId)}
            disabled={
              pending ||
              config.events === false ||
              (selected.length >= MAX_EVENTS &&
                !selected.some((item) => item.eventId === event.eventId))
            }
            onChange={({ target: { checked } }) =>
              form.change('selected', (current) =>
                checked
                  ? current.length < MAX_EVENTS
                    ? [...current, { eventId: event.eventId, spaceId: event.spaceId }]
                    : current
                  : current.filter((item) => item.eventId !== event.eventId),
              )
            }
          />
        ))}
        {selected
          .filter((item) => !choices.some((event) => event.eventId === item.eventId))
          .map((item) => (
            <p key={item.eventId} className="text-fine">
              Saved event {item.eventId}{' '}
              <Control
                disabled={pending}
                onClick={() =>
                  form.change('selected', (current) =>
                    current.filter((event) => event.eventId !== item.eventId),
                  )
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
          <Field
            className="w-full"
            label="Admin community member ID"
            hint="The admin who saves each Circle workflow. Circle sends a test delivery naming this member, and Datum refuses it from anyone else."
          >
            <TextInput
              value={member}
              inputMode="numeric"
              disabled={pending || memberLocked}
              onChange={(event) => form.change('member', event.target.value)}
            />
          </Field>
        )}
        <EditConflicts
          conflicts={form.conflicts}
          labels={{ member: 'Admin member ID', selected: 'Attendance events' }}
          disabled={pending}
          reset={form.resetConflicts}
          overwrite
        />
        <Control disabled={!dirty || pending} onClick={() => save.mutate()}>
          Save attendance events
        </Control>
        <ErrorLine>{save.error?.message}</ErrorLine>
        {save.isSuccess && (
          <p role="status">
            Attendance selection saved. Select the matching event in each Circle workflow, then save
            and activate it.
          </p>
        )}
        {(initial.length > 0 || eventId) && !retained && (
          <Field label="Attendance for">
            <Select
              value={eventId}
              disabled={roster.isPending}
              onChange={(event) => {
                setEventId(event.target.value);
                roster.reset();
              }}
            >
              <option value="">Select an event</option>
              <HeldOption value={eventId} choices={initial.map((e) => e.eventId)} />
              {initial.map((event) => (
                <option key={event.eventId} value={event.eventId}>
                  {choices.find((item) => item.eventId === event.eventId)?.name ??
                    `Saved event ${event.eventId}`}
                </option>
              ))}
            </Select>
          </Field>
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
          <Field
            className="w-full"
            label="Event ID"
            hint="Deselecting an event keeps the confirmations already collected for it."
          >
            <TextInput
              value={retainedEvent}
              inputMode="numeric"
              disabled={roster.isPending}
              onChange={(event) => {
                setRetainedEvent(event.target.value);
                roster.reset();
              }}
            />
          </Field>
        )}
        {(initial.length > 0 || retained) && (
          <>
            <Control
              disabled={!positiveId(rosterEvent) || roster.isPending}
              onClick={() => roster.mutate(undefined)}
            >
              Read attendance
            </Control>
            <ErrorLine>{roster.error?.message}</ErrorLine>
            {roster.data && (
              <>
                <p className="text-fine text-muted">
                  Observation time is when Datum received confirmation. Occurrence time and duration
                  are unavailable. Repeated joins do not add rows.
                </p>
                {roster.data.records.length === 0 ? (
                  <p>No attendance confirmations collected for this event.</p>
                ) : (
                  <Table framed label="Attendance confirmations">
                    <TableHead>
                      <Th>Member</Th>
                      <Th width="w-[45%]">Attendance observed</Th>
                    </TableHead>
                    <TableBody>
                      {roster.data.records.map((record) => (
                        <TableRow key={record.id} density="compact">
                          <Td wrap>
                            <a href={`/members/${record.memberId}`} className="hover:underline">
                              {record.name ?? 'View member'}
                            </a>
                          </Td>
                          <Td kind="meta" wrap>
                            {new Date(record.observedAt).toLocaleString()}
                          </Td>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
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
    </Disclosure>
  );
}
