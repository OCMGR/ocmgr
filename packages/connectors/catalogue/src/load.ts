/**
 * Loading the catalogue: YAML files in this package's directory, parsed,
 * validated against the Zod schema, and cross-checked so a mapping that refers
 * to a column it does not declare fails at load rather than at row 40,000 of
 * somebody's import.
 *
 * The catalogue is data shipped with the package, not user input, but it is
 * also the file a customer edits to cope with their own export — which is the
 * point of a catalogue — so the errors name the mapping, the stream and the
 * key, and say what would have to be true instead.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { Mapping } from './schema.js';

/**
 * Where the shipped mappings live: this package's own directory, both from
 * `src/` in the workspace and from `dist/` in a published build, so a consumer
 * does not have to know which it got.
 */
export function builtinCatalogueDir(): string {
  return fileURLToPath(new URL('..', import.meta.url));
}

export class MappingError extends Error {
  constructor(
    readonly file: string,
    message: string,
  ) {
    super(`${basename(file)}: ${message}`);
    this.name = 'MappingError';
  }
}

/**
 * A reviewed pattern, matched against the whole value: `^(?:…)$`. The text
 * check below (`^` first, `$` last) does not make an alternation anchored —
 * `^[0-9]+|me$` passes it and matches `../users/me` — and the wrap does; but
 * no wrap can narrow an alternative that matches anything by itself
 * (`^[0-9]+|.*$`). That is what {@link refusesDotSegments} checks.
 */
export function reviewedPattern(pattern: string): RegExp {
  return new RegExp(`^(?:${pattern})$`);
}

/**
 * Values a reviewed path-value pattern must refuse: nothing, the dot segments a
 * path normalises, and anything with a `/` — a substituted path value is one
 * segment, so `^[0-9]+(/.*)?$`, which refuses the dot segments alone, would
 * still let `1/../../admin` through.
 */
const PATH_PROBES = ['', '.', '..', '../x', 'a/b', '1/../x', 'x/../x'];
/**
 * Whether a pattern's text can match a `/`: a literal `/`, `.` outside a
 * class, a negated class, or `\\S`/`\\W`/`\\D`/`\\p`. Conservative on
 * purpose — probes alone cannot see `^[0-9]{9,12}(/.*)?$` — and every shipped
 * path pattern is a plain class that names its characters.
 */
function admitsSlash(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      if ('SWDpP/'.includes(pattern[i + 1] ?? '')) return true;
      i++;
      continue;
    }
    if (c === '/') return true;
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') {
      inClass = true;
      if (pattern[i + 1] === '^') return true;
      if (pattern[i + 1] === ']') i++;
    } else if (c === '.') return true;
  }
  return false;
}
/** Whether a reviewed pattern, as the host compiles it, refuses every path probe. */
export function refusesDotSegments(pattern: string): boolean {
  const re = reviewedPattern(pattern);
  return !admitsSlash(pattern) && PATH_PROBES.every((probe) => !re.test(probe));
}
const PATH_RULE = 'must refuse "", ".", "..", "../x" and any value with a "/"';

/** The `{prop}` names a request puts in its URL path. */
function pathProps(request: unknown): string[] {
  const url = String((request as { url?: { url?: unknown } } | undefined)?.url?.url ?? '');
  return [...url.matchAll(PLACEHOLDERS)].map((m) => m[1] as string);
}

const PLACEHOLDERS = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

/**
 * A signed webhook's two requests are reviewed data that reach a vendor with a
 * customer's token, so the loader holds them to the recipe rules and one more:
 * the signing key and the webhook URL (which carries the gateway's secret) go in
 * the subscribe body and nowhere else — never a path, a query or a header.
 */
