import { render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Chart } from '../src/ui/Chart.js';

vi.mock('@ocmgr/chart-theme', async (original) => ({
  ...(await original<typeof import('@ocmgr/chart-theme')>()),
  TEAM_FILL: '#Ab12Cd',
  TEAM_HATCH: '<defs><pattern id="ocmgr-team-hatch"><rect fill="#Ab12Cd"/></pattern></defs>',
}));
const embed = vi.hoisted(() =>
  vi.fn(async (target: HTMLElement) => {
    target.innerHTML =
      '<svg><rect data-team="true" fill="#ab12cd"/><rect data-other="true" fill="#D4D4D4"/></svg>';
    return { finalize: () => {} };
  }),
);
vi.mock('vega-embed', () => ({ default: embed }));
it('hatches the shared theme sentinel even when its colour changes', async () => {
  const { container } = render(
    <Chart
      chart={{ data: { name: 'rows' }, mark: 'bar' }}
      rows={[{ n: 1 }]}
      title="Team"
      definition="All recorded history"
    />,
  );
  await waitFor(() =>
    expect(container.querySelector('[data-team]')).toHaveAttribute(
      'fill',
      'url(#ocmgr-team-hatch)',
    ),
  );
  expect(container.querySelector('[data-other]')).toHaveAttribute('fill', '#D4D4D4');
  expect(container.querySelector('defs rect')).toHaveAttribute('fill', '#Ab12Cd');
  expect(embed).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    expect.objectContaining({
      ast: true,
      defaultStyle: false,
      tooltip: { disableDefaultStyle: true },
    }),
  );
});
