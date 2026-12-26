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

export const SAFE_IMPORT_ERRORS = [
  SAFE_IMPORT_ERROR,
  MISSING_IMPORT_FILE,
  IMPORT_PATH_OUTSIDE_IMPORT_DIR,
] as const;
