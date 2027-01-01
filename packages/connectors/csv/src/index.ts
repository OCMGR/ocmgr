/**
 * @ocmgr/connector-csv — the CSV and export importer.
 *
 * It reads a delimited file (or a directory of them), matches each file's
 * header row against a catalogue mapping, and emits identity fragments and
 * activity events. It knows nothing about any particular vendor: which column
 * means what lives in `packages/connectors/catalogue`, so migrating from
 * another product is a YAML file and its sample rows, not a connector.
 *
 * The matching policy is not enforced here, and deliberately so. Everything
 * this connector emits carries `source: 'csv'` — ADR 0008's restricted class —
 * and both `@ocmgr/core`'s scorer and the engine's match driver refuse to
 * auto-link a pair with a CSV side except on equality with an email the *other*
 * side verified. A future mapping that wanted to weaken that would have to
 * change its `source_kind`, which the catalogue's own tests forbid for an
 * export. The guarantee is therefore a property of the graph, not a promise
 * this file makes about its own behaviour.
 */

import { basename } from 'node:path';
import {
  type ApplyContext,
  applyRecord,
  type Catalogue,
  type ColumnProposal,
  type CustomValue,
  csvIdentityCandidate,
  detectExactMapping,
  detectStream,
  type HeaderPlan,
  keepsUnknownColumn,
  loadCatalogue,
  type MappedRecord,
  type Mapping,
  MappingBudget,
  mappingById,
  type ProposedColumn,
  planFor,
  proposalFor,
  type StreamMapping,
} from '@ocmgr/connector-catalogue';
import type {
  ActivityEvent,
  BackfillPage,
  Connector,
  ConnectorContext,
  ConnectorSetup,
  IdentityFragment,
  LabelAssertion,
  VerifyResult,
} from '@ocmgr/core';
import {
  ConnectorCheckpointError,
  ConnectorSetupError,
  MULTI_VALUED_FIELDS,
  textPrefix,
} from '@ocmgr/core';
import {
  activeProposal,
  assertAcceptedFiles,
  prepareCsvConfig,
  savedPlan,
  validateCsvPlans,
} from './columns.js';
import { CsvConfig, CsvCursor, serverPath } from './config.js';
import { inputBinding } from './cursor.js';
import {
  boundedHeaders,
  filesUnder,
  MAX_REPORTED_HEADERS,
  readHeader,
  readRows,
  scanRows,
} from './read.js';
import { type CsvQuality, inspectRows, qualityHints } from './report.js';

const EMPTY_QUALITY: CsvQuality = {
  truncated: false,
  rowsRead: 0,
  roleAddresses: 0,
  rowsWithNoUsableKey: 0,
  duplicateExternalIds: 0,
};

export * from './columns.js';
export * from './config.js';
export * from './read.js';

export interface CsvFileReport {
  proposal: ColumnProposal;
  columns: ProposedColumn[];
  /**
   * Bounded quality counts, or `null` when nothing read the rows.
   *
   * Inspecting data rows is `verify`'s job and only `verify`'s:
   * `discover` is a `read`-scope tool on REST and MCP (`list_discovered_targets`),
   * and a 200,000-row export — the size the upload docs accept — is tens of
   * seconds of parsing without a limit. Verification caps each file at 10,000
   * rows. A caller who may only read must not be able to spend that by asking a
   * connection what it has. `null` says "not measured" so that nobody reads a
   * zero as an answer.
   */
  quality: CsvQuality | null;
  file: string;
  /** The mapping this file was read with, or `null` when none claimed it. */
  mapping: string | null;
  /** Whether that mapping came from detection rather than from the config. */
  detected: boolean;
  /** The stream the header row matched, or `null` when nothing did. */
  stream: string | null;
  /** Mapping columns this file carries. */
  matched: string[];
  /** Headers no alias claimed; their values become custom values unless `leftOut` names them. */
  unknown: string[];
  /** Unclaimed headers of an activity file, whose values are not stored. */
  leftOut: string[];
  /** One column claimed by two headers — ambiguous, and reported rather than guessed. */
  ambiguous: Array<{ columnId: string; headers: string[] }>;
}

export interface CsvDiscovery {
  path: string;
  /** The configured mapping id, or `'(detected per file)'` when there is none. */
  mapping: string;
  /** The configured mapping's version; `0` when the mapping is per file. */
  mappingVersion: number;
  files: CsvFileReport[];
}

