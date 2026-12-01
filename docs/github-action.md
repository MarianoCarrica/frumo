# Weekly PostHog bill check in GitHub Actions

> **Unreleased. Not for use until Mariano gives the go-ahead to release it (AGENTS.md: releasing or publishing needs his explicit go-ahead).**

`bill-check/` in this repository is a small GitHub Action. Once a week (or whenever you press "Run workflow") it runs the published, read-only [frumo-cli](https://www.npmjs.com/package/frumo-cli) against your PostHog project, compares this month's bill to a budget you choose, and writes the result to the job summary.

Unofficial. Not affiliated with or endorsed by PostHog Inc.

## What it does

- Runs `npx --yes frumo-cli@<frumo-version> --project=<id> --json` on the runner, with your key from a repository secret. `<frumo-version>` is the exact version pinned as the `frumo-version` default in [`bill-check/action.yml`](../bill-check/action.yml), unless you set it.
- Takes PostHog's own projected total for the month when your key can read billing (`billing:read` scope). Without it, it uses frumo's estimate from PostHog's public list prices. The summary always says which one it used.
- **Without `billing:read`, the number covers the audited project only.** frumo cannot see the organisation's usage then, so the estimate is for this one project. The summary says so plainly, the run shows a warning, and the `scope` output is `project`. If your organisation has other projects, its bill may be higher than the number checked, and the check can say `ok` while the organisation is over budget. Give the key `billing:read` to check the whole bill.
- Compares that number to your budget:

  | Status | When |
  |---|---|
  | `ok` | below `warn-at-percent` of the budget (default 80%) |
  | `warn` | from `warn-at-percent` up to and including the budget; the run shows a warning |
  | `over` | above the budget; the run shows an error and **fails** (set `fail-on-over-budget: 'false'` to only report) |
  | `unknown` | frumo produced no usable report (for example a wrong key or project ID, or a report in another schema); the run shows an error and **fails** (set `fail-on-unknown: 'false'` to only warn; the run still fails if frumo itself failed) |

- Writes a job summary with the status, the number and its source, the budget, the top three cost drivers, the no-regret savings frumo found, and frumo's disclaimer.
- Sets the outputs `total-usd`, `budget-usd`, `status` and `scope`, so later steps can open an issue or send a message if you want that.

## What it does not do

- It is **an estimate**, not your invoice, unless PostHog returns a projection. Discounts, credits and annual plans can make your invoice differ.
- It changes nothing in PostHog. frumo is read-only: GETs and hard-coded HogQL `SELECT`s only.
- It sends nothing anywhere except to PostHog. No telemetry, no third-party service; the report stays on the runner.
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
| `budget-usd` | required | Monthly budget in dollars, a positive number |
| `project-id` | required | Numeric PostHog project ID |
| `host` | frumo's default (US Cloud) | `https://eu.posthog.com` or your self-hosted `https://` URL. Plain `http://` is refused unless the host is `localhost` or `127.0.0.1`, the same rule frumo-cli applies, because the key would travel unencrypted |
| `frumo-version` | pinned in `action.yml` | Exact `x.y.z` only; anything else is refused |
| `fail-on-over-budget` | `true` | `false` to report without failing |
| `fail-on-unknown` | `true` | `false` to only warn when the bill could not be checked |
| `warn-at-percent` | `80` | 1 to 100 |

All inputs are checked before frumo-cli is downloaded or run; a bad value stops the run with exit code 2.

Outputs: `total-usd` (empty when unknown), `budget-usd`, `status` (`ok`, `warn`, `over`, `unknown`), `scope` (`org` when the total covers the whole organisation, `project` when it covers this project only; empty when unknown).

## Security notes

- The key is read by frumo-cli from the `FRUMO_API_KEY` environment variable (or the legacy `HOGPOST_API_KEY`) only. It is never passed on a command line, never printed, and frumo redacts it from its own errors. GitHub also masks secrets in logs.
- Inputs reach the shell only through environment variables, never through `${{ }}` inside a `run:` script, so an input cannot become shell code. Every input is validated before use.
- frumo-cli is installed from npm at the exact pinned version, with npm lifecycle scripts switched off.
- The example workflow asks for `contents: read` only.
- Running the action executes `bill-check/run.sh` and `bill-check/check.mjs` from the commit you pin; read them before you pin a SHA.
