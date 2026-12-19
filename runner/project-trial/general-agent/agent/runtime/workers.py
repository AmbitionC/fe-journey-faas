"""能改文件的子 Agent：每个人在自己的一份副本里干活，干完由主 Agent 决定要不要合回来。

只读的子任务（kernel/subagent.py）可以随便并行，因为谁都不改东西。能改文件的就不行了：
两个子 Agent 同时改 cart.py，后写的把先写的覆盖掉，谁也不知道。

做法和多人协作写代码一样：
1. 派活时把项目目录复制一份（跳过依赖目录和 .git），记下每个文件当时的内容指纹；
2. 子 Agent 在副本里干活，改文件不用问（改的是副本），执行命令照样按项目规则来；
3. 干完对比副本和当初的指纹，得到「改了、加了、删了哪些文件」，连同它的结论交回主 Agent；
4. 主 Agent 调 merge_worker 合回项目目录。合并是写操作，要过权限校验（交互模式下会问你）；
   如果项目里同一个文件在这期间也被改过，就是冲突，这个文件不合，列出来让主 Agent 自己处理。

副本放在系统临时目录里，合并或放弃后删掉。
"""
from __future__ import annotations

import asyncio
import hashlib
import itertools
import shutil
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from ..tools.coding.workspace import IGNORED_DIRS, Workspace
from ..tools.registry import tool
from ..types import Tool

WORKER_PROMPT_SUFFIX = """
你是被派来独立完成一项改动的助手，在项目的一份副本里干活，看不到派发者之前的对话。
- 只做任务说明里要求的事，改完自己跑一遍相关测试。
- 最后一条回复就是交回去的全部内容：改了什么、为什么、测试结果。没做完就如实说还差什么。"""


def fingerprint(root: Path) -> dict[str, str]:
    ws = Workspace(root)
    return {ws.rel(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in ws.walk()}


@dataclass
class Worker:
    id: int
    task: str
    copy: Path
    base: dict[str, str]
    summary: str = ""
    stopped: str = ""
    changes: dict[str, str] = field(default_factory=dict)  # 相对路径 → "改" / "加" / "删"


AgentFactory = Callable[[Path], object]   # 副本目录 → 一个能 run(task) 的 Agent


class WorkerPool:
    def __init__(self, ws: Workspace, make_agent: AgentFactory, max_parallel: int = 3):
        self.ws = ws
        self.make_agent = make_agent
        self.workers: dict[int, Worker] = {}
        self._ids = itertools.count(1)
        self._sem = asyncio.Semaphore(max_parallel)

    def _copy(self) -> Path:
        dst = Path(tempfile.mkdtemp(prefix="agent-worker-")) / "repo"
        shutil.copytree(self.ws.root, dst, ignore=shutil.ignore_patterns(*IGNORED_DIRS), symlinks=True)
        return dst

    async def spawn(self, task: str) -> Worker:
        async with self._sem:
            copy = self._copy()
            w = Worker(next(self._ids), task, copy, fingerprint(copy))
            self.workers[w.id] = w
            try:
                outcome = await self.make_agent(copy).run(task)
                w.summary, w.stopped = outcome.text, outcome.stopped
            except Exception as e:  # 一个子 Agent 出错不能拖垮其他的
                w.summary, w.stopped = f"子 Agent 出错：{type(e).__name__}: {e}", "error"
            now = fingerprint(copy)
            for rel in sorted(set(w.base) | set(now)):
                if rel not in now:
                    w.changes[rel] = "删"
                elif rel not in w.base:
                    w.changes[rel] = "加"
                elif now[rel] != w.base[rel]:
                    w.changes[rel] = "改"
            return w

    def merge(self, worker_id: int) -> str:
        w = self.workers.get(worker_id)
        if w is None:
            return f"没有编号为 {worker_id} 的子 Agent，或者它的改动已经合并/放弃过了。"
        current = fingerprint(self.ws.root)
        merged, conflicts = [], []
        for rel, kind in w.changes.items():
            if current.get(rel) != w.base.get(rel):   # 项目里这个文件在派活之后也变了
                conflicts.append(rel)
                continue
            target = self.ws.resolve(rel)
            if kind == "删":
                target.unlink(missing_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(w.copy / rel, target)
            merged.append(f"{kind} {rel}")
        self.discard(worker_id)
        lines = [f"已合并子 Agent #{worker_id} 的 {len(merged)} 处改动："] + [f"- {m}" for m in merged]
        if conflicts:
            lines.append("这些文件在它干活期间项目里也被改过，没有合并，请自己对比后处理：")
            lines += [f"- {c}" for c in conflicts]
        return "\n".join(lines)

    def discard(self, worker_id: int) -> str:
        w = self.workers.pop(worker_id, None)
        if w is None:
            return f"没有编号为 {worker_id} 的子 Agent。"
        shutil.rmtree(w.copy.parent, ignore_errors=True)
        return f"已放弃子 Agent #{worker_id} 的改动。"

    def close(self) -> None:
        for wid in list(self.workers):
            self.discard(wid)

    def tools(self) -> list[Tool]:
        pool = self

        @tool(read_only=True)  # 只改副本、不碰项目目录，所以几个可以同时跑
        async def spawn_worker(task: str) -> str:
            """派一个能改文件的子 Agent，在项目的一份副本里独立完成一项改动，返回它的结论和改了哪些文件。
            它的改动不会自动进项目，要你看过之后用 merge_worker 合并，或用 discard_worker 放弃。
            适合几处互不相干的改动同时做（一次发出多个调用就会并行）；同一个文件的改动不要拆给两个人。

            Args:
                task: 完整的任务说明。它看不到当前对话，要写清楚改什么、改到什么程度算完、怎么验证
            """
            w = await pool.spawn(task)
            changed = "\n".join(f"- {k} {p}" for p, k in w.changes.items()) or "（没有改动文件）"
            return (f"子 Agent #{w.id}（{w.stopped}）的结论：\n{w.summary}\n\n改动的文件：\n{changed}\n\n"
                    f"看过之后用 merge_worker({w.id}) 合并，或 discard_worker({w.id}) 放弃。")

        @tool()
        async def merge_worker(worker_id: int) -> str:
            """把一个子 Agent 在副本里的改动合回项目目录。期间项目里也被改过的文件不会合，会列出来。

            Args:
                worker_id: spawn_worker 返回的编号
            """
            return pool.merge(worker_id)

        @tool(read_only=True)
        async def discard_worker(worker_id: int) -> str:
            """放弃一个子 Agent 的改动，删掉它的副本。

            Args:
                worker_id: spawn_worker 返回的编号
            """
            return pool.discard(worker_id)

        return [spawn_worker, merge_worker, discard_worker]
