import { useRef, useState } from 'react';
import type { WorkspaceSettings } from '../../api/client.js';
import { useSetWorkspaceLogo } from '../../api/queries/workspace.js';
import { activeWorkspace, useSession } from '../../api/session.js';
import { sourceName } from '../../lib/language.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { Control } from '../../ui/primitives.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import { WorkspaceAvatar } from '../../ui/WorkspaceAvatar.js';
import { message } from './shared.js';

type Logo = WorkspaceSettings['logo'];

const TITLE = { upload: 'Uploaded logo', connection: '', initials: 'Showing initials' };

function titleOf(logo: Logo): string {
  return logo.source === 'connection' && logo.foundFrom !== null
    ? `From ${sourceName(logo.foundFrom)}`
    : TITLE[logo.source ?? 'initials'];
}

/** What the person can do next, in the words of the logo they are looking at. */
function detailOf(logo: Logo, isOwner: boolean): string {
  if (!isOwner) return 'Only a workspace owner can change the logo.';
  if (logo.source === 'connection') return 'Upload your own image to replace it.';
  if (logo.source === null) return 'Upload an image, or connect a source that has a logo.';
  return logo.foundFrom === null
    ? 'Remove it to go back to your initials.'
    : `Remove it to go back to the one from ${sourceName(logo.foundFrom)}.`;
}

/**
 * The workspace's logo. It saves as soon as a file is chosen, apart from the
 * form below it, because there is nothing to review between the two.
 */
export function WorkspaceLogo({
  logo,
  isOwner,
}: {
  /** Undefined until the settings have been read. */
  logo: Logo | undefined;
  isOwner: boolean;
}) {
  const session = useSession();
  const save = useSetWorkspaceLogo();
  const file = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const change = (next: File | null) => {
    setUploading(next !== null);
    save.mutate(next);
  };
  const busy = save.isPending;
  const uploaded = logo?.source === 'upload';
  return (
    <SettingsSection title="Logo" description="Shown beside the workspace name for everyone here.">
      <div className="flex flex-wrap items-center gap-4">
        <WorkspaceAvatar workspace={activeWorkspace(session.data)} size={56} />
        {logo !== undefined && (
          <div className="min-w-0 flex-1" aria-live="polite">
            <p className="text-row font-medium text-ink">
              {busy ? (uploading ? 'Uploading…' : 'Removing…') : titleOf(logo)}
            </p>
            <p className="text-fine text-muted">
              {busy && uploading
                ? 'The new logo appears when it is ready.'
                : detailOf(logo, isOwner)}
            </p>
          </div>
        )}
        {isOwner && logo !== undefined && (
          <div className="flex items-center gap-2 max-md:w-full">
            <input
              ref={file}
              type="file"
              aria-label="Logo image"
              accept="image/png,image/jpeg,image/gif,image/webp"
              className="hidden"
              onChange={(e) => {
                const chosen = e.target.files?.[0];
                e.target.value = '';
                if (chosen) change(chosen);
              }}
            />
            <Control disabled={busy} onClick={() => file.current?.click()}>
              {uploaded ? 'Replace logo' : 'Upload logo'}
            </Control>
            {uploaded && (
              <Control variant="ghost" disabled={busy} onClick={() => change(null)}>
                Remove
              </Control>
            )}
          </div>
        )}
      </div>
      <ErrorLine>{save.isError && message(save.error)}</ErrorLine>
    </SettingsSection>
  );
}