function checkSignedWebhook(
  signed: NonNullable<NonNullable<Mapping['piece']>['triggers'][number]['signature']>,
  props: NonNullable<Mapping['piece']>['props'],
  fail: (message: string) => never,
): void {
  if (signed.subscription !== undefined) {
    if (!/^\^.*\$$/.test(signed.subscription.id_pattern))
      fail('a signed webhook subscription id_pattern must be anchored with ^ and $');
    try {
      new RegExp(signed.subscription.id_pattern);
    } catch {
      fail('a signed webhook subscription id_pattern is not a regular expression');
    }
    if (!refusesDotSegments(signed.subscription.id_pattern))
      fail(`a signed webhook subscription id_pattern ${PATH_RULE}`);
  }
  if (signed.existing !== undefined && signed.subscription === undefined)
    fail('a signed webhook that recovers an existing subscription needs a `subscription`');
  for (const [which, request] of [
    ['subscribe', signed.subscribe],
    ['unsubscribe', signed.unsubscribe],
    ...(signed.existing?.lists ?? []).map((list) => ['existing list', list] as const),
  ] as const) {
    const url = String((request.url as { url?: unknown } | undefined)?.url ?? '');
    if (!url.startsWith('/') || url.includes('://'))
      fail(`signed webhook ${which} URL must be relative to the piece's base`);
    for (const [part, value] of Object.entries(request)) {
      for (const [, name] of JSON.stringify(value ?? null).matchAll(PLACEHOLDERS)) {
        const secretish = name === 'ocmgr_signing_key' || name === 'ocmgr_webhook_url';
        if (secretish && !(which === 'subscribe' && part === 'body'))
          fail(`{${name}} may appear only in a signed webhook's subscribe body`);
        if (name === 'ocmgr_subscription' && (which !== 'unsubscribe' || !signed.subscription))
          fail('{ocmgr_subscription} needs a `subscription` and belongs to unsubscribe');
        if (secretish || name === 'ocmgr_subscription' || name === 'ocmgr_connection') continue;
        const prop = props[name as string];
        if (prop === undefined || (prop.pattern === undefined && prop.values === undefined))
          fail(`signed webhook ${which} names {${name}}, which is not a patterned prop`);
      }
    }
  }
}

