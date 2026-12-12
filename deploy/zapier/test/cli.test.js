const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// The security override upgrades Yeoman across majors. Exercise the CLI's own
// generator and ESM wrapper so an API incompatibility cannot hide behind the
// integration's runtime-only tests. Never install the generated dependencies.
test('patched Yeoman runs the Zapier CLI project generator', async () => {
  const { createEnv } = require('zapier-platform-cli/src/utils/esm-wrapper');
  const { ProjectGenerator } = require('zapier-platform-cli/src/generators');
  const cwd = process.cwd();
  const directory = mkdtempSync(path.join(tmpdir(), 'ocmgr-zapier-cli-'));
  try {
    const env = await createEnv({ cwd: directory, skipInstall: true });
    env.registerStub(await ProjectGenerator, 'zapier:integration');
    await env.run('zapier:integration', {
      path: directory,
      template: 'minimal',
      module: 'commonjs',
      language: 'javascript',
      skipInstall: true,
    });
    const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
    assert.equal(manifest.dependencies['zapier-platform-core'], '19.1.0');
    assert.match(readFileSync(path.join(directory, 'index.js'), 'utf8'), /module\.exports/);
  } finally {
    process.chdir(cwd);
    rmSync(directory, { recursive: true, force: true });
  }
});
