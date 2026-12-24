import { useCallback } from 'react';
import { Field, TextInput } from './Field.js';
import { Control, CopyIcon } from './primitives.js';
import { useToast } from './Toast.js';

/**
 * Copy text and say so. The toast is the same wherever the copy started,
 * because a menu closes before it could show anything itself. `what` names
 * the thing when it isn't in front of the person ("Client ID"), and `failed`
 * says what to do instead when the browser refuses and selecting the text
 * isn't it. It answers whether the browser allowed it.
 */
export function useCopy(): (
  text: string,
  options?: { what?: string | undefined; failed?: string | undefined },
) => Promise<boolean> {
  const toast = useToast();
  return useCallback(
    async (text, { what, failed } = {}) => {
      try {
        await navigator.clipboard.writeText(text);
        toast({ message: what ? `${what} copied.` : 'Copied.' });
        return true;
      } catch {
        toast({
          message: failed ?? 'Could not copy. Select the text and copy it.',
          tone: 'error',
        });
        return false;
      }
    },
    [toast],
  );
}

/** The one copy button (DESIGN.md, "Copy"): the icon, then "Copy" and at most two more words. */
export function CopyButton({
  value,
  label,
  what,
  failed,
  children = 'Copy',
  variant = 'outline',
}: {
  value: string;
  /** What a screen reader hears when the words don't say what is copied: "Copy sign-in URL". */
  label?: string;
  what?: string;
  failed?: string | undefined;
  children?: string;
  variant?: 'outline' | 'ghost' | 'accent';
}) {
  const copy = useCopy();
  return (
    <Control
      variant={variant}
      aria-label={label}
      onClick={() => void copy(value, { what, failed })}
    >
      <CopyIcon />
      {children}
    </Control>
  );
}

/** A value to take somewhere else: a read-only mono field with its copy button beside it. */
export function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <Field label={label} as="div">
      <div className="flex min-w-0 gap-2">
        <TextInput aria-label={label} readOnly mono value={value} className="grow" />
        <CopyButton
          value={value}
          // "Copy client ID", but "Copy SCIM base URL".
          label={`Copy ${label.replace(/^[A-Z](?=[a-z])/, (first) => first.toLowerCase())}`}
        />
      </div>
    </Field>
  );
}

/** Native share when available; copying remains available in every browser. */
export function useShareLink() {
  const copy = useCopy();
  return async (url: string, title: string) => {
    if (navigator.share) {
      try {
        await navigator.share({ title, url });
        return;
      } catch (error) {
        if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')
          return;
      }
    }
    await copy(url);
  };
}
