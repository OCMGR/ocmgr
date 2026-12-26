import { expect, it } from 'vitest';
import { csvHeader } from '../src/lib/csv-upload.js';

const file = (text: string) => new File([text], 'people.csv', { type: 'text/csv' });

it.each([';', '\t'])('says when a file separates its columns with %j', async (separator) => {
  await expect(
    csvHeader(file(`id${separator}name${separator}email\n1${separator}Ada${separator}a@b.co\n`)),
  ).rejects.toThrow('does not separate its columns with commas');
});

it('reads a file with one column', async () => {
  await expect(csvHeader(file('email\nada@example.com\n'))).resolves.toEqual(['email']);
});
