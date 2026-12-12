# Change management

Status: **policy (owner)** — skeleton, not approved.

## Required protection on main

Main must be protected: PRs required, no direct pushes, one approving review, `ci` required, force pushes/deletions forbidden, admins included. These are required owner settings, not verified live settings.

TODO(owner): Apply and retain the branch-protection API response, name the independent reviewer and define emergency exceptions.

## Reviews and releases

AI-agent reviews are posted as GitHub reviews. The owner approves every merge. A self-review does not satisfy GitHub’s approving-review requirement.

TODO(owner): Define release approval, rollback ownership and how the one-approval requirement is satisfied when the owner authored the PR.

## Evidence

[local CI](../../../scripts/ci-local.mjs), [release publication](../../../scripts/release-version.mjs), [CI gate checks](../../../test/ci-gates.test.ts), ADR 0033, ADR 0055, [secure SDLC](secure-sdlc.md).
