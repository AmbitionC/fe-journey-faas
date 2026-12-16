"""mini 驱动：每个沙箱 = 一个被关进命名空间的执行守护进程。

还有一个退路 process 驱动：机器不让开用户命名空间时（部分云函数、老内核、
Ubuntu 24.04 默认的 AppArmor 限制），只剩资源上限和独立工作目录。它照样能跑命令，
但隔离报告会写明「宿主文件可读、网络可出」，绝不冒充 mini。
"""
from __future__ import annotations

import dataclasses
import json
import os
import resource
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

from ..channel import Channel
from ..driver import ExecResult, Sandbox, SandboxDriver, SandboxError, SandboxInfo
from ..spec import IsolationReport, Limits, SandboxSpec
from .cgroup import Cgroup

PKG_PARENT = str(Path(__file__).resolve().parents[2])
EXECD = str(Path(__file__).resolve().parents[1] / "guest" / "execd.py")


def _python() -> tuple[str, list[str]]:
    exe = os.path.realpath(sys.executable)
    extra = []
    for p in {os.path.realpath(sys.base_prefix), os.path.dirname(os.path.dirname(exe))}:
        if not p.startswith(("/usr", "/bin", "/lib")) and p != "/":
            extra.append(p)
    return exe, sorted(extra)


NOBODY = 65534


def spec_pids(spec: SandboxSpec) -> int:
    return spec.limits.max_procs + 2  # 加上 1 号进程和执行守护自己


class _ChannelSandbox(Sandbox):
    def __init__(self, proc: subprocess.Popen, spec: SandboxSpec, driver: str, level: str,
                 workspace: str, owns_workspace: bool, started: float, boot_timeout: float,
                 cgroup: Cgroup | None = None):
        self.spec, self.workspace, self._owns, self.cgroup = spec, workspace, owns_workspace, cgroup
        self.channel = Channel(proc)
        try:
            ready = self.channel.wait_ready(boot_timeout)
        except SandboxError:
            self._cleanup()
            raise
        created_ms = round((time.monotonic() - started) * 1000, 1)
        self.info = SandboxInfo(id=uuid.uuid4().hex[:12], driver=driver, created_ms=created_ms,
                                report=self._report(driver, level, ready.get("layers", {}), cgroup),
                                extra={"guest_pid": ready.get("pid"), "hostname": ready.get("hostname")})
        self._closed = False

    def _report(self, driver: str, level: str, layers: dict, cg: Cgroup | None) -> IsolationReport:
        lim = layers.get("limits", [])
        cg_state = ("on" if cg and cg.active else f"未启用：{cg.reason if cg else '没开'}，进程总数靠 rlimit")
        if level == "namespaces":
            r = IsolationReport(driver, level, {
                "用户命名空间": "on", "PID 命名空间": "on", "网络命名空间": "on", "挂载命名空间": "on",
                "只读根文件系统": "on",
                "独立 /proc": "on" if layers.get("own_proc") else "宿主不许在嵌套容器里挂新 proc，ps 用不了，隔离不受影响",
                "资源上限": "on" if lim else "未设置成功",
                "cgroup 总量上限": cg_state,
                "清空特权": "on" if layers.get("caps_dropped") else "未生效",
                "seccomp": "on" if layers.get("seccomp_rules") else "已关闭",
            })
            r.notes.append(f"资源上限：{'、'.join(lim)}；seccomp 指令 {layers.get('seccomp_rules', 0)} 条")
            if cg and cg.active:
                r.notes.append(f"cgroup {cg.mode}：进程数 ≤ {spec_pids(self.spec)}，内存 ≤ {self.spec.limits.memory_mb}MB")
        else:
            r = IsolationReport(driver, level, {
                "资源上限": "on" if lim else "未设置成功", "独立工作目录": "on",
                "文件隔离": "无（命令能读宿主上当前用户能读的文件）", "网络隔离": "无", "进程隔离": "无",
            })
            r.notes.append("进程级没有文件、网络、进程隔离，只是机器开不了用户命名空间时的退路，不要在这一级运行不可信代码。")
        return r

    def exec(self, cmd, timeout=None, on_output=None, env=None) -> ExecResult:
        return self.channel.exec(cmd, timeout or self.spec.limits.timeout_s, on_output, env)

    def write_file(self, path, data) -> None:
        self.channel.write(path, self._b64(data))

    def read_file(self, path) -> bytes:
        return self.channel.read(path)

    def list_dir(self, path=".") -> list[dict]:
        return self.channel.list(path)

    # —— 文件级快照和分叉：mini 只复制工作目录，不带进程和内存 ——
    driver_ref: "MiniDriver | None" = None

    def snapshot(self) -> str:
        if self.driver_ref is None:
            return super().snapshot()
        return self.driver_ref.save_snapshot(self.workspace)

    def fork(self) -> Sandbox:
        if self.driver_ref is None:
            return super().fork()
        t = time.monotonic()
        kid = self.driver_ref.create_from_dir(self.workspace, self.spec)
        kid.info.extra.update(parent=self.info.id, fork_ms=round((time.monotonic() - t) * 1000, 1))
        return kid

    def close(self) -> None:
        if getattr(self, "_closed", True) and not hasattr(self, "info"):
            return
        if not getattr(self, "_closed", False):
            self._closed = True
            self.channel.shutdown()
            self._cleanup()

    def _cleanup(self) -> None:
        if self.cgroup:
            self.cgroup.remove()
        if self._owns:
            shutil.rmtree(self.workspace, ignore_errors=True)


