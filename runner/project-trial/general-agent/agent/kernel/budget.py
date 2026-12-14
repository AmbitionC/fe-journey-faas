"""预算熔断：token 和时长到了上限就收尾，不让一个跑偏的任务把钱和时间烧光。

轮次上限管的是「绕圈」，预算管的是「花销」：一轮里读一个大文件、或者模型一次输出很长，
轮次没到、钱已经花出去了。两者到了都走同一条收尾路径（loop.py 的 WRAP_UP）。

用到八成时先往收件箱里放一条系统提醒，让模型自己开始收拢，而不是到点被硬切断。
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field

from ..types import Usage

WARN_AT = 0.8


@dataclass
class Budget:
    max_tokens: int | None = None   # 输入加输出的总 token
    max_seconds: float | None = None
    started: float = field(default_factory=time.monotonic)
    warned: bool = False

    def restart(self) -> None:
        self.started = time.monotonic()
        self.warned = False

    def _ratios(self, usage: Usage) -> dict[str, float]:
        out = {}
        if self.max_tokens:
            out["token"] = (usage.input + usage.output) / self.max_tokens
        if self.max_seconds:
            out["时长"] = (time.monotonic() - self.started) / self.max_seconds
        return out

    def exceeded(self, usage: Usage) -> str | None:
        """超了就返回说明，没超返回 None。"""
        over = [k for k, r in self._ratios(usage).items() if r >= 1]
        return f"{'、'.join(over)}预算已用完" if over else None

    def warning(self, usage: Usage) -> str | None:
        """第一次用到八成时返回一条提醒，之后不再重复。"""
        if self.warned:
            return None
        near = [f"{k}已用 {r:.0%}" for k, r in self._ratios(usage).items() if r >= WARN_AT]
        if not near:
            return None
        self.warned = True
        return f"{'，'.join(near)}。请抓紧收拢：先把手上最关键的一步做完，别再开新的方向。"
