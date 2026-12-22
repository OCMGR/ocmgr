import { z } from 'zod';

export const CsvUploadFile = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\]+$/);
export const CsvUploadRow = z.array(z.string().max(100_000)).max(512);
export const CsvUploadHeaders = z.array(z.string().max(1000)).min(1).max(512);

export const ProposedColumn = z.object({
  header: z.string(),
  /** Catalogue column id, not an observation field: preserves transforms and joins. */
  field: z.string().nullable(),
  how: z.enum(['exact', 'synonym', 'fuzzy', 'unmapped']),
  score: z.number().min(0).max(1),
  edited: z.boolean().optional(),
});
export type ProposedColumn = z.infer<typeof ProposedColumn>;

export const CsvColumnPlan = z.object({
  file: z.string().min(1),
  mapping: z.string().min(1),
  stream: z.string().min(1),
  assignments: z.array(ProposedColumn).min(1),
});
export type CsvColumnPlan = z.infer<typeof CsvColumnPlan>;
