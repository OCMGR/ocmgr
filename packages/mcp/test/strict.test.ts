/**
 * Every tool input refuses a field it does not know, and says which one.
 *
 * Silently dropping `destination_userid` for `destination_user_id` would send
 * the engine a rule with no destination and produce "a routing rule needs a
 * destination" — a complaint about a field the caller filled in, three layers
 * below the mistake. Dropping `filter: {channel_id: 'C1'}` would be worse:
 * a filter that matches nothing looks exactly like a quiet fortnight.
 *
 * `z.strictObject` enforces this across REST, the CLI and MCP, which all parse
 * with the schema in `packages/mcp/src`. Every tool's input, and every object
 * nested inside one, must refuse unknown keys, including newly added tools.
 *
 * Outputs are excluded on purpose. They are what ocmgr sends, not what a
 * stranger sent, and a response that gains a field is not a caller's mistake.
 *
 * **One input is deliberately not an object schema, and it passes this suite by
 * being none.** `SegmentFilterSchema` is `z.record(z.string(), z.unknown())`:
 * the filter language is a recursive tree, a `z.lazy` union of it cannot be
 * rendered into `/openapi.json` at all, and a union reports one wrong operator
 * as four failures. So the tree is validated by `parseSegmentFilter` in
 * `@ocmgr/core` instead. `objectsIn` walks a record's `keyType` and `valueType`
 * and finds no object under either, so the record contributes nothing to the
 * strictness check — which would be a hole if nothing else refused a typo
 * inside a filter. The last describe in this file is that "else": the same
 * property, asserted through the parser that actually holds it.
 */
import { safeParseSegmentFilter } from '@ocmgr/core';
import { classifyError } from '@ocmgr/engine';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TOOLS } from '../src/tools.js';

/**
 * Is this schema an object that refuses unknown keys?
 *
 * Read off the `catchall`, which `z.strictObject` sets to `never` and
 * `z.object` leaves undefined. Checking the internals rather than parsing a
 * probe object means a schema with required fields does not have to be
 * satisfied before its strictness can be asked about.
 */
function isStrict(schema: z.ZodObject): boolean {
  const catchall = schema.def.catchall as { def?: { type?: string } } | undefined;
  return catchall?.def?.type === 'never';
}

/**
 * Every object schema reachable from this one, itself included.
 *
 * Walks the wrappers a field is usually written with — optional, nullable,
 * default, array, record, union, the `.describe()` chain — because the typo
 * that matters most is inside `filter` and `destination`, not at the top level.
 *
 * `in`/`out` and `getter` are the three that are easy to leave out and are the
 * reason this walk is worth a test of its own. `.transform()` and `.pipe()`
 * build a `ZodPipe` whose halves are `in` and `out`, and `z.lazy()` holds its
 * schema behind a function. Without following these, a loose object nested
 * inside one would pass this suite undetected. A top-level wrapper would trip the
 * "input is not an object schema" guard below; a nested one would not.
 */
const MAX_DEPTH = 200;

