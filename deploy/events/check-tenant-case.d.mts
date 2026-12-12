type RedisCommand = (args: string[]) => Promise<unknown>;
export function findTenantCaseCollisions(
  commands: RedisCommand | RedisCommand[],
  deployment?: string,
): Promise<{ canonicalId: string; tenants: { id: string; destinations: number }[] }[]>;

export function validateConnectionOptions(args: string[]): string[];