export const setup: ConnectorSetup = {
  inputs: [
    {
      name: 'path',
      label: 'CSV file or directory',
      kind: 'path',
      required: false,
      description:
        "A file, or a folder holding one export, inside this workspace's import directory on the server (`$OCMGR_IMPORT_DIR/<workspaceId>`, by default `/data/imports/<workspaceId>`), such as `/data/imports/<workspaceId>/members.csv`. Queued and served imports read nothing outside it.",
    },
    {
      name: 'browserUpload',
      label: 'Browser or agent upload',
      kind: 'boolean',
      required: false,
      description: 'Set true for browser uploads or import_csv_batch. No server path is needed.',
    },
    {
      name: 'columns',
      label: 'Accepted column plans',
      kind: 'json',
      required: false,
      description:
        'Use propose_csv_mapping to get columns, then review and save them: [{file, mapping, stream, assignments:[{header, field, how, score}]}]. field is a catalogue field or null; how is exact, synonym, fuzzy or unmapped; score is 0–1. Plans are validated when saved.',
    },
    {
      name: 'catalogueDir',
      label: 'Catalogue directory',
      kind: 'path',
      required: false,
      description:
        'Optional directory of catalogue mappings; remote calls require it inside the import directory.',
    },
    {
      name: 'mapping',
      label: 'Catalogue mapping',
      kind: 'string',
      required: false,
      description:
        'Optional. The mapping that reads the columns, such as `commonroom-export` or `commonroom-upload`. ' +
        'Leave it empty when the file has a header that identifies its mapping, such as the required column ' +
        'of Common Room’s upload template. Verify reports what it recognised.',
    },
    {
      name: 'stream',
      label: 'Force a stream',
      kind: 'string',
      required: false,
      description:
        'Optional. Read every file as this stream of the mapping, such as `users`, instead of telling them apart by their headers.',
    },
    {
      name: 'delimiter',
      label: 'Field separator',
      kind: 'string',
      required: false,
      description: 'Default `,`. Enter `\\t` for a tab-separated file.',
    },
  ],
  humanSteps: [
    {
      human_url: 'https://ocmgr.com/docs/sources/csv',
      what_to_say:
        "Copy the CSV file, or the folder holding an export, into the server's import directory, then enter its path. On a hosted workspace, upload the file from your browser instead. Verify reports which columns were recognised before anything is imported.",
    },
  ],
  verify: {
    description:
      'Inspects every file in one pass, reports column proposals and active assignments, ' +
      'role mailboxes, unusable keys and duplicate IDs; imports nothing.',
  },
};

export interface CsvConnectorOptions {
  /** Injectable catalogue (tests, and a customer-edited mapping directory). */
  catalogue?: Catalogue;
}

function catalogueFor(config: CsvConfig, options: CsvConnectorOptions): Catalogue {
  return (
    options.catalogue ??
    (config.catalogueDir === undefined ? loadCatalogue() : loadCatalogue(config.catalogueDir))
  );
}

/**
 * The configured mapping, or `null` when the connection names none and the
 * file's own header row has to decide.
 *
 * An unknown id still throws: a customer who typed `commonroom-uploads` meant
 * something specific, and quietly detecting a different mapping for them would
 * import their file under rules they did not choose.
 */
function configuredMapping(config: CsvConfig, catalogue: Catalogue): Mapping | null {
  if (config.mapping === 'auto')
    throw new Error('Accept mapping: auto when creating or updating the connection before ingest.');
  if (config.mapping === undefined) return null;
  const mapping = mappingById(config.mapping, catalogue);
  if (mapping.format !== 'csv' || mapping.source_kind !== 'csv')
    throw new Error('CSV connections require a restricted CSV mapping.');
  return mapping;
}

/** The stream a file belongs to, honouring an explicit `stream` override. */
function streamFor(mapping: Mapping, config: CsvConfig, headers: readonly string[]): string | null {
  if (config.stream !== undefined) {
    if (mapping.streams[config.stream] === undefined) {
      throw new Error(
        `mapping ${mapping.id} has no stream \`${config.stream}\`. ` +
          `It has: ${Object.keys(mapping.streams).join(', ')}.`,
      );
    }
    return config.stream;
  }
  return detectStream(mapping, headers)?.name ?? null;
}

interface ResolvedFile {
  mapping: Mapping;
  streamName: string;
  stream: StreamMapping;
  plan: HeaderPlan;
  /** The mapping came from the header row, not from the connection's config. */
  detected: boolean;
}