function objectsIn(schema: unknown, seen = new Set<unknown>(), depth = 0): z.ZodObject[] {
  if (depth > MAX_DEPTH) {
    // Not a schema anybody writes: the guard below has stopped working, which
    // is worth saying rather than recursing until the stack ends.
    throw new Error(`objectsIn: ${MAX_DEPTH} levels deep; a lazy schema is not converging`);
  }
  if (typeof schema !== 'object' || schema === null || seen.has(schema)) return [];
  seen.add(schema);
  const def = (schema as { def?: Record<string, unknown> }).def;
  if (def === undefined) return [];
  const found: z.ZodObject[] = [];
  const into = (value: unknown): void => {
    if (Array.isArray(value))
      for (const entry of value) found.push(...objectsIn(entry, seen, depth + 1));
    else found.push(...objectsIn(value, seen, depth + 1));
  };
  if (def.type === 'object') {
    found.push(schema as z.ZodObject);
    for (const shape of Object.values((schema as z.ZodObject).shape)) into(shape);
    // `.catchall(…)` is a schema every *unlisted* key is parsed with, so an
    // object under one is an object a caller can send. `z.strictObject` puts a
    // `ZodNever` here, which walks to nothing.
    into(def.catchall);
    return found;
  }
  // Everything else is a wrapper of some kind; follow whatever it wraps.
  //
  // `in`/`out` are `ZodPipe`'s halves (`.transform()`, `.pipe()`), and
  // `input`/`output` are `ZodFunction`'s. `rest` is a tuple's variadic tail
  // (`z.tuple([…], rest)`), the one part of a tuple that is not in `items`.
  for (const key of [
    'innerType',
    'element',
    'valueType',
    'keyType',
    'left',
    'right',
    'in',
    'out',
    'input',
    'output',
    'rest',
    'options',
    'items',
  ] as const) {
    into(def[key]);
  }
  // `z.lazy()`: the schema exists only once the getter is called.
  //
  // `seen` cannot be the whole guard here. It holds objects by identity, and a
  // getter need not return the same one twice: `const mk = () => z.object({next:
  // z.lazy(mk)})` builds a fresh schema on every call, so nothing is ever seen
  // twice and the walk recurses until the stack ends. The *getter* is the
  // stable thing in that shape, so it goes in `seen` as well; `MAX_DEPTH` above
  // is the backstop for the shape where even that is fresh each time.
  const getter = def.getter;
  if (typeof getter === 'function') {
    if (seen.has(getter)) return found;
    seen.add(getter);
    found.push(...objectsIn((getter as () => unknown)(), seen, depth + 1));
  }
  return found;
}

/**
 * The walker itself, including wrappers absent from tool inputs.
 *
 * A test of a test, which is worth it here: every assertion in the next
 * describe is "`objectsIn` found nothing loose", and a walk that finds nothing
 * because it stopped early passes exactly as loudly as one that found nothing
 * because there is nothing. Each fixture nests one deliberately loose object
 * behind one wrapper; the walk has to come back holding it.
 */
describe('the walk reaches an object however it was wrapped', () => {
  const loose = z.object({ channel_id: z.string() });
  const looseIn = (schema: unknown) => objectsIn(schema).filter((o) => !isStrict(o));

  it.each([
    ['transform', z.strictObject({ filter: loose }).transform((v) => v)],
    ['pipe', z.strictObject({ filter: loose }).pipe(z.any())],
    ['lazy', z.strictObject({ filter: z.lazy(() => loose) })],
    ['lazy at the top', z.lazy(() => z.strictObject({ filter: loose }))],
    // A tuple's variadic tail: everything after the listed `items`, and the one
    // part of a tuple that is not in them.
    ['a tuple rest', z.strictObject({ filter: z.tuple([z.string()], loose) })],
    // `ZodFunction` spells its halves `input`/`output`, not `ZodPipe`'s `in`/`out`.
    [
      'a function argument',
      z.strictObject({ fn: z.function({ input: [loose], output: z.any() }) }),
    ],
    ['a function result', z.strictObject({ fn: z.function({ input: [], output: loose }) })],
  ])('catches a loose object behind %s', (_name, schema) => {
    expect(looseIn(schema)).toHaveLength(1);
  });

  /**
   * `.catchall()` is the schema every key the object does *not* list is parsed
   * with, so an object under one is an object a caller can send. The object
   * branch must walk the catchall as well as the shape before returning.
   *
   * Two, not one: an object with a catchall that is not `never` is by
   * definition not strict, so the carrier is loose as well as its catchall.
   * A schema shaped like this is exactly what this suite exists to refuse.
   */
  it('catches a loose object behind a catchall, and the carrier holding it', () => {
    const found = looseIn(z.strictObject({ filter: z.object({}).catchall(loose) }));
    expect(found).toHaveLength(2);
  });

  it('is satisfied when the nested object is strict', () => {
    const strict = z.strictObject({ filter: z.strictObject({ channel_ids: z.array(z.string()) }) });
    expect(looseIn(strict.transform((v) => v))).toEqual([]);
    // The walk must reach the nested object for the strictness check to hold.
    expect(objectsIn(strict.transform((v) => v))).toHaveLength(2);
  });

  it('terminates on a schema that refers to itself', () => {
    const node: z.ZodType = z.strictObject({ next: z.lazy(() => z.optional(node)) });
    expect(looseIn(node)).toEqual([]);
  });

  /**
   * The recursion the identity guard alone does not stop. `seen` holds what a
   * getter *returned*, and this getter returns a new schema every time — so
   * nothing is ever seen twice. The getter itself is the stable thing, and is
   * what the walk remembers.
   */
  it('terminates on a lazy getter that builds a fresh schema each call', () => {
    const mk = (): z.ZodType => z.strictObject({ next: z.lazy(mk) });
    expect(looseIn(mk())).toEqual([]);
    const looseMk = (): z.ZodType => z.strictObject({ filter: loose, next: z.lazy(looseMk) });
    expect(looseIn(looseMk())).toHaveLength(1);
  });

  /** And where even the getter is fresh, the depth cap says so out loud. */
  it('gives up loudly rather than running out of stack', () => {
    const mk = (): z.ZodType => z.strictObject({ next: z.lazy(() => mk()) });
    expect(() => objectsIn(mk())).toThrow(/not converging/);
  });
});

