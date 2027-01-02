import { useEffect, useRef } from 'react';
import type { Workspace } from '../api/auth.js';
import { useSwitchWorkspace } from '../api/session.js';
import { usePageTitle } from '../lib/page-title.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { WorkspaceAvatar } from '../ui/WorkspaceAvatar.js';

/** Select on the server before any workspace queries are allowed to mount. */
export function WorkspacePicker({ workspaces }: { workspaces: Workspace[] }) {
  const change = useSwitchWorkspace();
  usePageTitle('Choose a workspace');
  const attempted = useRef<string | null>(null);
  const single = workspaces.length === 1 ? workspaces[0]?.id : undefined;
  const { mutate } = change;
  useEffect(() => {
    if (single && attempted.current !== single) {
      attempted.current = single;
      mutate(single);
    }
  }, [single, mutate]);
  return (
    <main className="flex min-h-screen items-center justify-center bg-chrome p-6">
      <div className="raised flex w-full max-w-[440px] flex-col gap-4 rounded-sheet bg-ground p-6">
        <h1 className="text-head font-semibold text-ink">Choose a workspace</h1>
        <p className="text-fine text-muted">Open the community you want to work with.</p>
        {workspaces.map((workspace) => (
          <Control
            key={workspace.id}
            disabled={change.isPending}
            className="h-row w-full justify-between"
            onClick={() => mutate(workspace.id)}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <WorkspaceAvatar workspace={workspace} size={26} />
              <span className="truncate text-row font-medium" title={workspace.name}>
                {workspace.name}
              </span>
            </span>{' '}
            <span className="text-fine text-muted">{workspace.role}</span>
          </Control>
        ))}
        {change.isPending && (
          <p role="status" className="text-fine text-muted">
            Opening workspace…
          </p>
        )}
        {change.isError && (
          <ErrorLine>Could not open the workspace. Select it to try again.</ErrorLine>
        )}
      </div>
    </main>
  );
}
