# Changelog

Every notable change to Datum, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0.0, a
minor version (0.x.0) can contain breaking changes, and a patch version (0.x.y)
does not.

A breaking change is one that needs you to act when you upgrade: a REST route,
an MCP tool or a CLI command or flag that is removed, renamed or answers in a
different shape, an `OCMGR_*` environment variable that is removed or renamed,
or a migration that needs a step from you. Each release lists its breaking
changes first, with what to do.

Each release is a `v<version>` tag and a
[GitHub Release](https://github.com/OCMGR/ocmgr/releases). To install a
version, check out its tag (`deploy/droplet/install.sh --ref v<version>`).

This file is written by `pnpm release:prepare` from the labels and
descriptions of the merged pull requests. See "Releases and the changelog" in
`AGENTS.md`.

## [0.12.0] - 2027-01-03

### Breaking changes

- **Keep Common Room field IDs, types and array values consistent across contact updates** ([#352](https://github.com/OCMGR/ocmgr/pull/352))

  - `custom_fields[].value` on a contact is now an array when a client pushed an array. Before, it was text joined with commas. Make your client accept both.
  - `GET /community/v1/members/customFields` now gives a different `id` to a field whose key starts with extra zeros, or whose number is too large or already belongs to another field. If you store these IDs, read the list again after the upgrade. Datum can't tell which of two fields an old shared ID meant. `multivalue` in that list can now be `true`.

- **Keep manual activities and profile edits from appearing as extra accounts in stats, member filters, segments and exports** ([#347](https://github.com/OCMGR/ocmgr/pull/347))

  - A filter on the source `generic` no longer finds people who only have an activity added by hand or a fact added through the API. Check saved segments, automations and scripts that filter on it, and filters that exclude it. Filters on `self` (edits by hand) and `enrichment` still find the people who have such facts.
  - People can enter or leave such a segment within about an hour after the upgrade. This can post cards, send webhooks and events, and start outcomes.

- **Leave profile edits, enrichment facts and manual activities out of a member's sources in custom reports** ([#349](https://github.com/OCMGR/ocmgr/pull/349))

  - In custom reports and `run_query`, `analytics.members.sources` now lists only sources where a member has an account. A condition on `self` or `enrichment` now finds nobody, and `generic` finds only people who have an account on such a source. Remove these conditions or write them in another way.

- **Keep segments, outcomes and match evaluations accurate when a merge is undone** ([#377](https://github.com/OCMGR/ocmgr/pull/377))

  - `list_resolutions`, `GET /v1/resolutions` and `ocmgr gateway resolutions` now return `NOT_FOUND` for a member ID that doesn't exist. Before, they returned an empty list. If a client relies on the empty list, handle the error.

### Added

- Check stored data every day, and read dates on any Postgres date format ([#363](https://github.com/OCMGR/ocmgr/pull/363), [#370](https://github.com/OCMGR/ocmgr/pull/370)). The worker checks each workspace once a day, and looks again two hours later at what it finds. It repairs nothing. `ocmgr jobs status`, `GET /v1/ops` and `get_ops_status` show the result as `dataCheck`, and `ocmgr db check` runs the check now. If `records_match_accounts` or `organisations_have_the_right_people` shows a count above zero after an upgrade, check again a few minutes later. If it still does, run `ocmgr profiles rebuild` and check again. A rebuild can change who is in a segment, send updates and ask for enrichment. Sign-in and the job queue now also work on a server whose `DateStyle` isn't ISO.
- Show a workspace logo: an upload, a connected source's logo, or initials ([#368](https://github.com/OCMGR/ocmgr/pull/368), [#373](https://github.com/OCMGR/ocmgr/pull/373)). Owners upload a logo in Settings → General or with `ocmgr workspace settings set --logo <file>`. Without an upload, Datum uses the logo of the first connected source that has one. `logo` is also on `GET` and `PATCH /v1/settings`, `get_workspace_settings` and `set_workspace_settings`.

### Changed

- Show the OCMGR wordmark as outlined tiles on the sign-in and demo pages ([#353](https://github.com/OCMGR/ocmgr/pull/353))

### Fixed

- Keep CSV profiles and labels consistent across pages and report skipped assignments ([#342](https://github.com/OCMGR/ocmgr/pull/342)). When the same person is on several pages of a file, the first value wins for each field that holds one value. Fields that hold several values keep them all. Run history shows labels that have no matching person as `counts.skippedLabels`. Imports that are already complete don't change.
- Preserve workflow and outreach timestamps across database date settings and respect backfill cutoffs ([#343](https://github.com/OCMGR/ocmgr/pull/343)). Events that Datum already exported stay as they are.
- Keep activity export dates right when Postgres uses a day-first date style ([#345](https://github.com/OCMGR/ocmgr/pull/345)). This applies to a server whose `DateStyle` you changed from ISO, the Postgres default. Datum now always asks for ISO dates, so you don't need to change the server. If a custom report there compares a date with text, write 1 September 2025 as `2025-09-01`. Events that Datum already exported stay as they are.
- Protect populated Google Sheets tabs, verify ID columns and prevent appends past the row limit ([#346](https://github.com/OCMGR/ocmgr/pull/346)). Datum stops adding rows to a tab at 20,000 rows, including the header and empty rows. It can still update rows there, but above 20,100 rows it stops those too: remove unused rows. IDs in the ID column must be text.
- **Breaking:** Keep manual activities and profile edits from appearing as extra accounts in stats, member filters, segments and exports ([#347](https://github.com/OCMGR/ocmgr/pull/347)). Account counts can go down for the same reason, for example in `workspace_stats` and on the source pages.
- Prevent duplicate activities from creating members, shifting cohorts or mixing up tone, and count every skipped row ([#348](https://github.com/OCMGR/ocmgr/pull/348)). Members, dates and tone labels that are already stored don't change. Import totals now count each skipped repeat.
- **Breaking:** Leave profile edits, enrichment facts and manual activities out of a member's sources in custom reports ([#349](https://github.com/OCMGR/ocmgr/pull/349))
- Exclude future member activity and keep weekly charts, dates and pagination accurate ([#350](https://github.com/OCMGR/ocmgr/pull/350)). Activity with a date in the future no longer counts, so some counts can go down. The most active order can take up to an hour after the upgrade to become right.
- Keep facts added by API clients, enrichment or people from counting as accounts on same-named sources and in linked counts ([#351](https://github.com/OCMGR/ocmgr/pull/351)). A fact that is already stored on a source of the same name stays there and can still count. `update_connection` now refuses, with `USAGE`, to change the settings of a connection that holds added facts. Change the source itself instead.
- **Breaking:** Keep Common Room field IDs, types and array values consistent across contact updates ([#352](https://github.com/OCMGR/ocmgr/pull/352)). Lists that were stored as text before the upgrade stay text until a client pushes the field again. Clearing a field that Datum doesn't know no longer creates a text field: its first value sets its type.
- Keep segment history and movement accurate across imports, account merges and manual additions ([#354](https://github.com/OCMGR/ocmgr/pull/354)). Counts of people who entered and left a segment can change for past weeks. `analytics.segment_memberships` now follows the person who holds each account, so its past member IDs and number of rows can change too. A custom query over the whole history of every segment can now go over the cost limit on a large community: query one segment at a time.
- Keep Pulse snapshots, source percentages and event times accurate, and group overlapping map markers ([#355](https://github.com/OCMGR/ocmgr/pull/355))
- Fix segment usage counts, Unicode report search and creator labels for CLI reports ([#356](https://github.com/OCMGR/ocmgr/pull/356))
- Keep tag counts and filters consistent and flag segments when a referenced tag is archived ([#357](https://github.com/OCMGR/ocmgr/pull/357)). Before, such a segment could keep an out-of-date membership without a warning. Now it pauses, and its members stay as they are until you repair the filter. The activity count of a tag counts conversations, so several tagged replies in one conversation count once.
- Fix incorrect dates, duplicate accounts and false merge undos in History ([#358](https://github.com/OCMGR/ocmgr/pull/358)). An `action=link.removed` query still returns every record.
- Fix source account and review counts, import page totals and retry warnings ([#359](https://github.com/OCMGR/ocmgr/pull/359)). Run history can now include `counts.reservedTeamTags`. It now counts the pages that an import read, also for earlier runs where Datum recorded them.
- Restore skipped reviews on batch undo and correct audit history, pin counts and merge previews ([#360](https://github.com/OCMGR/ocmgr/pull/360)). A batch undo can now return `reviewsChanged` and `skippedReviewItemIds`, and `unchanged: true` when there was nothing to undo.
- Keep busy conversations, large merge undos and organisation exports fast ([#361](https://github.com/OCMGR/ocmgr/pull/361))
- Leave added facts out of account and source counts in exports, reviews, team cards and outcomes ([#362](https://github.com/OCMGR/ocmgr/pull/362)). In exports, `identities` and `identity_count` now count accounts only, so they can go down, also to 0 or an empty list. A member export no longer includes the email of an erased person's duplicate account.
- Keep source pages, the digest, outcome previews and metrics fast after a large import ([#364](https://github.com/OCMGR/ocmgr/pull/364)). The worker now refreshes the database's statistics for tables that changed a lot. It looks for them each minute, so a page can still be slow for a short time after a large import.
- Read every page of a Vanilla import, and resume a Meetup import after an event with no date ([#365](https://github.com/OCMGR/ocmgr/pull/365)). To read what an earlier Vanilla import missed, start a new backfill with `ocmgr ingest <connectionId> --cursor null`. Routing rules can post cards for the activity that it finds. If you run separate workers, upgrade them together with the app: an older worker can refuse an import that a newer one started.
- Leave future-dated signups out of a period's list, and write every time out one way ([#366](https://github.com/OCMGR/ocmgr/pull/366)). `since` and `computedAt` on a source's statistics and the times on organisation sets can now have up to six decimal places.
- Fix note retries after edits, resume pending mentions and open links to older notes ([#367](https://github.com/OCMGR/ocmgr/pull/367)). Saving the same edit again sends the mention emails that Datum hadn't tried yet, and skips people who are no longer mentioned.
- Keep organisation updates and previews in sync when aliases or exclusions change ([#369](https://github.com/OCMGR/ocmgr/pull/369)). While a company is excluded, changes to its tags, fields and aliases no longer send `organisation.updated`. Excluding it still sends `organisation.dissolved`, and restoring it can send an update.
- Count distinct pairs in match evaluations and report Slack and provider skips accurately in tone evaluations ([#371](https://github.com/OCMGR/ocmgr/pull/371)). Results of `evaluate_judgment` and `evaluate_tone` can differ from earlier ones on the same data.
- Keep a person's snooze after an undone merge when the database's clock is ahead ([#372](https://github.com/OCMGR/ocmgr/pull/372)). This also keeps labels, notes and events with the right person when somebody erases a person or undoes a merge soon after the merge. A snooze that an earlier version already lost doesn't come back.
- Fix replay recovery for long delivery IDs and preserve inbound timestamp precision ([#374](https://github.com/OCMGR/ocmgr/pull/374)). Times in the inbound log can now have up to six decimal places.
- Fix missed MCP triggers and inaccurate event recovery previews and timestamps ([#375](https://github.com/OCMGR/ocmgr/pull/375)). A trigger that names a segment, an organisation set or a tag by its ID now matches whether the ID has capital or small letters. If delivery goes through Outpost, an existing subscription with capital letters in an ID starts to match when the client renews it.
- Clear an erased colleague's name from the routing rules that message them ([#376](https://github.com/OCMGR/ocmgr/pull/376)). A rule title that ends in `→ DM · ` and the person's name now ends in `Saved colleague` instead. To clear a name that an earlier erasure left, erase that member again: this sends another `member.redacted` event. Audit records from before the upgrade keep the old title.
- **Breaking:** Keep segments, outcomes and match evaluations accurate when a merge is undone ([#377](https://github.com/OCMGR/ocmgr/pull/377)). When a merge or an undo moves a segment membership from one member to another, Datum no longer posts “entered” or “left” cards for it or starts an outcome. It still sends `segment.member_entered` and `segment.member_left` events. If the merged member newly matches a filter, Datum still posts cards and starts outcomes. `list_resolutions` for a member now also finds lookups made under an ID that the member had before. Undoing a merge from before the upgrade can still post a card and start an outcome. `refresh_segment` no longer counts a moved membership in `entered` and `left`, and `enteredAt` can show the original date. Segment events sent to signal webhooks can now name the version of the segment's filter in `membership.version`. The upgrade builds four indexes on members and segment memberships, which can take some time on a large community. If you run separate workers, upgrade them together with the app.
- Fix overstated sink previews and missed updates for activities within the same millisecond ([#378](https://github.com/OCMGR/ocmgr/pull/378)). Selected sends now skip people and companies that can't receive them before Datum queues them, so `queued` can go down and `skipped` can list more.
- Keep attribution reports stable after compaction, find links by UTM labels and preserve timestamp precision ([#381](https://github.com/OCMGR/ocmgr/pull/381)). A campaign whose only old clicks came from bots no longer shows as an empty row. Times on tracked links can now have up to six decimal places.
- Erase a corrected detail from the delivery log of a merged CRM contact too ([#382](https://github.com/OCMGR/ocmgr/pull/382)). Repeating an erasure from before the upgrade doesn't reliably clear such a row.
- Preserve precise visit times, count changed presence rows once and correct Slack import warnings ([#384](https://github.com/OCMGR/ocmgr/pull/384)). `changed` in the answer to a presence push now counts each row that it adds or extends once. Times of visits can now have up to six decimal places. A Slack analytics import now warns separately about members last active before the dates you chose and after them.

## [0.11.0] - 2027-01-01

### Breaking changes

- **Keep weekday reminders personal and queue them once per local day** ([#335](https://github.com/OCMGR/ocmgr/pull/335))

  - When you turn on workspace alerts with `PUT /v1/attention-notifications` or `ocmgr attention notify` (`target: workspace`), leave out `summary` or send `false`. Datum now refuses `summary: true` there with `FORBIDDEN`. Before, Datum saved it but never sent a workspace summary.
  - Personal weekday summaries work as before, and saved workspace alerts keep sending.

### Added

- Show when a cancelled hosted subscription ends ([#336](https://github.com/OCMGR/ocmgr/pull/336)). Settings → Usage shows the date, and `workspace_stats`, `ocmgr stats --json` and `GET /v1/stats` return it as `hosting.endsAt`. On a self-hosted instance it is always `null`.
- Join a person's two Slack accounts when an export and the live connection both have them ([#338](https://github.com/OCMGR/ocmgr/pull/338)). Datum links the two accounts on Slack's account ID when both connections have the same `teamId`. To join accounts that are already stored, run `ocmgr match --all` once after the upgrade, and again when you set or correct a `teamId`. You can undo a link, and the two then stay apart. A message that both connections read still counts twice: for a new export, end its date range on the day that live messages started to arrive. If the live connection also imported history, end the export on the day that this history starts.
- Delete stored feedback about Datum after one year ([#341](https://github.com/OCMGR/ocmgr/pull/341)). This includes self-hosted instances. Each piece of feedback is deleted one year after somebody sent it with `submit_feedback`, `ocmgr feedback send` or `POST /v1/feedback`. To keep it for longer, save `ocmgr feedback list --limit 200 --json` for each workspace before that date, and repeat with `--cursor <nextCursor>` until `nextCursor` is `null`. Copies emailed to `OCMGR_FEEDBACK_EMAIL` stay in that mailbox.

### Fixed

- Keep organisation sets current after tag changes, filter saves and scheduled refreshes ([#324](https://github.com/OCMGR/ocmgr/pull/324)). A set that was already wrong after you deleted or restored a tag can stay wrong: refresh it once with `ocmgr organisations sets refresh <id>`. If the filters of older sets still name their tags, Datum now saves those as tag IDs the next time that somebody renames or archives a tag.
- Prevent skipped repositories, duplicate activity and missing profiles in GitHub imports ([#325](https://github.com/OCMGR/ocmgr/pull/325)). An import that has already listed your repositories keeps its list. To find repositories that it missed, start a new backfill with `ocmgr ingest <connectionId> --cursor null`.
- Leave erased people out of the workspace totals and the older members API ([#328](https://github.com/OCMGR/ocmgr/pull/328)). Totals can go down after the upgrade if you have erased somebody.
- Prevent skipped Stack Overflow answers and comments after tag changes, sync pauses and daily sweeps ([#329](https://github.com/OCMGR/ocmgr/pull/329)). The upgrade doesn't restart completed imports, so comments that an earlier sweep missed can stay missing. Sweeps can now use more of your Stack Overflow API quota.
- Prevent duplicate Zapier notes, fix contact and segment lookups, and preserve precise member timestamps ([#331](https://github.com/OCMGR/ocmgr/pull/331)). The Zapier fixes need the new version of the Zapier integration, which is released separately. Before you replay a Zapier event from before the upgrade, check that its note doesn't exist already. `firstSeen` and `lastSeen` of members and accounts can now have up to six decimal places in REST, MCP and CLI results. Update a client that expects exactly three.
- Preserve activity links, channel names and microsecond attendance timestamps ([#332](https://github.com/OCMGR/ocmgr/pull/332)). `observedAt` on attendance records and in exports can now also have up to six decimal places. Links that an earlier version didn't store can't come back.
- Keep Slack export retries from changing bot classifications, blocking imports or adding activity ([#333](https://github.com/OCMGR/ocmgr/pull/333)). For up to 14 days after the upgrade, Datum can accept an export from before the upgrade once more if the user list has changed since. It skips messages that are already stored, but adds messages that the changed list now includes.
- Give each person their own segment status back when a merge is undone ([#334](https://github.com/OCMGR/ocmgr/pull/334)). This includes the snooze. A status that somebody sets on the merged member stays with the member that keeps its ID. Merges made before 0.10.0 have no record of whose status it was, so undoing one works as before. If you run separate workers, upgrade them together with the app.
- **Breaking:** Keep weekday reminders personal and queue them once per local day ([#335](https://github.com/OCMGR/ocmgr/pull/335)). Reminders in a named time zone now follow the worker's time zone rules, so the time of a reminder can change where the database has different rules.
- Remove duplicate Slack and Teams destinations and fix missing names and Slack’s discovery limit ([#337](https://github.com/OCMGR/ocmgr/pull/337)). Two people or channels with the same name but different IDs both stay in the list.
- Keep rarer segment statuses and snoozes with their person after an undone merge ([#339](https://github.com/OCMGR/ocmgr/pull/339)). For example, when somebody took the merged member off the segment by hand before the undo, or when three people were merged one after the other. For some merges made on 0.10.0, an undo can still lose the second person's status, for example when both people already matched the segment's filter.
- Fix Discourse category routing for posts and likes and honor the exact five-minute cutoff ([#340](https://github.com/OCMGR/ocmgr/pull/340)). A routing rule can now match a category's display name as well as its ID and slug. A rule that names a category can therefore start to match another category with that display name, such as a subcategory: use the category ID to match only one. This applies to new activity.

## [0.10.0] - 2026-12-31

### Breaking changes

- **Keep segment membership stable when custom fields change and compare imported numbers and dates accurately** ([#315](https://github.com/OCMGR/ocmgr/pull/315))

  - Saved member filters now return a custom field as `contact.custom.<id>`. Before, they could return `contact.custom.<name>` or `contact.custom.<key>`. This applies to segment definitions, automatic statuses and sink filters, in REST, MCP and `--json` output.
  - If a client reads or compares the field name in a returned filter, look up the whole reference (`contact.custom.<id>`) in `referenceLabels` on the same segment or sink to get the current name.
  - If a client matches the `id` values from `list_segment_fields` by name, use `label` instead. A field's `id` is now `contact.custom.<id>` when another field has the same name (archived fields count too), when the name is blank or has spaces around it, or when it is `<field>` or looks like an ID. Other fields keep their name in the `id`.
  - Clients that only send filters need no change. Datum still accepts names and keys.

### Changed

- Point new people on the sign-in page to the plans ([#321](https://github.com/OCMGR/ocmgr/pull/321))

### Fixed

- Give notes, tags, segments and custom values back when a merge is undone, and retry webhooks after a source outage ([#310](https://github.com/OCMGR/ocmgr/pull/310)). What somebody adds to a merged member stays with the member that keeps its ID. Merges made before the upgrade don't record whose labels they moved, so undoing one leaves those labels where they are. When a webhook needs a record from a source that is down, Datum now tries again for about six hours. If you run separate workers, upgrade them together with the app. An older worker beside the new version can put a merged member's labels in the wrong place. `ocmgr restore --decisions` now upgrades an older restored database to this version before it applies the archive, even if the restore is then refused. `--dry-run` changes nothing.
- Keep Needs Attention accurate after delivery recovery, connection failures and manual reviews ([#314](https://github.com/OCMGR/ocmgr/pull/314))
- **Breaking:** Keep segment membership stable when custom fields change and compare imported numbers and dates accurately ([#315](https://github.com/OCMGR/ocmgr/pull/315)). Segments keep the same custom field when you rename it or use its old name again. Whole-number filters now ignore fractions, and number filters read imported values such as `4e2`. Segment membership can change where such values exist.
- Preserve segment follow-up across member merges and attribute activity tags to thread authors ([#316](https://github.com/OCMGR/ocmgr/pull/316)). When you tag a reply to a Gainsight CC article, idea or product update, or an RSVP to a Circle event, the tag now goes on the article, idea, update or event itself, as in other threads. If a segment's filter matched both people before a merge, undoing the merge doesn't bring back the second person's status.
- Prevent false Circle RSVP withdrawals, respect precise event starts and announce quiz corrections ([#317](https://github.com/OCMGR/ocmgr/pull/317)). This applies to new imports. If you run separate workers, upgrade them together with the app: an older worker can refuse a Circle import that a newer one started.
- Keep delivery history stable across new arrivals and retries, and correct Outbox topics and timestamps ([#318](https://github.com/OCMGR/ocmgr/pull/318)). The failed filter now also shows a failed send to an automation, such as a Claude routine or a Zap, that Datum will try again itself. If a script retries failed sends, skip the ones whose `deliveryStatus` is `pending`. Most webhook sends have no `deliveryStatus`: don't skip those. Delivery and retry times can now have six decimal places instead of three.
- Name your Datum instance and the link's expiry in sign-in emails ([#319](https://github.com/OCMGR/ocmgr/pull/319)). The subject is now "Sign in to Datum at" and your instance's hostname, and the email says that the link expires in 15 minutes. If you have a mail rule for the old subject, "Your Datum sign-in link", change it.
- Correct usage totals for held deliveries, late receipts and first backfills ([#320](https://github.com/OCMGR/ocmgr/pull/320)). Outgoing totals for about the last seven days can change after the upgrade. Incoming totals of the last three days can also move to backfill, if a first backfill finished then.
- Open a Needs attention issue again when a delivery that arrived earlier fails later ([#322](https://github.com/OCMGR/ocmgr/pull/322)). The Sources page uses the same rule. A delivery that failed before the upgrade still counts from when it arrived.
- Keep imported custom fields with the right person when a merge is undone ([#323](https://github.com/OCMGR/ocmgr/pull/323)). Values that were already overwritten don't come back.

### Security

- Cancel somebody's open invitations when they leave or are removed from a workspace ([#309](https://github.com/OCMGR/ocmgr/pull/309)). When your directory (SCIM) turns somebody off, Datum also cancels their open invitations, and does so again at each later directory update about them while they are off. Invitations to people who left before the upgrade stay open: look through the open invitations in Settings and cancel any that you don't want.

## [0.9.0] - 2026-12-31

### Breaking changes

- **Fix Calendly attribution and timing, keep YouTube titles and prevent Mixpanel group conflicts** ([#293](https://github.com/OCMGR/ocmgr/pull/293))

  - If a Calendly or YouTube backfill was interrupted before the upgrade, start it again with `ocmgr ingest <connectionId> --cursor null --json`. A completed backfill needs no restart. Titles and times that are already stored don't change.
  - If a Mixpanel sink sends groups, check its group type. Datum now refuses a type that is also an event property, such as `time`, `Community Source` (descriptive events) or `source` (classic events), and Mixpanel's own names, such as `$user_id`. Use a distinct name, such as `ocmgr_organisation`. If the sink has already tried to send groups, you can't change its type: turn groups off, or create a new sink with the new type. Check the sink's skipped deliveries for events that a conflict held back.

- **Correct Zoom attendance and names, PostHog visits and Reddit activity times** ([#288](https://github.com/OCMGR/ocmgr/pull/288))

  - If a Zoom backfill was interrupted before the upgrade, start it again with `ocmgr ingest <connectionId> --cursor null --json`. A completed backfill needs no restart.

- **Correct organisation counts and growth, Network reply order, bridge rankings and name labels** ([#284](https://github.com/OCMGR/ocmgr/pull/284))

  - Network evidence (`GET /v1/network/evidence`, `list_network_evidence` and `ocmgr network evidence`) now comes newest first. If a script is part-way through the pages, start again from the first page. A cursor that names no activity is now refused with `USAGE`. Before, Datum accepted it.

- **Keep review decisions, judgment evidence and member exports accurate** ([#291](https://github.com/OCMGR/ocmgr/pull/291))

  - In the review queue, `rank` is now an item's position in priority order across the whole filtered queue, not its row on the page. It stays the same when you sort by judgment. If a script uses `rank` as a row number, change it. To pick an item, use its ID.

- **Read more contact columns in a Common Room migration and name the columns it leaves out** ([#307](https://github.com/OCMGR/ocmgr/pull/307))

  - Finish a running Common Room migration before you upgrade. A page that was uploaded but not yet applied can be refused when it is sent again.
  - Keep contacts and activities in separate files. If a contact file also has activity columns, Datum now leaves out its titles, bios and custom fields.

### Fixed

- Replay, backfill and bulk undo only what the preview showed ([#280](https://github.com/OCMGR/ocmgr/pull/280)). In the web app, a bulk undo is refused if its merges changed since the preview, and a sink backfill if the sink's settings or audience changed. The backfill checks this when it starts or resumes, and then reads the current audience. A replay leaves out events that came after the preview. In REST, MCP and the CLI, these checks are optional: send `through_position` (`--through`) with a batch replay or `scope_version` (`--scope-version`) with a sink backfill. For a bulk undo, send the preview's `scope_version`, and its `until` as `filter.until` (`--scope-version` and `--until`). A refusal is `CONFLICT` (HTTP 409, CLI exit code 6).
- Fix lost webhooks, stale Slack names and analytics left behind when work overlaps ([#282](https://github.com/OCMGR/ocmgr/pull/282)). Run `ocmgr sink verify <sink>` once for each Postgres and Snowflake activity sink. If it names a `NOT NULL` column, make that column nullable and run the command again.
- Erase a person completely or not at all, and clear every stored copy of a replayed webhook about them ([#283](https://github.com/OCMGR/ocmgr/pull/283)). If an earlier version was stopped in the middle of an erasure, erase the same member again to finish it. Preview it first with `ocmgr members redact <memberId> --json`. If the member was merged since then, the erasure also covers the surviving member. Then run it with the `memberId` that the preview returns, and `--confirm --scope-version <scopeVersion> --reason <text>`.
- **Breaking:** Correct organisation counts and growth, Network reply order, bridge rankings and name labels ([#284](https://github.com/OCMGR/ocmgr/pull/284)). Activity dated in the future no longer counts in an organisation's 90 days, and growth leaves out members first seen in the future. Stored counts change when Datum next refreshes each organisation. To refresh them now, run `ocmgr organisations rebuild` in each workspace.
- Correct DEV authors, Flarum text, Vanilla reactions and event timing across imports ([#285](https://github.com/OCMGR/ocmgr/pull/285)). Activity that you already imported does not change.
- Fix Outcomes forecasts, success rate comparisons and CSV exports ([#286](https://github.com/OCMGR/ocmgr/pull/286))
- Prevent duplicate Discord joins and Bettermode replies, and fix Gainsight CC and Verint imports ([#287](https://github.com/OCMGR/ocmgr/pull/287)). Duplicates that are already stored stay.
- **Breaking:** Correct Zoom attendance and names, PostHog visits and Reddit activity times ([#288](https://github.com/OCMGR/ocmgr/pull/288)). Activity that you already imported does not change.
- Empty HubSpot and Salesforce fields left behind when a wrong merge is undone ([#289](https://github.com/OCMGR/ocmgr/pull/289)). Datum empties a field only if it still matches what Datum last sent. A value that your team typed can still be lost if it matches, or if they type it while Datum updates the contact. For a contact last sent before the upgrade, the email, city, country and profile link stay until Datum has sent a full update.
- Keep HubSpot profiles, company links and CRM history consistent across replays ([#290](https://github.com/OCMGR/ocmgr/pull/290)). This applies to new imports.
- **Breaking:** Keep review decisions, judgment evidence and member exports accurate ([#291](https://github.com/OCMGR/ocmgr/pull/291)). A member's 90-day activity count in a CRM or warehouse no longer includes activity dated in the future. Existing records change when Datum next sends them.
- Keep saved report chart labels, ranges and previews accurate ([#292](https://github.com/OCMGR/ocmgr/pull/292))
- **Breaking:** Fix Calendly attribution and timing, keep YouTube titles and prevent Mixpanel group conflicts ([#293](https://github.com/OCMGR/ocmgr/pull/293))
- Preserve exact CLI analytics and report values, warn on partial exports and fix table formatting ([#294](https://github.com/OCMGR/ocmgr/pull/294)). `ocmgr reports run <id>` with `--format json` or `--format vega` now prints JSON. Before, it printed the summary, which you still get without `--format`. Analytics tables now escape tabs, line breaks and backslashes, so use `--json` in scripts.
- Credit the right account on routing cards, exclude future activity and preserve Slack and Teams titles ([#295](https://github.com/OCMGR/ocmgr/pull/295)). If a member has no name, the card uses the handle of the account that acted. If there is none, it says "Somebody". Automatic summaries leave out activity dated in the future.
- Correct dashboard comparisons, daily Presence windows and activity timestamps ([#297](https://github.com/OCMGR/ocmgr/pull/297))
- Preserve human activity in Slack exports and fix Slack and Discourse import details ([#298](https://github.com/OCMGR/ocmgr/pull/298)). A Slack export now keeps posts made through an app if the export's user list shows the author as a person. It also keeps people's reactions to bot posts. To add them for an export that you already imported, import the same file again into the same source.
- Keep Tightknit history out of live polls and fix Slack analytics and delivery retries ([#299](https://github.com/OCMGR/ocmgr/pull/299)). The new history cutoff applies to feeds that Datum first polls after the upgrade.
- Keep signup credit, Outcomes, enrichment and analytics right when a merge, split or erasure happens at the same time ([#300](https://github.com/OCMGR/ocmgr/pull/300)). If tracked links are on, `ocmgr profiles rebuild` for all members now also works out signup credit again. It can take longer, and past credit can change.
- Preserve imported names, countries and LinkedIn profiles and correct enrichment matches and headcounts ([#301](https://github.com/OCMGR/ocmgr/pull/301)). This applies to new imports and lookups.
- Correct source counts, sync times and quiet-source warnings in Home and the digest ([#302](https://github.com/OCMGR/ocmgr/pull/302))
- Keep unanswered questions accurate across duplicate imports, late replies and pagination ([#303](https://github.com/OCMGR/ocmgr/pull/303)). The upgrade builds one index on past GitHub activity without blocking writes, so a large instance can take longer to start.
- Correct tracked-link campaign and event credit and preserve accurate timestamps ([#304](https://github.com/OCMGR/ocmgr/pull/304)). Datum checks stored link credit again in the background after the upgrade, so some signups can move to another link or lose their credit. If you changed the event of a link before the upgrade, run `ocmgr attribution rebuild` once. This also checks signups that Datum stored more than a week ago and that never had credit.
- Tell people that they already joined when they accept an invitation late ([#305](https://github.com/OCMGR/ocmgr/pull/305)). This is for somebody who joined another way while the invitation was pending. They get HTTP 409, where before they got a server error.
- Preserve Common Room memberships, recognize CSV activity headers and correct migration dates ([#306](https://github.com/OCMGR/ocmgr/pull/306)). A contact who is in several segment exports now keeps every segment. This applies to new imports. If you import an old export again, activity whose ID Datum did not recognise before can appear a second time.
- **Breaking:** Read more contact columns in a Common Room migration and name the columns it leaves out ([#307](https://github.com/OCMGR/ocmgr/pull/307)). In S3 and product export files, Datum now reads contact columns under the same headers as the CSV import, apart from `username`, `handle` and `user_id`. The migration report names columns in contact and organisation files that Datum didn't read, up to 50 for each page, and you accept those lines at cutover. Private and sales columns stay out without a line. Migrations that are already complete don't change.
- Count "the last N days" and percentage changes the same way across screens, reports and the API ([#311](https://github.com/OCMGR/ocmgr/pull/311)). The 28-day and 30-day totals in Activity, API v2 activity counts for 7 days to a year, signup sources and the attribution report no longer count activity dated in the future, so some numbers can go down. Lifetime counts and reports on one event don't change. In Pulse, a fall is now rounded like a rise.
- Leave out impossible dates and blank names from connectors, and keep precise times and "NA" activity titles ([#312](https://github.com/OCMGR/ocmgr/pull/312)). This applies to new imports. Activity with an impossible date, such as 30 February, and Discourse topics and posts without a date are now left out. Before, Datum stored some of them with a wrong date.

### Security

- Check access again when a change is saved, and close workflow questions that nobody can answer ([#296](https://github.com/OCMGR/ocmgr/pull/296)). When you lower somebody's role, Datum now revokes the API keys they issued that can do more than the new role: a member loses `admin` keys, and a viewer loses `admin` and `write` keys. Replace a key that an integration uses before you lower the role of the person who issued it. When somebody leaves a workspace, their agents are disconnected, and they must connect them again if they come back. An invitation now works only while the person who sent it is an owner, so ask a current owner to cancel the others and send new ones. The upgrade doesn't repair past changes. If somebody's role was lowered before, revoke in **Settings** the keys they issued that can do more than their current role. Agents of people who left before can't act, but they work again if the person comes back: compare `ocmgr admin agent list --json` with `ocmgr admin user list --json` to find them, and end them with `ocmgr admin agent disconnect --client-id <id> --user-id <id>`.

## [0.8.1] - 2026-12-30

### Added

- Refuse an edit when somebody else has changed the same field ([#278](https://github.com/OCMGR/ocmgr/pull/278)). Datum saves nothing and names the field, and the web form keeps what you typed. In REST, MCP and the CLI, this is optional: send the values that you last read in `expected` (`--expected` in the CLI). A mismatch returns `CONFLICT` (HTTP 409, CLI exit code 6), so read the record again before you retry. Without it, edits work as before. Destinations that the delivery service holds don't have this check.

### Fixed

- Correct text that said message text is never stored ([#238](https://github.com/OCMGR/ocmgr/pull/238)). By default, Datum keeps no message text on new activity records, but incoming webhook records can hold it until they expire after 14 days.
- Keep milestones out of busy threads and distinguish failed imports from successful syncs ([#239](https://github.com/OCMGR/ocmgr/pull/239))
- Fix undone merges, reporter names and report dates in the web app ([#240](https://github.com/OCMGR/ocmgr/pull/240)). In pseudonymous agent privacy mode, `unmerge_link` and `explain_link` no longer return account labels, which could show an account ID.
- Fix time zone, viewer, manual source and form faults across the web app ([#242](https://github.com/OCMGR/ocmgr/pull/242)). The activity chart works again in browsers that report an old time zone name, such as Asia/Calcutta. Verify passes for the Manual source. You can no longer switch a source between the Push API and activity added by hand, so add a separate source instead. Viewers no longer see exports and buttons that the server refuses.
- Leave out activity CSV columns that could hold message text ([#243](https://github.com/OCMGR/ocmgr/pull/243)). An activity file keeps only the columns that its mapping names, a short title and a few metadata columns. `connection verify` and the Import screen show what is left out. If a server-side CSV import is part-way through when you upgrade, and it reads a Common Room file or has no saved mapping, start it again with `--cursor null`. Activity that is already stored and column choices that you saved don't change.
- Keep CSV identities, time zone offsets and saved filters intact, and skip incomplete Calendly events ([#244](https://github.com/OCMGR/ocmgr/pull/244))
- Show times in your own time zone and let you change the morning summary's ([#245](https://github.com/OCMGR/ocmgr/pull/245)). Vanilla, Gainsight, Tightknit, PostHog and connector-app imports now read a time that has no zone as UTC. This changes new imports only if your server isn't set to UTC. Tightknit and connector-app imports now refuse or skip dates that don't exist, such as 30 February.
- Fix missing event and reply links, Slack imports, tone label parsing and routing card titles ([#246](https://github.com/OCMGR/ocmgr/pull/246)). A push that sends one activity as an object, not a list, now gets the same title check: at most 200 characters. `ocmgr tone eval --labels` refuses a file with duplicate column names.
- Fix an empty strip on Destinations and a rule form that reopens on reload ([#247](https://github.com/OCMGR/ocmgr/pull/247))
- Fix note recipients, tag archive warnings, outcome forecasts, CLI counts and routine labels ([#248](https://github.com/OCMGR/ocmgr/pull/248)). Most CLI options that take a count, such as `--limit` and `--min-members`, now accept plain whole numbers only, so `1e2` and `100.0` are refused.
- Fix cancelled report edits, Circle settings, search selection and emoji in chart exports ([#251](https://github.com/OCMGR/ocmgr/pull/251))
- Keep drafts and multiline custom fields intact, validate reminder times and accept spaces in network filters ([#252](https://github.com/OCMGR/ocmgr/pull/252)). In a custom field, Shift+Enter starts a new line.
- Preserve tracked link drafts and avoid overwriting refreshed workspace and source settings ([#253](https://github.com/OCMGR/ocmgr/pull/253))
- Preserve refreshed Snowflake, HubSpot and enrichment settings and fix activity entry and filters ([#254](https://github.com/OCMGR/ocmgr/pull/254))
- Keep segment and destination edits, member searches and agent selections intact ([#255](https://github.com/OCMGR/ocmgr/pull/255))
- Preserve webhook edits and CSV import choices and clear stale filters and drafts ([#256](https://github.com/OCMGR/ocmgr/pull/256)). Removing a column from an inline webhook mapping now removes it from later deliveries.
- Keep the verify status on one line and shorten verify messages ([#257](https://github.com/OCMGR/ocmgr/pull/257)). `connection verify` returns the shorter messages in REST, the CLI and MCP too. `ok` and `details` don't change.
- Preserve sync settings, webhook selections and saved workflow instructions during edits ([#258](https://github.com/OCMGR/ocmgr/pull/258))
- Preserve routing rule filters and member profile corrections across edits and refreshes ([#259](https://github.com/OCMGR/ocmgr/pull/259))
- Keep alias undo, CRM sends and member cards tied to the choices you reviewed ([#260](https://github.com/OCMGR/ocmgr/pull/260))
- Refuse a blank event ID, merge method, tag or member ID ([#261](https://github.com/OCMGR/ocmgr/pull/261)). This covers event attendance, `publish_events`, `bulk_unmerge`, `untag_organisation` and `send_sink_test`.
- Show who added a tag and where somebody is on phones, and fix the Members count wording ([#262](https://github.com/OCMGR/ocmgr/pull/262)). `get_member` (`GET /v1/members/{id}`) can now give the name of the teammate who added a tag, if the caller is allowed to see it.
- Fix name matching, Pulse locations, imported replies and cut-off emoji in exports ([#263](https://github.com/OCMGR/ocmgr/pull/263)). After the upgrade, Datum rebuilds each workspace's matching keys once in the background, and new matches wait until that finishes. `ocmgr jobs status` shows the progress.
- Say that live Slack messages still count when channel history is off ([#265](https://github.com/OCMGR/ocmgr/pull/265))
- Stop Verify showing OK when PostHog, Segment or Mixpanel sends an unexpected response ([#266](https://github.com/OCMGR/ocmgr/pull/266))
- Stop events, CRM changes and erasures getting lost when a destination or sink is off or down ([#267](https://github.com/OCMGR/ocmgr/pull/267)). When you switch a destination back on, "deliver" now also sends events from the last 72 hours whose next automatic retry came due while it was off, and "skip" is final. Datum can ask you to choose because of those events alone. An erasure that a CRM, warehouse or analytics sink hasn't completed is tried again until it succeeds, and shows in Needs attention. Analytics erasures that wait for an admin to confirm them still wait. To send an erasure that failed before the upgrade, run `ocmgr sink retry`. Changes skipped only because a sink was off are sent when you switch it on.
- Move HubSpot sign-in to its current token address and renew shared Typeform and Calendly connections on separate workers ([#268](https://github.com/OCMGR/ocmgr/pull/268)). HubSpot turns off the old address on 16 February 2027, so upgrade before then. If a HubSpot connection stops renewing after the upgrade, reconnect it once. If you run a separate pieces worker with your own shared Typeform or Calendly app, set `OCMGR_TYPEFORM_APP_GRANT_KEY` or `OCMGR_CALENDLY_APP_GRANT_KEY` on it, as `deploy/.env.example` describes. Update that worker before the app, and reconnect older shared Typeform and Calendly sources first.
- Fix skipped pages in overlapping imports, values left after an erasure and stale warehouse columns ([#269](https://github.com/OCMGR/ocmgr/pull/269)). Postgres, Snowflake and BigQuery sinks now empty a column when its value is gone. Run `ocmgr sink verify` once on each Postgres and Snowflake sink, because a `NOT NULL` column can now refuse a write. If the command names a column, make it nullable and run the command again.
- Preserve profile links and signed CSV values, and correct source explanations, segment summaries and reactivation dates ([#270](https://github.com/OCMGR/ocmgr/pull/270)). Existing profiles pick up the link fix the next time that Datum recomputes them.
- Fix Bevy and Luma imports, daily activity counts and campaign attribution ([#271](https://github.com/OCMGR/ocmgr/pull/271)). If a tracked link is set to `override` and has no campaign, it now removes a `utm_campaign` that its target URL already has. Before, it passed that value on.
- Fix Circle quiz results, Tightknit journey details, Slack workflow timing and Gradual registrations ([#272](https://github.com/OCMGR/ocmgr/pull/272))
- Fix reply times, weekly post counts, Circle attendance and missing thread titles ([#273](https://github.com/OCMGR/ocmgr/pull/273)). Reactions from your team, and Discord threads that your team opens on a post, no longer count as the first reply. Signups and attendance alone no longer count as conversations. Reply times and post counts can change after the upgrade, also for past weeks. The upgrade reads past thread activity once, so a large instance takes longer to start.
- Keep Circle RSVPs, points and levels accurate and restore tone report titles and Stack Overflow text ([#274](https://github.com/OCMGR/ocmgr/pull/274)). Activity that you already imported does not change.
- Calculate presence stickiness before rounding daily visitor counts ([#275](https://github.com/OCMGR/ocmgr/pull/275)). The values of `stickiness` and `stickinessPrevious` can change slightly.
- Keep unsaved edits when an open form refreshes its saved data, across every edit form ([#276](https://github.com/OCMGR/ocmgr/pull/276))
- Send, undo and merge exactly what you reviewed ([#277](https://github.com/OCMGR/ocmgr/pull/277))

### Security

- Sign S3 backups and refuse replaced ones on restore ([#249](https://github.com/OCMGR/ocmgr/pull/249)). This is optional, and backups go on as before if you don't turn it on. To turn it on, run the command in `deploy/.env.example`, which prints `OCMGR_BACKUP_SIGNING_KEY` and `OCMGR_BACKUP_VERIFY_KEYS`. Set the signing key where backups run and the verify keys where you restore. Keep a copy of the verify key with your age private key. To restore a backup from before that, clear `OCMGR_BACKUP_VERIFY_KEYS` for that one command. Datum 0.8.0 and earlier can't restore a signed backup.

## [0.8.0] - 2026-12-29

### Breaking changes

- **Require HTTPS webhooks, pin Postgres targets and omit member names from automatic prompts** ([#236](https://github.com/OCMGR/ocmgr/pull/236))

  - Move each webhook destination that uses `http://` to an `https://` URL before you upgrade. Datum turns off the ones that are left and keeps their history. This also covers private addresses with `OCMGR_EGRESS_PRIVATE=allow`. After the upgrade, `ocmgr doctor` lists any HTTP destination that is still on. If a webhook sent a credential over HTTP, replace the credential too.
  - If you run the bundled Outpost, rebuild its image when you upgrade the application and workers. `deploy/droplet/install.sh` doesn't rebuild it, and the old image can still send queued deliveries over HTTP. Run `docker compose -f deploy/docker-compose.yml --profile events build outpost-migrate`, then `docker compose -f deploy/docker-compose.yml --profile events up -d`.
  - To change the host, port or database of a Postgres connection, create and verify a new connection. Add a new sink through it, turn the old sink off and backfill the new one. Keep the old connection, so that Datum can still erase members from the old database. You can still change a connection's password and tables.
  - To change the host of a PostHog analytics connection, send `projectApiKey` and `personalApiKey` in the same update. A change of region keeps the stored keys.
  - Automatic Claude and ChatGPT prompts no longer include member names. If a workflow needs a name, have it look the member up by the ID in the prompt.

### Added

- Show agents when a member was already contacted, whoever contacted them ([#227](https://github.com/OCMGR/ocmgr/pull/227)). Everyone in the workspace can now see that a contact happened, including contacts reported before this version. Who reported it, and its details, stay with the people who could see them before.
- Show where signups came from, starting with Luma UTMs and ad networks ([#230](https://github.com/OCMGR/ocmgr/pull/230)). Links has a new tab for it, and member pages and Activity show the source too. It needs `OCMGR_LINKS=on`. Datum then reads each Luma guest list once more to fill in earlier registrations. It keeps the name of the ad network and never the click ID.

### Fixed

- Keep the MCP event list small enough for ChatGPT ([#228](https://github.com/OCMGR/ocmgr/pull/228))
- Update the Discourse setup steps for current Discourse ([#229](https://github.com/OCMGR/ocmgr/pull/229)). If you created an API key with the newest Discourse form, check its expiry date: the form starts at six months, and the source stops when the key expires.
- Clear unprocessed webhook messages when you erase a member ([#231](https://github.com/OCMGR/ocmgr/pull/231)). Before, they kept their content until they expired, up to 14 days later.
- Let people restart a stuck import, keep signups out of threads, and fix five display bugs ([#232](https://github.com/OCMGR/ocmgr/pull/232)). Registrations, attendance and form responses no longer count as replies, so Busiest threads and "Needs a reply" can show fewer threads.
- Clear stale segment previews and clarify outcome, delivery and source status ([#233](https://github.com/OCMGR/ocmgr/pull/233))
- Stop paused sources from raising the inbound backlog warning ([#234](https://github.com/OCMGR/ocmgr/pull/234))
- Refresh shared HubSpot connections on isolated pieces workers ([#235](https://github.com/OCMGR/ocmgr/pull/235)). This applies only if your pieces worker runs on its own host with a shared HubSpot app. `deploy/.env.example` has the settings, including the new optional `OCMGR_HUBSPOT_APP_GRANT_KEY`.

### Security

- **Breaking:** Require HTTPS webhooks, pin Postgres targets and omit member names from automatic prompts ([#236](https://github.com/OCMGR/ocmgr/pull/236))

## [0.7.0] - 2026-12-27

### Breaking changes

- **Keep repeated API selections, reject conflicting filters and correct OpenAPI query types** ([#219](https://github.com/OCMGR/ocmgr/pull/219))

  - Send one value for each single-value parameter. `GET /v1/export?query=ada&query=grace` used to answer for the first value and now gets a 400. This covers `/v1`, `/community/v1/members` and `/api/v2`. List parameters, such as `tags` and `include`, still take several values.
  - Write numeric parameters as decimals. Values such as `limit=0x10` and a blank space now get a 400.
  - If you generate a client from `/openapi.json`, list parameters are now typed as arrays. When you regenerate it, pass an array where you passed a comma-separated string. Existing URLs still work.

### Added

- Show Discourse and Gainsight badges in Milestones & events ([#217](https://github.com/OCMGR/ocmgr/pull/217)). Discourse needs a global API key to read badges, and Gainsight needs a subscription to its badge event. The setup steps say how.
- Send Tightknit and Circle milestones to webhooks, workflows, routing rules and sinks ([#223](https://github.com/OCMGR/ocmgr/pull/223)). The upgrade copies the milestones you already have, without announcing them, and rebuilds the activity summaries. That took 48 seconds with 4 million activities, and Datum keeps taking in new activity while it runs. Routing rules, webhooks and activity sinks that take every activity type now get new milestones too. Choose the types you want if you don't need them.
- Start or complete an outcome when a member reaches a milestone ([#224](https://github.com/OCMGR/ocmgr/pull/224)). For example: of the people who complete onboarding, how many earn an award within 30 days?
- Send workflow runs and outreach to analytics and warehouse sinks ([#225](https://github.com/OCMGR/ocmgr/pull/225)). This is off until you turn on **Send workflow runs and outreach** for a sink.

### Changed

- Count only real contributions on member pages, the Activity header and chart, and top contributors ([#222](https://github.com/OCMGR/ocmgr/pull/222)). Joins, account changes and badges no longer count there, so some numbers go down. `get_member` returns the new `contributionCount` beside `activityCount`, which doesn't change. Badges also stop counting as contributions in Home and the reports ([#217](https://github.com/OCMGR/ocmgr/pull/217)).

### Fixed

- Keep busy threads pageable and preserve MCP progress when scripts hit the message limit ([#214](https://github.com/OCMGR/ocmgr/pull/214))
- Catch malformed CSVs before import and fix CLI pagination, conflicting flags and script loading ([#218](https://github.com/OCMGR/ocmgr/pull/218))
- **Breaking:** Keep repeated API selections, reject conflicting filters and correct OpenAPI query types ([#219](https://github.com/OCMGR/ocmgr/pull/219))
- Fix Common Room source settings and keep literal “null” filters in shared web links ([#221](https://github.com/OCMGR/ocmgr/pull/221))

## [0.6.1] - 2026-12-27

### Added

- Milestones & events follow the Activity filters ([#209](https://github.com/OCMGR/ocmgr/pull/209)). The tab now leaves out your own team until you choose Everyone.
- Show imported event registrations, attendance, courses and certificates in Milestones & events ([#213](https://github.com/OCMGR/ocmgr/pull/213)). Analytics destinations now get ended course enrollments, revoked certificates and badges under their own names, not as "Other Activity Recorded". The upgrade builds three indexes, and Datum keeps working while it does.

### Fixed

- Fix tag names that could block a workspace, lost CSV rows and report SQL that changed meaning ([#215](https://github.com/OCMGR/ocmgr/pull/215)). A saved report that writes a number as `1e2`, `1_000` or `0x1F`, or an interval as `interval '1' day`, gave wrong results. It now fails with a message that says what to write. If you import a Common Room export again, rows that Datum left out before now come in.

### Security

- Stop long or odd text from freezing the server, and mask addresses it hid ([#211](https://github.com/OCMGR/ocmgr/pull/211)). A Discourse post of more than 8,000 characters that has a Markdown link in it no longer gives any mentions.

## [0.6.0] - 2026-12-26

### Breaking changes

- **Prevent missing CLI values from swallowing --dry-run and fix preview and import errors** ([#202](https://github.com/OCMGR/ocmgr/pull/202))

  - An option no longer accepts a separate value that looks like a flag (a lowercase `--word`). If a script passes such a value, join it with an equals sign: change `--description --example` to `--description=--example`.
  - `ocmgr slack-export import --batch` accepts regular files only. If a script pipes the batch in, for example `--batch <(jq …)`, write it to a file first and pass that path.

- **Prevent full exports from empty ID lists and reject malformed API requests** ([#203](https://github.com/OCMGR/ocmgr/pull/203))

  - Send at least one ID when specifying `member_ids` or `organisation_ids`. For an empty selection, skip the export. Omit the parameter only to export all rows matching the other filters.
  - Encode JSON and base64url filter contents as UTF-8, on MCP and gateway requests too. For base64url filters, use canonical encoding with full padding or omit the padding.
  - For `POST /api/v2/segments`, omit `entityType` or send `"contact"`. Supply strings for optional `description` and `objectTypeId` fields, or omit them. A `null` in any of the three used to be ignored and is now refused. For `POST /api/v2/data-available`, send an integer such as `{"sourceId":2001}`.

- **Refuse blank filters on exports instead of exporting every row** ([#205](https://github.com/OCMGR/ocmgr/pull/205))

  On an export, give every filter a value or leave it out. `GET /v1/export?segment=` and `export_members` with `{"filter":{"tags":[]}}` used to export every row and are now refused.

- **Remove event-usage billing, keep the Usage page, and let hosted instances go read-only** ([#199](https://github.com/OCMGR/ocmgr/pull/199))

  A self-hosted instance that never set `OCMGR_BILLING` needs no change unless it uses one of the fields or commands below.

  - Remove `OCMGR_BILLING` and every `POLAR_*` variable. Datum no longer reads them. A hosted deployment sets `OCMGR_HOSTED=1` instead.
  - `/v1/billing/*`, `/webhooks/polar` and `ocmgr billing status` are gone. Read `workspace_stats.hosting` for the subscription state.
  - `set_workspace_settings`, `PATCH /v1/settings` and `ocmgr workspace settings set` no longer take a usage cap or alert (`usage_cap_events`, `usage_alert_fraction`, `--usage-cap-events`, `--usage-alert-fraction`). Remove them from your calls.
  - `get_usage`, `GET /v1/usage` and `ocmgr usage` no longer return plan, allowance, cap, alert, state, `billed_at`, `submitted_count` or `estimated_billable_events`. The counts are unchanged.
  - `workspace_stats.billing` is now `workspace_stats.hosting`. It has no `mode`, `tier`, `billingWorkspace` or `endsAt`; the `locked` state is now `read_only`; `status` can be null and is never `none` or `trialing`.
  - `get_workspace_settings` no longer returns `billingWorkspace`, `usageCapEvents` or `usageAlertFraction`. `get_ops_status`, `GET /v1/ops` and `ocmgr jobs status` no longer return `usage.lastSyncAt` or `usage.allowance`.
  - `family` in usage results loses `billingWorkspaceId`, `billingWorkspaceName` and `workspaces[].holdsPlan`.
  - `publish_events`, `POST /v1/events/publish` and `ocmgr events publish` return `paused` and `deferredByPause` in place of `capped` and `deferredByCap`. Inbound receipts return `paused: true` in place of `usage_state: "capped"`.
  - The details of a `402` are `status`, `readOnlyAt` and `manageUrl` in place of `planStatus` and `planEndedAt`.
  - `ocmgr serve --dry-run --json` returns `hosted` in place of `billing`, and `OCMGR_HOSTED=1` now also refuses `ocmgr pieces install`.
  - `ocmgr doctor` no longer has a `billing_polar` check.

### Added

- Follow members through Tightknit journeys in Automations ([#200](https://github.com/OCMGR/ocmgr/pull/200)). The source's API key needs access to journeys. If you run several machines, finish the upgrade on all of them before you turn journeys on.

### Removed

- **Breaking:** Remove event-usage billing, keep the Usage page, and let hosted instances go read-only ([#199](https://github.com/OCMGR/ocmgr/pull/199))

### Fixed

- Fix focus, wording, filters and setup faults in the web app ([#195](https://github.com/OCMGR/ocmgr/pull/195))
- Keep Presence scoped to the selected member, restore bookmarked filters and fix SCIM setup prompts ([#194](https://github.com/OCMGR/ocmgr/pull/194))
- Name pages in the browser tab, and find members by a company worked out from their email ([#196](https://github.com/OCMGR/ocmgr/pull/196)). Segments that search for a company name can gain members after you upgrade, and send the usual `segment.entered` events.
- Keep activity pagination stable and clarify MCP tool discovery and external calls ([#201](https://github.com/OCMGR/ocmgr/pull/201))
- **Breaking:** Prevent missing CLI values from swallowing --dry-run and fix preview and import errors ([#202](https://github.com/OCMGR/ocmgr/pull/202))
- **Breaking:** Prevent full exports from empty ID lists and reject malformed API requests ([#203](https://github.com/OCMGR/ocmgr/pull/203))
- **Breaking:** Refuse blank filters on exports instead of exporting every row ([#205](https://github.com/OCMGR/ocmgr/pull/205))
- Keep Activity filters across milestones and warn when shared audience filters cannot be applied ([#204](https://github.com/OCMGR/ocmgr/pull/204))
- Restoring a backup of a hosted database no longer stops on the `pg_stat_statements` views ([#199](https://github.com/OCMGR/ocmgr/pull/199))

### Security

- Keep enrichment credentials with the server they were given for ([#197](https://github.com/OCMGR/ocmgr/pull/197)). A change of an enrichment source's provider or MCP address now needs its key or client secret again.

## [0.5.0] - 2026-12-26

### Breaking changes

- **Fix command line and REST API dates, dry runs, exports and error messages** ([#188](https://github.com/OCMGR/ocmgr/pull/188))

  - A request that sends JSON fields to a route that takes no body now gets a 400. Remove the body, or move `dry_run` to the query string.
  - A credential name that the source does not use now gets a 400. `GET /v1/connectors/{kind}` lists the names.
  - A blank value for a command line selector, and a date without a year, are now refused. Leave the flag out, or write the year.

- **Prevent unintended REST writes from ignored dry runs and empty bulk filters** ([#191](https://github.com/OCMGR/ocmgr/pull/191))

  Bulk member changes affect `POST /v1/tags/{id}/members`, `POST /v1/segments/{id}/members`, and the MCP tools `tag_members` and `add_to_segment`. Replace an empty `filter` with `"all": true` only when you intend to change the entire community. Otherwise supply a meaningful filter or explicit member IDs. Omit unused selectors.

  For native REST writes, send request options as a JSON object. Omit the body when a route needs no options. A JSON `null` body still counts as no body. Source pushes and identity fragments keep their own payload formats.

  Use the preview flag spelling and location listed in `/openapi.json`. For example, use `DELETE /v1/tags/{id}?dry_run=true` or `POST /v1/tags/{id}/delete` with `{"dry_run":true}`. Send preview controls only on routes that support them. Omit unused boolean flags or send `true` or `false`.

- **Restrict workspace privileges, bound exports and protect webhook deliveries and private networks** ([#190](https://github.com/OCMGR/ocmgr/pull/190))

  - Approve the tools of each existing gateway, before you upgrade if you can. Datum now exposes only the tools that you list, and a gateway without a list exposes none.
  - If your instance has more than one workspace, unset `OCMGR_ENV_CREDENTIALS` before you upgrade. Store each source's secrets on its connection instead. The API and worker don't start with several workspaces while the variable is `1`.
  - Prepare each Discourse webhook again, and register its new private URL in the forum. Datum refuses the forum's deliveries until you do, and setup status says so. Treat the URL as a secret. Then sync the source to collect the members, topics and posts that you missed. Datum can't recover likes from that time, because they arrive only by webhook.
  - After you upgrade, change the signing secret of each existing GitHub, Vanilla and signed (HMAC) generic source, in Datum and at the sender. Datum now remembers every signed delivery. It can't recognize a repeat of a delivery from before the upgrade once the stored copy expires after 14 days.
  - If a generic source sends the same signed content twice on purpose, give each one its own event identity. Datum now treats the second as a duplicate.
  - `OCMGR_EGRESS_PRIVATE` now defaults to `deny`, so Datum refuses destinations on private networks. If you never set the variable, check these before you upgrade:
    - Private integrations and PostgreSQL destinations, even with a public host, need `OCMGR_EGRESS_PRIVATE=allow`. Use `allow` only on a trusted, isolated installation.
    - Event destinations that are queues, streams or storage, such as SQS, Kafka or S3, need `OCMGR_QUEUE_DESTINATIONS=allow`. Otherwise Datum turns them off, and they stay off until you enable them again.
    - Discourse connections need an `https://` forum address. Datum no longer sends the admin key over plain HTTP.
  - Download large exports over REST with `download=1`. Database statement reports and resets now work only from the instance's command line.

### Added

- Identify Datum in Segment calls and make the Public API token optional ([#176](https://github.com/OCMGR/ocmgr/pull/176))
- Name the test and group in outcome webhooks ([#177](https://github.com/OCMGR/ocmgr/pull/177))
- Send Outcomes test groups and results to analytics sinks ([#181](https://github.com/OCMGR/ocmgr/pull/181))

### Fixed

- Count weeks and months in UTC whatever time zone Postgres is set to ([#174](https://github.com/OCMGR/ocmgr/pull/174)). If your Postgres doesn't run in UTC, segments that filter on a date without a time can change.
- Leave your team and bots out of outcomes that start from a segment ([#175](https://github.com/OCMGR/ocmgr/pull/175))
- Keep retrying erasures that a destination rejects ([#178](https://github.com/OCMGR/ocmgr/pull/178))
- Keep erased members out of workflow webhooks ([#179](https://github.com/OCMGR/ocmgr/pull/179))
- Keep waiting automation deliveries when a destination is edited, and retry interrupted sends ([#180](https://github.com/OCMGR/ocmgr/pull/180))
- Fix 35 bugs found in a section-by-section sweep of the docs ([#182](https://github.com/OCMGR/ocmgr/pull/182))
- Fix stale reviews, tracking links, import timestamps and API request handling ([#183](https://github.com/OCMGR/ocmgr/pull/183))
- Fix CLI privacy settings, event replay windows, migration cutovers and presence imports ([#184](https://github.com/OCMGR/ocmgr/pull/184))
- Keep saved dates and day counts when switching filter comparisons and correct report parameter labels ([#185](https://github.com/OCMGR/ocmgr/pull/185))
- Keep erased members out of late outcomes, run webhooks and analytics sends ([#187](https://github.com/OCMGR/ocmgr/pull/187))
- Fix MCP tool discovery, roster pagination and Explore previews ([#186](https://github.com/OCMGR/ocmgr/pull/186))
- **Breaking:** Fix command line and REST API dates, dry runs, exports and error messages ([#188](https://github.com/OCMGR/ocmgr/pull/188))
- Prevent unintended CLI bulk edits, feedback submissions and CSV output ([#189](https://github.com/OCMGR/ocmgr/pull/189))
- **Breaking:** Prevent unintended REST writes from ignored dry runs and empty bulk filters ([#191](https://github.com/OCMGR/ocmgr/pull/191))
- Fix answers that MCP clients rejected, oversized tool results and unclear refusals ([#193](https://github.com/OCMGR/ocmgr/pull/193))

### Security

- **Breaking:** Restrict workspace privileges, bound exports and protect webhook deliveries and private networks ([#190](https://github.com/OCMGR/ocmgr/pull/190))

## [0.4.0] - 2026-12-24

### Breaking changes

- **Fix incorrect segment matches, invalid dates and crashes on custom activity names** ([#164](https://github.com/OCMGR/ocmgr/pull/164))

  Review saved filters and integrations that use free-form strings for yes/no fields. Replace unrecognized filter values with `true` or `false`. Earlier versions treated any unrecognized value as false. Use a valid calendar day for date filters that previously rolled into the next month. Affected saved filters can be marked broken until edited.

  If a workflow relied on unknown imported flags counting as false, map those values explicitly before importing. Numeric and date fields with surrounding whitespace can now match, so check membership before relying on affected segments for routing.

### Added

- Say in the Zapier step's refusal message that the destination must be on ([#161](https://github.com/OCMGR/ocmgr/pull/161))
- Report how long ago the nightly and hourly database dumps last worked ([#162](https://github.com/OCMGR/ocmgr/pull/162))
- Show Outcomes as a list, newest first, with archiving from each row ([#166](https://github.com/OCMGR/ocmgr/pull/166))
- Speed up presence summaries, member and organisation lists, and outbound event claims ([#167](https://github.com/OCMGR/ocmgr/pull/167))
- Speed up Datum startup, Network, Automations and issue processing ([#168](https://github.com/OCMGR/ocmgr/pull/168))
- Start Discourse Workflows from Datum and follow each run ([#172](https://github.com/OCMGR/ocmgr/pull/172))
- Compare groups in Outcomes, with a workflow for each group ([#173](https://github.com/OCMGR/ocmgr/pull/173))

### Changed

- Leave Needs attention notes in place when a member is erased ([#169](https://github.com/OCMGR/ocmgr/pull/169))

### Fixed

- Count an outcome as missed only after its sources are read to the end ([#163](https://github.com/OCMGR/ocmgr/pull/163))
- **Breaking:** Fix incorrect segment matches, invalid dates and crashes on custom activity names ([#164](https://github.com/OCMGR/ocmgr/pull/164))
- Show saved segment dates accurately and preserve blank text in reports with date parameters ([#165](https://github.com/OCMGR/ocmgr/pull/165))
- Preserve routing filters and link attribution, and fix check-in times and backup selection ([#171](https://github.com/OCMGR/ocmgr/pull/171))

## [0.3.6] - 2026-12-23

### Added

- Make member, organization, source and link pages consistent ([#130](https://github.com/OCMGR/ocmgr/pull/130))
- Move through menus with the arrow keys, and filter a member's history in one row ([#135](https://github.com/OCMGR/ocmgr/pull/135))
- Report member actions from Zapier with the paired workflow connection ([#136](https://github.com/OCMGR/ocmgr/pull/136))
- Rebuild Outbox, Needs attention and agent actions from the shared design components ([#140](https://github.com/OCMGR/ocmgr/pull/140))
- Link OpenClaw runs back to the gateway they ran on ([#127](https://github.com/OCMGR/ocmgr/pull/127))
- Link Hermes runs back to their chat in the Hermes Webapp ([#128](https://github.com/OCMGR/ocmgr/pull/128))
- Home and Reports use the shared components, and read better on a phone ([#141](https://github.com/OCMGR/ocmgr/pull/141))
- Make routing rules easier to scan and surface connection problems first ([#113](https://github.com/OCMGR/ocmgr/pull/113))
- Make switches, copy buttons, statuses and messages look and work the same everywhere ([#145](https://github.com/OCMGR/ocmgr/pull/145))
- Webhooks and source and destination setup use the shared components, and tables stay readable on small screens ([#148](https://github.com/OCMGR/ocmgr/pull/148))
- Make every Settings page readable on narrow windows and consistent with the rest of Datum ([#149](https://github.com/OCMGR/ocmgr/pull/149))
- Say which fields to check when Datum refuses a Zapier action report ([#153](https://github.com/OCMGR/ocmgr/pull/153))
- Compare outcome trends, forecast pending results and pin live charts to Home ([#155](https://github.com/OCMGR/ocmgr/pull/155))

### Fixed

- Let n8n and other paired workflows report member actions with a report-only key ([#134](https://github.com/OCMGR/ocmgr/pull/134))
- Let ChatGPT connect to Datum and refresh its tools again ([#138](https://github.com/OCMGR/ocmgr/pull/138))
- Stop asking for an answer or review once an automation run has moved on ([#137](https://github.com/OCMGR/ocmgr/pull/137))
- Let an agent report an event after it saves the same reporting plan again ([#143](https://github.com/OCMGR/ocmgr/pull/143))
- Send community action signals for the member the action is about now, never an erased one ([#120](https://github.com/OCMGR/ocmgr/pull/120))
- Stop the deep health check always reporting event delivery as down ([#142](https://github.com/OCMGR/ocmgr/pull/142))
- Mark the source a routing rule can't use, and start Webhooks afresh after leaving a new secret ([#150](https://github.com/OCMGR/ocmgr/pull/150))
- Show an agent's API key name in Outbox instead of its ID ([#151](https://github.com/OCMGR/ocmgr/pull/151))
- Keep Presence links filtered, validate dates and preserve outcome tracking cutoffs ([#152](https://github.com/OCMGR/ocmgr/pull/152))
- Recover failed GitHub App webhooks again, and flag sources whose polls fail ([#156](https://github.com/OCMGR/ocmgr/pull/156))
- Clear every Needs attention note when a member is erased ([#157](https://github.com/OCMGR/ocmgr/pull/157))
- Count missed outcomes for members known from CSV files and Slack exports ([#158](https://github.com/OCMGR/ocmgr/pull/158))
- Keep CRM updates in order, prevent duplicate imports and preserve filters when following links ([#159](https://github.com/OCMGR/ocmgr/pull/159))

### Security

- Upgrade better-auth to 1.7.31, past a high-severity advisory ([#147](https://github.com/OCMGR/ocmgr/pull/147))

## [0.3.5] - 2026-12-22

### Added

- Add shared tabs, fields, tables, cards and states to the web app's component library ([#112](https://github.com/OCMGR/ocmgr/pull/112))
- Speed up Datum startup, delivery processing and responsiveness reports ([#117](https://github.com/OCMGR/ocmgr/pull/117))
- Show which agent subscriptions have reporting off on the empty Automations page ([#124](https://github.com/OCMGR/ocmgr/pull/124))
- Open Claude routines, n8n executions and Zap history from Outbox receipts ([#125](https://github.com/OCMGR/ocmgr/pull/125))
- Guide community teams through custom outcomes and automation run history ([#126](https://github.com/OCMGR/ocmgr/pull/126))

### Changed

- Use the shared dropdowns, checkboxes and tables on list pages ([#121](https://github.com/OCMGR/ocmgr/pull/121))

### Fixed

- Keep delivery lists, action history and send cooldowns correct across member merges and splits ([#110](https://github.com/OCMGR/ocmgr/pull/110))
- Hide Needs attention details from agents whose access ended, and name merged members in Outbox ([#111](https://github.com/OCMGR/ocmgr/pull/111))
- Show Outcomes in the sidebar only while in Reports ([#123](https://github.com/OCMGR/ocmgr/pull/123))
- Fix connector retries, CSV validation, date filters, Outbox holds and report inputs ([#115](https://github.com/OCMGR/ocmgr/pull/115))
- Keep member-card cooldowns and segment card labels right across splits and repeat merges ([#119](https://github.com/OCMGR/ocmgr/pull/119))
- Show community actions under the right person after old unmerges and during splits ([#118](https://github.com/OCMGR/ocmgr/pull/118))
- Keep unsaved protected-action rules in the gateway sheet ([#114](https://github.com/OCMGR/ocmgr/pull/114))
- Line up dropdown labels and show filter descriptions only when you pause ([#133](https://github.com/OCMGR/ocmgr/pull/133))

### Security

- Redact sensitive delivery fields and limit self-hosted app privileges ([#116](https://github.com/OCMGR/ocmgr/pull/116))
- Override parse5 to 8.1.1 for GHSA-wp8c-jm64-5g84 ([#122](https://github.com/OCMGR/ocmgr/pull/122))

## [0.3.4] - 2026-12-21

### Added

- Give analytics sinks descriptive event names and chart filters ([#93](https://github.com/OCMGR/ocmgr/pull/93))
- Follow Datum-triggered workflows in ChatGPT, n8n, Zapier and Claude ([#94](https://github.com/OCMGR/ocmgr/pull/94))
- First-run pages for Outbox, Automations, Links, Tags and Segments ([#101](https://github.com/OCMGR/ocmgr/pull/101))
- Track community outcomes and send analytics and Needs attention webhooks ([#99](https://github.com/OCMGR/ocmgr/pull/99))

### Fixed

- Try a broken source once every six hours instead of nine times, and leave base backups out of the longest-transaction gauge ([#97](https://github.com/OCMGR/ocmgr/pull/97))
- Keep erasure able to reach workflow history after a hand send's seven days ([#100](https://github.com/OCMGR/ocmgr/pull/100))
- Erase late workflow runs, routine hand sends and Common Room deliveries with their member ([#102](https://github.com/OCMGR/ocmgr/pull/102))
- Date routine sends after the graph lock, retry lost Outbox reservations and erase history earlier erasures missed ([#104](https://github.com/OCMGR/ocmgr/pull/104))
- Fix the Automations toggle, Home's attention line, member search and the Sources attention count ([#98](https://github.com/OCMGR/ocmgr/pull/98))
- Fix bugs found in recent Automations, Outbox, workflow and erasure changes ([#105](https://github.com/OCMGR/ocmgr/pull/105))
- Fix bugs found in recent reports, analytics sinks, Sources and source health changes ([#106](https://github.com/OCMGR/ocmgr/pull/106))
- Keep Needs attention items visible to their agent after the workflow dispatch expires ([#107](https://github.com/OCMGR/ocmgr/pull/107))

## [0.3.3] - 2026-12-20

### Added

- Follow automation runs, trace Outbox deliveries and manage Needs attention from Home ([#87](https://github.com/OCMGR/ocmgr/pull/87))
- Organize saved reports with shared tags and personal stars, and let agents tag reports when saving ([#88](https://github.com/OCMGR/ocmgr/pull/88))
- Report Hermes and OpenClaw MCP event outcomes in Datum ([#91](https://github.com/OCMGR/ocmgr/pull/91))
- Browse Sources and Destinations from the sidebar and see daily source runs ([#89](https://github.com/OCMGR/ocmgr/pull/89))

### Fixed

- Keep long Outbox destinations in their column and agent logos visible in dark mode ([#86](https://github.com/OCMGR/ocmgr/pull/86))
- Explain which report reached the 20-tag limit and how to continue ([#92](https://github.com/OCMGR/ocmgr/pull/92))

## [0.3.2] - 2026-12-18

### Added

- Show daily contributions across platforms on member profiles ([#82](https://github.com/OCMGR/ocmgr/pull/82))
- Track agent events, webhooks and sink deliveries together in Outbox ([#83](https://github.com/OCMGR/ocmgr/pull/83))

## [0.3.1] - 2026-12-17

### Added

- Support Flarum 2.x stable releases, betas and release candidates without resetting imports ([#69](https://github.com/OCMGR/ocmgr/pull/69))
- Make linked accounts, segments and tags easier to read and show note author photos on member profiles ([#78](https://github.com/OCMGR/ocmgr/pull/78))

### Fixed

- Prevent PostHog and Mixpanel from using Datum’s server location for members and groups ([#44](https://github.com/OCMGR/ocmgr/pull/44))
- Accept waitlist sign-ups with a trailing dot or an international domain ([#71](https://github.com/OCMGR/ocmgr/pull/71))
- Show the last successful CSV import time instead of “No recent data” ([#75](https://github.com/OCMGR/ocmgr/pull/75))
- Keep teammate mentions when editing member notes for users without display names ([#77](https://github.com/OCMGR/ocmgr/pull/77))
- Fix blank HubSpot values and make contact and company fields easier to read on member profiles ([#73](https://github.com/OCMGR/ocmgr/pull/73))
- Show named Slack and Teams destinations and tailor routing cards to each action ([#74](https://github.com/OCMGR/ocmgr/pull/74))
- Fix partial-month contributor counts and show selected dates on default reports ([#76](https://github.com/OCMGR/ocmgr/pull/76))

## [0.3.0] - 2026-12-16

### Breaking changes

- **Enable S3 exports with private egress blocked and restore connector startup on Node 24** ([#47](https://github.com/OCMGR/ocmgr/pull/47))

  Existing S3 operators with restrictive policies should check these settings before upgrading.

  - If a bucket policy requires an explicit `x-amz-acl: private` header, allow [PutObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html) without that header on the dedicated private prefix, including overwrites for erasure. Keep public access blocked. No ACL permission is needed by this adapter.
  - If outbound traffic is allowlisted, permit the regional STS endpoint for credential verification and the bucket's regional S3 endpoint. Configure the bucket's actual AWS region. The adapter supports standard AWS, China and GovCloud region formats.
  - To move to a different AWS partition after a possible write, create a new connection. Keep the original connection available for erasure.

  No database migration or new credential is required. The existing `accessKeyId` and `secretAccessKey` stay in the vault. No retention changes. Versioned buckets still need their own noncurrent version expiration policy.

- **Upgrade Outpost to v1.11.1 and preserve webhook headers and MCP delivery** ([#65](https://github.com/OCMGR/ocmgr/pull/65))

  **Operators using the events profile** should run the [v1.11 preflight](https://hookdeck.com/docs/outpost/self-hosting/changelog/upgrade-v1.11) on the existing stack before any new process can migrate at startup. Compose users can run

  ```sh
  docker compose -f deploy/docker-compose.yml --profile events build outpost-migrate
  docker compose -f deploy/docker-compose.yml --profile events run --rm --no-deps outpost-migrate migrate plan
  ```

  - With `keys_to_move: 0`, upgrade as usual. Compose runs `migrate apply --yes`. No new PostgreSQL migration is needed from v1.10.0.
  - If keys move, pause publishing and stop every old Outpost process before applying the migration. Start the new processes together. Verify delivery before resuming. Old binaries cannot read moved keys, including after a direct rollback. Receivers should deduplicate around cutover.
  - Keep `OUTPOST_JWT_SECRET` configured for portal and tenant JWT access. Deploy the updated Datum client with the Outpost image. No new Datum credentials or retention changes.

### Added

- **Breaking:** Enable S3 exports with private egress blocked and restore connector startup on Node 24 ([#47](https://github.com/OCMGR/ocmgr/pull/47))
- Refuse fewer webhooks when the database is busy ([#48](https://github.com/OCMGR/ocmgr/pull/48))
- The default Members table loads about 2.5 times faster in very large communities ([#53](https://github.com/OCMGR/ocmgr/pull/53))
- Send job wake-ups after commit, so enqueues stop serialising on Postgres's NOTIFY lock ([#52](https://github.com/OCMGR/ocmgr/pull/52))
- Keep held-event replay fast on very large holds, and let a destination with a million held events be re-enabled ([#49](https://github.com/OCMGR/ocmgr/pull/49))
- In very large communities the default Members activity order comes from hourly counts and loads quickly ([#58](https://github.com/OCMGR/ocmgr/pull/58))
- **Breaking:** Upgrade Outpost to v1.11.1 and preserve webhook headers and MCP delivery ([#65](https://github.com/OCMGR/ocmgr/pull/65))
- Route activity and member and organisation cards to Microsoft Teams ([#64](https://github.com/OCMGR/ocmgr/pull/64))

### Fixed

- Fix scrolling on Account so Passkeys, Backup codes and Sign out are reachable ([#41](https://github.com/OCMGR/ocmgr/pull/41))
- Mark retired member IDs after merges in BigQuery, Snowflake, PostgreSQL and S3 ([#32](https://github.com/OCMGR/ocmgr/pull/32))
- Verify PostgreSQL sink tables and unique keys and clear stale warehouse verification after failed checks ([#54](https://github.com/OCMGR/ocmgr/pull/54))
- Keep member activity counts and dates current across seven sinks without redundant writes ([#43](https://github.com/OCMGR/ocmgr/pull/43))
- Keep long segment and destination names from breaking member pages ([#45](https://github.com/OCMGR/ocmgr/pull/45))
- Existing workspaces' untouched Home reports now move to the current SQL automatically ([#50](https://github.com/OCMGR/ocmgr/pull/50))
- A crashed worker's backfill page is picked up again within about a minute ([#51](https://github.com/OCMGR/ocmgr/pull/51))
- Fix Flarum 2.1 connections and explain connector verification failures ([#42](https://github.com/OCMGR/ocmgr/pull/42))
- Keep destination enable and status working while Outpost lags ([#59](https://github.com/OCMGR/ocmgr/pull/59))
- Fix hosted MCP Events discovery and subscriptions for July 28 clients while preserving ChatGPT support ([#60](https://github.com/OCMGR/ocmgr/pull/60))
- Stop retrying MCP webhook deliveries rejected with HTTP 410 or 413 ([#63](https://github.com/OCMGR/ocmgr/pull/63))

### Security

- Keep shared GitHub App keys and Discord bot tokens off hosted cells ([#46](https://github.com/OCMGR/ocmgr/pull/46))
- Raise Vite to 8.2.6 for the critical dev server advisory (GHSA-p4f5-76q4-ffq7) ([#66](https://github.com/OCMGR/ocmgr/pull/66))

## [0.2.0] - 2026-12-15

### Breaking changes

- **Overwrite earlier S3 exports when erasing personal data** ([#33](https://github.com/OCMGR/ocmgr/pull/33))

  After an S3 sink may have written an object, you cannot change the bucket or prefix of its connection. The update returns a conflict. This also applies to archived sinks and to deliveries that may have lost their acknowledgement. To export to a new location, create a new connection and sink. Keep the original connection, so that current and future erasures can reach the objects it wrote. You can still rotate credentials. You can still change the bucket or prefix before the first possible write.

  Erasure now overwrites earlier objects under their original keys, so an earlier key can contain scrubbed records. Readers that apply the latest delivery sequence need no change. If your bucket policy allows only new keys, allow overwrites on the export prefix before you upgrade. Datum needs no new read, list or delete permission.

### Added

- Deliver held events to a re-enabled destination about twelve times faster ([#21](https://github.com/OCMGR/ocmgr/pull/21))
- Connect Google Sheets destinations through Datum's own Google app on hosted instances ([#31](https://github.com/OCMGR/ocmgr/pull/31))
- Show own OAuth app setup as numbered steps with this server's exact values ([#36](https://github.com/OCMGR/ocmgr/pull/36))
- Clarify Settings confirmations for disconnecting, disabling and archiving ([#35](https://github.com/OCMGR/ocmgr/pull/35))

### Changed

- Make one key-column read per Google Sheets delivery ([#30](https://github.com/OCMGR/ocmgr/pull/30))

### Fixed

- Show the Intake log for Slack exports uploaded in the browser ([#17](https://github.com/OCMGR/ocmgr/pull/17))
- Fix Docker builds when ZIP extraction restricts access to the PostgreSQL signing key ([#15](https://github.com/OCMGR/ocmgr/pull/15))
- Start the API and both workers reliably on Render ([#16](https://github.com/OCMGR/ocmgr/pull/16))
- Keep Outpost delivery logs when Postgres restarts or fails over ([#18](https://github.com/OCMGR/ocmgr/pull/18))
- Fix Home's quarter view timing out on busy communities ([#23](https://github.com/OCMGR/ocmgr/pull/23))
- Fix two-factor, passkey and sign-out failing with "Invalid origin" ([#22](https://github.com/OCMGR/ocmgr/pull/22))
- Fix launch QA findings in segments, review undo, first contributions, self-host imports and web screens ([#20](https://github.com/OCMGR/ocmgr/pull/20))
- Share backfill slots fairly, report failed base backups and answer lost database sessions with 503 ([#24](https://github.com/OCMGR/ocmgr/pull/24))
- Preserve existing first and last names when syncing Salesforce Contacts ([#27](https://github.com/OCMGR/ocmgr/pull/27))
- Protect Google Sheets rows during sync and show saved audiences for activity sinks ([#29](https://github.com/OCMGR/ocmgr/pull/29))
- Preserve HubSpot emails on merged contact updates and clear stale delivery warnings ([#28](https://github.com/OCMGR/ocmgr/pull/28))
- **Breaking:** Overwrite earlier S3 exports when erasing personal data ([#33](https://github.com/OCMGR/ocmgr/pull/33))
- Keep analytics erasure requests visible after newer deliveries ([#34](https://github.com/OCMGR/ocmgr/pull/34))
- Keep customer credentials separate when connecting with Datum’s app ([#37](https://github.com/OCMGR/ocmgr/pull/37))

### Security

- Stop workspace viewers listing other users through an empty or uppercase workspace id ([#19](https://github.com/OCMGR/ocmgr/pull/19))

## [0.1.2] - 2026-12-13

### Added

- Track PostgreSQL archive failures and estimate WAL replay time from the latest completed Barman backup. The estimate excludes download and startup time. ([#3](https://github.com/OCMGR/ocmgr/pull/3))
- Give the live demo form and confirmation the same layout as the Datum sign-in page. ([#8](https://github.com/OCMGR/ocmgr/pull/8))

### Fixed

- Retry temporary database cleanup after a brief connection outage and explain when a PostgreSQL version mismatch may have caused a restore to fail. ([#13](https://github.com/OCMGR/ocmgr/pull/13))
- Apply the same last-seen cutoff to Members, CSV exports and saved segments. Refresh the source page when a CSV import finishes. ([#12](https://github.com/OCMGR/ocmgr/pull/12))

### Security

- Restrict which content the browser can load, limit session cookies to the sign-in host and separate cached data by account, workspace and role. ([#9](https://github.com/OCMGR/ocmgr/pull/9))
- Block page embedding and unsafe redirects, and keep internal error details out of browser messages. ([#10](https://github.com/OCMGR/ocmgr/pull/10))
- Check workspace ownership before changing members or invitations and validate external links. New browser sessions expire after 30 days, even with regular use. ([#11](https://github.com/OCMGR/ocmgr/pull/11))

## [0.1.1] - 2026-12-12

### Fixed

- Resume sink sweeps where they stopped inside a large commit ([#1](https://github.com/OCMGR/ocmgr/pull/1))

## [0.1.0] - 2026-12-12

The first versioned release.

[0.12.0]: https://github.com/OCMGR/ocmgr/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/OCMGR/ocmgr/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/OCMGR/ocmgr/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/OCMGR/ocmgr/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/OCMGR/ocmgr/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/OCMGR/ocmgr/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/OCMGR/ocmgr/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/OCMGR/ocmgr/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/OCMGR/ocmgr/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/OCMGR/ocmgr/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/OCMGR/ocmgr/compare/v0.3.6...v0.4.0
[0.3.6]: https://github.com/OCMGR/ocmgr/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/OCMGR/ocmgr/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/OCMGR/ocmgr/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/OCMGR/ocmgr/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/OCMGR/ocmgr/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/OCMGR/ocmgr/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/OCMGR/ocmgr/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/OCMGR/ocmgr/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/OCMGR/ocmgr/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/OCMGR/ocmgr/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/OCMGR/ocmgr/releases/tag/v0.1.0
