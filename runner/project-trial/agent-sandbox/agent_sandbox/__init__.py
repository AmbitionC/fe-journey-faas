"""可分叉的 Agent 沙箱。

    from agent_sandbox import SandboxSpec, get_driver
    with get_driver("mini").create(SandboxSpec()) as sb:
        print(sb.exec("uname -a").stdout)
"""
from .driver import ExecResult, Sandbox, SandboxDriver, SandboxError, get_driver, list_drivers
from .forktree import ForkTree
from .plane import ControlPlane
from .spec import IsolationReport, Limits, SandboxSpec
from .tickets import TicketAuthority

__all__ = ["ControlPlane", "ExecResult", "ForkTree", "TicketAuthority", "IsolationReport", "Limits", "Sandbox", "SandboxDriver", "SandboxError", "SandboxSpec",
           "get_driver", "list_drivers"]
