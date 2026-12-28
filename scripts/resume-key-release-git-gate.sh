#!/usr/bin/env bash
set -euo pipefail
repo=AmbitionC/fe-journey-faas
base=08cbbfe3138cd3a1f18adb5ffd498cbf9c78024a
source=f9e687298a77ca1eb163b644d71ec88f609f4a63
expected_master=73ee070566597567ac5ecc702a9060c3b5901ee3
master=$(git ls-remote origin refs/heads/master | cut -f1)
test "$master" = "$expected_master"
test "$(git ls-remote origin refs/heads/feature/xhs-taste-topic-feedback | cut -f1)" = "$source"
pr=$(gh api "repos/$repo/pulls/319")
test "$(jq -r .head.sha <<<"$pr")" = "$source"
test "$(jq -r .base.ref <<<"$pr")" = master
test "$(jq -r '.auto_merge // "none"' <<<"$pr")" = none
for spec in '52324087245:f9e687298a77ca1eb163b644d71ec88f609f4a63' '52324787122:f05cf73196b5b608fe675c0b5ea9ad75713f2b97' '52325323665:5c3ba4e128a2606ce5811c1672717a19ca2c84c6'; do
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
test "$(jq -r '.commit.message|split("\n")[0]' <<<"$commit")" = 'Merge PR #319: XHS human feedback [skip ci]'
if [[ "$MODE" = preflight ]]; then
  test -z "$APPROVAL"
elif [[ "$MODE" = release ]]; then
  test "$APPROVAL" = xhs-feedback-web-code-only-1228
  test "$GITHUB_RUN_ATTEMPT" = 1
else exit 1
fi
for state in queued in_progress pending waiting requested; do
  result=$(gh api "repos/$repo/actions/runs?status=$state&per_page=100")
  test "$(jq -r .total_count <<<"$result")" -le 100
  test "$(jq --arg me "$GITHUB_RUN_ID" '[.workflow_runs[]|select((.id|tostring)!=$me and .path!=".github/workflows/test.yml")]|length' <<<"$result")" = 0
done
echo '{"gitGate":true,"sourceTreeExact":true,"packageAndStageExact":true,"noCompetingWriteWorkflow":true}'
