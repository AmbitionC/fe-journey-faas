"""给模型用的组网工具：看有哪些伙伴、派活、等结果、看结果、合并。"""
from __future__ import annotations

import asyncio
import difflib

from ..tools.coding.workspace import Workspace
from ..tools.registry import tool
from ..types import Tool
from .node import MeshNode

DIFF_LINES = 120


def _preview(ws: Workspace, rel: str, content: str | None) -> str:
    try:
        old = ws.resolve(rel).read_text(encoding="utf-8")
    except (OSError, ValueError, Exception):
        old = ""
    if content is None:
        return f"--- {rel}（删除）"
    diff = list(difflib.unified_diff(old.splitlines(), content.splitlines(), f"a/{rel}", f"b/{rel}", lineterm=""))
    if len(diff) > DIFF_LINES:
        diff = diff[:DIFF_LINES] + [f"……（还有 {len(diff) - DIFF_LINES} 行）"]
    return "\n".join(diff)


def mesh_tools(node: MeshNode, ws: Workspace) -> list[Tool]:

    @tool(read_only=True)
    async def mesh_peers() -> str:
        """列出组网里的其他 Agent：名字、指纹、能做什么，以及你是否已经信任它。只能给已信任的派活。"""
        try:
            found = await asyncio.to_thread(node.discover)
        except (RuntimeError, OSError) as e:
            return f"连不上中转服务：{e}"
        if not found:
            return "中转服务上还没有别的 Agent。"
        names = {"trusted": "已信任", "pending": "待核对指纹", "conflict": "待核对指纹（同名的已信任 Agent 换了钥匙，可能是冒名）"}
        return "\n".join(f"- [{names.get(s, s)}] {c.line()}" for s, c in found)

    @tool(outbound=True)   # 会把项目文件发出本机：默认要人确认，读过外部内容之后也要确认
    async def mesh_delegate(peer: str, task: str, files: list[str]) -> str:
        """把一项任务连同相关文件加密发给另一个已信任的 Agent。对方在自己机器上干完，会把结论和改过的文件交回来，
        到时收件箱里会有提醒；也可以用 mesh_wait 等。适合把互不相干的几块活分给不同的 Agent 同时做。

        Args:
            peer: 对方的名字或指纹前缀（mesh_peers 里能看到）
            task: 完整的任务说明。对方看不到你的对话，也看不到你的目录：带去的文件会按相对路径铺在它自己的临时目录里，所以任务里只写相对路径。要写清楚改什么、怎么验证、做到什么程度算完
            files: 带给对方的文件或目录（相对项目目录）。对方要跑测试，就把测试和它依赖的代码一起带上，项目不大时写 . 最省事；密钥等敏感文件不会发出去。告诉对方只改哪几个文件，靠的是任务说明，不是少带文件
        """
        card = node.trust.find(peer)
        if card is None:
            return f"{peer} 不在信任名单里。先用 mesh_peers 看看，请用户核对指纹后信任它。"
        try:
            d = await asyncio.to_thread(node.delegate, ws, card, task, files)
        except (ValueError, RuntimeError, OSError) as e:
            return f"没有发出去：{e}"
        return f"已派给 {card.name}，任务编号 #{d.id}，带了 {len(d.base)} 个文件。交回来之前你可以先做别的。"

    @tool(read_only=True)
    async def mesh_wait(task_id: str, minutes: float = 10) -> str:
        """等一个派出去的任务交回来，最多等这么多分钟。等到了再用 mesh_result 看结果。

        Args:
            task_id: mesh_delegate 返回的编号
            minutes: 最多等几分钟
        """
        d = node.delegated.get(task_id.lstrip("#"))
        if d is None:
            return f"没有编号为 {task_id} 的任务。"
        loop = asyncio.get_running_loop()
        deadline = loop.time() + minutes * 60
        while d.status == "进行中" and loop.time() < deadline:
            await asyncio.sleep(0.5)
        return f"任务 #{d.id}：{d.status}" + ("，用 mesh_result 查看。" if d.status == "已交回" else "。")

    @tool(read_only=True, untrusted=True)   # 别人写的内容，按外部内容对待
    async def mesh_result(task_id: str) -> str:
        """看一个派出去的任务交回来的结果：对方的结论和它改动的文件（对比当前项目的差异）。

        Args:
            task_id: mesh_delegate 返回的编号
        """
        d = node.delegated.get(task_id.lstrip("#"))
        if d is None:
            return f"没有编号为 {task_id} 的任务。"
        if d.status == "进行中":
            return f"任务 #{d.id} 还在 {d.peer.name} 那里做。"
        parts = [f"{d.peer.name} 交回了任务 #{d.id}（{d.stopped}）。它的结论：\n{d.summary}",
                 f"改动了 {len(d.changes)} 个文件：" if d.changes else "没有改动文件。"]
        parts += [_preview(ws, rel, c) for rel, c in d.changes.items()]
        if d.changes and d.status == "已交回":
            parts.append(f"看过之后用 mesh_merge({d.id}) 合回项目。")
        return "\n\n".join(parts)

    @tool()
    async def mesh_merge(task_id: str) -> str:
        """把另一个 Agent 交回来的改动合回项目。派活之后项目里也变过的文件不会合，会列出来。

        Args:
            task_id: mesh_delegate 返回的编号
        """
        return node.merge(ws, task_id.lstrip("#"))

    return [mesh_peers, mesh_delegate, mesh_wait, mesh_result, mesh_merge]
