import {
  auditErasureRefusal,
  classifyError,
  configureEgress,
  MemberErasedError,
} from '@ocmgr/engine';
/** Glue between commander actions and the output/error conventions. */
import { instanceJudgment } from '@ocmgr/judgment';
import type { Command } from 'commander';
import { terminalActor, withTerminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { toCliError } from '../errors.js';
import { Output } from '../output.js';
import { resolveEgressConfig } from '../runtime-env.js';
import { validateToolFlags } from '../tool-flags.js';

export interface GlobalOptions {
  /** Parsed against the matching tool before dispatch by validateToolFlags. */
  expectedFields?: Record<string, unknown>;
  idempotencyKey?: string;
  eventId?: string;
  actor?: string;
  json?: boolean;
  workspace?: string;
  dryRun?: boolean;
}

/** Thrown inside a tenant transaction to roll it back while keeping a result. */
export class DryRunRollback<T> extends Error {
  constructor(readonly result: T) {
    super('dry run: rolled back');
    this.name = 'DryRunRollback';
  }
}

export function isDryRunRollback<T>(err: unknown): err is DryRunRollback<T> {
  return err instanceof DryRunRollback;
}

type Action<O extends GlobalOptions, A extends unknown[]> = (
  out: Output,
  opts: O,
  ...args: A
) => Promise<void>;

/**
 * Wrap an action: merge global options (`--json`, `--workspace`, `--dry-run`),
 * route the result through `Output`, and turn any throw into a `CliError` with
 * the right exit code. Commander passes positionals first and the command last.
 */
export function withOutput<O extends GlobalOptions, A extends unknown[]>(
  action: Action<O, A>,
): (...commanderArgs: unknown[]) => Promise<void> {
  return async (...commanderArgs: unknown[]) => {
    const command = commanderArgs[commanderArgs.length - 1] as Command;
    const opts = command.optsWithGlobals() as O & { cursor?: string | undefined };
    const positionals = commanderArgs.slice(0, -2) as A;
    const out = new Output(opts.json === true);
    try {
      if (command.name() !== 'doctor') instanceJudgment();
      const egress = resolveEgressConfig();
      configureEgress(egress.policy, egress);
      await validateToolFlags(command, opts);
      // Treat an empty page token like the first page. Keep the property
      // present so it still overrides a token supplied through --input.
      if (opts.cursor === '') opts.cursor = undefined;
      await withTerminalActor(opts.actor, () => action(out, opts, ...positionals));
    } catch (err) {
      // A dry run writes nothing, its refusal row included.
      if (err instanceof MemberErasedError && opts.dryRun !== true) {
        // Action finally blocks have already closed their handles and rolled
        // back. Record using a new short transaction before rendering conflict.
        // The audit writer never throws, and neither may opening its pool: the
        // CONFLICT (exit 6) is what the caller is owed either way.
        let handles: ReturnType<typeof openHandles> | undefined;
        const names: string[] = [];
        for (let current: Command | null = command; current; current = current.parent)
          names.unshift(current.name());
        await auditErasureRefusal(
          (fn) => {
            handles = openHandles();
            return handles.db.tenant(requireWorkspace(opts.workspace), fn);
          },
          err,
          { actor: terminalActor(opts.actor), surface: 'cli', path: names.join(' ') },
          (auditError) =>
            out.note('warning: the refusal could not be recorded in the audit log', {
              error: classifyError(auditError).message,
            }),
        );
        await handles?.close().catch(() => undefined);
      }
      const cliErr = toCliError(err);
      out.error(cliErr);
      process.exitCode = cliErr.exitCode;
    }
  };
}
