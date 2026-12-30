import { describe, expect, it } from 'vitest';
import { CliError } from '../src/cli-error.js';
import { cliText } from '../src/cli-text.js';
import { Output } from '../src/output.js';

function capture(json = false) {
  let stdout = '';
  let stderr = '';
  const out = new Output(json, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
  });
  return { out, stdout: () => stdout, stderr: () => stderr };
}

describe('human output', () => {
  it('keeps destination file paths literal and still translates commands', () => {
    for (const text of [
      'Invalid automation settings: config.list_events (unknown), credentials.token.',
      'A Claude routine has no setting named credentials.apiKey.',
      'Settings are config.url and config.instructions; the token goes in credentials.token.',
    ])
      expect(cliText(text)).toBe(text);
    expect(cliText('Check config.list_events, then list_events.')).toBe(
      'Check config.list_events, then ocmgr events list.',
    );
  });

  it('renders operational guidance in JSON without changing graph content', () => {
    const io = capture(true);
    const value = {
      name: 'verify_connection',
      reason: 'Use update_connection credentials.token, then verify_connection.',
    };
    io.out.guidance(value);
    expect(JSON.parse(io.stdout())).toEqual({
      name: 'verify_connection',
      reason:
        'Use ocmgr connection update <id> --secret-file <path> (JSON containing token), then ocmgr connection verify <id>.',
    });
    const graph = capture(true);
    graph.out.result(value);
    expect(JSON.parse(graph.stdout())).toEqual(value);
  });
  it('summarises lists in tables and keeps ids copyable', () => {
    const io = capture();
    io.out.result({
      connections: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          name: 'Community',
          status: 'ready',
          lastVerify: { details: { files: ['large tree'] } },
        },
      ],
    });
    expect(io.stdout()).toContain('name');
    expect(io.stdout()).toContain('Community');
    expect(io.stdout()).toContain('11111111-1111-4111-8111-111111111111');
    expect(io.stdout()).not.toContain('lastVerify');
    expect(io.stdout()).not.toContain('[0]');
    expect(io.stdout()).toContain('Use --json');
    expect(io.stdout().split('\n').length).toBeLessThan(10);
  });
  it('uses nested key: value blocks for records and handles empty results', () => {
    const io = capture();
    io.out.result({
      name: 'Ada',
      profile: { title: 'Engineer' },
      tags: [],
      hints: ['verify_connection'],
    });
    expect(io.stdout()).toContain('profile:\n  title: Engineer');
    expect(io.stdout()).toContain('tags: (none)');
    expect(io.stdout()).toContain('ocmgr connection verify <id>');
    const named = capture();
    named.out.result({ name: 'verify_connection', hint: 'Call verify_connection' });
    expect(named.stdout()).toContain('name: verify_connection');
    expect(named.stdout()).toContain('hint: Call ocmgr connection verify <id>');
    const setup = capture();
    setup.out.result({
      steps: [{ what_to_say: 'Open this link, then call inspect_migration transport: mcp.' }],
    });
    expect(setup.stdout()).toContain('ocmgr migration inspect <id> --transport mcp.');
    expect(setup.stdout()).not.toContain('…');
  });
  it('keeps repeated spaces in IDs and aligns columns by terminal cells', () => {
    const io = capture();
    io.out.result([
      { name: '海海海', external_id: 'Sales ID' },
      { name: 'e\u0301', external_id: 'Sales  ID' },
      { name: 'Ada', external_id: 'West\tCo' },
    ]);
    expect(io.stdout().split('\n').slice(2, 5)).toEqual([
      '海海海  Sales ID',
      'e\u0301       Sales  ID',
      'Ada     "West\\tCo"',
    ]);
  });
  it('shows control characters escaped, so a stored name cannot steer the terminal', () => {
    const io = capture();
    io.out.result([
      { name: '\x1b[2JAda', title: 'one' },
      { name: 'Bo\vb\f', title: 'two' },
      { name: 'Cy\x9b2J\x7f', title: 'three' },
    ]);
    expect(io.stdout().split('\n').slice(2, 5)).toEqual([
      '"\\u001b[2JAda"      one',
      '"Bo\\u000bb\\f"       two',
      '"Cy\\u009b2J\\u007f"  three',
    ]);
  });
  it('clips to 48 cells without splitting graphemes or shortening an exact fit', () => {
    const io = capture();
    const prefix = 'a'.repeat(46);
    io.out.result(
      ['🚀', '👩‍💻', 'e\u0301', '海']
        .map((glyph) => ({ name: `${prefix}${glyph} end` }))
        .concat({ name: '海'.repeat(24) }),
    );
    expect(io.stdout().split('\n').slice(2, 7)).toEqual([
      `${prefix}…`,
      `${prefix}…`,
      `${prefix}e\u0301…`,
      `${prefix}…`,
      '海'.repeat(24),
    ]);
    expect(io.stdout()).toContain('Use --json');
  });
  it('leaves JSON data and raw exports intact', () => {
    const data = {
      hint: 'verify_connection',
      rows: [{ long: 'x'.repeat(100), nested: { yes: true } }],
    };
    const io = capture(true);
    io.out.result(data);
    expect(io.stdout()).toBe(`${JSON.stringify(data, null, 2)}\n`);
    expect(io.stderr()).toBe('');
    const csv = capture();
    csv.out.raw('name\nAda\n');
    expect(csv.stdout()).toBe('name\nAda\n');
  });
  it('prints error hints to stderr, leaving stdout clean', () => {
    const io = capture();
    io.out.error(new CliError('USAGE', 'Bad flag', 'Run --help.'));
    expect(io.stdout()).toBe('');
    expect(io.stderr()).toBe('error (USAGE): Bad flag\nhint: Run --help.\n');
  });
});
