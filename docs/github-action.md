# Weekly PostHog bill check in GitHub Actions

> **Unreleased. Not for use until Mariano gives the go-ahead to release it (AGENTS.md: releasing or publishing needs his explicit go-ahead).**

`bill-check/` in this repository is a small GitHub Action. Once a week (or whenever you press "Run workflow") it runs the published, read-only [frumo-cli](https://www.npmjs.com/package/frumo-cli) against your PostHog project, compares your PostHog bill (PostHog's projection, or frumo's 30-day run-rate estimate) to a monthly budget you choose, and writes the result to the job summary.

Unofficial. Not affiliated with or endorsed by PostHog Inc.

## What it does

- Runs `npx --yes frumo-cli@<frumo-version> --project=<id> --json` on the runner, in a fresh empty temp directory, with your key from a repository secret. `<frumo-version>` is the exact version pinned as the `frumo-version` default in [`bill-check/action.yml`](../bill-check/action.yml), unless you set it.
- Takes PostHog's own projected total when your key can read billing (`billing:read` scope). That projection is for **PostHog's current billing period**, which need not match the calendar month. Without it, it uses frumo's estimate: a **30-day run rate**, your recent usage scaled to 30 days and priced at PostHog's public list prices. Both are compared to the same monthly budget; neither is your invoice. The summary always says which one it used and what it covers.
- **When frumo could not price some products**, its estimate counts them as $0: a product you use whose price is unverified, or a core meter (events, identified events, recordings, feature flag requests) whose usage could not be read. These are the lines frumo's own report shows as unknown; meters frumo never measures without `billing:read` (for example mobile recordings and flag requests) are covered by the project-only note below instead. The check then never says `ok` or `warn`: the status is `unknown` (or `over` if the known part alone is over budget), the summary lists the products left out, the run shows a warning, and the `partial` output is `true`. This does not apply to PostHog's projection.
- **Without `billing:read`, the number covers the audited project only.** frumo cannot see the organisation's usage then, so the estimate is for this one project, and it does not include feature flag requests or mobile recordings, which frumo cannot measure without `billing:read`. The summary says so plainly, the run shows a warning, and the `scope` output is `project`. If your organisation has other projects, its bill may be higher than the number checked, and the check can say `ok` while the organisation is over budget. Give the key `billing:read` to check the whole bill. The same project-only fallback happens, with the same warning, when the key has `billing:read` but PostHog's billing API fails during the run.
- Compares that number to your budget:

  | Status | When |
  |---|---|
  | `ok` | below `warn-at-percent` of the budget (default 80%) |
  | `warn` | from `warn-at-percent` up to and including the budget; the run shows a warning |
  | `over` | above the budget; the run shows an error and **fails** (set `fail-on-over-budget: 'false'` to only report) |
  | `unknown` | the bill could not be checked: frumo-cli failed at run time (for example a wrong key or project ID, a network error or a PostHog API error), its report is unusable (another schema), or the estimate is partial and its known part is under budget. The run shows an error and **fails**; with `fail-on-unknown: 'false'` it shows a warning and passes, also when frumo-cli itself failed. A setup error is not `unknown`: a missing key, a bad input, or settings frumo-cli itself refuses (it exits with code 2, for example for a host it does not accept) always stop the run with exit code 2 and an error, without outputs, whatever `fail-on-unknown` says |

- Writes a job summary with the status, the number and its source, the budget, the top three cost drivers, the no-regret savings frumo found, and frumo's disclaimer.
- Sets the outputs `total-usd`, `budget-usd`, `status`, `scope` and `partial`, so later steps can open an issue or send a message if you want that.

## What it does not do

- It is **an estimate**, not your invoice, unless PostHog returns a projection. Discounts, credits and annual plans can make your invoice differ.
- It changes nothing in PostHog. frumo is read-only: GETs and hard-coded HogQL `SELECT`s only.
- It sends your usage data and key only to PostHog. On each run, `npx` downloads the frumo-cli package from the npm registry (registry.npmjs.org, or the registry your runner's own npm configuration names); that is a package download, and no PostHog data goes to npm. No telemetry, no other third-party service; the report stays on the runner. If you allow-list egress, allow PostHog and the npm registry.
- It does not alert by email or Slack on its own. GitHub notifies you about failed scheduled runs; use the `status` output for anything else.

## Setup

1. In PostHog, create a **read-only** personal API key with `query:read` (required) and `billing:read` (needed to check the whole organisation's bill, see above), `project:read`, `feature_flag:read` (recommended). See "Live mode" in the [README](../README.md#live-mode-your-posthog).
2. In your repository: **Settings → Secrets and variables → Actions → New repository secret**, name `FRUMO_API_KEY`, paste the key. The legacy variable name `HOGPOST_API_KEY` also works, as it does for frumo-cli.
3. Copy the example workflow [`examples/frumo-bill-check.yml`](examples/frumo-bill-check.yml) to `.github/workflows/frumo-bill-check.yml` in your repository and set `project-id` and `budget-usd`.

### Which ref to use

frumo has no release tag for the action yet, so pin `uses:` to a full commit SHA from this repository (pinning by SHA is also the safest choice for any third-party action). A version tag or a GitHub Marketplace listing would be a release; that needs Mariano's OK and has not happened.

## Inputs and outputs

| Input | Default | Notes |
|---|---|---|
| `budget-usd` | required | Monthly budget in dollars, a positive number. Use a dot for decimals; commas only as thousands separators (`1,500` or `1,500.00`; `1500,00` is refused) |
| `project-id` | required | Numeric PostHog project ID |
| `host` | frumo's default (US Cloud) | `https://eu.posthog.com` or your self-hosted `https://` URL. frumo-cli checks the host itself: it refuses plain `http://` except for local hosts (`localhost`, `127.0.0.1`, `[::1]`), because the key would travel unencrypted. The action itself only refuses spaces, quotes, backticks, backslashes, the characters `;` `$` `\|` `&` `<` `>`, and values over 200 characters, so the value is always safe to pass to the shell |
| `frumo-version` | pinned in `action.yml` | Exact `x.y.z` only; anything else is refused |
| `fail-on-over-budget` | `true` | `false` to report without failing |
| `fail-on-unknown` | `true` | `false` to only warn (the job passes) when the status is `unknown`, also when frumo-cli failed at run time. Setup errors still fail the run (exit code 2) |
| `warn-at-percent` | `80` (set in `bill-check/check.mjs`) | 1 to 100 |

The action checks its inputs before frumo-cli is downloaded or run (`node check.mjs --validate` for the budget, percentage and true/false inputs); a bad value stops the run with exit code 2. frumo-cli then checks its own settings, mainly the host: if it refuses them (exit code 2), the run also stops with exit code 2. The budget takes at most 2 decimals.

Outputs: `total-usd` (2 decimals; empty when there is no number), `budget-usd` (2 decimals), `status` (`ok`, `warn`, `over`, `unknown`), `scope` (`org` when the total covers the whole organisation, `project` when it covers this project only; empty when there is no number), `partial` (`true` when the estimate leaves out products frumo could not price, else `false`).

## Security notes

- The key is read by frumo-cli from the `FRUMO_API_KEY` environment variable (or the legacy `HOGPOST_API_KEY`) only. It is never passed on a command line, never printed, and frumo redacts it from its own errors. GitHub also masks secrets in logs.
- Inputs reach the shell only through environment variables, never through `${{ }}` inside a `run:` script, so an input cannot become shell code. Every input is validated before use.
- frumo-cli is installed from the npm registry at the exact pinned version, with npm lifecycle scripts switched off. `npx` runs in a fresh empty temp directory, so your repository's `.npmrc` or `node_modules` cannot change which package runs (the runner's user-level npm configuration still applies).
- Text from the report (driver names, the disclaimer) is escaped in the job summary and never becomes a link.
- The example workflow asks for `contents: read` only.
- Running the action executes `bill-check/run.sh` and `bill-check/check.mjs` from the commit you pin; read them before you pin a SHA.
