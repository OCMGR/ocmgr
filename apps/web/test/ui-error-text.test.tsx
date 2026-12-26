import { screen } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/api/client.js';
import { errorCopy } from '../src/lib/error-copy.js';
import {
  NOT_AN_ID,
  plainInput,
  UI_NETWORK_ERROR,
  uiErrorMessage,
  uiErrorText,
  uiHint,
} from '../src/lib/ui-error-text.js';
import { mountAt } from './render.js';
import { reset, server } from './server.js';

/** What `PATCH /v1/routing-rules/{id}` answered in launch QA (2026-12-13), verbatim. */
const SCOPE_REFUSAL =
  'connection 94f069e8-cee7-4fa9-8401-39d1557d3eb2 cannot post to Slack: the token holds no scopes we could read. ' +
  'Add the `chat:write` bot scope in the app\'s "OAuth & Permissions" page and reinstall the app to the workspace. ' +
  'Store its new bot token with `PATCH /v1/connections/{id}` with `credentials.token`, then run `POST /v1/connections/{id}/verify` to confirm. ' +
  'The rule can be created disabled in the meantime.';

const API_WORDING =
  /\/v1\/|openapi\.json|`ocmgr|--[a-z]|credentials\.token|enabled: false|94f069e8/;

describe('plainInput', () => {
  it.each([
    ['invalid input: url: Invalid URL', 'URL: enter the full address, starting with https://.'],
    [
      'invalid input: displayName: Too short; api_key: Required',
      'Display name: Too short. Api key: Required.',
    ],
    ['invalid input: (root): Name a segment or a member', 'Name a segment or a member.'],
    ['invalid input: id: Invalid UUID', NOT_AN_ID],
    // The filter builder finds its row by this path.
    ['invalid input: all[1].op: Unknown operator', 'invalid input: all[1].op: Unknown operator'],
    ['That name is taken', 'That name is taken'],
  ])('%s', (text, expected) => expect(plainInput(text)).toBe(expected));
});

describe('uiErrorText', () => {
  it('turns a missing chat:write refusal into Sources actions', () => {
    const text = uiErrorText(SCOPE_REFUSAL);
    expect(text).not.toMatch(API_WORDING);
    expect(text).toContain("can't post yet: its token holds no scopes we could read.");
    expect(text).toContain('add the chat:write bot scope');
    expect(text).toContain('Sources');
    expect(text).toContain('Replace token');
    expect(text).toContain('keep the rule switched off');
  });

  it('keeps a missing connection identifier out of a routing error', () => {
    const text = uiErrorText(
      'connection 94f069e8-cee7-4fa9-8401-39d1557d3eb2 is not in this workspace',
    );
    expect(text).not.toContain('94f069e8');
    expect(text).toContain('Choose another connection');
  });

  it('names Reconnect Slack when no bot token is stored at all', () => {
    const text = uiErrorText(
      'connection 94f069e8-cee7-4fa9-8401-39d1557d3eb2 has no Slack bot token stored, so a live rule cannot post through it. ' +
        'Connect the Slack app (`POST /v1/connections/{id}/connect`; CLI: `ocmgr connection connect 94f069e8`) ' +
        'or store its xoxb- bot token (`PATCH /v1/connections/{id}` credentials.token), then run `POST /v1/connections/{id}/verify`. ' +
        'To save the rule now, create it switched off (`--disabled`, or enabled: false) and enable it once verify passes.',
    );
    expect(text).not.toMatch(API_WORDING);
    expect(text).toContain('no bot token yet');
    expect(text).toContain('Reconnect Slack');
  });

  it('sends a not-team DM refusal to the workspace settings and the team tag', () => {
    const text = uiErrorText(
      'Slack user U0123 is not on your team, and a routing rule only sends direct messages to your own staff — never to the community. ' +
        'Someone counts as team when they have a verified email on one of this workspace’s team domains (`PATCH /v1/settings` with teamDomains), ' +
        'or the reserved `team` tag (`POST /v1/members/{id}/tags` with member_id and tag: team). ' +
        'If you meant to tell the community about something, point the rule at a channel instead.',
    );
    expect(text).not.toMatch(API_WORDING);
    expect(text).toContain('Settings → Workspace');
    expect(text).toContain('team tag');
  });

  it('refuses a Slack export as a destination without naming tools', () => {
    const text = uiErrorText(
      'connection c-1 cannot be a routing destination: a Slack export is a ZIP file and has no token to post with. Use GET /v1/connectors/{kind} with kind slack, then POST /v1/connections.',
    );
    expect(text).not.toMatch(API_WORDING);
    expect(text).toContain('Connect the Slack app from Sources');
  });

  it('drops REST and CLI sentences from anything else and keeps what went wrong', () => {
    expect(
      uiErrorText(
        'That name is taken. Check the request against GET /openapi.json. Run `ocmgr tags list` to see them.',
      ),
    ).toBe('That name is taken.');
    expect(uiErrorText('Check the request against GET /openapi.json.')).toBe(
      'Check the request against GET /openapi.json.',
    );
    expect(uiErrorText('Slack is unavailable')).toBe('Slack is unavailable');
  });

  it('hides hints that are only API instructions', () => {
    expect(uiHint('Check the request against GET /openapi.json.')).toBeUndefined();
    expect(
      uiHint(
        'Check credentials with GET /v1/connections/{id}; update credentials with PATCH /v1/connections/{id}, then POST /v1/connections/{id}/verify.',
      ),
    ).toBeUndefined();
    expect(uiHint('Choose another name.')).toBe('Choose another name.');
    expect(
      errorCopy(
        new ApiError(
          400,
          'USAGE',
          'name is required',
          'Check the request against GET /openapi.json.',
        ),
      ).message,
    ).toBe("That request couldn't be read: name is required.");
  });

  it('also translates refusal details on screens that use errorCopy', () => {
    const copy = errorCopy(new ApiError(400, 'USAGE', SCOPE_REFUSAL));
    expect(copy.message).toContain('Replace token');
    expect(copy.message).not.toMatch(API_WORDING);
    expect(errorCopy(new TypeError('NetworkError when attempting to fetch resource.'))).toEqual({
      message: UI_NETWORK_ERROR,
      action: 'retry',
    });
  });

  it('says a failed fetch in words', () => {
    expect(uiErrorMessage(new TypeError('Failed to fetch'))).toBe(UI_NETWORK_ERROR);
    expect(uiErrorMessage('nope')).toBe('That did not go through.');
  });
});

describe('a name that is taken', () => {
  it.each([
    [
      'the same value already exists in organisation_sets (organisation_sets_name_idx)',
      'That name is already in use. Choose another.',
    ],
    ['name "Champions" already exists in tags', '“Champions” is already in use. Choose another.'],
    ['the same value already exists in links (links_open_pair_key)', 'That already exists.'],
  ])('says %s without the table', (message, shown) => {
    expect(plainInput(message)).toBe(shown);
  });
});

describe('routing settings', () => {
  beforeEach(() => {
    reset();
    server.use(
      http.patch('/v1/routing-rules/:id', () =>
        HttpResponse.json(
          {
            error: {
              code: 'USAGE',
              message: SCOPE_REFUSAL,
              hint: 'Check the request against GET /openapi.json.',
            },
          },
          { status: 400 },
        ),
      ),
    );
  });

  it('says what to do in Sources, not which REST route to call, when a rule cannot be switched on', async () => {
    const { user } = mountAt('/settings?section=routing');
    await user.click(await screen.findByRole('switch', { name: 'Everything → #firehose' }));
    await user.click(await screen.findByRole('button', { name: 'Switch on' }));
    const toast = await screen.findByText(/can't post yet/);
    expect(toast.textContent).toContain('Replace token');
    expect(toast.textContent).not.toMatch(API_WORDING);
  });
});
