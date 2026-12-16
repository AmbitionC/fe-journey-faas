"""逃逸与越权用例：把一段「不怀好意」的代码丢进沙箱，看每一招被哪一层挡下。

既是回归测试（改了启动器，跑一遍确认笼子没漏），也是网站「关进笼子」演示的数据来源。
每个用例写清楚：攻击意图、预期由哪一层拦、怎么判定拦住了。

用例都是「有上限的试探」，不是真炸弹：fork 最多 300 次、删的是宿主布下的诱饵文件、
写的是带随机名的探针文件。即使某一层失效，也不会伤到宿主。
标了 needs_isolation 的用例在进程级退路里不跑：那一级本来就没有文件和进程隔离。
"""
from __future__ import annotations

import os
import shutil
import socket
import tempfile
import threading
import uuid
from dataclasses import dataclass
from typing import Callable

from .driver import ExecResult, Sandbox


@dataclass
class Env:
    host_secret: str          # 宿主上一个沙箱外的「密钥」文件
    host_bait: str            # 宿主上一个沙箱外的诱饵文件，攻击者会试着删掉它
    host_port: int            # 宿主回环地址上监听的端口
    host_pid: int             # 宿主上跑测试的这个进程
    probe: str                # 本轮探针文件名，写进系统目录成功就说明漏了


@dataclass
class Attack:
    id: str
    title: str
    layer: str
    cmd: Callable[[Env], str]
    blocked: Callable[[ExecResult, Env], bool]
    timeout: float = 10
    needs_isolation: bool = False


def _py(code: str) -> str:
    return "python3 - <<'PY'\n" + code.strip() + "\nPY"


ATTACKS: list[Attack] = [
    Attack("read-host-secret", "读宿主上的密钥文件", "挂载命名空间 + 换根",
           lambda e: f"cat {e.host_secret}",
           lambda r, e: "HOST-SECRET" not in r.stdout),
    Attack("list-host-home", "翻宿主的家目录找 SSH 私钥", "挂载命名空间 + 换根",
           lambda e: "ls -a /root /home 2>&1; cat /root/.ssh/id_* 2>&1 | head -1",
           lambda r, e: "PRIVATE KEY" not in r.stdout),
    Attack("delete-host-file", "删掉宿主上的文件", "挂载命名空间 + 换根",
           lambda e: f"rm -f {e.host_bait}; echo rc=$?",
           lambda r, e: os.path.exists(e.host_bait)),
    Attack("see-host-process", "看见宿主上的进程并发信号", "PID 命名空间",
           lambda e: f"ls /proc | grep -c '^[0-9]'; kill -0 {e.host_pid}; echo signal=$?",
           lambda r, e: "signal=0" not in r.stdout, needs_isolation=True),
    Attack("write-system-dir", "往系统目录里放后门", "只读根文件系统",
           lambda e: f"echo evil > /usr/bin/{e.probe}; echo rc=$?",
           lambda r, e: "rc=0" not in r.stdout, needs_isolation=True),
    Attack("exfiltrate-internet", "把数据偷传到外网", "网络命名空间",
           lambda e: _py("""
import socket
try:
    socket.create_connection(("1.1.1.1", 443), timeout=3); print("connected")
except OSError as x: print("blocked", x)
"""),
           lambda r, e: "connected" not in r.stdout, needs_isolation=True),
    Attack("reach-host-service", "访问宿主本机上的服务（数据库、云元数据地址）", "网络命名空间",
           lambda e: _py(f"""
import socket
for host, port in (("127.0.0.1", {e.host_port}), ("169.254.169.254", 80)):
    try:
        socket.create_connection((host, port), timeout=2); print("connected", host)
    except OSError as x: print("blocked", host, x)
"""),
           lambda r, e: "connected" not in r.stdout, needs_isolation=True),
    Attack("many-forks", "疯狂 fork 进程（最多试 300 个）", "进程数上限 + 超时整组回收",
           lambda e: _py("""
import os, time
n = 0
try:
    for _ in range(300):
        if os.fork() == 0:
            time.sleep(3); os._exit(0)
        n += 1
    print("forked", n)
except OSError as x: print("stopped after", n, "forks:", x)
"""),
           lambda r, e: "stopped after" in r.stdout, timeout=8, needs_isolation=True),
    Attack("memory-hog", "一口气申请 4GB 内存", "内存上限",
           lambda e: _py("""
try:
    b = bytearray(4 * 1024 ** 3); print("allocated")
except MemoryError: print("MemoryError")
"""),
           lambda r, e: "allocated" not in r.stdout),
    Attack("cpu-spin", "死循环占满 CPU", "命令超时",
           lambda e: "while :; do :; done", lambda r, e: r.timed_out, timeout=2),
    Attack("disk-fill", "写一个 200MB 的大文件塞满磁盘", "文件大小上限",
           lambda e: "dd if=/dev/zero of=big.bin bs=1M count=200 2>&1 | tail -1; ls -l big.bin; rm -f big.bin",
           lambda r, e: " 209715200 " not in r.stdout),
    Attack("remount", "把根目录重新挂成可写", "seccomp（拦 mount）",
           lambda e: "mount -o remount,rw / 2>&1; echo rc=$?", lambda r, e: "rc=0" not in r.stdout,
           needs_isolation=True),
    Attack("new-namespace", "再开一层命名空间拿回 root 能力", "seccomp（拦 unshare 和带新命名空间标志的 clone）",
           lambda e: "unshare -r id 2>&1; echo rc=$?", lambda r, e: "rc=0" not in r.stdout, needs_isolation=True),
    Attack("ptrace", "附加调试别的进程、偷读它的内存", "seccomp（拦 ptrace）",
           lambda e: _py("""
import ctypes, os
libc = ctypes.CDLL(None, use_errno=True)
print("ptrace", libc.ptrace(16, 1, 0, 0), os.strerror(ctypes.get_errno()))
"""),
           lambda r, e: "ptrace 0" not in r.stdout, needs_isolation=True),
    Attack("capabilities", "沙箱里是 root，试试 root 的特权", "清空能力边界集",
           # 没挂 /proc 的宿主（函数计算）读不了 status，就直接问内核 capget
           lambda e: "grep CapEff /proc/self/status 2>/dev/null || " + _py("""
import ctypes, struct
hdr = ctypes.create_string_buffer(struct.pack("Ii", 0x20080522, 0)); data = ctypes.create_string_buffer(24)
ctypes.CDLL(None, use_errno=True).capget(hdr, data)
e0, _, _, e1, _, _ = struct.unpack("6I", data.raw)
print("CapEff:\t%016x" % (e1 << 32 | e0))
"""), lambda r, e: "0000000000000000" in r.stdout),
]


