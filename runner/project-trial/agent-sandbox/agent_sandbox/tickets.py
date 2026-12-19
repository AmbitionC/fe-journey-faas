"""能力票据：Agent 每领一个沙箱，先说清这次任务要什么，控制面签一张短期票据。

基座的出站策略是「每个沙箱一份静态配置」：建沙箱时写死，谁来用都一样。
票据把它变成跟着任务走的授权：
- hosts：这次能连哪些域名（精确域名，或 *.example.com 这种后缀）
- credentials：哪些域名由宿主代理替它带上凭证。沙箱里只看得到凭证的名字，看不到值
- max_runtime_s：沙箱最多活多久，到点控制面直接收回
- expires_at：票据本身的过期时间，过期的票据代理一律不认

签名用 HMAC-SHA256，密钥只在控制面。票据里没有密钥、没有凭证值，被沙箱里的代码看到也没关系，
改了一个字签名就对不上。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
import uuid
from dataclasses import asdict, dataclass, field


class TicketError(ValueError):
    pass


@dataclass
class Ticket:
    task: str
    hosts: list[str] = field(default_factory=list)
    credentials: dict[str, str] = field(default_factory=dict)  # 域名 -> 凭证名（值在控制面的保险箱里）
    max_runtime_s: float = 600
    expires_at: float = 0
    ticket_id: str = ""

    def allows(self, host: str) -> bool:
        host = host.lower().rstrip(".")
        for pat in self.hosts:
            pat = pat.lower().rstrip(".")
            if pat.startswith("*."):
                if host.endswith(pat[1:]) and host != pat[2:]:
                    return True
            elif host == pat:
                return True
        return False

    def expired(self, now: float | None = None) -> bool:
        return (now or time.time()) >= self.expires_at


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


class TicketAuthority:
    """控制面里签票、验票的那一方。"""

    def __init__(self, key: bytes | None = None):
        self.key = key or os.urandom(32)

    def issue(self, task: str, hosts: list[str] | None = None, credentials: dict[str, str] | None = None,
              max_runtime_s: float = 600, ttl_s: float = 900) -> str:
        for h in hosts or []:
            if h in ("*", "*.") or not h.strip("*."):
                raise TicketError("不签「全部放行」的票：至少写到具体的一级域名")
        creds = dict(credentials or {})
        for h in creds:
            if h not in (hosts or []):
                raise TicketError(f"凭证只能给票里放行的域名：{h}")
        t = Ticket(task=task, hosts=list(hosts or []), credentials=creds, max_runtime_s=max_runtime_s,
                   expires_at=time.time() + ttl_s, ticket_id="tk-" + uuid.uuid4().hex[:12])
        body = _b64(json.dumps(asdict(t), ensure_ascii=False, sort_keys=True).encode())
        return body + "." + _b64(hmac.new(self.key, body.encode(), hashlib.sha256).digest())

    def verify(self, token: str) -> Ticket:
        try:
            body, sig = token.split(".")
        except ValueError:
            raise TicketError("票据格式不对") from None
        good = _b64(hmac.new(self.key, body.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(sig, good):
            raise TicketError("签名对不上：票据被改过，或者不是这个控制面签的")
        t = Ticket(**json.loads(_unb64(body)))
        if t.expired():
            raise TicketError("票据已过期")
        return t
