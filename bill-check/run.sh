#!/usr/bin/env bash
# Shell step of the "Frumo PostHog bill check" composite action (bill-check/action.yml).
#
# Every input arrives as an environment variable set in action.yml. Nothing in this file is
# templated by GitHub, so an input value is only ever data, never shell code. Each value is
# validated before use and passed to frumo-cli as a single quoted argument.
#
# The PostHog key is read by frumo-cli itself from FRUMO_API_KEY. This script only checks that
# the variable is set; it never prints it and never puts it on a command line.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

refuse() {
  echo "::error title=Frumo bill check::$1"
  exit 2
}

version="${BILL_CHECK_FRUMO_VERSION:-}"
project="${BILL_CHECK_PROJECT_ID:-}"
host="${BILL_CHECK_HOST:-}"

# Plain x.y.z only: no ranges, tags, URLs, spaces or shell characters.
[[ "$version" =~ ^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$ ]] || refuse "frumo-version must be an exact version like 0.2.0 (digits and dots only)."
[[ "$project" =~ ^[0-9]{1,20}$ ]] || refuse "project-id must be the numeric PostHog project ID (Project settings → Project ID)."
if [[ -n "$host" ]]; then
  [[ "$host" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?/?$ ]] || refuse "host must be a bare URL such as https://eu.posthog.com."
fi
if [[ -z "${FRUMO_API_KEY:-}" ]]; then
  refuse "FRUMO_API_KEY is not set. Map it from a repository secret: env: FRUMO_API_KEY: \${{ secrets.FRUMO_API_KEY }} (see docs/github-action.md)."
fi
command -v node >/dev/null 2>&1 || refuse "Node.js was not found on the runner. Add actions/setup-node (pinned by commit SHA) before this step."

report="${RUNNER_TEMP:-$(mktemp -d)}/frumo-report.json"

args=(--yes "frumo-cli@${version}" "--project=${project}" --json)
if [[ -n "$host" ]]; then args+=("--host=${host}"); fi

# The report goes to a file; frumo's progress and errors go to the job log (stderr).
# npm lifecycle scripts are switched off: frumo-cli has none and needs none.
set +e
NPM_CONFIG_IGNORE_SCRIPTS=true npx "${args[@]}" > "$report"
frumo_exit=$?
set -e

# check.mjs always runs, so the job summary says "unknown" when frumo could not produce a report.
set +e
node "$here/check.mjs" "$report"
check_exit=$?
set -e

if [[ $frumo_exit -ne 0 ]]; then
  echo "::error title=Frumo bill check::frumo-cli exited with code ${frumo_exit}; see its message above (key scopes, project ID or host)."
  exit 1
fi
exit "$check_exit"
