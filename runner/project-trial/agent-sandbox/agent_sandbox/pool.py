"""预热池：提前建好几个沙箱放着，请求来了直接给，冷启动就从「看后端」变成「看命中率」。

    pool = WarmPool(get_driver("mini"), policy=Adaptive(max_size=8))
    with pool:
        sb = pool.acquire()        # 池里有就秒给（命中），没有就现建（未命中）
        sb.exec("python3 job.py")
        pool.release(sb)           # 沙箱一次性：用过就关，池子自己补新的

池子大小怎么定是这里的核心：
- Fixed(n)：永远备 n 个。n 小了高峰全是未命中，n 大了低谷白白养着一堆空沙箱。
- Adaptive：盯着最近的请求速率，按「速率 × 建一个要多久 × 安全系数」算要备几个，
  低谷时自己缩回去。思路参照 OpenKruise Agents 的 SandboxSet + PoolAutoscaler，不依赖 K8s。

成本用「空闲沙箱·秒」衡量：池里每个没人用的沙箱每放一秒记一秒。命中率和这个数一起看才有意义：
备得越多命中越高，但花的钱也越多。
"""
from __future__ import annotations

import math
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field

from .driver import Sandbox, SandboxDriver
from .spec import SandboxSpec


class Policy:
    name = "policy"

    def target(self, pool: "WarmPool", now: float) -> int:
        raise NotImplementedError


class Fixed(Policy):
    def __init__(self, size: int):
        self.size = size
        self.name = f"固定 {size} 个"

    def target(self, pool, now):
        return self.size


class Adaptive(Policy):
    """目标 = ⌈最近速率 × 建一个沙箱的耗时 × 安全系数⌉ + 余量，夹在 [min_size, max_size]。

    速率用滑动窗口里的请求数算；建一个沙箱的耗时取最近几次的平均。
    速率降下来目标就跟着降，多出来的空闲沙箱收掉：低谷时池子会自己缩回 min_size。
    """

    def __init__(self, min_size: int = 0, max_size: int = 8, window_s: float = 5, safety: float = 2.0,
                 headroom: int = 1):
        self.min_size, self.max_size, self.window_s = min_size, max_size, window_s
        self.safety, self.headroom = safety, headroom
        self.name = "自适应"

    def target(self, pool, now):
        rate = pool.recent_rate(now, self.window_s)
        if rate <= 0:
            return self.min_size
        # 在途的请求数（Little 定律）：要在一个沙箱建好之前，把这段时间里会来的请求都接住
        need = rate * max(pool.boot_s(), 0.05) * self.safety
        # 请求占用沙箱的时间也算上：手里没还回来的，池子得替下一个请求备着
        return max(self.min_size, min(self.max_size, math.ceil(need) + self.headroom))



@dataclass
class PoolStats:
    hits: int = 0
    misses: int = 0
    created: int = 0
    reaped: int = 0
    acquire_ms: list[float] = field(default_factory=list)
    idle_sandbox_s: float = 0.0
    target_trace: list[tuple[float, int, int]] = field(default_factory=list)  # (时间, 目标, 池里空闲)

    @property
    def hit_rate(self) -> float:
        n = self.hits + self.misses
        return self.hits / n if n else 0.0


