# Vendor management

Status: **policy (owner)** — skeleton, not approved.

## Supplier register and subprocessors

Candidate hosted register below requires owner confirmation before publication.

| Supplier | Role | Owner evidence required |
|---|---|---|
| Fly | Hosted compute and database infrastructure | TODO(owner): Contract, region, DPA, security assurance and access review |
| Upstash | Private Redis for outbound delivery | TODO(owner): Contract, region, DPA and retention |
| Polar | Billing | TODO(owner): Contract, privacy role, data fields and DPA where applicable |
| Hookdeck | Hosted sub-processor for inbound webhooks through prepared Event Gateway URLs, including after `OCMGR_HOOKDECK_API_KEY` is removed ([hookdeck.md](../../hookdeck.md), ADR 0021) | Full provider webhook requests (headers and bodies, which can name members, handles, addresses and message text) are forwarded by Hookdeck to the cell. Hookdeck retains copies for the plan’s event retention period. Sources left on direct URLs send nothing. Key removal neither stops delivery nor deletes retained copies; follow the [gateway migration procedure](../../hookdeck.md#verify-before-switching-a-hosted-customer). TODO(owner): Record contract/DPA, data region and plan retention |
| TypeSafe | Hosted sub-processor for instance shadow judgment and thread tone (ADRs 0035/0038); enabled by the instance key unless a workspace opts out | Account descriptions (handles, names, bios, titles, companies, locations, domains, URLs; no address fields, phones or avatars) and transient message bodies up to 4,000 characters for tone. United States; retention and control below. TODO(owner): Record executed contract/DPA and account-specific terms |

Outpost is self-hosted software, not a processor. Activepieces pieces are reviewed code; their destination providers can be processors chosen by the customer. Render is a tested alternative, not an assertion of current use.

## Additional services and due diligence

TODO(owner): Confirm GitHub, SMTP provider, backup object storage, enrichment providers, judgment provider, logging provider and uptime provider actually used; classify personal-data processing, document contracts, subprocessors, change notices and exit/deletion commitments.

TODO(owner): Obtain and record each supplier's privacy commitments for the personal information it can reach, and its commitment to notify this instance's owner of an actual or suspected unauthorised disclosure, with the contact and the window. A supplier that has not committed to notify cannot be relied on for the notification the privacy criteria require downstream.

## Evidence

[Hosting](../../hosting.md), ADR 0028, [piece licence tests](../../../packages/pieces/host/test/install.test.ts), ADR 0031.

TODO(owner): Set supplier review cadence and accept residual supply-chain and service-continuity risk.

## TypeSafe processing and retention

Checked 2026-10-02 against provider documentation: the
[privacy policy](https://typesafe.ai/legal/privacy-policy) says services are
hosted in the United States. The [DPA, Schedule I §8](https://typesafe.ai/legal/data-processing)
sets retention by processing necessity and applicable law, without a fixed
number of days. [TypeSafe's legal documentation](https://docs.typesafe.ai/legal)
offers zero data retention to enterprise customers; this instance does not
claim that option without a confirmed agreement.

Matching sends the strict account-description fields in ADR 0035, never email
address fields or message text. Tone sends the transient body described in ADR
0038, never an author's profile. OCMGR retains no tone message words. A workspace
owner can stop both purposes with `judgment: {enabled: false}` or Settings →
Matching; no instance key or a zero cap also sends nothing. The operator pays
and evaluates; customers receive usage counts, never a bill line.

This entry records the implemented data flow and published provider terms.
The existing policy approval and account-contract evidence remain owner work.
