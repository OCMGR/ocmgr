import { pathToFileURL } from 'node:url';
import { actTokenComparison } from '../packages/mcp/test/act-token-fixture.js';

export { actTokenComparison };

// No model, network, database or Docker. Run after building workspace dependencies:
// node --import tsx scripts/act-token-comparison.ts
// direct/act/reviewedAct use compact listings;
// leanAct/reviewedLeanAct use ?tools=act. Both omit advertised output schemas.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify((await actTokenComparison()).report, null, 2));
}
