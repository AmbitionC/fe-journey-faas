#!/usr/bin/env bash
set -euo pipefail
repo=AmbitionC/fe-journey-faas
base=d94da9cce794e17d0840c698f35ba525ef2b0057
source=ac3ae0aecbbf7a5aad14f77d00ad2c1f012c83fb
master=$(git ls-remote origin refs/heads/master | cut -f1)
test "$(git ls-remote origin refs/heads/codex/resume-single-key-1227 | cut -f1)" = "$source"
pr=$(gh api "repos/$repo/pulls/317")
test "$(jq -r .head.sha <<<"$pr")" = "$source"
test "$(jq -r .base.ref <<<"$pr")" = master
test "$(jq -r '.auto_merge // "none"' <<<"$pr")" = none
# The actual exact PR test run already succeeded. Verify successful run from exact source before either action.
test "$(gh api "repos/$repo/actions/runs/52130315714" --jq '.conclusion')" = success
test "$(gh api "repos/$repo/actions/runs/52130315714" --jq '.head_sha')" = "$source"
if [[ "$MODE" = preflight ]]; then
  test -z "$APPROVAL"
  test "$master" = "$base"
  test "$(jq -r .state <<<"$pr")" = open
  test "$(jq -r .base.sha <<<"$pr")" = "$base"
elif [[ "$MODE" = release ]]; then
  test "$APPROVAL" = resume-key-web-code-only-1227
  test "$GITHUB_RUN_ATTEMPT" = 1
  test "$(jq -r .merged <<<"$pr")" = true
  test "$(jq -r .merge_commit_sha <<<"$pr")" = "$master"
  commit=$(gh api "repos/$repo/commits/$master")
  test "$(jq -r '.parents|length' <<<"$commit")" = 2
  test "$(jq -r '.parents[0].sha' <<<"$commit")" = "$base"
  test "$(jq -r '.parents[1].sha' <<<"$commit")" = "$source"
  test "$(jq -r '.commit.tree.sha' <<<"$commit")" = "$(git rev-parse "$source^{tree}")"
  test "$(jq -r '.commit.message|split("\n")[0]' <<<"$commit")" = 'Merge PR #317: single-key resume analysis [skip ci]'
else exit 1
fi
# No competing write workflows. Check any active workflow runs (exclude self and completed exact tests).
for state in queued in_progress pending waiting requested; do
  result=$(gh api "repos/$repo/actions/runs?status=$state&per_page=100")
  test "$(jq -r .total_count <<<"$result")" -le 100
  # Only current reviewed workflow or ordinary test workflows may be active.
  test "$(jq --arg me "$GITHUB_RUN_ID" '[.workflow_runs[]|select((.id|tostring)!=$me and .path!=".github/workflows/test.yml")]|length' <<<"$result")" = 0
done
echo '{"gitGate":true,"sourceTreeExact":true,"noCompetingWriteWorkflow":true}'
