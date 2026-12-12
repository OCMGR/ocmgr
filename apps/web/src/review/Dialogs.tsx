import { useState } from 'react';
import { docsUrl } from '../lib/docs.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, Kbd } from '../ui/primitives.js';

export function ReasonPrompt({
  initial,
  placeholder,
  onClose,
  onSave,
}: {
  initial: string;
  placeholder: string;
  onClose: () => void;
  /** `undefined` means "no reason of my own": the decision records the default. */
  onSave: (reason: string | undefined) => void;
}) {
  const [value, setValue] = useState(initial);
  /*
   * No tooltip on the field: a linked explanation would open a second dialog
   * named "Reason" when the field takes focus.
   */
  return (
    <Overlay title="Reason for the next decision" onClose={onClose} width="max-w-[560px]" instant>
      <label className="flex flex-col gap-1.5">
        <span className="text-fine text-muted">
          Stored on the link, the "not the same" record and the History row, for the next reviewer.
          Used by your next decision — one pair, or one batch merge — then cleared.{' '}
          <a href={docsUrl('members/review', 'make-a-decision')} className="text-accent-text">
            Learn more →
          </a>
        </span>
        <textarea
          aria-label="Reason"
          value={value}
          placeholder={placeholder}
          onChange={(e) => setValue(e.target.value)}
          rows={3}
          // biome-ignore lint/a11y/noAutofocus: the overlay exists to take this one field.
          autoFocus
          className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
        />
      </label>
      <div className="flex items-center gap-2">
        <Control
          variant="solid"
          onClick={() => {
            onSave(value.trim() === '' ? undefined : value.trim());
            onClose();
          }}
        >
          Use this reason
        </Control>
        <Control variant="ghost" onClick={onClose}>
          Cancel
        </Control>
      </div>
    </Overlay>
  );
}

// ---------------------------------------------------------------------------
// Help (?)
// ---------------------------------------------------------------------------

const KEYS: [string, string][] = [
  ['J', 'Next pair'],
  ['K', 'Previous pair'],
  ['M', 'Yes, same person — writes one link, undoable for eight seconds and after'],
  ['N', 'No — records that these are different people, so nothing proposes them again'],
  ['S', 'Skip — comes back only when the score climbs by 0.10'],
  ['R', 'Write the reason stored with your next decision (one pair or one batch)'],
  ['B', 'Focus Merge selected'],
  ['X', 'Toggle the selected high-confidence pair'],
  ['E', 'How this score was calculated — the same as pressing the score itself'],
  ['?', 'This card'],
];

export function Help({ onClose }: { onClose: () => void }) {
  return (
    <Overlay title="Keys" onClose={onClose} width="max-w-[560px]" instant>
      <dl className="m-0 flex flex-col gap-2.5">
        {KEYS.map(([key, what]) => (
          <div key={key} className="flex items-baseline gap-3">
            <dt className="w-8 shrink-0">
              <Kbd boxed>{key}</Kbd>
            </dt>
            <dd className="m-0 text-base text-ink">{what}</dd>
          </div>
        ))}
      </dl>
    </Overlay>
  );
}