/**
 * Which mapping and stream read this file.
 *
 * A configured mapping uses whichever of its streams the headers fit. With
 * none configured, the catalogue decides —
 * on anchors, not on a count of shared headers (see `detectExactMapping`), so the
 * answer is the same every run and is one a person can check by looking at the
 * header row.
 */
function resolveFile(
  file: string,
  headers: readonly string[],
  config: CsvConfig,
  catalogue: Catalogue,
  configured: Mapping | null,
): ResolvedFile | null {
  if (config.columns) return savedPlan(config, file, headers, catalogue);
  const found =
    configured === null
      ? detectExactMapping(catalogue.byId.values(), headers)
      : ((): { mapping: Mapping; name: string } | null => {
          const name = streamFor(configured, config, headers);
          return name === null ? null : { mapping: configured, name };
        })();
  if (found === null) return null;
  if (found.mapping.source_kind !== 'csv')
    throw new Error('CSV connections require a restricted CSV mapping.');
  const streamName =
    configured === null ? (streamFor(found.mapping, config, headers) ?? found.name) : found.name;
  const stream = found.mapping.streams[streamName];
  if (stream === undefined) return null;
  return {
    mapping: found.mapping,
    streamName,
    stream,
    plan: planFor(stream, headers),
    detected: configured === null,
  };
}

/** How a file's mapping is described in a report or a warning. */
function chosenAs(report: Pick<CsvFileReport, 'mapping' | 'stream' | 'detected'>): string {
  return `\`${report.mapping}\`/${report.stream}${report.detected ? ' (detected from its header row)' : ''}`;
}

