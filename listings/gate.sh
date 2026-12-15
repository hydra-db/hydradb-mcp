#!/usr/bin/env bash
# Early-exit gate for .github/workflows/sync-mcp-listings.yaml.
#
# Decides whether a sync run has anything to do and writes relevant=true|false
# to $GITHUB_OUTPUT. Run from the repository root, on the released commit.
#
# Env:
#   EVENT         github.event_name
#   RELEASED_SHA  github.event.workflow_run.head_sha (workflow_run only)
#   STATE_BRANCH  branch holding state.json (default listings-state)
#   STATE_REMOTE  remote to read it from (default origin)
#
# workflow_dispatch and schedule are always relevant.
# workflow_run is relevant if, since the commit recorded in state.json:
#   - anything under listings/, server.json or the sync workflow changed, or
#   - the package.json version differs from the last synced version in state.json.
# No state, a failed fetch, or a missing recorded commit: relevant=true (fail open).
set -uo pipefail

STATE_BRANCH="${STATE_BRANCH:-listings-state}"
STATE_REMOTE="${STATE_REMOTE:-origin}"
WATCHED='^listings/|^server\.json$|^\.github/workflows/sync-mcp-listings\.yaml$'

relevant=true
reason=""

if [ "${EVENT:-}" != "workflow_run" ]; then
  reason="manual or scheduled run, always relevant"
else
  sha="${RELEASED_SHA:-HEAD}"
  if ! git rev-parse --verify --quiet "$sha^{commit}" >/dev/null; then
    reason="released commit $sha is not available, running to be safe"
  else
    ls_err=$(git ls-remote --exit-code --heads "$STATE_REMOTE" "refs/heads/$STATE_BRANCH" 2>&1 >/dev/null)
    ls_rc=$?
    if [ $ls_rc -eq 2 ]; then
      reason="no $STATE_BRANCH branch yet, running to be safe"
    elif [ $ls_rc -ne 0 ]; then
      reason="could not check the $STATE_BRANCH branch ($(printf '%s' "$ls_err" | head -1)), running to be safe"
    elif ! git fetch -q "$STATE_REMOTE" "refs/heads/$STATE_BRANCH" 2>/dev/null; then
      reason="could not fetch $STATE_BRANCH, running to be safe"
    elif ! state=$(git show FETCH_HEAD:state.json 2>/dev/null); then
      reason="$STATE_BRANCH has no state.json, running to be safe"
    else
      last_version=$(printf '%s' "$state" | jq -r '.lastRun.version // empty' 2>/dev/null || true)
      last_sha=$(printf '%s' "$state" | jq -r '.lastRun.sha // empty' 2>/dev/null || true)
      version=$(git show "$sha:package.json" 2>/dev/null | jq -r '.version // empty' 2>/dev/null || true)
      if [ -z "$last_version" ]; then
        reason="state.json records no synced version yet, running to be safe"
      elif [ -z "$version" ]; then
        reason="could not read the package.json version, running to be safe"
      elif [ -z "$last_sha" ] || ! git rev-parse --verify --quiet "$last_sha^{commit}" >/dev/null; then
        reason="the last synced commit (${last_sha:-none recorded}) is not available, running to be safe"
      elif ! git merge-base --is-ancestor "$last_sha" "$sha" 2>/dev/null; then
        reason="the last synced commit $last_sha is not an ancestor of $sha, running to be safe"
      else
        changed=$(git diff --name-only "$last_sha" "$sha")
        echo "Last synced: version $last_version at $last_sha"
        echo "Released: version $version at $sha"
        echo "Changed files since the last synced commit:"
        printf '%s\n' "$changed" | sed 's/^/  /'
        if printf '%s\n' "$changed" | grep -Eq "$WATCHED"; then
          reason="listings/, server.json or this workflow changed since the last synced commit"
        elif [ "$version" != "$last_version" ]; then
          reason="package.json version $version differs from the last synced version $last_version"
        else
          relevant=false
          reason="nothing listing-relevant changed, skipping"
        fi
      fi
    fi
  fi
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "relevant=$relevant" >> "$GITHUB_OUTPUT"; fi
echo "Gate: relevant=$relevant ($reason)"
if [ "$relevant" = "false" ] && [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  echo "nothing listing-relevant changed, skipping" >> "$GITHUB_STEP_SUMMARY"
fi
exit 0
