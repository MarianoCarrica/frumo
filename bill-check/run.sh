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

# Messages are fixed strings (no input values, no "%", CR or LF), so they need no workflow-command
# escaping; test/bill-check.test.ts checks every refuse call. Messages built from data are printed
# by check.mjs, which escapes them (escapeCommand).
refuse() {
  echo "::error title=Frumo bill check::$1"
  exit 2
}

trim() {
  local text="$1"
  text="${text#"${text%%[![:space:]]*}"}"
  printf '%s' "${text%"${text##*[![:space:]]}"}"
}

version="${BILL_CHECK_FRUMO_VERSION:-}"
project="${BILL_CHECK_PROJECT_ID:-}"
host="${BILL_CHECK_HOST:-}"

# Plain x.y.z only: no ranges, tags, URLs, spaces or shell characters.
[[ "$version" =~ ^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$ ]] || refuse "frumo-version must be an exact version like 1.2.3 (digits and dots only)."
[[ "$project" =~ ^[0-9]{1,20}$ ]] || refuse "project-id must be the numeric PostHog project ID (Project settings → Project ID)."
# host: a shell-safety check only. frumo-cli's own host check (normalizeHost) decides what is a
# valid host: https, http for local hosts only, bare hostnames get https://.
if [[ -n "$host" ]]; then
  (( ${#host} <= 200 )) || refuse "host is too long (200 characters at most)."
  case "$host" in
    *[[:space:]\'\"\;\$\`\|\&\<\>\\]*)
      refuse "host must not contain spaces, quotes or any of ; \$ \` | & < > \\. Use a URL such as https://eu.posthog.com." ;;
  esac
fi

command -v node >/dev/null 2>&1 || refuse "Node.js was not found on the runner. Add actions/setup-node (pinned by commit SHA) before this step."
# budget-usd, warn-at-percent, fail-on-over-budget and fail-on-unknown are validated by check.mjs
# (one implementation), before frumo-cli is downloaded. It prints its own ::error:: and exits 2.
node "$here/check.mjs" --validate || exit 2

if [[ -z "$(trim "${FRUMO_API_KEY:-}")" && -z "$(trim "${HOGPOST_API_KEY:-}")" ]]; then
  refuse "FRUMO_API_KEY is not set. Map it from a repository secret: env: FRUMO_API_KEY: \${{ secrets.FRUMO_API_KEY }} (see docs/github-action.md)."
fi

# On a runner, RUNNER_TEMP is emptied after the job. Elsewhere, remove the temp directory this
# script creates (it holds the full usage report) when it exits.
if [[ -n "${RUNNER_TEMP:-}" ]]; then
  work="$RUNNER_TEMP"
else
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
fi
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

# npx runs in a fresh, empty directory with its own package.json, so the caller's checked-out
# repository (its .npmrc or a node_modules/frumo-cli) cannot change which package runs.
npx_dir="$(mktemp -d "$work/frumo-npx.XXXXXX")"
printf '{"private":true}\n' > "$npx_dir/package.json"

# The report goes to a file; frumo's progress and errors go to the job log (stderr).
# npm lifecycle scripts are switched off: frumo-cli has none and needs none.
# npx and frumo-cli messages (stderr) are captured to a file, then printed to the log in one
# stream after npx has exited, between ::stop-commands:: and its resume token. So text they
# echo (for example an API error message) cannot become a ::command:: on the runner, and none of
# it can arrive after commands are resumed.
npx_log="$work/frumo-npx.log"
set +e
(cd "$npx_dir" && NPM_CONFIG_IGNORE_SCRIPTS=true npx "${args[@]}") > "$report" 2> "$npx_log"
frumo_exit=$?
set -e
stop_token="frumo-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
echo "::stop-commands::${stop_token}"
cat "$npx_log"
echo "::${stop_token}::"

# check.mjs always runs and decides the exit code. frumo exit 2 (a usage error, such as a host
# frumo refuses) is a setup error: exit 2. Any other non-zero exit is "unknown": exit 1 with
# fail-on-unknown (the default), 0 after a ::warning:: without it.
set +e
BILL_CHECK_FRUMO_EXIT="$frumo_exit" node "$here/check.mjs" "$report"
check_exit=$?
set -e

if [[ -n "$own_output" ]]; then cat "$own_output" >&2; fi

# Exit 0 from check.mjs must mean it ran: it always writes a status output when it does.
if [[ $check_exit -eq 0 && "$(status_lines)" -le "${status_before:-0}" ]]; then
  refuse "check.mjs exited without writing a status output, so the bill was not checked."
fi

exit "$check_exit"
