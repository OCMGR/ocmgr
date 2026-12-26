import { useId, useState } from 'react';
import { ApiError } from '../api/client.js';
import { useCreateWorkspace, useWorkspaceSettings } from '../api/queries/workspace.js';
import { useScreenScope } from '../api/screen-request.js';
import { activeWorkspace, useSession, useSwitchWorkspace } from '../api/session.js';
import { Field, inputClass } from './Field.js';
import { Overlay } from './Overlay.js';
import { Control } from './primitives.js';

export function NewWorkspace({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const settings = useWorkspaceSettings();
  const create = useCreateWorkspace();
  const switching = useSwitchWorkspace();
  const currentScreen = useScreenScope();
  const [name, setName] = useState('');
  const [error, setError] = useState<Error>();
  const errorId = useId();
  const current = activeWorkspace(session.data);
  const limit = settings.data?.workspaceLimit;
  const busy = create.isPending || switching.isPending;

  async function submit() {
    if (busy || !name.trim()) return;
    setError(undefined);
    try {
      const workspace = create.data ?? (await create.mutateAsync({ name: name.trim() }));
      if (!currentScreen()) return;
      await switching.mutateAsync(workspace.id);
      onClose();
    } catch (err) {
      if (currentScreen())
        setError(err instanceof Error ? err : new Error('Could not create workspace.'));
    }
  }

  return (
    <Overlay
      title="New workspace"
      description={`Its own sources, members and keys. Nothing is copied from ${current?.name ?? 'this workspace'}.`}
      width="max-w-[440px]"
      form
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="px-6 pt-5">
          <Field label="Name">
            <input
              // biome-ignore lint/a11y/noAutofocus: an explicitly opened modal starts in its only field.
              autoFocus
              className={inputClass}
              value={name}
              readOnly={!!create.data}
              maxLength={80}
              required
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          {error && (
            <p id={errorId} role="alert" className="mt-1.5 text-fine text-ink">
              {create.data ? `Created ${create.data.name}. Could not open it. ` : ''}
              {error.message}
              {error instanceof ApiError && error.hint ? ` ${error.hint}` : ''}
            </p>
          )}
        </div>
        {limit && (
          <div className="px-6 pt-5">
            <dl
              aria-label="Workspaces on this instance"
              className="flex flex-col gap-2.5 rounded-panel bg-panel px-3.5 py-3"
            >
              <div className="flex gap-3">
                <dt className="w-[88px] shrink-0 text-fine text-muted">Workspaces</dt>
                <dd className="text-cell text-ink">
                  {create.data
                    ? `${limit.used} of ${limit.max}`
                    : `${limit.used + 1} of ${limit.max} after this one`}
                </dd>
              </div>
            </dl>
          </div>
        )}
        <div className="flex justify-end gap-2 p-6">
          <Control onClick={onClose}>Cancel</Control>
          <Control type="submit" variant="accent" disabled={!name.trim() || busy}>
            {switching.isPending
              ? 'Opening…'
              : create.isPending
                ? 'Creating…'
                : create.data
                  ? 'Open workspace'
                  : 'Create workspace'}
          </Control>
        </div>
      </form>
    </Overlay>
  );
}
