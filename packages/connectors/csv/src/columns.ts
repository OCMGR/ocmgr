/** Acceptance freezes header assignments. Runtime reads only this saved plan. */
import { basename } from 'node:path';
import {
  type Catalogue,
  type ColumnProposal,
  type HeaderPlan,
  loadCatalogue,
  type Mapping,
  mappingById,
  planHeaders,
  proposalFor,
  type StreamMapping,
} from '@ocmgr/connector-catalogue';
import { CsvConfig, serverPath } from './config.js';
import { boundedHeaders, filesUnder, readHeader } from './read.js';

export async function prepareCsvConfig(
  config: CsvConfig,
  catalogue?: Catalogue,
): Promise<CsvConfig> {
  const available = catalogue ?? loadCatalogue(config.catalogueDir);
  if (config.mapping && config.mapping !== 'auto') {
    const mapping = mappingById(config.mapping, available);
    if (mapping.format !== 'csv' || mapping.source_kind !== 'csv')
      throw new Error('CSV sources require a CSV mapping.');
    if (config.stream && !mapping.streams[config.stream])
      throw new Error(`Unknown stream ${config.stream}.`);
  }
  if (config.browserUpload === true && !config.path) {
    // Nothing on disk to propose from: the browser proposes, and the plan it
    // accepted is checked against each uploaded file's header row.
    if (config.mapping === 'auto')
      throw new Error(
        'A browser-upload source cannot use mapping: auto. Accept a columns plan instead.',
      );
    validateCsvPlans(config, catalogue ?? loadCatalogue(config.catalogueDir));
    return config;
  }
  if (config.mapping !== 'auto' && config.columns === undefined) return config;
  if (config.mapping === 'auto' && config.stream !== undefined)
    throw new Error(
      'Auto selects each file stream; remove stream or provide an explicit columns plan.',
    );
  const cat = catalogue ?? loadCatalogue(config.catalogueDir);
  const files = await filesUnder(serverPath(config));
  if (!files.length) throw new Error('No CSV files to map.');
  assertAcceptedFiles(config, files);
  if (config.mapping === 'auto' && config.columns !== undefined)
    throw new Error('Choose mapping: auto for a new proposal, or remove it to use edited columns.');
  const columns: NonNullable<CsvConfig['columns']> = [];
  for (const file of files) {
    const headers = await readHeader(file, config);
    if (!headers) throw new Error(`${basename(file)} has no header row.`);
    if (config.mapping !== 'auto') {
      savedPlan(config, file, headers, cat);
      continue;
    }
    const proposal = proposalFor(cat.byId.values(), headers);
    if (!proposal.mapping || !proposal.stream)
      throw new Error(
        `${basename(file)}: ${proposal.hint} Headers: ${boundedHeaders(headers).join(', ')}`,
      );
    const accepted = {
      file: basename(file),
      mapping: proposal.mapping,
      stream: proposal.stream,
      assignments: proposal.columns,
    };
    columns.push(accepted);
    savedPlan({ ...config, columns: [accepted] }, file, headers, cat);
  }
  if (config.mapping !== 'auto') return config;
  // The sentinel never reaches storage. Saved per-file choices own subsequent reads.
  return CsvConfig.parse({ ...config, mapping: undefined, stream: undefined, columns });
}

