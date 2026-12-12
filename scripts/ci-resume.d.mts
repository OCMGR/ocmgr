export interface LedgerFile {
  project: string;
  file: string;
}
export interface Ledger {
  done: Map<string, LedgerFile>;
  failed: Map<string, LedgerFile>;
  tainted: boolean;
}
export function resultsDir(): string;
export function ledgerPath(sha: string, target: string): string;
export function fileKey(entry: LedgerFile): string;
export function readLedger(path: string): Ledger;
export function sealLedger(path: string): void;
export function remainingFiles(
  listed: { file: string; projectName: string }[],
  ledger: Ledger,
  root: string,
): LedgerFile[];
