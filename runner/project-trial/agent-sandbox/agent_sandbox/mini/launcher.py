"""在宿主上被拉起、亲手把自己关进笼子、最后变成执行守护的那个进程。

    由 mini 驱动拉起，配置从标准输入第一行读入（见 MiniDriver.create）

顺序很重要，每一步都依赖上一步给的权限：
  1. unshare 出新的用户/挂载/PID/网络/UTS/IPC 命名空间（用户命名空间让普通用户也能做后面的事）
  2. 写 uid_map：沙箱里的 root 只是宿主上的当前用户
  3. fork：PID 命名空间要从「下一个孩子」开始生效，孩子是新命名空间里的 1 号进程
  4. 1 号进程搭根文件系统：内存盘做根、宿主的 /usr 等只读绑定、工作目录可写、新的 /proc（宿主不许就不挂）
  5. pivot_root 换根，卸掉旧根：宿主的文件树从此看不见
  6. 再 fork 一次：1 号进程留下来收僵尸进程；孙子进程设资源上限、清空特权、装 seccomp，
     最后 exec 成执行守护
任何一步失败，都往标准输出写一行 {"event": "fatal", "step": ..., "error": ...}，
宿主那边据此告诉用户卡在哪一步，而不是笼统地说「启动失败」。
"""
from __future__ import annotations

import json
import os
import resource
import signal
import sys
import tempfile

from . import linux, seccomp

ROOT_BINDS = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32", "/libx32"]
ETC_BINDS = ["/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives", "/etc/ssl",
             "/etc/ca-certificates", "/etc/localtime", "/etc/mime.types"]
DEV_NODES = ["null", "zero", "full", "random", "urandom", "tty"]
GUEST_DIR = "/opt/sandbox"
EGRESS_SOCK = "/run/egress.sock"  # 沙箱里看到的代理套接字
EGRESS_PORT = 3128                  # 执行守护在沙箱回环上开的转发口，HTTP_PROXY 指向它


