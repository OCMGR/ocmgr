import { describe, expect, it } from 'vitest';
import { MaxWorkspaces, workspaceSlug } from '../src/workspace-creation.js';

describe('workspace creation inputs', () => {
  it.each([undefined, ''])('treats %s as unlimited', (value) => {
    expect(MaxWorkspaces.parse(value)).toBeUndefined();
  });
  it.each(['1', '3', '500'])('accepts a positive integer %s', (value) => {
    expect(MaxWorkspaces.parse(value)).toBe(Number(value));
  });
  it.each(['0', '-1', '1.5', 'unlimited', 'Infinity', '9007199254740992'])(
    'refuses %s',
    (value) => {
      expect(MaxWorkspaces.safeParse(value).success).toBe(false);
    },
  );
  it('retains the terminal slug spelling and fallback', () => {
    expect(workspaceSlug('Mý Community!')).toBe('my-community');
    expect(workspaceSlug('***')).toBe('workspace');
  });
});
