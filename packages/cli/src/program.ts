/** The complete command tree is metadata until an action selects its implementation. */
import { type Command, CommanderError } from 'commander';
import { CliError } from './cli-error.js';
import { commandRoot } from './command-root.js';
import commands from './command-tree.json' with { type: 'json' };
import { guardFlyServiceCommand } from './fly-service-guard.js';
import { LazyCommand } from './lazy.js';
import { type Io, Output, processIo } from './output.js';
import { registrations } from './registrations.js';

export { VERSION } from './command-root.js';

export function buildProgram(): Command {
  const program = new LazyCommand(commandRoot, registrations);
  commandRoot(program);
  program.register(commands);
  program.hook('preAction', (_root, command) =>
    guardFlyServiceCommand(command.parent === program ? command.name() : ''),
  );
  program.hook('preAction', async (_root, command) => {
    const { validateSelectedWorkspace } = await import('./workspace-selection.js');
    try {
      await validateSelectedWorkspace(command);
    } catch (error) {
      const { toCliError } = await import('./errors.js');
      throw toCliError(error);
    }
  });
  return program;
}

/** Help and version are output, not failures; everything else commander throws is usage. */
function isSuccessfulExit(err: CommanderError): boolean {
  return err.exitCode === 0;
}

/**
 * Subcommands copy the root's output configuration when they are created, so
 * this has to reach every command already registered, not just the root.
 */
function silenceCommanderErrors(command: Command, json: boolean): void {
  // A person still sees the help a group prints when it is run on its own.
  command.configureOutput(json ? { writeErr: () => {} } : { outputError: () => {} });
  for (const sub of command.commands) silenceCommanderErrors(sub, json);
}

/**
 * Parse and run; resolves to the exit code.
 *
 * Commander writes its own usage errors ("unknown option '--nope'") as plain
 * text on stderr, which under `--json` breaks the one promise the error contract
 * makes: a failure is a single `{"error": …}` object on stderr. Suppress them
 * and re-emit the message once through `Output`, in both modes.
 * `--json` is read off argv rather than the parsed options because the parse is
 * exactly what failed.
 *
 * A `CliError` gets the same treatment for a different reason. `withOutput`
 * catches everything an *action* throws, but a `preAction` hook runs outside
 * the action — the `events` group checks `DATABASE_URL` from one — and a throw
 * there would otherwise leave the process as an unhandled rejection: a stack
 * trace on stderr and exit 1, rather than the promised envelope and the failure's
 * exit code. Anything else still throws, because a stack trace is the
 * right answer for a bug nobody classified.
 */
export async function run(argv: readonly string[], io: Io = processIo): Promise<number> {
  const end = argv.indexOf('--');
  const json = (end === -1 ? argv : argv.slice(0, end)).includes('--json');
  const program = buildProgram();
  silenceCommanderErrors(program, json);
  try {
    await program.parseAsync([...argv], { from: 'user' });
  } catch (err) {
    // Help and usage failures must never import the engine-backed classifier.
    // CliError is dependency-free so even malformed arguments on a small web
    // machine keep the same lightweight startup graph.
    if (err instanceof CommanderError && isSuccessfulExit(err)) return 0;
    if (err instanceof CommanderError) {
      // A group run with no subcommand: commander prints the help (silenced
      // under --json) and throws with the placeholder `(outputHelp)`, which
      // is no message at all for an agent reading the envelope.
      const message =
        err.code === 'commander.help'
          ? 'a subcommand is required here'
          : err.message.replace(/^error: /, '');
      new Output(json, io).error(
        new CliError('USAGE', message, 'Run with --help for usage.', { commander: err.code }),
      );
      return 2;
    }
    if (!(err instanceof CliError)) throw err;
    new Output(json, io).error(err);
    return err.exitCode;
  }
  return process.exitCode === undefined ? 0 : Number(process.exitCode);
}
