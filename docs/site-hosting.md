# Public website and documentation

The marketing website, public Datum guides and their Fly deployment live in [OCMGR/ocmgr-site](https://github.com/OCMGR/ocmgr-site). See the [hosting runbook](https://github.com/OCMGR/ocmgr-site/blob/main/docs/site-hosting.md) for the waitlist, routing checks and deployment.

After changing tools, guide links or the Snowflake setup examples, run `pnpm exec tsx scripts/generate-docs-reference.ts`. Commit the outputs in `docs/reference/`. In the website checkout, run `node scripts/sync-product.mjs /path/to/ocmgr` and commit the refreshed references.
