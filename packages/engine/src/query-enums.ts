import { Actor, ReviewStatus, SourceKind } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { z } from 'zod';

/** Runtime guards for enum-bound inputs. TypeScript types do not validate CLI,
 * HTTP or saved-filter values. Keep these before any database work, and derive
 * the accepted values from the domain/database definitions rather than casts. */
export const SourceFilterValidation = z.object({ source: SourceKind.optional() });
export const ReviewFilterValidation = z.object({ status: ReviewStatus.optional() });
export const ActorFilterValidation = z.object({
  actorType: Actor.shape.type.optional(),
  createdBy: Actor.shape.type.optional(),
});
export const DeliveryFilterValidation = z.object({
  // "held" is a pending delivery with a reconnect error, not a stored status.
  status: z.enum([...schema.DELIVERY_STATUSES, 'held']).optional(),
});
export const ConnectionUpdateValidation = z.object({
  status: z.enum(schema.CONNECTION_STATUSES).extract(['active', 'paused']).optional(),
});