def copy_tree(src: str, dst: str) -> None:
    """cp -a 保留属主（nobody 身份启动时要紧）；--reflink=auto 在 XFS、Btrfs 上直接写时复制，几乎不占时间。"""
    os.makedirs(dst, exist_ok=True)
    r = subprocess.run(["cp", "-a", "--reflink=auto", src.rstrip("/") + "/.", dst], capture_output=True, text=True)
    if r.returncode != 0:
        raise SandboxError(f"复制工作目录失败：{r.stderr.strip()[-300:]}")


def _workspace(spec: SandboxSpec) -> tuple[str, bool]:
    if spec.workspace:
        os.makedirs(spec.workspace, exist_ok=True)
        return os.path.realpath(spec.workspace), False
    return tempfile.mkdtemp(prefix="sandbox-ws-"), True


class MiniDriver(SandboxDriver):
    name = "mini"

    def __init__(self, seccomp: bool = True, boot_timeout: float = 15, use_cgroup: bool = True,
                 mount_proc: bool = True):
        self.seccomp, self.boot_timeout, self.use_cgroup = seccomp, boot_timeout, use_cgroup
        self.mount_proc = mount_proc  # 测试用：模拟函数计算那种不许挂新 /proc 的宿主

    def snapshot_root(self) -> str:
        root = os.environ.get("AGENT_SANDBOX_SNAPSHOTS") or os.path.join(tempfile.gettempdir(), "agent-sandbox-snapshots")
        os.makedirs(root, mode=0o700, exist_ok=True)
        return root

    def save_snapshot(self, workspace: str) -> str:
        sid = "snap-" + uuid.uuid4().hex[:12]
        copy_tree(workspace, os.path.join(self.snapshot_root(), sid))
        return sid

    def delete_snapshot(self, snapshot_id: str) -> None:
        shutil.rmtree(os.path.join(self.snapshot_root(), os.path.basename(snapshot_id)), ignore_errors=True)

    def restore(self, snapshot_id: str, spec: SandboxSpec | None = None) -> Sandbox:
        src = os.path.join(self.snapshot_root(), os.path.basename(snapshot_id))
        if not os.path.isdir(src):
            raise SandboxError(f"没有这个快照：{snapshot_id}")
        return self.create_from_dir(src, spec or SandboxSpec())

    def create_from_dir(self, src: str, spec: SandboxSpec) -> Sandbox:
        """复制一份目录当新沙箱的工作目录；新目录归新沙箱所有，关掉时删。"""
        ws = tempfile.mkdtemp(prefix="sandbox-ws-")
        try:
            copy_tree(src, ws)
            return self.create(dataclasses.replace(spec, workspace=ws), _owns=True)
        except BaseException:
            shutil.rmtree(ws, ignore_errors=True)
            raise

    def capabilities(self) -> dict:
        return {"snapshot": True, "fork": True, "pause": False, "fork_scope": "files"}

    def create(self, spec: SandboxSpec | None = None, _owns: bool = False) -> Sandbox:
        spec = spec or SandboxSpec()
        ws, owns = _workspace(spec)
        owns = owns or _owns
        exe, extra = _python()
        cg = Cgroup(f"sb-{uuid.uuid4().hex[:12]}", spec_pids(spec), spec.limits.memory_mb << 20) \
            if self.use_cgroup else None
        # 宿主上的 root 不受 RLIMIT_NPROC 管（内核对初始用户命名空间的 root 豁免）。cgroup 又用不了时，
        # fork 炸弹就只剩超时兜底：这种情况换成 nobody 身份启动，让进程数上限真的生效。函数计算就是这样。
        as_nobody = os.geteuid() == 0 and not (cg and cg.active)
        if as_nobody and owns:
            os.chown(ws, NOBODY, NOBODY)
        cfg = {"workspace": ws, "limits": vars(spec.limits), "hostname": spec.hostname, "network": spec.network,
               "env": spec.env, "python": exe, "extra_ro": extra, "execd": EXECD, "seccomp": self.seccomp,
               "mount_proc": self.mount_proc, "egress_socket": spec.egress_socket}
        started = time.monotonic()
        # -I：不读环境变量、不加当前目录。配置走标准输入第一行而不是命令行参数：
        # 命令行在沙箱里的 /proc/1/cmdline 能看到，不该把宿主路径漏进去
        boot = ("import sys, json; c = json.loads(sys.stdin.readline()); sys.path.insert(0, c.pop('pkg')); "
                "from agent_sandbox.mini.launcher import main; main(c)")

        def drop_to_nobody():
            os.setgroups([])
            os.setgid(NOBODY)
            os.setuid(NOBODY)

        proc = subprocess.Popen([exe, "-I", "-c", boot], cwd="/", stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={"PATH": "/usr/bin:/bin"},
                                preexec_fn=drop_to_nobody if as_nobody else None)
        # 启动器在收到配置前什么都不做，所以趁这时把它放进 cgroup，之后它 fork 出的一切都在组里
        if cg and cg.active:
            try:
                cg.add(proc.pid)
            except OSError as e:
                cg.remove()
                cg.reason = f"无法把进程放进 cgroup（{e.strerror}）"
        proc.stdin.write((json.dumps({**cfg, "pkg": PKG_PARENT}) + "\n").encode())
        proc.stdin.flush()
        sb = _ChannelSandbox(proc, spec, self.name, "namespaces", ws, owns, started, self.boot_timeout, cg)
        sb.driver_ref = self
        if as_nobody:
            sb.info.report.notes.append("宿主是 root 且 cgroup 不可写：沙箱改用 nobody 身份启动，让进程数上限生效")
        if spec.network == "ticket":
            sb.info.report.layers["出站网络"] = "按票据放行（沙箱里只有回环，出站全走宿主上的代理）"
        return sb


