# Access control

Status: **policy (owner)** — skeleton, not approved.

## Access lifecycle

TODO(owner): Name the access approver, least-privilege role allocation, joiner/mover/leaver procedure, emergency access and revocation targets.

## Access reviews and 2FA

Required operating policy: GitHub, Fly and Polar organisation access uses 2FA wherever the vendor supports enforcement. This is not a claim that settings have been applied.

TODO(owner): Confirm enforcement evidence, exceptions, review cadence and who reviews organisation membership, deploy tokens and production access.

## Workstations and physical access

TODO(owner): Describe device encryption, screen locks, remote work and physical access to owner devices; obtain hosting physical-security evidence from the vendor.

## Credential rotation

[Inventory](../credentials.md), [key rotation](../../hosting.md#rotating-credential-encryption-keys), [auth grants](../../../packages/db/test/migrations.test.ts), ADR 0012.

TODO(owner): Set rotation cadence, accountable people and emergency revocation evidence.
