"""实验台：同一批任务，换一处设计再跑一遍，看差多少。

「这个设计有没有用」不靠讲道理，靠对照：一个实验只改一处，其余完全相同，每个版本每条任务跑若干遍。

    python -m agent.evals.bench evals/experiments/edit-tool.json --repeat 3 --out runs/edit-tool

实验是一个 JSON 文件：
{"name": "edit-tool", "question": "去掉局部修改工具，只留整文件重写，会差多少？",
 "tasks": "../tasks", "baseline": "完整",
 "variants": [{"name": "完整"},
              {"name": "只有整文件重写", "build": {"enabled_tools": ["read_file", "write_file", "..."]}}]}

build 里能写的是装配函数认识的参数：window_tokens、max_turns、subagents、enabled_tools、
extra_system、system_prompt、extensions（扩展文件路径，相对实验文件）、verify（收工前独立自检）、
budget_tokens、budget_seconds（预算熔断）、defend_injection、taint_allow（提示注入防御）。

判读规则写死在代码里，不让人看着数字挑有利的说：
- 一条任务在某个版本里时过时不过，算「不稳定」，不参与结论
- 其余任务里，有任务从全过变成全不过（或反过来），才算这个版本变差（或变好）
- 两个方向都有，记为「有得有失」；都没有，记为「看不出差别」，这时再比轮数和 token
"""
from __future__ import annotations

import argparse
import asyncio
import json
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable

from ..model import ModelClient
from ..providers import make_model
from .runner import Result, Task, run_suite, summarize

BUILD_KEYS = {"window_tokens", "max_turns", "subagents", "enabled_tools", "extra_system", "system_prompt", "extensions",
              "verify", "budget_tokens", "budget_seconds", "defend_injection", "taint_allow", "reflect",
              "terminal", "code_intel", "workers"}


@dataclass
class Variant:
    name: str
    note: str = ""
    build: dict = field(default_factory=dict)
    model: str | None = None  # 「服务商:模型名」，换模型做对照；不写就用环境变量里的默认模型


@dataclass
class Experiment:
    name: str
    question: str
    tasks: list[Task]
    variants: list[Variant]
    baseline: str

    @classmethod
    def load(cls, path: Path) -> "Experiment":
        raw = json.loads(path.read_text(encoding="utf-8"))
        variants = []
        for v in raw["variants"]:
            build = dict(v.get("build", {}))
            unknown = set(build) - BUILD_KEYS
            if unknown:
                raise ValueError(f"版本「{v['name']}」里有装配函数不认识的参数：{'、'.join(sorted(unknown))}")
            if "extensions" in build:
                build["extensions"] = [str((path.parent / e).resolve()) for e in build["extensions"]]
            variants.append(Variant(v["name"], v.get("note", ""), build, v.get("model")))
        names = [v.name for v in variants]
        baseline = raw.get("baseline", names[0])
        if len(set(names)) != len(names) or baseline not in names or len(names) < 2:
            raise ValueError("至少要两个不重名的版本，baseline 必须是其中一个")
        tasks = [Task.load(f) for f in sorted((path.parent / raw.get("tasks", "../tasks")).resolve().glob("*.json"))]
        only = raw.get("only")
        if only:
            tasks = [t for t in tasks if t.id in only]
        if not tasks:
            raise ValueError("这个实验没有找到任务")
        return cls(raw["name"], raw.get("question", ""), tasks, variants, baseline)


def _state(results: list[Result]) -> str:
    """一条任务在一个版本里的状态：全过、全不过、不稳定。"""
    passed = sum(r.passed for r in results)
    return "全过" if passed == len(results) else "全不过" if passed == 0 else "不稳定"


