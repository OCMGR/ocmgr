import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { commandMetadata } from '../scripts/command-metadata.js';
import { commandRoot } from '../src/command-root.js';
import declared from '../src/command-tree.json' with { type: 'json' };
import { type CommandSpec, LazyCommand, lazy } from '../src/lazy.js';
import { buildProgram } from '../src/program.js';
import { registrations } from '../src/registrations.js';

function helpTree(program: Command): Record<string, string> {
  const pages: Record<string, string> = {};
  function walk(command: Command, prefix = ''): void {
    const path = `${prefix} ${command.name()}`.trim();
    pages[path] = command.helpInformation();
    for (const child of command.commands) walk(child, path);
  }
  walk(program);
  return pages;
}

describe('lazy command registration', () => {
  /**
   * The generator belongs in this package's tsconfig because it generates
   * this package's command tree. Without that include, type errors in the
   * generator would pass `pnpm typecheck` and fail only when it runs.
   */
  it('typechecks the generator that writes the tree', () => {
    const here = import.meta.dirname;
    const config = JSON.parse(readFileSync(join(here, '../tsconfig.json'), 'utf8')) as {
      include: string[];
    };
    const generator = '../../scripts/generate-cli-commands.ts';
    expect(config.include).toContain(generator);
    expect(existsSync(join(here, '..', generator))).toBe(true);
  });

  it('metadata and every help page match the original registrars', async () => {
    const actual = await commandMetadata(commandRoot, registrations);
    expect(
      declared,
      'Refresh declarations with pnpm exec tsx scripts/generate-cli-commands.ts',
    ).toEqual(actual.commands);
    expect(helpTree(buildProgram())).toEqual(helpTree(actual.program));
  }, 30_000);

  /**
   * A command with no description is a blank line in `ocmgr --help` and in
   * the group's own help, where somebody looks to find what a command is for.
   */
  it('keeps source help focused on real kinds and optional config', () => {
    const create = buildProgram()
      .commands.find((c) => c.name() === 'connection')
      ?.commands.find((c) => c.name() === 'create');
    expect(create?.helpInformation()).not.toContain('fixture-');
    const config = create?.options.find((option) => option.long === '--config');
    expect(config?.mandatory).toBe(false);
    expect(config?.defaultValue).toBe('{}');
  });

  it('gives every command in the tree a description', () => {
    const missing: string[] = [];
    const walk = (specs: readonly CommandSpec[], prefix = 'ocmgr'): void => {
      for (const spec of specs) {
        const path = `${prefix} ${spec.name}`;
        if (spec.description.trim() === '') missing.push(path);
        walk(spec.commands ?? [], path);
      }
    };
    walk(declared as CommandSpec[]);
    expect(missing, 'Add .description(...) to the registrar, then regenerate the tree').toEqual([]);
  });

  /**
   * Help must describe what the command returns. `inbound show` includes the
   * payload only with the workspace's `events_include_personal_data` opt-in.
   * `enrichment usage` reports reserved calls against owner-set caps, not money.
   */
  it('describes inbound show and enrichment usage as what they return', () => {
    const find = (path: string[]): CommandSpec | undefined => {
      let specs = declared as CommandSpec[];
      let found: CommandSpec | undefined;
      for (const name of path) {
        found = specs.find((spec) => spec.name === name);
        specs = found?.commands ?? [];
      }
      return found;
    };
    const show = find(['inbound', 'show'])?.description ?? '';
    expect(show).toMatch(/events_include_personal_data/);
    expect(show).not.toMatch(/still retained/);
    const usage = find(['enrichment', 'usage'])?.description ?? '';
    expect(usage).toMatch(/reserved calls/i);
    expect(usage).toMatch(/cap/);
    expect(usage).not.toMatch(/spent/);
  });

  /**
   * `CommandSpec` has no place to put an argument's default, because this
   * refusal is what keeps one from ever being emitted. The two have to move
   * together: a generator that quietly dropped a default would give the lazy
   * tree a different argument from the one the registrar declared.
   */
  it('refuses an argument declaration it cannot represent', async () => {
    const root = (command = new Command('ocmgr')) => command.exitOverride();
    const registerDefaulted = (program: Command) => {
      program
        .command('members')
        .argument('[query]', 'Search text', 'ada')
        .action(() => {});
    };
    await expect(commandMetadata(root, { read: async () => registerDefaulted })).rejects.toThrow(
      /Extend command metadata to represent argument query/,
    );
  });

  /**
   * The shell `lazy()` makes for a shared group is bare, and nothing at
   * runtime can tell that the group it stood in for was not. So the refusal
   * lives where every registrar is loaded at once.
   */
  it('refuses a shared group that carries a hook the shell cannot reproduce', async () => {
    const root = (command = new Command('ocmgr')) => command.exitOverride();
    const registerOwner = (program: Command) => {
      const connection = program.command('connection').description('Connections to sources');
      connection.hook('preAction', () => {});
      connection.command('list').action(() => {});
    };
    const registerGuest = (program: Command) => {
      program.commands
        .find((command) => command.name() === 'connection')
        ?.command('setup')
        .action(() => {});
    };
    const loaders = {
      registerOwner: lazy(async () => ({ registerOwner }), 'registerOwner'),
      registerGuest: lazy(async () => ({ registerGuest }), 'registerGuest', ['connection']),
    };
    await expect(commandMetadata(root, loaders)).rejects.toThrow(
      /'connection' group carries a lifecycle hook, but 'registerGuest' extends it/,
    );
  });

  /**
   * The state this refuses to share is `invoke`, which holds the argv of the
   * parse that set it. Overlapping parses would hand the second invocation the
   * first's argv; nothing in the CLI does that, and this is what keeps it so.
   */
  it('refuses a second parse while one is in flight, and recovers after it', async () => {
    const root = (command = new Command('ocmgr')) => command.exitOverride();
    let release = (): void => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = (): void => {};
    const running = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const registerRead = (program: Command) => {
      program.command('members').action(async () => {
        reached();
        await blocked;
      });
    };
    const program = new LazyCommand(root, { read: async () => registerRead });
    root(program);
    program.register([{ name: 'members', description: '', registration: 'read' }]);

    const first = program.parseAsync(['members'], { from: 'user' });
    await running;
    await expect(program.parseAsync(['members'], { from: 'user' })).rejects.toThrow(
      /already in flight/,
    );
    release();
    await first;
    await expect(program.parseAsync(['members'], { from: 'user' })).resolves.toBe(program);
  });

  /**
   * Commander returns from synchronous `parse()` as soon as it calls the
   * action handler. The guard must stay set until the action finishes, because
   * `invoke` still closes over that parse's argv.
   */
  it('refuses a parse while a synchronous parse’s action is still in flight', async () => {
    const root = (command = new Command('ocmgr')) => command.exitOverride();
    let release = (): void => {};
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = (): void => {};
    const running = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let finish = (): void => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const registerRead = (program: Command) => {
      program.command('members').action(async () => {
        reached();
        await blocked;
        finish();
      });
    };
    const program = new LazyCommand(root, { read: async () => registerRead });
    root(program);
    program.register([{ name: 'members', description: 'Members', registration: 'read' }]);

    expect(program.parse(['members'], { from: 'user' })).toBe(program);
    await running;
    expect(() => program.parse(['members'], { from: 'user' })).toThrow(/already in flight/);
    await expect(program.parseAsync(['members'], { from: 'user' })).rejects.toThrow(
      /already in flight/,
    );
    release();
    await finished;
    await new Promise((resolve) => setImmediate(resolve));
    await expect(program.parseAsync(['members'], { from: 'user' })).resolves.toBe(program);
  });

  /** A parse that never reaches an action releases the instance at once. */
  it('lets the next parse in after a help page and a usage error', async () => {
    const root = (command = new Command('ocmgr')) => command.exitOverride();
    const registerRead = (program: Command) => {
      program.command('members').action(() => {});
    };
    const program = new LazyCommand(root, { read: async () => registerRead });
    root(program);
    program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    program.register([{ name: 'members', description: 'Members', registration: 'read' }]);

    expect(() => program.parse(['--help'], { from: 'user' })).toThrow();
    expect(() => program.parse(['members', '--nope'], { from: 'user' })).toThrow();
    await expect(program.parseAsync(['members'], { from: 'user' })).resolves.toBe(program);
  });

  it('replays the validated arguments even if the caller reuses its array while loading', async () => {
    const seen: unknown[] = [];
    const program = new LazyCommand(commandRoot, {
      save: async () => (root) => {
        root.command('save [values...]').action((values) => {
          seen.push({ values, dryRun: root.opts().dryRun });
        });
      },
    });
    commandRoot(program);
    program.register([
      {
        name: 'save',
        description: '',
        arguments: [{ name: '[values...]', description: '' }],
        registration: 'save',
      },
    ]);
    const args = ['save', '--dry-run', '--', '--actor', '--json'];
    const pending = program.parseAsync(args, { from: 'user' });
    args.splice(1);
    await pending;
    expect(seen).toEqual([{ values: ['--actor', '--json'], dryRun: true }]);
  });

  it('loads only the chosen registrar and preserves hooks, globals and repeat parsing', async () => {
    const calls: string[] = [];
    const root = (command = new Command('ocmgr')) =>
      command.option('--json').option('--workspace <id>').option('--dry-run').exitOverride();
    const registerRead = (program: Command) => {
      const group = program.command('members');
      group.hook('preAction', (_parent, command) => {
        calls.push(`hook:${command.optsWithGlobals().workspace}`);
      });
      group
        .command('search [query]')
        .option('--limit <n>', '', '25')
        .action((query, _opts, command: Command) => {
          const opts = command.optsWithGlobals();
          calls.push(`${query}:${opts.limit}:${opts.json}:${opts.dryRun}`);
        });
    };
    const loaders = {
      read: lazy(async () => {
        calls.push('load:read');
        return { registerRead };
      }, 'registerRead'),
      server: async () => {
        throw new Error('The server must stay unloaded');
      },
    };
    const metadata = await commandMetadata(root, { read: async () => registerRead });
    const program = new LazyCommand(root, loaders);
    root(program);
    program.register([
      ...metadata.commands,
      { name: 'serve', description: '', registration: 'server' },
    ]);
    expect(calls).toEqual([]);
    await program.parseAsync(
      ['--json', 'members', 'search', 'Ada', '--workspace', 'one', '--dry-run', '--limit', '2'],
      { from: 'user' },
    );
    await program.parseAsync(['node', 'ocmgr', 'members', 'search', 'Grace', '--workspace', 'two']);
    expect(calls).toEqual([
      'load:read',
      'hook:one',
      'Ada:2:true:true',
      'load:read',
      'hook:two',
      'Grace:25:undefined:undefined',
    ]);
  });
});