class ProcessDriver(SandboxDriver):
    name = "process"

    def __init__(self, boot_timeout: float = 15):
        self.boot_timeout = boot_timeout

    def create(self, spec: SandboxSpec | None = None) -> Sandbox:
        spec = spec or SandboxSpec()
        ws, owns = _workspace(spec)
        lim: Limits = spec.limits

        def limit():
            os.setsid()
            for res, val in ((resource.RLIMIT_AS, lim.memory_mb << 20), (resource.RLIMIT_CPU, lim.cpu_s),
                             (resource.RLIMIT_FSIZE, lim.file_mb << 20), (resource.RLIMIT_NOFILE, lim.open_files),
                             (resource.RLIMIT_CORE, 0)):
                try:
                    resource.setrlimit(res, (val, val))
                except (ValueError, OSError):
                    pass

        env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": ws, "LANG": "C.UTF-8",
               "SANDBOX_LAYERS": json.dumps({"limits": ["memory", "cpu", "file_size", "open_files"]}), **spec.env}
        started = time.monotonic()
        proc = subprocess.Popen([os.path.realpath(sys.executable), "-I", EXECD, "--root", ws], cwd=ws,
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
                                preexec_fn=limit)
        return _ChannelSandbox(proc, spec, self.name, "process", ws, owns, started, self.boot_timeout)
