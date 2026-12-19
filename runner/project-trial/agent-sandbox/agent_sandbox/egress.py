"""宿主上的出站代理：沙箱唯一的出口，按票据放行，每一次连接都记审计。

沙箱里没有网卡，执行守护把回环上 3128 口收到的字节原样转进这里的 Unix 套接字。
所以规则写在宿主这边，沙箱里的代码绕不过、也改不了。

挡住的几类：
- 票里没写的域名
- 直接连 IP（包括云元数据 169.254.169.254）：票只按域名放行，IP 一律不认
- DNS 重绑定：放行的域名解析到内网、回环、链路本地地址，照样拒；而且连的就是刚才检查过的那个 IP，
  不会检查一次、连接时再解析一次（那正是重绑定钻的空子）
- 票据过期

凭证不进沙箱：票里写了「api.example.com 用凭证 model-key」，沙箱里的代码用 http:// 访问它，
代理在宿主这边升级成 HTTPS 并带上 Authorization 头。沙箱里只看得到凭证的名字。
走 HTTPS 隧道（CONNECT）的请求代理看不到内容，也就带不了凭证，审计里会写明。
"""
from __future__ import annotations

import ipaddress
import json
import os
import socket
import ssl
import threading
import time
from typing import Callable

from .tickets import Ticket

HEAD_CAP = 64 * 1024
Resolver = Callable[[str], list[str]]
Connector = Callable[[str, str, int, bool], socket.socket]  # (域名, IP, 端口, 是否 TLS)


def system_resolver(host: str) -> list[str]:
    return sorted({ai[4][0] for ai in socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)})


def tcp_connector(host: str, ip: str, port: int, tls: bool) -> socket.socket:
    s = socket.create_connection((ip, port), timeout=15)
    if tls:
        s = ssl.create_default_context().wrap_socket(s, server_hostname=host)
    s.settimeout(None)
    return s


