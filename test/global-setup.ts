/** The closing Postgres banner: selected projects have already recorded whether they ran. */
import { clearDbSuiteTally, dbSuiteBanner } from '../packages/db/test/postgres.js';

export default function setup(): () => void {
  return () => {
    const banner = dbSuiteBanner();
    // stderr, beside vitest's own summary: stdout is where a `--reporter=json`
    // consumer expects only the report.
    if (banner !== null) console.error(`\n${banner}\n`);
    clearDbSuiteTally();
  };
}
