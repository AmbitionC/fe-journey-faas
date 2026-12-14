#!/usr/bin/env bash
# 三个 Agent 经中转服务分工修 store 示例仓库：main 派活，fixer 和 tester 各在自己的目录里干。
# 三个 Agent 是三个独立进程，各有自己的身份目录，彼此只通过中转服务的 HTTP 接口说话；
# 把 RELAY 换成另一台机器上起的中转地址、把 serve 那两行放到别的机器上跑，就是跨机器的版本。
# 用法（在 general-agent 目录下）：bash examples/mesh/demo.sh   需要先配好模型（LLM_* 环境变量或 .agent/models.json）
set -euo pipefail
DEMO=$(mktemp -d)
export AGENT_MESH_HOME="$DEMO/identities"
PORT=${PORT:-8765}
RELAY="http://127.0.0.1:$PORT"
cp -r fixtures/store "$DEMO/store"
rm -rf "$DEMO/store/.agent"
echo "演示目录：$DEMO"

python -m agent.mesh relay --port "$PORT" --dump "$DEMO/relay-dump.jsonl" > "$DEMO/relay.log" 2>&1 &
PIDS=($!)
trap 'kill ${PIDS[@]} 2>/dev/null || true' EXIT
sleep 1

# 1. 三个 Agent 各自生成身份、登记名片（跑两轮，第二轮才看得到彼此）
for round in 1 2; do
  python -m agent.mesh peers --relay "$RELAY" --name main --desc "派活的主 Agent" > /dev/null
  python -m agent.mesh peers --relay "$RELAY" --name fixer --desc "修业务代码" --skill "Python" > /dev/null
  python -m agent.mesh peers --relay "$RELAY" --name tester --desc "修金额计算、补测试" --skill "pytest" > /dev/null
done
python -m agent.mesh peers --relay "$RELAY" --name main

# 2. 核对指纹后互相信任。真实场景里这一步是人做的：当面或从别的可信渠道念一遍指纹
fp() { python -m agent.mesh whoami --name "$1" | awk '{print $NF}'; }
MAIN=$(fp main); FIXER=$(fp fixer); TESTER=$(fp tester)
python -m agent.mesh trust "$FIXER" --name main
python -m agent.mesh trust "$TESTER" --name main
python -m agent.mesh trust "$MAIN" --name fixer
python -m agent.mesh trust "$MAIN" --name tester

# 3. 两个接活的 Agent 上线（只接信任名单里的人派的活，命令只放行跑测试）
python -m agent.mesh serve --relay "$RELAY" --name fixer > "$DEMO/fixer.log" 2>&1 &
PIDS+=($!)
python -m agent.mesh serve --relay "$RELAY" --name tester > "$DEMO/tester.log" 2>&1 &
PIDS+=($!)
sleep 2

# 4. 主 Agent 派活、等结果、合并、自己验收
python -m agent.cli -C "$DEMO/store" --mesh "$RELAY" --mesh-name main \
  --mesh-allow fixer --mesh-allow tester --allow "python -m pytest*" --max-turns 30 -p \
  "这个项目的测试有几处失败。你是协调者，不要自己改代码：先跑一遍测试看哪里失败，用 mesh_peers 看有哪些伙伴，
按文件把修复分给 fixer 和 tester 两个 Agent 并行做（同一个文件只交给一个人，任务里写清楚要修哪些测试、项目规则是什么），
用 mesh_wait 等它们交回，用 mesh_result 看过改动后用 mesh_merge 合并，最后自己跑一遍全部测试确认。" \
  | tee "$DEMO/main.log" || echo "（主 Agent 没有正常结束，看上面的输出）"

echo
echo "===== 验收：合并后的测试 ====="
(cd "$DEMO/store" && python -m pytest -q 2>&1 | tail -3) || true
echo "===== 两个接活的 Agent 的日志 ====="
tail -n 5 "$DEMO/fixer.log" "$DEMO/tester.log" || true
echo "===== 中转服务看到了什么 ====="
python - "$DEMO/relay-dump.jsonl" <<'PY'
import json, sys
lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
envs = [json.loads(l) for l in lines]
print(f"中转了 {len(envs)} 封信，共 {sum(len(l) for l in lines)} 字节")
leaks = [w for w in ("def ", "import ", "pytest", "coupon", "money", "fixer", "tester") if any(w in l for l in lines)]
print("信封里能看到的明文字段：", sorted({k for e in envs for k in e}))
print("在中转记录里搜代码和任务里的词：", "一个都没找到" if not leaks else f"找到了 {leaks}")
e = envs[0]
print("第一封信（截断）：", json.dumps({k: (v[:40] + "…" if isinstance(v, str) and len(v) > 40 else v) for k, v in e.items()}, ensure_ascii=False))
PY
