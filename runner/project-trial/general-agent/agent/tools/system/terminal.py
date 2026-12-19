"""持久终端：一个一直开着的 shell，cd、export、激活虚拟环境在下一条命令里还在。

run_command 每次都新开一个进程，干净、好控制，但真实的开发流程常常是有状态的：
先 cd 进子项目、source 一下虚拟环境、export 几个变量，然后才跑测试。每次都要把这些拼进一条命令，
模型很容易漏掉一步。持久终端让它像人一样一条一条敲。

做法：起一个 bash，每条命令后面跟一行打印「结束标记、退出码、当前目录」的语句，读到标记就算这条结束。
三条边界：
- 命令的标准输入接到 /dev/null：shell 的标准输入是我们写命令用的管道，被命令读走就乱了。
- 每条命令结束后看一眼当前目录，跑到项目目录外面了就拉回来，并告诉模型。
- 超时就把整个进程组杀掉、重开一个，告诉模型之前的目录和环境变量没了。
权限照样按 run_command 的规则逐段判定（kernel/permission.py 把它当作执行命令的工具）。
"""
from __future__ import annotations

import asyncio
import os
import signal
import uuid
from pathlib import Path

from ...types import Tool
from ..coding.workspace import Workspace
from ..registry import tool, truncate


class ShellSession:
    def __init__(self, root: Path):
        self.root = Path(root).resolve()
        self.proc: asyncio.subprocess.Process | None = None
        self.cwd = self.root
        self._lock = asyncio.Lock()

    async def _start(self) -> None:
        self.proc = await asyncio.create_subprocess_exec(
            "bash", "--noprofile", "--norc", cwd=self.root,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
            start_new_session=True, env={**os.environ, "PS1": "", "TERM": "dumb"})
        self.cwd = self.root

    def _kill(self) -> None:
        if self.proc and self.proc.returncode is None:
            try:
                os.killpg(self.proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.proc = None

    async def run(self, command: str, timeout: float) -> tuple[str, str]:
        async with self._lock:
            if self.proc is None or self.proc.returncode is not None:
                await self._start()
            marker = f"__AGENT_DONE_{uuid.uuid4().hex}__"
            script = f"{{\n{command}\n}} < /dev/null\nprintf '\\n{marker} %s %s\\n' \"$?\" \"$PWD\"\n"
            self.proc.stdin.write(script.encode())
            await self.proc.stdin.drain()
            lines: list[str] = []
            try:
                code, where = await asyncio.wait_for(self._read_until(marker, lines), timeout)
            except asyncio.TimeoutError:
                self._kill()
                return (f"超过 {timeout:g} 秒未结束，终端已重开（之前的目录和环境变量都没了），下面是终止前的输出",
                        "".join(lines))
            except asyncio.CancelledError:
                self._kill()
                raise
            out = "".join(lines)
            if out.endswith("\n"):
                out = out[:-1]  # 结束标记前面那个换行是我们加的
            status = f"退出码 {code}"
            here = Path(where)
            if here != self.root and self.root not in here.parents:
                self.proc.stdin.write(f"cd {self._quote(self.root)}\n".encode())
                await self.proc.stdin.drain()
                status += f"；命令把目录切到了项目外面（{where}），已切回项目目录"
                here = self.root
            self.cwd = here
            return status, out

    async def _read_until(self, marker: str, lines: list[str]) -> tuple[str, str]:
        assert self.proc and self.proc.stdout
        while True:
            raw = await self.proc.stdout.readline()
            if not raw:
                raise asyncio.TimeoutError  # shell 自己退出了（比如命令里有 exit），按重开处理
            line = raw.decode(errors="replace")
            if line.startswith(marker):
                _, code, where = line.rstrip("\n").split(" ", 2)
                return code, where
            lines.append(line)

    @staticmethod
    def _quote(p: Path) -> str:
        return "'" + str(p).replace("'", "'\\''") + "'"

    async def close(self) -> None:
        self._kill()


def terminal_tools(ws: Workspace, default_timeout: int = 120) -> tuple[list[Tool], ShellSession]:
    session = ShellSession(ws.root)

    @tool()
    async def terminal(command: str, timeout: int = default_timeout) -> str:
        """在一个一直开着的终端里执行命令。和 run_command 的区别：cd、export、source 激活的虚拟环境，
        在下一条命令里还在。适合要先进子目录、先激活环境再干活的场景；一次性的命令用 run_command 更干净。
        命令不能等待键盘输入。终端不能离开项目目录，离开了会被拉回来。

        Args:
            command: 要执行的命令
            timeout: 超时秒数；超时后终端会重开，之前的目录和环境变量都会丢
        """
        status, text = await session.run(command, timeout)
        where = "." if session.cwd == ws.root else str(session.cwd.relative_to(ws.root))
        text = text.strip()
        return f"[{status}；当前目录 {where}]\n{truncate(text, 8000) if text else '（没有输出）'}"

    @tool()
    async def terminal_reset() -> str:
        """关掉持久终端重新开一个：回到项目目录，环境变量恢复默认。终端状态乱了时用。"""
        await session.close()
        return "终端已重开，当前目录回到项目根目录。"

    return [terminal, terminal_reset], session
