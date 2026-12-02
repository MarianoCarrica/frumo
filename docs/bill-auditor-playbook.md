# Playbook: adding the next bill auditor

How `frumo vercel` was added, written so the next one (**Supabase** is the named candidate) follows the same steps. Keep each auditor small and fixture-first.

1. **Pin the public price list.** Create `src/<vendor>/pricing.ts` with the retrieval date and the source URLs. Copy prices by hand from public pages only. Where a price varies by region, use the official "starting at" rate, name its region, and label it that way. Where a price or included amount is missing or the pages disagree, set it to `null` (`unknown`) and write down the conflicting wording. Never guess a price or a credit. Add the file to the price-file list in `test/repo-rules.test.ts`.
2. **Define a boring snapshot schema.** `frumo.<vendor>-snapshot/v0`: period, plan, region, seats, and an array of usage lines (`resource`, `units`, `unit`, optional `project` / `path`). Validate with `src/util/validate.ts`, reject wrong units, drop unknown fields. Document it in `docs/<vendor>.md`.
3. **Write a fictional demo fixture.** `fixtures/<vendor>-demo-snapshot.json`, `"fictional": true`, an invented team and invented project names. Make the usage realistic, and include one clearly wasteful driver so a saving can be backed by the numbers. Add it to `package.json` `files`.
4. **Analysis as pure functions.** Price each line, total, top drivers, then 2–4 no-regret savings with dollar estimates. A saving must come from numbers in the snapshot; anything else goes under "Also noticed" without a dollar claim. Unknown prices stay out of the total and are listed.
5. **CLI wiring.** `src/<vendor>/cli.ts` with `demo`, `--from`, `--help`, `--json`, `--no-color`, `-q`; route it from `src/cli.ts` on the first argument and add it to the unknown-command list in `src/args.ts`. JSON schema `frumo.<vendor>.report/v0`. No waitlist or `?ref=` links in new reports.
6. **No live API until Mariano OKs it.** No token env var, no `--token`, no HTTP client. Refuse token-looking arguments with a `UsageError` that says live audit is not in this draft and secrets must not be passed as arguments.
7. **Unofficial disclaimer** in `--help`, the report (verbatim, also in JSON), the docs page and the README section.
8. **Tests** (`test/<vendor>.test.ts`): pricing math against the pinned rates (including the "starting at" label); totals, drivers and savings on the fixture; an unknown price stays unknown; `demo` and `--from <fixture>` give the same report; `--help` says unofficial; token flags and token-looking values are refused with exit 2; a sentinel token never appears in stdout or stderr.
9. **Dry run against the fixture.** `npm run check`, then `node dist/cli.js <vendor> demo`, `… demo --json`, `… --from fixtures/<vendor>-demo-snapshot.json --json` (same totals), and the token-refusal case with its exit code. No network, no accounts.
10. **Draft PR only.** State: unofficial, fixture-only, price date and sources, no npm release, and that it needs an mv-review PASS on its latest commit (MV-D113) and Mariano's go before merge.

## Supabase notes (not started)

Price pages to pin first: <https://supabase.com/pricing> and the usage/billing docs. Likely resources: compute hours by instance size, egress GB, database size GB, storage GB, MAUs, Edge Function invocations, Realtime messages. Check whether the Pro plan's compute credit is stated clearly before modelling it; if not, mark it `unknown`.