def fatal(step: str, err: BaseException | str) -> None:
    sys.stdout.write(json.dumps({"event": "fatal", "step": step, "error": str(err)}, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    os._exit(70)


def write(path: str, text: str) -> None:
    with open(path, "w") as f:
        f.write(text)


def bind(src: str, dst: str, readonly: bool) -> None:
    if os.path.isdir(src):
        os.makedirs(dst, exist_ok=True)
    else:
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if not os.path.lexists(dst):
            open(dst, "a").close()
    linux.mount(src, dst, None, linux.MS_BIND | linux.MS_REC)
    if readonly:
        flags = linux.MS_BIND | linux.MS_REMOUNT | linux.MS_RDONLY | linux.statvfs_lock_flags(src)
        linux.mount(None, dst, None, flags)


def build_rootfs(cfg: dict) -> str:
    new_root = tempfile.mkdtemp(prefix="sandbox-root-")
    lim = cfg["limits"]
    # 根是一块小内存盘：沙箱里往 / 下乱写，写的是这块盘，宿主不受影响，沙箱一关就没了
    linux.mount("tmpfs", new_root, "tmpfs", linux.MS_NOSUID | linux.MS_NODEV, "size=16m,mode=0755")
    for d in ROOT_BINDS:
        if os.path.islink(d):  # 新系统里 /bin 常常是指向 /usr/bin 的软链，照抄软链即可
            os.symlink(os.readlink(d), new_root + d)
        elif os.path.isdir(d):
            bind(d, new_root + d, readonly=True)
    # 解释器可能装在 /usr 之外（uv、pyenv、conda），把它所在的安装目录也只读挂进去
    for extra in cfg.get("extra_ro", []):
        if os.path.exists(extra) and not os.path.exists(new_root + extra):
            bind(extra, new_root + extra, readonly=True)
    # /etc 不整个挂：里面有宿主的账号、主机名、各种配置。只拿运行程序必需的几样，其余自己写
    os.makedirs(new_root + "/etc", exist_ok=True)
    for f in ETC_BINDS:
        if os.path.exists(f):
            if os.path.islink(f):
                os.symlink(os.readlink(f), new_root + f)
            else:
                bind(f, new_root + f, readonly=True)
    write(new_root + "/etc/passwd", "root:x:0:0:sandbox:/workspace:/bin/sh\nnobody:x:65534:65534::/:/bin/false\n")
    write(new_root + "/etc/group", "root:x:0:\nnogroup:x:65534:\n")
    write(new_root + "/etc/hosts", f"127.0.0.1 localhost {cfg['hostname']}\n")
    write(new_root + "/etc/hostname", cfg["hostname"] + "\n")
    # /dev 只放几个无害的设备节点：没有磁盘、没有 /dev/mem、没有 GPU
    os.makedirs(new_root + "/dev", exist_ok=True)
    linux.mount("tmpfs", new_root + "/dev", "tmpfs", linux.MS_NOSUID | linux.MS_NOEXEC, "size=64k,mode=0755")
    for n in DEV_NODES:
        if os.path.exists("/dev/" + n):
            try:
                bind("/dev/" + n, f"{new_root}/dev/{n}", readonly=False)
            except OSError:
                pass  # tty 在没有终端的环境里绑不上，不影响
    os.symlink("/proc/self/fd", new_root + "/dev/fd")
    for i, n in enumerate(["stdin", "stdout", "stderr"]):
        os.symlink(f"/proc/self/fd/{i}", f"{new_root}/dev/{n}")
    # 工作目录：唯一能持久写、并且宿主能看到结果的地方
    bind(cfg["workspace"], new_root + "/workspace", readonly=False)
    os.makedirs(new_root + "/tmp", exist_ok=True)
    linux.mount("tmpfs", new_root + "/tmp", "tmpfs", linux.MS_NOSUID | linux.MS_NODEV,
                f"size={lim['tmp_mb']}m,mode=1777")
    # 出站代理的 Unix 套接字：沙箱里没有网卡，出站唯一的路是这根宿主上的「管子」，管子那头按票据放行
    if cfg.get("egress_socket"):
        bind(cfg["egress_socket"], new_root + EGRESS_SOCK, readonly=False)
    # 执行守护本身：单独一个文件只读挂进来
    bind(cfg["execd"], new_root + GUEST_DIR + "/execd.py", readonly=True)
    # 新的 /proc：只看得到这个 PID 命名空间里的进程
    os.makedirs(new_root + "/proc", exist_ok=True)
    cfg["own_proc"] = False
    if cfg.get("mount_proc", True):
        try:
            linux.mount("proc", new_root + "/proc", "proc", linux.MS_NOSUID | linux.MS_NODEV | linux.MS_NOEXEC)
            cfg["own_proc"] = True
        except PermissionError:
            # 宿主本身是容器、并且遮住了 /proc 的一部分（/proc/kcore、/proc/sys 只读等）时，内核不许在
            # 嵌套的用户命名空间里挂一个「看得更全」的新 proc（mount_too_revealing）。函数计算就是这样。
            # 这时宁可不挂，也不把宿主的 /proc 绑进来：沙箱里 ps 用不了，但看不到也碰不到宿主进程。
            pass
    return new_root


def switch_root(new_root: str) -> None:
    old = new_root + "/.oldroot"
    os.makedirs(old, exist_ok=True)
    linux.pivot_root(new_root, old)
    os.chdir("/")
    linux.umount2("/.oldroot", linux.MNT_DETACH)  # 把宿主的整棵文件树卸掉
    os.rmdir("/.oldroot")
    # 根本身也改成只读：除了 /workspace 和 /tmp，哪都写不了
    linux.mount(None, "/", None, linux.MS_BIND | linux.MS_REMOUNT | linux.MS_RDONLY | linux.statvfs_lock_flags("/"))


def apply_limits(lim: dict) -> list[str]:
    applied = []
    plan = [
        (resource.RLIMIT_AS, lim["memory_mb"] * 1024 * 1024, "memory"),
        (resource.RLIMIT_NPROC, lim["max_procs"], "procs"),
        (resource.RLIMIT_CPU, lim["cpu_s"], "cpu"),
        (resource.RLIMIT_FSIZE, lim["file_mb"] * 1024 * 1024, "file_size"),
        (resource.RLIMIT_NOFILE, lim["open_files"], "open_files"),
        (resource.RLIMIT_CORE, 0, "core"),
    ]
    for res, val, name in plan:
        try:
            resource.setrlimit(res, (val, val))
            applied.append(name)
        except (ValueError, OSError):
            pass
    return applied


def init_loop(child: int) -> None:
    """1 号进程：没有它，孤儿进程变成僵尸后没人收；它退出，内核会杀光整个命名空间。"""
    code = 1
    while True:
        try:
            pid, status = os.wait()
        except ChildProcessError:
            break
        if pid == child:
            code = os.waitstatus_to_exitcode(status)
            break
    os._exit(code if code >= 0 else 128 - code)


def main(cfg: dict) -> None:
    uid, gid = os.getuid(), os.getgid()

    step = "创建命名空间"
    try:
        linux.unshare(linux.CLONE_NEWUSER | linux.CLONE_NEWNS | linux.CLONE_NEWPID | linux.CLONE_NEWNET
                      | linux.CLONE_NEWUTS | linux.CLONE_NEWIPC)
        step = "写 uid/gid 映射"
        write("/proc/self/setgroups", "deny")
        write("/proc/self/uid_map", f"0 {uid} 1")
        write("/proc/self/gid_map", f"0 {gid} 1")
    except OSError as e:
        fatal(step, e)

    pid1 = os.fork()
    if pid1:
        # 留在旧 PID 命名空间里的这个进程只负责等孩子，并把退出码带回宿主
        signal.signal(signal.SIGTERM, lambda *_: os.kill(pid1, signal.SIGKILL))
        _, status = os.waitpid(pid1, 0)
        os._exit(max(0, os.waitstatus_to_exitcode(status)))

    # —— 从这里开始是新 PID 命名空间里的 1 号进程 ——
    try:
        step = "设置父进程死亡信号"
        linux.prctl(linux.PR_SET_PDEATHSIG, signal.SIGKILL)  # 宿主那边的进程没了，沙箱跟着没
        step = "设置主机名"
        linux.sethostname(cfg["hostname"])
        step = "挂载传播设为私有"
        linux.mount(None, "/", None, linux.MS_REC | linux.MS_PRIVATE)  # 沙箱里的挂载不要传回宿主
        step = "搭建根文件系统"
        new_root = build_rootfs(cfg)
        step = "切换根目录"
        switch_root(new_root)
        step = "启用回环网卡"
        if cfg.get("network") in ("none", "loopback", "ticket"):
            linux.loopback_up()  # 有 lo 才能在沙箱里起本地服务；除此之外没有任何网卡，出不去
    except OSError as e:
        fatal(step, e)

    worker = os.fork()
    if worker:
        init_loop(worker)

    # —— 孙子进程：收紧到最后，变成执行守护 ——
    try:
        step = "设置资源上限"
        limits = apply_limits(cfg["limits"])
        step = "清空能力边界集"
        dropped = linux.drop_capability_bounding_set()
        step = "安装 seccomp 过滤器"
        n = seccomp.install() if cfg.get("seccomp", True) else 0
        step = "进入工作目录"
        os.chdir("/workspace")
    except OSError as e:
        fatal(step, e)
    env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/workspace", "LANG": "C.UTF-8",
           "PYTHONDONTWRITEBYTECODE": "1", **cfg.get("env", {})}
    if cfg.get("egress_socket"):
        proxy = f"http://127.0.0.1:{EGRESS_PORT}"
        env.update({"SANDBOX_EGRESS_SOCK": EGRESS_SOCK, "SANDBOX_EGRESS_PORT": str(EGRESS_PORT),
                    "HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "http_proxy": proxy, "https_proxy": proxy,
                    "NO_PROXY": "localhost,127.0.0.1", "no_proxy": "localhost,127.0.0.1"})
    env["SANDBOX_LAYERS"] = json.dumps({"limits": limits, "caps_dropped": dropped, "seccomp_rules": n,
                                       "own_proc": cfg.get("own_proc", False)})
    try:
        os.execve(cfg["python"], [cfg["python"], "-I", GUEST_DIR + "/execd.py", "--root", "/workspace"], env)
    except OSError as e:
        fatal("启动执行守护", e)


if __name__ == "__main__":
    main(json.loads(sys.stdin.readline()))
