import { type ColumnProposal, Mapping } from '@ocmgr/connector-catalogue/browser';
import { parse as parseYaml } from 'yaml';

// Use every shipped CSV mapping, validated by the same schema as the server.
const documents = import.meta.glob('../../../packages/connectors/catalogue/*.yaml', {
  query: '?raw',
  import: 'default',
  eager: true,
});
export function csvMappingsFrom(documents: Record<string, unknown>): Mapping[] {
  return Object.values(documents).flatMap((document) => {
    try {
      const result = Mapping.safeParse(parseYaml(document as string));
      return result.success && result.data.format === 'csv' && result.data.source_kind === 'csv'
        ? [result.data]
        : [];
    } catch {
      return [];
    }
  });
}
export const csvMappings = csvMappingsFrom(documents);

/** Single-quote shell arguments, including literal quotes, $() and backticks. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
export function importCommands(path: string, proposal: ColumnProposal, segment?: string): string[] {
  if (!proposal.mapping || !proposal.stream) return [];
  const file = path.split(/[\\/]/).at(-1) ?? path;
  const config = {
    path,
    columns: [
      { file, mapping: proposal.mapping, stream: proposal.stream, assignments: proposal.columns },
    ],
  };
  return [
    `ocmgr connection create --kind csv --config ${shellQuote(JSON.stringify(config))} --json`,
    'ocmgr connection show CONNECTION_ID --json',
    'ocmgr connection verify CONNECTION_ID --json',
    'ocmgr ingest CONNECTION_ID --dry-run --json',
    'ocmgr ingest CONNECTION_ID --json',
    ...(segment === undefined
      ? []
      : [
          `ocmgr segments add ${shellQuote(segment)} --connection CONNECTION_ID --json`,
          `ocmgr segments status ${shellQuote(segment)} --json`,
        ]),
  ];
}
