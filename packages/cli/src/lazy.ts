/** Lazy actions keep command implementations out of the help/flag parsing graph. */
import { Command, Option, type ParseOptions } from 'commander';
import { CliError } from './cli-error.js';
import { collectOption } from './option-parsers.js';

export type Register = (program: Command) => void;

/**
 * A loader, and the groups its registrar extends rather than creates.
 *
 * `parents` is on the loader rather than closed over inside it so that the
 * build-time metadata pass can see it: the shell `lazy` makes for a group is
 * bare, and `commandMetadata` is the only place that can check the real group
 * is bare too. See the guard there.
 */
export interface Loader {
  (): Promise<Register>;
  parents?: readonly string[];
}

export type Registrations = Record<string, Loader>;

export function lazy<K extends string, M extends Record<K, Register>>(
  load: () => Promise<M>,
  name: K,
  parents: readonly string[] = [],
): Loader {
  const loader: Loader = async () => {
    const register = (await load())[name];
    return (program) => {
      // Some registrars extend a group normally created by an earlier one.
      // Make only the parent shell when that registrar runs on its own.
      for (const parent of parents) {
        if (!program.commands.some((command) => command.name() === parent)) program.command(parent);
      }
      register(program);
    };
  };
  loader.parents = parents;
  return loader;
}

/** Generated from the real registrars; never maintain a second list of flags by hand. */
export interface CommandSpec {
  name: string;
  description: string;
  /**
   * No `defaultValue`: `commandMetadata` refuses an argument that has one
   * rather than emitting it, so a field for it here would be a shape nothing
   * can produce and nothing can be tested against. Give an argument a default
   * and the generator says so, in the same breath as extending this.
   */
  arguments?: { name: string; description: string }[];
  options?: {
    flags: string;
    description: string;
    defaultValue?: string | boolean | string[];
    collect?: boolean;
    mandatory?: boolean;
  }[];
  commands?: CommandSpec[];
  registration?: string;
}

// Commander takes the token after a required value option even when it's
// another flag. Check the original tokens before dispatch: --actor --dry-run
// must never turn a preview into a write, even if --actor is repeated later.
function checkOptionValues(argv: readonly string[], command: Command): void {
  const flags = new Set(['--help', '-h', '--']);
  const requiresValue = new Set<string>();
  for (let current: Command | null = command; current; current = current.parent) {
    for (const option of current.options) {
      for (const flag of [option.long, option.short]) {
        if (!flag) continue;
        flags.add(flag);
        if (option.required) requiresValue.add(flag);
      }
    }
  }
  for (const [index, flag] of argv.entries()) {
    if (flag === '--') break;
    if (!requiresValue.has(flag)) continue;
    const next = argv[index + 1]?.split('=', 1)[0];
    // A misspelled flag (`--actor --dryrun`) isn't known to any command, and it
    // is just as dangerous to swallow. Text such as an SQL comment has a space.
    if (next && (flags.has(next) || /^--[a-z][a-z-]*$/.test(next))) {
      throw new CliError(
        'USAGE',
        `${flag} needs a value before the next option.`,
        `Use ${flag}=VALUE for a literal value that looks like an option.`,
      );
    }
  }
}

/**
 * Parse help and usage against metadata. On an action, load just its registrar
 * and let Commander parse the original invocation against the real command.
 * Reusing the registrar preserves closures, preAction hooks and withOutput;
 * this adapter never reaches into Commander's private action-handler fields.
 */
export class LazyCommand extends Command {
  private invoke: (registration: string) => Promise<void> = async () => {
    throw new Error('Parse the command before invoking its action.');
  };

  /** Which parse `invoke` belongs to, so a settling action cannot free a later one. */
  private current: symbol = Symbol('unparsed');

  /**
   * One parse at a time. `invoke` is per-parse state on this instance, so two
   * parses in flight together would run the second's argv through whichever
   * action the first selected — a wrong command, silently, rather than an
   * error. `run()` builds a fresh program per call and the CLI parses once.
   * Refusing concurrent parses keeps that state isolated. Sequential
   * re-parsing of one instance is fine and the adapter test exercises it.
   */
  private parsing = false;

  /**
   * Whether this parse reached an action, which decides who lifts the refusal.
   *
   * Commander's synchronous `parse()` returns as soon as it *calls* the action
   * handler, and every handler here is async: the parse is still in flight,
   * with `invoke` and the argv it closes over live, when `parse()` returns.
   * Clearing the flag in that `finally` would lift the refusal while the
   * action is still running. So an action releases the flag itself, when it
   * settles, and `release()` covers only the parses that never reached one —
   * `--help`, an unknown flag, a usage error.
   */
  private actionStarted = false;
  private tokens: readonly string[] = [];

  constructor(
    private readonly root: () => Command,
    private readonly registrations: Registrations,
  ) {
    super('ocmgr');
    this.hook('preAction', (_root, command) => checkOptionValues(this.tokens, command));
  }

  // Commander has removed the executable and script name at this point. Replay
  // the same arguments we validate, even if the caller reuses its argv array
  // or changes process.argv while an async loader is running.
  override parseOptions(argv: string[]) {
    this.tokens = argv.slice();
    return super.parseOptions(argv);
  }

  private invocation(): void {
    if (this.parsing) {
      throw new Error(
        'A parse of this program is already in flight; argv is per-parse state. Build one program per parse (buildProgram()).',
      );
    }
    this.parsing = true;
    this.actionStarted = false;
    const parse = Symbol('parse');
    this.current = parse;
    this.invoke = (name) => {
      const tokens = this.tokens;
      this.actionStarted = true;
      /*
       * The release is inside the action's own promise rather than attached to
       * it from outside: a `.then` handler on it would also mark a rejection
       * handled, and a synchronous `parse()` whose action rejects should still
       * reach Node the way Commander leaves it.
       */
      return (async () => {
        try {
          const load = this.registrations[name];
          if (!load) throw new Error(`Unknown command registrar: ${name}`);
          const register = await load();
          const real = this.root().configureOutput(this.configureOutput());
          register(real);
          await real.parseAsync(tokens, { from: 'user' });
        } finally {
          if (this.current === parse) this.parsing = false;
        }
      })();
    };
  }

  /** The end of a parse that never called an action; one that did clears it. */
  private release(): void {
    if (!this.actionStarted) this.parsing = false;
  }

  override parse(argv?: readonly string[], options?: ParseOptions): this {
    this.invocation();
    try {
      return super.parse(argv, options);
    } finally {
      this.release();
    }
  }

  override async parseAsync(argv?: readonly string[], options?: ParseOptions): Promise<this> {
    this.invocation();
    try {
      return await super.parseAsync(argv, options);
    } finally {
      // The action has settled here — `super.parseAsync` awaited it — so it
      // has already cleared the flag; this is the no-action case.
      this.release();
    }
  }

  register(specs: readonly CommandSpec[], parent: Command = this): void {
    for (const spec of specs) {
      const command = parent.command(spec.name).description(spec.description);
      for (const arg of spec.arguments ?? []) {
        command.argument(arg.name, arg.description);
      }
      for (const option of spec.options ?? []) {
        const declared = new Option(option.flags, option.description);
        if (option.defaultValue !== undefined) declared.default(option.defaultValue);
        if (option.mandatory) declared.makeOptionMandatory();
        if (option.collect) declared.argParser(collectOption);
        command.addOption(declared);
      }
      if (spec.registration !== undefined) {
        const registration = spec.registration;
        command.action(() => this.invoke(registration));
      }
      this.register(spec.commands ?? [], command);
    }
  }
}
