import { expect, it } from 'vitest';
import { read } from './workspace.js';

/**
 * The backup suites stand up a RustFS S3 server, and each copy of its name is
 * pinned to the multi-platform index by digest — a tag alone is a name somebody
 * else can move.
 */
const PINNED = /^docker\.io\/rustfs\/rustfs:\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/;

it('keeps the S3 fixture and docs on the same digest-pinned RustFS release', () => {
  const fixture = read('packages/cli/test/minio.ts');
  const image = fixture.match(
    /process\.env\.OCMGR_TEST_S3_IMAGE\s*\?\?\s*process\.env\.OCMGR_TEST_MINIO_IMAGE\s*\?\?\s*'([^']+)'/,
  )?.[1];
  // A missing match must fail, not compare two undefined values successfully.
  expect(image).toMatch(PINNED);
  expect(read('deploy/.env.example')).toContain(image);
});
