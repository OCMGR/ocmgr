import { maskEmailValues } from '@ocmgr/core';
import { z } from 'zod';

const id = z.uuid().optional();
const count = z.number().int().nonnegative().optional();
const flag = z.boolean().optional();
const erased = z.object({
  member_id: id,
  audit_id: id,
  observations: count,
  activities: count,
  tags: count,
  segments: count,
  custom_fields: count,
});

// Compatibility writes can return an existing tag description, segment name
// or missing-contact list. Keep only the documented machine receipts here.
const receipt = z.object({
  status: z.enum(['accepted', 'success']).optional(),
  success: flag,
  id,
  data: z.object({ id: z.string().regex(/^s_[0-9a-f-]{36}$/i) }).optional(),
  inbound_event_id: id,
  duplicate: flag,
  ingestRunId: id,
  memberId: id,
  identityId: id,
  identityCreated: flag,
  observationsWritten: count,
  attributesWritten: count,
  activityId: id,
  activityCreated: flag,
  segment_id: id,
  added: count,
  already_present: count,
  members: z.union([z.array(erased), z.number().int().nonnegative()]).optional(),
});

/** Preserve successful write receipts without forwarding graph text to the agent. */
export async function privateCompatWrite(
  response: Response,
  mode: 'masked' | 'pseudonymous',
  v2: boolean,
): Promise<Response> {
  const body = await response.json();
  let projected: unknown;
  if (mode === 'masked') {
    projected = maskEmailValues(body);
  } else {
    const parsed = receipt.safeParse(body);
    projected = parsed.success ? parsed.data : v2 ? { success: true } : { status: 'success' };
  }
  const headers = new Headers(response.headers);
  return Response.json(projected, { status: response.status, headers });
}
