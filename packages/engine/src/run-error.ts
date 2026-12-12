/** Stored diagnostics are untrusted, including historical rows without redaction. */
export const SAFE_IMPORT_ERROR = 'The import failed. Verify the connection and retry the import.';

export const MISSING_IMPORT_FILE =
  'The server import file or folder is missing. Run ocmgr csv import for an upload source, or correct its path with ocmgr connection update and run ocmgr connection verify.';
export const SAFE_IMPORT_ERRORS = [SAFE_IMPORT_ERROR, MISSING_IMPORT_FILE] as const;
