import { userInfo } from 'node:os';
import { describe, expect, it } from 'vitest';
import { terminalActor, withTerminalActor } from '../packages/cli/src/actor.js';
import { commandRoot } from '../packages/cli/src/command-root.js';
import { registerLabels } from '../packages/cli/src/commands/labels.js';
import { selectionBatches } from '../packages/cli/src/commands/member-selection.js';
import { registerMembers } from '../packages/cli/src/commands/members.js';
import { exportFilters, registerRead } from '../packages/cli/src/commands/read.js';
import { validateToolFlags } from '../packages/cli/src/tool-flags.js';

describe('terminal member conventions', () => {
  it('uses an explicit operator namespace with label precedence and async isolation', async () => {
    expect(terminalActor(undefined, {})).toEqual({ type: 'operator', id: userInfo().username });
    expect(terminalActor(undefined, { OCMGR_ACTOR: 'Sam' })).toEqual({
      type: 'operator',
      id: 'Sam',
    });
    expect(terminalActor('Pat', { OCMGR_ACTOR: 'Sam' }).id).toBe('Pat');
    expect(() => terminalActor(' ')).toThrow(/actor/);
    expect(
      await Promise.all(
        ['Pat', 'Sam'].map((label) =>
          withTerminalActor(label, async () => {
            await Promise.resolve();
            return terminalActor().id;
          }),
        ),
      ),
    ).toEqual(['Pat', 'Sam']);
  });
  it('defaults search and export to the community, while preserving both team flags', () => {
    for (const register of [registerMembers, registerRead]) {
      const program = commandRoot();
      register(program);
      const command =
        register === registerMembers
          ? program.commands
              .find((c) => c.name() === 'members')
              ?.commands.find((c) => c.name() === 'search')
          : program.commands.find((c) => c.name() === 'export');
      expect(command?.opts().team).toBe(false);
      expect(command?.options.map((o) => o.long)).toEqual(
        expect.arrayContaining(['--team', '--no-team']),
      );
    }
    expect(exportFilters({})?.team).toBe(false);
    expect(exportFilters({ team: false })?.team).toBe(false);
    expect(exportFilters({ team: true })?.team).toBeUndefined();
    expect(exportFilters({ onlyTeam: true })?.team).toBe(true);
  });
  it('batches a complete selection without losing or repeating members', () => {
    const ids = Array.from({ length: 10000 }, (_, i) => String(i));
    const batches = selectionBatches(ids);
    expect(batches).toHaveLength(20);
    expect(batches.flat()).toEqual(ids);
  });
  it.each([
    ['tags', 'bulk'],
    ['segments', 'add'],
  ])('validates the bare --filter tree for %s %s before database access', async (group, action) => {
    const program = commandRoot();
    registerLabels(program);
    const command = program.commands
      .find((c) => c.name() === group)
      ?.commands.find((c) => c.name() === action);
    if (!command) throw new Error(`Missing ${group} ${action}`);
    const condition = { field: 'contact.is_team', op: 'is', value: false };
    for (const filter of [condition, { and: [condition] }]) {
      await expect(
        validateToolFlags(command, { filter: JSON.stringify(filter) }),
      ).resolves.toBeUndefined();
    }
    await expect(validateToolFlags(command, { filter: '{broken' })).rejects.toThrow('--filter');
    await expect(validateToolFlags(command, { filter: '"not a tree"' })).rejects.toThrow();
  });
});
