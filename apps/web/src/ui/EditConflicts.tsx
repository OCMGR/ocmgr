import { ErrorLine } from './FormMessage.js';
import { Control } from './primitives.js';

export function EditConflicts({
  conflicts,
  labels,
  reset,
  disabled,
  subject,
  overwrite,
  button = 'Reset conflicting edits',
}: {
  conflicts: readonly string[];
  labels: Record<string, string>;
  reset: () => void;
  disabled: boolean;
  subject?: string;
  overwrite?: boolean;
  button?: string;
}) {
  if (!conflicts.length) return null;
  const names = conflicts
    .map(
      (key) =>
        labels[key] ??
        key
          .replaceAll('_', ' ')
          .replace(/([a-z])([A-Z])/g, (_, lower, c) => `${lower} ${c.toLowerCase()}`)
          .trim(),
    )
    .join(', ');
  return (
    <>
      <ErrorLine>
        {subject
          ? `${subject} changed while you were editing ${names}.`
          : `${names} changed elsewhere.`}
        {overwrite && ' Saving will replace the newer value.'}
      </ErrorLine>
      <Control type="button" disabled={disabled} onClick={reset}>
        {button}
      </Control>
    </>
  );
}
