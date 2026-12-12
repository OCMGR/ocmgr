/** Build/test only: read the command surface without ever invoking an action. */
import { Command } from 'commander';
import type { CommandSpec, Registrations } from '../src/lazy.js';
import { collectOption } from '../src/option-parsers.js';

export async function commandMetadata(
  root: (command: Command) => Command,
  registrations: Registrations,
): Promise<{ program: Command; commands: CommandSpec[] }> {
  let registration: string;
  class RecordedCommand extends Command {
    registration?: string;
    // Optional like `registration`: a required field here would stop plain
    // `Command`s being assignable to this, and `commands` is typed as those.
    hooked?: boolean;

    override createCommand(name?: string): Command {
      return new RecordedCommand(name);
    }

    override action(fn: Parameters<Command['action']>[0]): this {
      this.registration = registration;
      return super.action(fn);
    }

    override hook(
      event: Parameters<Command['hook']>[0],
      listener: Parameters<Command['hook']>[1],
    ): this {
      this.hooked = true;
      return super.hook(event, listener);
    }
  }
  const program = root(new RecordedCommand('ocmgr'));
  for (const [name, load] of Object.entries(registrations)) {
    registration = name;
    (await load())(program);
  }
  assertSharedGroupsAreBare(program as RecordedCommand, registrations);
  function snapshot(command: RecordedCommand): CommandSpec {
    const arguments_ = command.registeredArguments.map((arg) => {
      if (arg.parseArg || arg.argChoices || arg.defaultValue !== undefined) {
        throw new Error(`Extend command metadata to represent argument ${arg.name()}`);
      }
      const name = `${arg.name()}${arg.variadic ? '...' : ''}`;
      return {
        name: arg.required ? `<${name}>` : `[${name}]`,
        description: arg.description,
      };
    });
    const options = command.options.map((option) => {
      if (
        (option.parseArg && option.parseArg !== collectOption) ||
        option.argChoices ||
        option.envVar ||
        option.hidden ||
        option.presetArg !== undefined ||
        option.defaultValueDescription !== undefined
      ) {
        throw new Error(`Extend command metadata to represent option ${option.flags}`);
      }
      return {
        flags: option.flags,
        ...(option.parseArg ? { collect: true } : {}),
        description: option.description,
        ...(option.defaultValue !== undefined
          ? { defaultValue: option.defaultValue as string | boolean | string[] }
          : {}),
        ...(option.mandatory ? { mandatory: true } : {}),
      };
    });
    return {
      name: command.name(),
      description: command.description(),
      ...(arguments_.length ? { arguments: arguments_ } : {}),
      ...(options.length ? { options } : {}),
      ...(command.commands.length ? { commands: command.commands.map(snapshot) } : {}),
      ...(command.registration ? { registration: command.registration } : {}),
    };
  }
  /**
   * A group two registrars share is created by whichever of them the
   * invocation loaded, and `lazy()` makes a bare shell for it when the other
   * one runs alone. A shell has no options and no hooks. So an option or a
   * `preAction` hook hung on the group by its owning registrar is simply
   * absent when a subcommand from the other registrar runs — not refused, not
   * logged, and only for some invocations. The `events` group's
   * `databaseUrl()` check is exactly that shape of hook; it is safe only
   * because nothing else registers into `events`.
   *
   * There is no way to reproduce the missing declaration from the shell, so
   * this refuses the declaration instead, here, where every registrar is
   * loaded and the real group is visible. Both the generator and
   * `command-tree.test.ts` run this.
   */
  function assertSharedGroupsAreBare(root: RecordedCommand, loaders: Registrations): void {
    for (const [name, load] of Object.entries(loaders)) {
      for (const parent of load.parents ?? []) {
        const group = root.commands.find((command) => command.name() === parent) as
          | RecordedCommand
          | undefined;
        if (!group) throw new Error(`${name} extends '${parent}', which no registrar creates.`);
        const carries = group.hooked ? 'a lifecycle hook' : group.options.length ? 'options' : '';
        if (carries) {
          throw new Error(
            `The '${parent}' group carries ${carries}, but '${name}' extends it and would get the bare shell lazy() makes instead. Move it onto the subcommands that need it, or give '${parent}' a single owning registrar.`,
          );
        }
      }
    }
  }

  return { program, commands: program.commands.map(snapshot) };
}
