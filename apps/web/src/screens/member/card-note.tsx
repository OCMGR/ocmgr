import { useId } from 'react';
import { Field, TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';

/** The sender's own line above a card, and what is wrong with it. */
export function CardNote({
  label,
  placeholder,
  disabled,
  value,
  problem,
  onChange,
}: {
  label: string;
  placeholder?: string;
  disabled: boolean;
  value: string;
  problem: string | undefined;
  onChange: (note: string) => void;
}) {
  const problemId = useId();
  return (
    <>
      <Field label={label}>
        <TextInput
          aria-invalid={!!problem}
          aria-describedby={problem && problemId}
          disabled={disabled}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
        />
      </Field>
      <ErrorLine id={problemId}>{problem}</ErrorLine>
    </>
  );
}
