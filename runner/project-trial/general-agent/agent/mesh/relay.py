"""中转服务：只负责「把信封交给收件人」，不需要也拿不到任何私钥。

为什么要中转：两台机器多半都在路由器后面，互相连不上，需要一个双方都能访问的地方。
用户自己起（本机、局域网或自己的服务器），我们不运营公网中转。它只用标准库，不装加密库也能跑。

它能看到的：谁给谁发了、什么时候、多大。看不到的：内容。--dump 会把收到的信封原样写进文件，
就是用来证明这一点的：打开看，只有指纹和一串密文。

接口（都是 JSON）：
- POST /register {card, token_hash}  登记名片和邮箱。token_hash 是本机随机口令的 SHA-256，
  以后收信、发信都要带口令原文；同一个指纹已经登记过，口令对不上就拒绝，别人抢不走你的邮箱。
- GET  /cards                         所有登记过的名片（签名由各家自己验，中转不验）
- POST /send {to, envelope}           投递，带 Authorization: Bearer 口令
- GET  /recv?wait=秒                  取走自己邮箱里的信，没有就最多等这么久（长轮询）
中转服务也可以设一个准入口令（--token），只有知道它的人能登记。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

MAX_BODY = 2 * 1024 * 1024   # 一封信最大 2MB（派活时会带上相关文件）
MAX_QUEUE = 200              # 一个邮箱最多堆这么多封，满了拒收，免得被灌爆
MAX_WAIT = 30


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class RelayState:
    def __init__(self, access_token: str | None = None, dump: Path | None = None):
        self.access_hash = _hash(access_token) if access_token else None
        self.cards: dict[str, dict] = {}       # 指纹 -> 名片
        self.tokens: dict[str, str] = {}       # 指纹 -> 口令哈希
        self.boxes: dict[str, list[dict]] = {}
        self.cond = threading.Condition()
        self.dump = dump
        self.log: list[dict] = []              # 元数据：谁给谁、多大，测试和演示用

    def owner(self, token: str) -> str | None:
        h = _hash(token)
        for fp, t in self.tokens.items():
            if t == h:
                return fp
        return None


def _fingerprint(card: dict) -> str:
    # 和 crypto.fingerprint 同一个算法；这里重写一遍，是为了中转服务不依赖加密库
    import base64
    h = hashlib.sha256(base64.b64decode(card["sign_key"])).hexdigest()[:32]
    return "-".join(h[i:i + 4] for i in range(0, 32, 4))


def make_handler(state: RelayState):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):  # 不往终端刷访问日志
            pass

        def _send(self, code: int, obj) -> None:
            data = json.dumps(obj, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _token(self) -> str:
            auth = self.headers.get("Authorization", "")
            return auth[7:] if auth.startswith("Bearer ") else ""

        def _body(self) -> dict | None:
            n = int(self.headers.get("Content-Length") or 0)
            if n > MAX_BODY:
                self._send(413, {"error": "太大了"})
                return None
            try:
                return json.loads(self.rfile.read(n) or b"{}")
            except ValueError:
                self._send(400, {"error": "不是 JSON"})
                return None

        def do_GET(self):
            url = urlparse(self.path)
            if url.path == "/cards":
                with state.cond:
                    return self._send(200, {"cards": list(state.cards.values())})
            if url.path == "/recv":
                me = state.owner(self._token())
                if not me:
                    return self._send(401, {"error": "口令不对"})
                wait = min(float(parse_qs(url.query).get("wait", ["0"])[0] or 0), MAX_WAIT)
                deadline = time.time() + wait
                with state.cond:
                    while not state.boxes.get(me) and time.time() < deadline:
                        state.cond.wait(deadline - time.time())
                    msgs, state.boxes[me] = state.boxes.get(me, []), []
                return self._send(200, {"messages": msgs})
            self._send(404, {"error": "没有这个接口"})

        def do_POST(self):
            url = urlparse(self.path)
            body = self._body()
            if body is None:
                return
            if url.path == "/register":
                if state.access_hash and _hash(body.get("access", "")) != state.access_hash:
                    return self._send(403, {"error": "中转服务的准入口令不对"})
                card, token_hash = body.get("card") or {}, body.get("token_hash", "")
                try:
                    fp = _fingerprint(card)
                except (KeyError, ValueError):
                    return self._send(400, {"error": "名片缺签名公钥"})
                with state.cond:
                    if fp in state.tokens and state.tokens[fp] != token_hash:
                        return self._send(409, {"error": "这个指纹已经被登记，口令对不上"})
                    state.tokens[fp], state.cards[fp] = token_hash, card
                    state.boxes.setdefault(fp, [])
                return self._send(200, {"fingerprint": fp})
            if url.path == "/send":
                me = state.owner(self._token())
                if not me:
                    return self._send(401, {"error": "口令不对"})
                to, env = body.get("to", ""), body.get("envelope") or {}
                if env.get("from") != me:
                    return self._send(403, {"error": "信封上的发件人不是你"})
                with state.cond:
                    if to not in state.boxes:
                        return self._send(404, {"error": "收件人没有登记"})
                    if len(state.boxes[to]) >= MAX_QUEUE:
                        return self._send(429, {"error": "对方邮箱满了"})
                    state.boxes[to].append(env)
                    size = len(json.dumps(env))
                    state.log.append({"at": time.time(), "from": me, "to": to, "bytes": size})
                    if state.dump:
                        with state.dump.open("a") as f:
                            f.write(json.dumps(env, ensure_ascii=False) + "\n")
                    state.cond.notify_all()
                return self._send(200, {"ok": True})
            self._send(404, {"error": "没有这个接口"})

    return Handler


class Relay:
    """在后台线程里起一个中转服务。测试和本机演示用；正式用 `python -m agent.mesh relay`。"""

    def __init__(self, host: str = "127.0.0.1", port: int = 0, access_token: str | None = None,
                 dump: Path | None = None):
        self.state = RelayState(access_token, dump)
        self.server = ThreadingHTTPServer((host, port), make_handler(self.state))
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        host, port = self.server.server_address[:2]
        return f"http://{host}:{port}"

    def start(self) -> "Relay":
        self.thread.start()
        return self

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description="Agent 组网的中转服务（只转发密文）")
    p.add_argument("--host", default="127.0.0.1", help="要让别的机器连，写 0.0.0.0")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--token", help="准入口令：设了之后只有知道它的 Agent 能登记")
    p.add_argument("--dump", type=Path, help="把收到的信封原样写进这个文件，用来检查中转看到了什么")
    a = p.parse_args(argv)
    relay = Relay(a.host, a.port, a.token, a.dump)
    print(f"中转服务已启动：{relay.url}（只转发，看不到内容）")
    try:
        relay.server.serve_forever()
    except KeyboardInterrupt:
        relay.server.server_close()


if __name__ == "__main__":
    main()