export function createCsvConnector(
  options: CsvConnectorOptions = {},
): Connector<CsvConfig, CsvCursor, CsvDiscovery> {
  const inspectFiles = async (
    ctx: ConnectorContext<CsvConfig>,
    { rows }: { rows: boolean },
  ): Promise<CsvDiscovery> => {
    const catalogue = catalogueFor(ctx.config, options);
    const configured = configuredMapping(ctx.config, catalogue);
    const files = await filesUnder(serverPath(ctx.config));
    assertAcceptedFiles(ctx.config, files);
    const reports: CsvFileReport[] = [];
    const nothing = {
      mapping: null,
      detected: false,
      stream: null,
      matched: [],
      ambiguous: [],
      columns: [],
    };
    for (const file of files) {
      const headers = await readHeader(file, ctx.config);
      if (headers === null && ctx.config.columns)
        throw new Error(
          `${basename(file)} headers changed: file is empty; review a new columns plan.`,
        );
      if (headers === null) {
        reports.push({
          file,
          ...nothing,
          unknown: [],
          leftOut: [],
          proposal: proposalFor(catalogue.byId.values(), []),
          quality: rows ? EMPTY_QUALITY : null,
        });
        continue;
      }
      const resolved = resolveFile(file, headers, ctx.config, catalogue, configured);
      if (resolved === null) {
        reports.push({
          file,
          ...nothing,
          unknown: [...headers],
          leftOut: [],
          proposal: proposalFor(catalogue.byId.values(), headers),
          quality: rows ? await inspectRows(file, ctx.config, null) : null,
        });
        continue;
      }
      reports.push({
        file,
        proposal: ctx.config.columns
          ? activeProposal(resolved.mapping, resolved.streamName, headers, ctx.config, file)
          : proposalFor(configured ? [configured] : catalogue.byId.values(), headers),
        quality: rows ? await inspectRows(file, ctx.config, resolved) : null,
        columns: activeProposal(resolved.mapping, resolved.streamName, headers, ctx.config, file)
          .columns,
        mapping: resolved.mapping.id,
        detected: resolved.detected,
        stream: resolved.streamName,
        matched: [...resolved.plan.byColumnId.keys()].sort(),
        unknown: resolved.plan.unknown,
        leftOut: leftOutHeaders(resolved),
        ambiguous: resolved.plan.duplicates,
      });
    }
    return {
      path: serverPath(ctx.config),
      mapping: configured?.id ?? '(detected per file)',
      mappingVersion: configured?.version ?? 0,
      files: reports.map((report) => {
        const unknown = new Set(report.unknown);
        const columns = (values: ProposedColumn[]) => {
          let remaining = 64;
          return values.flatMap((column) => {
            if (!unknown.has(column.header)) return [column];
            if (remaining-- <= 0) return [];
            return [{ ...column, header: textPrefix(column.header, 200) }];
          });
        };
        return {
          ...report,
          unknown: boundedHeaders(report.unknown),
          leftOut: boundedHeaders(report.leftOut),
          columns: columns(report.columns),
          proposal: { ...report.proposal, columns: columns(report.proposal.columns) },
        };
      }),
    };
  };
  const discover = (ctx: ConnectorContext<CsvConfig>): Promise<CsvDiscovery> =>
    inspectFiles(ctx, { rows: false });

  return {
    name: 'csv',
    source: 'csv',
    // A file read once, not an API paged forever.
    runKind: 'import',
    setup,
    configSchema: CsvConfig,
    cursorSchema: CsvCursor,
    async prepareConfig(config) {
      try {
        return await prepareCsvConfig(config, catalogueFor(config, options));
      } catch (err) {
        // Zod's parsed errors inherit Error; directly constructed ZodError
        // objects do not, so Hono would rethrow them instead of returning 400.
        return CsvConfig.superRefine((_value, ctx) => {
          ctx.addIssue({
            code: 'custom',
            path: ['columns'],
            message: err instanceof Error ? err.message : String(err),
          });
        }).parse(config);
      }
    },

    async verify(ctx): Promise<VerifyResult> {
      if (ctx.config.browserUpload === true && !ctx.config.path) {
        try {
          validateCsvPlans(ctx.config, catalogueFor(ctx.config, options));
        } catch (error) {
          return {
            ok: false,
            message: error instanceof Error ? error.message : 'Invalid CSV columns plan.',
            details: {},
          };
        }
        const plans = ctx.config.columns ?? [];
        return {
          ok: true,
          message:
            plans.length > 0
              ? `Ready for uploads of ${plans.map((plan) => plan.file).join(', ')}.`
              : 'Ready for a CSV upload.',
          details: { browserUpload: true, files: plans.map((plan) => plan.file) },
        };
      }
      try {
        const d = await inspectFiles(ctx, { rows: true });
        const quality = d.files.reduce(
          (sum, f) => ({
            truncated: sum.truncated || (f.quality?.truncated ?? false),
            rowsRead: sum.rowsRead + (f.quality?.rowsRead ?? 0),
            roleAddresses: sum.roleAddresses + (f.quality?.roleAddresses ?? 0),
            rowsWithNoUsableKey: sum.rowsWithNoUsableKey + (f.quality?.rowsWithNoUsableKey ?? 0),
            duplicateExternalIds: sum.duplicateExternalIds + (f.quality?.duplicateExternalIds ?? 0),
          }),
          { ...EMPTY_QUALITY },
        );
        const unmatched = d.files.filter((f) => f.stream === null);
        const matched = d.files.filter((f) => f.stream !== null);
        const leftOut = boundedHeaders([...new Set(matched.flatMap((f) => f.leftOut))]);
        const { byId } = catalogueFor(ctx.config, options);
        const isActivity = (f: CsvFileReport): boolean =>
          byId.get(f.mapping ?? '')?.streams[f.stream ?? '']?.kind === 'activity';
        const unknown = boundedHeaders([
          ...new Set(matched.filter((f) => !isActivity(f)).flatMap((f) => f.unknown)),
        ]);
        const kept = boundedHeaders([
          ...new Set(
            matched
              .filter(isActivity)
              .flatMap((f) => f.unknown.filter((h) => !f.leftOut.includes(h))),
          ),
        ]);
        const ambiguous = matched.flatMap((f) =>
          f.ambiguous.map(
            (a) => `${basename(f.file)}: ${a.headers.join(' and ')} both mean ${a.columnId}`,
          ),
        );
        // No file matching any stream is the signature of the wrong mapping,
        // and it is worth failing on: the alternative is an import that
        // "succeeds" having read nothing, which nobody investigates.
        if (matched.length === 0) {
          return {
            ok: false,
            message:
              `no file under ${ctx.config.path} matches any stream of ${
                ctx.config.mapping === undefined
                  ? 'any mapping in the catalogue'
                  : `\`${d.mapping}\``
              }. Either the mapping is wrong for this export, or the headers were edited before ` +
              'it reached us — `discover` lists what each file does carry.',
            details: { mapping: d.mapping, files: d.files, ...quality, hints: qualityHints },
          };
        }
        return {
          ok: true,
          message:
            `${matched.length} file${matched.length === 1 ? '' : 's'} matched ` +
            `(${matched.map((f) => `${basename(f.file)} → ${chosenAs(f)}`).join(', ')})` +
            (unmatched.length > 0
              ? `; ${unmatched.length} skipped: ${unmatched.map((f) => basename(f.file)).join(', ')}`
              : '') +
            (unknown.length > 0
              ? `; ${unknown.length} unrecognised column${unknown.length === 1 ? '' : 's'} kept as custom values: ${unknown.join(', ')}`
              : '') +
            (kept.length > 0
              ? `; unrecognised activity columns kept only where the value is a short title or an ID: ${kept.join(', ')}`
              : '') +
            (leftOut.length > 0 ? `; ${leftOutMessage(leftOut)}` : '') +
            (ambiguous.length > 0 ? `; AMBIGUOUS — ${ambiguous.join('; ')}` : ''),
          details: {
            ...quality,
            hints: qualityHints,
            mapping: d.mapping,
            mappingVersion: d.mappingVersion,
            // Which mapping actually read each file, which is the question when
            // the connection names none: an operator should be able to see that
            // their upload went through `commonroom-upload` before any of it
            // reaches the graph.
            mappingByFile: Object.fromEntries(
              matched.map((f) => [basename(f.file), `${f.mapping}/${f.stream}`]),
            ),
            detectedMappings: [
              ...new Set(matched.filter((f) => f.detected).map((f) => f.mapping)),
            ].sort(),
            matchedFiles: matched.length,
            skippedFiles: unmatched.map((f) => f.file),
            unknownColumns: boundedHeaders([...new Set(matched.flatMap((f) => f.unknown))]),
            ambiguousColumns: ambiguous,
            files: d.files,
          },
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
          details: {},
        };
      }
    },

    discover,

    async backfill(ctx, cursor): Promise<BackfillPage<CsvCursor>> {
      const catalogue = catalogueFor(ctx.config, options);
      const configured = configuredMapping(ctx.config, catalogue);
      const files = await filesUnder(serverPath(ctx.config));
      assertAcceptedFiles(ctx.config, files);
      if (cursor?.files !== undefined && cursor.files !== files.length) {
        throw new ConnectorCheckpointError(
          `The import holds ${files.length} files but the cursor was minted against ` +
            `${cursor.files}: the files changed under a running import. Restart the run ` +
            '(`--cursor null`) rather than resuming, which would skip or repeat rows.',
        );
      }
      const input = await inputBinding(ctx.config, files, catalogue);
      if (
        cursor &&
        (cursor.input === undefined
          ? cursor.fileIndex !== 0 || cursor.row !== 0
          : cursor.input !== input)
      ) {
        throw new ConnectorCheckpointError(
          'CSV input or mapping changed, or this cursor predates input binding. ' +
            'Restart the import (`--cursor null`) rather than skipping or repeating rows.',
        );
      }

      const fragments: IdentityFragment[] = [];
      const mappingBudget = new MappingBudget();
      const csvLabelOwners: string[] = [];
      const activities: ActivityEvent[] = [];
      const labels: LabelAssertion[] = [];
      const warnings: string[] = [];
      const stats: Record<string, number> = {
        files: 0,
        rows: 0,
        identities: 0,
        duplicateRows: 0,
        droppedRows: 0,
        rejectedValues: 0,
        tags: 0,
        segments: 0,
        customValues: 0,
        roleAddresses: 0,
        rowsWithNoUsableKey: 0,
        duplicateExternalIds: 0,
      };
      const bump = (key: string, by = 1): void => {
        stats[key] = (stats[key] ?? 0) + by;
      };

      let fileIndex = Math.min(cursor?.fileIndex ?? 0, files.length);
      let row = cursor?.row ?? 0;
      let nextCursor: CsvCursor | null = null;

      while (fileIndex < files.length) {
        const file = files[fileIndex];
        if (file === undefined) break;
        const headers = await readHeader(file, ctx.config);
        if (headers === null && ctx.config.columns)
          throw new Error(
            `${basename(file)} headers changed: file is empty; review a new columns plan.`,
          );
        const resolved =
          headers === null ? null : resolveFile(file, headers, ctx.config, catalogue, configured);
        if (resolved === null) {
          // A file no mapping covers is stepped over, not fatal: an export
          // directory holds files we have no mapping for, and refusing the
          // whole import over one of them helps nobody.
          warnings.push(
            `${basename(file)} matches no stream of ` +
              `${configured === null ? 'any mapping in the catalogue' : `\`${configured.id}\``}` +
              ' and was not read.',
          );
          fileIndex += 1;
          row = 0;
          continue;
        }
        const { mapping, streamName, plan } = resolved;
        if (row === 0 && mapping.id === 'commonroom-export')
          warnings.push(
            'Legacy flat CSV adapter: use ocmgr migration for complete token joins, reversible account claims, distinct event rows and silent historical cutover.',
          );
        // Which mapping read which file belongs in the run, not just in a
        // `verify` somebody may not have run: it is the one fact that explains
        // every other number in the report. Once per file, on the page that
        // opens it — a large upload spans many pages, and repeating the same
        // line on every page obscures the report.
        if (row === 0) {
          warnings.push(
            `${basename(file)} read as ${chosenAs({
              mapping: mapping.id,
              stream: streamName,
              detected: resolved.detected,
            })}.`,
          );
        }
        if (row === 0) {
          const leftOut = boundedHeaders(leftOutHeaders(resolved));
          if (leftOut.length > 0) warnings.push(`${basename(file)}: ${leftOutMessage(leftOut)}.`);
        }
        if (plan.duplicates.length > 0) {
          for (const d of plan.duplicates) {
            warnings.push(
              `${basename(file)}: ${d.headers.join(' and ')} both mean \`${d.columnId}\`; ` +
                `only ${d.headers[0]} was read.`,
            );
          }
        }
        const { rows, more } = await readRows(file, row, ctx.config.rowsPerPage, ctx.config);
        bump('files');

        // One `observedAt` for the page: these are all things we learned by
        // reading the same file at the same moment, whatever dates the rows
        // themselves carry.
        const applyCtx = {
          connectionId: ctx.connectionId,
          ingestRunId: ctx.ingestRunId,
          observedAt: ctx.now(),
        };
        const records = [...mapRecords(resolved, rows, applyCtx, mappingBudget)];
        const { single, owners } = await fileContext(
          file,
          ctx.config,
          resolved,
          records,
          row,
          more,
          applyCtx,
        );
        applyRows(
          resolved.stream,
          records,
          mappingBudget,
          { fragments, activities, labels },
          bump,
          single,
        );
        // A profile on this page already identifies its own labels.
        for (const fragment of fragments) owners.delete(fragment.externalId);
        for (const activity of activities) owners.delete(activity.identityExternalId);
        for (const label of labels) {
          if (owners.delete(label.externalId)) csvLabelOwners.push(label.externalId);
        }

        if (more) {
          nextCursor = { fileIndex, row: row + rows.length, files: files.length, input };
          break;
        }
        fileIndex += 1;
        row = 0;
        if (fileIndex < files.length) {
          nextCursor = { fileIndex, row: 0, files: files.length, input };
          break;
        }
      }

      // Tags, segment memberships and custom values travel on the page's
      // `labels` channel (ADR 0023), never as observations, so a shared tag
      // cannot pull two people together. Report which columns became what.
      if (labels.length > 0) {
        const kinds: LabelAssertion['kind'][] = ['tag', 'segment', 'custom'];
        const summary = kinds
          .map((kind) => {
            const keys = [...new Set(labels.filter((l) => l.kind === kind).map((l) => l.key))];
            return keys.length === 0 ? null : `${kind}: ${keys.sort().join(', ')}`;
          })
          .filter((line): line is string => line !== null);
        warnings.push(
          `${labels.length} tags, segments or custom values mapped (${summary.join('; ')}). ` +
            'Tags and segments are created by name; unrecognised columns become custom fields ' +
            'keyed by their header — see https://ocmgr.com/docs/getting-started/from-common-room.',
        );
      }

      // Refuse a page whose files changed while it was being read, before the
      // caller can commit its observations and new checkpoint together.
      if (
        input !==
        (await inputBinding(ctx.config, await filesUnder(serverPath(ctx.config)), catalogue))
      ) {
        throw new ConnectorCheckpointError(
          'CSV files changed during the page. Restart the import (`--cursor null`).',
        );
      }
      return {
        fragments,
        activities,
        labels,
        ...(csvLabelOwners.length ? { csvLabelOwners } : {}),
        nextCursor,
        stats,
        warnings,
      };
    },
  };
}