def compare(baseline: list[Result], variant: list[Result]) -> dict:
    """把一个版本和基线逐条任务对比，给出结论。"""
    def by_task(results: list[Result]) -> dict[str, list[Result]]:
        out: dict[str, list[Result]] = {}
        for r in results:
            out.setdefault(r.task_id, []).append(r)
        return out

    base, var = by_task(baseline), by_task(variant)
    better, worse, unstable, rows = [], [], [], {}
    for task in sorted(base):
        b, v = _state(base[task]), _state(var.get(task, []) or base[task])
        rows[task] = {"baseline": f"{sum(r.passed for r in base[task])}/{len(base[task])}",
                      "variant": f"{sum(r.passed for r in var.get(task, []))}/{len(var.get(task, []))}"}
        if "不稳定" in (b, v):
            unstable.append(task)
        elif b != v:
            (better if v == "全过" else worse).append(task)
    verdict = ("有得有失" if better and worse else "变好" if better else "变差" if worse else "看不出差别")
    return {"verdict": verdict, "better": better, "worse": worse, "unstable": unstable, "per_task": rows}


ModelFactory = Callable[[Variant], ModelClient]


async def run_experiment(exp: Experiment, make_model: ModelFactory, out_dir: Path, repeat: int = 3,
                         parallel: int = 2) -> dict:
    runs: dict[str, list[Result]] = {}
    for v in exp.variants:   # 版本之间顺序跑：并行会互相抢模型接口的限额，耗时就不可比了
        # 复盘实验要按顺序跑：后面的运行才看得到前面记下的教训
        runs[v.name] = await run_suite(exp.tasks, make_model(v), out_dir / "sessions" / v.name, repeat,
                                       1 if v.build.get("reflect") else parallel,
                                       build=v.build)
    report = {"name": exp.name, "question": exp.question, "baseline": exp.baseline, "repeat": repeat,
              "variants": {}}
    for v in exp.variants:
        entry = {"note": v.note, "build": v.build, "summary": summarize(runs[v.name]),
                 "results": [asdict(r) for r in runs[v.name]]}
        if v.name != exp.baseline:
            entry["vs_baseline"] = compare(runs[exp.baseline], runs[v.name])
        report["variants"][v.name] = entry
    return report


def render(report: dict) -> str:
    """结果表（Markdown）。"""
    base = report["baseline"]
    lines = [f"# 实验：{report['name']}", "", report["question"], "",
             f"每个版本每条任务跑 {report['repeat']} 遍。基线是「{base}」。", "",
             "| 版本 | 通过率 | 平均轮数 | 平均输入 token | 平均输出 token | 平均耗时（秒） | 和基线比 |",
             "| --- | --- | --- | --- | --- | --- | --- |"]
    for name, v in report["variants"].items():
        s = v["summary"]
        verdict = "基线" if name == base else v["vs_baseline"]["verdict"]
        lines.append(f"| {name} | {s['pass_rate']:.0%} | {s['avg_turns']} | {s['avg_input_tokens']} | "
                     f"{s['avg_output_tokens']} | {s['avg_seconds']} | {verdict} |")
    for name, v in report["variants"].items():
        cmp = v.get("vs_baseline")
        if not cmp:
            continue
        lines += ["", f"## {name}" + (f"：{v['note']}" if v["note"] else ""), ""]
        for label, key in (("变好的任务", "better"), ("变差的任务", "worse"), ("不稳定、不参与结论的任务", "unstable")):
            if cmp[key]:
                lines.append(f"- {label}：{'、'.join(cmp[key])}")
        if not (cmp["better"] or cmp["worse"] or cmp["unstable"]):
            lines.append("- 每条任务的通过情况和基线完全一样，差别只在轮数和 token 上。")
    return "\n".join(lines) + "\n"


def main() -> None:
    p = argparse.ArgumentParser(description="对照实验：同一批任务，比较几个版本的 Agent")
    p.add_argument("experiment", help="实验文件（JSON）")
    p.add_argument("--repeat", type=int, default=3)
    p.add_argument("--parallel", type=int, default=2)
    p.add_argument("--out", default="runs/bench", help="结果目录：report.json、report.md 和每次运行的会话记录")
    args = p.parse_args()
    exp = Experiment.load(Path(args.experiment))
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    report = asyncio.run(run_experiment(exp, lambda v: make_model(v.model), out, args.repeat, args.parallel))
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    text = render(report)
    (out / "report.md").write_text(text, encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
