"""收件箱：Agent 运行期间和休眠期间来的所有新消息，都先排在这里。

插话、后台任务完成、闹钟到点、外部事件、系统提醒，来源不同，处理方式只有一种：
执行循环在每一轮调模型之前把收件箱清空，合成一条消息注入上下文。

为什么不在消息到达的那一刻就插进对话：工具执行到一半时插入，会让某个工具调用没有紧跟着它的结果，
接口直接拒绝；而且同时到达的几条消息谁先谁后会变得不确定，会话就没法原样回放。
只有「中断」不排队：它要的是立刻停下，见 loop.py 的 interrupt。

收件箱会被别的线程写（网页工作台的请求在另一个线程里），所以用线程锁，
并通过 call_soon_threadsafe 唤醒正在等待的事件循环。
"""
from __future__ import annotations

import asyncio
import threading
import time
from dataclasses import dataclass, field

# 消息来源 -> 注入时的称呼
SOURCES = {
    "user": "用户补充",
    "steer": "用户改方向",
    "job": "后台任务",
    "alarm": "闹钟",
    "event": "外部事件",
    "system": "系统提醒",
}

STEER_HINT = "用户中途改了方向：以最新的要求为准，之前的计划里和它冲突的部分作废，不要继续做。"


@dataclass
class Note:
    source: str  # SOURCES 里的一个键
    text: str
    urgent: bool = False  # 优先排在前面，注入时单独提示
    at: float = field(default_factory=time.time)
    title: str = ""  # 可选：来源的具体名字，比如后台任务的编号、事件的来源


class Inbox:
    def __init__(self) -> None:
        self._notes: list[Note] = []
        self._lock = threading.Lock()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._signal: asyncio.Event | None = None

    # --- 写 -------------------------------------------------------------
    def put(self, source: str, text: str, urgent: bool = False, title: str = "") -> Note:
        if source not in SOURCES:
            raise ValueError(f"未知的消息来源：{source}")
        note = Note(source, text.strip(), urgent or source == "steer", title=title)
        with self._lock:
            self._notes.append(note)
            loop, signal = self._loop, self._signal
        if loop is not None and signal is not None and not loop.is_closed():
            loop.call_soon_threadsafe(signal.set)
        return note

    # --- 读 -------------------------------------------------------------
    def __len__(self) -> int:
        with self._lock:
            return len(self._notes)

    def drain(self) -> list[Note]:
        """取出全部消息：标了优先的在前，其余按到达顺序。"""
        with self._lock:
            notes, self._notes = self._notes, []
            if self._signal is not None:
                self._signal.clear()
        return sorted(notes, key=lambda n: (not n.urgent, n.at))

    async def wait(self) -> None:
        """休眠到收件箱里有消息为止。常驻运行（runtime/resident.py）靠它被唤醒。"""
        with self._lock:
            if self._signal is None or self._loop is not asyncio.get_running_loop():
                self._loop = asyncio.get_running_loop()
                self._signal = asyncio.Event()
            signal = self._signal
            if self._notes:
                signal.set()
        await signal.wait()


def render(notes: list[Note]) -> str:
    """把一批消息合成一条注入给模型的文字。"""
    lines = ["[你上一步之后收到的新消息]"]
    for n in notes:
        who = SOURCES[n.source] + (f"（{n.title}）" if n.title else "")
        stamp = time.strftime("%H:%M:%S", time.localtime(n.at))
        lines.append(f"- {stamp} {who}：{n.text}")
    if any(n.source == "steer" for n in notes):
        lines.append(STEER_HINT)
    return "\n".join(lines)
