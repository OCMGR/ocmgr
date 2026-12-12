import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { ROOT, read } from './workspace.js';

it('qualifies the email-domain derivation claim everywhere in the tree', () => {
  // Include generated API descriptions and all tracked pages so the claim
  // stays consistent across the tree.
  const files = execFileSync('git', ['grep', '-I', '-i', '-l', '-z', 'corporate'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  // Require a non-empty result without naming specific files: a file that
  // stops saying "corporate" need not qualify the word.
  expect(files.length, 'the grep found nothing, so the check below proves nothing').toBeGreaterThan(
    0,
  );
  const wrong = files.filter((file) => {
    const text = read(file)
      .replace(/^\s*\*\s?/gm, '')
      .replace(/\s+/g, ' ');
    return /(?<!non-enrichment )\bcorporate\s+email\s+domains\b/i.test(text);
  });
  expect(wrong, 'organisation derivation must exclude enrichment addresses').toEqual([]);
  // A whole-tree grep and a read of every hit: sized for a loaded CI runner,
  // not the default 5 s.
}, 30_000);
