"""统一驱动接口：一个 SandboxDriver，多个实现。

上层（Agent、MCP 工具、基准台）只认这里的接口，不关心底下是手写的 mini、
阿里的 OpenSandbox 还是腾讯的 CubeSandbox。换后端 = 换驱动名，业务代码不动。
"""
from __future__ import annotations

import abc
import base64
from dataclasses import dataclass, field
from typing import Callable

from .spec import IsolationReport, SandboxSpec

OutputCallback = Callable[[str, str], None]  # (stdout|stderr, 文本片段)


class SandboxError(RuntimeError):
    pass


class NotSupported(SandboxError):
    pass


@dataclass
class ExecResult:
    exit_code: int
    stdout: str = ""
    stderr: str = ""
    timed_out: bool = False
    truncated: bool = False
    duration_ms: float = 0.0
    error: str | None = None

    @property
    def ok(self) -> bool:
        return self.exit_code == 0 and not self.timed_out


@dataclass
class SandboxInfo:
    id: str
    driver: str
    created_ms: float              # 从申请到执行守护报到用了多久（冷启动）
    report: IsolationReport
    extra: dict = field(default_factory=dict)


class Sandbox(abc.ABC):
    info: SandboxInfo

    @abc.abstractmethod
    def exec(self, cmd: str | list[str], timeout: float | None = None,
             on_output: OutputCallback | None = None, env: dict[str, str] | None = None) -> ExecResult: ...

    @abc.abstractmethod
    def write_file(self, path: str, data: bytes | str) -> None: ...

    @abc.abstractmethod
    def read_file(self, path: str) -> bytes: ...

    @abc.abstractmethod
    def list_dir(self, path: str = ".") -> list[dict]: ...

    @abc.abstractmethod
    def close(self) -> None: ...

    # 分叉树要用的能力：opensandbox、cube 支持；不支持的后端明确报错，不静默假装
    def snapshot(self) -> str:
        raise NotSupported(f"{self.info.driver} 后端还不支持快照")

    def fork(self) -> "Sandbox":
        raise NotSupported(f"{self.info.driver} 后端还不支持分叉")

    def __enter__(self) -> "Sandbox":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    @staticmethod
    def _b64(data: bytes | str) -> str:
        return base64.b64encode(data.encode() if isinstance(data, str) else data).decode()


class SandboxDriver(abc.ABC):
    name: str = ""

    @abc.abstractmethod
    def create(self, spec: SandboxSpec | None = None) -> Sandbox: ...

    def capabilities(self) -> dict:
        return {"snapshot": False, "fork": False, "pause": False}

    def restore(self, snapshot_id: str, spec: SandboxSpec | None = None) -> Sandbox:
        """从快照起一个新沙箱：分叉树的回滚靠它。"""
        raise NotSupported(f"{self.name} 后端还不支持从快照恢复")


def list_drivers() -> list[str]:
    return ["mini", "process", "opensandbox", "cube"]


def get_driver(name: str, **kwargs) -> SandboxDriver:
    if name == "mini":
        from .mini.driver import MiniDriver
        return MiniDriver(**kwargs)
    if name == "process":
        from .mini.driver import ProcessDriver
        return ProcessDriver(**kwargs)
    if name == "opensandbox":
        from .backends.opensandbox import OpenSandboxDriver
        return OpenSandboxDriver(**kwargs)
    if name == "cube":
        from .backends.cube import CubeDriver
        return CubeDriver(**kwargs)
    raise SandboxError(f"没有叫 {name} 的驱动，可选：{'、'.join(list_drivers())}")
