import type { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import commands from '../src/command-tree.json' with { type: 'json' };
import type { CommandSpec } from '../src/lazy.js';
import { buildProgram, run } from '../src/program.js';

const load = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error('loaded a command module');
  }),
);
vi.mock('../src/registrations.js', () => ({ registrations: new Proxy({}, { get: () => load }) }));

it('never consumes --dry-run as an option value before lazy dispatch', async () => {
  const program = buildProgram();
  let cases = 0;
  async function visit(command: Command, path: string[], spec: CommandSpec) {
    for (const [i, childSpec] of (spec.commands ?? []).entries()) {
      const child = command.commands[i];
      if (!child || child.name() !== childSpec.name) throw new Error(childSpec.name);
      await visit(child, [...path, child.name()], childSpec);
    }
    if (!spec.registration) return;
    const args = [...path, ...command.registeredArguments.map(() => 'arg')];
    const options = [];
    for (let current: Command | null = command; current; current = current.parent)
      options.push(...current.options);
    for (const option of options) {
      if (!option.required) continue;
      for (const flag of [option.long, option.short]) {
        if (!flag) continue;
        const mandatory = options.flatMap((other) =>
          other.mandatory && other !== option
            ? [other.long ?? other.flags, ...(other.required ? ['value'] : [])]
            : [],
        );
        const argv = ['--json', ...args, ...mandatory, flag, '--dry-run'];
        const err: string[] = [];
        const code = await run(argv, { stdout: () => {}, stderr: (s) => err.push(s) });
        expect(code, argv.join(' ')).toBe(2);
        expect(JSON.parse(err.join('')).error, argv.join(' ')).toMatchObject({
          code: 'USAGE',
          message: expect.stringContaining(flag),
        });
        cases++;
      }
    }
  }
  await visit(program, [], { name: 'ocmgr', description: '', commands });
  expect(load).not.toHaveBeenCalled();
  expect(cases).toBeGreaterThan(900);
});
