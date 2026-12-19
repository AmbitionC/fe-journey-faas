"""独立自检：模型说「做完了」之后，另起一个看不到实现过程的 Agent 来核对，没过就把缺的事交回去。

为什么要另起一个，而不是让它自己再检查一遍：同一段对话里，模型已经说服过自己一次了，
回头再看大概率还是「看起来没问题」。核验员只拿到三样东西：用户的原始要求、执行者的交付说明、
改过哪些文件。它要自己读代码、自己跑测试，像代码评审一样从结果倒推任务是否真的完成。

只在这次运行改过文件时才核验：纯问答没有可核的交付物，核一遍只是多花钱。
连续被退回两次就放行并在会话里记一笔：核验员也会错，不能让两个模型无限互相推。
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Callable

from ..tools.registry import ToolRegistry
from ..types import Tool

VERIFIER_PROMPT = """你是一名独立核验员。另一位工程师刚说他完成了一项任务，你要判断是不是真的完成了。
你看不到他的工作过程，只能看他留下的结果。

做法：
- 先读用户的要求，列出「做完」必须满足的几条。
- 读他改过的文件，必要时读相关的其他代码；能跑测试就跑测试。
- 不要相信交付说明里的说法，一切以代码和命令输出为准。
- 你只有只读工具和执行命令的工具，不能改任何文件。

最后一条回复只输出一行 JSON，不要别的内容：
{"pass": true 或 false, "missing": "没通过时，用一两句话说清还缺什么、证据是什么；通过时留空"}
"""

TODO = "独立核验没有通过：{missing}\n请补上之后再收工；如果你认为核验员说得不对，用证据说明理由。"


@dataclass
class Verdict:
    passed: bool
    missing: str = ""
    gave_up: bool = False  # 退回次数到上限，放行
    usage: object = None  # 核验员自己花掉的 token，记到主任务账上

    def todo(self) -> str | None:
        return None if self.passed or self.gave_up else TODO.format(missing=self.missing or "核验员没有说明原因")


def parse(text: str) -> tuple[bool, str] | None:
    """从核验员的回复里找出那一行 JSON。找不到返回 None。"""
    for m in reversed(list(re.finditer(r"\{.*?\}", text, re.DOTALL))):
        try:
            data = json.loads(m.group(0))
        except json.JSONDecodeError:
            continue
        if isinstance(data, dict) and isinstance(data.get("pass"), bool):
            return data["pass"], str(data.get("missing") or "").strip()
    return None


class Verifier:
    def __init__(self, make_agent: Callable[[ToolRegistry, str], object], parent_registry: ToolRegistry,
                 max_rejections: int = 2):
        self.make_agent = make_agent
        self.parent_registry = parent_registry
        self.max_rejections = max_rejections
        self.runs = 0

    def _registry(self) -> ToolRegistry:
        """只读工具加上执行命令（跑测试要用）。执行命令照样过权限校验。"""
        sub = ToolRegistry(timeout=self.parent_registry.timeout)
        for name in self.parent_registry.names():
            t: Tool = self.parent_registry.get(name)
            if (t.read_only or name == "run_command") and name != "spawn_subagent":
                sub.register(t)
        return sub

    async def check(self, tasks: list[str], final_text: str, changed: list[str], rejections: int) -> Verdict:
        if rejections >= self.max_rejections:
            return Verdict(True, gave_up=True)
        self.runs += 1
        brief = ("# 用户的要求（按时间顺序）\n" + "\n---\n".join(t[:3000] for t in tasks)
                 + f"\n\n# 工程师的交付说明\n{final_text[:3000]}"
                 + f"\n\n# 他改过的文件\n" + "\n".join(f"- {p}" for p in changed))
        agent = self.make_agent(self._registry(), VERIFIER_PROMPT)
        try:
            outcome = await agent.run(brief)
        except Exception as e:  # 核验员自己出错不能拦住交付
            return Verdict(True, f"核验员出错：{type(e).__name__}: {e}", gave_up=True)
        parsed = parse(outcome.text)
        if parsed is None:
            return Verdict(True, "核验员没有给出可解析的结论", gave_up=True, usage=outcome.usage)
        passed, missing = parsed
        return Verdict(passed, missing, usage=outcome.usage)
