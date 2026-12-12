/**
 * What `ocmgr sink create --help` promises about a flag whose default is not
 * the CLI's to decide.
 *
 * `--topics` omitted takes the mapping's default (ADR 0031's amendment): every
 * `member.*` topic for a sink about people, and the declared `organisation.*`
 * topics for a sink about derived organisations. There is no
 * `organisation.redacted` or `organisation.merged`, so the help must not
 * promise member topics for every mapping.
 *
 * Read off the generated tree, which `command-tree.test.ts` holds to the
 * registrar, so this is the help text a person actually sees.
 */
import { describe, expect, it } from 'vitest';
import declared from '../src/command-tree.json' with { type: 'json' };
import type { CommandSpec } from '../src/lazy.js';

function option(path: readonly string[], flags: string): string {
  let specs = declared as CommandSpec[];
  let command: CommandSpec | undefined;
  for (const name of path) {
    command = specs.find((spec) => spec.name.split(' ')[0] === name);
    if (!command) throw new Error(`No such command: ocmgr ${path.join(' ')}`);
    specs = command.commands ?? [];
  }
  const found = (command?.options ?? []).find((o) => o.flags === flags);
  if (!found) throw new Error(`ocmgr ${path.join(' ')} has no ${flags}`);
  return found.description;
}

describe('ocmgr sink create --help', () => {
  it('does not promise the member family to an organisation sink', () => {
    const topics = option(['sink', 'create'], '--topics <list>');
    expect(topics).not.toMatch(/every member topic/);
    expect(topics).toMatch(/member\.\*/);
    expect(topics).toMatch(/organisation\.\*/);
    // Whose default it is, since the organisation mappings name their own.
    expect(topics).toMatch(/mapping/);
  });

  it('still says the update flag replaces the list whole', () => {
    expect(option(['sink', 'update'], '--topics <list>')).toMatch(/whole; at least one/);
  });
});
