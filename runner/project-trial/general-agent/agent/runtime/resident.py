"""常驻运行：Agent 收工后不退出，休眠在收件箱上，来了消息就被唤醒接着干。

能把它叫醒的四种消息，最后都变成收件箱（kernel/inbox.py）里的一条：
- 闹钟：Agent 自己用 set_alarm 定的，「20 分钟后再看一眼 CI」。存在磁盘上，进程重启也不丢，
  重启时已经过点的立刻响，并注明是错过的
- 后台任务：run_in_background 起的长命令（装依赖、跑全量测试、起开发服务器），结束时带着退出码和输出末尾回来
- 外部事件：post_event，网页工作台的 /api/event、Webhook、或者你自己的脚本都可以调
- 文件变化：watch 盯住的文件被别人改了（比如你在编辑器里改了 Agent 正要改的文件）

一个 Agent 同一时间只跑一个任务；跑任务的时候来的消息照样进收件箱，由执行循环在下一轮开头注入，
不需要等这一轮任务结束。
"""
from __future__ import annotations

import asyncio
import itertools
import json
import os
import signal
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Callable

from ..tools.registry import tool, truncate
from ..types import Tool

JOB_TAIL = 1500       # 后台任务结束时，交回给模型的输出末尾字数
MAX_ALARM_MINUTES = 7 * 24 * 60
POLL = 0.5            # 闹钟和文件变化的检查间隔（秒）


@dataclass
class Alarm:
    id: int
    due: float  # 时间戳
    note: str


class AlarmStore:
    """闹钟存成一个 JSON 文件。path 为 None 时只放在内存里（测试、线上试用）。"""

    def __init__(self, path: Path | None):
        self.path = path
        self.alarms: list[Alarm] = []
        if path and path.is_file():
            self.alarms = [Alarm(**a) for a in json.loads(path.read_text(encoding="utf-8"))]
        self._ids = itertools.count(max((a.id for a in self.alarms), default=0) + 1)

    def _save(self) -> None:
        if self.path:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps([asdict(a) for a in self.alarms], ensure_ascii=False), encoding="utf-8")

    def add(self, due: float, note: str) -> Alarm:
        alarm = Alarm(next(self._ids), due, note)
        self.alarms.append(alarm)
        self._save()
        return alarm

    def cancel(self, alarm_id: int) -> bool:
        before = len(self.alarms)
        self.alarms = [a for a in self.alarms if a.id != alarm_id]
        self._save()
        return len(self.alarms) < before

    def pop_due(self, now: float) -> list[Alarm]:
        due = [a for a in self.alarms if a.due <= now]
        if due:
            self.alarms = [a for a in self.alarms if a.due > now]
            self._save()
        return due


@dataclass
class Job:
    id: int
    command: str
    log: Path
    started: float
    proc: asyncio.subprocess.Process | None = None
    returncode: int | None = None


