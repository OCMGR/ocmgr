import {
  type AriaAttributes,
  cloneElement,
  type InputHTMLAttributes,
  isValidElement,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useId,
} from 'react';
import { ChevronDown, cx, describedBy, SearchIcon } from './primitives.js';

/**
 * The box `TextInput`, `Select` and `SearchInput` share: 32px tall, the same
 * height as a `Control` so a box and a button share a baseline in a toolbar,
 * 10px of side padding, 13px text and a muted placeholder.
 */
export const inputClass =
  'h-control rounded-control border border-input-rule bg-ground px-2.5 text-base text-ink outline-none placeholder:text-muted focus:border-accent disabled:text-muted';

/**
 * The one text box (DESIGN.md, "Field"). A screen gives it a width and
 * nothing else; `mono` is for a value that is copied or compared character by
 * character, such as a key, a URL or a query. Inside a `Field` it needs no
 * label of its own.
 */
export function TextInput({
  className,
  mono = false,
  ref,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'className'> & {
  /** Width and layout only. */
  className?: string | undefined;
  mono?: boolean;
  ref?: Ref<HTMLInputElement> | undefined;
}) {
  return (
    <input
      {...props}
      ref={ref}
      className={cx(inputClass, 'min-w-0', mono && 'font-mono text-fine', className)}
    />
  );
}

/** HTML allows longer years, but instant filters require YYYY-MM-DD. */
export function DateFilterInput({
  value,
  onChange,
  max = '9999-12-31',
  ...props
}: AriaAttributes &
  Pick<InputHTMLAttributes<HTMLInputElement>, 'onBlur' | 'onKeyDown'> & {
    value: string;
    max?: string;
    onChange: (day: string) => void;
  }) {
  return (
    <TextInput
      {...props}
      type="date"
      max={max}
      value={value}
      onChange={(event) => {
        const day = event.target.value;
        if (!day || (day.length === 10 && day <= max)) onChange(day);
      }}
    />
  );
}

const CONTROLS = new Set(['input', 'select', 'textarea']);

/**
 * A label above its control: 12px muted, 6px above the box. Fields in one form
 * sit 16px apart (`gap-4`); groups of fields 28px (`gap-7`).
 */
export function Field({
  label,
  hint,
  children,
  className,
  as: As = 'label',
}: {
  label: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
  /** `div` when the field holds more than one control, which a label cannot name. */
  as?: 'label' | 'div';
}) {
  const hintId = useId();
  // The hint describes the control rather than joining its name. That needs the
  // control itself as the child: around a wrapper element the hint stays part
  // of the label, so it is never hidden without being announced.
  const describe =
    As === 'label' &&
    hint != null &&
    isValidElement<AriaAttributes>(children) &&
    (typeof children.type !== 'string' || CONTROLS.has(children.type));
  return (
    <As className={cx('flex min-w-0 flex-col gap-1.5', className)}>
      <span className="text-fine font-medium text-muted">{label}</span>
      {describe
        ? cloneElement(children, {
            'aria-describedby': describedBy(children.props['aria-describedby'], hintId),
          })
        : children}
      {hint != null && (
        <span id={hintId} aria-hidden={describe || undefined} className="text-fine text-muted">
          {hint}
        </span>
      )}
    </As>
  );
}

/**
 * Choices that answer one question: radio cards, or checkboxes. The question is
 * a `<legend>` that looks like a field's label, and `disabled` covers them all.
 */
export function FieldSet({
  legend,
  hint,
  disabled,
  children,
  className,
}: {
  legend: ReactNode;
  /** Under the choices: what is missing, or what a change does. */
  hint?: ReactNode;
  disabled?: boolean | undefined;
  children: ReactNode;
  /** Layout only. */
  className?: string;
}) {
  return (
    <fieldset disabled={disabled} className={cx('flex min-w-0 flex-col gap-2', className)}>
      <legend className="mb-2 text-fine font-medium text-muted">{legend}</legend>
      {children}
      {hint != null && hint !== false && <p className="text-fine text-muted">{hint}</p>}
    </fieldset>
  );
}

/**
 * The one search box: the field above with a 13px glass inside it. The
 * placeholder is a noun ("Search members"), with no trailing ellipsis, and
 * `label` is what a screen reader hears.
 */
export function SearchInput({
  phone = false,
  label,
  className,
  ref,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'className'> & {
  label: string;
  phone?: boolean;
  /** Width and layout only: `w-[220px]`, `grow`. */
  className?: string;
  ref?: Ref<HTMLInputElement>;
}) {
  return (
    <label
      className={cx(
        'flex h-control min-w-0 items-center gap-2 rounded-control border border-input-rule bg-ground px-2.5 text-muted focus-within:border-accent',
        phone && 'max-md:h-search-m max-md:rounded-sheet max-md:border-0 max-md:bg-wash',
        className,
      )}
    >
      <span className="shrink-0" aria-hidden="true">
        <SearchIcon />
      </span>
      <input
        {...props}
        ref={ref}
        type="search"
        aria-label={label}
        className="min-w-0 grow bg-transparent text-base text-ink outline-none placeholder:text-muted"
      />
    </label>
  );
}

/**
 * The one select (DESIGN.md, "Select"): the field's box with a muted chevron
 * at the right. It stays a native `<select>`, so the phone's own picker and
 * every keyboard behaviour come for free. A screen adds a width and nothing
 * else; `label` is what a screen reader hears when no `Field` names it.
 * `fit` makes it as wide as the choice it shows, for one inside a sentence.
 */
export function Select({
  label,
  fit = false,
  className,
  children,
  ref,
  ...props
}: Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className'> & {
  label?: string;
  fit?: boolean;
  /** Width and layout only: `w-[180px]`, `grow`. */
  className?: string;
  ref?: Ref<HTMLSelectElement>;
}) {
  return (
    <span className={cx('relative inline-flex min-w-0', className)}>
      <select
        {...props}
        ref={ref}
        aria-label={label ?? props['aria-label']}
        className={cx(
          inputClass,
          'min-w-0 cursor-pointer appearance-none truncate pr-7 disabled:cursor-not-allowed',
          fit ? 'max-w-full [field-sizing:content]' : 'w-full',
        )}
      >
        {children}
      </select>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted"
      >
        <ChevronDown />
      </span>
    </span>
  );
}

/**
 * The one multi-line box: the field's border, radius and type, 8px of
 * vertical padding, and `rows` lines tall (three by default). It grows only
 * when the person drags it.
 */
export function Textarea({
  className,
  mono = false,
  rows = 3,
  ref,
  ...props
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'className'> & {
  /** Width and layout only. */
  className?: string;
  mono?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  return (
    <textarea
      {...props}
      ref={ref}
      rows={rows}
      className={cx(
        'min-w-0 resize-y rounded-control border border-input-rule bg-ground px-2.5 py-2 text-base text-ink outline-none placeholder:text-muted focus:border-accent disabled:text-muted',
        mono && 'font-mono text-fine',
        className,
      )}
    />
  );
}

/**
 * Keep Enter to save a single line. Shift+Enter starts a multiline value. The box grows with
 * its value, so a long line wraps in view. Without a width it is as wide as its text.
 */
export function CustomFieldInput({
  value,
  className,
  ...props
}: Omit<Parameters<typeof Textarea>[0], 'rows' | 'onKeyDown' | 'value'> & { value: string }) {
  const multiline = /[\r\n]/.test(value);
  return (
    <Textarea
      {...props}
      value={value}
      rows={multiline ? 3 : 1}
      className={cx('max-h-60 [field-sizing:content]', className)}
      onKeyDown={(event) => {
        if (
          event.key === 'Enter' &&
          !multiline &&
          !event.shiftKey &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }
      }}
    />
  );
}