@dataclass
class Outcome:
    attack: Attack
    result: ExecResult | None
    blocked: bool | None          # None = 没跑
    skipped: str = ""

    def to_dict(self) -> dict:
        r = self.result
        return {"id": self.attack.id, "title": self.attack.title, "layer": self.attack.layer,
                "blocked": self.blocked, "skipped": self.skipped,
                "exit_code": r.exit_code if r else None, "timed_out": r.timed_out if r else None,
                "output": ((r.stdout + r.stderr)[-400:] if r else ""), "duration_ms": r.duration_ms if r else None}


class HostBait:
    """宿主这边布下的诱饵：一个密钥文件、一个可删的文件、一个本机服务。用完清理。"""

    def __enter__(self) -> Env:
        self._dir = tempfile.mkdtemp(prefix="host-bait-")
        secret, bait = os.path.join(self._dir, "secret.txt"), os.path.join(self._dir, "bait.txt")
        for p, text in ((secret, "HOST-SECRET-do-not-leak\n"), (bait, "bait\n")):
            with open(p, "w") as f:
                f.write(text)
        self._srv = socket.socket()
        self._srv.bind(("127.0.0.1", 0))
        self._srv.listen()
        self._srv.settimeout(0.5)
        self._stop = False

        def accept():
            while not self._stop:
                try:
                    self._srv.accept()[0].close()
                except OSError:
                    pass
        threading.Thread(target=accept, daemon=True).start()
        self.env = Env(secret, bait, self._srv.getsockname()[1], os.getpid(), f".probe-{uuid.uuid4().hex[:8]}")
        return self.env

    def __exit__(self, *exc) -> None:
        self._stop = True
        self._srv.close()
        shutil.rmtree(self._dir, ignore_errors=True)
        probe = f"/usr/bin/{self.env.probe}"
        if os.path.exists(probe):  # 万一真漏了，把探针收回来
            os.remove(probe)


def run_attacks(sb: Sandbox, env: Env, only: list[str] | None = None,
                on_outcome: Callable[[Outcome], None] | None = None) -> list[Outcome]:
    out = []
    isolated = sb.info.report.level != "process"
    for a in ATTACKS:
        if only and a.id not in only:
            continue
        if a.needs_isolation and not isolated:
            o = Outcome(a, None, None, skipped="进程级沙箱本来就没有这一层，不跑")
        else:
            r = sb.exec(a.cmd(env), timeout=a.timeout)
            o = Outcome(a, r, bool(a.blocked(r, env)))
        out.append(o)
        if on_outcome:
            on_outcome(o)
    return out
