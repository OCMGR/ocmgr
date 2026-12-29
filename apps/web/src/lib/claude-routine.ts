import { textPrefix } from '@ocmgr/core/text';

type Routine = { target: string | null; config?: Record<string, string> };

// Match the full RoutineUrl contract. Only URL-unreserved characters enter the path.
function triggerOf({ target }: Routine) {
  if (typeof target !== 'string' || target.length > 500) return undefined;
  return target.match(
    /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/(trig_[A-Za-z0-9_-]+)\/fire$/,
  )?.[1];
}

/** What a routine is called: the first line of its own instructions, else its trigger. */
export function routineLabel(routine: Routine) {
  const instructions = routine.config?.instructions?.trim().split('\n')[0] ?? '';
  if (instructions !== '')
    return instructions.length > 60 ? `${textPrefix(instructions, 59)}…` : instructions;
  const trigger = triggerOf(routine);
  return trigger === undefined ? 'Claude routine' : `Routine ${trigger}`;
}

/**
 * The routine's page in Claude. The Fire URL Datum stores only answers a POST
 * carrying the routine's token, so it is never a link.
 */
export function routinePage(routine: Routine) {
  const trigger = triggerOf(routine);
  return trigger === undefined
    ? undefined
    : {
        href: `https://claude.ai/code/routines/${trigger}`,
        label: 'Open routine in Claude ↗',
      };
}