function checkReferences(mapping: Mapping, file: string): void {
  const fail = (message: string): never => {
    throw new MappingError(file, `${mapping.id}: ${message}`);
  };
  if (mapping.format === 'json' && mapping.samples.length === 0)
    fail('JSON mappings require recorded samples');
  if (mapping.enrichment) {
    const stream = mapping.streams[mapping.enrichment.stream];
    if (
      mapping.piece ||
      mapping.format !== 'json' ||
      mapping.source_kind !== 'enrichment' ||
      !stream
    )
      fail('enrichment requires a sampled JSON mapping with enrichment provenance');
    const allowed = new Set([
      'email',
      'name',
      'title',
      'company',
      'location_city',
      'location_country',
      'url',
    ]);
    for (const item of Object.values(mapping.streams)) {
      if (item.kind !== 'identity' || item.occurred_at || item.unknown_columns !== 'ignore')
        fail('enrichment maps only known profile fields');
      for (const column of [...Object.values(item.columns), ...item.derived]) {
        if (column.verified || (column.field && !allowed.has(column.field)))
          fail('enrichment fields must be allowed and unverified');
      }
    }
  }
  if (mapping.piece) {
    if (mapping.format !== 'json' || mapping.source_kind !== 'generic' || !mapping.samples.length)
      fail('pieces require sampled JSON mappings with restricted generic provenance');
    const piece = mapping.piece;
    // A prop substituted into a URL path is one segment: held to the path rule.
    // One that only reaches a query or a body (Calendly's user URI) is not.
    const requests = [
      ...piece.backfill,
      ...piece.triggers.flatMap((t) => (t.recipe === undefined ? [] : [t.recipe])),
    ].flatMap((r) => [
      r.props,
      ...(r.each ? [r.each.recipe.props] : []),
      ...(r.follow ? [r.follow.props] : []),
    ]);
    for (const trigger of piece.triggers)
      if (trigger.signature !== undefined)
        requests.push(
          trigger.signature.subscribe,
          trigger.signature.unsubscribe,
          ...(trigger.signature.existing?.lists ?? []),
        );
    const inPath = new Set(requests.flatMap(pathProps));
    // A scope key nothing configures would never change, and never protect.
    for (const key of piece.identity_scope?.keys ?? [])
      if (piece.props[key] === undefined && !piece.setup.inputs.some((i) => i.name === key))
        fail(`identity_scope names \`${key}\`, which is neither a prop nor a setup input`);
    for (const [name, prop] of Object.entries(piece.props)) {
      if (prop.pattern === undefined) continue;
      let safe = false;
      try {
        safe = !inPath.has(name) || refusesDotSegments(prop.pattern);
      } catch {
        fail('a piece prop pattern is not a regular expression');
      }
      if (!safe) fail(`a piece prop pattern used in a path ${PATH_RULE}`);
    }
    const known = (stream: string) =>
      mapping.streams[stream] !== undefined || piece.events[stream] !== undefined;
    const recipes = [
      ...piece.backfill,
      ...piece.triggers.flatMap((t) => (t.recipe === undefined ? [] : [t.recipe])),
    ];
    for (const recipe of recipes) {
      if (
        recipe.walk === 'reddit-comment-trees' &&
        (mapping.id !== 'reddit' || recipe.stream !== 'posts' || recipe.each || recipe.follow)
      )
        fail('Reddit tree walks require the reviewed Reddit post recipe');
      if (
        (recipe.walk === 'zoom-events' || recipe.walk === 'zoom-webinar-instances') &&
        (mapping.id !== 'zoom' ||
          recipe.action !== 'custom_api_call' ||
          recipe.each ||
          recipe.follow)
      )
        fail('Zoom Events walks require the reviewed Zoom recipe');
      if (!known(recipe.stream)) fail('piece recipe names an unknown stream');
      for (const nested of recipe.nested)
        if (!mapping.streams[nested.stream]) fail('piece recipe nests an unknown stream');
      const parent = recipe.each?.recipe.stream;
      if (parent !== undefined && !known(parent)) fail('piece fan-out names an unknown stream');
      if (recipe.follow && !known(recipe.follow.stream))
        fail('piece follow names an unknown stream');
      for (const selection of [recipe.each, recipe.follow].filter((s) => s !== undefined)) {
        try {
          new RegExp(selection.id_pattern);
        } catch {
          fail('piece fan-out id_pattern is not a regular expression');
        }
        if (!/^\^.*\$$/.test(selection.id_pattern))
          fail('piece fan-out id_pattern must be anchored with ^ and $');
        if (!refusesDotSegments(selection.id_pattern))
          fail(`piece fan-out id_pattern ${PATH_RULE}`);
        if (
          !JSON.stringify(
            selection === recipe.follow ? recipe.follow?.props : recipe.props,
          ).includes('{ocmgr_parent}')
        )
          fail('a fan-out recipe must name {ocmgr_parent}, or every parent reads the same page');
      }
    }
    for (const trigger of piece.triggers)
      if (!known(trigger.stream) || (trigger.kind === 'recipe-poll' && !trigger.recipe))
        fail('invalid piece trigger recipe');
    for (const trigger of piece.triggers) {
      if (trigger.signature !== undefined) checkSignedWebhook(trigger.signature, piece.props, fail);
    }
    if (piece.triggers.filter((t) => t.kind === 'signed-webhook').length > 1)
      fail('a piece mapping has at most one signed webhook: one key, one subscription');
    for (const name of Object.keys(piece.events)) {
      const read =
        recipes.some((r) => r.stream === name || r.each?.recipe.stream === name) ||
        piece.triggers.some((t) => t.stream === name);
      if (!read) fail(`event stream ${name} is read by no recipe or trigger`);
    }
    // ADR 0008: a piece proves no address. The host forces `verified: false`
    // as well; a mapping saying otherwise is refused.
    for (const [name, stream] of Object.entries(mapping.streams)) {
      for (const [id, column] of Object.entries(stream.columns)) {
        if (column.verified) fail(`stream ${name}: column ${id} claims verified; a piece cannot`);
        for (const text of [column.pointer ?? '', column.select?.equals ?? ''])
          for (const match of text.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g))
            if (piece.props[match[1] as string] === undefined)
              fail(
                `stream ${name}: column ${id} names {${match[1]}}, which is not a reviewed prop`,
              );
      }
      for (const derived of stream.derived)
        if (derived.verified)
          fail(`stream ${name}: a derived field claims verified; a piece cannot`);
    }
    if (mapping.piece.auth_type === 'OAUTH2' && mapping.piece.setup.auth?.kind !== 'oauth2')
      fail('OAuth piece needs OAuth setup');
  }
  for (const [name, stream] of Object.entries(mapping.streams)) {
    if (mapping.format === 'json' && stream.records === undefined)
      fail(`stream ${name}: JSON mappings require a records pointer`);
    const declared = new Set(Object.keys(stream.columns));
    const check = (key: string, ids: readonly (string | undefined)[]): void => {
      for (const id of ids) {
        if (id === undefined) continue;
        if (!declared.has(id)) {
          fail(`stream ${name}: ${key} names \`${id}\`, which the stream does not declare`);
        }
      }
    };
    check('detect.columns', stream.detect.columns);
    check('detect.requires_one_of', stream.detect.requires_one_of);
    check('external_id.from', stream.external_id.from);
    check('dedupe_key', stream.dedupe_key);
    check('actor_from', stream.actor_from);
    check('activity_id', [stream.activity_id]);
    const contextColumns = stream.activity_context
      ? [
          stream.activity_context.content_from,
          stream.activity_context.visibility_from,
          stream.activity_context.kind_from,
          stream.activity_context.target_content_from,
          stream.activity_context.target_identity_from,
        ]
      : [];
    check('activity_context', contextColumns);
    if (stream.activity_context && stream.kind !== 'activity')
      fail(`stream ${name}: activity_context is only valid for activity streams`);
    const attribution = stream.activity_attribution;
    if (attribution) {
      if (stream.kind !== 'activity')
        fail(`stream ${name}: activity_attribution is only valid for activity streams`);
      if (attribution.object_from !== undefined && mapping.format !== 'json')
        fail(`stream ${name}: activity_attribution.object_from is only valid for JSON mappings`);
      const columns = [
        attribution.utm_source_from,
        attribution.utm_medium_from,
        attribution.utm_campaign_from,
        attribution.utm_content_from,
        attribution.utm_term_from,
        attribution.click_token_from,
      ];
      check('activity_attribution', columns);
      // Attribution is stored beside the activity and nowhere else.
      for (const id of columns)
        if (id !== undefined && stream.columns[id]?.skip !== true)
          fail(`stream ${name}: attribution column ${id} must be skip: true`);
    }
    check('activity_key', stream.activity_key);
    if (
      stream.earliest_per_activity &&
      (mapping.format !== 'json' ||
        stream.kind !== 'activity' ||
        !stream.activity_key.length ||
        stream.dedupe_key.length)
    )
      fail(`stream ${name}: earliest_per_activity requires a JSON activity_key and no dedupe_key`);
    for (const [columnId, column] of Object.entries(stream.columns)) {
      if ((column.value !== undefined || column.select !== undefined) && mapping.format !== 'json')
        fail(`stream ${name}: column ${columnId} uses value/select, which only JSON mappings read`);
    }
    check('activity_type', [stream.activity_type]);
    check('occurred_at', [stream.occurred_at]);
    check('activity_ref', [stream.activity_ref]);
    if (
      stream.body_pointer !== undefined &&
      (mapping.format !== 'json' || stream.kind !== 'activity')
    )
      fail(`stream ${name}: body_pointer is only valid for JSON activity streams`);
    for (const [columnId, column] of Object.entries(stream.columns)) {
      if (
        stream.body_pointer !== undefined &&
        (column.pointer ?? `/${columnId}`) === stream.body_pointer &&
        (!column.skip || contextColumns.includes(columnId))
      )
        fail(`stream ${name}: transient body cannot also map into a stored column`);
      const leaf = (column.pointer ?? columnId).split('/').at(-1) ?? '';
      if (
        mapping.format === 'json' &&
        stream.kind === 'activity' &&
        /^(body|text|content|message|message_text)$/i.test(leaf) &&
        (!column.skip || contextColumns.includes(columnId))
      ) {
        fail(`stream ${name}: message text belongs only in the transport log`);
      }
      if (column.reads === undefined) continue;
      if (!declared.has(column.reads)) {
        fail(
          `stream ${name}: column ${columnId} reads \`${column.reads}\`, which the stream does not declare`,
        );
      }
      if (column.reads === columnId) fail(`stream ${name}: column ${columnId} reads itself`);
      const target = stream.columns[column.reads];
      if (target?.reads !== undefined) {
        fail(
          `stream ${name}: column ${columnId} reads \`${column.reads}\`, which is itself a second ` +
            'reading; a reading chain has no header at the end of it',
        );
      }
    }
    if (stream.kind === 'activity') {
      if (stream.actor_from.length === 0) {
        fail(`stream ${name}: an activity stream needs \`actor_from\` to attribute the row`);
      }
      if (stream.occurred_at === undefined) {
        fail(`stream ${name}: an activity stream needs \`occurred_at\``);
      }
    }
    // An identity stream that declares a date emits an event per dated row, so
    // it needs a type for the same reason an activity stream does.
    if (stream.occurred_at !== undefined) {
      if (stream.activity_type === undefined && stream.activity_type_default === undefined) {
        fail(
          `stream ${name}: \`occurred_at\` makes each row an event, so it needs ` +
            '`activity_type` or a default',
        );
      }
    }
  }
  for (const sample of mapping.samples) {
    if (mapping.streams[sample.stream] === undefined) {
      fail(`sample "${sample.name}" names stream \`${sample.stream}\`, which does not exist`);
    }
  }
}

