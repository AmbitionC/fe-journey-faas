"""在容器里执行命令：项目目录挂进去，默认断网、限内存和进程数。

权限校验是「做之前拦一下」，容器是「做了也出不去」：命令只看得到项目目录，连不上网，
挂了也只是容器挂。比在线试用那套远程沙箱（sandbox.py）轻：不用部署服务，本机有 Docker 就行。

和 LocalExecutor 实现同一个接口（tools/coding/shell.py 的 Executor），换执行后端工具和内核都不用改。
容器里写出的文件属主和你一致（--user），不会冒出一堆 root 的文件。
"""
from __future__ import annotations

import asyncio
import os
import uuid

from ..coding.workspace import Workspace


class DockerExecutor:
    def __init__(self, image: str, network: str = "none", memory: str = "2g", pids: int = 512,
                 docker: str = "docker"):
        self.image, self.network, self.memory, self.pids, self.docker = image, network, memory, pids, docker

    def argv(self, ws: Workspace, command: str, name: str) -> list[str]:
        user = [f"--user={os.getuid()}:{os.getgid()}"] if hasattr(os, "getuid") else []
        return [self.docker, "run", "--rm", "--name", name, f"--network={self.network}",
                f"--memory={self.memory}", f"--pids-limit={self.pids}", *user,
                "-v", f"{ws.root}:/work", "-w", "/work", "-e", "HOME=/tmp",
                self.image, "sh", "-c", command]

    async def run(self, ws: Workspace, command: str, timeout: int) -> tuple[str, str]:
        name = f"agent-{uuid.uuid4().hex[:12]}"
        try:
            proc = await asyncio.create_subprocess_exec(
                *self.argv(ws, command, name), stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        except FileNotFoundError:
            return "执行失败", f"找不到 {self.docker} 命令：本机没装 Docker，或者不在 PATH 里。"
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout)
            status = f"退出码 {proc.returncode}"
            if proc.returncode == 125:
                status += "（Docker 自己报错，多半是镜像不存在或 Docker 没启动）"
            return status, out.decode(errors="replace")
        except (asyncio.TimeoutError, asyncio.CancelledError) as e:
            # 杀本地的 docker 客户端进程不够，容器会接着跑；要按名字杀容器
            kill = await asyncio.create_subprocess_exec(self.docker, "kill", name, stdout=asyncio.subprocess.DEVNULL,
                                                        stderr=asyncio.subprocess.DEVNULL)
            await kill.wait()
            proc.kill()
            if isinstance(e, asyncio.CancelledError):
                raise
            return f"超过 {timeout} 秒未结束，已停掉容器", ""
