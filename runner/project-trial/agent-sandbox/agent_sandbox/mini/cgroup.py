"""cgroups：给整个沙箱（而不是单个进程）设总量上限。

rlimit 是「每个进程」的上限，而且对宿主 root 启动的进程，进程数上限会被内核豁免；
cgroup 管的是「这一组进程加起来」：总进程数（pids）、总内存（memory）。
它要求宿主上有可写的 cgroup 目录（root，或者 systemd 委派给当前用户的子树），
写不了就如实退回 rlimit，并在隔离报告里写明。

v2（统一层级）和 v1（每个控制器一棵树）都支持：老机器、容器里常见 v1。
"""
from __future__ import annotations

import os
import signal
import time

ROOT = "/sys/fs/cgroup"
BASE = "agent-sandbox"


def _write(path: str, value: str) -> None:
    with open(path, "w") as f:
        f.write(value)


class Cgroup:
    def __init__(self, name: str, pids_max: int, memory_bytes: int):
        self.dirs: list[str] = []
        self.mode = ""
        self.reason = ""
        try:
            if os.path.exists(f"{ROOT}/cgroup.controllers"):
                self._v2(name, pids_max, memory_bytes)
            elif os.path.isdir(f"{ROOT}/pids"):
                self._v1(name, pids_max, memory_bytes)
            else:
                self.reason = "宿主没有挂载 cgroup"
        except OSError as e:
            self.remove()
            self.reason = f"cgroup 目录不可写（{e.strerror}）"

    @property
    def active(self) -> bool:
        return bool(self.dirs)

    def _v2(self, name, pids_max, memory_bytes) -> None:
        parent = os.environ.get("AGENT_SANDBOX_CGROUP") or f"{ROOT}/{BASE}"
        if not os.path.isdir(parent):
            os.mkdir(parent)
            # 只有上一级在 subtree_control 里打开了控制器，下一级才有对应的文件
            _write(f"{os.path.dirname(parent)}/cgroup.subtree_control", "+pids +memory")
        _write(f"{parent}/cgroup.subtree_control", "+pids +memory")
        d = f"{parent}/{name}"
        os.mkdir(d)
        self.dirs, self.mode = [d], "v2"
        _write(f"{d}/pids.max", str(pids_max))
        _write(f"{d}/memory.max", str(memory_bytes))
        _write(f"{d}/memory.swap.max", "0") if os.path.exists(f"{d}/memory.swap.max") else None

    def _v1(self, name, pids_max, memory_bytes) -> None:
        self.mode = "v1"
        for ctl, files in (("pids", {"pids.max": pids_max}), ("memory", {"memory.limit_in_bytes": memory_bytes})):
            base = f"{ROOT}/{ctl}"
            if not os.path.isdir(base):
                continue
            os.makedirs(f"{base}/{BASE}", exist_ok=True)
            d = f"{base}/{BASE}/{name}"
            os.mkdir(d)
            self.dirs.append(d)
            for k, v in files.items():
                _write(f"{d}/{k}", str(v))

    def add(self, pid: int) -> None:
        for d in self.dirs:
            _write(f"{d}/cgroup.procs", str(pid))

    def pids_current(self) -> int | None:
        for d in self.dirs:
            if os.path.exists(f"{d}/pids.current"):
                return int(open(f"{d}/pids.current").read())
        return None

    def remove(self) -> None:
        for d in self.dirs:
            if os.path.exists(f"{d}/cgroup.kill"):
                try:
                    _write(f"{d}/cgroup.kill", "1")
                except OSError:
                    pass
            for _ in range(50):  # 组里还有进程时 rmdir 会失败，先杀干净
                try:
                    pids = [int(p) for p in open(f"{d}/cgroup.procs").read().split()]
                except OSError:
                    break
                if not pids:
                    break
                for p in pids:
                    try:
                        os.kill(p, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                time.sleep(0.02)
            try:
                os.rmdir(d)
            except OSError:
                pass
        self.dirs = []
