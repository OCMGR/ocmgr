import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { saveOutcome, saveOutcomeInput } from '../../src/outcomes.js';

// Two groups with no action: no workflow is needed to split people.
export const seedOutcomeTest = async (tx: TenantTx, groups: object[] = [{}, {}]) => {
  const plan = await saveOutcome(
    tx,
    saveOutcomeInput.parse({
      name: 'Welcome',
      state: 'draft',
      request_key: randomUUID(),
      definition: { start: 'activity', startActivity: 'post', goal: 'contribution', hours: 24 },
    }),
  );
  await tx.execute(sql`update outcome_plans set state='active',since=now()-interval '9 days',
      definition=definition||${JSON.stringify({ groups, change: 20, people: 40 })}::jsonb where id=${plan.id}`);
  return plan.id;
};
