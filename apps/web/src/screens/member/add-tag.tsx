import { useCanTag } from '../../api/permissions.js';
import { Field, TextInput } from '../../ui/Field.js';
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
  const canTag = useCanTag();
  const refused = tag.trim().toLowerCase() === 'team' && !canTag('team');
  const ready = !busy && tag.trim() !== '' && !refused;

  return (
    <Overlay
      title="Add a tag"
      onClose={() => {
        if (!busy) onClose();
      }}
      width="max-w-[480px]"
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready) return;
          setFailure(null);
          onAdd(tag.trim()).catch((err: unknown) =>
            setFailure(err instanceof Error ? err.message : String(err)),
          );
        }}
      >
        <Field label="Tag name">
          <TextInput
            autoFocus
            disabled={busy}
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            placeholder="champion"
          />
        </Field>
        <p className="text-fine text-muted">
          A name nobody has used yet creates the tag. <code className="font-mono">team</code> is
          reserved: it marks somebody as one of your own, and takes them out of the community
          counts. {!canTag('team') && 'Only an owner can add it.'}
        </p>
        {failure !== null && <p className="text-base text-ink">{failure}</p>}
        <div className="flex items-center gap-2">
          <Control type="submit" variant="solid" disabled={!ready}>
            {busy ? 'Writing…' : 'Add tag'}
          </Control>
          <Control variant="ghost" disabled={busy} onClick={onClose}>
            Cancel
          </Control>
        </div>
      </form>
    </Overlay>
  );
}
