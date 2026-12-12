import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { writeExportOutput } from '../src/commands/export-output.js';
import { Output } from '../src/output.js';

it('streams stdout and preserves dry-run while creating private files exclusively', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ocmgr-cli-export-'));
  const path = join(dir, 'members.csv');
  let text = '';
  const out = new Output(true, {
    stdout: (s) => {
      text += s;
    },
    stderr: () => {},
  });
  async function* chunks() {
    yield { text: 'a\n', rows: 1 };
    yield { text: 'b\n', rows: 1 };
  }
  try {
    expect(await writeExportOutput(chunks(), out, {})).toEqual({ rows: 2, bytes: 4 });
    expect(text).toBe('a\nb\n');
    await writeExportOutput(chunks(), out, { file: path, dryRun: true });
    await expect(access(path)).rejects.toThrow();
    await writeExportOutput(chunks(), out, { file: path });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await expect(writeExportOutput(chunks(), out, { file: path })).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await readFile(path, 'utf8')).toBe('a\nb\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
