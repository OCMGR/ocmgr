/** Stamp the artifact, never consult git or mutable environment variables at runtime. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
function git(...args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}
const version =
  process.env.OCMGR_VERSION ||
  git('describe', '--tags', '--match', 'v[0-9]*', '--always', '--dirty') ||
  '0.0.0-dev';
const revision = process.env.OCMGR_REVISION || git('rev-parse', 'HEAD') || 'unknown';
const label = `${version} (${revision})`;
if (!process.argv.includes('--api-only'))
  writeFileSync(
    new URL('../dist/build-version.js', import.meta.url),
    `export const VERSION = ${JSON.stringify(label)};\n`,
  );

const apiOutput = new URL('../../../apps/api/dist/version.js', import.meta.url);
if (existsSync(new URL('../../../apps/api/dist/', import.meta.url))) {
  const packageVersion = JSON.parse(
    readFileSync(new URL('../../../apps/api/package.json', import.meta.url), 'utf8'),
  ).version;
  const apiVersion = `${process.env.OCMGR_VERSION || packageVersion}${revision === 'unknown' ? '' : `+${revision.slice(0, 9)}`}`;
  writeFileSync(apiOutput, `export const VERSION = ${JSON.stringify(apiVersion)};\n`);
}
