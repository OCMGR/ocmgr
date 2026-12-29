import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  addPasskey,
  listPasskeys,
  type Passkey,
  passkeysSupported,
  removePasskey,
  renamePasskey,
} from '../../api/passkeys.js';
import { useSessionScope } from '../../api/screen-request.js';
import { useEditForm } from '../../lib/use-edit-form.js';
import { EditConflicts } from '../../ui/EditConflicts.js';
import { TextInput } from '../../ui/Field.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';
import { FactorError } from './fields.js';

export function Passkeys({
  email,
  onCodes,
  onChange,
}: {
  email: string;
  onCodes(codes: string[]): void;
  onChange(): void;
}) {
  const keys = useQuery({ queryKey: ['auth', 'passkeys'], queryFn: listPasskeys });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [removing, setRemoving] = useState<Passkey | null>(null);
  const [renaming, setRenaming] = useState<Passkey | null>(null);

  const supported = passkeysSupported();
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (renaming) void keys.refetch();
      else await keys.refetch();
      onChange();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="border-t border-rule px-4 py-3">
      <div className="flex min-h-row flex-wrap items-center gap-4">
        <div className="min-w-0 grow">
          <p className="font-medium">Passkeys</p>
          <p className="text-fine text-muted">Sign in with your fingerprint, face or device PIN.</p>
          {!supported && (
            <p className="text-fine text-muted">
              This browser cannot use passkeys. Try a supported browser on HTTPS or localhost.
            </p>
          )}
        </div>
        <Control
          disabled={busy || !supported}
          onClick={() =>
            void run(async () => {
              const result = await addPasskey();
              if (result.backupCodes) onCodes(result.backupCodes);
            })
          }
        >
          Add passkey
        </Control>
      </div>
      {!removing && !renaming && (
        <FactorError error={error ?? keys.error} email={email} callback="/account" />
      )}
      {keys.data?.map((key) => (
        <div
          key={key.id}
          className="flex min-h-row flex-wrap items-center gap-4 border-t border-rule py-3"
        >
          <div className="min-w-0 grow">
            <p className="font-medium">{key.name}</p>
            <p className="text-fine text-muted">
              Added {new Date(key.createdAt).toLocaleDateString()} ·{' '}
              {key.lastUsedAt
                ? `Last used ${new Date(key.lastUsedAt).toLocaleDateString()}`
                : 'Never used'}{' '}
              · {key.backedUp ? 'Synced' : 'This device'}
            </p>
          </div>
          <Control
            disabled={busy}
            onClick={() => {
              setError(null);
              setRenaming(key);
            }}
          >
            Rename
          </Control>
          <Control
            disabled={busy}
            onClick={() => {
              setError(null);
              setRemoving(key);
            }}
          >
            Remove
          </Control>
        </div>
      ))}
      {removing && (
        <Overlay
          title={`Remove ${removing.name}?`}
          width="max-w-[480px]"
          onClose={() => setRemoving(null)}
        >
          <p className="text-base leading-5 text-muted">
            This passkey will stop working. If it is your last factor, workspaces that require
            two-factor will ask you to set it up again.
          </p>
          <FactorError error={error} email={email} callback="/account" />
          <div className="flex justify-end gap-2">
            <Control variant="ghost" onClick={() => setRemoving(null)}>
              Cancel
            </Control>
            <Control
              variant="solid"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await removePasskey(removing.id);
                  setRemoving(null);
                })
              }
            >
              {busy ? 'Remove passkey…' : 'Remove passkey'}
            </Control>
          </div>
        </Overlay>
      )}
      {renaming && (
        <RenamePasskey
          passkey={keys.data?.find((k) => k.id === renaming.id) ?? renaming}
          busy={busy}
          error={error}
          email={email}
          close={() => setRenaming(null)}
          run={run}
        />
      )}
    </div>
  );
}

function RenamePasskey({
  passkey,
  busy,
  error,
  email,
  close,
  run,
}: {
  passkey: Passkey;
  busy: boolean;
  error: unknown;
  email: string;
  close: () => void;
  run: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const client = useQueryClient();
  const current = useSessionScope();
  const form = useEditForm(passkey.id, { name: passkey.name }, { pending: busy });
  const { value: name, setValue: setName } = form.field('name');
  return (
    <Overlay
      title="Rename passkey"
      onClose={() => {
        if (!busy) close();
      }}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            await renamePasskey(passkey.id, name.trim());
            if (!current()) return;
            client.setQueryData<Passkey[]>(['auth', 'passkeys'], (keys) =>
              keys?.map((k) => (k.id === passkey.id ? { ...k, name: name.trim() } : k)),
            );
            close();
          });
        }}
      >
        <FactorError error={error} email={email} callback="/account" />
        <label htmlFor="passkey-name">Name</label>
        <TextInput
          id="passkey-name"
          disabled={busy}
          value={name}
          maxLength={100}
          onChange={(event) => setName(event.target.value)}
        />
        <EditConflicts
          conflicts={form.conflicts}
          labels={{ name: 'Name' }}
          disabled={busy}
          reset={form.resetConflicts}
          overwrite
        />
        <Control type="submit" disabled={busy || !name.trim()}>
          Save
        </Control>
      </form>
    </Overlay>
  );
}
