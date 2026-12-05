"""用扩展接口定制的第一个 Agent：代码评审员。

内核一行没改，改造全在这一个文件里：
- 换角色：系统提示词整段换成评审员的工作方式
- 收权限：拿掉写文件、改文件两个工具，命令只放行看改动和跑测试
- 加工具：列出改动、看某个文件的改动、登记一条意见、提交结论
- 收工检查：没提交结论不让收工；有阻塞问题却给了“通过”也不让收工

运行（在一个有未提交改动的 git 仓库里）：
    python -m agent.cli --ext /path/to/examples/code_review/extension.py -p "/review"
评审结论写在 .agent/review.md。
"""
from __future__ import annotations

import asyncio
from pathlib import Path

SEVERITIES = ("阻塞", "建议", "疑问")

SYSTEM = """你是一名代码评审员，在 {cwd} 这个仓库里评审一次还没合并的改动。你只看、只评，不改代码。

工作方式：
1. 先用 changed_files 看这次动了哪些文件，再用 file_diff 逐个看改了什么。
2. 改动要放回上下文里判断：用 read_file、search_text 看被改函数的调用方和对应的测试，需要时跑测试。
3. 每发现一个问题就用 add_finding 登记，必须给出文件和行号。行号指改动后文件里的行。
   分三档：阻塞（会出错、丢数据、破坏已有行为，不改不能合）、建议（能合，但这样改更好）、疑问（看不出意图，需要作者解释）。
4. 只评这次改动带来的问题。原来就有、和这次改动无关的毛病不登记。
5. 看完后用 submit_review 给出结论（通过、需要修改）和一段总结，然后收工。

没有把握的地方登记成疑问，不要硬说成问题。没有发现问题就直接通过，不要为了显得认真去凑意见。"""


async def _git(cwd: Path, *args: str) -> str:
    proc = await asyncio.create_subprocess_exec(
        "git", *args, cwd=cwd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    out, _ = await proc.communicate()
    return out.decode(errors="replace").strip()


def setup(api) -> None:
    cwd: Path = api.cwd
    findings: list[dict] = []
    review: dict = {}

    api.system(SYSTEM, replace=True)
    api.disable("write_file", "edit_file")
    for pattern in ("git diff*", "git log*", "git show*", "git status*", "python -m pytest*", "pytest*"):
        api.rule("run_command", pattern, "allow")
    api.command("review", "评审当前工作区里还没提交的改动。$ARGUMENTS", "评审未提交的改动")

    @api.tool(read_only=True)
    async def changed_files(base: str = "HEAD") -> str:
        """列出这次改动涉及的文件和改动类型（M 修改、A 新增、D 删除、?? 还没纳入版本管理）。

        Args:
            base: 和哪个提交比，默认是最近一次提交
        """
        tracked = await _git(cwd, "diff", "--name-status", base)
        untracked = await _git(cwd, "ls-files", "--others", "--exclude-standard")
        lines = [tracked] if tracked else []
        lines += [f"??\t{p}" for p in untracked.splitlines() if not p.startswith(".agent/")]
        return "\n".join(lines) or "没有改动。"

    @api.tool(read_only=True)
    async def file_diff(path: str, base: str = "HEAD") -> str:
        """看一个文件这次改了什么（统一 diff 格式，带上下各 5 行）。

        Args:
            path: 文件路径，相对仓库根目录
            base: 和哪个提交比，默认是最近一次提交
        """
        return await _git(cwd, "diff", "-U5", base, "--", path) or f"{path} 相对 {base} 没有改动（如果是新文件，请直接用 read_file 读）。"

    @api.tool(allow=True)
    async def add_finding(path: str, line: int, severity: str, problem: str, suggestion: str = "") -> str:
        """登记一条评审意见。

        Args:
            path: 文件路径，相对仓库根目录
            line: 改动后文件里的行号
            severity: 阻塞、建议、疑问 三者之一
            problem: 问题是什么，会造成什么后果
            suggestion: 建议怎么改，没有可以不填
        """
        if severity not in SEVERITIES:
            return f"severity 只能是 {'、'.join(SEVERITIES)} 之一，收到的是 {severity}。"
        target = (cwd / path).resolve()
        if not target.is_file() or cwd.resolve() not in target.parents:
            return f"仓库里没有 {path} 这个文件，这条意见没有登记。"
        total = len(target.read_text(encoding="utf-8", errors="replace").splitlines())
        if not 1 <= line <= total:
            return f"{path} 一共 {total} 行，没有第 {line} 行，这条意见没有登记。请核对行号。"
        findings.append({"path": path, "line": line, "severity": severity, "problem": problem, "suggestion": suggestion})
        return f"已登记第 {len(findings)} 条意见（{severity}）：{path}:{line}"

    @api.tool(allow=True)
    async def submit_review(verdict: str, summary: str) -> str:
        """提交评审结论。所有意见都登记完之后调用一次。

        Args:
            verdict: 通过 或 需要修改
            summary: 两三句话的总结：这次改动做了什么，整体质量如何
        """
        if verdict not in ("通过", "需要修改"):
            return "verdict 只能是 通过 或 需要修改。"
        blocking = [f for f in findings if f["severity"] == "阻塞"]
        if verdict == "通过" and blocking:
            return f"还有 {len(blocking)} 条阻塞意见，结论不能是通过。请改成 需要修改，或者重新判断这些意见的级别。"
        review.update(verdict=verdict, summary=summary)
        report = [f"# 评审结论：{verdict}", "", summary, ""]
        for sev in SEVERITIES:
            for f in (x for x in findings if x["severity"] == sev):
                report.append(f"- **{sev}** `{f['path']}:{f['line']}` {f['problem']}"
                              + (f"\n  - 建议：{f['suggestion']}" if f["suggestion"] else ""))
        out = cwd / ".agent" / "review.md"
        out.parent.mkdir(exist_ok=True)
        out.write_text("\n".join(report) + "\n", encoding="utf-8")
        return f"结论已提交（{verdict}，{len(findings)} 条意见），报告写在 .agent/review.md。"

    @api.on("stop")
    def must_submit(final_text: str) -> str | None:
        if not review:
            return "你还没有提交评审结论。请把发现的问题用 add_finding 登记完，再调用 submit_review。"
        return None

    # 给测试和入口留的把手：评审结果不必再去解析报告文件
    api.findings, api.review = findings, review
