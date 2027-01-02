import { useState } from 'react';
import type { Workspace } from '../api/auth.js';
import { firstCharacter } from '../lib/characters.js';
import { cx } from './primitives.js';

/** One size for each place a workspace is named (DESIGN.md, "Workspace avatar"). */
const BOX = {
  16: 'size-4 rounded-chip text-[7px]',
  22: 'size-[22px] rounded-chip text-[9px]',
  26: 'size-workspace-m rounded-control text-[11px]',
  56: 'size-14 rounded-sheet text-fact',
} as const;

/** "Lumen community" is LC. Brackets and quotes before a word are not its initial. */
export function workspaceInitials(name: string, limit = 2): string {
  return name
    .split(/\s+/)
    .map((word) => firstCharacter(word.replace(/^\p{P}+/u, '')))
    .filter((initial) => initial !== '')
    .slice(0, limit)
    .join('')
    .toUpperCase();
}

/** Only this instance's own logo route may receive an image request. */
const OWN_LOGO = /^\/auth\/workspace-logo\/[a-z0-9-]+(?:\?v=[a-f0-9]+)?$/i;

/**
 * A workspace's logo, or its initials when it has none or the image will not
 * load. It always sits beside the workspace's name, so it says nothing to a
 * screen reader. A tile under 20px has room for one initial.
 */
export function WorkspaceAvatar({
  workspace,
  size,
}: {
  workspace: Pick<Workspace, 'name' | 'logo'> | undefined;
  size: keyof typeof BOX;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const logo = workspace?.logo;
  if (logo && OWN_LOGO.test(logo) && failed !== logo)
    return (
      <img
        src={logo}
        alt=""
        width={size}
        height={size}
        onError={() => setFailed(logo)}
        className={cx('shrink-0 bg-wash object-cover', BOX[size])}
      />
    );
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-flex shrink-0 items-center justify-center bg-clay font-semibold leading-none text-ink',
        BOX[size],
      )}
    >
      {workspaceInitials(workspace?.name ?? '', size < 20 ? 1 : 2)}
    </span>
  );
}