function* mapRecords(
  { mapping, streamName, plan }: ResolvedFile,
  rows: readonly string[][],
  ctx: ApplyContext,
  budget: MappingBudget,
) {
  for (const row of rows) yield applyRecord(mapping, streamName, row, ctx, { plan, budget });
}

function repeatGroup(record: MappedRecord): string | undefined {
  if (record.repeatKey === null || record.externalId === null) return undefined;
  return `${record.repeatKey}:${record.externalId}`;
}

function singleFields(record: MappedRecord): string[] {
  const fields: string[] = [];
  for (const f of record.fragments) if (!MULTI_VALUED_FIELDS.has(f.field)) fields.push(f.field);
  for (const c of record.custom) if (c.kind === 'custom') fields.push(`custom:${c.key}`);
  return fields;
}

/**
 * Reconstruct only the evidence this page needs from the bound file. A cursor
 * can move between workers and must not contain member data. Never retain a
 * file-sized index or charge discarded rows against the current page.
 */
async function fileContext(
  file: string,
  config: CsvConfig,
  resolved: ResolvedFile,
  records: readonly MappedRecord[],
  offset: number,
  more: boolean,
  ctx: ApplyContext,
) {
  const single = new Map<string, Set<string>>();
  const owners = new Set<string>();
  if (resolved.stream.kind !== 'identity' || (!offset && !more)) return { single, owners };

  const wanted = new Map<string, Set<string>>();
  const labels = new Set<string>();
  const profiles = new Set<string>();
  for (const record of records) {
    if (record.externalId === null) continue;
    if (record.custom.length) labels.add(record.externalId);
    if (record.fragments.length || record.activities.length) profiles.add(record.externalId);
    const key = repeatGroup(record);
    if (!offset || key === undefined) continue;
    const fields = wanted.get(key) ?? new Set<string>();
    for (const field of singleFields(record)) fields.add(field);
    if (fields.size) wanted.set(key, fields);
  }
  // Only a label without a profile on this page can need a later row. A row
  // hash covers the mapped cells, so no other row with that ID has a profile.
  const missing = new Set([...labels].filter((id) => !profiles.has(id) && !id.startsWith('row:')));
  if (!wanted.size && !missing.size) return { single, owners };

  const candidate = csvIdentityCandidate(
    resolved.stream,
    resolved.plan,
    new Set([...labels, ...profiles]),
  );
  let index = 0;
  for await (const values of scanRows(file, config)) {
    const current = index++;
    if (current >= offset) {
      if (!missing.size || !more) break;
      if (current < offset + records.length) continue;
    }
    if (!candidate(values)) continue;
    const other = applyRecord(resolved.mapping, resolved.streamName, values, ctx, {
      plan: resolved.plan,
    });
    const id = other.externalId;
    if (id === null) continue;
    if ((other.fragments.length || other.activities.length) && labels.has(id)) {
      owners.add(id);
      missing.delete(id);
    }
    if (current >= offset) {
      if (!missing.size) break;
      continue;
    }
    const key = repeatGroup(other);
    if (key === undefined) continue;
    const fields = wanted.get(key);
    if (!fields) continue;
    const told = single.get(key) ?? new Set<string>();
    for (const field of singleFields(other)) if (fields.delete(field)) told.add(field);
    if (told.size) single.set(key, told);
    if (!fields.size) wanted.delete(key);
    if (!wanted.size && !missing.size) break;
  }
  return { single, owners };
}

