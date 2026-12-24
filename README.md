![Datum — Open-source community ops platform](docs/assets/datum-banner.png)

# Datum

Datum is an open-source community ops platform. Run it on your own infrastructure under the [Apache 2.0 licence](LICENSE).

[Explore Datum](https://ocmgr.com/) · [Self-hosting](#self-hosting) · [Documentation](https://ocmgr.com/docs)

## What you can do with Datum

Datum brings together activity from across community platforms, so you can see which people and organizations are involved, coordinate the work your team and agents do for them, and measure its impact.

- **Get to know a member across platforms.** Connect Slack, GitHub, Discourse, event tools, CSV or more than 20 other sources. See a person’s activity and organization together. Match identities, or review uncertain ones.
- **Find the people to reach out to.** Save a segment for newcomers, regular contributors or members who have gone quiet. The same membership list feeds your reports, exports and CRM as people join or leave the group.
- **Follow up where your team works.** Route member profiles or activity to a colleague or an agent. Send unanswered forum questions to Slack or Microsoft Teams, notify a teammate when someone joins a segment, or send the event to your own webhook.
- **Show what changed.** Report on activity and workflows, and run multi-variate tests. Query the graph through the REST API, the CLI or an agent such as Claude or ChatGPT using Datum’s MCP tools.

[Connector coverage](https://ocmgr.com/docs/sources/coverage#sources-and-what-they-can-match-on) · [Workflow examples](https://ocmgr.com/docs/agents/workflows#workflow-recipes) · [Reporting](https://ocmgr.com/docs/reports/queries)

## Self-hosting

We run Datum on [Fly.io](https://ocmgr.com/docs/self-hosting/fly) and recommend it for self-hosting. You can also [run it locally with Docker Compose](https://ocmgr.com/docs/self-hosting/install).

The core stack runs on **Node.js 22** (included in the image) and **PostgreSQL 17**. Slack and Microsoft Teams alerts use the built-in worker. Outbound webhooks and queue notifications also need **Redis and RabbitMQ**. [Check host requirements](https://ocmgr.com/docs/self-hosting/fly#what-your-host-needs).

## Contribute

If you run into a problem installing or using Datum, [open a GitHub issue](https://github.com/OCMGR/ocmgr/issues/new/choose). Include the version or commit, what you tried and what happened. Please report security vulnerabilities privately through the [security policy](SECURITY.md).

Connector mappings, bug fixes and documentation improvements are welcome. The [contributing guide](CONTRIBUTING.md) covers sample payloads, pull requests and commit sign-off.
