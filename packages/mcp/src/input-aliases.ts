import { z } from 'zod';

/** Compatibility spellings for the inconsistent person/source selectors. */
const ALIASES: Record<string, Record<string, string>> = {
  list_presence: { member_id: 'memberId', connection_id: 'connectionId' },
  get_segment_member_status: { member_id: 'memberId' },
  set_segment_member_status: { member_id: 'memberId', member_ids: 'memberIds' },
  inspect_migration: { connection_id: 'connectionId' },
  list_activity: { memberId: 'member_id' },
  merge_members: { memberId: 'member_id', otherMemberId: 'other_member_id' },
  tag_member: { memberId: 'member_id' },
  explain_link: { memberId: 'member_id' },
  'bulk_unmerge.filter': { connectionId: 'connection_id', memberId: 'member_id' },
  get_review_queue: { connectionId: 'connection', connection_id: 'connection' },
};

/** Include compatibility spellings when a REST path supplies a canonical input. */
export function providedInputKeys(name: string, keys: readonly string[] = []): string[] {
  return [
    ...new Set([
      ...keys,
      ...Object.entries(ALIASES[name] ?? {})
        .filter(([, canonical]) => keys.includes(canonical))
        .map(([alias]) => alias),
    ]),
  ];
}

// All selectors above are UUIDs or ordered UUID lists. Preserve the spelling
// supplied to the handler, comparing only the IDs case-insensitively.
function sameSelector(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((id, i) => sameSelector(id, b[i]));
  return (
    a === b ||
    (typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase())
  );
}

export function inputAliases<I extends z.ZodType>(name: string, input: I): I {
  if (name === 'bulk_unmerge' && input instanceof z.ZodObject)
    return input.safeExtend({
      filter: inputAliases('bulk_unmerge.filter', input.shape.filter),
    }) as unknown as I;
  const aliases = ALIASES[name];
  if (!aliases || !(input instanceof z.ZodObject)) return input;
  const original: z.ZodObject = input;
  const shape = { ...original.shape };
  const active = Object.entries(aliases).filter(([, key]) => shape[key]);
  for (const [alias, key] of active) {
    shape[alias] = original.shape[key]
      .optional()
      .describe(`Alias for ${key}; use either spelling.`);
    // Either spelling satisfies a required selector, which JSON Schema's
    // `required` cannot say, so its description does.
    const canonical: z.ZodType = original.shape[key];
    shape[key] = canonical.safeParse(undefined).success
      ? canonical.optional()
      : canonical
          .optional()
          .describe(
            [canonical.description, `Required unless ${alias} is given.`].filter(Boolean).join(' '),
          );
  }
  const normalize = (value: Record<string, unknown>) => {
    const result = { ...value };
    for (const [alias, key] of active) {
      if (result[alias] !== undefined) result[key] ??= result[alias];
      delete result[alias];
    }
    return result;
  };
  // overwrite preserves an object schema on the SDK wire while passing the
  // canonical shape to existing handlers. Conflicting spellings never win silently.
  const result = z
    .strictObject(shape)
    .superRefine(
      (value, ctx) => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
        const seen: Record<string, unknown> = { ...value };
        for (const [alias, key] of active) {
          if (seen[alias] === undefined) continue;
          if (seen[key] !== undefined && !sameSelector(seen[key], seen[alias]))
            ctx.addIssue({
              code: 'custom',
              path: [alias],
              message: `${alias} and ${key} must agree; supply one spelling.`,
            });
          seen[key] ??= seen[alias];
        }
        const parsed = original.safeParse(normalize(value));
        if (parsed.success) return;
        // The shape above has already reported what is wrong with a field somebody
        // supplied; what it cannot see is a missing selector or a cross-field rule.
        const canonicalKey = new Map<PropertyKey | undefined, string>(active);
        const key = (issue: z.core.$ZodIssue) => {
          const [first, ...rest] = issue.path;
          return JSON.stringify([
            canonicalKey.get(first) ?? first,
            ...rest,
            issue.code,
            // The outer shape may have replaced a union's generic message with branch hints.
            issue.code === 'unrecognized_keys'
              ? issue.keys
              : issue.code === 'invalid_union'
                ? issue.errors
                : issue.message,
          ]);
        };
        const reported = new Set(
          ctx.issues.map((issue) =>
            key(z.core.util.finalizeIssue({ ...issue }, undefined, z.config())),
          ),
        );
        for (const issue of parsed.error.issues)
          if (!reported.has(key(issue))) ctx.addIssue({ ...issue });
        // Run beside a field the shape refused, so one answer names every problem.
      },
      { when: () => true },
    )
    // This still runs after the refinement above refused the value. Throwing here
    // would replace its issues with a bare ZodError, so leave a refused value be.
    .overwrite((value) => {
      const parsed = original.safeParse(normalize(value));
      return parsed.success ? parsed.data : value;
    });
  const metadata = original.meta();
  return (metadata ? result.meta(metadata) : result) as unknown as I;
}