/** Apply the page and any preceding first values in source order. */
function applyRows(
  stream: StreamMapping,
  records: Iterable<MappedRecord>,
  mappingBudget: MappingBudget,
  out: { fragments: IdentityFragment[]; activities: ActivityEvent[]; labels: LabelAssertion[] },
  bump: (key: string, by?: number) => void,
  single = new Map<string, Set<string>>(),
): void {
  const seen = new Set<string>();
  const externalIds = new Set<string>();
  for (const record of records) {
    bump('rows');
    bump('roleAddresses', record.roleAddresses);
    if (record.noUsableKey) bump('rowsWithNoUsableKey');
    if (record.externalId !== null) {
      if (externalIds.has(record.externalId)) bump('duplicateExternalIds');
      externalIds.add(record.externalId);
    }
    if (record.dedupeKey !== null) {
      if (seen.has(record.dedupeKey)) {
        bump('duplicateRows');
        continue;
      }
      seen.add(record.dedupeKey);
    }
    if (record.externalId === null) {
      bump('droppedRows');
      continue;
    }
    bump('rejectedValues', record.rejected.length);
    // No readable timestamp, so there is no event to store.
    if (stream.kind === 'activity' && record.activities.length === 0) {
      bump('droppedRows');
      continue;
    }
    if (record.fragments.length > 0) bump('identities');
    // Where a person's rows disagree on a field that holds one value, the first
    // row counts. Two values would each look new to every later import.
    let { fragments, custom } = record;
    const row = repeatGroup(record);
    if (row !== undefined) {
      const told = single.get(row) ?? new Set();
      const isTold = (c: CustomValue) => c.kind === 'custom' && told.has(`custom:${c.key}`);
      fragments = fragments.filter((f) => !told.has(f.field));
      custom = custom.filter((c) => !isTold(c));
      for (const field of singleFields(record)) told.add(field);
      single.set(row, told);
    }
    out.fragments.push(...fragments);
    out.activities.push(...record.activities);
    // On an activity stream the custom values are the event's payload,
    // which *is* stored, so they are not labels on a person.
    if (stream.kind === 'identity' && record.externalId !== null) {
      mappingBudget.charge(Buffer.byteLength(record.externalId) * custom.length, custom.length);
      out.labels.push(...labelsFor(record.externalId, custom, bump));
    }
  }
}