class Resident:
    def __init__(self, agent, state_dir: Path | None = None, clock: Callable[[], float] = time.time,
                 on_outcome: Callable | None = None):
        self.agent = agent
        self.inbox = agent.inbox
        self.clock = clock
        self.state_dir = state_dir
        self.alarms = AlarmStore(state_dir / "alarms.json" if state_dir else None)
        self.jobs: dict[int, Job] = {}
        self._job_ids = itertools.count(1)
        self._job_dir = state_dir / "jobs" if state_dir else None
        self._watch: dict[Path, float | None] = {}
        self._ticker: asyncio.Task | None = None
        self._waiters: set[asyncio.Task] = set()
        self.on_outcome = on_outcome
        self.started_at = clock()

    # --- 能把 Agent 叫醒的几种消息 ---------------------------------------
    def post_event(self, source: str, text: str) -> None:
        self.inbox.put("event", text, title=source)

    def watch(self, path: str | Path) -> None:
        p = Path(path).resolve()
        self._watch[p] = p.stat().st_mtime if p.exists() else None

    def _check_watch(self) -> None:
        for p, seen in list(self._watch.items()):
            now = p.stat().st_mtime if p.exists() else None
            if now != seen:
                self._watch[p] = now
                what = "被删除了" if now is None else "被创建了" if seen is None else "被改动了"
                self.inbox.put("event", f"{p} {what}。如果你正打算改它，先重新读一遍。", title="文件变化")

    def _check_alarms(self) -> None:
        for a in self.alarms.pop_due(self.clock()):
            late = self.clock() - a.due
            title = f"#{a.id}" + (f"，错过了 {late / 60:.0f} 分钟" if late > 60 else "")
            self.inbox.put("alarm", a.note, title=title)

    def on_idle(self, seconds: float, fn: Callable[[], "Awaitable[object]"]) -> None:
        """空闲满 seconds 秒（没在干活、收件箱也空着）时跑一次 fn，例如整理记忆。
        跑过之后要等下一次干完活、再空闲够时间才会再跑。"""
        self._idle = (seconds, fn)
        self.mark_busy()

    def mark_busy(self) -> None:
        self._idle_since = self.clock()
        self._idle_done = False

    async def _check_idle(self) -> None:
        idle = getattr(self, "_idle", None)
        if not idle or self._idle_done or len(self.inbox) or getattr(self.agent, "running", False):
            return
        if self.clock() - self._idle_since >= idle[0]:
            self._idle_done = True
            try:
                await idle[1]()
            except Exception as e:  # 空闲时的杂活失败不能影响常驻
                self.inbox.put("system", f"空闲时的整理没有完成：{type(e).__name__}: {e}")

    async def _tick(self) -> None:
        while True:
            self._check_alarms()
            self._check_watch()
            await self._check_idle()
            await asyncio.sleep(POLL)

    # --- 后台任务 -------------------------------------------------------
    async def start_job(self, command: str) -> Job:
        job = Job(next(self._job_ids), command, Path(), self.clock())
        if self._job_dir:
            self._job_dir.mkdir(parents=True, exist_ok=True)
            job.log = self._job_dir / f"{int(self.started_at)}-{job.id}.log"
        else:
            import tempfile
            job.log = Path(tempfile.mkstemp(prefix=f"job-{job.id}-", suffix=".log")[1])
        out = open(job.log, "wb")
        job.proc = await asyncio.create_subprocess_shell(
            command, cwd=self.agent.gate.ws.root, stdin=asyncio.subprocess.DEVNULL,
            stdout=out, stderr=asyncio.subprocess.STDOUT, start_new_session=True)
        out.close()
        self.jobs[job.id] = job
        waiter = asyncio.create_task(self._wait_job(job))
        self._waiters.add(waiter)
        waiter.add_done_callback(self._waiters.discard)
        return job

    async def _wait_job(self, job: Job) -> None:
        job.returncode = await job.proc.wait()
        minutes = (self.clock() - job.started) / 60
        self.inbox.put("job", f"`{job.command}` 结束，退出码 {job.returncode}，用时 {minutes:.1f} 分钟。"
                              f"输出末尾：\n{self.tail(job)}", title=f"#{job.id}")

    def tail(self, job: Job, chars: int = JOB_TAIL) -> str:
        text = job.log.read_text(encoding="utf-8", errors="replace") if job.log.exists() else ""
        return text[-chars:].strip() or "（没有输出）"

    def stop_job(self, job: Job) -> None:
        if job.proc and job.returncode is None:
            try:
                os.killpg(job.proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass

    # --- 给模型的工具 ---------------------------------------------------
    def tools(self) -> list[Tool]:
        resident = self

        @tool()
        async def set_alarm(minutes: float, note: str) -> str:
            """定一个闹钟：到点时你会被叫醒，并收到 note 这句话。

            用于需要过一段时间再回来看的事：等 CI 跑完、等部署生效、隔一阵检查日志。
            不要用它来等后台命令，后台命令结束时会自动叫醒你。

            Args:
                minutes: 多少分钟后响，可以带小数
                note: 到点时提醒自己做什么，写清楚，那时你可能已经忘了上下文
            """
            if not 0 < minutes <= MAX_ALARM_MINUTES:
                return f"minutes 要在 0 到 {MAX_ALARM_MINUTES} 之间。"
            a = resident.alarms.add(resident.clock() + minutes * 60, note)
            due = time.strftime("%m-%d %H:%M", time.localtime(a.due))
            return f"闹钟 #{a.id} 已定在 {due}。现在可以先收工，到点会叫醒你。"

        @tool()
        async def cancel_alarm(alarm_id: int) -> str:
            """取消一个还没响的闹钟。

            Args:
                alarm_id: 闹钟编号
            """
            return f"闹钟 #{alarm_id} 已取消。" if resident.alarms.cancel(alarm_id) else f"没有编号为 {alarm_id} 的闹钟。"

        @tool()
        async def run_in_background(command: str) -> str:
            """在后台执行一条命令，立刻返回任务编号，不等它结束。命令结束时你会被叫醒并收到退出码和输出末尾。

            用于耗时长的命令：安装依赖、跑全量测试、起开发服务器。几秒钟能跑完的命令直接用 run_command。

            Args:
                command: 要执行的命令
            """
            job = await resident.start_job(command)
            return f"后台任务 #{job.id} 已启动。结束时会通知你；想看中途输出用 job_output。"

        @tool(read_only=True)
        async def job_output(job_id: int) -> str:
            """查看一个后台任务目前为止的输出末尾和状态。

            Args:
                job_id: 任务编号
            """
            job = resident.jobs.get(job_id)
            if job is None:
                return f"没有编号为 {job_id} 的后台任务。"
            state = "还在运行" if job.returncode is None else f"已结束，退出码 {job.returncode}"
            return f"#{job.id} `{job.command}` {state}\n{truncate(resident.tail(job, 6000), 6000)}"

        @tool()
        async def stop_job(job_id: int) -> str:
            """结束一个还在运行的后台任务。

            Args:
                job_id: 任务编号
            """
            job = resident.jobs.get(job_id)
            if job is None:
                return f"没有编号为 {job_id} 的后台任务。"
            resident.stop_job(job)
            return f"已向后台任务 #{job_id} 发出结束信号。"

        return [set_alarm, cancel_alarm, run_in_background, job_output, stop_job]

    def install(self) -> "Resident":
        for t in self.tools():
            self.agent.registry.register(t)
        # 自己的闹钟随便定、随便取消，不用每次问
        from ..kernel.permission import Rule
        self.agent.gate.project_rules += [Rule(n, "*", "allow") for n in ("set_alarm", "cancel_alarm", "stop_job")]
        return self

    # --- 生命周期 -------------------------------------------------------
    def start(self) -> None:
        if self._ticker is None:
            self._ticker = asyncio.create_task(self._tick())

    async def serve(self, until: Callable[[], bool] = lambda: False) -> None:
        """休眠—唤醒循环：收件箱有消息就让 Agent 接着干，干完继续休眠。until() 为真时退出。"""
        self.start()
        while not until():
            await self.inbox.wait()
            if not len(self.inbox):
                continue
            outcome = await self.agent.resume()
            self.mark_busy()
            if self.on_outcome:
                self.on_outcome(outcome)

    def pending(self) -> bool:
        """还有没响的闹钟或没结束的后台任务。"""
        return bool(self.alarms.alarms) or any(j.returncode is None for j in self.jobs.values())

    async def close(self) -> None:
        if self._ticker:
            self._ticker.cancel()
        for job in self.jobs.values():
            self.stop_job(job)
        for w in list(self._waiters):
            w.cancel()
