export function fixtureEvents(n: number): { topic: string; data: Record<string, unknown> }[];
export function summarize(
  statements: { query: string; queryid: string; calls: number | string }[],
  published: number,
  transactions: number,
  tenantTransactions: number,
  jobs: number,
  http: Record<string, number>,
): {
  published: number;
  perPublishedEvent: Record<string, number>;
  totals: {
    xact_commit: number;
    tenantTransactions: number;
    publishPathStatements: number;
    pgBossJobRows: number;
    outpostHttpCalls: Record<string, number>;
  };
  publishStatements: { queryid: string; calls: number }[];
};

export function publicationRate(
  published: number,
  startedAtMs: number,
  lastPublishedAt: string | Date,
): {
  elapsedSeconds: number;
  publishedEventsPerSecond: number;
};
