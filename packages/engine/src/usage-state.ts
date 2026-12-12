import { z } from 'zod';

/** Shared policy shapes, independent of settings and usage readers. */
export const UsageCapEvents = z.number().int().min(0).max(2147483647).nullable();
export const UsageAlertFraction = z.number().gt(0).lte(1);
