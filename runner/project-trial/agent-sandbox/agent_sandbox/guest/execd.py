"""沙箱里的执行守护：宿主通过标准输入输出跟它说话，一行一个 JSON。

它是沙箱里唯一常驻的程序，对外只提供四件事：执行命令、写文件、读文件、列目录。
对照工业级基座：OpenSandbox 的 execd、E2B 的 envd 做的是同一件事，只是走 HTTP/gRPC。

这个文件故意只用标准库、不 import 项目里的任何模块：沙箱里看不到宿主的代码目录，
它是被单独挂进 /opt/sandbox/execd.py 的。

请求：{"id": 1, "op": "exec", "cmd": "ls", "timeout": 10}
事件：{"id": 1, "event": "stdout", "data": "..."} …… {"id": 1, "event": "exit", "code": 0, ...}
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import signal
import subprocess
import sys
import threading
import time

OUTPUT_CAP = 1_000_000  # 单条命令最多回传的输出字节数，防止 yes 之类的命令把宿主内存撑爆

_out_lock = threading.Lock()


def emit(msg: dict) -> None:
    line = json.dumps(msg, ensure_ascii=False)
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


class Guest:
    def __init__(self, root: str, shell: str = "/bin/sh"):
        self.root = os.path.realpath(root)
        self.shell = shell

    # 文件接口的路径一律相对工作目录，并且解析后必须还在工作目录里
    def resolve(self, path: str) -> str:
        full = os.path.realpath(os.path.join(self.root, path))
        if full != self.root and not full.startswith(self.root + os.sep):
            raise PermissionError(f"路径越出工作目录：{path}")
        return full

    def op_exec(self, rid, req: dict) -> None:
        cmd = req["cmd"]
        argv = [self.shell, "-c", cmd] if isinstance(cmd, str) else list(cmd)
        timeout = float(req.get("timeout_s") or req.get("timeout") or 30)
        started = time.monotonic()
        try:
            proc = subprocess.Popen(argv, cwd=self.root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, start_new_session=True,
                                    env=req.get("env") or None)
        except OSError as e:
            emit({"id": rid, "event": "exit", "code": 127, "error": str(e), "timed_out": False,
                  "duration_ms": 0})
            return
        sent = {"n": 0}

        def pump(stream, name):
            for chunk in iter(lambda: stream.read1(4096), b""):
                if sent["n"] >= OUTPUT_CAP:
                    continue  # 继续读，免得子进程写满管道卡住；只是不再回传
                sent["n"] += len(chunk)
                emit({"id": rid, "event": name, "data": chunk.decode("utf-8", "replace")})

        threads = [threading.Thread(target=pump, args=(proc.stdout, "stdout"), daemon=True),
                   threading.Thread(target=pump, args=(proc.stderr, "stderr"), daemon=True)]
        for t in threads:
            t.start()
        timed_out = False
        try:
            code = proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
        # 无论正常结束还是超时，都把整个进程组杀掉：命令可能留下了后台子进程
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        code = proc.wait()
        for t in threads:
            t.join(timeout=2)
        emit({"id": rid, "event": "exit", "code": code, "timed_out": timed_out,
              "truncated": sent["n"] >= OUTPUT_CAP,
              "duration_ms": round((time.monotonic() - started) * 1000, 1)})

    def op_write(self, rid, req: dict) -> None:
        full = self.resolve(req["path"])
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "wb") as f:
            f.write(base64.b64decode(req["b64"]))
        emit({"id": rid, "event": "ok"})

    def op_read(self, rid, req: dict) -> None:
        full = self.resolve(req["path"])
        with open(full, "rb") as f:
            data = f.read(OUTPUT_CAP + 1)
        if len(data) > OUTPUT_CAP:
            raise ValueError("文件太大，超过单次读取上限")
        emit({"id": rid, "event": "ok", "b64": base64.b64encode(data).decode()})

    def op_list(self, rid, req: dict) -> None:
        full = self.resolve(req.get("path") or ".")
        items = []
        for name in sorted(os.listdir(full)):
            p = os.path.join(full, name)
            items.append({"name": name, "dir": os.path.isdir(p), "size": os.path.getsize(p)})
        emit({"id": rid, "event": "ok", "items": items})

    def handle(self, req: dict) -> None:
        rid = req.get("id")
        op = getattr(self, "op_" + str(req.get("op")), None)
        if op is None:
            emit({"id": rid, "event": "error", "error": f"未知操作：{req.get('op')}"})
            return
        try:
            op(rid, req)
        except Exception as e:  # 单个请求出错不能把守护进程带崩
            emit({"id": rid, "event": "error", "error": f"{type(e).__name__}: {e}"})


def _pipe(a, b) -> None:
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
            b.shutdown(1)  # 只关这个方向的写端，另一个方向可能还在回数据
        except OSError:
            pass


def start_egress_bridge(sock_path: str, port: int) -> None:
    """沙箱里没有网卡。在回环上开一个口，把连进来的字节原样转进宿主代理的 Unix 套接字。
    放行与否全在宿主那头按票据判，这里只是一根管子，沙箱里的代码改不了规则。"""
    import socket

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", port))
    srv.listen(64)

    def serve():
        while True:
            c, _ = srv.accept()
            try:
                u = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                u.connect(sock_path)
            except OSError:
                c.close()
                continue
            threading.Thread(target=_pipe, args=(c, u), daemon=True).start()
            threading.Thread(target=_pipe, args=(u, c), daemon=True).start()

    threading.Thread(target=serve, daemon=True).start()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default="/workspace")
    ap.add_argument("--shell", default="/bin/sh")
    args = ap.parse_args()
    guest = Guest(args.root, args.shell)
    layers = json.loads(os.environ.pop("SANDBOX_LAYERS", "{}") or "{}")  # 启动器装了哪些防护，报给宿主
    if os.environ.get("SANDBOX_EGRESS_SOCK"):
        try:
            start_egress_bridge(os.environ.pop("SANDBOX_EGRESS_SOCK"), int(os.environ.pop("SANDBOX_EGRESS_PORT", "3128")))
            layers["egress_bridge"] = True
        except OSError as e:
            layers["egress_bridge"] = f"{type(e).__name__}: {e}"
    emit({"event": "ready", "pid": os.getpid(), "uid": os.getuid(), "hostname": os.uname().nodename,
          "layers": layers})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            emit({"event": "error", "error": "请求不是合法 JSON"})
            continue
        if req.get("op") == "shutdown":
            emit({"id": req.get("id"), "event": "ok"})
            break
        # 一次只处理一个请求：宿主侧本来就是一问一答，串行让输出顺序简单可靠
        guest.handle(req)


if __name__ == "__main__":
    main()
