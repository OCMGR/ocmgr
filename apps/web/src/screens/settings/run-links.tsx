import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Json200, unwrap } from '../../api/client.js';
import { useSession } from '../../api/session.js';
import { dayMonthYear } from '../../lib/language.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control, Panel } from '../../ui/primitives.js';
import { StatusWord } from '../../ui/StatusWord.js';
import { useToast } from '../../ui/Toast.js';
import { message } from './shared.js';

type Addresses = Json200<'list_run_link_addresses'>;

/**
 * The agent addresses an owner allowed or declined for run links. Decisions
 * outlast the runs that prompted them, so this is where an owner reverses one
 * when no run is left to open. A new address is only ever asked about on a
 * run, so with no decision there is nothing to do here and nothing to show.
 */
export function RunLinks({ isOwner }: { isOwner: boolean }) {
  const session = useSession().data;
  const workspace = session?.activeWorkspaceId;
  const cache = useQueryClient();
  const toast = useToast();
  // Under the runs' own key, so a decision made on either screen refreshes both.
  const runs = ['attention', workspace, 'run'];
  const queryKey = [...runs, 'addresses'];
  const list = useQuery({
    queryKey,
    enabled: isOwner && session?.workflows === true,
    queryFn: async () => unwrap(await api.GET('/v1/run-link-addresses')),
  });
  const change = useMutation({
    mutationFn: async ({ id, allowed }: { id: string; allowed: boolean }) =>
      unwrap(
        await api.PATCH('/v1/run-link-addresses/{id}', {
          params: { path: { id } },
          body: { allowed },
        }),
      ),
    // Show the saved choice even if the refresh below fails.
    onSuccess: async (saved) => {
      // A read that began before the save still holds the old choice.
      await cache.cancelQueries({ queryKey: runs });
      cache.setQueryData<Addresses>(
        queryKey,
        (old) => old && { addresses: old.addresses.map((r) => (r.id === saved.id ? saved : r)) },
      );
    },
    onError: (error) => toast({ message: message(error) }),
    onSettled: () => cache.invalidateQueries({ queryKey: runs }),
  });
  if (!isOwner || (!list.isError && !list.data?.addresses.length)) return null;
  // The API lists allowed addresses first. Sort by name here, so a row stays
  // where it is when its state changes.
  const rows = [...(list.data?.addresses ?? [])].sort(
    (a, b) => a.address.localeCompare(b.address) || a.agent.localeCompare(b.agent),
  );
  return (
    <section aria-labelledby="run-links" className="flex flex-col gap-5 border-t border-rule pt-7">
      <div className="flex flex-col gap-1">
        <h3 id="run-links" className="text-section font-semibold text-ink">
          Run links
        </h3>
        <p className="text-base leading-5 text-muted">
          Your team can open a run where it happened. Each choice covers every run from that agent
          at that address until an owner changes it.
        </p>
      </div>
      {list.isError && (
        <LoadError
          what={rows.length ? 'the latest run links' : 'run links'}
          onRetry={() => void list.refetch()}
        />
      )}
      {rows.length > 0 && (
        <Panel className="overflow-hidden">
          <div className="settings-table-row settings-table-head hidden bg-panel text-fine text-muted md:grid">
            <span>Address</span>
            <span>Last changed</span>
            <span>Links</span>
            <span />
          </div>
          {rows.map((row) => {
            const host = row.address.replace('https://', '');
            const action = row.allowed ? 'Stop linking' : 'Allow links';
            return (
              <div key={row.id} className="settings-table-row border-rule border-b last:border-b-0">
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="break-all text-row font-medium text-ink">{host}</span>
                  <span className="text-fine text-muted">{row.agent}</span>
                </span>
                <span className="text-cell text-ink">{dayMonthYear(row.decided_at)}</span>
                <StatusWord family="delivery" state={row.allowed ? 'allowed' : 'off'} />
                <Control
                  className="justify-self-end whitespace-nowrap"
                  // Two agents can share an address.
                  aria-label={`${action} to ${row.agent} at ${host}`}
                  disabled={change.isPending}
                  onClick={() => change.mutate({ id: row.id, allowed: !row.allowed })}
                >
                  {action}
                </Control>
              </div>
            );
          })}
        </Panel>
      )}
    </section>
  );
}