export function parseMapping(text: string, file: string): Mapping {
  let document: unknown;
  try {
    document = parseYaml(text);
  } catch (err) {
    throw new MappingError(file, err instanceof Error ? err.message : String(err));
  }
  const parsed = Mapping.safeParse(document);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new MappingError(file, `not a valid mapping:\n${issues}`);
  }
  checkReferences(parsed.data, file);
  return parsed.data;
}

export function loadMappingFile(file: string): Mapping {
  return parseMapping(readFileSync(file, 'utf8'), file);
}

export interface Catalogue {
  byId: Map<string, Mapping>;
  /** Mapping id → the file it was loaded from, for error messages. */
  files: Map<string, string>;
}

/**
 * Load every `*.yaml` in a directory. A mapping whose `id` does not match its
 * file name is rejected: the id is what a connection's config stores, and a
 * file that answers to a different name than it is called is the kind of thing
 * nobody finds for an afternoon.
 */
export function loadCatalogue(dir: string = builtinCatalogueDir()): Catalogue {
  // The built-in catalogues ship in the image and never change while a
  // process runs, so each is read once. The generic connector resolves its
  // mapping per delivery; reparsing every YAML file would waste CPU.
  // Each caller gets its own maps, so one that edits them changes nothing
  // shared; another directory is read fresh every time.
  if (!isBuiltin(dir)) return readCatalogue(dir);
  const key = resolve(dir);
  let read = builtinCache.get(key);
  if (read === undefined) {
    read = readCatalogue(key);
    builtinCache.set(key, read);
  }
  return { byId: new Map(read.byId), files: new Map(read.files) };
}
const builtinCache = new Map<string, Catalogue>();

