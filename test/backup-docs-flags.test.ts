/**
 * The backup and restore commands the docs tell an operator to run during a
 * recovery must parse. A flag the command does not register stops the
 * procedure at its first step, at the worst moment to find out.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { commandRoot } from '../packages/cli/src/command-root.js';
import { ROOT, read } from './workspace.js';

function markdown(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => join(entry.parentPath, entry.name).slice(ROOT.length + 1));
}

/** Read only Commander declarations: importing actions requires a built DB/engine. */
function program() {
  const root = commandRoot().configureOutput({ writeOut() {}, writeErr() {} });
  for (const name of ['backup', 'restore']) {
    const source = ts.createSourceFile(
      name,
      read(`packages/cli/src/commands/${name}.ts`),
      ts.ScriptTarget.Latest,
      true,
    );
    const register = source.statements.find(
      (node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) &&
        node.name?.text === `register${name[0]?.toUpperCase()}${name.slice(1)}`,
    );
    expect(register?.body, `${name} command registration`).toBeDefined();
    for (const statement of register?.body?.statements ?? []) {
      if (!ts.isExpressionStatement(statement)) continue;
      let command = root;
      function declaration(node: ts.Expression): void {
        if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
        declaration(node.expression.expression);
        const method = node.expression.name.text;
        if (!['command', 'option', 'requiredOption', 'argument'].includes(method)) return;
        const spec = node.arguments[0];
        if (!spec || !ts.isStringLiteral(spec))
          throw new Error(`Nonliteral ${method} in ${name}: update declaration reader`);
        switch (method) {
          case 'command':
            command = root.command(spec.text);
            break;
          case 'option':
            command.option(spec.text);
            break;
          case 'requiredOption':
            command.requiredOption(spec.text);
            break;
          case 'argument':
            command.argument(spec.text);
            break;
        }
      }
      declaration(statement.expression);
    }
  }
  expect(root.commands.map((command) => command.name())).toEqual([
    'backup',
    'restore',
    'restore-test',
  ]);
  // No implementation or hooks are registered, so parsing cannot perform a backup.
  for (const command of root.commands) command.action(() => {});
  return root;
}

/** Fences may be indented, backticks or tildes, and longer than three marks. */
function blocks(markdown: string): string[] {
  const result: string[] = [];
  let fence = '';
  let body: string[] = [];
  for (const line of markdown.split('\n')) {
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (!fence && marker) {
      fence = marker[1] as string;
      body = [];
    } else if (
      fence &&
      marker &&
      marker[1]?.[0] === fence[0] &&
      (marker[1]?.length ?? 0) >= fence.length &&
      !marker[2]?.trim()
    ) {
      result.push(body.join('\n'));
      fence = '';
    } else if (fence) body.push(line);
  }
  if (fence) result.push(body.join('\n'));
  return result;
}

