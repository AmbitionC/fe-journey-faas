#!/usr/bin/env bash
set -euo pipefail
repo=AmbitionC/fe-journey-faas
base=0f3f3d978e604a78f787ae347cd0f99e9bbb2abf
source=7b9ec3a8e38dbaa40f8263234bd37c005360b621
expected_master=2be53110e66020d7b2c17f5f23d218e6f973d4d2
master=$(git ls-remote origin refs/heads/master | cut -f1)
test "$master" = "$expected_master"
test "$(git ls-remote origin refs/heads/feature/xhs-dislike-reason | cut -f1)" = "$source"
pr=$(gh api "repos/$repo/pulls/321")
test "$(jq -r .head.sha <<<"$pr")" = "$source"
test "$(jq -r .base.ref <<<"$pr")" = master
test "$(jq -r '.auto_merge // "none"' <<<"$pr")" = none
for spec in '52424731125:7b9ec3a8e38dbaa40f8263234bd37c005360b621' '52425242633:3ec53b2377d216428bc97779fafebc0dde841603' '52425612005:6ef4142789cedfb6eaf85e7b1d0d8d92f9c8faa4'; do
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
test "$(jq -r '.commit.message|split("\n")[0]' <<<"$commit")" = 'Merge PR #321: private XHS dislike reasons [skip ci]'
if [[ "$MODE" = preflight ]]; then
  test -z "$APPROVAL"
elif [[ "$MODE" = release ]]; then
  test "$APPROVAL" = xhs-dislike-web-code-only-1229
  test "$GITHUB_RUN_ATTEMPT" = 1
else exit 1
fi
for state in queued in_progress pending waiting requested; do
  result=$(gh api "repos/$repo/actions/runs?status=$state&per_page=100")
  test "$(jq -r .total_count <<<"$result")" -le 100
  test "$(jq --arg me "$GITHUB_RUN_ID" '[.workflow_runs[]|select((.id|tostring)!=$me and .path!=".github/workflows/test.yml")]|length' <<<"$result")" = 0
done
echo '{"gitGate":true,"sourceTreeExact":true,"packageAndStageExact":true,"noCompetingWriteWorkflow":true}'
