/** Keep operator CLI imports off long-running Fly services. */
import { CliError } from './cli-error.js';

export class FlyServiceCommandError extends CliError {
  constructor(group: string) {
    super(
      'CONFIG',
      `Operational CLI commands cannot run on a Fly ${group} machine: they share memory with a live service.`,
      'Use the API, MCP or web app, or an explicitly approved temporary Fly console machine with at least 1 GB memory.',
    );
    this.name = 'FlyServiceCommandError';
  }
}

export function guardFlyServiceCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  // Fly release and disposable console machines have their own process groups.
  // Help/version never reach preAction. This is an operational guard, not an
  // authorization boundary; it deliberately does not inspect credentials.
  const group = env.FLY_PROCESS_GROUP;
  const startup =
    group === 'web' ? 'serve' : group === 'worker' || group === 'pieces' ? 'worker' : null;
  if (startup !== null && command !== startup) {
    throw new FlyServiceCommandError(group as string);
  }
}