describe('tool inputs refuse fields they do not know', () => {
  it('has tools to check', () => {
    expect(TOOLS.length).toBeGreaterThan(40);
  });

  it.each(TOOLS.map((t) => [t.name, t] as const))('%s', (name, tool) => {
    const objects = objectsIn(tool.input);
    expect(objects.length, `${name}: input is not an object schema`).toBeGreaterThan(0);
    const loose = objects.filter((o) => !isStrict(o));
    expect(
      loose.length,
      `${name}: ${loose.length} object schema(s) still accept unknown keys. Use z.strictObject, ` +
        'nested objects included — a typo inside `filter` or `destination` is the one that costs a fortnight.',
    ).toBe(0);
  });
});

describe('an unknown field is a USAGE error that names it', () => {
  /**
   * The three surfaces render this differently — 400 over REST, exit 2 at a
   * terminal, a tool error over MCP — but they all render *this*: the engine's
   * one classifier turned loose on the `ZodError` the shared schema threw.
   */
  const usageFor = (schema: z.ZodType, value: unknown) => {
    const parsed = schema.safeParse(value);
    expect(parsed.success).toBe(false);
    return classifyError(parsed.error);
  };

  it('names a misspelled top-level field rather than dropping it', () => {
    const create = TOOLS.find((t) => t.name === 'create_routing_rule');
    expect(create).toBeDefined();
    const classified = usageFor(create?.input as z.ZodType, {
      name: 'New issues',
      source: 'github',
      destination_connection_id: '00000000-0000-4000-8000-000000000000',
      destination_userid: 'U0123456',
    });
    expect(classified.code).toBe('USAGE');
    expect(classified.kind).toBe('invalid_input');
    expect(classified.message).toContain('destination_userid');
  });

  it('names a misspelled field inside a filter, which would otherwise match nothing', () => {
    const create = TOOLS.find((t) => t.name === 'create_routing_rule');
    const classified = usageFor(create?.input as z.ZodType, {
      name: 'New issues',
      source: 'github',
      destination_connection_id: '00000000-0000-4000-8000-000000000000',
      destination_channel_id: 'C0123456',
      filter: { channel_id: 'C0123456' },
    });
    expect(classified.code).toBe('USAGE');
    expect(classified.message).toContain('channel_id');
    // And it says where: a caller reading `filter: …` knows which object to fix.
    expect(classified.message).toContain('filter');
  });

  it('still accepts the call the caller meant', () => {
    const create = TOOLS.find((t) => t.name === 'create_routing_rule');
    expect(
      create?.input.safeParse({
        name: 'New issues',
        source: 'github',
        destination_connection_id: '00000000-0000-4000-8000-000000000000',
        destination_channel_id: 'C0123456',
        filter: { channel_ids: ['C0123456'], not_team: true },
      }).success,
    ).toBe(true);
  });

  it('refuses a misspelled destination volume option without dropping it', () => {
    const volume = TOOLS.find((t) => t.name === 'get_destination_volume');
    const classified = usageFor(volume?.input as z.ZodType, {
      topics: ['member.created'],
      filter: { 'member.created': { source: 'github' } },
    });
    expect(classified.code).toBe('USAGE');
    expect(classified.message).toContain('filter');
    expect(
      volume?.input.safeParse({
        topics: ['member.created'],
        filters: { 'member.created': { source: 'github' } },
      }).success,
    ).toBe(true);
  });
});

