/** Stored diagnostics are untrusted, including historical rows without redaction. */
export const SAFE_IMPORT_ERROR = 'The import failed. Verify the connection and retry the import.';

export const MISSING_IMPORT_FILE =
  "The server import file or folder is missing. Import the file again for an upload source, or correct the path in the connection's settings and verify the connection.";

/**
 * A queued or served run read a path outside the workspace's import directory.
 * Names the directory's pattern, never the stored path or the server's own root.
 */
export const IMPORT_PATH_OUTSIDE_IMPORT_DIR =
  "The import path is outside this workspace's import directory, which queued and browser-started imports are limited to. Move the file into $OCMGR_IMPORT_DIR/<workspaceId> on the server (by default /data/imports/<workspaceId>), set its new path in the connection's settings, and verify the connection.";

/** The stored text `PathOutsideImportRootError` leaves on a run, as a SQL `like` pattern. */
export const IMPORT_PATH_OUTSIDE_STORED_PATTERN =
  'path must name a file or folder inside the import directory (%';

/** The saved position no longer fits the source, so only a new walk can succeed. */
export const IMPORT_RESTART_REQUIRED =
  "The import cannot continue from its saved position because this source's settings, access or files changed. Restart the import to read the source again from the beginning. Records already imported are not added twice.";

/**
 * What a refused position leaves on a run (`ConnectorCheckpointError`), as a
 * pattern both Postgres and JavaScript read. Every one says to restart with a
 * null cursor; one that a plain retry recovers does not.
 */
export const IMPORT_RESTART_STORED_PATTERN = '--cursor null|null cursor';

export const importRestartRequired = (error: string | null): boolean =>
  error !== null && new RegExp(IMPORT_RESTART_STORED_PATTERN).test(error);

export const SAFE_IMPORT_ERRORS = [
  SAFE_IMPORT_ERROR,
  MISSING_IMPORT_FILE,
  IMPORT_PATH_OUTSIDE_IMPORT_DIR,
  IMPORT_RESTART_REQUIRED,
] as const;
