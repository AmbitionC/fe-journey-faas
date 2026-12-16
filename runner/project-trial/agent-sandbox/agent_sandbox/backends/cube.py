"""CubeSandbox 驱动：每个沙箱是一台 KVM MicroVM，有自己的内核。

CubeSandbox 对外是 E2B 兼容接口，所以直接用 E2B 的 SDK，只把地址指向自己起的 Cube：

    pip install 'agent-sandbox[cube]'
    export CUBE_API_URL=http://127.0.0.1:3000  CUBE_TEMPLATE_ID=<模板 id>  [CUBE_API_KEY=...]

Cube 只能装在有 /dev/kvm 的 x86_64 Linux 上（裸金属、开了嵌套虚拟化的云主机、GitHub 的 Linux runner）。
"""
from __future__ import annotations

import os
import posixpath
import time

from ..driver import ExecResult, NotSupported, Sandbox, SandboxDriver, SandboxError, SandboxInfo
from ..spec import IsolationReport, SandboxSpec

try:
    from e2b import Sandbox as E2BSandbox
    from e2b.exceptions import TimeoutException as E2BTimeout
    from e2b.sandbox.commands.command_handle import CommandExitException
except ImportError:
    E2BSandbox = None

WORKDIR = "/workspace"
OUTPUT_CAP = 1 << 20


def _ms(t: float) -> float:
    return round((time.monotonic() - t) * 1000, 1)


class CubeSandbox(Sandbox):
    def __init__(self, driver: "CubeDriver", raw, spec: SandboxSpec, created_ms: float, parent: str | None):
        self._d, self._raw, self.spec = driver, raw, spec
        self._closed = False
        self.info = SandboxInfo(id=raw.sandbox_id, driver="cube", created_ms=created_ms, report=driver.report(spec),
                                extra={"template": driver.template, **({"forked_from": parent} if parent else {})})

    def _path(self, p: str) -> str:
        return p if p.startswith("/") else posixpath.join(WORKDIR, p)

    def exec(self, cmd, timeout=None, on_output=None, env=None) -> ExecResult:
        if isinstance(cmd, list):
            import shlex
            cmd = shlex.join(cmd)
        timeout = timeout or self.spec.limits.timeout_s
        t = time.monotonic()
        try:
            r = self._raw.commands.run(cmd, cwd=WORKDIR, envs=env or None, timeout=timeout,
                                       on_stdout=(lambda s: on_output("stdout", s)) if on_output else None,
                                       on_stderr=(lambda s: on_output("stderr", s)) if on_output else None)
            code, out, err, timed_out = r.exit_code, r.stdout, r.stderr, False
        except CommandExitException as e:
            code, out, err, timed_out = e.exit_code, e.stdout or "", e.stderr or "", False
        except E2BTimeout as e:
            code, out, err, timed_out = 137, "", str(e), True
        except Exception as e:
            return ExecResult(exit_code=-1, error=f"{type(e).__name__}: {e}", duration_ms=_ms(t))
        return ExecResult(exit_code=code, stdout=out[:OUTPUT_CAP], stderr=err[:OUTPUT_CAP], timed_out=timed_out,
                          truncated=len(out) > OUTPUT_CAP or len(err) > OUTPUT_CAP, duration_ms=_ms(t))

    def write_file(self, path, data) -> None:
        self._raw.files.write(self._path(path), data)

    def read_file(self, path) -> bytes:
        return bytes(self._raw.files.read(self._path(path), format="bytes"))

    def list_dir(self, path=".") -> list[dict]:
        return [{"name": e.name, "type": "dir" if str(e.type).lower().endswith("dir") else "file",
                 "size": getattr(e, "size", 0)} for e in self._raw.files.list(self._path(path), depth=1)]

    def fork(self) -> "CubeSandbox":
        """E2B 的 fork：原沙箱原地打一个带内存的快照（短暂暂停后继续跑），再从快照起新沙箱。"""
        waited = 0.0
        while True:
            t = time.monotonic()
            try:
                kid = self._raw.fork(count=1, timeout=1800)[0]
            except Exception as e:
                raise NotSupported(f"这版 Cube 不支持 fork：{e}") from e
            if not isinstance(kid, Exception):
                break
            # 和 create 一样：上一台刚关的虚拟机配额是异步回收的
            if "no more resource" in str(kid) and waited < self._d.resource_wait_s:
                time.sleep(1)
                waited += 1 + (time.monotonic() - t)
                continue
            raise SandboxError(f"分叉失败：{kid}")
        return CubeSandbox(self._d, kid, self.spec, _ms(t), self.info.id)

    def snapshot(self) -> str:
        try:
            return self._raw.create_snapshot().snapshot_id
        except Exception as e:
            raise NotSupported(f"这版 Cube 不支持快照：{e}") from e

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            self._raw.kill()


