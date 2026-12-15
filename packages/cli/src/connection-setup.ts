import type { ConnectorSetup } from '@ocmgr/core';
import { human } from './output.js';

/** Keep pasteable values intact; generic tabular output truncates long cells. */
export function connectionSetupText(setup: ConnectorSetup): string {
  if (!setup.ownApp) return human(setup).lines.join('\n');
  const { ownApp, humanSteps, ...details } = setup;
  const lines = setup.instanceApp
    ? [
        ...(humanSteps[0] ? [humanSteps[0].what_to_say, humanSteps[0].human_url, ''] : []),
        ownApp.instance?.description ?? 'Approve the Datum app, then verify the connection.',
        ...(ownApp.instance?.values.map(
          (row) =>
            `${row.group ?? row.label}: ${Array.isArray(row.value) ? row.value.join(', ') : (row.value ?? '')}`,
        ) ?? []),
        ownApp.instance?.note ?? '',
        '',
        ...(ownApp.customerApp ? [`Use your own ${ownApp.vendor} app:`] : []),
      ]
    : [
        ownApp.mode === 'token'
          ? `Connect ${ownApp.vendor} with a personal access token:`
          : `Set up your own ${ownApp.vendor} app:`,
      ];
  for (const [index, step] of (setup.instanceApp && !ownApp.customerApp
    ? []
    : ownApp.steps
  ).entries()) {
    lines.push(
      '',
      `${index + 1}. ${step.title}${step.afterConnect ? ' (after you connect)' : ''}`,
      `   ${step.instruction}`,
    );
    for (const row of step.values) {
      const label = row.group ?? row.label;
      if (Array.isArray(row.value))
        lines.push(`   ${label}:`, ...row.value.map((value) => `     ${value}`));
      else
        lines.push(
          `   ${label}: ${row.kind === 'empty' ? 'Leave empty' : (row.value ?? 'Shown after you connect')}`,
        );
      if (row.note) lines.push(`   ${row.note}`);
    }
    if (step.warning) lines.push(`   Note: ${step.warning}`);
    if (step.link) lines.push(`   ${step.link.label}: ${step.link.url}`);
    if (step.inputs) lines.push(`   Inputs: ${step.inputs.join(', ')}`);
  }
  lines.push('', ...human(details).lines);
  return lines.join('\n');
}
