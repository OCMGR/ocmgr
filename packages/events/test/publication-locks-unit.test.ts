import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { expect, it } from 'vitest';
import {
  adoptPublishOwner,
  claimAutomaticPublish,
  claimPublishBatch,
  markFailed,
  releasePublishOwner,
  releaseUnattemptedDrain,
  selectOwnedPublishDrain,
  selectPublishDrain,
} from '../src/log.js';

const id = randomUUID();
const owner = randomUUID();
const workspaceId = randomUUID();
const writers: [string, (tx: TenantTx) => Promise<unknown>][] = [
  ['claim', (tx) => claimAutomaticPublish(tx, id, owner)],
  ['batch claim', (tx) => claimPublishBatch(tx, [id], owner)],
  ['adoption', (tx) => adoptPublishOwner(tx, id, owner, randomUUID())],
  ['failure', (tx) => markFailed(tx, id, 'retry')],
  ['release', (tx) => releasePublishOwner(tx, id, owner)],
  ['drain release', (tx) => releaseUnattemptedDrain(tx, [id], owner)],
];
function capture() {
  const queries: string[] = [];
  const client = {
    query: async (query: { text: string }) => {
      queries.push(query.text.replace(/\s+/g, ' '));
      return { rows: [] };
    },
  } as unknown as pg.Pool;
  const tx = Object.assign(drizzle(client), { workspaceId }) as unknown as TenantTx;
  return { tx, queries };
}

it.each(writers)(
  '%s locks the body before updating narrow state with a fresh snapshot',
  async (_, write) => {
    const { tx, queries } = capture();
    await write(tx);
    expect(queries).toHaveLength(2);
    expect(queries[0]).toMatch(
      /select id from outbound_events.*workspace_id = .*id = any\(.*order by id for update/,
    );
    expect(queries[1]).toContain('update "outbound_publications"');
  },
);

it('drain selection reads narrow eligibility but locks only bodies before state', () => {
  const { tx } = capture();
  for (const selection of [selectPublishDrain(tx), selectOwnedPublishDrain(tx, owner)]) {
    const query = selection.toSQL().sql;
    expect(query).toContain('from "outbound_publications"');
    expect(query).toContain('inner join "outbound_events"');
    expect(query).toContain('for update of "outbound_events"');
    expect(query).not.toContain('for update of "outbound_publications"');
  }
  expect(selectPublishDrain(tx).toSQL().sql).toContain('skip locked');
});
