"""宿主这一侧跟执行守护说话的通道：往它的标准输入写一行请求，从标准输出读事件。

mini 和 process 两个驱动共用它；以后接 OpenSandbox / Cube 时换成 HTTP，
上层 Sandbox 接口不变。
"""
from __future__ import annotations

import base64
import json
import queue
import subprocess
import threading
import time

from .driver import ExecResult, OutputCallback, SandboxError


class Channel:
    def __init__(self, proc: subprocess.Popen):
        self.proc = proc
        self._events: queue.Queue = queue.Queue()
        self._lock = threading.Lock()  # 一问一答，同一时刻只有一个请求在途
        self._next_id = 0
        self.stderr_tail: list[str] = []
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read_stdout(self) -> None:
        for line in self.proc.stdout:
            try:
                self._events.put(json.loads(line))
            except json.JSONDecodeError:
                self._events.put({"event": "noise", "data": line.decode("utf-8", "replace")})
        self._events.put({"event": "eof"})

    def _read_stderr(self) -> None:
        for line in self.proc.stderr:
            self.stderr_tail.append(line.decode("utf-8", "replace").rstrip())
            del self.stderr_tail[:-20]

    def _next(self, deadline: float) -> dict:
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError
        try:
            return self._events.get(timeout=left)
        except queue.Empty:
            raise TimeoutError from None

    def wait_ready(self, timeout: float) -> dict:
        deadline = time.monotonic() + timeout
        while True:
            try:
                ev = self._next(deadline)
            except TimeoutError:
                raise SandboxError(f"沙箱 {timeout:.0f} 秒内没有启动完成。{self._stderr_hint()}") from None
            if ev.get("event") == "ready":
                return ev
            if ev.get("event") == "fatal":
                raise SandboxError(f"沙箱启动失败，卡在「{ev.get('step')}」：{ev.get('error')}")
            if ev.get("event") == "eof":
                raise SandboxError(f"沙箱启动时退出了。{self._stderr_hint()}")

    def _stderr_hint(self) -> str:
        return ("最后的错误输出：" + " | ".join(self.stderr_tail[-3:])) if self.stderr_tail else ""

    def request(self, op: str, timeout: float = 30, on_output: OutputCallback | None = None, **fields) -> dict:
        with self._lock:
            self._next_id += 1
            rid = self._next_id
            msg = json.dumps({"id": rid, "op": op, **fields}, ensure_ascii=False) + "\n"
            try:
                self.proc.stdin.write(msg.encode())
                self.proc.stdin.flush()
            except (BrokenPipeError, ValueError):
                raise SandboxError("沙箱已经退出，无法再发请求") from None
            deadline = time.monotonic() + timeout
            out, err = [], []
            while True:
                try:
                    ev = self._next(deadline)
                except TimeoutError:
                    raise SandboxError(f"沙箱 {timeout:.0f} 秒内没有回应 {op} 请求，可能已卡死") from None
                if ev.get("event") == "eof":
                    raise SandboxError(f"沙箱在处理 {op} 时退出了。{self._stderr_hint()}")
                if ev.get("id") != rid:
                    continue
                kind = ev.get("event")
                if kind in ("stdout", "stderr"):
                    (out if kind == "stdout" else err).append(ev["data"])
                    if on_output:
                        on_output(kind, ev["data"])
                    continue
                if kind == "error":
                    raise SandboxError(ev.get("error", "未知错误"))
                ev["_stdout"], ev["_stderr"] = "".join(out), "".join(err)
                return ev

    def exec(self, cmd, timeout: float, on_output=None, env=None) -> ExecResult:
        # 宿主侧多等 15 秒：命令超时后守护进程还要杀进程组、收尾输出
        ev = self.request("exec", timeout=timeout + 15, on_output=on_output, cmd=cmd, timeout_s=timeout,
                          **({"env": env} if env else {}))
        return ExecResult(exit_code=ev.get("code", -1), stdout=ev["_stdout"], stderr=ev["_stderr"],
                          timed_out=ev.get("timed_out", False), truncated=ev.get("truncated", False),
                          duration_ms=ev.get("duration_ms", 0.0), error=ev.get("error"))

    def write(self, path: str, b64: str) -> None:
        self.request("write", path=path, b64=b64)

    def read(self, path: str) -> bytes:
        return base64.b64decode(self.request("read", path=path)["b64"])

    def list(self, path: str) -> list[dict]:
        return self.request("list", path=path)["items"]

    def shutdown(self, grace: float = 2) -> None:
        if self.proc.poll() is None:
            try:
                self.request("shutdown", timeout=grace)
            except SandboxError:
                pass
        try:
            self.proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
