/**
 * @ocmgr/fixtures — synthetic community generator with ground truth, the
 * matcher precision/recall harness that gates `pnpm test:matcher`, and the
 * fixture connector that pushes a generated community through the database
 * pipeline.
 */
export * from './connector.js';
export { FIRST_NAMES, SURNAMES_HEAD } from './data/names.js';
export * from './generate.js';
export * from './harness.js';
export * from './pairs.js';
export { perturbHex64, Rng, Zipf } from './rng.js';
