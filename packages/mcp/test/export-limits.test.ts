import { expect, it } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { collectToolExport } from '../src/tools/shared.js';

const remoteContext = (workspaceId: string) =>
  ({ workspaceId, retainExportFile: false }) as ToolContext;

const options = {
  subject: 'organisations' as const,
  format: 'csv' as const,
  inlineBytes: 64_000,
};

it('admits one served export per workspace without blocking another workspace', async () => {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  async function* slowChunks() {
    yield { text: 'header\n', rows: 0 };
    entered();
    await held;
    yield { text: 'row\n', rows: 1 };
  }
  async function* oneChunk() {
    yield { text: 'header\n', rows: 0 };
  }

  const first = collectToolExport(remoteContext('workspace-a'), slowChunks(), options);
  await started;
  try {
    await expect(
      collectToolExport(remoteContext('workspace-a'), oneChunk(), options),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(
      collectToolExport(remoteContext('workspace-b'), oneChunk(), options),
    ).resolves.toMatchObject({ content: 'header\n', truncated: false });
  } finally {
    release();
    await first;
  }
});
