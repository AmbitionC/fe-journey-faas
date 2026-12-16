"""基准台：冷启动、并发启动、分叉，同一份脚本跑所有后端。

冷启动 = 从调用 create() 到执行守护报到；首条命令 = 报到之后跑一条 true 的往返。
同一台机器、同一份脚本、只换驱动名——这样不同后端的数字才能放在一起比。
"""
from __future__ import annotations

import platform
import statistics
import time
from concurrent.futures import ThreadPoolExecutor

from .driver import get_driver
from .spec import SandboxSpec


def percentile(xs: list[float], p: float) -> float:
    s = sorted(xs)
    k = (len(s) - 1) * p
    lo, hi = int(k), min(int(k) + 1, len(s) - 1)
    return round(s[lo] + (s[hi] - s[lo]) * (k - lo), 1)


def cold_start(driver: str, n: int = 20) -> dict:
    d = get_driver(driver)
    boot, first, close = [], [], []
    for _ in range(n):
        sb = d.create(SandboxSpec())
        boot.append(sb.info.created_ms)
        t = time.monotonic()
        sb.exec("true", timeout=10)
        first.append((time.monotonic() - t) * 1000)
        t = time.monotonic()
        sb.close()
        close.append((time.monotonic() - t) * 1000)
    return {
        "driver": driver, "n": n, "machine": f"{platform.system()} {platform.release()} {platform.machine()}",
        "boot_ms": _pcts(boot),
        "first_exec_ms": {"p50": percentile(first, .5), "p99": percentile(first, .99)},
        "close_ms": {"p50": percentile(close, .5), "p99": percentile(close, .99)},
    }


def _pcts(xs: list[float]) -> dict:
    return {"p50": percentile(xs, .5), "p90": percentile(xs, .9), "p99": percentile(xs, .99),
            "mean": round(statistics.mean(xs), 1)}


def concurrent_start(driver: str, c: int = 10, rounds: int = 3) -> dict:
    """同时申请 c 个沙箱：看单个沙箱的启动延迟在并发下涨多少，以及 c 个全部就绪要多久。"""
    d = get_driver(driver)
    each, wall, failed = [], [], 0
    for _ in range(rounds):
        t = time.monotonic()
        with ThreadPoolExecutor(max_workers=c) as ex:
            futs = [ex.submit(d.create, SandboxSpec()) for _ in range(c)]
            boxes = []
            for f in futs:
                try:
                    boxes.append(f.result())
                except Exception:
                    failed += 1
        wall.append((time.monotonic() - t) * 1000)
        each += [b.info.created_ms for b in boxes]
        with ThreadPoolExecutor(max_workers=c) as ex:
            list(ex.map(lambda b: b.close(), boxes))
    return {"driver": driver, "concurrency": c, "rounds": rounds, "failed": failed,
            "each_boot_ms": _pcts(each) if each else None, "all_ready_ms": _pcts(wall)}


def fork_latency(driver: str, n: int = 5, state_mb: int = 50) -> dict:
    """先在父沙箱里写 state_mb 的文件（模拟装好依赖、跑到一半的现场），再分叉 n 次。"""
    d = get_driver(driver)
    lat = []
    with d.create(SandboxSpec()) as sb:
        sb.exec(f"head -c {state_mb << 20} /dev/urandom > state.bin", timeout=60)
        for _ in range(n):
            t = time.monotonic()
            kid = sb.fork()
            lat.append((time.monotonic() - t) * 1000)
            ok = kid.exec("ls -l state.bin | cut -d' ' -f5", timeout=10).stdout.strip() == str(state_mb << 20)
            kid.close()
            # 有的基座回收配额是异步的（Cube 在 2 核机器上只放得下父子两台），等它收完再分下一次；不计入耗时
            time.sleep(getattr(d, "fork_cooldown_s", 0))
            if not ok:
                raise RuntimeError("分叉出来的沙箱里没有父沙箱的现场")
    getattr(d, "cleanup", lambda: None)()
    return {"driver": driver, "n": n, "state_mb": state_mb, "fork_ms": _pcts(lat)}