export function savedPlan(
  config: CsvConfig,
  file: string,
  headers: readonly string[],
  catalogue: Catalogue,
): {
  mapping: Mapping;
  streamName: string;
  stream: StreamMapping;
  plan: HeaderPlan;
  detected: boolean;
} | null {
  if (!config.columns) return null;
  let choices = config.columns.filter((entry) => entry.file === basename(file));
  // A renamed recurring upload can reuse one unambiguous plan. The exact
  // header-set check below still refuses changed or repeated headers.
  if (!choices.length && config.browserUpload && config.columns.length === 1)
    choices = config.columns;
  if (choices.length !== 1)
    throw new Error(`${basename(file)} needs exactly one accepted columns plan.`);
  const chosen = choices[0];
  if (!chosen) throw new Error('Missing columns plan.');
  const mapping = mappingById(chosen.mapping, catalogue);
  if (mapping.format !== 'csv' || mapping.source_kind !== 'csv')
    throw new Error('CSV plans require a restricted CSV mapping.');
  if (config.mapping && config.mapping !== 'auto' && config.mapping !== chosen.mapping)
    throw new Error('Configured mapping conflicts with accepted columns.');
  if (config.stream && config.stream !== chosen.stream)
    throw new Error('Configured stream conflicts with accepted columns.');
  const stream = mapping.streams[chosen.stream];
  if (!stream) throw new Error(`Unknown stream ${chosen.stream}.`);
  // Exact header set, independent of order. Repeated names cannot be edited safely.
  const current = [...headers].sort();
  const accepted = chosen.assignments.map((c) => c.header).sort();
  if (
    new Set(current).size !== current.length ||
    JSON.stringify(current) !== JSON.stringify(accepted)
  )
    throw new Error(
      `${basename(file)} headers changed or repeat; review and accept a new columns plan.`,
    );
  const byColumnId = new Map<string, number>();
  const matches = headers.map((header, index) => {
    const field = chosen.assignments.find((c) => c.header === header)?.field ?? null;
    if (field !== null) {
      if (!Object.hasOwn(stream.columns, field))
        throw new Error(`Unknown mapping column ${field}.`);
      if (byColumnId.has(field))
        throw new Error(
          `Multiple headers target ${field}; choose one and leave the other unmapped.`,
        );
      byColumnId.set(field, index);
    }
    return { header, index, columnId: field };
  });
  const keys = stream.kind === 'activity' ? stream.actor_from : stream.external_id.from;
  if (!keys.some((key) => byColumnId.has(key)))
    throw new Error('Accepted columns have no usable key column.');
  if (stream.kind === 'activity' && (!stream.occurred_at || !byColumnId.has(stream.occurred_at)))
    throw new Error('Accepted activity columns need a timestamp.');
  const plan: HeaderPlan = {
    matches,
    byColumnId,
    unknown: matches.filter((m) => m.columnId === null).map((m) => m.header),
    missing: Object.keys(stream.columns).filter((id) => !byColumnId.has(id)),
    duplicates: [],
  };
  return { mapping, streamName: chosen.stream, stream, plan, detected: false };
}

/** Report the active plan, never rescore an accepted assignment. */
export function activeProposal(
  mapping: Mapping,
  streamName: string,
  headers: readonly string[],
  config: CsvConfig,
  file: string,
): ColumnProposal {
  const saved =
    config.columns?.find((entry) => entry.file === basename(file)) ??
    (config.browserUpload && config.columns?.length === 1 ? config.columns[0] : undefined);
  const columns =
    saved?.assignments ??
    planHeaders(headers, mapping.streams[streamName]?.columns ?? {}).matches.map((m) => ({
      header: m.header,
      field: m.columnId,
      how: m.columnId === null ? ('unmapped' as const) : ('exact' as const),
      score: m.columnId === null ? 0 : 1,
    }));
  return {
    mapping: mapping.id,
    stream: streamName,
    confidence: columns.reduce((sum, c) => sum + c.score, 0) / (columns.length || 1),
    columns,
    fields: Object.keys(mapping.streams[streamName]?.columns ?? {}),
    hint: saved
      ? 'Accepted columns are fixed; update config to change them.'
      : 'Exact aliases are active; accept a proposal to use fuzzy columns.',
  };
}

/** A saved directory plan covers exactly the accepted files, including removals. */
export function assertAcceptedFiles(config: CsvConfig, files: readonly string[]): void {
  if (!config.columns) return;
  const current = files.map((file) => basename(file)).sort();
  const accepted = config.columns.map((entry) => entry.file).sort();
  if (JSON.stringify(current) !== JSON.stringify(accepted))
    throw new Error('CSV files changed; review and accept a new columns plan.');
}

/** Validate saved choices without opening a file or importing rows. */
export function validateCsvPlans(config: CsvConfig, catalogue: Catalogue): void {
  const files = new Set<string>();
  for (const plan of config.columns ?? []) {
    if (files.has(plan.file))
      throw new Error(`${plan.file} needs exactly one accepted columns plan.`);
    files.add(plan.file);
    savedPlan(
      config,
      plan.file,
      plan.assignments.map((c) => c.header),
      catalogue,
    );
  }
}
