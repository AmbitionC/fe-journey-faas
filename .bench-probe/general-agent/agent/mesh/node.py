"""组网节点：登记名片、发现别的 Agent、加密派活、收活干完交回去。

一个节点同时可以是两种角色：
- 派活的一方（主 Agent）：用 mesh_delegate 把一项任务和相关文件加密发给某个已信任的 Agent，
  对方交回结果后，收件箱（kernel/inbox.py）里会多一条提醒把它叫醒；它用 mesh_result 看结果，
  用 mesh_merge 把对方改过的文件合回项目，和本机的并行副本（runtime/workers.py）一个合并规则。
- 接活的一方：收到已信任 Agent 派来的任务，在临时目录里铺开对方给的文件，起一个无头 Agent 干活，
  把结论和改过的文件加密交回去。

三条安全底线：
1. 只和信任名单里的 Agent 往来。陌生指纹发来的信直接丢掉，只记一笔，等人核对指纹。
2. 别人派来的活按「读过外部内容」对待（kernel/taint.py）：接活的 Agent 一开始就在收紧状态，
   除了跑测试，其他命令一律不执行。对方是你信任的人，但它可能刚读过一个有毒的网页。
3. 别人交回来的结果也是外部内容：mesh_result 的输出会打上不可信标记；把文件合回项目要过权限校验。
"""
from __future__ import annotations

import asyncio
import hashlib
import itertools
import json
import os
import secrets
import shutil
import tempfile
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Awaitable, Callable

from ..tools.coding.workspace import Workspace
from .card import AgentCard, TrustStore
from .crypto import Identity, MeshCryptoError, Opener, seal

MAX_FILES_BYTES = 1_500_000  # 一次派活带的文件总量上限，信封还要再大一些（base64、加密）

# 接活的一方：给一个临时目录，返回一个能 run(task) 的 Agent
AgentFactory = Callable[[Path], object]


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class RelayClient:
    """和中转服务说话。用标准库的 urllib，在线程里跑，不卡事件循环。"""

    def __init__(self, url: str, token: str):
        self.url = url.rstrip("/")
        self.token = token

    def call(self, method: str, path: str, body: dict | None = None, timeout: float = 40) -> dict:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.url + path, data=data, method=method,
                                     headers={"Content-Type": "application/json",
                                              "Authorization": f"Bearer {self.token}"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read()).get("error", "")
            except ValueError:
                msg = ""
            raise RuntimeError(f"中转服务拒绝了（{e.code}）：{msg}") from None


@dataclass
class Delegated:
    id: str
    peer: AgentCard
    task: str
    base: dict[str, str | None]          # 发出去时每个文件的指纹，合并时据此判断冲突
    status: str = "进行中"
    summary: str = ""
    stopped: str = ""
    changes: dict[str, str | None] = field(default_factory=dict)   # 路径 -> 新内容（None 表示删掉）


