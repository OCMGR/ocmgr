import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { Table, TableBody, TableHead, TableRow, Td, Th } from '../ui/Table.js';

type Guest = {
  guestId: string;
  status: string;
  registeredAt: string | null;
  checkedInAt: string | null;
  joinedAt: string | null;
};
type Roster = {
  eventId: string;
  observedAt: string;
  guests: Guest[];
  nextCursor: string | null;
};

/** A bounded, explicit provider read; never changes imported history or guest state. */
export function LumaRoster({ connectionId }: { connectionId: string }) {
  const [eventId, setEventId] = useState('');
  const [pageSize, setPageSize] = useState('50');
  const validPageSize = /^\d+$/.test(pageSize) && Number(pageSize) >= 1 && Number(pageSize) <= 100;
  const check = useMutation({
    mutationFn: async ({ cursor, page, size }: { cursor?: string; page: number; size: number }) => {
      try {
        const id = eventId.trim();
        const result = await unwrap(
          await api.GET('/v1/connections/{id}/discover', {
            headers: { 'X-OCMGR-Evaluation-Intent': 'evaluate' },
            params: {
              path: { id: connectionId },
              query: { resource_id: id, page_size: size, ...(cursor ? { cursor } : {}) },
            },
          }),
        );
        const roster = result.details.roster as Roster | undefined;
        if (result.ok === false || roster?.eventId !== id || !Array.isArray(roster.guests))
          throw new Error('Roster unavailable');
        // Only the documented roster fields enter the mutation cache or the screen.
        return {
          eventId: roster.eventId,
          observedAt: roster.observedAt,
          nextCursor: roster.nextCursor,
          page,
          pageSize: size,
          guests: roster.guests.map((guest) => ({
            guestId: guest.guestId,
            status: guest.status,
            registeredAt: guest.registeredAt,
            checkedInAt: guest.checkedInAt,
            joinedAt: guest.joinedAt,
          })),
        };
      } catch {
        throw new Error(
          'Could not read guest status. Check the event ID and this calendar’s access, then try again.',
        );
      }
    },
  });
  return (
    <section aria-label="Luma current guest status" className="flex flex-col items-start gap-3">
      <h3 className="text-title font-semibold text-ink">Current guest status</h3>
      <p className="text-fine text-muted">
        Read directly from Luma. This does not change imported history.
      </p>
      <form
        className="flex w-full flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (eventId.trim() && validPageSize && !check.isPending)
            check.mutate({ page: 1, size: Number(pageSize) });
        }}
      >
        <Field label="Luma event ID" className="w-full">
          <TextInput
            value={eventId}
            maxLength={256}
            required
            disabled={check.isPending}
            onChange={(event) => {
              setEventId(event.target.value);
              check.reset();
            }}
          />
        </Field>
        <Field label="Rows per page">
          <TextInput
            type="number"
            min={1}
            max={100}
            step={1}
            required
            value={pageSize}
            disabled={check.isPending}
            onChange={(event) => {
              setPageSize(event.target.value);
              check.reset();
            }}
            className="w-24"
          />
        </Field>
        <Control type="submit" disabled={!eventId.trim() || !validPageSize || check.isPending}>
          {check.isPending ? 'Reading…' : 'Read guest status'}
        </Control>
      </form>
      <ErrorLine>{check.error?.message}</ErrorLine>
      {check.data && (
        <>
          <p role="status" className="text-base">
            Page {check.data.page} · Read at {check.data.observedAt}
          </p>
          {check.data.guests.length === 0 ? (
            <p className="text-base">No answered registrations on this page.</p>
          ) : (
            <Table
              framed
              columns="content"
              label={`Current guest status for ${check.data.eventId}`}
              frameClassName="w-full"
            >
              <TableHead>
                {['Guest ID', 'Status', 'Registered', 'Checked in', 'Join link clicked'].map(
                  (heading) => (
                    <Th key={heading}>{heading}</Th>
                  ),
                )}
              </TableHead>
              <TableBody>
                {check.data.guests.map((guest) => (
                  <TableRow key={guest.guestId} density="compact">
                    <Td className="font-mono text-fine">{guest.guestId}</Td>
                    <Td>{guest.status}</Td>
                    <Td kind="meta">{guest.registeredAt ?? '—'}</Td>
                    <Td kind="meta">{guest.checkedInAt ?? 'Not checked in'}</Td>
                    <Td kind="meta">{guest.joinedAt ?? 'Not clicked'}</Td>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <p className="text-fine text-muted">
            Unanswered invitations are omitted. Each page is a separate read. A join-link click does
            not prove attendance.
          </p>
          {check.data.nextCursor && (
            <Control
              disabled={check.isPending}
              onClick={() => {
                if (check.data?.nextCursor)
                  check.mutate({
                    cursor: check.data.nextCursor,
                    page: check.data.page + 1,
                    size: check.data.pageSize,
                  });
              }}
            >
              Next page
            </Control>
          )}
        </>
      )}
    </section>
  );
}
