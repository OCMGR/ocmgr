import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { listObjects, newestDump, type S3Target, s3Request } from '../src/commands/backup-s3.js';
import { toCliError } from '../src/errors.js';

describe('large backup listings', () => {
  async function withEndpoint(reply: RequestListener, run: (target: S3Target) => Promise<void>) {
    const server = createServer(reply);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await run({
        bucket: 'b',
        prefix: '',
        region: 'auto',
        accessKeyId: 'k',
        secretAccessKey: 's',
        sessionToken: null,
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }

  it.each(['', '<NextContinuationToken></NextContinuationToken>'])(
    'refuses an incomplete listing with no usable continuation token (%s)',
    async (token) => {
      await withEndpoint(
        (_req, res) => {
          res.end(`<ListBucketResult><IsTruncated>true</IsTruncated>${token}</ListBucketResult>`);
        },
        async (target) => {
          await expect(
            listObjects(target).catch((error) => {
              throw toCliError(error);
            }),
          ).rejects.toMatchObject({
            code: 'CONNECTOR',
            message: expect.stringMatching(/without a continuation token/),
            exitCode: 5,
          });
        },
      );
    },
  );

  it.each(['<html>Unavailable</html>', '<ListBucketResult><Contents><Key>old</Key></Contents>'])(
    'rejects a successful HTTP response without a complete listing',
    async (body) => {
      await withEndpoint(
        (_req, res) => res.end(body),
        async (target) => {
          await expect(newestDump(target)).rejects.toThrow('invalid backup listing');
        },
      );
    },
  );

  it('ignores an unpublished modern archive even when there is no complete pair', async () => {
    const archive = 'ocmgr-20261121T000000.123456Z-0123456789abcdef0123456789abcdef.dump';
    await withEndpoint(
      (_req, res) =>
        res.end(
          `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Contents><Key>${archive}</Key><Size>7</Size></Contents></ListBucketResult>`,
        ),
      async (target) => {
        expect(await newestDump(target)).toBeNull();
      },
    );
  });

  it('refuses a cyclic continuation token instead of accumulating duplicate pages', async () => {
    let requests = 0;
    await withEndpoint(
      (_req, res) => {
        requests++;
        // A broken pagination loop must still return so the test stays bounded.
        const next = requests < 4 ? ['a', 'b', 'a'][requests - 1] : undefined;
        res.end(
          `<ListBucketResult><IsTruncated>${next !== undefined}</IsTruncated>${
            next === undefined ? '' : `<NextContinuationToken>${next}</NextContinuationToken>`
          }</ListBucketResult>`,
        );
      },
      async (target) => {
        await expect(
          listObjects(target).catch((error) => {
            throw toCliError(error);
          }),
        ).rejects.toMatchObject({
          code: 'CONNECTOR',
          message: expect.stringMatching(/repeated continuation token/),
          exitCode: 5,
        });
        expect(requests).toBe(3);
      },
    );
  });

  it.each(['x'.repeat(8 * 1024 * 1024 + 1), '€'.repeat(3 * 1024 * 1024)])(
    'rejects an oversized success response',
    async (body) => {
      await withEndpoint(
        (_req, res) => res.end(body),
        async (target) => {
          await expect(
            s3Request(target, {
              method: 'GET',
              key: '',
              payloadSha256: 'e3b0c442',
            }),
          ).rejects.toThrow(/exceeds 8 MiB/);
        },
      );
    },
  );

  it('classifies oversized listings as a storage failure', async () => {
    await withEndpoint(
      (_req, res) => res.end('x'.repeat(8 * 1024 * 1024 + 1)),
      async (target) => {
        await expect(
          listObjects(target).catch((error) => {
            throw toCliError(error);
          }),
        ).rejects.toMatchObject({ code: 'CONNECTOR', exitCode: 5 });
      },
    );
  });

  it('classifies exhausted transport retries as a storage failure', async () => {
    let attempts = 0;
    await withEndpoint(
      (req) => {
        attempts++;
        req.socket.destroy();
      },
      async (target) => {
        await expect(
          listObjects(target).catch((error) => {
            throw toCliError(error);
          }),
        ).rejects.toMatchObject({ code: 'CONNECTOR', exitCode: 5 });
        expect(attempts).toBe(4);
      },
    );
  }, 15_000);

  it('keeps a response exactly at the size limit intact', async () => {
    const body = 'x'.repeat(8 * 1024 * 1024);
    await withEndpoint(
      (_req, res) => res.end(body),
      async (target) => {
        const response = await s3Request(target, {
          method: 'GET',
          key: '',
          payloadSha256: 'e3b0c442',
        });
        expect(response.text.length).toBe(body.length);
      },
    );
  });

  it.each(['Z.dump', 'Z.dump.age', '.123456Z-0123456789abcdef0123456789abcdef.dump.age'])(
    'selects the newest full dump%s rather than a newer decisions dump',
    async (suffix) => {
      const full = `prod/ocmgr-20261001T000000${suffix}`;
      await withEndpoint(
        (_req, res) => {
          res.end(
            `<ListBucketResult><IsTruncated>false</IsTruncated>${[
              [full, '2026-10-01'],
              [`${full}.manifest.json`, '2026-10-01'],
              ['prod/ocmgr-20260930T235959Z.dump.age', '2026-10-04'],
              ['prod/ocmgr-decisions-20261002T000000Z.dump.age', '2026-10-02'],
              ['prod/ocmgr-20261131T030000Z.dump.age', '2026-12-01'],
              ['prod/ocmgr-20261131T030000Z.dump.age.manifest.json', '2026-12-01'],
              ['prod/ocmgr-20261002T000000Z.json', '2026-10-02'],
            ]
              .map(
                ([key, modified]) =>
                  `<Contents><Key>${key}</Key><Size>1</Size><LastModified>${modified}</LastModified></Contents>`,
              )
              .join(
                '',
              )}<Contents><Key>prod/ocmgr-20261005T000000Z.dump.age</Key><Size>0</Size></Contents></ListBucketResult>`,
          );
        },
        async (target) => {
          expect((await newestDump({ ...target, prefix: 'prod' }))?.key).toBe(full);
        },
      );
    },
  );

  it.each(['prod', 'archives/prod', ''])(
    'selects only direct backups for the configured prefix "%s"',
    async (prefix) => {
      const directory = prefix ? `${prefix}/` : '';
      const own = `${directory}ocmgr-20261001T000000Z.dump`;
      const keys = [
        own,
        `${directory}nested/ocmgr-20261002T000000Z.dump`,
        `${prefix}-old/ocmgr-20261003T000000Z.dump`,
      ];
      const prefixes: (string | null)[] = [];
      await withEndpoint(
        (req, res) => {
          const requested = new URL(req.url ?? '/', 'http://localhost').searchParams.get('prefix');
          prefixes.push(requested);
          const contents = keys
            .filter((key) => key.startsWith(requested ?? ''))
            .map((key) => `<Contents><Key>${key}</Key><Size>1</Size></Contents>`)
            .join('');
          res.end(`<ListBucketResult>${contents}</ListBucketResult>`);
        },
        async (target) => {
          expect((await newestDump({ ...target, prefix }))?.key).toBe(own);
          expect(prefixes).toEqual([directory]);
        },
      );
    },
  );

  it('prefers the newest complete archive pair across listing pages', async () => {
    const older = 'ocmgr-20261001T000000Z.dump.age';
    const newer = 'ocmgr-20261002T000000Z.dump.age';
    let sidecarBytes: number | null = null;
    await withEndpoint(
      (req, res) => {
        const firstPage = !req.url?.includes('continuation-token=');
        const files: [string, number][] = firstPage
          ? [
              [older, 7],
              [newer, 7],
            ]
          : [[`${older}.manifest.json`, 10]];
        if (firstPage && sidecarBytes !== null)
          files.push([`${newer}.manifest.json`, sidecarBytes]);
        const contents = files
          .map(([key, size]) => `<Contents><Key>${key}</Key><Size>${size}</Size></Contents>`)
          .join('');
        res.end(
          `<ListBucketResult><IsTruncated>${firstPage}</IsTruncated>${contents}${firstPage ? '<NextContinuationToken>next</NextContinuationToken>' : ''}</ListBucketResult>`,
        );
      },
      async (target) => {
        expect((await newestDump(target))?.key).toBe(older);
        sidecarBytes = 0;
        expect((await newestDump(target))?.key).toBe(older);
        sidecarBytes = 10;
        expect((await newestDump(target))?.key).toBe(newer);
      },
    );
  });

  it('reads the complete page and decodes object keys and continuation tokens', async () => {
    const seen: (string | null)[] = [];
    const server = createServer((req, res) => {
      const token = new URL(req.url ?? '/', 'http://localhost').searchParams.get(
        'continuation-token',
      );
      seen.push(token);
      res.setHeader('content-type', 'application/xml');
      if (token !== null) {
        res.end(
          '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>new&amp;&#x26;&#38;&lt;&gt;&quot;&apos;&amp;amp;.dump</Key><Size>1</Size><LastModified>2026-10-02</LastModified></Contents></ListBucketResult>',
        );
        return;
      }
      res.write('<ListBucketResult><IsTruncated>true</IsTruncated>');
      // Multiple chunks place the continuation token beyond the response-size limit.
      for (let i = 0; i < 1000; i++) {
        res.write(
          `<Contents><Key>backup-${i}.dump</Key><Size>1</Size><LastModified>2026-10-01</LastModified></Contents>`,
        );
      }
      res.end('<NextContinuationToken>next&amp;page</NextContinuationToken></ListBucketResult>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const listed = await listObjects({
        bucket: 'b',
        prefix: '',
        region: 'auto',
        accessKeyId: 'k',
        secretAccessKey: 's',
        sessionToken: null,
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      });
      expect(seen).toEqual([null, 'next&page']);
      expect(listed).toHaveLength(1001);
      expect(listed.at(-1)?.key).toBe('new&&&<>"\'&amp;.dump');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
