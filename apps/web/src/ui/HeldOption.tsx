import { missingChoice } from '../lib/use-edit-form.js';

/** A select without a matching option silently displays its first item. */
export function HeldOption({
  value,
  choices,
  loaded = true,
  requireReselection = false,
  label = value,
  unavailable = `${label} (unavailable)`,
}: {
  value: string;
  choices: readonly string[];
  loaded?: boolean;
  /** A one-shot send must clear the selection before the user can retry. */
  requireReselection?: boolean;
  label?: string;
  unavailable?: string;
}) {
  if (!missingChoice(value, choices)) return null;
  return (
    <option disabled value={requireReselection ? '' : value}>
      {loaded ? unavailable : label}
    </option>
  );
}
