import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { Control } from '../ui/primitives.js';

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
        <label className="w-full text-base">
          Luma event ID
          <input
            value={eventId}
            maxLength={256}
            required
            disabled={check.isPending}
            onChange={(event) => {
              setEventId(event.target.value);
              check.reset();
            }}
            className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
          />
        </label>
        <label className="text-base">
          Rows per page
          <input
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
            className="mt-2 block w-24 rounded-control border border-input-rule bg-ground px-3 py-2"
          />
        </label>
        <Control type="submit" disabled={!eventId.trim() || !validPageSize || check.isPending}>
          {check.isPending ? 'Reading…' : 'Read guest status'}
        </Control>
      </form>
      {check.error && <p role="alert">{check.error.message}</p>}
      {check.data && (
        <>
          <p role="status" className="text-base">
            Page {check.data.page} · Read at {check.data.observedAt}
          </p>
          {check.data.guests.length === 0 ? (
            <p className="text-base">No answered registrations on this page.</p>
          ) : (
            <div className="w-full overflow-x-auto">
              <table className="w-full text-left text-fine">
                <caption className="sr-only">Current guest status for {check.data.eventId}</caption>
                <thead>
                  <tr>
                    {['Guest ID', 'Status', 'Registered', 'Checked in', 'Join link clicked'].map(
                      (heading) => (
                        <th key={heading} scope="col" className="p-2">
                          {heading}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {check.data.guests.map((guest) => (
                    <tr key={guest.guestId}>
                      <td className="p-2 font-mono">{guest.guestId}</td>
                      <td className="p-2">{guest.status}</td>
                      <td className="p-2">{guest.registeredAt ?? '—'}</td>
                      <td className="p-2">{guest.checkedInAt ?? 'Not checked in'}</td>
                      <td className="p-2">{guest.joinedAt ?? 'Not clicked'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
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
