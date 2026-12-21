// Keep only check names and statuses in self-host CI logs. Even a JSON parse
// error can quote part of the raw diagnostic, so never forward the exception.
import { readFileSync } from 'node:fs';

function fail(message) {
  console.error(message);
  process.exit(1);
}

let checks;
try {
  checks = JSON.parse(readFileSync(0, 'utf8')).checks;
} catch {
  fail('Doctor returned an unreadable report.');
}
if (!Array.isArray(checks)) fail('Doctor returned no checks.');

const required = new Set([
  'postgres',
  'db_password',
  'extensions',
  'migrations',
  'app_role',
  'rls',
]);
for (const check of checks) {
  const { name, status } = check ?? {};
  if (
    typeof name !== 'string' ||
    !/^[a-z][a-z0-9_]*$/.test(name) ||
    !['ok', 'failed', 'skipped'].includes(status)
  ) {
    fail('Doctor returned an invalid check.');
  }
  console.error(status.padEnd(8), name);
  if (status === 'ok') required.delete(name);
  if (status === 'failed') process.exitCode = 1;
}
if (required.size) fail(`Required checks did not pass: ${[...required].join(', ')}`);