/**
 * The strictness of the one input this suite cannot see.
 *
 * `create_segment`, `update_segment` and `preview_segment` carry a filter tree
 * as an opaque object, so `z.strictObject` is not what refuses `chanel_id` in
 * one — `parseSegmentFilter` is, at the engine call, and it is refused with the
 * path in the tree rather than with a complaint about the whole body. That is
 * the same promise the rest of this file makes about every other input, kept by
 * a different mechanism, so it is asserted rather than assumed: an edit that
 * loosens the walker would otherwise leave this file passing while a
 * misspelled key inside a filter matches nobody.
 */
describe('a filter refuses a key it does not know, through the language’s own parser', () => {
  const problems = (filter: unknown) => {
    const parsed = safeParseSegmentFilter(filter);
    return parsed.ok ? [] : parsed.problems;
  };

  it('takes the filter the caller meant', () => {
    expect(
      problems({
        all: [
          { field: 'contact.company', op: 'contains', value: 'Acme' },
          { field: 'contact.last_seen', op: 'within_last', value: { days: 30 } },
        ],
      }),
    ).toEqual([]);
  });

  it('names an unknown key on a condition, and where it is', () => {
    const found = problems({
      all: [
        { field: 'contact.company', op: 'contains', value: 'Acme' },
        { field: 'contact.tags', op: 'any_of', value: ['champion'], wehre: {} },
      ],
    });
    expect(found.some((p) => p.message.includes('wehre'))).toBe(true);
    expect(found.every((p) => p.path.startsWith('all[1]'))).toBe(true);
  });

  it('names a misspelled group key rather than reading it as a condition', () => {
    // `{alll: […]}` has no group key. Report the unrecognised key alone:
    // treating it as a condition would add irrelevant field and operator errors.
    const found = problems({ alll: [{ field: 'contact.company', op: 'is', value: 'Acme' }] });
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain('alll');
  });

  it('refuses a filter that is not an object at all', () => {
    expect(problems('everyone')).toHaveLength(1);
    expect(problems([])).toHaveLength(1);
  });

  it('is what the three tools that carry a filter are parsed by', () => {
    // The Zod side lets the tree through untouched, which is the arrangement
    // this describe exists to justify: no tool may re-state the grammar.
    for (const name of ['create_segment', 'update_segment', 'preview_segment']) {
      const tool = TOOLS.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      const input =
        name === 'preview_segment'
          ? { filter: { field: 'contact.company', op: 'contains', value: 'Acme' } }
          : {
              ...(name === 'update_segment' ? { segment: 'Champions' } : { name: 'Champions' }),
              definition: { filter: { field: 'contact.company', op: 'contains', value: 'Acme' } },
            };
      expect(tool?.input.safeParse(input).success, name).toBe(true);
    }
  });
});
