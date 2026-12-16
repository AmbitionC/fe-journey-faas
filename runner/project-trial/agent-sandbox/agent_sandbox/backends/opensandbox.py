"""OpenSandbox 驱动：沙箱跑在 OpenSandbox 服务管的 Docker 容器里。

    pip install 'agent-sandbox[opensandbox]'
    opensandbox-server --config sandbox.toml        # 默认 localhost:8080，要配 api_key

环境变量：OPENSANDBOX_URL（默认 localhost:8080）、OPENSANDBOX_API_KEY、OPENSANDBOX_IMAGE（默认 python:3.12-slim）、
OPENSANDBOX_EGRESS_MODE（服务端出站模式，默认 dns；实测 dns 模式拦不住直连 IP，要禁网就把服务端改成 dns+nft）。

和 mini 的区别：隔离由 Docker（runc）提供，出站网络由 OpenSandbox 的出站代理按策略放行；
快照是服务端 docker commit，只存文件系统不存内存，所以「分叉」出来的孩子进程是重新起的。
"""
from __future__ import annotations

import os
import posixpath
import time
import uuid
from datetime import timedelta

from ..driver import ExecResult, NotSupported, Sandbox, SandboxDriver, SandboxError, SandboxInfo
from ..spec import IsolationReport, SandboxSpec

try:
    from opensandbox import SandboxSync
    from opensandbox.config import ConnectionConfigSync
    from opensandbox.models.execd import RunCommandOpts
    from opensandbox.models.filesystem import DirectoryListEntry
    from opensandbox.models.sandboxes import NetworkPolicy
    from opensandbox.sync.manager import SandboxManagerSync
except ImportError:  # 没装可选依赖
    SandboxSync = None

WORKDIR = "/workspace"
OUTPUT_CAP = 1 << 20


def _ms(t: float) -> float:
    return round((time.monotonic() - t) * 1000, 1)


class OpenSandboxSandbox(Sandbox):
    def __init__(self, driver: "OpenSandboxDriver", raw, spec: SandboxSpec, created_ms: float, parent: str | None):
        self._d, self._raw, self.spec = driver, raw, spec
        self._closed = False
        self.info = SandboxInfo(id=raw.id, driver="opensandbox", created_ms=created_ms, report=driver.report(spec),
                                extra={"image": driver.image, **({"forked_from": parent} if parent else {})})

    def _path(self, p: str) -> str:
        return p if p.startswith("/") else posixpath.join(WORKDIR, p)

    def exec(self, cmd, timeout=None, on_output=None, env=None) -> ExecResult:
        if isinstance(cmd, list):
            import shlex
            cmd = shlex.join(cmd)
        timeout = timeout or self.spec.limits.timeout_s
        t = time.monotonic()
        # 用 coreutils 的 timeout 包一层：到点整组 KILL，退出码 137/124，和 mini 的语义对齐
        wrapped = f"timeout -s KILL {int(max(1, timeout))} sh -c {_q(cmd)}"
        try:
            r = self._raw.commands.run(wrapped, opts=RunCommandOpts(working_directory=WORKDIR, envs=env or None,
                                                                    timeout=timedelta(seconds=timeout + 10)))
        except Exception as e:  # SDK 把网络、服务端错误都抛成异常
            return ExecResult(exit_code=-1, error=f"{type(e).__name__}: {e}", duration_ms=_ms(t))
        out = "".join(m.text for m in r.logs.stdout)
        err = "".join(m.text for m in r.logs.stderr)
        code = r.exit_code if r.exit_code is not None else -1
        # timeout 命令把信号发给整个进程组，自己也会被 KILL：执行守护报的是 -1 和「signal: killed」
        killed = code in (-1, 124, 137) and r.error is not None and "killed" in " ".join(r.error.traceback or [])
        timed_out = (killed or code in (124, 137)) and (time.monotonic() - t) >= timeout * 0.95
        if killed:
            code = 137
        truncated = len(out) > OUTPUT_CAP or len(err) > OUTPUT_CAP
        res = ExecResult(exit_code=code, stdout=out[:OUTPUT_CAP], stderr=err[:OUTPUT_CAP], timed_out=timed_out,
                         truncated=truncated, duration_ms=_ms(t))
        if on_output:
            res.stdout and on_output("stdout", res.stdout)
            res.stderr and on_output("stderr", res.stderr)
        return res

    def write_file(self, path, data) -> None:
        self._raw.files.write_file(self._path(path), data, mode=644)

    def read_file(self, path) -> bytes:
        return self._raw.files.read_bytes(self._path(path))

    def list_dir(self, path=".") -> list[dict]:
        base = self._path(path)
        rows = self._raw.files.list_directory(DirectoryListEntry(path=base, depth=1))
        return [{"name": posixpath.basename(e.path), "type": "dir" if (e.entry_type or "").startswith("dir") else "file",
                 "size": getattr(e, "size", 0)} for e in rows if e.path.rstrip("/") != base.rstrip("/")]

    def snapshot(self) -> str:
        """服务端 docker commit，状态从 Creating 变成 Ready 才能拿来起孩子。"""
        snap = self._raw.create_snapshot(name=f"fork-{uuid.uuid4().hex[:8]}")
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            s = self._d.manager.get_snapshot(snap.id)
            state = (s.status.state or "").lower()
            if state == "ready":
                self._d.snapshots.append(snap.id)
                return snap.id
            if state in ("failed", "error"):
                raise SandboxError(f"快照失败：{s.status.message}")
            time.sleep(0.2)
        raise SandboxError("快照两分钟没做完")

    def fork(self) -> "OpenSandboxSandbox":
        return self._d.create(self.spec, snapshot_id=self.snapshot(), parent=self.info.id)

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._raw.kill()
        finally:
            self._raw.close()


