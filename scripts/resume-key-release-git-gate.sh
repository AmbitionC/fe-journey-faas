#!/usr/bin/env bash
set -euo pipefail
repo=AmbitionC/fe-journey-faas
base=ee04138d33c964303760479b8b353ce72b8a2467
source=10f8ce6f41dd201694523eb8dfa3d4d76e5e3753
expected_master=08cbbfe3138cd3a1f18adb5ffd498cbf9c78024a
master=$(git ls-remote origin refs/heads/master | cut -f1)
test "$master" = "$expected_master"
test "$(git ls-remote origin refs/heads/feat/xhs-selection-evidence-20261228 | cut -f1)" = "$source"
pr=$(gh api "repos/$repo/pulls/318")
test "$(jq -r .head.sha <<<"$pr")" = "$source"
test "$(jq -r .base.ref <<<"$pr")" = master
test "$(jq -r '.auto_merge // "none"' <<<"$pr")" = none
for spec in '52317690698:10f8ce6f41dd201694523eb8dfa3d4d76e5e3753' '52318873167:0b5afcaf09856300fb3081c94eee19851387fa84' '52319691503:cee6436d57b697429638bcd498b2c5b2fd29c638'; do
  id=${spec%:*}; sha=${spec#*:}
  data=$(gh api "repos/$repo/actions/runs/$id")
  test "$(jq -r '.conclusion' <<<"$data")" = success
  test "$(jq -r '.head_sha' <<<"$data")" = "$sha"
done
test "$(jq -r .merged <<<"$pr")" = true
test "$(jq -r .merge_commit_sha <<<"$pr")" = "$master"
commit=$(gh api "repos/$repo/commits/$master")
test "$(jq -r '.parents|length' <<<"$commit")" = 2
test "$(jq -r '.parents[0].sha' <<<"$commit")" = "$base"
test "$(jq -r '.parents[1].sha' <<<"$commit")" = "$source"
test "$(jq -r '.commit.tree.sha' <<<"$commit")" = "$(git rev-parse "$source^{tree}")"
test "$(jq -r '.commit.message|split("\n")[0]' <<<"$commit")" = 'Merge PR #318: XHS selection evidence [skip ci]'
if [[ "$MODE" = preflight ]]; then
  test -z "$APPROVAL"
elif [[ "$MODE" = release ]]; then
  test "$APPROVAL" = xhs-selection-web-code-only-1228
  test "$GITHUB_RUN_ATTEMPT" = 1
else exit 1
fi
for state in queued in_progress pending waiting requested; do
  result=$(gh api "repos/$repo/actions/runs?status=$state&per_page=100")
  test "$(jq -r .total_count <<<"$result")" -le 100
  test "$(jq --arg me "$GITHUB_RUN_ID" '[.workflow_runs[]|select((.id|tostring)!=$me and .path!=".github/workflows/test.yml")]|length' <<<"$result")" = 0
done
echo '{"gitGate":true,"sourceTreeExact":true,"packageAndStageExact":true,"noCompetingWriteWorkflow":true}'
