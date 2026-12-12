# Set up SCIM provisioning

SCIM lets your identity provider add and remove workspace members. You must be
a workspace owner. First [set up SSO](setup.md#single-sign-on).
Only addresses on the exact verified SSO domain are accepted.

## Connect the identity provider

1. Open **Settings → Security → Provisioning (SCIM)**.
2. Select **Connect SCIM**.
3. Copy the base URL and token. The token is shown once. Store it in your IdP's secret field.
4. Follow the steps for your IdP below.
5. Assign a test person to the app. Run `ocmgr sso scim status --json` and check that `activeUsers` increases. Check the person's role in **Settings → Members**.
6. Unassign the test person. Check that the workspace membership is removed.

To connect from the terminal, run `ocmgr sso scim create --days 365 --json`.
The result contains `baseUrl`, `token`, `credentialId` and `expiresAt`.
Do not put the token in logs, reports or source control.

## Okta

1. Open the Datum app's **Provisioning** tab.
2. Enable the SCIM integration. Paste the base URL into the SCIM connector URL field.
3. Select HTTP Header authentication. Paste the bearer token into the token field.
4. Set the unique user identifier to `userName`. Test the connection.
5. Enable **Create Users**, **Update User Attributes** and **Deactivate Users**.
6. Assign people to the app. Push groups if needed; groups do not change Datum roles.

## Microsoft Entra ID

1. Open the Datum enterprise application and select **Provisioning**.
2. Set provisioning mode to **Automatic**.
3. Enter the base URL as the tenant URL and the token as the secret token.
4. Select **Test Connection**, then save the settings.
5. Map `userName` and the primary email to the person's address on the verified domain.
6. Scope provisioning to assigned users and groups, then start provisioning.

## Rotate or revoke a token

Use **Rotate token** in Security, or run `ocmgr sso scim rotate --json`. Copy the
new token into the IdP. The old token remains valid for at most seven days.
Two tokens can be active at once. Revoke an old token before rotating again
during that overlap.

```sh
ocmgr sso scim status --json
ocmgr sso scim revoke <credentialId> --json
```

Status updates each token's last-use time at most once every five minutes.
A token expires after one year by default. Creation accepts 30 to 730 days.
Rotating the instance's `OCMGR_AUTH_SECRET` invalidates all SCIM tokens.

## Remove the connection

Select **Disconnect**, or run `ocmgr sso scim remove --json`. People already
added stay members. Removing SSO or unverifying its domain also disconnects
SCIM. These paths use Datum's own decommission function and trigger instead of
the plugin's native decommission, so memberships are kept. Remove unwanted
memberships separately.

Deactivation and deletion remove access to this workspace, end sessions active
in this workspace and disconnect its agent grants. Other workspaces remain
available. SCIM refuses to remove the last owner: add another owner first.
Email changes are refused because an account is shared across workspaces;
deprovision and provision again. SCIM does not change existing roles, grant
owner, disable JIT or change Require SSO.

The billing gate exempts both `/auth/scim/v2/*` and the `/v1/sso/scim`
management routes. Provisioning, deprovisioning, revoking a token and removing
the connection remain available after a plan lapses.

As with SSO, workspace audit rows are written after the auth transaction
commits, because `ocmgr_auth` has no tenant grants. The audit rows are not
atomic with the auth change. If an audit write fails, the server logs the action
and connection ID and returns the result of the committed change.

SCIM allows about 60 failed bearer authentications per minute per client per
process, checked before credential lookup, alongside the 600 requests per minute
per connection limit. The anonymous throttle reuses `OCMGR_TRUST_PROXY` address
resolution and groups IPv6 addresses by /64. Addresses stay only in the
in-process counter and are never stored, logged or audited. Successful requests
do not spend this budget. Recently successful tokens bypass the anonymous
throttle and are still verified on every request; a first-use token at an
already throttled address must wait for the SCIM 429 response's `retry-after`.
