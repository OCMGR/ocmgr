import { toolHelp } from '../packages/mcp/src/explore/discovery.js';
import { TOOLS } from '../packages/mcp/src/tools.js';
/** Run after building workspace dependencies: pnpm exec tsx scripts/mcp-tool-list-size.ts */
import { toolListFixture } from '../packages/mcp/test/tool-list-fixture.js';

console.log(
  'Compact, act and full JSON-RPC tools/list responses (SDK request id 1). UTF-8 bytes; tokens estimated as ceil(chars/4), not a tokenizer.',
);
for (const [caller, write, admin, hosted] of [
  ['stdio, OCMGR_MCP_WRITE unset', false, false, false],
  ['stdio, OCMGR_MCP_WRITE=1', true, false, false],
  ['hosted, read', false, false, true],
  ['hosted, read+write', true, false, true],
  ['hosted, admin (read+write+admin)', true, true, true],
] as const) {
  for (const toolListMode of ['compact', 'act', 'full'] as const) {
    const snapshot = await toolListFixture(write, admin, {
      toolListMode,
      ...(hosted
        ? { hostedScopes: ['read', ...(write ? ['write'] : []), ...(admin ? ['admin'] : [])] }
        : {}),
    });
    console.log(
      JSON.stringify(
        {
          caller,
          mode: toolListMode,
          tools: snapshot.result.tools.length,
          bytes: Buffer.byteLength(snapshot.json),
          chars: snapshot.json.length,
          estimatedTokens: Math.ceil(snapshot.json.length / 4),
          instructionsBytes: Buffer.byteLength(snapshot.instructions),
          instructionsEstimatedTokens: Math.ceil(snapshot.instructions.length / 4),
          explore: (() => {
            const tool = snapshot.result.tools.find((t) => t.name === 'explore');
            const json = JSON.stringify(tool);
            return {
              bytes: Buffer.byteLength(json),
              estimatedTokens: Math.ceil(json.length / 4),
              descriptionEstimatedTokens: Math.ceil((tool?.description?.length ?? 0) / 4),
            };
          })(),
          largest: snapshot.result.tools
            .map((tool) => {
              const json = JSON.stringify(tool);
              return {
                name: tool.name,
                bytes: Buffer.byteLength(json),
                estimatedTokens: Math.ceil(json.length / 4),
              };
            })
            .sort((a, b) => b.bytes - a.bytes)
            .slice(0, 10),
        },
        null,
        2,
      ),
    );
  }
}

console.log('Compact explore help (UTF-8 JSON bytes):');
for (const name of ['search_members', 'list_activity', 'get_member']) {
  const tool = TOOLS.find((tool) => tool.name === name);
  if (!tool) throw new Error(`Missing tool ${name}`);
  console.log(JSON.stringify({ name, bytes: Buffer.byteLength(JSON.stringify(toolHelp(tool))) }));
}
