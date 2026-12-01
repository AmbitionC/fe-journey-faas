#!/usr/bin/env bash
# 部署算法题判题函数 algo-judge（C / C++ / Java / Python），并做冒烟。成功后把地址和令牌写进 $GITHUB_ENV，
# 供随后部署主函数时注入（ALGO_JUDGE_URL / ALGO_JUDGE_TOKEN）。任何一步失败都非零退出，
# 调用方据此不注入 → 主函数对这几种语言照旧提示「暂时不可用」，不影响主函数部署和其他接口。
# 判题代码和工具链都没变时（函数描述里记着版本指纹）跳过打包上传，只做冒烟。
# 前置：已 `s config add --access aliyun`；环境变量 SYNC_SECRET、AK_ID、AK_SECRET、ACCOUNT_ID；有 docker。
set -euo pipefail

[ -n "${SYNC_SECRET:-}" ] || { echo "SYNC_SECRET 为空，无法派生判题函数令牌"; exit 1; }
# 令牌由已有 secret 单向派生，不新增 secret
ALGO_JUDGE_TOKEN=$(printf 'algo-judge:%s' "$SYNC_SECRET" | sha256sum | cut -d' ' -f1)
echo "::add-mask::$ALGO_JUDGE_TOKEN"
export ALGO_JUDGE_TOKEN

DIR=runner/algo-judge
REV=$(cat "$DIR/server.py" "$DIR/build-toolchains.sh" "$DIR/deref_links.py" <(sed -n '/^  algoJudge:/,/^  # ══/p' s.yaml) | sha256sum | cut -c1-12)
export ALGO_JUDGE_REV="$REV"
echo "algo-judge rev $REV"

# s 部署单个资源也会解析整份 s.yaml：其他资源引用、但本 job 没有的变量补占位值（只是占位，不进判题函数）
for name in $(grep -o "env('[A-Z0-9_]*')" s.yaml | sed "s/env('\(.*\)')/\1/" | sort -u); do
  [ -n "${!name:-}" ] || export "$name=unused"
done

pip install -q alibabacloud_fc20230330 >/dev/null 2>&1 || pip3 install -q alibabacloud_fc20230330 >/dev/null
fc_py() {  # 公共的 FC 客户端；$1 是要执行的 python 片段
  python3 - "$@" <<PY
import os, sys
from alibabacloud_fc20230330.client import Client
from alibabacloud_tea_openapi import models as open_models
from alibabacloud_fc20230330 import models as fc_models
cfg = open_models.Config(access_key_id=os.environ['AK_ID'], access_key_secret=os.environ['AK_SECRET'],
                         endpoint=f"{os.environ['ACCOUNT_ID']}.cn-hangzhou.fc.aliyuncs.com")
fc = Client(cfg)
$1
PY
}

CURRENT=$(fc_py '
try:
    print(fc.get_function("algo-judge", fc_models.GetFunctionRequest()).body.description or "")
except Exception:
    print("")
')
if [[ "$CURRENT" == *"rev $REV"* ]]; then
  echo "判题函数已是这个版本，跳过打包上传"
else
  bash "$DIR/build-toolchains.sh"
  s algoJudge deploy -y --access aliyun
fi

# 限住判题函数最多同时开多少实例：既防它把账号的并发额度吃光、拖累主函数，也给滥用设上限
fc_py '
fc.put_concurrency_config("algo-judge", fc_models.PutConcurrencyConfigRequest(
    body=fc_models.PutConcurrencyInput(reserved_concurrency=10)))
c = fc.get_concurrency_config("algo-judge").body
print("reservedConcurrency=%s" % c.reserved_concurrency, file=sys.stderr)
assert c.reserved_concurrency == 10
'

URL=$(fc_py '
f = fc.get_function("algo-judge", fc_models.GetFunctionRequest()).body
print("internetAccess=%s role=%r vpc=%r" % (f.internet_access, f.role, getattr(f.vpc_config, "vpc_id", None)), file=sys.stderr)
assert f.internet_access is False, "algo-judge 必须关闭公网出站"
assert not f.role, "algo-judge 不应绑定 RAM 角色"
print(fc.get_trigger("algo-judge", "httpTrigger").body.http_trigger.url_internet.rstrip("/"))
')
echo "algo-judge: $URL"

ok=0
T0=$(date +%s)
for i in 1 2 3 4 5 6 7 8; do
  if curl -fsS --max-time 60 "$URL/health" -o /tmp/judge-health.json; then ok=1; break; fi
  sleep 5
done
[ "$ok" = 1 ] || { echo "判题函数没起来"; s algoJudge logs --access aliyun || true; exit 1; }
echo "health（含冷启动）用时 $(( $(date +%s) - T0 )) 秒："; cat /tmp/judge-health.json; echo
python3 -c 'import json; h=json.load(open("/tmp/judge-health.json")); assert h["ok"], h'

python3 scripts/smoke-algo-judge.py "$URL"

if [ -n "${GITHUB_ENV:-}" ]; then
  echo "ALGO_JUDGE_URL=$URL" >> "$GITHUB_ENV"
  echo "ALGO_JUDGE_TOKEN=$ALGO_JUDGE_TOKEN" >> "$GITHUB_ENV"
fi
