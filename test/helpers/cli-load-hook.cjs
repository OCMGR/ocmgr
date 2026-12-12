// CommonJS dependencies are invisible to Node's ESM load hook.
const { appendFileSync } = require('node:fs');
const Module = require('node:module');
const load = Module._load;
Module._load = function (...args) {
  const [request, parent, isMain] = args;
  const filename = Module._resolveFilename(request, parent, isMain);
  appendFileSync(process.env.OCMGR_TEST_MODULE_LOG, `${filename}\n`);
  return load.apply(this, args);
};
