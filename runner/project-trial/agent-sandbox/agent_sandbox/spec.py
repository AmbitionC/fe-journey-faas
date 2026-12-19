"""申请一个沙箱时要说清楚的东西，以及沙箱实际给到了什么。

规格（SandboxSpec）是调用方的「要」，隔离报告（IsolationReport）是驱动的「给」。
两者分开写，是因为同一份规格在不同机器上能兑现的程度不一样：
有的机器能开命名空间，有的不能；有的能写 cgroup，有的只能退到 rlimit。
驱动必须如实报告，不能让调用方以为自己在笼子里、其实笼门开着。
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field


@dataclass
class Limits:
    timeout_s: float = 30        # 单条命令的墙钟时间上限，超时整组杀掉
    memory_mb: int = 512         # 单进程地址空间上限（RLIMIT_AS）
    max_procs: int = 64          # 进程数上限，挡 fork 炸弹
    cpu_s: int = 60              # 单进程 CPU 时间上限
    file_mb: int = 64            # 单个文件最大体积（RLIMIT_FSIZE），挡写满磁盘
    open_files: int = 256        # 最多同时打开的文件数
    tmp_mb: int = 64             # /tmp 内存盘大小


@dataclass
class SandboxSpec:
    workspace: str | None = None  # 宿主上的目录，挂到沙箱 /workspace；不给就建一个临时目录
    limits: Limits = field(default_factory=Limits)
    network: str = "none"         # none：只有回环；ticket：只有回环，出站经宿主代理按票据放行
    egress_socket: str | None = None  # network=ticket 时，宿主上出站代理的 Unix 套接字
    env: dict[str, str] = field(default_factory=dict)
    hostname: str = "sandbox"


@dataclass
class IsolationReport:
    driver: str
    level: str                                   # namespaces / process
    layers: dict[str, str] = field(default_factory=dict)  # 每一层：生效 / 未生效的原因
    notes: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)

    def summary(self) -> str:
        on = [k for k, v in self.layers.items() if v == "on"]
        off = [f"{k}（{v}）" if not v.startswith("无") else k for k, v in self.layers.items() if v != "on"]
        s = f"{self.driver} · 隔离级别 {self.level} · 生效：{'、'.join(on) or '无'}"
        if off:
            s += f" · 未生效：{'、'.join(off)}"
        return s
