import { ErrorLine } from './FormMessage.js';
import { Control } from './primitives.js';

export function EditConflicts<K extends string>({
  conflicts,
  labels,
  reset,
  disabled,
  subject,
  overwrite,
  button = 'Reset conflicting edits',
}: {
  conflicts: readonly K[];
  labels: Record<NoInfer<K>, string>;
  reset: () => void;
  disabled: boolean;
  subject?: string;
  overwrite?: boolean;
  button?: string;
}) {
  if (!conflicts.length) return null;
  const names = conflicts.map(
    (key) =>
      labels[key] ??
      key
        .replaceAll('_', ' ')
        .replace(/([a-z])([A-Z])/g, (_, lower, c) => `${lower} ${c.toLowerCase()}`)
        .trim(),
  );
  const uniqueNames = [...new Set(names)].join(', ');
  return (
    <>
      <ErrorLine>
        {subject
          ? `${subject} changed while you were editing ${uniqueNames}.`
          : `${uniqueNames} changed elsewhere.`}
        {overwrite && ' Saving will replace the newer value.'}
      </ErrorLine>
      <Control type="button" disabled={disabled} onClick={reset}>
        {button}
      </Control>
    </>
  );
}
