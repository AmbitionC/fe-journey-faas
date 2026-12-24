#!/usr/bin/env bash
# 把 agent-journey-projects 仓库里各项目的试用代码同步进 runner/project-trial/，
# 旧版下载只维持既有入口。新版评测项目单独发布，不把新增课程或压缩包写入这个仓库。
# 用法：bash scripts/sync-project-trial.sh <agent-journey-projects 的本地路径>
# 试用函数部署的是这里的副本；源头在 agent-journey-projects，改代码请改那边再同步，不要直接改副本。
set -euo pipefail
SRC="${1:?用法：sync-project-trial.sh <agent-journey-projects 路径>}"
DEST=runner/project-trial
# 项目 → 试用要用到的目录（整个项目另外打进源码包）
sync_project() {
  local project="$1"; shift
  rm -rf "$DEST/$project"
  mkdir -p "$DEST/$project"
  for d in "$@"; do
    if [[ "$project" == eval-evolve ]]; then
      # 原试用只更新本仓库已跟踪的白名单。新增运行时文件需单独审查并显式登记。
      files=()
      while IFS= read -r -d '' name; do
        files+=("${name#"$DEST/"}")
      done < <(git ls-files -z -- "$DEST/$project/$d/")
      if [[ "${#files[@]}" -eq 0 ]]; then
        echo "未找到试用文件清单: $project/$d" >&2
        exit 1
      fi
      git -C "$SRC" archive HEAD -- "${files[@]}" | tar -x -C "$DEST"
    else
      cp -R "$SRC/$project/$d" "$DEST/$project/$d"
    fi
  done
  if [[ "$project" == eval-evolve ]]; then
    return 0
  fi
  # 会员下载的源码包：整个项目目录（含 README、测试、任务集），随主函数代码包发布
  mkdir -p project-source
  rm -f "project-source/$project.zip"
  git -C "$SRC" archive --format=zip --prefix="$project/" -o "$PWD/project-source/$project.zip" "HEAD:$project"
  unzip -l "project-source/$project.zip" "$project/README.md" >/dev/null || { echo "$project 的源码包里没有 README"; exit 1; }
}
# examples：用扩展接口定制的 Agent，故障排查那个也是一个试用场景
sync_project general-agent agent trial fixtures examples
# 通用 Agent 的 Java 版和 Python 版放在同一个源码包里：同一个项目，两种语言
rm -f project-source/general-agent.zip
git -C "$SRC" archive --format=zip -o "$PWD/project-source/general-agent.zip" HEAD general-agent general-agent-java
for f in general-agent/README.md general-agent-java/README.md general-agent-java/pom.xml; do
  unzip -l project-source/general-agent.zip "$f" >/dev/null || { echo "通用 Agent 的源码包里没有 $f"; exit 1; }
done
sync_project eval-evolve evo trial tasks
# 可分叉的 Agent 沙箱：在线试用只跑 mini 后端（函数计算上没有 KVM），源码包是整个项目
sync_project agent-sandbox agent_sandbox
find "$DEST" -name __pycache__ -type d -prune -exec rm -rf {} +
find "$DEST" -name .pytest_cache -type d -prune -exec rm -rf {} +
git -C "$SRC" rev-parse HEAD > "$DEST/SOURCE_COMMIT"
echo "已同步 general-agent、eval-evolve、agent-sandbox @ $(cat "$DEST/SOURCE_COMMIT")"
