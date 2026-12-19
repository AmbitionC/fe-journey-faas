"""手写 seccomp 过滤器：一段跑在内核里的小程序，每次系统调用前先过它一遍。

用的是经典 BPF（cBPF）：累加器 + 跳转。程序读 seccomp_data 结构：
    偏移 0：系统调用号 nr（int）
    偏移 4：CPU 架构 arch（u32）
    偏移 16 起：6 个参数，每个 8 字节（小端机器上低 32 位在前）

策略是「默认放行、拉黑名单」：沙箱里要跑 pip、编译器、各种脚本，白名单维护成本太高。
黑名单只拦那些「沙箱里的正常程序根本用不到、一用就是想越狱」的调用。
"""
from __future__ import annotations

import ctypes
import errno
import struct

from . import linux

# cBPF 指令编码
BPF_LD_W_ABS = 0x20
BPF_JEQ_K = 0x15
BPF_JGE_K = 0x35
BPF_JSET_K = 0x45
BPF_RET_K = 0x06

SECCOMP_MODE_FILTER = 2
RET_ALLOW = 0x7FFF0000
RET_KILL_PROCESS = 0x80000000


def RET_ERRNO(e: int) -> int:  # noqa: N802
    return 0x00050000 | (e & 0xFFFF)


AUDIT_ARCH = {"x86_64": 0xC000003E, "aarch64": 0xC00000B7}
X32_SYSCALL_BIT = 0x40000000

# 拦截名单：名字 → 各架构的调用号。分组写，方便教程逐组讲为什么拦
DENY: dict[str, tuple[str, dict[str, int]]] = {
    # 改挂载、换根：沙箱的文件视图是宿主替它搭好的，自己不许再动
    "mount": ("文件系统", {"x86_64": 165, "aarch64": 40}),
    "umount2": ("文件系统", {"x86_64": 166, "aarch64": 39}),
    "pivot_root": ("文件系统", {"x86_64": 155, "aarch64": 41}),
    "chroot": ("文件系统", {"x86_64": 161, "aarch64": 51}),
    "open_tree": ("文件系统", {"x86_64": 428, "aarch64": 428}),
    "move_mount": ("文件系统", {"x86_64": 429, "aarch64": 429}),
    "fsopen": ("文件系统", {"x86_64": 430, "aarch64": 430}),
    "fsconfig": ("文件系统", {"x86_64": 431, "aarch64": 431}),
    "fsmount": ("文件系统", {"x86_64": 432, "aarch64": 432}),
    "fspick": ("文件系统", {"x86_64": 433, "aarch64": 433}),
    "mount_setattr": ("文件系统", {"x86_64": 442, "aarch64": 442}),
    "open_by_handle_at": ("文件系统", {"x86_64": 304, "aarch64": 265}),  # 经典逃逸：绕过路径直接按句柄打开宿主文件
    "name_to_handle_at": ("文件系统", {"x86_64": 303, "aarch64": 264}),
    # 再开命名空间、钻进别的命名空间
    "unshare": ("命名空间", {"x86_64": 272, "aarch64": 97}),
    "setns": ("命名空间", {"x86_64": 308, "aarch64": 268}),
    # 调试、读写别的进程内存
    "ptrace": ("进程", {"x86_64": 101, "aarch64": 117}),
    "process_vm_readv": ("进程", {"x86_64": 310, "aarch64": 270}),
    "process_vm_writev": ("进程", {"x86_64": 311, "aarch64": 271}),
    "personality": ("进程", {"x86_64": 135, "aarch64": 92}),
    # 内核本身：装模块、换内核、bpf、性能计数器、内核日志、密钥环
    "init_module": ("内核", {"x86_64": 175, "aarch64": 105}),
    "finit_module": ("内核", {"x86_64": 313, "aarch64": 273}),
    "delete_module": ("内核", {"x86_64": 176, "aarch64": 106}),
    "kexec_load": ("内核", {"x86_64": 246, "aarch64": 104}),
    "kexec_file_load": ("内核", {"x86_64": 320, "aarch64": 294}),
    "bpf": ("内核", {"x86_64": 321, "aarch64": 280}),
    "perf_event_open": ("内核", {"x86_64": 298, "aarch64": 241}),
    "userfaultfd": ("内核", {"x86_64": 323, "aarch64": 282}),
    "syslog": ("内核", {"x86_64": 103, "aarch64": 116}),
    "keyctl": ("内核", {"x86_64": 250, "aarch64": 219}),
    "add_key": ("内核", {"x86_64": 248, "aarch64": 217}),
    "request_key": ("内核", {"x86_64": 249, "aarch64": 218}),
    # 整机级别的操作
    "reboot": ("整机", {"x86_64": 169, "aarch64": 142}),
    "swapon": ("整机", {"x86_64": 167, "aarch64": 224}),
    "swapoff": ("整机", {"x86_64": 168, "aarch64": 225}),
    "acct": ("整机", {"x86_64": 163, "aarch64": 89}),
    "settimeofday": ("整机", {"x86_64": 164, "aarch64": 170}),
    "clock_settime": ("整机", {"x86_64": 227, "aarch64": 112}),
    "quotactl": ("整机", {"x86_64": 179, "aarch64": 60}),
    "iopl": ("整机", {"x86_64": 172}),
    "ioperm": ("整机", {"x86_64": 173}),
}