class MeshNode:
    def __init__(self, identity: Identity, card: AgentCard, relay_url: str, trust: TrustStore,
                 state_dir: Path | None = None, access: str | None = None):
        self.me = identity
        self.card = card
        self.trust = trust
        self.access = access
        token_file = state_dir / "relay-token" if state_dir else None
        if token_file and token_file.exists():
            token = token_file.read_text().strip()
        else:
            token = secrets.token_urlsafe(24)
            if token_file:
                token_file.parent.mkdir(parents=True, exist_ok=True)
                fd = os.open(token_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w") as f:
                    f.write(token)
        self.relay = RelayClient(relay_url, token)
        self.opener = Opener(identity)
        self.delegated: dict[str, Delegated] = {}
        self._ids = itertools.count(1)
        self.rejected: list[str] = []          # 丢掉的信：陌生人、解不开、验不过
        self.on_result: Callable[[Delegated], None] | None = None
        self.make_agent: AgentFactory | None = None   # 设了才接活
        self._work = asyncio.Semaphore(1)       # 一次只接一个活
        self._tasks: set[asyncio.Task] = set()
        self._stop = False
        self.log: Callable[[str], None] = lambda text: None   # 接活进度，命令行里打印出来

    # --- 登记与发现 ------------------------------------------------------
    def register(self) -> None:
        self.relay.call("POST", "/register", {"card": self.card.to_dict(), "access": self.access or "",
                                              "token_hash": hashlib.sha256(self.relay.token.encode()).hexdigest()})

    def discover(self) -> list[tuple[str, AgentCard]]:
        """拉中转服务上的名片，逐张验签名，交给信任名单记下。返回（状态, 名片），不含自己。"""
        out = []
        for raw in self.relay.call("GET", "/cards").get("cards", []):
            card = AgentCard.from_dict(raw)
            if card.fingerprint == self.me.fingerprint:
                continue
            if not card.valid():
                self.rejected.append(f"名片签名不对，丢掉：{raw.get('name')}")
                continue
            out.append((self.trust.see(card), card))
        return out

    # --- 收发 ------------------------------------------------------------
    def send(self, peer: AgentCard, payload: dict) -> None:
        env = seal(self.me, peer.fingerprint, peer.box_key, payload)
        self.relay.call("POST", "/send", {"to": peer.fingerprint, "envelope": env})

    def receive(self, wait: float = 20) -> list[tuple[AgentCard, dict]]:
        out = []
        for env in self.relay.call("GET", f"/recv?wait={wait}", timeout=wait + 10).get("messages", []):
            peer = self.trust.trusted(env.get("from", ""))
            if peer is None:
                self.rejected.append(f"不在信任名单里的 {env.get('from')} 发来一封信，没有打开")
                continue
            try:
                out.append((peer, self.opener.open(env, peer.sign_key)))
            except MeshCryptoError as e:
                self.rejected.append(f"{peer.name} 的一封信被丢掉：{e}")
        return out

    async def serve(self, wait: float = 20) -> None:
        """一直收信：派来的活去干，交回的结果记下并提醒。"""
        while not self._stop:
            try:
                msgs = await asyncio.to_thread(self.receive, wait)
            except (RuntimeError, OSError) as e:
                self.rejected.append(f"收信失败，稍后重试：{e}")
                await asyncio.sleep(2)
                continue
            for peer, body in msgs:
                self.handle(peer, body)

    def handle(self, peer: AgentCard, body: dict) -> None:
        if body.get("type") == "task":
            t = asyncio.ensure_future(self._do_task(peer, body))
            self._tasks.add(t)
            t.add_done_callback(self._tasks.discard)
        elif body.get("type") == "result":
            d = self.delegated.get(str(body.get("task_id")))
            if d is None or d.peer.fingerprint != peer.fingerprint:
                self.rejected.append(f"{peer.name} 交回了一个不是派给它的任务结果，没有收")
                return
            d.status, d.summary, d.stopped = "已交回", str(body.get("summary", "")), str(body.get("stopped", ""))
            d.changes = {str(k): v for k, v in (body.get("changes") or {}).items()}
            if self.on_result:
                self.on_result(d)

    def stop(self) -> None:
        self._stop = True

    # --- 派活 ------------------------------------------------------------
    def delegate(self, ws: Workspace, peer: AgentCard, task: str, paths: list[str]) -> Delegated:
        files: dict[str, str] = {}
        base: dict[str, str | None] = {}
        total = 0
        for rel in paths:
            target = ws.resolve(rel)
            if target.is_file():
                found = [target]
            elif target.is_dir():
                found = [f for f in ws.walk() if target == ws.root or target in f.parents]
            else:
                raise ValueError(f"{rel} 不存在")
            for p in found:
                r = ws.rel(p)
                if ws.is_sensitive(r):     # 密钥、.env 这类文件永远不往外发
                    continue
                data = p.read_bytes()
                try:
                    text = data.decode("utf-8")
                except UnicodeDecodeError:
                    continue
                total += len(data)
                if total > MAX_FILES_BYTES:
                    raise ValueError(f"带的文件太多了（超过 {MAX_FILES_BYTES // 1000} KB），只挑任务需要的")
                files[r], base[r] = text, _sha(data)
        d = Delegated(f"{next(self._ids)}", peer, task, base)
        self.delegated[d.id] = d
        self.send(peer, {"type": "task", "task_id": d.id, "task": task, "files": files})
        return d

    def merge(self, ws: Workspace, task_id: str) -> str:
        d = self.delegated.get(task_id)
        if d is None or d.status != "已交回":
            return f"任务 #{task_id} 还没交回来，或者已经合并过了。"
        merged, conflicts, refused = [], [], []
        for rel, content in d.changes.items():
            try:
                target = ws.resolve(rel)
            except Exception as e:  # 对方交回来的路径跑到项目外面
                refused.append(f"{rel}（{e}）")
                continue
            if ws.is_sensitive(rel):
                refused.append(f"{rel}（敏感文件）")
                continue
            now = _sha(target.read_bytes()) if target.is_file() else None
            if now != d.base.get(rel):   # 派活之后项目里这个文件也变了（新文件则是本地已经有了）
                conflicts.append(rel)
                continue
            if content is None:
                target.unlink(missing_ok=True)
                merged.append(f"删 {rel}")
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8")
                merged.append(f"{'改' if rel in d.base else '加'} {rel}")
        d.status = "已合并"
        lines = [f"已合并 {d.peer.name} 在任务 #{task_id} 里的 {len(merged)} 处改动："] + [f"- {m}" for m in merged]
        if conflicts:
            lines.append("这些文件在派活之后项目里也变了，没有合并，请自己对比后处理：")
            lines += [f"- {c}" for c in conflicts]
        if refused:
            lines.append("这些路径不允许写，没有合并：")
            lines += [f"- {r}" for r in refused]
        return "\n".join(lines)

    # --- 接活 ------------------------------------------------------------
    async def _do_task(self, peer: AgentCard, body: dict) -> None:
        task_id = body.get("task_id")
        if self.make_agent is None or not self.card.accepts_tasks:
            self.send(peer, {"type": "result", "task_id": task_id, "stopped": "refused",
                             "summary": f"{self.card.name} 现在不接活。", "changes": {}})
            return
        async with self._work:
            self.log(f"收到 {peer.name} 派来的任务 #{task_id}，带了 {len(body.get('files') or {})} 个文件")
            root = Path(tempfile.mkdtemp(prefix="agent-mesh-")) / "repo"
            root.mkdir(parents=True)
            sent: dict[str, str] = {}
            try:
                ws = Workspace(root)
                for rel, text in (body.get("files") or {}).items():
                    target = ws.resolve(rel)   # 对方给的路径也要检查，别被写到临时目录外面
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text(text, encoding="utf-8")
                    sent[ws.rel(target)] = _sha(target.read_bytes())
                agent = self.make_agent(root)
                # 别人派来的活，按读过外部内容对待：一开始就在收紧状态
                agent.gate.taint.mark(f"组网任务（来自 {peer.name}）")
                outcome = await agent.run(str(body.get("task", "")))
                summary, stopped = outcome.text, outcome.stopped
            except Exception as e:  # 出错也要交回去，不能让对方一直等
                summary, stopped = f"干活时出错：{type(e).__name__}: {e}", "error"
            changes: dict[str, str | None] = {}
            if root.exists():
                ws = Workspace(root)
                now = {ws.rel(p): p for p in ws.walk()}
                for rel, p in now.items():
                    data = p.read_bytes()
                    if sent.get(rel) != _sha(data):
                        try:
                            changes[rel] = data.decode("utf-8")
                        except UnicodeDecodeError:
                            pass
                for rel in sent:
                    if rel not in now:
                        changes[rel] = None
            shutil.rmtree(root.parent, ignore_errors=True)
            self.log(f"任务 #{task_id} 做完（{stopped}），改了 {len(changes)} 个文件，加密交回给 {peer.name}")
            self.send(peer, {"type": "result", "task_id": task_id, "summary": summary, "stopped": stopped,
                             "changes": changes})

    async def close(self) -> None:
        self._stop = True
        for t in list(self._tasks):
            t.cancel()
