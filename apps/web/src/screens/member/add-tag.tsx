import { Overlay } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';
import { useAddTag } from './use-add-tag.js';

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

export function AddTag({
  busy,
  onClose,
  onAdd,
}: {
  busy: boolean;
  onClose: () => void;
  onAdd: (tag: string) => Promise<void>;
}) {
  const { tag, setTag, failure, setFailure } = useAddTag();

  return (
    <Overlay
      title="Add a tag"
      onClose={() => {
        if (!busy) onClose();
      }}
      width="max-w-[480px]"
    >
      <label className="flex flex-col gap-1.5">
        <span className="text-base text-muted">Tag name</span>
        <input
          disabled={busy}
          value={tag}
          onChange={(e) => setTag(e.target.value)}
          placeholder="champion"
          className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent"
        />
      </label>
      <p className="text-fine text-muted">
        A name nobody has used yet creates the tag. <code className="font-mono">team</code> is
        reserved: it marks somebody as one of your own, and takes them out of the community counts.
      </p>
      {failure !== null && <p className="text-base text-ink">{failure}</p>}
      <div className="flex items-center gap-2">
        <Control
          variant="solid"
          disabled={busy || tag.trim() === ''}
          onClick={() => {
            setFailure(null);
            onAdd(tag.trim()).catch((err: unknown) =>
              setFailure(err instanceof Error ? err.message : String(err)),
            );
          }}
        >
          {busy ? 'Writing…' : 'Add tag'}
        </Control>
        <Control variant="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </Control>
      </div>
    </Overlay>
  );
}
