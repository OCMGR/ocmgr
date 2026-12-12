# Privacy and data classification

Status: **policy (owner)** — public notice and hosted terms authorized for publication on 31 October 2026. Operational assurance and the internal procedures below remain incomplete.

Public pages: [privacy notice](https://ocmgr.com/docs/legal/privacy) and [service terms](https://ocmgr.com/docs/legal/terms). The owner selected OCMGR, support@ocmgr.com, no published postal address and England and Wales. These pages disclose actual retention limitations and conditional AI processing; they do not establish certification, an executed DPA, supplier transfer safeguards or Meetup approval.

## Notice, choice and collection

The [privacy notice](https://ocmgr.com/docs/legal/privacy) publishes the purposes, lawful basis, controller/processor roles and collection sources. A workspace opt-in is not evidence of a data subject’s consent.

TODO(owner): Define the consent/withdrawal process.

## Use, retention and disposal

[Classification and retention](../data-retention.md), ADR 0007, ADR 0016.

TODO(owner): Approve classification/handling rules, retention rationale, residual personal evidence, backup expiry and contract-specific requirements.

## Access, correction and disclosures

TODO(owner): Define subject authentication, access/correction requests, response targets and disclosure records.

[Member API](../../api.md), downstream delivery.

## Quality, complaints and monitoring

TODO(owner): Define accuracy review, complaints contact, appeals, privacy metrics and recurring control review.

[Matcher harness](../../../fixtures/test/matcher.test.ts), [incident response](incident-response.md).

## Hosted sub-processor list: TypeSafe

| Sub-processor | Purpose and data | Location and retention | Customer control |
|---|---|---|---|
| TypeSafe AI | Shadow matching on strict account descriptions; thread-tone labels on transient message bodies (up to 4,000 characters). No account address fields, phone numbers or avatars are sent. | United States; retention follows processing necessity and law, with enterprise ZDR available only by agreement. [Published terms and evidence](vendor-management.md#typesafe-processing-and-retention). | Audited owner opt-out `judgment: {enabled: false}` stops both purposes; Settings → Matching provides the same switch. |

This implemented flow applies to hosted workspaces when the operator sets the
instance key; self-hosts without a key send nothing. Publishing the approved
customer notice and recording the executed provider terms remain owner work.

## Hosted sub-processor list: Hookdeck

| Sub-processor | Purpose and data | Location and retention | Customer control |
|---|---|---|---|
| Hookdeck (Event Gateway) | Receives, queues and retries inbound provider webhooks before they reach the cell. It sees the whole request a provider sends, including member identifiers and any message text in the payload. Datum checks the source’s configured signature or secret path on receipt. | TODO(owner): data region; held for the Hookdeck plan's event retention. [Setup](../../hookdeck.md). | Applies to sources using gateway URLs. Without `OCMGR_HOOKDECK_API_KEY`, connections never provisioned through Hookdeck use direct URLs. Removing the key neither stops delivery through existing gateway URLs nor deletes retained copies. |

This flow applies to hosted cells and self-hosts using gateway URLs, including
after the management key is removed. Self-hosts without a key whose connections
were never provisioned through Hookdeck send nothing to Hookdeck. To leave the
gateway, follow the documented [provider migration, queue draining and gateway-disable
procedure](../../hookdeck.md#verify-before-switching-a-hosted-customer), including
the saved-state migration required for Calendly and Typeform.
