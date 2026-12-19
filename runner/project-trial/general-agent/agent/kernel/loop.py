"""执行循环：拼上下文、调模型、过权限、执行工具、追加结果，直到模型不再要求调用工具。

运行时的几个口子都挂在这一个循环上，循环本身的形状不变：
- 每轮开头把收件箱（inbox.py）里的新消息注入上下文：插话、后台任务完成、闹钟、外部事件、系统提醒
- 模型说做完了，先看收件箱是不是又来了消息，再过扩展的收工检查和独立自检（verifier.py）
- 中断不排队：正在调的模型、正在跑的工具立刻取消，给每个调用补上「被中断」的结果再退出
- 预算（budget.py）和轮次上限一样，到了就收尾
- 不可信工具的结果打上边界标记，并让权限校验进入收紧状态（taint.py）
"""
from __future__ import annotations

import asyncio
import inspect
import json
from dataclasses import dataclass, field
from typing import Callable, Literal

from ..model import ModelClient, ModelError
from ..state.session import Session
from ..tools.registry import ToolRegistry
from ..types import Event, Message, ToolCall, Usage
from . import taint
from .budget import Budget
from .context import ContextManager
from .inbox import Inbox, render
from .permission import PermissionGate

Stopped = Literal["finished", "max_turns", "budget", "interrupted", "model_error"]
EventSink = Callable[[Event], None]

WRAP_UP = ("已达到本次任务的轮次上限。请不要再调用任何工具，直接用文字总结："
           "已经完成了什么、还剩什么没做、你建议用户下一步做什么。")
INTERRUPTED = "（这次调用被用户中断，没有执行完，结果未知。）"
REPEAT_HINT = ("你已经连续多次用完全相同的参数调用同一个工具，结果不会变化。"
               "请换一种做法，或者说明卡在了哪里。")
BUDGET_WRAP_UP = ("{why}。请不要再调用任何工具，直接用文字总结："
                  "已经完成了什么、还剩什么没做、你建议用户下一步做什么。")
WRITE_TOOLS = ("write_file", "edit_file")


class _Interrupted(Exception):
    """中断信号打断了正在等待的模型调用或工具执行。"""

@dataclass
class Outcome:
    text: str
    stopped: Stopped
    turns: int
    usage: Usage = field(default_factory=Usage)
    messages: list[Message] = field(default_factory=list)


