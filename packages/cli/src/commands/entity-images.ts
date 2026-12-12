import { writeFile } from 'node:fs/promises';
import { EntityImageInput, MemberAvatarInput, memberAvatar, organisationLogo } from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { type GlobalOptions, withOutput } from './shared.js';

export function registerImageDownload(parent: Command, subject: 'members' | 'organisations'): void {
  const command = parent
    .command(`${subject === 'members' ? 'avatar' : 'logo'} <id>`)
    .description('Save the stored private 96px WebP thumbnail')
    .requiredOption('--out <file>', 'New output file (created exclusively, mode 0600)');
  if (subject === 'members') command.option('--identity <id>', 'Choose a linked account’s photo');
  command.action(
    withOutput(
      async (out, opts: GlobalOptions & { out: string; identity?: string }, id: string) => {
        if (subject === 'members') MemberAvatarInput.parse({ id, identity: opts.identity });
        else EntityImageInput.parse({ id });
        const h = openHandles();
        try {
          const image = await h.db.tenant(requireWorkspace(opts.workspace), (tx) =>
            subject === 'members' ? memberAvatar(tx, id, opts.identity) : organisationLogo(tx, id),
          );
          if (!image) throw new CliError('NOT_FOUND', 'No stored image for this subject');
          if (!opts.dryRun) await writeFile(opts.out, image.image, { flag: 'wx', mode: 0o600 });
          out.result({
            id,
            out: opts.out,
            contentType: 'image/webp',
            width: 96,
            height: 96,
            bytes: image.image.length,
            digest: image.digest,
            ...(opts.dryRun ? { dryRun: true } : {}),
          });
        } finally {
          await h.close();
        }
      },
    ),
  );
}
