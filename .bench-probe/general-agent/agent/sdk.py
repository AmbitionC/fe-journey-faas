"""Python SDK：在你自己的程序里几行代码起一个 Agent。

    import asyncio
    from agent.sdk import open_agent

    async def main():
        async with open_agent("path/to/project", model="deepseek:deepseek-chat",
                              allow=["python -m pytest*"]) as a:
            async for ev in a.stream("跑一下测试，修好挂掉的用例"):
                if ev.kind == "text_delta":
                    print(ev.data["text"], end="")
            print(a.outcome.stopped, a.outcome.usage)

    asyncio.run(main())

它没有新东西：装配走 build.build_coding_agent，和终端、网页工作台、线上试用是同一个内核。
SDK 只做三件事：把常用参数收成几个好记的名字；把事件变成可以 async for 的流；
干活中途能 say（插话）、steer（改方向）、interrupt（停下）。
权限默认是无头模式：没放行的操作一律拒绝。要自己决定，就传 ask（收到工具调用和原因，返回 once / always / deny）。
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import AsyncIterator, Awaitable, Callable

from .build import build_coding_agent
from .compat.claude import load_claude
from .kernel.loop import Agent, Outcome
from .kernel.permission import Answer, Rule
from .model import ModelClient
from .providers import load_router, make_model
from .types import Event, ToolCall

AskFn = Callable[[ToolCall, str], Awaitable[str]]   # 返回 "once" / "always" / "deny"


class Harness:
    def __init__(self, agent: Agent):
        self.agent = agent
        self.outcome: Outcome | None = None
        self._queue: asyncio.Queue | None = None
        agent.emit = self._emit

    def _emit(self, ev: Event) -> None:
        if self._queue is not None:
            self._queue.put_nowait(ev)

    async def run(self, task: str) -> Outcome:
        """跑完一个任务再返回。同一个 Harness 连着调，就是同一段对话里的下一句。"""
        self.outcome = await self.agent.run(task)
        return self.outcome

    async def stream(self, task: str) -> AsyncIterator[Event]:
        """边跑边吐事件：text_delta（模型的话）、tool_start / tool_end（工具）、injected（收件箱）、verify、done。"""
        self._queue = asyncio.Queue()
        job = asyncio.ensure_future(self.run(task))
        try:
            while True:
                getter = asyncio.ensure_future(self._queue.get())
                done, _ = await asyncio.wait({getter, job}, return_when=asyncio.FIRST_COMPLETED)
                if getter in done:
                    yield getter.result()
                    continue
                getter.cancel()
                while not self._queue.empty():
                    yield self._queue.get_nowait()
                job.result()   # 有异常就在这里抛出来
                return
        finally:
            self._queue = None
            if not job.done():
                job.cancel()

    def say(self, text: str) -> None:
        self.agent.say(text)

    def steer(self, text: str) -> None:
        self.agent.say(text, steer=True)

    def interrupt(self) -> None:
        self.agent.interrupt()

    async def close(self) -> None:
        for name in ("terminal", "browser"):
            h = getattr(self.agent, name, None)
            if h is not None:
                await h.close()
        if getattr(self.agent, "workers", None):
            self.agent.workers.close()

    async def __aenter__(self) -> "Harness":
        return self

    async def __aexit__(self, *exc) -> None:
        await self.close()


def open_agent(cwd: str | Path, *, model: str | ModelClient | None = None, allow: list[str] | None = None,
               ask: AskFn | None = None, claude: bool = True, memory: str | Path | None = None,
               verify: bool = False, max_turns: int = 40, **build_kwargs) -> Harness:
    """model：「服务商:模型名」、一个模型对象，或者不传（读项目的 .agent/models.json 或环境变量）。
    allow：免确认的命令（通配符），例如 ["python -m pytest*"]。
    ask：自己处理需要确认的操作；不传就是无头模式，没放行的一律拒绝。
    claude：读项目里的 CLAUDE.md、.claude/ 和 .mcp.json 里的技能和权限（钩子会在本机执行命令，SDK 默认不开）。
    其余参数原样交给 build_coding_agent（terminal、workers、browser、mesh、budget_tokens……）。"""
    root = Path(cwd).resolve()
    if model is None:
        model = load_router(root)
    elif isinstance(model, str):
        model = make_model(model)
    asker = None
    if ask is not None:
        async def asker(call: ToolCall, reason: str) -> Answer:
            choice = await ask(call, reason)
            return Answer(choice if choice in ("once", "always", "deny") else "deny")
    layout = load_claude(root) if claude else None
    if layout is not None:
        layout.hooks = None
    agent = build_coding_agent(model, root, rules=[Rule("run_command", p, "allow") for p in allow or []],
                               asker=asker, headless=ask is None, claude=layout, memory_db=memory,
                               verify=verify, max_turns=max_turns, **build_kwargs)
    return Harness(agent)
