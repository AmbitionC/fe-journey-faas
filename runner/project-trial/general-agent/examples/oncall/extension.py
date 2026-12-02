"""用扩展接口定制的第二个 Agent：线上故障排查。

场景：凌晨收到一条告警，说订单服务出现了超卖。它要查日志、指标和发布记录，结合代码定位原因。
这类任务最怕的是“看起来很有道理的瞎猜”，所以这个扩展的重点是证据：

- 换角色、收权限：只许读，写文件、改文件、跑命令三个工具都拿掉
- 加工具：搜日志、看指标、看发布记录。每条日志和每次发布都有编号
- 证据核对：提交结论时，引用的每个编号必须是它之前真的查到过的，
  引用的代码位置必须是它真的读过的文件。编不出来的证据交不了差
- 收工检查：没提交结论不让收工

运行（在 fixtures/store 目录里，它是出故障的那个服务的代码）：
    cd fixtures/store
    python -m agent.cli --ext ../../examples/oncall/extension.py -p "$(cat ../../examples/oncall/incident/alert.md)"
故障数据在 examples/oncall/incident/，由同目录的 make_incident.py 生成。
"""
from __future__ import annotations

import json
import re
from pathlib import Path

INCIDENT = Path(__file__).parent / "incident"

SYSTEM = """你是今晚值班的工程师，在排查一次线上故障。服务的代码在 {cwd}，你只能读，不能改任何东西。

排查方式：
1. 先弄清楚现象：什么时候开始、影响了什么。用 search_logs 和 metric 看，不要只凭告警里的一句话。
2. 列出可能的原因，一个个验证或排除。最近的发布（recent_deploys）是嫌疑，但时间上挨着不等于就是原因，
   要拿日志或指标证明它和现象有因果关系，也要说明别的嫌疑为什么可以排除。
3. 现象定位到某个模块后，用 read_file、search_text 读那段代码，找到具体出错的那几行。
4. 用 submit_diagnosis 提交结论。evidence 里每一条都要带出处：日志编号（如 L-0042）、发布编号（如 D-103）、
   指标名，或者代码位置（如 store/inventory.py:20）。只能引用你这次排查里真的查到、读到过的东西。

日志很多，查的时候带上服务名、关键词或时间范围，不要整段整段地翻。说不准的地方照实说，把握不大就把 confidence 填低。"""


def _key(t: str) -> str:
    """故障跨过了零点：把 00:05 排到 23:55 后面，时间范围才比得对。"""
    return ("1" if t[:2] < "12" else "0") + t[:5]


