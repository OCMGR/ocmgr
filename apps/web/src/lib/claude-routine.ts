type Routine = { target: string | null; config?: Record<string, string> };

const triggerOf = (routine: Routine) =>
  routine.target?.match(/\/routines\/(trig_[A-Za-z0-9_-]+)\/fire$/)?.[1];

/** What a routine is called: the first line of its own instructions, else its trigger. */
export function routineLabel(routine: Routine) {
  const instructions = routine.config?.instructions?.trim().split('\n')[0] ?? '';
  if (instructions !== '')
    return instructions.length > 60 ? `${instructions.slice(0, 59)}…` : instructions;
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
