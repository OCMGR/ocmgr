/**
 * `docker run --user "$(id -u):$(id -g)"` runs the CLI as a uid the image has
 * no passwd entry for, and `os.userInfo()` throws there (uv_os_get_passwd
 * ENOENT). Actor resolution must tolerate this, including for `doctor --init`.
 */
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('node:os');
  vi.resetModules();
});

it('labels the operator without a passwd entry instead of failing', async () => {
  vi.doMock('node:os', async (original) => ({
    ...(await original<typeof import('node:os')>()),
    userInfo: () => {
      throw new Error('uv_os_get_passwd returned ENOENT (no such file or directory)');
    },
  }));
  const { terminalActor } = await import('../src/actor.js');
  expect(terminalActor(undefined, { USER: 'runner' })).toEqual({ type: 'operator', id: 'runner' });
  expect(terminalActor(undefined, {}).id).toMatch(/^uid \d+$|^uid unknown$/);
  expect(terminalActor(undefined, { OCMGR_ACTOR: 'ops' }).id).toBe('ops');
});