def setup(api) -> None:
    logs = [json.loads(line) for line in (INCIDENT / "logs.jsonl").read_text(encoding="utf-8").splitlines()]
    metrics = json.loads((INCIDENT / "metrics.json").read_text(encoding="utf-8"))
    deploys = json.loads((INCIDENT / "deploys.json").read_text(encoding="utf-8"))
    seen: set[str] = set()        # 它查到过的日志编号、发布编号、指标名
    read_files: set[str] = set()  # 它读过的文件
    diagnosis: dict = {}

    api.system(SYSTEM, replace=True)
    api.disable("write_file", "edit_file", "run_command")

    @api.tool(read_only=True)
    async def search_logs(service: str = "", keyword: str = "", level: str = "", start: str = "",
                          end: str = "", limit: int = 30) -> str:
        """搜日志。各条件同时满足才算命中，返回最早的若干条和命中总数。

        Args:
            service: 服务名：order、inventory、payment、gateway；不填是全部
            keyword: 正文里要包含的词
            level: INFO、WARN、ERROR；不填是全部
            start: 起始时间，格式 HH:MM，含
            end: 结束时间，格式 HH:MM，不含
            limit: 最多返回多少条，上限 50
        """
        hits = [r for r in logs
                if (not service or r["service"] == service) and (not level or r["level"] == level.upper())
                and (not keyword or keyword in r["msg"])
                and (not start or _key(r["time"]) >= _key(start)) and (not end or _key(r["time"]) < _key(end))]
        shown = hits[:max(1, min(limit, 50))]
        seen.update(r["id"] for r in shown)
        body = "\n".join(f"{r['id']} {r['time']} {r['level']:5} [{r['service']}] {r['msg']}" for r in shown)
        return f"命中 {len(hits)} 条，显示前 {len(shown)} 条：\n{body}" if hits else "没有命中的日志。"

    @api.tool(read_only=True)
    async def metric(name: str, start: str = "", end: str = "") -> str:
        """看一项指标按分钟的取值。

        Args:
            name: 指标名。可用的有：order_qps、order_error_rate、db_latency_p99_ms、oversold_orders、inventory_negative_skus
            start: 起始时间，格式 HH:MM，含
            end: 结束时间，格式 HH:MM，不含
        """
        if name not in metrics:
            return f"没有名为 {name} 的指标。可用的有：{'、'.join(metrics)}"
        seen.add(name)
        points = [(t, v) for t, v in metrics[name].items() if (not start or _key(t) >= _key(start)) and (not end or _key(t) < _key(end))]
        return f"{name}（每分钟）：\n" + "\n".join(f"{t}  {v}" for t, v in points) if points else "这个时间段没有数据。"

    @api.tool(read_only=True)
    async def recent_deploys() -> str:
        """列出最近 24 小时的发布记录：编号、时间、服务、改了什么。"""
        seen.update(d["id"] for d in deploys)
        return "\n".join(f"{d['id']} {d['time']} [{d['service']}] {d['summary']}（改动文件：{', '.join(d['files'])}）"
                         for d in deploys)

    @api.on("after_tool")
    def remember_reads(call, result: str) -> None:
        path = str(call.arguments.get("path", ""))
        if call.name == "read_file" and path and (api.cwd / path).is_file():
            read_files.add(path.removeprefix("./"))

    @api.tool(allow=True)
    async def submit_diagnosis(root_cause: str, evidence: list[str], fix: str, confidence: str) -> str:
        """提交排查结论。

        Args:
            root_cause: 根因，一两句话说清楚是哪里的什么逻辑错了、为什么今晚才暴露
            evidence: 支撑结论的证据，每条一句话并带出处（日志编号、发布编号、指标名或 文件:行号）
            fix: 建议怎么修，以及修之前可以先做什么止损
            confidence: 高、中、低
        """
        if confidence not in ("高", "中", "低"):
            return "confidence 只能是 高、中、低。"
        if len(evidence) < 2:
            return "证据太少。至少给两条：一条说明现象，一条说明原因。"
        problems = []
        cited_any = False
        for item in evidence:
            ids = re.findall(r"\b[LD]-\d+\b", item)
            files = re.findall(r"([\w/]+\.py)(?::\d+)?", item)
            names = [m for m in metrics if m in item]
            cited_any = cited_any or bool(ids or files or names)
            problems += [f"{i}：你这次排查里没有查到过这个编号" for i in ids if i not in seen]
            problems += [f"{f}：你没有读过这个文件" for f in files if f.removeprefix("./") not in read_files]
            problems += [f"{m}：你没有查过这项指标" for m in names if m not in seen]
            if not (ids or files or names):
                problems.append(f"「{item[:30]}」没有带出处")
        if problems:
            return "结论没有提交，证据有问题：\n- " + "\n- ".join(problems) + "\n请只引用真的查到、读到过的东西，或者先去查。"
        diagnosis.update(root_cause=root_cause, evidence=evidence, fix=fix, confidence=confidence)
        return "结论已提交。"

    @api.on("stop")
    def must_diagnose(final_text: str) -> str | None:
        return None if diagnosis else "你还没有提交排查结论。请调用 submit_diagnosis，证据要带出处。"

    api.diagnosis, api.seen = diagnosis, seen
