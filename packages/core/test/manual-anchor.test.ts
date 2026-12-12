import { expect, it } from 'vitest';
import { ClusterIndex, stateFrom } from '../src/cluster.js';

it.each([3, 4, 5])(
  'undo preserves the manual anchor regardless of activity (Ada activity %i)',
  (activity) => {
    const ix = ClusterIndex.from(
      stateFrom(
        [
          { id: 'ada', memberId: 'Ada', activity },
          { id: 'bob', memberId: 'Ada', activity: 2 },
          { id: 'cy', memberId: 'Ada', activity: 2 },
        ],
        [{ id: 'Ada', status: 'active', anchorIdentityId: 'ada' }],
        [
          {
            id: 'ab',
            aIdentityId: 'ada',
            bIdentityId: 'bob',
            confidence: 1,
            method: 'manual',
            evidence: {},
            createdBy: { type: 'user' },
            pinned: true,
          },
          {
            id: 'bc',
            aIdentityId: 'bob',
            bIdentityId: 'cy',
            confidence: 1,
            method: 'manual',
            evidence: {},
            createdBy: { type: 'user' },
            pinned: true,
          },
        ],
      ),
    );
    ix.unlink('ab', { type: 'user' });
    expect(ix.memberIdOf('ada')).toBe('Ada');
    expect(ix.memberIdOf('cy')).toBe(ix.memberIdOf('bob'));
    expect(ix.memberIdOf('cy')).not.toBe(ix.memberIdOf('ada'));
  },
);