class WarmPool:
    def __init__(self, driver: SandboxDriver, spec: SandboxSpec | None = None, policy: Policy | None = None,
                 tick_s: float = 0.05, max_parallel_create: int = 4):
        self.driver, self.spec = driver, spec or SandboxSpec()
        self.policy = policy or Adaptive()
        self.tick_s = tick_s
        self.stats = PoolStats()
        self._idle: deque[tuple[Sandbox, float]] = deque()   # (沙箱, 进池时间)
        self._lock = threading.Lock()
        self._creating = 0
        self._arrivals: deque[float] = deque()
        self._boots: deque[float] = deque(maxlen=10)
        self._ex = ThreadPoolExecutor(max_workers=max_parallel_create)
        self._stop = threading.Event()
        self._t0 = time.monotonic()
        self._last_tick = self._t0
        self._thread: threading.Thread | None = None

    # —— 给策略用的观测量 ——
    def recent_rate(self, now: float, window: float) -> float:
        with self._lock:
            while self._arrivals and self._arrivals[0] < now - window:
                self._arrivals.popleft()
            n = len(self._arrivals)
        # 刚启动时窗口还没满，用已经过去的时间算，否则开头会低估
        return n / min(window, max(now - self._t0, 0.5))

    def boot_s(self) -> float:
        with self._lock:
            return (sum(self._boots) / len(self._boots) / 1000) if self._boots else 0.2

    @property
    def idle(self) -> int:
        return len(self._idle)

    # —— 生命周期 ——
    def start(self) -> "WarmPool":
        self._thread = threading.Thread(target=self._loop, daemon=True)
        self._thread.start()
        return self

    def close(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=5)
        self._ex.shutdown(wait=True)
        with self._lock:
            idle = list(self._idle)
            self._idle.clear()
        now = time.monotonic()
        for sb, since in idle:
            self.stats.idle_sandbox_s += now - since
            sb.close()

    def __enter__(self) -> "WarmPool":
        return self.start()

    def __exit__(self, *exc) -> None:
        self.close()

    # —— 领用与归还 ——
    def acquire(self) -> Sandbox:
        t = time.monotonic()
        with self._lock:
            self._arrivals.append(t)
            item = self._idle.popleft() if self._idle else None
        if item:
            sb, since = item
            self.stats.idle_sandbox_s += t - since
            self.stats.hits += 1
            sb.info.extra["pool"] = "hit"
        else:
            sb = self._create()
            self.stats.misses += 1
            sb.info.extra["pool"] = "miss"
        self.stats.acquire_ms.append(round((time.monotonic() - t) * 1000, 1))
        return sb

    def release(self, sb: Sandbox) -> None:
        # 用过的沙箱里留着上一个任务的文件和进程，不能给下一个任务：一次性，直接关
        sb.close()

    # —— 后台补货 ——
    def _create(self) -> Sandbox:
        sb = self.driver.create(self.spec)
        with self._lock:
            self._boots.append(sb.info.created_ms)
        self.stats.created += 1
        return sb

    def _fill_one(self) -> None:
        try:
            sb = self._create()
        except Exception:
            with self._lock:
                self._creating -= 1
            return
        with self._lock:
            self._creating -= 1
            if self._stop.is_set():
                sb.close()
                return
            self._idle.append((sb, time.monotonic()))

    def _loop(self) -> None:
        while not self._stop.wait(self.tick_s):
            now = time.monotonic()
            target = self.policy.target(self, now)
            reap: list[tuple[Sandbox, float]] = []
            with self._lock:
                # 目标降下来了（低谷）：从最老的开始收，多出来的空闲沙箱就是在烧钱
                while len(self._idle) > target:
                    reap.append(self._idle.popleft())
                want = target - len(self._idle) - self._creating
                self._creating += max(0, want)
            for sb, since in reap:
                self.stats.idle_sandbox_s += now - since
                self.stats.reaped += 1
                sb.close()
            for _ in range(max(0, want)):
                self._ex.submit(self._fill_one)
            self.stats.target_trace.append((round(now - self._t0, 2), target, len(self._idle)))


def replay(driver: SandboxDriver, policy: Policy | None, trace: list[float], hold_s: float = 0.3,
           spec: SandboxSpec | None = None) -> dict:
    """按到达时间表回放请求：每个请求领一个沙箱、跑一条命令、占 hold_s 秒、归还。

    policy=None 表示不用池子，每个请求现建。返回命中率、领用延迟、空闲沙箱·秒。
    """
    from .bench import _pcts

    pool = WarmPool(driver, spec, policy) if policy else None
    lat: list[float] = []
    lock = threading.Lock()
    created_direct = 0

    def one():
        nonlocal created_direct
        t = time.monotonic()
        if pool:
            sb = pool.acquire()
        else:
            sb = driver.create(spec or SandboxSpec())
            with lock:
                created_direct += 1
        ms = (time.monotonic() - t) * 1000
        sb.exec("true", timeout=10)
        time.sleep(hold_s)
        (pool.release(sb) if pool else sb.close())
        with lock:
            lat.append(ms)

    if pool:
        pool.start()
        time.sleep(0.5)  # 给池子一点时间按初始目标备货，和真实服务「先起来再接流量」一致
    start = time.monotonic()
    threads = []
    for at in trace:
        delay = start + at - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        th = threading.Thread(target=one)
        th.start()
        threads.append(th)
    for th in threads:
        th.join()
    if pool:
        pool.close()
    st = pool.stats if pool else None
    return {
        "policy": policy.name if policy else "不用池子",
        "requests": len(trace),
        "hit_rate": round(st.hit_rate, 3) if st else 0.0,
        "acquire_ms": _pcts(lat),
        "idle_sandbox_s": round(st.idle_sandbox_s, 1) if st else 0.0,
        "created": st.created if st else created_direct,
        "reaped": st.reaped if st else 0,
    }


TRACES = {
    # 平时每 2 秒来一个，中间两波每秒 6 个的高峰
    "bursty": dict(quiet_rate=0.5, burst_rate=6.0,
                   phases=((8, "quiet"), (4, "burst"), (8, "quiet"), (4, "burst"), (6, "quiet"))),
    # 高峰之间隔着很长的低谷（每 10 秒来一个）：固定大小的池子在低谷里白白养着
    "long-quiet": dict(quiet_rate=0.1, burst_rate=6.0, phases=((4, "burst"), (40, "quiet"), (4, "burst"))),
}


def bursty_trace(seed: int = 7, quiet_rate: float = 0.5, burst_rate: float = 6.0,
                 phases: tuple = ((8, "quiet"), (4, "burst"), (8, "quiet"), (4, "burst"), (6, "quiet"))) -> list[float]:
    """平时稀稀拉拉、时不时一波高峰的到达时间表（泊松过程，固定种子，可复现）。"""
    import random

    rnd = random.Random(seed)
    t, out = 0.0, []
    for dur, kind in phases:
        end = t + dur
        rate = burst_rate if kind == "burst" else quiet_rate
        while True:
            t += rnd.expovariate(rate)
            if t >= end:
                t = end
                break
            out.append(round(t, 3))
    return out
