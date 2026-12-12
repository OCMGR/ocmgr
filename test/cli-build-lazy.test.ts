import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';
import { buildCli } from '../packages/db/test/cli-build.js';
import setup from './binary-setup.js';
import { ROOT } from './workspace.js';

vi.mock('../packages/db/test/cli-build.js', () => ({ buildCli: vi.fn() }));

it('shares one build between selected projects and builds again in a new Vitest run', () => {
  const run = () => {
    const context: Record<string, unknown> = {};
    return {
      getRootProject: () => ({
        getProvidedContext: () => context,
        provide: (key: string, value: unknown) => {
          context[key] = value;
        },
      }),
    };
  };
  const vitest = run();
  for (const name of ['@ocmgr/cli', '@ocmgr/events', '@ocmgr/mcp (integration)']) {
    setup({ name, vitest } as unknown as TestProject);
  }
  expect(buildCli).toHaveBeenCalledTimes(1);
  setup({ name: 'integration', vitest: run() } as unknown as TestProject);
  expect(buildCli).toHaveBeenCalledTimes(2);
});

it('registers the build with binary-driving projects and keeps unit projects independent', async () => {
  const { default: cli } = await import('../packages/cli/vitest.config.js');
  const { default: events } = await import('../packages/events/vitest.config.js');
  const { default: mcp } = await import('../packages/mcp/vitest.config.js');
  const { default: repo } = await import('./vitest.config.js');
  const binarySetup = expect.stringMatching(/(?:^|\/)binary-setup\.ts$/);
  for (const config of [cli, events])
    expect(config.test).toMatchObject({ globalSetup: expect.arrayContaining([binarySetup]) });
  for (const config of [mcp, repo]) {
    expect(config.test).not.toHaveProperty('globalSetup');
    expect(config.test).toMatchObject({
      projects: expect.arrayContaining([
        expect.objectContaining({
          test: expect.objectContaining({
            name: 'integration',
            globalSetup: expect.arrayContaining([binarySetup]),
          }),
        }),
      ]),
    });
    const projects = config.test?.projects as { test: { name: string; globalSetup?: string[] } }[];
    expect(
      projects.find((project) => project.test.name === 'unit')?.test.globalSetup ?? [],
    ).not.toContainEqual(binarySetup);
  }
});

it('refuses to certify a CLI build when a source changes mid-compilation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-build-'));
  try {
    const path = (file: string) => join(dir, file);
    for (const name of ['packages/db/test', 'packages/cli/dist', 'bin']) {
      mkdirSync(path(name), { recursive: true });
    }
    copyFileSync(
      join(ROOT, 'packages/db/test/cli-build.ts'),
      path('packages/db/test/cli-build.ts'),
    );
    writeFileSync(path('package.json'), '{"type":"module"}');
    writeFileSync(path('packages/source.ts'), 'first');
    writeFileSync(
      path('bin/pnpm'),
      [
        '#!/bin/sh',
        'cat packages/source.ts > packages/cli/dist/bin.js',
        'echo build >> builds',
        'if [ -f change-during-build ]; then echo newer >> packages/source.ts; fi',
      ].join('\n'),
      { mode: 0o755 },
    );
    const build = (command = 'buildCli();') =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { beginCliBuild, buildCli } from './packages/db/test/cli-build.ts'; ${command}`,
        ],
        {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, PATH: `${path('bin')}:${process.env.PATH}` },
        },
      );
    // The local runner publishes the same marker after a full build. The
    // standalone path must reuse it without invoking the CLI compiler.
    expect(
      build(
        "const done = beginCliBuild(); await import('node:fs').then(fs => fs.writeFileSync('packages/cli/dist/bin.js', 'workspace')); done();",
      ).status,
    ).toBe(0);
    expect(build().status).toBe(0);
    expect(readFileSync(path('packages/cli/dist/bin.js'), 'utf8')).toBe('workspace');
    writeFileSync(path('packages/source.ts'), 'second');
    writeFileSync(path('change-during-build'), '');
    const changed = build();
    expect(changed.status).not.toBe(0);
    expect(changed.stderr).toContain('Sources changed while building');
    rmSync(path('change-during-build'));
    expect(build().status).toBe(0);
    expect(readFileSync(path('packages/cli/dist/bin.js'), 'utf8')).toBe('secondnewer\n');
    expect(build().status).toBe(0);
    expect(readFileSync(path('builds'), 'utf8').trim().split('\n')).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
