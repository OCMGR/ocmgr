/** Browser-safe header scoring and schema: no filesystem, crypto or row ingestion. */

export { AnalyticsSinkConfig } from './analytics-sink.js';
export * from './detect.js';
export * from './hubspot-properties.js';
export { Mapping } from './schema.js';
export { keepsUnknownColumn } from './unknown-columns.js';
export { isMemberWarehouse } from './warehouse-members.js';