def _q(s: str) -> str:
    return "'" + s.replace("'", "'\\''") + "'"


class OpenSandboxDriver(SandboxDriver):
    name = "opensandbox"

    def __init__(self, url: str | None = None, api_key: str | None = None, image: str | None = None,
                 egress: bool | None = None):
        if SandboxSync is None:
            raise SandboxError("没装 OpenSandbox SDK：pip install 'agent-sandbox[opensandbox]'")
        self.url = url or os.environ.get("OPENSANDBOX_URL", "localhost:8080")
        self.image = image or os.environ.get("OPENSANDBOX_IMAGE", "python:3.12-slim")
        # 出站策略要服务端起出站代理边车；有的机器（没有 IPv6 的容器里）起不来，可以关掉，报告里会写明
        self.egress = egress if egress is not None else os.environ.get("OPENSANDBOX_EGRESS", "1") != "0"
        # 服务端 [egress] mode：默认 dns 只拦域名解析；dns+nft 再加 nftables 规则按 IP 丢包。驱动问不到服务端配置，靠这个变量告诉它
        self.egress_mode = os.environ.get("OPENSANDBOX_EGRESS_MODE", "dns")
        self.cfg = ConnectionConfigSync(domain=self.url, api_key=api_key or os.environ.get("OPENSANDBOX_API_KEY"),
                                        request_timeout=timedelta(seconds=60))
        self.manager = SandboxManagerSync.create(connection_config=self.cfg)
        self.snapshots: list[str] = []

    def capabilities(self) -> dict:
        return {"snapshot": True, "fork": True, "pause": True}

    def report(self, spec: SandboxSpec) -> IsolationReport:
        net = spec.network == "none"
        r = IsolationReport("opensandbox", "container", {
            "PID / 挂载 / 网络命名空间": "on",
            "cgroup 资源上限": "on",
            "去掉危险能力": "on",
            "禁止提权": "on",
            "seccomp": "on",
            "出站策略": ("on" if self.egress_mode != "dns" else "只管域名：直连 IP 和云元数据地址照样连得上")
                        if (net and self.egress) else ("未开：出站代理被关掉了" if net else "无（这个沙箱允许联网）"),
            "独立内核": "无（和宿主共享内核）",
        })
        r.notes.append(f"服务 {self.url}，镜像 {self.image}；隔离由 Docker 运行时提供，seccomp 用 Docker 默认规则")
        r.notes.append("要硬件级隔离，服务端把运行时换成 Kata / Firecracker，接口不变")
        return r

    def create(self, spec: SandboxSpec | None = None, snapshot_id: str | None = None,
               parent: str | None = None) -> OpenSandboxSandbox:
        spec = spec or SandboxSpec()
        if spec.workspace:
            raise NotSupported("opensandbox 驱动不挂宿主目录（服务端要把路径加进白名单），用 write_file 传文件")
        kw = dict(connection_config=self.cfg, entrypoint=["sleep", "infinity"],
                  timeout=timedelta(minutes=30), ready_timeout=timedelta(seconds=120),
                  env=spec.env or None,
                  resource={"cpu": "1", "memory": f"{spec.limits.memory_mb}Mi"})
        if spec.network == "none" and self.egress:
            kw["network_policy"] = NetworkPolicy(default_action="deny", egress=[])
        t = time.monotonic()
        try:
            raw = SandboxSync.create(snapshot_id=snapshot_id, **kw) if snapshot_id else SandboxSync.create(self.image, **kw)
        except Exception as e:
            raise SandboxError(f"OpenSandbox 创建失败：{e}") from e
        created = _ms(t)
        sb = OpenSandboxSandbox(self, raw, spec, created, parent)
        if not snapshot_id:
            raw.commands.run(f"mkdir -p {WORKDIR}")  # 工作目录还不存在，不能用它当 cwd
        return sb

    def cleanup(self) -> None:
        for sid in self.snapshots:
            try:
                self.manager.delete_snapshot(sid)
            except Exception:
                pass
        self.snapshots.clear()
