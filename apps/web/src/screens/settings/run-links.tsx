import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Json200, unwrap } from '../../api/client.js';
import { useSession } from '../../api/session.js';
import { dayMonthYear } from '../../lib/language.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control } from '../../ui/primitives.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import { StatusWord } from '../../ui/StatusWord.js';
import { Table, TableBody, TableHead, TableRow, Td, Th } from '../../ui/Table.js';
import { useToast } from '../../ui/Toast.js';
import { useWidth } from '../../ui/useWidth.js';
import { applyLinkDecision, runsKey } from '../run-link.js';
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
  const [box, width] = useWidth();
  const toast = useToast();
  const runs = runsKey(workspace);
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
      await applyLinkDecision(cache, workspace, saved);
      cache.setQueryData<Addresses>(
        queryKey,
        (old) => old && { addresses: old.addresses.map((r) => (r.id === saved.id ? saved : r)) },
      );
    },
    onError: (error) => toast({ message: message(error), tone: 'error' }),
    onSettled: () => cache.invalidateQueries({ queryKey: runs }),
  });
  if (!isOwner || (!list.isError && !list.data?.addresses.length)) return null;
  // The API lists allowed addresses first. Sort by name here, so a row stays
  // where it is when its state changes.
  const rows = [...(list.data?.addresses ?? [])].sort(
    (a, b) => a.address.localeCompare(b.address) || a.agent.localeCompare(b.agent),
  );
  const narrow = width < 560;
  return (
    <SettingsSection
      wide
      title="Run links"
      description="Your team can open a run where it happened. Each choice covers every run from that agent at that address until an owner changes it."
    >
      {list.isError && (
        <LoadError
          what={rows.length ? 'the latest run links' : 'run links'}
          onRetry={() => void list.refetch()}
        />
      )}
      {rows.length > 0 && (
        <div ref={box} className="contain-inline-size">
          <Table framed label="Run links">
            <TableHead>
              <Th>Address</Th>
              {!narrow && <Th width="w-[136px]">Last changed</Th>}
              <Th width="w-[92px]">Links</Th>
              <Th width="w-[140px]">
                <span className="sr-only">Actions</span>
              </Th>
            </TableHead>
            <TableBody>
              {rows.map((row) => {
                const host = row.address.replace('https://', '');
                const action = row.allowed ? 'Stop linking' : 'Allow links';
                const changed = dayMonthYear(row.decided_at);
                return (
                  <TableRow key={row.id}>
                    {/* The whole address shows: it is what an owner is trusting. */}
                    <Td kind="anchor" wrap>
                      <span className="block wrap-anywhere">{host}</span>
                      <span className="block text-fine font-normal text-muted">
                        {row.agent}
                        {narrow && ` · ${changed}`}
                      </span>
                    </Td>
                    {!narrow && <Td kind="meta">{changed}</Td>}
                    <Td>
                      <StatusWord family="delivery" state={row.allowed ? 'allowed' : 'off'} />
                    </Td>
                    <Td align="right">
                      <Control
                        // Two agents can share an address.
                        aria-label={`${action} to ${row.agent} at ${host}`}
                        disabled={change.isPending}
                        onClick={() => change.mutate({ id: row.id, allowed: !row.allowed })}
                      >
                        {action}
                      </Control>
                    </Td>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </SettingsSection>
  );
}
