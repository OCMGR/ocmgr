# Meetup connector

The population is one group. GraphQL reads memberships, available events with their hosts, and each event's paginated RSVPs. Member profiles contribute names and photos, never email or a fabricated handle. Activities carry event titles and links; no descriptions, answers to registration questions or message text are requested. Hosts count as `event_hosted` only once the event date has passed. An RSVP without a source timestamp contributes its member but no invented activity time.

**Unverified against the live API.** Cursor and parsing behavior are validated against the in-process fake server. Meetup requires an approved OAuth client, and restricted fields require Pro access; an ordinary account may not qualify. Apply through [Meetup OAuth clients](https://www.meetup.com/graphql/oauth/list/) before connecting. `ocmgr connect meetup` uses the vault-backed OAuth flow and callback `/connect/meetup/callback`; a pasted access token in `MEETUP_ACCESS_TOKEN` remains available. Verification probes membership access as well as the current user and group. Access failures stop the run with a setup hint. Pages use GraphQL `after` cursors, with at most 50 records per call. See [Meetup's GraphQL guide](https://www.meetup.com/graphql/guide/).

Configuration: `{"urlname":"my-group"}`. Optional `baseUrl` overrides the vendor endpoint for integration testing, and is refused unless it is https on the vendor's own hosts or a loopback address — every request to it carries the credential; `pageSize` controls bounded output pages. Credentials are supplied by the connector context, with `MEETUP_ACCESS_TOKEN` available as the CLI environment fallback. Run `ocmgr connection setup meetup --json` for human steps and verification.

```sh
pnpm --filter @ocmgr/connector-meetup test
pnpm --filter @ocmgr/connector-meetup typecheck
```