class CubeDriver(SandboxDriver):
    name = "cube"
    fork_cooldown_s = 15

    def __init__(self, url: str | None = None, api_key: str | None = None, template: str | None = None,
                 resource_wait_s: float = 30):
        self.resource_wait_s = resource_wait_s
        if E2BSandbox is None:
            raise SandboxError("没装 E2B SDK：pip install 'agent-sandbox[cube]'")
        self.url = url or os.environ.get("CUBE_API_URL") or os.environ.get("E2B_API_URL")
        self.template = template or os.environ.get("CUBE_TEMPLATE_ID")
        if not self.url or not self.template:
            raise SandboxError("Cube 没配好：要设 CUBE_API_URL 和 CUBE_TEMPLATE_ID（先在装了 Cube 的机器上建模板）")
        self.api_key = api_key or os.environ.get("CUBE_API_KEY") or os.environ.get("E2B_API_KEY") or "e2b_000000"
        # E2B SDK 从环境变量取控制面地址；沙箱自己的地址走 Cube 的 cube.app 域名和本机证书（SSL_CERT_FILE）
        os.environ["E2B_API_URL"] = self.url

    def capabilities(self) -> dict:
        return {"snapshot": True, "fork": True, "pause": True}

    def report(self, spec: SandboxSpec) -> IsolationReport:
        net = spec.network == "none"
        r = IsolationReport("cube", "microvm", {
            "独立内核（KVM 虚拟机）": "on",
            "虚拟机里的进程、文件、网络": "on",
            "CPU / 内存上限": "on",
            "出站网络": "on" if net else "无（这个沙箱允许联网）",
        })
        r.notes.append(f"服务 {self.url}，模板 {self.template}；沙箱里的 root 只是虚拟机里的 root，逃出去要先打穿虚拟机")
        return r

    def create(self, spec: SandboxSpec | None = None) -> CubeSandbox:
        spec = spec or SandboxSpec()
        if spec.workspace:
            raise NotSupported("cube 驱动不挂宿主目录，用 write_file 传文件")
        waited = 0.0
        while True:
            t = time.monotonic()
            try:
                # 小机器上要把规格压下来才放得下几台；刚 kill 的虚拟机资源是异步回收的，「no more resource」就等一下再试
                raw = E2BSandbox.create(template=self.template, timeout=1800, envs=spec.env or None,
                                        allow_internet_access=spec.network != "none",
                                        cpu_count=1, memory_mb=spec.limits.memory_mb, api_key=self.api_key)
                break
            except Exception as e:
                if "no more resource" in str(e) and waited < self.resource_wait_s:
                    time.sleep(1)
                    waited += 1 + (time.monotonic() - t)
                    continue
                raise SandboxError(f"Cube 创建失败：{e}") from e
        created = _ms(t)
        try:
            raw.commands.run(f"mkdir -p {WORKDIR}", timeout=10)
        except Exception:
            pass
        sb = CubeSandbox(self, raw, spec, created, None)
        if waited:
            sb.info.extra["waited_for_resource_s"] = round(waited, 1)
        return sb
