import { z } from 'zod';

const UNION_MESSAGE_LIMIT = 600;

/** What each alternative of a union wanted. Zod's own message is "Invalid input". */
function unionMessage(errors: readonly (readonly z.core.$ZodIssue[])[]): string | undefined {
  const first = errors.flatMap((issues) => issues.slice(0, 1));
  const wanted = new Set(
    first.map(({ message, path }) => (path.length ? `${path.join('.')}: ${message}` : message)),
  );
  // Zod states each simple branch in full; say what was received once.
  const kinds = first.map(({ code, path, message }) =>
    !path.length && (code === 'invalid_type' || code === 'invalid_value')
      ? /^Invalid input: expected (.+?)(?:, received (\w+))?$/.exec(message)
      : null,
  );
  const expected = new Set(kinds.map((kind) => kind?.[1]));
  const received = new Set(kinds.flatMap((kind) => (kind?.[2] ? [kind[2]] : [])));
  const message =
    kinds.every((kind) => kind !== null) && received.size === 1
      ? `Invalid input: expected ${[...expected].join(' or ')}, received ${[...received][0]}`
      : [...wanted].join('; or ');
  if (!message) return undefined;
  return message.length > UNION_MESSAGE_LIMIT
    ? `${message.slice(0, UNION_MESSAGE_LIMIT - 1)}…`
    : message;
}

/** Add key guidance to the existing validators, including nested input objects.
 * Clone instead of mutating engine schemas also used for output serialization. */
export function inputKeyHints<I extends z.ZodType>(input: I, toolName: string): I {
  const seen = new Map<z.ZodType, z.ZodType>();
  const visit = (schema: z.ZodType): z.ZodType => {
    const existing = seen.get(schema);
    if (existing) return existing;
    seen.set(schema, schema);
    let result: z.ZodType;
    if (schema instanceof z.ZodObject) {
      const previous = schema.def.error as z.core.$ZodErrorMap | undefined;
      result = schema.clone({
        ...schema.def,
        shape: Object.fromEntries(
          Object.entries(schema.shape).map(([key, value]) => [key, visit(value as z.ZodType)]),
        ),
        error: (issue: z.core.$ZodRawIssue) => {
          const specific = previous?.(issue);
          if (specific !== undefined) return specific;
          if (issue.code === 'unrecognized_keys')
            return `Unrecognized key(s): ${issue.keys.join(', ')}. Valid keys: ${Object.keys(schema.shape).join(', ') || '(none)'}. Use explore with ocmgr.help("${toolName}") for the full schema.`;
          return undefined;
        },
      });
    } else {
      const def: typeof schema.def & Record<string, unknown> = { ...schema.def };
      for (const key of [
        'innerType',
        'element',
        'keyType',
        'valueType',
        'in',
        'out',
        'left',
        'right',
      ]) {
        if (def[key] instanceof z.ZodType) def[key] = visit(def[key]);
      }
      if (Array.isArray(def.options))
        def.options = def.options.map((option) =>
          option instanceof z.ZodType ? visit(option) : option,
        );
      if (schema instanceof z.ZodLazy)
        def.getter = () => {
          const inner = schema.def.getter();
          return inner instanceof z.ZodType ? visit(inner) : inner;
        };
      const previous = def.error as z.core.$ZodErrorMap | undefined;
      if (schema instanceof z.ZodUnion)
        def.error = (issue: z.core.$ZodRawIssue) =>
          previous?.(issue) ??
          (issue.code === 'invalid_union' ? unionMessage(issue.errors) : undefined);
      result = schema.clone(def);
    }
    const metadata = schema.meta();
    if (metadata) result = result.meta(metadata);
    seen.set(schema, result);
    return result;
  };
  return visit(input) as I;
}
