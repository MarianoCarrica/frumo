#!/usr/bin/env bash
# Shell step of the "Frumo PostHog bill check" composite action (bill-check/action.yml).
#
# Every input arrives as an environment variable set in action.yml. Nothing in this file is
# templated by GitHub, so an input value is only ever data, never shell code. Each value is
# validated before frumo-cli is installed or run, and passed to frumo-cli as a single quoted
# argument.
#
# The PostHog key is read by frumo-cli itself from FRUMO_API_KEY (or the legacy HOGPOST_API_KEY).
# This script only checks that one of them is set; it never prints it and never puts it on a
# command line.
set -euo pipefail

# Physical path (pwd -P), so check.mjs sees the same path Node resolves for import.meta.url.
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# Same escaping as escapeCommand() in check.mjs: % first, then CR and LF.
command_text() {
  local text="${1//%/%25}"
  text="${text//$'\r'/%0D}"
  printf '%s' "${text//$'\n'/%0A}"
}

refuse() {
  echo "::error title=Frumo bill check::$(command_text "$1")"
  exit 2
}

trim() {
  local text="$1"
  text="${text#"${text%%[![:space:]]*}"}"
  printf '%s' "${text%"${text##*[![:space:]]}"}"
}

lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

version="${BILL_CHECK_FRUMO_VERSION:-}"
project="${BILL_CHECK_PROJECT_ID:-}"
host="${BILL_CHECK_HOST:-}"
budget="$(trim "${BILL_CHECK_BUDGET_USD:-}")"
warn="$(trim "${BILL_CHECK_WARN_AT_PERCENT:-}")"
fail_over="$(lower "$(trim "${BILL_CHECK_FAIL_ON_OVER_BUDGET:-}")")"
fail_unknown="$(lower "$(trim "${BILL_CHECK_FAIL_ON_UNKNOWN:-}")")"

# Plain x.y.z only: no ranges, tags, URLs, spaces or shell characters.
[[ "$version" =~ ^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$ ]] || refuse "frumo-version must be an exact version like 0.2.0 (digits and dots only)."
[[ "$project" =~ ^[0-9]{1,20}$ ]] || refuse "project-id must be the numeric PostHog project ID (Project settings → Project ID)."
if [[ -n "$host" ]]; then
  [[ "$host" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?/?$ ]] || refuse "host must be a bare URL such as https://eu.posthog.com."
  # frumo-cli refuses to send the key over plain HTTP except to the local machine; so does this action.
  if [[ "$host" =~ ^http:// ]] && ! [[ "$host" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?/?$ ]]; then
    refuse "host must use https://. Plain http:// is only allowed for localhost or 127.0.0.1, because the PostHog key would be sent unencrypted."
  fi
fi

# Same rules as parseBudget/parseWarnPercent/parseBool in check.mjs (which checks them again).
budget_digits="${budget#\$}"
budget_digits="${budget_digits//,/}"
if ! [[ "$budget_digits" =~ ^[0-9]+(\.[0-9]+)?$ && "$budget_digits" =~ [1-9] ]]; then
  refuse "budget-usd must be a positive number, e.g. 1500."
fi
if [[ -n "$warn" ]]; then
  if ! [[ "$warn" =~ ^[0-9]+(\.[0-9]+)?$ ]] || ! awk -v v="$warn" 'BEGIN { exit !(v + 0 >= 1 && v + 0 <= 100) }'; then
    refuse "warn-at-percent must be a number from 1 to 100."
  fi
fi
[[ -z "$fail_over" || "$fail_over" == "true" || "$fail_over" == "false" ]] || refuse "fail-on-over-budget must be true or false."
[[ -z "$fail_unknown" || "$fail_unknown" == "true" || "$fail_unknown" == "false" ]] || refuse "fail-on-unknown must be true or false."

if [[ -z "$(trim "${FRUMO_API_KEY:-}")" && -z "$(trim "${HOGPOST_API_KEY:-}")" ]]; then
  refuse "FRUMO_API_KEY is not set. Map it from a repository secret: env: FRUMO_API_KEY: \${{ secrets.FRUMO_API_KEY }} (see docs/github-action.md)."
fi
command -v node >/dev/null 2>&1 || refuse "Node.js was not found on the runner. Add actions/setup-node (pinned by commit SHA) before this step."

work="${RUNNER_TEMP:-$(mktemp -d)}"
report="$work/frumo-report.json"

# check.mjs writes its outputs to $GITHUB_OUTPUT. Outside GitHub, collect them in a temp file
# (printed at the end) so the check below works the same way.
own_output=""
if [[ -z "${GITHUB_OUTPUT:-}" ]]; then
  own_output="$(mktemp "$work/frumo-output.XXXXXX")"
  export GITHUB_OUTPUT="$own_output"
fi
status_lines() { grep -c '^status=' "$GITHUB_OUTPUT" 2>/dev/null || true; }
status_before="$(status_lines)"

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

if [[ -n "$own_output" ]]; then cat "$own_output" >&2; fi

# Exit 0 from check.mjs must mean it ran: it always writes a status output when it does.
if [[ $check_exit -eq 0 && "$(status_lines)" -le "${status_before:-0}" ]]; then
  refuse "check.mjs exited without writing a status output, so the bill was not checked."
fi

if [[ $frumo_exit -ne 0 ]]; then
  echo "::error title=Frumo bill check::frumo-cli exited with code ${frumo_exit}; see its message above (key scopes, project ID or host)."
  exit 1
fi
exit "$check_exit"
