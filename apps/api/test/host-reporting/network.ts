import { isIPv4 } from 'node:net';

// Prefer the disposable bridge. Some daemons only report a gateway for
// the default bridge. Never fall back to a wildcard listener.
export function linuxGateway(network: string, inspect: (name: string) => string) {
  for (const name of [network, 'bridge']) {
    const ip = inspect(name)
      .split(/\s+/)
      .find((addr) => isIPv4(addr) && addr !== '0.0.0.0');
    if (ip) return ip;
  }
  throw new Error('No IPv4 gateway on either Docker bridge');
}

export function publishedPostgres(containers: string, port: string) {
  const name = containers
    .split('\n')
    .find(
      (line) => /^ocmgr-test-\d+-\d+ /.test(line) && line.includes(`127.0.0.1:${port}->5432/tcp`),
    )
    ?.split(' ')[0];
  if (!name) throw new Error('Cannot find the disposable Postgres container for Outpost');
  return name;
}