NR_CLONE = {"x86_64": 56, "aarch64": 220}
NR_CLONE3 = {"x86_64": 435, "aarch64": 435}
CLONE_NS_MASK = (linux.CLONE_NEWNS | linux.CLONE_NEWCGROUP | linux.CLONE_NEWUTS | linux.CLONE_NEWIPC
                 | linux.CLONE_NEWUSER | linux.CLONE_NEWPID | linux.CLONE_NEWNET | linux.CLONE_NEWTIME)


def _ins(code: int, k: int, jt: int = 0, jf: int = 0) -> tuple[int, int, int, int]:
    return (code, jt, jf, k)


def build_program(arch: str = linux.ARCH) -> list[tuple[int, int, int, int]]:
    if arch not in AUDIT_ARCH:
        raise ValueError(f"seccomp 过滤器不支持 {arch}")
    p = [
        # 1. 先核对架构：同一个调用号在不同架构上是不同的调用，架构不对直接杀掉进程
        _ins(BPF_LD_W_ABS, 4),
        _ins(BPF_JEQ_K, AUDIT_ARCH[arch], jt=1, jf=0),
        _ins(BPF_RET_K, RET_KILL_PROCESS),
        _ins(BPF_LD_W_ABS, 0),
    ]
    if arch == "x86_64":
        # 2. x32 ABI 的调用号带 0x40000000，不拦的话可以绕过下面整张名单
        p += [_ins(BPF_JGE_K, X32_SYSCALL_BIT, jt=0, jf=1), _ins(BPF_RET_K, RET_ERRNO(errno.EPERM))]
    # 3. 黑名单：命中就返回 EPERM（不杀进程，让程序自己处理「没权限」）
    for _, (_, nrs) in DENY.items():
        if arch in nrs:
            p += [_ins(BPF_JEQ_K, nrs[arch], jt=0, jf=1), _ins(BPF_RET_K, RET_ERRNO(errno.EPERM))]
    # 4. clone3 的参数在用户内存里，BPF 读不到，只能整体返回 ENOSYS，glibc 会自动退回老的 clone
    p += [_ins(BPF_JEQ_K, NR_CLONE3[arch], jt=0, jf=1), _ins(BPF_RET_K, RET_ERRNO(errno.ENOSYS))]
    # 5. clone 允许（建线程、fork 都靠它），但带「新建命名空间」标志的不行
    p += [
        _ins(BPF_JEQ_K, NR_CLONE[arch], jt=0, jf=4),
        _ins(BPF_LD_W_ABS, 16),
        _ins(BPF_JSET_K, CLONE_NS_MASK, jt=0, jf=1),
        _ins(BPF_RET_K, RET_ERRNO(errno.EPERM)),
        _ins(BPF_RET_K, RET_ALLOW),
    ]
    p.append(_ins(BPF_RET_K, RET_ALLOW))
    return p


class _SockFprog(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.c_void_p)]


def install(arch: str = linux.ARCH) -> int:
    """给当前进程装上过滤器，返回指令条数。装上就卸不掉，之后 exec 的程序也继承。"""
    prog = build_program(arch)
    raw = b"".join(struct.pack("HBBI", *ins) for ins in prog)
    buf = ctypes.create_string_buffer(raw, len(raw))
    fprog = _SockFprog(len(prog), ctypes.cast(buf, ctypes.c_void_p))
    linux.prctl(linux.PR_SET_NO_NEW_PRIVS, 1)  # 不设这个，非特权进程不允许装过滤器
    linux.prctl(linux.PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.c_void_p(ctypes.addressof(fprog)))
    return len(prog)


def denied_names(arch: str = linux.ARCH) -> list[str]:
    return [n for n, (_, nrs) in DENY.items() if arch in nrs] + ["clone3", "clone(新命名空间)"]
