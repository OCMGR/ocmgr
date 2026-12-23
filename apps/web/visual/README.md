# Outcomes and Automations screenshot checks

Run `pnpm --filter @ocmgr/web test:operations` from the repository root with the pinned Playwright Chromium installed. The command builds the production app and runs it locally with fixed synthetic data. The reference images were captured on macOS in light mode with UTC dates, English (UK) labels and reduced motion. Use the same platform for pixel comparisons. Differences are written to `apps/web/screenshots/operations-diffs`.

Compare intentional changes against the Paper screens for the [Outcomes list](https://app.paper.design/file/01M1VPJDGNG6HFKMKNRM81YH4W/Pb1X), [Outcomes](https://app.paper.design/file/01M1VPJDGNG6HFKMKNRM81YH4W/Pa1U), [run history and details](https://app.paper.design/file/01M1VPJDGNG6HFKMKNRM81YH4W/Pa1S), [mobile history](https://app.paper.design/file/01M1VPJDGNG6HFKMKNRM81YH4W/Pa1N) and [empty states](https://app.paper.design/file/01M1VPJDGNG6HFKMKNRM81YH4W/Pb1V). After review, regenerate using `pnpm --filter @ocmgr/web test:operations --update-snapshots=all`. Check the PNG changes before committing.

The engine performance suites test audience history, timings, scoped access and pagination. The live Outpost checks exercise delivery receipts and real reports. Screenshot fixtures only test the web presentation.
