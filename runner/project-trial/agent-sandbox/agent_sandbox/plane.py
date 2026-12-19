"""控制面：凭票领沙箱。

    authority = TicketAuthority()
    plane = ControlPlane(authority, vault={"model-key": "Bearer sk-..."})
    token = authority.issue("分析销量", hosts=["pypi.org", "*.pythonhosted.org"], max_runtime_s=300)
    with plane.open(token) as lease:
        lease.sandbox.exec("pip download requests")
        print(lease.audit)        # 每一次出站：放行还是拒绝、为什么

一张票对应一个代理、一份审计。从这个沙箱分叉出来的孩子共用同一个代理，所以权限跟着任务走，
不会因为分叉变大。到了 max_runtime_s，控制面把这张票下的沙箱全部收回。
"""
from __future__ import annotations

import dataclasses
import os
import shutil
import tempfile
import threading

from .driver import NotSupported, Sandbox, SandboxDriver, get_driver
from .egress import EgressProxy
from .spec import SandboxSpec
from .tickets import Ticket, TicketAuthority


class Lease:
    def __init__(self, plane: "ControlPlane", ticket: Ticket, proxy: EgressProxy, sandbox: Sandbox, tmp: str):
        self.plane, self.ticket, self.proxy, self.sandbox, self._tmp = plane, ticket, proxy, sandbox, tmp
        self.sandboxes: list[Sandbox] = [sandbox]
        self.revoked = False
        self._timer = threading.Timer(ticket.max_runtime_s, self._expire)
        self._timer.daemon = True
        self._timer.start()

    @property
    def audit(self) -> list[dict]:
        return list(self.proxy.audit)

    def fork(self, sb: Sandbox | None = None) -> Sandbox:
        kid = (sb or self.sandbox).fork()
        self.sandboxes.append(kid)
        return kid

    def _expire(self) -> None:
        self.revoked = True
        self.proxy._log(method="-", host="", port=0, decision="revoke", reason="到了票据的最长运行时间，收回沙箱")
        self.close()

    def close(self) -> None:
        self._timer.cancel()
        for sb in self.sandboxes:
            try:
                sb.close()
            except Exception:
                pass
        self.proxy.stop()
        shutil.rmtree(self._tmp, ignore_errors=True)

    def __enter__(self) -> "Lease":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


class ControlPlane:
    def __init__(self, authority: TicketAuthority, vault: dict[str, str] | None = None,
                 driver: SandboxDriver | str = "mini", **proxy_kw):
        self.authority, self.vault = authority, dict(vault or {})
        self.driver = get_driver(driver) if isinstance(driver, str) else driver
        self.proxy_kw = proxy_kw  # 测试里换解析器和连接器

    def open(self, token: str, spec: SandboxSpec | None = None) -> Lease:
        ticket = self.authority.verify(token)  # 签名不对、过期，直接抛 TicketError
        if self.driver.name != "mini":
            raise NotSupported(f"票据出站目前只在 mini 上实现；{self.driver.name} 用它自己的静态出站策略")
        tmp = tempfile.mkdtemp(prefix="sandbox-egress-")
        os.chmod(tmp, 0o755)
        proxy = EgressProxy(ticket, os.path.join(tmp, "egress.sock"), vault=self.vault, **self.proxy_kw).start()
        spec = dataclasses.replace(spec or SandboxSpec(), network="ticket", egress_socket=proxy.sock_path)
        try:
            sb = self.driver.create(spec)
        except BaseException:
            proxy.stop()
            shutil.rmtree(tmp, ignore_errors=True)
            raise
        sb.info.extra["ticket"] = ticket.ticket_id
        return Lease(self, ticket, proxy, sb, tmp)