/** Headers of an activity file that no column claims and whose values are not stored. */
function leftOutHeaders({ stream, plan }: Pick<ResolvedFile, 'stream' | 'plan'>): string[] {
  if (stream.kind !== 'activity') return [];
  return plan.unknown.filter((header) => !keepsUnknownColumn(stream, header));
}

/** `headers` come from `boundedHeaders`, so a full list may not be the whole of it. */
const leftOutMessage = (headers: readonly string[]): string =>
  `${headers.length}${headers.length === MAX_REPORTED_HEADERS ? ' or more' : ''} unrecognised activity column${headers.length === 1 ? '' : 's'} not kept, ` +
  `because ${headers.length === 1 ? 'it' : 'they'} could hold message text: ${headers.join(', ')}`;

/** What `mapCsvRows` made of one browser batch. */
export interface MappedCsvRows {
  columns: import('@ocmgr/core').CsvColumnPlan[];
  fragments: IdentityFragment[];
  activities: ActivityEvent[];
  labels: LabelAssertion[];
  stats: Record<string, number>;
}

/**
 * Rows a browser read from one file (a CSV source with `browserUpload`), mapped
 * by the same plan and per-row rules a backfill page uses. The file name picks
 * the connection's accepted columns plan; without one, the header row must
 * identify a catalogue mapping, as it does for a file on disk.
 *
 * Duplicate rows are detected within the batch, which is the same window as a
 * backfill page; identity-level idempotency does not depend on it.
 */
