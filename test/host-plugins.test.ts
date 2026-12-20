import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';

const cwd = fileURLToPath(new URL('..', import.meta.url));

it('checks native reporting hooks against simulated hosts and a local receipt database', () => {
  execFileSync(
    process.execPath,
    ['--test', 'scripts/agent-reporting.test.mjs', 'scripts/openclaw-reporting.test.mjs'],
    { cwd, stdio: 'inherit' },
  );
  execFileSync('python3', ['-B', 'scripts/hermes-reporting-test.py'], { cwd, stdio: 'inherit' });
}, 20000);
