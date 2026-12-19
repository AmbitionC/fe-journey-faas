"""分叉树：Agent 走到岔路口，把沙箱复制几份，几条路同时试，按分数留最好的一支。

    tree = ForkTree(sandbox)
    best = tree.explore({
        "改法 A": "sed -i 's/<=/</' calc.py",
        "改法 B": "sed -i 's/+ 1//' calc.py",
    }, score="python3 -m pytest -q 2>&1 | tail -1")   # 分数 = 测试通过数，也可以传函数
    tree.root           # 现在指向胜出的那一支，后面接着在它上面干活
    tree.rollback()     # 后悔了：回到上一个岔路口之前

基座只提供「快照」「从快照起沙箱」这样的原语，没有树、没有打分、没有剪枝；这一层是自己做的。
每个节点记下：从谁分出来、做了什么、得了几分、花了多久、是否被剪掉。整棵树可以导出成 JSON 画图。
"""
from __future__ import annotations

import re
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from typing import Callable

from .driver import ExecResult, NotSupported, Sandbox

Action = str | Callable[[Sandbox], ExecResult | None]
Scorer = str | Callable[[Sandbox], float]


@dataclass
class Node:
    id: str
    parent: str | None
    label: str
    status: str = "live"          # live / kept / pruned / failed / rolled_back
    score: float | None = None
    fork_ms: float = 0.0
    run_ms: float = 0.0
    output: str = ""
    error: str = ""
    children: list[str] = field(default_factory=list)


def _passed_count(text: str) -> float:
    """把打分命令的输出变成分数：认「N passed」，否则取输出里最后一个数字。"""
    m = re.findall(r"(\d+) passed", text)
    if m:
        return float(m[-1])
    m = re.findall(r"-?\d+(?:\.\d+)?", text)
    return float(m[-1]) if m else 0.0


class ForkTree:
    def __init__(self, root: Sandbox, label: str = "起点", parallel: int = 4):
        self.root = root
        self.parallel = parallel
        nid = self._nid()
        self.nodes: dict[str, Node] = {nid: Node(nid, None, label, status="kept")}
        self.current = nid
        self._sandboxes: dict[str, Sandbox] = {nid: root}
        self._history: list[tuple[str, Sandbox]] = []  # 每个岔路口之前的（节点, 沙箱），回滚用

    @staticmethod
    def _nid() -> str:
        return "n-" + uuid.uuid4().hex[:8]

    def _score(self, sb: Sandbox, score: Scorer) -> float:
        if callable(score):
            return float(score(sb))
        r = sb.exec(score, timeout=120)
        return _passed_count(r.stdout + r.stderr)

    def _run_branch(self, node: Node, sb: Sandbox, action: Action, score: Scorer) -> None:
        t = time.monotonic()
        try:
            r = action(sb) if callable(action) else sb.exec(action, timeout=120)
            if r is not None:
                node.output = (r.stdout + r.stderr)[-500:]
            node.score = self._score(sb, score)
        except Exception as e:
            node.status, node.error = "failed", f"{type(e).__name__}: {e}"
        node.run_ms = round((time.monotonic() - t) * 1000, 1)

    def explore(self, branches: dict[str, Action], score: Scorer, keep_parent: bool = True) -> Node:
        """从当前节点分出 len(branches) 支，各自跑、打分，留分最高的一支，剪掉其余。

        分叉是串行的（快照时父沙箱要稳定），跑和打分是并行的。
        keep_parent=True 时父沙箱留着不关，rollback() 能回到这里。
        """
        if not branches:
            raise ValueError("至少给一条分支")
        parent_id, parent_sb = self.current, self.root
        kids: list[tuple[Node, Sandbox, Action]] = []
        try:
            for label, action in branches.items():
                t = time.monotonic()
                sb = parent_sb.fork()
                node = Node(self._nid(), parent_id, label, fork_ms=round((time.monotonic() - t) * 1000, 1))
                self.nodes[node.id] = node
                self.nodes[parent_id].children.append(node.id)
                self._sandboxes[node.id] = sb
                kids.append((node, sb, action))
        except NotSupported:
            for _, sb, _ in kids:
                sb.close()
            raise
        with ThreadPoolExecutor(max_workers=max(1, min(self.parallel, len(kids)))) as pool:
            list(pool.map(lambda k: self._run_branch(k[0], k[1], k[2], score), kids))

        ok = [k for k in kids if k[0].status != "failed"]
        if not ok:
            for node, sb, _ in kids:
                sb.close()
            raise RuntimeError("所有分支都失败了：" + "；".join(f"{n.label}：{n.error}" for n, _, _ in kids))
        # 同分取先列出的那支：调用方把更保守的改法放前面
        best = max(ok, key=lambda k: k[0].score)[0]
        for node, sb, _ in kids:
            if node is best:
                node.status = "kept"
            else:
                if node.status != "failed":
                    node.status = "pruned"
                sb.close()
                self._sandboxes.pop(node.id, None)
        if keep_parent:
            self._history.append((parent_id, parent_sb))
        else:
            parent_sb.close()
            self._sandboxes.pop(parent_id, None)
        self.current, self.root = best.id, self._sandboxes[best.id]
        return best

    def rollback(self) -> Node:
        """回到上一个岔路口之前：当前这支关掉，父沙箱重新成为当前。"""
        if not self._history:
            raise RuntimeError("没有可以回滚的岔路口（explore 时 keep_parent=False，或者还没分过叉）")
        pid, psb = self._history.pop()
        self.nodes[self.current].status = "rolled_back"
        self._sandboxes.pop(self.current, None)
        self.root.close()
        self.current, self.root = pid, psb
        return self.nodes[pid]

    def to_dict(self) -> dict:
        return {"current": self.current, "nodes": [asdict(n) for n in self.nodes.values()]}

    def render(self) -> str:
        """终端里看的树。"""
        marks = {"kept": "✓", "pruned": "✗", "failed": "!", "live": "·", "rolled_back": "↶"}
        out: list[str] = []

        def walk(nid: str, depth: int) -> None:
            n = self.nodes[nid]
            sc = "" if n.score is None else f"  分数 {n.score:g}"
            tm = f"  分叉 {n.fork_ms:.0f}ms 运行 {n.run_ms:.0f}ms" if n.parent else ""
            cur = "  ← 当前" if nid == self.current else ""
            out.append(f"{'  ' * depth}{marks.get(n.status, '?')} {n.label}{sc}{tm}{cur}"
                       + (f"  （{n.error}）" if n.error else ""))
            for c in n.children:
                walk(c, depth + 1)

        walk(next(iter(self.nodes)), 0)
        return "\n".join(out)

    def close(self) -> None:
        for sb in list(self._sandboxes.values()):
            try:
                sb.close()
            except Exception:
                pass
        for _, sb in self._history:
            try:
                sb.close()
            except Exception:
                pass
        self._sandboxes.clear()
        self._history.clear()

    def __enter__(self) -> "ForkTree":
        return self

    def __exit__(self, *exc) -> None:
        self.close()
