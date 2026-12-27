#!/usr/bin/env bash
set -euo pipefail
repo=AmbitionC/fe-journey-faas
base=b93ea87b6d8259f80633168931733e99d84f0d94
source=400b48ff3b356dd6d3520009405986f05a01892f
master=$(git ls-remote origin refs/heads/master | cut -f1)
test "$(git ls-remote origin refs/heads/codex/resume-compat-defaults-1227 | cut -f1)" = "$source"
pr=$(gh api "repos/$repo/pulls/316")
test "$(jq -r .head.sha <<<"$pr")" = "$source"
test "$(jq -r .base.ref <<<"$pr")" = master
test "$(jq -r '.auto_merge // "none"' <<<"$pr")" = none
# The actual exact PR test run already succeeded. Verify successful run from exact source before either action.
test "$(gh api "repos/$repo/actions/runs/52123348902" --jq '.conclusion')" = success
test "$(gh api "repos/$repo/actions/runs/52123348902" --jq '.head_sha')" = "$source"
if [[ "$MODE" = preflight ]]; then
  test -z "$APPROVAL"
  test "$master" = "$base"
  test "$(jq -r .state <<<"$pr")" = open
  test "$(jq -r .base.sha <<<"$pr")" = "$base"
elif [[ "$MODE" = release ]]; then
  test "$APPROVAL" = resume-compat-web-code-only-1227
  test "$GITHUB_RUN_ATTEMPT" = 1
  test "$(jq -r .merged <<<"$pr")" = true
  test "$(jq -r .merge_commit_sha <<<"$pr")" = "$master"
  commit=$(gh api "repos/$repo/commits/$master")
  test "$(jq -r '.parents|length' <<<"$commit")" = 2
  test "$(jq -r '.parents[0].sha' <<<"$commit")" = "$base"
  test "$(jq -r '.parents[1].sha' <<<"$commit")" = "$source"
  test "$(jq -r '.commit.tree.sha' <<<"$commit")" = "$(git rev-parse "$source^{tree}")"
  test "$(jq -r '.commit.message|split("\n")[0]' <<<"$commit")" = 'Merge PR #316: compatible main defaults [skip ci]'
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
