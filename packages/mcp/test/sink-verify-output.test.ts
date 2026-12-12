/**
 * `verify_sink`'s output is parsed with its Zod schema on every surface, and a
 * `z.object` drops what it does not declare. What verify reports for a person
 * to act on has to survive that parse, or REST and MCP callers never see it.
 */
import { describe, expect, it } from 'vitest';
import { VerifySinkOutput } from '../src/schemas/sinks.js';

const base = {
  ok: true,
  message: 'member_id is there.',
  details: {
    mapping: 'google-sheets',
    piece: '@activepieces/piece-google-sheets',
    keyProperty: 'member_id',
  },
};

describe('verify_sink output', () => {
  it('keeps the spreadsheet a drive.file verify created', () => {
    const provisioned = {
      configKey: 'spreadsheet_id',
      id: '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      url: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit',
    };
    expect(
      VerifySinkOutput.parse({ ...base, details: { ...base.details, provisioned } }).details,
    ).toMatchObject({ provisioned });
  });

  it('keeps the scopes and properties a HubSpot verify found missing', () => {
    const details = {
      ...base.details,
      mapping: 'hubspot',
      missingScopes: ['crm.objects.contacts.write'],
      missingProperties: ['ocmgr_tags'],
    };
    expect(VerifySinkOutput.parse({ ...base, ok: false, details }).details).toMatchObject({
      missingScopes: ['crm.objects.contacts.write'],
      missingProperties: ['ocmgr_tags'],
    });
  });
});