def _is_ip(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        return False


def _internal(ip: str) -> bool:
    a = ipaddress.ip_address(ip)
    return a.is_private or a.is_loopback or a.is_link_local or a.is_reserved or a.is_multicast or a.is_unspecified


def _pipe(a: socket.socket, b: socket.socket) -> None:
    try:
        while True:
            data = a.recv(65536)
            if not data:
                break
            b.sendall(data)
    except OSError:
        pass
    finally:
        try:
            b.shutdown(socket.SHUT_WR)
        except OSError:
            pass


class EgressProxy:
    def __init__(self, ticket: Ticket, sock_path: str, vault: dict[str, str] | None = None,
                 resolver: Resolver = system_resolver, connector: Connector = tcp_connector,
                 block_internal: bool = True, audit_path: str | None = None):
        self.ticket, self.sock_path, self.vault = ticket, sock_path, dict(vault or {})
        self.resolver, self.connector, self.block_internal = resolver, connector, block_internal
        self.audit: list[dict] = []
        self.audit_path = audit_path
        self._lock = threading.Lock()
        self._srv: socket.socket | None = None

    # —— 生命周期 ——
    def start(self) -> "EgressProxy":
        if os.path.exists(self.sock_path):
            os.unlink(self.sock_path)
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(self.sock_path)
        os.chmod(self.sock_path, 0o666)  # 沙箱可能以 nobody 身份跑；能连上不等于能出去，放行看票
        srv.listen(64)
        self._srv = srv
        threading.Thread(target=self._serve, daemon=True).start()
        return self

    def stop(self) -> None:
        if self._srv:
            try:
                self._srv.close()
            finally:
                self._srv = None
                try:
                    os.unlink(self.sock_path)
                except OSError:
                    pass

    def _serve(self) -> None:
        while self._srv:
            try:
                c, _ = self._srv.accept()
            except OSError:
                break
            threading.Thread(target=self._handle, args=(c,), daemon=True).start()

    # —— 审计 ——
    def _log(self, **e) -> dict:
        e = {"ts": round(time.time(), 3), "ticket": self.ticket.ticket_id, "task": self.ticket.task, **e}
        with self._lock:
            self.audit.append(e)
            if self.audit_path:
                with open(self.audit_path, "a") as f:
                    f.write(json.dumps(e, ensure_ascii=False) + "\n")
        return e

    # —— 判定：放不放、连哪个 IP ——
    def decide(self, host: str, port: int) -> tuple[str | None, str]:
        """返回 (要连的 IP, 原因)；IP 为 None 表示拒绝。"""
        if self.ticket.expired():
            return None, "票据已过期"
        if _is_ip(host):
            return None, "票据只按域名放行，不许直接连 IP"
        if not self.ticket.allows(host):
            return None, "票据里没有这个域名"
        if port not in (80, 443):
            return None, f"只放行 80 和 443 端口（请求的是 {port}）"
        try:
            ips = self.resolver(host)
        except OSError as e:
            return None, f"解析失败：{e}"
        if not ips:
            return None, "解析不到地址"
        if self.block_internal:
            bad = [ip for ip in ips if _internal(ip)]
            if bad:
                return None, f"域名解析到了内网或本机地址 {bad[0]}（可能是 DNS 重绑定）"
        return ips[0], "票据放行"

    def _deny(self, c: socket.socket, reason: str) -> None:
        body = f"出站被拒：{reason}\n".encode()
        c.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nX-Sandbox-Egress: denied\r\n"
                  + f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)

    def _handle(self, c: socket.socket) -> None:
        try:
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = c.recv(4096)
                if not chunk:
                    return
                buf += chunk
                if len(buf) > HEAD_CAP:
                    self._deny(c, "请求头太长")
                    return
            head, rest = buf.split(b"\r\n\r\n", 1)
            lines = head.decode("latin-1").split("\r\n")
            method, target, version = (lines[0].split(" ") + ["", "", ""])[:3]
            if method == "CONNECT":
                self._tunnel(c, target)
            elif target.startswith("http://"):
                self._forward(c, method, target, version, lines[1:], rest)
            else:
                self._log(method=method, host="", port=0, decision="deny", reason="只支持代理形式的请求")
                self._deny(c, "只支持代理形式的请求（设好 HTTP_PROXY 再访问）")
        except Exception as e:  # 单个连接出错不能把代理带崩
            self._log(method="?", host="", port=0, decision="error", reason=f"{type(e).__name__}: {e}")
        finally:
            c.close()

    def _tunnel(self, c: socket.socket, target: str) -> None:
        host, _, port_s = target.rpartition(":")
        host, port = host.strip("[]"), int(port_s or 443)
        ip, why = self.decide(host, port)
        cred = self.ticket.credentials.get(host)
        if ip is None:
            self._log(method="CONNECT", host=host, port=port, decision="deny", reason=why)
            self._deny(c, why)
            return
        up = self.connector(host, ip, port, False)
        note = "HTTPS 隧道看不到内容，没带凭证；要代理带凭证请用 http:// 访问" if cred else ""
        self._log(method="CONNECT", host=host, port=port, ip=ip, decision="allow", reason=why, note=note)
        c.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        self._splice(c, up)

    def _forward(self, c: socket.socket, method: str, target: str, version: str, headers: list[str],
                 rest: bytes) -> None:
        hostport, _, path = target[len("http://"):].partition("/")
        host, _, port_s = hostport.rpartition(":") if ":" in hostport else (hostport, "", "")
        cred = self.ticket.credentials.get(host)
        # 带凭证的域名：沙箱里写 http://，宿主这边升级成 HTTPS 再带上凭证
        tls = bool(cred)
        port = int(port_s) if port_s else (443 if tls else 80)
        if tls and port == 80:
            port = 443
        ip, why = self.decide(host, port)
        if ip is None:
            self._log(method=method, host=host, port=port, decision="deny", reason=why)
            self._deny(c, why)
            return
        if cred and cred not in self.vault:
            why = f"保险箱里没有凭证 {cred}"
            self._log(method=method, host=host, port=port, decision="deny", reason=why)
            self._deny(c, why)
            return
        keep = [h for h in headers if h.split(":", 1)[0].strip().lower()
                not in ("proxy-connection", "proxy-authorization", "connection", "authorization", "host")]
        out = [f"{method} /{path} {version or 'HTTP/1.1'}", f"Host: {host}", *keep, "Connection: close"]
        if cred:
            out.append(f"Authorization: {self.vault[cred]}")
        up = self.connector(host, ip, port, tls)
        self._log(method=method, host=host, port=port, ip=ip, decision="allow", reason=why,
                  credential=cred or None, path="/" + path.split("?")[0][:200])
        up.sendall(("\r\n".join(out) + "\r\n\r\n").encode("latin-1") + rest)
        self._splice(c, up)

    @staticmethod
    def _splice(c: socket.socket, up: socket.socket) -> None:
        t = threading.Thread(target=_pipe, args=(c, up), daemon=True)
        t.start()
        _pipe(up, c)
        t.join(timeout=5)
        up.close()
