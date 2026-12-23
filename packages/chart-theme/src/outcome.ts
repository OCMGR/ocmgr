/** Trusted built-in spec shared by Outcomes and saved reports. Use theme
 * series colours, including in dark mode. Forecast rows are separate from
 * observations even at the shared origin of the two lines. */
export const outcomeChart = {
  data: { name: 'rows' },
  encoding: {
    x: {
      field: 'deadline',
      type: 'temporal',
      scale: { type: 'utc' },
      axis: { title: null, tickCount: 5 },
    },
  },
  layer: [
    {
      transform: [{ filter: { field: 'series', equal: 'Forecast' } }],
      mark: { type: 'area', opacity: 0.17 },
      encoding: {
        y: { field: 'lower', type: 'quantitative', axis: { format: '.0%', title: null } },
        y2: { field: 'upper' },
      },
    },
    {
      transform: [{ filter: { field: 'series', equal: 'Forecast' } }],
      mark: { type: 'line', strokeDash: [5, 5], strokeWidth: 2 },
      encoding: {
        y: { field: 'rate', type: 'quantitative', axis: { format: '.0%', title: null } },
      },
    },
    {
      transform: [{ filter: { field: 'current', equal: true } }],
      mark: { type: 'rule', opacity: 0.5, strokeDash: [3, 4] },
    },
    {
      transform: [
        { filter: { field: 'current', equal: true } },
        { aggregate: [{ op: 'count', as: 'count' }], groupby: ['deadline'] },
      ],
      mark: { type: 'text', align: 'right', dx: -5, baseline: 'top' },
      encoding: { text: { value: 'Today' }, y: { value: 4 } },
    },
    ...['line', 'point'].map((type) => ({
      transform: [
        {
          filter:
            type === 'point'
              ? { field: 'current', equal: true }
              : { field: 'series', oneOf: ['Candidate', 'Baseline'] },
        },
      ],
      mark: type === 'point' ? { type, filled: true, size: 74 } : { type, strokeWidth: 2.5 },
      encoding: {
        y: { field: 'rate', type: 'quantitative', axis: { format: '.0%', title: null } },
        color: {
          field: 'series',
          type: 'nominal',
          scale: { domain: ['Candidate', 'Baseline'] },
          legend: { title: null, orient: 'bottom' },
        },
        tooltip: [
          { field: 'deadline', type: 'temporal', title: 'Aligned deadline' },
          { field: 'series', type: 'nominal' },
          { field: 'rate', type: 'quantitative', format: '.1%' },
          { field: 'met', type: 'quantitative' },
          { field: 'measured', type: 'quantitative' },
        ],
      },
    })),
  ],
};
