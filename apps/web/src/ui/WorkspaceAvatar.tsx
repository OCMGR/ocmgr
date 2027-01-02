import { useState } from 'react';
import type { Workspace } from '../api/auth.js';
import { charactersOf, firstCharacter } from '../lib/characters.js';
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
  const initials: string[] = [];
  for (const word of name.split(/\s+/)) {
    if (initials.length >= limit) break;
    for (const character of charactersOf(word)) {
      // A keycap emoji can begin with punctuation. Only skip a whole mark.
      if (/^\p{P}$/u.test(character)) continue;
      // Uppercasing can expand one letter into several, e.g. ß becomes SS.
      initials.push(firstCharacter(character.toUpperCase()));
      break;
    }
  }
  return initials.join('');
}

/** Only this instance's own logo route may receive an image request. */
const OWN_LOGO = /^\/auth\/workspace-logo\/[a-z0-9-]+(?:\?v=[a-f0-9]+)?$/i;

/**
 * A workspace's logo, or its initials when it has none or the image will not
 * load. It always sits beside the workspace's name, so it says nothing to a
 * screen reader. A tile under 20px has room for one initial.
 */
export function WorkspaceAvatar(props: AvatarProps) {
  // Retry a previously failed address on a return visit, never in a render loop.
  return <AvatarContent key={props.workspace?.logo} {...props} />;
}

interface AvatarProps {
  workspace: Pick<Workspace, 'name' | 'logo'> | undefined;
  size: keyof typeof BOX;
}

function AvatarContent({ workspace, size }: AvatarProps) {
  const [failed, setFailed] = useState(false);
  const logo = workspace?.logo;
  if (logo && OWN_LOGO.test(logo) && !failed)
    return (
      <img
        src={logo}
        alt=""
        width={size}
        height={size}
        onError={() => setFailed(true)}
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
