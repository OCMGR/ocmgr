import { Command, Help } from 'commander';
import { acceptsActivityOption } from './activity-options.js';
import { VERSION } from './build-version.js';
import { WORKSPACE_ENV } from './constants.js';

export { VERSION } from './build-version.js';

const defaultHelp = new Help();

export function commandRoot(program: Command = new Command('ocmgr')): Command {
  return program
    .configureHelp({
      showGlobalOptions: true,
      visibleGlobalOptions(this: Help, command) {
        const inherited = defaultHelp.visibleGlobalOptions.call(this, command);
        const parent = command.parent;
        if (parent?.name() !== 'activity') return inherited;
        return inherited.filter((option) => {
          if (!parent.options.includes(option)) return true;
          const key = option.attributeName();
          return (
            acceptsActivityOption(command.name(), key) &&
            !command.options.some((local) => local.attributeName() === key)
          );
        });
      },
      optionDescription: (option) =>
        `${defaultHelp.optionDescription(option)}${option.mandatory ? ' (required)' : ''}`,
    })
    .description('ocmgr: an open-source community identity graph')
    .version(VERSION)
    .option(
      '--json',
      'Machine-readable output on stdout; errors as {code, message, hint} on stderr',
    )
    .option('--workspace <id>', `Workspace id (default: $${WORKSPACE_ENV})`)
    .option('--actor <label>', 'Terminal operator label (default: $OCMGR_ACTOR or OS username)')
    .option('--dry-run', 'Validate and report without writing')
    .showHelpAfterError('(run with --help for usage)')
    .exitOverride();
}
