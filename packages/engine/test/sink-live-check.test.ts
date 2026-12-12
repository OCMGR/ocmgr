import {
  pieceMapping,
  runSinkLiveCheck,
  SinkLiveCheckOptions,
  sinkMappingById,
} from '@ocmgr/pieces-host';
import { expect, it } from 'vitest';
import { SINK_REDACTED_COLUMN, SINK_VERSION_COLUMN } from '../src/sinks.js';

it('probes the same Snowflake columns the engine stamps on warehouse tombstones', async () => {
  const mapping = sinkMappingById('snowflake');
  const plan = await runSinkLiveCheck(
    mapping,
    pieceMapping('snowflake'),
    { database: 'CHECKS' },
    SinkLiveCheckOptions.parse({ dryRun: true }),
  );
  expect(plan.steps).toHaveLength(1);
  const props = plan.steps[0]?.sent.propsValue as Record<string, unknown>;
  const columns = props.table_column_values as Record<string, unknown>;
  const quoted = (name: string) => `"${name.toUpperCase()}"`;
  expect(Object.keys(columns).sort()).toEqual(
    [
      ...new Set(
        [
          mapping.sink.key_property,
          ...mapping.fields.map((field) => field.to),
          SINK_VERSION_COLUMN,
          SINK_REDACTED_COLUMN,
        ].map(quoted),
      ),
    ].sort(),
  );
  expect(columns[quoted(SINK_VERSION_COLUMN)]).toBe(plan.probeId);
  expect(columns[quoted(SINK_REDACTED_COLUMN)]).toBe(true);
});
