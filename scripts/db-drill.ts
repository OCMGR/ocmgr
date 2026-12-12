/** Run from the checkout: node --import tsx scripts/db-drill.ts --json */
import { runDatabaseDrill } from '../packages/db/src/drill.js';

const url = process.env.DATABASE_URL;
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--json') || !url) {
  console.log(
    JSON.stringify({
      ok: false,
      checks: [
        {
          check: 'configuration',
          ok: false,
          detail:
            'Usage: DATABASE_URL=<direct scratch URL> node --import tsx scripts/db-drill.ts --json',
          hint: 'Optional OCMGR_DRILL_POOLED_URL checks reachability only. Supply credentials through the environment.',
        },
      ],
    }),
  );
  process.exitCode = 1;
} else {
  const checks = await runDatabaseDrill(url, process.env.OCMGR_DRILL_POOLED_URL);
  console.log(JSON.stringify({ ok: checks.every((check) => check.ok), checks }, null, 2));
  process.exitCode = checks.every((check) => check.ok) ? 0 : 1;
}
