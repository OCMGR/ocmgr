import type { ReactNode } from 'react';
import { ActionMenu, type MenuAction } from '../../ui/ActionMenu.js';
import { Tag } from '../../ui/primitives.js';
import { ResultDot } from '../../ui/StatusDot.js';
import {
  CellAnchor,
  Table,
  TableBody,
  TableHead,
  TableMessage,
  TableRow,
  Td,
  Th,
} from '../../ui/Table.js';
import { Tile } from '../../ui/Tile.js';
import { useWidth } from '../../ui/useWidth.js';

const GRANTS = { jwt_bearer: 'Agent sign-in', token_exchange: 'Gateway exchange' } as const;

export type AgentAccessRow = {
  id: string;
  name: string;
  /** The address or client ID, in mono under the name. */
  meta: ReactNode;
  grants: readonly (keyof typeof GRANTS)[];
  /** How many agents it signed in; `undefined` while that is not known. */
  agents: number | undefined;
  enabled: boolean;
  actions: readonly MenuAction[];
};

/** Trusted providers and gateway clients: what may sign an agent in, and how many it did. */
export function AgentAccessTable({
  label,
  first,
  rows,
  countsFailed,
  empty,
}: {
  label: string;
  first: string;
  rows: readonly AgentAccessRow[];
  countsFailed: boolean;
  /** What the table says with no rows. */
  empty: ReactNode;
}) {
  const [box, width] = useWidth();
  const narrow = width < 660;
  return (
    <div ref={box} className="contain-inline-size">
      <Table framed label={label}>
        <TableHead>
          <Th>{first}</Th>
          {!narrow && (
            <>
              <Th width="w-[216px]">Agents may use</Th>
              <Th width="w-16" align="right">
                Agents
              </Th>
              <Th width="w-[100px]">Status</Th>
            </>
          )}
          <Th width="w-16">
            <span className="sr-only">Actions</span>
          </Th>
        </TableHead>
        {rows.length === 0 ? (
          <TableMessage colSpan={narrow ? 2 : 5}>{empty}</TableMessage>
        ) : (
          <TableBody>
            {rows.map((row) => {
              const grants = row.grants.map((grant) => GRANTS[grant]);
              const count =
                row.agents === undefined ? (
                  <span title={countsFailed ? 'Agent counts unavailable' : 'Loading agent counts'}>
                    …
                  </span>
                ) : (
                  row.agents.toLocaleString()
                );
              const status = (
                <ResultDot
                  tone={row.enabled ? 'healthy' : 'quiet'}
                  className={narrow ? 'text-fine!' : ''}
                >
                  {row.enabled ? 'Enabled' : 'Disabled'}
                </ResultDot>
              );
              return (
                <TableRow key={row.id}>
                  <Td kind="anchor" className="py-2">
                    <CellAnchor
                      lead={<Tile name={row.name} />}
                      secondary={<span className="font-mono">{row.meta}</span>}
                      fold={
                        narrow && [
                          grants.join(', '),
                          <>
                            {count} {row.agents === 1 ? 'agent' : 'agents'}
                          </>,
                          status,
                        ]
                      }
                    >
                      {row.name}
                    </CellAnchor>
                  </Td>
                  {!narrow && (
                    <>
                      <Td wrap>
                        <span className="flex flex-wrap gap-1.5">
                          {grants.map((grant) => (
                            <Tag key={grant}>{grant}</Tag>
                          ))}
                        </span>
                      </Td>
                      <Td kind={row.agents ? 'figure' : 'meta'} align="right">
                        {count}
                      </Td>
                      <Td>{status}</Td>
                    </>
                  )}
                  <Td align="right" className="overflow-visible">
                    {row.actions.length > 0 && <ActionMenu name={row.name} items={row.actions} />}
                  </Td>
                </TableRow>
              );
            })}
          </TableBody>
        )}
      </Table>
    </div>
  );
}
