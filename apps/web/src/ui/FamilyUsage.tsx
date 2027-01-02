import { useUsage } from '../api/queries/workspace.js';
import { useSession } from '../api/session.js';
import { WorkspaceAvatar } from './WorkspaceAvatar.js';

const monthName = new Intl.DateTimeFormat('en-GB', { month: 'long', timeZone: 'UTC' });
const count = (value: number) => value.toLocaleString('en-GB');

/** Family totals are returned by the server; this table never requests another tenant. */
export function FamilyUsage() {
  const usage = useUsage();
  const session = useSession();
  const family = usage.data?.family;
  if (!family) return null;
  const month = usage.data?.months[0]?.month;
  return (
    <section className="flex flex-col gap-3" aria-label="Usage by workspace">
      <div className="flex items-baseline gap-1.5">
        <h3 className="text-base font-semibold text-ink">Usage by workspace</h3>
        {month && (
          <span className="text-fine text-muted">
            {monthName.format(new Date(`${month}-01T00:00:00Z`))}
          </span>
        )}
      </div>
      <div className="overflow-x-auto rounded-sheet ring-1 ring-inset ring-rule">
        <table aria-label="Usage by workspace" className="block w-full min-w-[440px] text-left">
          <thead className="block bg-panel text-fine font-normal text-muted">
            <tr className="flex h-thead items-center gap-2.5 border-b border-rule px-4">
              <th scope="col" className="min-w-0 grow text-left font-normal">
                Workspace
              </th>
              <th scope="col" className="w-[120px] shrink-0 text-right font-normal">
                Events in
              </th>
              <th scope="col" className="w-[120px] shrink-0 text-right font-normal">
                Events out
              </th>
            </tr>
          </thead>
          <tbody className="block">
            {family.workspaces.map((workspace) => (
              <tr
                key={workspace.id}
                className="flex h-row-compact items-center gap-2.5 border-b border-rule px-4 last:border-0"
              >
                <th scope="row" className="min-w-0 grow text-left font-normal">
                  <div className="flex items-center gap-2.5">
                    {/* A workspace the person is not in has no logo they may read. */}
                    <WorkspaceAvatar
                      workspace={
                        session.data?.workspaces?.find((w) => w.id === workspace.id) ?? workspace
                      }
                      size={16}
                    />
                    <span className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-row font-medium text-ink">{workspace.name}</span>
                      <span className="text-fine text-muted">
                        {workspace.current && 'This workspace'}
                      </span>
                    </span>
                  </div>
                </th>
                <td className="w-[120px] shrink-0 text-right text-row font-semibold text-ink tabular-nums">
                  {count(workspace.eventsIn)}
                </td>
                <td className="w-[120px] shrink-0 text-right text-cell text-muted tabular-nums">
                  {count(workspace.eventsOut)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