/** Shell examples only: preserve quoted words and doc placeholders, never expand/run them. */
function invocations(markdown: string): string[][] {
  const found: string[][] = [];
  function shell(text: string) {
    // The word alternative keeps <dump description> as one documentation argument.
    // Separators outside quotes end the command, so piped tools own their flags.
    const tokens =
      text
        .replace(/\\\r?\n/g, ' ')
        .match(
          /#[^\n]*|(?:'[^']*'|"(?:\\.|[^"\\])*"|<[^<>\n]+>|\\.|[^\s'"\\|;&<>])+|[|;&<>\n]+/g,
        ) ?? [];
    let words: string[] = [];
    function flush() {
      const start = words.indexOf('ocmgr');
      if (start >= 0) {
        const args = words.slice(start + 1);
        let index = 0;
        while (args[index]?.startsWith('-')) {
          const flag = args[index] as string;
          const option = commandRoot().options.find(
            (option) => option.long === flag.split('=')[0] || option.short === flag,
          );
          index += option?.required && !flag.includes('=') ? 2 : 1;
        }
        if (/^(backup|restore|restore-test)$/.test(args[index] ?? '')) found.push(args);
      }
      words = [];
    }
    for (const token of tokens) {
      if (token.startsWith('#') || /^[|;&<>\n]+$/.test(token)) {
        flush();
        continue;
      }
      const word = token.replace(
        /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
        (_, single: string | undefined, double: string | undefined, escaped: string | undefined) =>
          single ?? double?.replace(/\\(["\\$`])/g, '$1') ?? escaped ?? '',
      );
      // fly --command 'ocmgr …', ssh 'ocmgr …', and sh -c 'ocmgr …'.
      // Parse the quoted command separately; trailing fly flags stay outside it.
      const shellArgument =
        ['--command', '-c', '-C'].includes(words.at(-1) ?? '') || words[0] === 'ssh';
      if (/^['"]/.test(token) && shellArgument) shell(word);
      else words.push(word);
    }
    flush();
  }
  for (const block of blocks(markdown)) shell(block);
  return found;
}

function errors(markdown: string): string[] {
  const failures: string[] = [];
  for (const args of invocations(markdown)) {
    try {
      program().parse(args, { from: 'user' });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'commander.helpDisplayed' || code === 'commander.version') continue;
      failures.push(`${args.join(' ')}: ${(error as Error).message}`);
    }
  }
  return failures;
}

const fenced = (command: string) => `\`\`\`sh\n${command}\n\`\`\``;

describe('documented backup and restore invocations', () => {
  it('parses every documented invocation against the command declarations', () => {
    const docs = [
      ...markdown('docs'),
      ...markdown('test/fixtures/site'),
      ...markdown('packages/mcp/resources'),
      ...markdown('deploy/claude-plugin'),
      'README.md',
      'AGENTS.md',
    ];
    const failures: string[] = [];
    let seen = 0;
    for (const path of docs) {
      const text = read(path);
      seen += invocations(text).length;
      failures.push(...errors(text).map((error) => `${path}: ${error}`));
    }
    expect(seen).toBeGreaterThan(10);
    expect(failures).toEqual([]);
  });

  it.each([
    'ocmgr restore --list --json', // the original broken recovery step
    "ocmgr restore 'nightly.dump.age' --into '$URL' --list",
    'ocmgr restore <nightly dump> --into <url> --list',
    'ocmgr backup --keep=14 --unknown2=value',
    'ocmgr backup -z',
    'ocmgr backup --keep',
    'ocmgr restore dump.age --json', // --into is mandatory
    'fly console --command "ocmgr backup --bad" --app example',
  ])('rejects invalid arguments: %s', (command) => {
    expect(errors(fenced(command))).toHaveLength(1);
  });

  it('rejects --list even when the required restore destination is supplied', () => {
    expect(errors(fenced('ocmgr restore --into "$URL" --list --json'))).toEqual([
      expect.stringContaining("unknown option '--list'"),
    ]);
  });

  it('handles values, aliases, continuations, comments, and other tools', () => {
    const examples = [
      'ocmgr --json backup --keep=14 --out "./backup dir" --no-upload',
      'ocmgr --workspace workspace-id backup --json',
      "ocmgr restore <nightly dump> --into 'postgres://host/db?x=1&y=2' --privkey './key file'",
      'ocmgr backup --actor "operator --not-a-flag" --out=./backups',
      'ocmgr backup --actor "ocmgr backup --not-a-flag" --json',
      'ocmgr backup -h',
      'ocmgr backup -V',
      'ocmgr restore-test dump.age \\\n  --privkey ./key --json # --not-an-option',
      'fly console --command "ocmgr backup --json" --app example --region lhr',
      'fly console --command \'sh -c "ocmgr restore-test --json"\' --app example',
      'ocmgr backup --json | pg_dump --format=custom; age --encrypt -r recipient',
      'ocmgr backup --json > backup.json && fly status --app example',
      "ssh host 'cd /opt/ocmgr && docker compose exec -T app ocmgr backup --json'",
    ];
    for (const example of examples) {
      expect(invocations(fenced(example)), example).toHaveLength(1);
      expect(errors(fenced(example)), example).toEqual([]);
    }
  });

  it('respects matching fence delimiters and ignores prose', () => {
    const text =
      'ocmgr backup --bad\n  ~~~~sh\n  ocmgr backup --bad\n  ```\n  ocmgr backup --bad\n  ~~~~\nocmgr backup --bad';
    expect(errors(text)).toHaveLength(2);
    expect(errors('````sh\nocmgr backup --bad\n````')).toHaveLength(1);
  });

  it('ignores other commands and standalone tools', () => {
    expect(
      invocations(
        fenced(
          [
            'ocmgr organisations restore domain:example.test --json',
            'fly postgres backup restore recovery --app example',
            'pg_dump --dbname ocmgr --format custom',
            'age --decrypt --identity ./key backup.age',
          ].join('\n'),
        ),
      ),
    ).toEqual([]);
  });
});
