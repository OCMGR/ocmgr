![Datum — Open-source community data platform](docs/assets/datum-banner.png)

# Datum

Someone joins your meetup, answers a question in Slack, then opens their first GitHub pull request. Datum brings those accounts and activities into one member profile, so your community team can see the contribution and thank the person behind it.

Datum is OCMGR’s open-source community data platform. Run it on your own infrastructure under the [Apache 2.0 licence](LICENSE).

[Explore Datum](https://ocmgr.com/) · [Self-hosting](#self-hosting) · [Documentation](https://ocmgr.com/docs)

## What you can do with Datum

- **Get to know a member across platforms.** Connect Slack, GitHub, Discourse, event tools or a CSV. See a person’s activity and organisation together. Review uncertain identity matches, see the evidence for a merge, and undo it.
- **Find the people to reach out to.** Save a segment for newcomers, regular contributors or members who have gone quiet. The same membership list feeds your reports, exports and CRM as people join or leave the group.
- **Follow up where your team works.** Route an unanswered forum question to Slack, notify a teammate when someone joins a segment, or send the event to your own webhook.
- **Show what changed.** Report on active members, first-time contributors and questions answered, with your own staff excluded from community counts. Query the graph through the REST API, the CLI or an agent such as Claude or ChatGPT using Datum’s 252 MCP tools.

[Connector coverage](docs/connectors.md#sources-and-what-they-can-match-on) · [Workflow examples](docs/mcp-events.md#workflow-recipes) · [Reporting](docs/analytics.md) · [Project status](docs/project-status.md)

## Self-hosting

You’ll need Git, Docker with Compose v2, and a shell on macOS or Linux. The default installation runs two containers on your machine, one for Datum and one for PostgreSQL 17.

**1. Get the source and build the image.**

```sh
git clone https://github.com/OCMGR/ocmgr.git
cd ocmgr
docker build -t ocmgr:local .
```

**2. Generate the local configuration and start Datum.** The first command generates the database password and instance secrets in `deploy/.env`. The app applies its database migrations on startup.

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/deploy:/env" \
  --entrypoint ocmgr ocmgr:local doctor --init --out /env/.env --json
docker compose -f deploy/docker-compose.yml up -d --wait
curl -fsS http://localhost:3000/healthz
docker compose -f deploy/docker-compose.yml exec -T app ocmgr doctor --json
```

**3. Create a workspace and sign in.** Create your workspace, then copy the `id` from the result.

```sh
docker compose -f deploy/docker-compose.yml exec -T app \
  ocmgr workspace create --name "My community" --json
```

Replace `WORKSPACE_ID` with that ID and `you@example.com` with your email address.

```sh
docker compose -f deploy/docker-compose.yml exec -T app \
  ocmgr --workspace WORKSPACE_ID admin user create --email you@example.com --json
```

Open the private `signInUrl` from the result. In **Sources → Connect a source**, choose your first community platform and follow its setup steps. [Source setup guide](docs/setup.md)

The default address is `http://localhost:3000`. To give teammates access on your own domain, configure the public URL and HTTPS. [Hosting, HTTPS and backups](docs/hosting.md)

## Contribute

If you run into a problem installing or using Datum, [open a GitHub issue](https://github.com/OCMGR/ocmgr/issues/new/choose). Include the version or commit, what you tried and what happened. Please report security vulnerabilities privately through the [security policy](SECURITY.md).

Connector mappings, bug fixes and documentation improvements are welcome. The [contributing guide](CONTRIBUTING.md) covers sample payloads, pull requests and commit sign-off.
