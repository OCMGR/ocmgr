import { AsyncLocalStorage } from 'node:async_hooks';
import { userInfo } from 'node:os';
import { CliError } from './errors.js';

type TerminalActor = { type: 'operator'; id: string };
const acting = new AsyncLocalStorage<TerminalActor>();

/** A local database operator label, never a claim to a signed-in user's identity. */
export function terminalActor(label?: string, env: NodeJS.ProcessEnv = process.env): TerminalActor {
  if (label === undefined && acting.getStore()) return acting.getStore() as TerminalActor;
  const id = (label ?? env.OCMGR_ACTOR ?? systemUser(env)).trim();
  if (
    !id ||
    id.length > 200 ||
    [...id].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  )
    throw new CliError('USAGE', '--actor / OCMGR_ACTOR must be 1–200 printable characters.');
  return { type: 'operator', id };
}

/**
 * The account running the command. `userInfo()` throws when the uid has no
 * passwd entry, which is every `docker run --user "$(id -u):$(id -g)"` the
 * install docs and the self-host workflow use, so it falls back to the
 * environment and then to the uid rather than failing every command.
 */
function systemUser(env: NodeJS.ProcessEnv): string {
  try {
    return userInfo().username;
  } catch {
    return env.USER ?? env.LOGNAME ?? `uid ${process.getuid?.() ?? 'unknown'}`;
  }
}

export function withTerminalActor<T>(label: string | undefined, fn: () => T): T {
  return acting.run(terminalActor(label), fn);
}
