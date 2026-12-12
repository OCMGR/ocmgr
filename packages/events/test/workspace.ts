import { seedWorkspace, type TestDatabase } from '../../db/test/harness.js';
import { recordEventsDeliverySince } from '../src/availability.js';

/** Existing retry/ownership fixtures model delivery that was already available. */
export async function seedDeliveryWorkspace(t: TestDatabase) {
  const id = await seedWorkspace(t.system);
  await t.db.tenant(id, (tx) => recordEventsDeliverySince(tx, new Date('2000-01-01T00:00:00Z')));
  return id;
}
