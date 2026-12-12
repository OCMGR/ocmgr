import { ColumnProposal, loadCatalogue, proposalFor } from '@ocmgr/connector-catalogue';
import { CsvColumnPlan, CsvUploadHeaders } from '@ocmgr/core';
import { z } from 'zod';

export const CsvMappingRequest = z.strictObject({
  file: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^/\\]+$/),
  headers: CsvUploadHeaders,
  rows: z
    .array(z.array(z.string().max(10000)).max(512))
    .max(20)
    .default([])
    .describe(
      'Optional sample rows in header order. Suggestions use headers, just as the browser does; values are not returned or saved.',
    ),
});
export const CsvMappingProposal = z.object({
  proposal: ColumnProposal,
  columns: z
    .array(CsvColumnPlan)
    .describe(
      'Review, then copy this into config.columns on create_connection or update_connection.',
    ),
  mappings: z
    .array(
      z.object({
        mapping: z.string(),
        stream: z.string(),
        fields: z.array(z.string()),
        keyFields: z.array(z.string()),
        timestampField: z.string().nullable(),
      }),
    )
    .describe('Available mappings, streams and target fields for editing the proposal.'),
});

/** Exactly the header proposal used by the browser's Suggested mapping. No rows are imported. */
export function proposeCsvMapping(
  raw: z.input<typeof CsvMappingRequest>,
): z.infer<typeof CsvMappingProposal> {
  const input = CsvMappingRequest.parse(raw);
  const mappings = [...loadCatalogue().byId.values()].filter(
    (m) => m.format === 'csv' && m.source_kind === 'csv',
  );
  const proposal = proposalFor(mappings, input.headers);
  return {
    proposal,
    columns:
      proposal.mapping && proposal.stream
        ? [
            {
              file: input.file,
              mapping: proposal.mapping,
              stream: proposal.stream,
              assignments: proposal.columns,
            },
          ]
        : [],
    mappings: mappings.flatMap((mapping) =>
      Object.entries(mapping.streams).map(([stream, value]) => ({
        mapping: mapping.id,
        stream,
        fields: Object.keys(value.columns),
        keyFields: value.kind === 'activity' ? value.actor_from : value.external_id.from,
        timestampField: value.kind === 'activity' ? (value.occurred_at ?? null) : null,
      })),
    ),
  };
}
