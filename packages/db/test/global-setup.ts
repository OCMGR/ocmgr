/**
 * The global setup every database-backed project points at.
 *
 * It reuses a Postgres that already exists — `$DATABASE_URL`, or the one
 * container this run has already started for its other projects — and starts
 * one only when it is the first to ask. `packages/db/test/postgres.ts` holds
 * the refcount; running a single package on its own therefore still gets a
 * container of its own, started and stopped by this file.
 *
 * Without a Docker daemon the tests need a real Postgres they cannot have — RLS,
 * roles and triggers — so the choice is between skipping and failing, and the
 * default is failing: skipping every database suite can look like a green run.
 * `pnpm test` defaults `OCMGR_REQUIRE_DOCKER` to `default`, which
 * `OCMGR_ALLOW_NO_DOCKER=1` may override for a laptop without Docker; the run
 * then reports that it was partial. CI sets `OCMGR_REQUIRE_DOCKER=1`, which
 * cannot be overridden by that opt-out.
 * Running one package on its own (`pnpm --filter @ocmgr/db test`) sets
 * neither and still skips.
 */
import type { TestProject } from 'vitest/node';
import {
  acquireSharedPostgres,
  dockerAvailable,
  NO_DOCKER_MESSAGE,
  PARTIAL_RUN_LINE,
  presetDatabaseUrl,
  REQUIRE_DOCKER_MESSAGE,
  recordDbSuite,
  requireDocker,
} from './postgres.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Superuser URL of the test cluster's `postgres` database, or null to skip. */
    databaseUrl: string | null;
    cloneFixtures: boolean;
  }
}

export default async function setup(
  project: TestProject,
): Promise<(() => Promise<void>) | undefined> {
  project.provide('cloneFixtures', false);
  const preset = presetDatabaseUrl();
  if (preset !== undefined) {
    project.provide('databaseUrl', preset);
    recordDbSuite(project.name, 'ran');
    return undefined;
  }
  if (!dockerAvailable()) {
    if (requireDocker()) {
      throw new Error(`OCMGR_REQUIRE_DOCKER=1: ${REQUIRE_DOCKER_MESSAGE}`);
    }
    console.warn(`\n[${project.name}] ${NO_DOCKER_MESSAGE}\n  ${PARTIAL_RUN_LINE}\n`);
    project.provide('databaseUrl', null);
    recordDbSuite(project.name, 'skipped');
    return undefined;
  }
  const { url, release } = await acquireSharedPostgres();
  // Only a single-run, harness-owned cluster can keep a template until teardown.
  // External clusters outlive the run, and a watch rerun can change migrations.
  project.provide('cloneFixtures', !project.vitest.config.watch);
  project.provide('databaseUrl', url);
  recordDbSuite(project.name, 'ran');
  // Vitest awaits the teardown, so the last project out drains the cluster's
  // sessions before its container is stopped.
  return () => release();
}
