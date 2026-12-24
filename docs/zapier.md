# Test and register a Zapier integration

## Test a workflow connection

Version 0.2.0 adds a separate connection for the [Datum event trigger and reporting actions](workflow-providers.md#zapier).
Leave the destination ID blank on existing contact connections. Verify that a report-only connection can pair with its own destination and cannot look up a member.
Test the trigger with the sample before publishing a private Zap. With a disposable member event, check that a repeated delivery runs the action once, progress appears under Automations, and turning off the Zap stops delivery. A filtered path can leave an event with no reported outcome. Check Zap History before retrying.

## Report a member action in 0.3.0

Use a Datum instance that accepts paired action reports on `POST /v1/community-actions`. Keep the **Workflow reports only** connection for the trigger and reporting steps. Use a separate connection for contact lookups or writes.

1. Start with **New Datum Event**. Choose an event that names a member.
2. Perform the action, then add **Report Workflow Progress** with the trigger's **Delivery ID** and the configured step key.
3. Add **Report Community Action**. Map **Run ID** from the progress step and **Member reference** from the trigger. Choose an action type such as `welcome` and the actual result. This step records the report without sending a message.
4. Give each action in the run a distinct, stable **Action key**, such as `welcome_email`. Reuse it for later updates. The **Update key** defaults to the result. Give a new attempt with the same result a distinct update key. Retry a request with the same inputs.
5. Add **Finish Workflow** at the end of the path. In Automations, open the run and check its reported action. A matching outcome can count a successful report before the goal.

The paired sample run and member return an example receipt without writing to Datum. For a live test use a disposable member and check that replaying the reporting step returns the same Action ID. A connection for a different workflow or a member from another delivery should fail with `Item unavailable`. From version 0.3.1, the message also names the fields to check. Datum gives the same answer while the destination is off, so test live reports with the Zap on. From version 0.3.2, the message says this too.

## Register and release

Use Node 22.9 or later and the pinned official Zapier Platform SDK/CLI. The package overrides pin security fixes for multipart boundaries, ZIP extraction, temporary files, brace expansion, HTTP parsing and the CLI's Yeoman dependency tree. The generator compatibility test covers the Yeoman upgrade. Its `simple-git` override uses 4.0.2 because the older release allows unsafe Git configuration and editor commands; it retains the `simpleGit`, `env` and `getConfig` APIs Yeoman uses. Git configuration reads now refuse inherited pager/editor command variables. For a generator command that reports this refusal, unset `PAGER`, `GIT_PAGER`, `EDITOR`, `VISUAL`, `GIT_EDITOR` and `GIT_SEQUENCE_EDITOR` for that invocation rather than enabling unsafe execution. This is a separate deployment artifact; it adds no SDK dependency or service to the OCMGR container.

```sh
cd deploy/zapier
npm ci --ignore-scripts
npm test
npm run validate
npx zapier-platform login
```

For a new integration, **`npx zapier-platform register "OCMGR"` is a step a person completes**.
Run it at a terminal, enter the app details and choose **Private** for staging.
For an existing integration, run `npx zapier-platform link` and select its ID.

On a newly registered app, Zapier requires version `0.0.0` as the first upload.
In a temporary copy of `deploy/zapier` that includes the generated `.zapierapprc`,
run `npm version 0.0.0 --no-git-tag-version`, install the pinned dependencies,
and run `npx zapier-platform push`. Confirm that **Versions** shows `0.0.0` as
**Private**. Return to the original directory and upload the repository version:

```sh
npx zapier-platform push
```

Registration creates a local `.zapierapprc` identifying the app; it is ignored by git, as are credentials. Share the private version with a test Zapier account, run every action against a staging OCMGR workspace, then follow [Zapier's release process](https://docs.zapier.com/integrations/build-cli/overview). Public listing approval and production publication are separate operator steps.

Validate a fresh contact, one activity retried twice, a note retried twice, two tags, one typed custom field, membership plus status, a segment note, and contact search by both ID and email. Test missing/expired credentials and ambiguous contacts too.

The validator's general ID-dropdown warnings are intentional: source IDs and
event IDs come from the trigger, while Contact ID comes from a prior step or an
exact lookup. Tag, segment, custom-field and activity-type choices have workspace
dropdowns. Instance URLs must be HTTPS origins; requests refuse redirects.

Get a Contact returns consistent fields for every lookup, including available
organisation domain, role, location, labels, segment IDs and custom fields.
Missing facts are omitted; no activity means no `last_active` date.

Email and social lookups use `GET /community/v1/members/ids` to resolve the
contact. This keeps profile fields out of Zapier's run history when a write
needs only the member ID. Upgrade the instance before updating the Zapier
client so this endpoint is available.
