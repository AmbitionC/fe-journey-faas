"""终端的输入分发：Agent 干活的时候，你照样能打字。

终端只有一个标准输入，却有三个地方想读它：空闲时等你下任务、权限确认时等你回答、
Agent 干活时等你插话。三处各自调 input() 会互相抢行。这里用一个后台线程专门读，
读到的每一行按当时的状态分给一个去处：

- 有人在等回答（权限确认、计划确认）：给它
- 否则放进行队列：空闲时是下一条任务，干活时由 route() 变成插话

插话的写法：直接输入是补充；! 开头是改方向；/stop 是中断。
"""
from __future__ import annotations

import asyncio
import threading
from typing import Callable

STOP = "/stop"
STEER_PREFIX = ("!", "！")
HINT = "（干活时也能打字：直接输入是补充，! 开头是改方向，/stop 中断）"


class Terminal:
    def __init__(self, read_line: Callable[[], str] = input, write: Callable[[str], None] = print):
        self._read = read_line
        self.write = write
        self.lines: asyncio.Queue = asyncio.Queue()
        self._waiter: asyncio.Future | None = None
        self._loop = asyncio.get_running_loop()
        threading.Thread(target=self._reader, daemon=True).start()

    def _reader(self) -> None:
        while True:
            try:
                line = self._read()
            except (EOFError, KeyboardInterrupt):
                self._loop.call_soon_threadsafe(self._feed, None)
                return
            self._loop.call_soon_threadsafe(self._feed, line)

    def _feed(self, line: str | None) -> None:
        if self._waiter is not None and not self._waiter.done():
            self._waiter.set_result(line)
            self._waiter = None
        else:
            self.lines.put_nowait(line)

    async def ask(self, prompt: str) -> str:
        """提一个问题，下一行输入归它。EOF 当作空回答。"""
        self.write(prompt)
        self._waiter = self._loop.create_future()
        line = await self._waiter
        return "" if line is None else line

    async def next_line(self) -> str | None:
        """下一行没人认领的输入；None 表示输入结束。"""
        return await self.lines.get()


def route(agent, line: str) -> str:
    """干活期间读到的一行，变成插话或中断。返回给用户看的回执。"""
    text = line.strip()
    if not text:
        return ""
    if text == STOP:
        agent.interrupt()
        return "（正在中断……）"
    if text.startswith(STEER_PREFIX):
        agent.say(text[1:].strip(), steer=True)
        return "（收到，改方向。这一步做完就按新要求来）"
    agent.say(text)
    return "（收到，下一轮带上）"


async def pump(agent, term: Terminal) -> None:
    """Agent 干活期间一直读行并转成插话，直到被取消。"""
    while True:
        line = await term.next_line()
        if line is None:
            agent.interrupt()
            return
        receipt = route(agent, line)
        if receipt:
            term.write(receipt)
