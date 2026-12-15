import type { ConnectorSetup } from '@ocmgr/core';
import { human } from './output.js';

/** Keep pasteable values intact; generic tabular output truncates long cells. */
export function connectionSetupText(setup: ConnectorSetup): string {
  if (!setup.ownApp) return human(setup).lines.join('\n');
  const { ownApp, humanSteps, ...details } = setup;
  const lines = setup.instanceApp
    ? [
        ...humanSteps.map((step) => `${step.what_to_say}\n${step.human_url}`),
        '',
        `Use your own ${ownApp.vendor} app:`,
      ]
    : [`Set up your own ${ownApp.vendor} app:`];
  for (const [index, step] of ownApp.steps.entries()) {
    lines.push(
      '',
      `${index + 1}. ${step.title}${step.afterConnect ? ' (after you connect)' : ''}`,
      `   ${step.instruction}`,
    );
    for (const row of step.values) {
      lines.push(`   ${row.label}: ${Array.isArray(row.value) ? row.value.join(', ') : row.value}`);
      if (row.note) lines.push(`   ${row.note}`);
    }
    if (step.warning) lines.push(`   Note: ${step.warning}`);
    if (step.link) lines.push(`   ${step.link.label}: ${step.link.url}`);
    if (step.inputs) lines.push(`   Inputs: ${step.inputs.join(', ')}`);
  }
  lines.push('', ...human(details).lines);
  return lines.join('\n');
}
