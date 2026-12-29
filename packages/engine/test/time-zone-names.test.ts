import { describe, expect, it } from 'vitest';
import { databaseTimeZone } from '../src/time-zones.js';

describe('databaseTimeZone', () => {
  it('names a zone the way the database does', () => {
    // What Chrome reports in India, Nepal and Ukraine.
    expect(databaseTimeZone('Asia/Calcutta')).toBe('Asia/Kolkata');
    expect(databaseTimeZone('Asia/Katmandu')).toBe('Asia/Kathmandu');
    expect(databaseTimeZone('Europe/Kiev')).toBe('Europe/Kyiv');
    // The current name stays itself, though the runtime may resolve it to the old one.
    expect(databaseTimeZone('Asia/Kolkata')).toBe('Asia/Kolkata');
    expect(databaseTimeZone('US/Pacific')).toBe('America/Los_Angeles');
    expect(databaseTimeZone('Europe/London')).toBe('Europe/London');
    expect(databaseTimeZone('UTC')).toBe('UTC');
  });

  it('leaves an abbreviation to the database, which reads a fixed offset', () => {
    // The runtime would make these America/Chicago and Asia/Dhaka.
    expect(databaseTimeZone('CST')).toBe('CST');
    expect(databaseTimeZone('BST')).toBe('BST');
  });

  it('refuses a zone nobody knows', () => {
    expect(() => databaseTimeZone('Mars/Olympus')).toThrow(RangeError);
  });
});