export function mapCsvRows(
  config: CsvConfig,
  input: { file: string; headers: readonly string[]; rows: readonly string[][] },
  applyCtx: { connectionId: string; ingestRunId: string; observedAt: string },
  options: CsvConnectorOptions = {},
): MappedCsvRows {
  const catalogue = catalogueFor(config, options);
  const resolved = resolveFile(
    input.file,
    input.headers,
    config,
    catalogue,
    configuredMapping(config, catalogue),
  );
  if (resolved === null)
    throw new ConnectorSetupError(
      `${basename(input.file)} matches no CSV mapping. Choose a mapping and its columns before uploading.`,
    );
  const out: MappedCsvRows = {
    fragments: [],
    activities: [],
    labels: [],
    stats: {},
    columns: [
      {
        file: input.file,
        mapping: resolved.mapping.id,
        stream: resolved.streamName,
        assignments: activeProposal(
          resolved.mapping,
          resolved.streamName,
          input.headers,
          config,
          input.file,
        ).columns,
      },
    ],
  };
  const bump = (key: string, by = 1): void => {
    out.stats[key] = (out.stats[key] ?? 0) + by;
  };
  const budget = new MappingBudget();
  const records = mapRecords(resolved, input.rows, applyCtx, budget);
  applyRows(resolved.stream, records, budget, out, bump);
  return out;
}

/**
 * A record's custom values as label assertions.
 *
 * The mapping already decided what each column *means* — `label_kind: tag` on
 * the tags column, `segment` on segment names, `custom` for everything else
 * including headers no alias claimed. This only attaches the row's identity and
 * counts what it produced, so the report can distinguish tags, segments and
 * custom values.
 */
function labelsFor(
  externalId: string,
  custom: readonly CustomValue[],
  bump: (key: string, by?: number) => void,
): LabelAssertion[] {
  const out: LabelAssertion[] = [];
  for (const value of custom) {
    if (value.kind === 'custom') {
      bump('customValues');
      out.push({ kind: 'custom', externalId, key: value.key, value: value.value });
      continue;
    }
    bump(value.kind === 'tag' ? 'tags' : 'segments');
    // A tag or a segment is an assignment: the cell *is* the name, and the
    // column's `custom_key` ("tags", "segments") is only how the mapping
    // referred to it.
    out.push({ kind: value.kind, externalId, key: value.value });
  }
  return out;
}

export const csvConnector = createCsvConnector();

export * from './proposal.js';
