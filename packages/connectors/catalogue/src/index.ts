/**
 * @ocmgr/connector-catalogue — the mapping catalogue (ADR 0020).
 *
 * One place where "this column means that observation field" is written down,
 * shared by the CSV importer, the generic push/webhook connector and the pieces
 * host. Mappings are YAML beside this source, validated against Zod, and tested
 * by the sample rows they carry.
 */

export * from './actions.js';
export * from './apply.js';
export * from './budget.js';
export * from './detect.js';
export * from './headers.js';
export * from './hubspot-properties.js';
export * from './json.js';
export * from './load.js';
export * from './samples.js';
export * from './schema.js';
export * from './sinks.js';
export * from './transforms.js';
export { keepsUnknownColumn } from './unknown-columns.js';