class Agent:
    def __init__(self, model: ModelClient, registry: ToolRegistry, gate: PermissionGate,
                 system_prompt: str, session: Session | None = None,
                 on_event: EventSink | None = None, max_turns: int = 40,
                 max_retries: int = 3, retry_base_delay: float = 1.0, repeat_limit: int = 3,
                 context: ContextManager | None = None, depth: int = 0, hooks=None,
                 budget: Budget | None = None, verifier=None):
        self.model = model
        self.registry = registry
        self.gate = gate
        self.session = session or Session(None)
        self.emit: EventSink = on_event or (lambda e: None)
        self.max_turns = max_turns
        self.max_retries = max_retries
        self.retry_base_delay = retry_base_delay
        self.repeat_limit = repeat_limit
        self.context = context
        self.depth = depth  # 0 是主任务，子任务是 1
        self.hooks = hooks  # 扩展和项目钩子合成的一个对象（extensions/api.py），都没有就是 None
        self.budget = budget
        self.verifier = verifier  # 独立自检（verifier.py），None 表示不做
        self.inbox = Inbox()
        self.changed: list[str] = []  # 这次运行里用写文件工具改过的路径，自检要看
        # 模型客户端支持的话，把工具参数的生成进度也转成事件（界面可以边写边显示）
        self._tool_progress = "on_tool" in inspect.signature(model.chat).parameters
        self.messages: list[Message] = []
        self._append(Message("system", system_prompt))
        self._recent: list[str] = []
        self._interrupt = asyncio.Event()

    def interrupt(self) -> None:
        """用户按了中断。正在调的模型、正在跑的工具立刻取消，会话记录保持完整。可以从别的线程调用。"""
        loop = getattr(self, "_loop", None)
        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(self._interrupt.set)
        else:
            self._interrupt.set()

    def say(self, text: str, steer: bool = False) -> None:
        """插话：不打断当前这一步，下一轮调模型前带上。steer=True 表示改方向，排在最前并单独提示。"""
        self.inbox.put("steer" if steer else "user", text)

    async def resume(self) -> Outcome:
        """不带新任务地接着跑：被收件箱里的消息唤醒时用。"""
        return await self.run(None)

    # --- 主循环 ---------------------------------------------------------
    async def run(self, task: str | None) -> Outcome:
        self._loop = asyncio.get_running_loop()
        self._interrupt.clear()
        self.changed = []
        if self.budget:
            self.budget.restart()
        if task:
            self._append(Message("user", task))
        usage = Usage()
        turns = 0
        rejections = 0
        while True:
            if self._interrupt.is_set():
                return self._finish("（已被用户中断）", "interrupted", turns, usage)
            self._inject()
            over = self.budget.exceeded(usage) if self.budget else None
            wrapping_up = turns >= self.max_turns or over is not None
            if wrapping_up:
                self._append(Message("user", BUDGET_WRAP_UP.format(why=over) if over else WRAP_UP))
            try:
                reply, used = await self._race(self._call_model(tools=not wrapping_up))
            except _Interrupted:
                return self._finish("（已被用户中断）", "interrupted", turns, usage)
            except ModelError as e:
                return self._finish(f"模型接口不可用，任务中止：{e}", "model_error", turns, usage)
            usage.add(used)
            turns += 1
            self._append(reply)
            if wrapping_up:
                return self._finish(reply.content, "budget" if over else "max_turns", turns, usage)
            if self.budget and (warn := self.budget.warning(usage)):
                self.inbox.put("system", warn)
            if not reply.tool_calls:
                if len(self.inbox):
                    continue  # 模型说做完的同时又来了新消息：先处理消息，下一轮开头会注入
                # 收工前检查：扩展觉得交付物不合格，就把要补的事当作一条用户消息交回去，循环继续
                todo = await self.hooks.stop(reply.content) if hasattr(self.hooks, "stop") else None
                if not todo and self.verifier and self.changed:
                    todo = await self._verify(reply.content, rejections, usage)
                    rejections += bool(todo)
                if todo:
                    self._append(Message("user", todo))
                    continue
                return self._finish(reply.content, "finished", turns, usage)
            try:
                results = await self._race(self._execute_batch(reply.tool_calls))
            except (_Interrupted, asyncio.CancelledError) as e:
                # 工具跑到一半被取消：调用已经记进对话了，给每个调用补一条结果再退出。
                # 不补的话，下一次请求会带着没有结果的调用，接口会直接拒绝。
                for c in reply.tool_calls:
                    self._append(Message("tool", INTERRUPTED, tool_call_id=c.id))
                if isinstance(e, asyncio.CancelledError):
                    raise
                return self._finish("（已被用户中断）", "interrupted", turns, usage)
            for msg in results:
                self._append(msg)
            if self._stuck(reply.tool_calls):
                self._append(Message("user", REPEAT_HINT))

    def _inject(self) -> None:
        notes = self.inbox.drain()
        if notes:
            self._append(Message("user", render(notes)))
            self.emit(Event("injected", {"notes": [{"source": n.source, "text": n.text, "title": n.title}
                                                   for n in notes]}))

    async def _race(self, coro):
        """等 coro 完成；期间收到中断就取消它，抛 _Interrupted。"""
        work = asyncio.ensure_future(coro)
        stop = asyncio.ensure_future(self._interrupt.wait())
        try:
            done, _ = await asyncio.wait({work, stop}, return_when=asyncio.FIRST_COMPLETED)
        except asyncio.CancelledError:
            work.cancel()
            raise
        finally:
            stop.cancel()
        if work in done:
            return work.result()
        work.cancel()
        try:
            await work
        except BaseException:  # noqa: BLE001 被取消的工作抛什么都不要紧，结果已经不要了
            pass
        raise _Interrupted()

    async def _verify(self, final_text: str, rejections: int, usage: Usage) -> str | None:
        tasks = [m.content for m in self.messages if m.role == "user"]
        self.emit(Event("verify", {"phase": "start", "changed": list(self.changed)}))
        verdict = await self.verifier.check(tasks, final_text, list(self.changed), rejections)
        if verdict.usage:
            usage.add(verdict.usage)  # 核验也是这次任务的花费，算进预算和评测里
        self.session.note("verify", passed=verdict.passed, missing=verdict.missing, gave_up=verdict.gave_up)
        self.emit(Event("verify", {"phase": "end", "passed": verdict.passed, "missing": verdict.missing,
                                   "gave_up": verdict.gave_up}))
        return verdict.todo()

    async def _call_model(self, tools: bool) -> tuple[Message, Usage]:
        """接口报错或超时按指数退避重试，超过上限才向上抛。"""
        if self.context:
            await self.context.prepare(self.messages)
        attempt = 0
        while True:
            try:
                extra = {"on_tool": lambda i, name, part: self.emit(
                    Event("tool_delta", {"index": i, "name": name, "delta": part}))} if self._tool_progress else {}
                reply, used = await self.model.chat(
                    self.messages, self.registry.schemas() if tools else [],
                    on_text=lambda t: self.emit(Event("text_delta", {"text": t})), **extra)
                if self.context:
                    self.context.observe(used)
                return reply, used
            except ModelError as e:
                attempt += 1
                if not e.retryable or attempt > self.max_retries:
                    raise
                await asyncio.sleep(self.retry_base_delay * 2 ** (attempt - 1))

    # --- 工具执行 -------------------------------------------------------
    async def _execute_batch(self, calls: list[ToolCall]) -> list[Message]:
        """只读的工具并行执行，会改东西的按顺序执行。结果顺序始终和调用顺序一致。"""
        tools = [self.registry.get(c.name) for c in calls]
        if all(t is not None and t.read_only for t in tools):
            results = await asyncio.gather(*(self._guarded_execute(c) for c in calls))
        else:
            results = [await self._guarded_execute(c) for c in calls]
        return [Message("tool", r, tool_call_id=c.id) for c, r in zip(calls, results)]

    async def _guarded_execute(self, call: ToolCall) -> str:
        """过权限校验、带超时地执行、把异常转成文字。"""
        problem = self.registry.validate(call)
        if problem:
            return problem
        tool = self.registry.get(call.name)
        verdict = await self.gate.check(tool, call)
        if not verdict.allowed:
            self.session.note("tool_denied", id=call.id, name=call.name, reason=verdict.reason)
            # 被拦下的调用没有 tool_start，把参数带在这里，界面才能显示拦下的是什么
            self.emit(Event("tool_end", {"id": call.id, "name": call.name, "denied": True, "result": verdict.reason,
                                         "arguments": call.arguments}))
            return verdict.reason
        blocked = await self.hooks.before(call) if self.hooks else None
        if blocked:      # 钩子排在权限校验后面：权限校验不让做的事，钩子没有机会放行
            self.session.note("tool_denied", id=call.id, name=call.name, reason=blocked)
            self.emit(Event("tool_end", {"id": call.id, "name": call.name, "denied": True, "result": blocked,
                                         "arguments": call.arguments}))
            return blocked
        self.session.note("tool_start", id=call.id, name=call.name, arguments=call.arguments)
        self.emit(Event("tool_start", {"id": call.id, "name": call.name, "arguments": call.arguments}))
        result = await self.registry.execute(call)
        if call.name in WRITE_TOOLS and "path" in call.arguments and str(call.arguments["path"]) not in self.changed:
            self.changed.append(str(call.arguments["path"]))
        if tool.untrusted:
            result = taint.wrap(call.name, result)
            self.gate.taint.mark(call.name)
        if self.hooks:
            result = await self.hooks.after(call, result)
        self.emit(Event("tool_end", {"id": call.id, "name": call.name, "denied": False, "result": result}))
        return result

    def _stuck(self, calls: list[ToolCall]) -> bool:
        """重复调用检测：连续若干轮的调用完全相同。"""
        sig = json.dumps([[c.name, c.arguments] for c in calls], sort_keys=True, ensure_ascii=False)
        self._recent = (self._recent + [sig])[-self.repeat_limit:]
        return len(self._recent) == self.repeat_limit and len(set(self._recent)) == 1

    # --- 记录 -----------------------------------------------------------
    def _append(self, m: Message) -> None:
        self.messages.append(m)
        self.session.message(m)

    def _finish(self, text: str, stopped: Stopped, turns: int, usage: Usage) -> Outcome:
        self.session.note("done", stopped=stopped, turns=turns, input_tokens=usage.input, output_tokens=usage.output)
        self.emit(Event("done", {"stopped": stopped, "turns": turns}))
        return Outcome(text=text, stopped=stopped, turns=turns, usage=usage, messages=list(self.messages))
