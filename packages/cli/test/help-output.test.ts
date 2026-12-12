import { expect, it } from 'vitest';
import { buildProgram, VERSION } from '../src/program.js';

function help(...names: string[]) {
  let command = buildProgram();
  for (const name of names) {
    const child = command.commands.find((c) => c.name() === name);
    if (!child) throw new Error(`Missing ${name}`);
    command = child;
  }
  return command.helpInformation();
}
it('shows inherited activity filters and global preview flags', () => {
  for (const sub of ['threads', 'export']) {
    const text = help('activity', sub);
    for (const flag of ['--since', '--tone', '--only-team', '--json']) expect(text).toContain(flag);
  }
  for (const sub of ['rotate-workspace', 'rotate-master'])
    expect(help('keys', sub)).toContain('--dry-run');
});
it('hides fixture kinds, lists Google Sheets mappings, and labels mandatory flags', () => {
  expect(help('connection', 'create')).not.toContain('fixture-');
  expect(help('events', 'destination', 'create')).toContain('default: "none"');
  expect(help('sink', 'create')).toContain('google-sheets');
  expect(help('sink', 'create')).toContain('google-sheets-organisations');
  expect(help('admin', 'agent', 'disconnect')).toMatch(/Client ID.*\(required\)/);
});
it('identifies an unversioned checkout as a development build', () => {
  expect(VERSION).not.toBe('0.0.0');
});

it('documents enterprise trust and both person-authenticated reconnect names', () => {
  for (const action of ['add', 'list', 'update', 'enable', 'disable', 'remove']) {
    const text = help('idp', 'trust', action);
    expect(text).toContain('--json');
    expect(text).toContain('--dry-run');
  }
  expect(help('idp', 'trust', 'add')).toContain('--from-sso');
  for (const names of [
    ['admin', 'agent', 'reconnect'],
    ['agents', 'reconnect'],
  ]) {
    const text = help(...names);
    for (const flag of [
      '--client-id',
      '--grant-id',
      '--url',
      '--session-cookie-stdin',
      '--dry-run',
      '--json',
    ])
      expect(text).toContain(flag);
    expect(text).not.toContain('--user-id');
  }
});

it('documents gateway client options and inherited JSON/preview flags', () => {
  for (const action of ['list', 'add', 'update', 'enable', 'disable', 'rotate-secret', 'remove']) {
    const text = help('idp', 'client', action);
    expect(text).toContain('--json');
    expect(text).toContain('--dry-run');
  }
  for (const flag of ['--name', '--auth-method', '--grants', '--jwks-uri', '--enable'])
    expect(help('idp', 'client', 'add')).toContain(flag);
});