/** The package's own mappings (the catalogue, `pieces/`, `enrichment/`, `sinks/`). */
export function isBuiltin(dir: string): boolean {
  const root = resolve(builtinCatalogueDir());
  const target = resolve(dir);
  return target === root || target.startsWith(`${root}${sep}`);
}

function readCatalogue(dir: string): Catalogue {
  const byId = new Map<string, Mapping>();
  const files = new Map<string, string>();
  const names = readdirSync(dir)
    .filter((n) => n !== 'role-addresses.yaml' && (n.endsWith('.yaml') || n.endsWith('.yml')))
    .sort();
  for (const name of names) {
    const file = join(dir, name);
    const mapping = loadMappingFile(file);
    const expected = name.replace(/\.ya?ml$/, '');
    if (mapping.id !== expected) {
      throw new MappingError(file, `declares id \`${mapping.id}\` but is named \`${expected}\``);
    }
    const clash = files.get(mapping.id);
    if (clash !== undefined)
      throw new MappingError(file, `id \`${mapping.id}\` is also in ${clash}`);
    byId.set(mapping.id, mapping);
    files.set(mapping.id, file);
  }
  return { byId, files };
}

/** One mapping by id, with the known ids in the error when it is not there. */
export function mappingById(id: string, catalogue: Catalogue = loadCatalogue()): Mapping {
  const mapping = catalogue.byId.get(id);
  if (mapping === undefined) {
    const known = [...catalogue.byId.keys()].sort().join(', ');
    throw new Error(`unknown mapping \`${id}\`. The catalogue has: ${known || '(nothing)'}`);
  }
  return mapping;
}
