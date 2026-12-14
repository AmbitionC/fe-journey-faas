"""编辑器接入：按 ACP（Agent Client Protocol）协议，让 Zed 这类编辑器直接用这个 Agent。

ACP 是编辑器和 Agent 之间的约定：编辑器把 Agent 当子进程启动，双方在标准输入输出上说 JSON-RPC 2.0，
一行一条。编辑器负责界面（对话框、工具调用卡片、确认弹窗），Agent 负责干活。这里实现最小的一套：

  编辑器 → Agent   initialize、session/new、session/prompt、session/cancel（通知）
  Agent → 编辑器   session/update（通知：模型的话、工具调用开始和结束）
                   session/request_permission（请求：这一步要不要做，编辑器弹窗问你）

在 Zed 里配置（settings.json）：
  "agent_servers": {"自建 Harness": {"command": "python", "args": ["-m", "agent.acp"]}}

标准输出是协议通道，任何 print 都会把编辑器搞糊涂，所以启动时把 sys.stdout 换成标准错误，
协议消息只从保存下来的原始输出写。
"""
from __future__ import annotations

import asyncio
import itertools
import json
import sys
import threading
from pathlib import Path
from typing import Callable

from .kernel.permission import Answer
from .types import Event, ToolCall

PROTOCOL_VERSION = 1
STOP_REASONS = {"finished": "end_turn", "max_turns": "max_turn_requests", "budget": "max_tokens",
                "interrupted": "cancelled", "model_error": "end_turn"}
TOOL_KINDS = {"read_file": "read", "find_files": "search", "search_text": "search", "outline": "search",
              "find_definition": "search", "find_references": "search", "write_file": "edit", "edit_file": "edit",
              "run_command": "execute", "terminal": "execute", "run_in_background": "execute",
              "web_search": "fetch", "fetch_url": "fetch", "browser_open": "fetch"}
OPTIONS = [{"optionId": "once", "name": "这一次允许", "kind": "allow_once"},
           {"optionId": "always", "name": "以后同类都允许", "kind": "allow_always"},
           {"optionId": "deny", "name": "拒绝", "kind": "reject_once"}]
RESULT_CHARS = 4000


def _title(name: str, args: dict) -> str:
    for key in ("command", "path", "pattern", "query", "url", "symbol", "task"):
        if key in args:
            return f"{name}: {str(args[key])[:80]}"
    return name


class AcpServer:
    """write 是写一行 JSON 的函数；make_agent(cwd, asker) 返回一个 Agent。测试里两者都可以换成假的。"""

    def __init__(self, write: Callable[[dict], None], make_agent: Callable):
        self.write = write
        self.make_agent = make_agent
        self.sessions: dict[str, object] = {}
        self._ids = itertools.count(1)
        self._pending: dict[int, asyncio.Future] = {}
        self._req = itertools.count(1)
        self._tasks: set[asyncio.Task] = set()

    # --- 收 ------------------------------------------------------------------
    async def handle(self, msg: dict) -> None:
        if "method" not in msg:                       # 编辑器对我们请求的回复
            fut = self._pending.pop(msg.get("id"), None)
            if fut and not fut.done():
                fut.set_result(msg.get("result") if "result" in msg else {"error": msg.get("error")})
            return
        method, params, mid = msg["method"], msg.get("params") or {}, msg.get("id")
        if method == "session/prompt":                # 要跑很久，放到后台，别挡住后面的取消和确认回复
            t = asyncio.ensure_future(self._answer(mid, self._prompt(params)))
            self._tasks.add(t)
            t.add_done_callback(self._tasks.discard)
            return
        if method == "session/cancel":
            agent = self.sessions.get(params.get("sessionId"))
            if agent is not None:
                agent.interrupt()
                for fut in self._pending.values():   # 正在等的确认一并作废
                    if not fut.done():
                        fut.set_result({"outcome": {"outcome": "cancelled"}})
            return
        await self._answer(mid, self._dispatch(method, params))

    async def _answer(self, mid, coro) -> None:
        try:
            result = await coro
            if mid is not None:
                self.write({"jsonrpc": "2.0", "id": mid, "result": result})
        except Exception as e:   # 协议错误回给编辑器，不让进程退出
            if mid is not None:
                code = -32601 if isinstance(e, LookupError) else -32603
                self.write({"jsonrpc": "2.0", "id": mid, "error": {"code": code, "message": str(e)}})

    async def _dispatch(self, method: str, params: dict) -> dict:
        if method == "initialize":
            return {"protocolVersion": PROTOCOL_VERSION,
                    "agentCapabilities": {"loadSession": False,
                                          "promptCapabilities": {"image": False, "audio": False, "embeddedContext": True}},
                    "agentInfo": {"name": "general-agent", "title": "自建 Agent Harness", "version": "0.1.0"},
                    "authMethods": []}
        if method == "authenticate":
            return {}
        if method == "session/new":
            sid = f"s{next(self._ids)}"
            cwd = Path(params.get("cwd") or ".")
            self.sessions[sid] = self.make_agent(cwd, self._asker(sid))
            return {"sessionId": sid}
        raise LookupError(f"不支持的方法：{method}")

    # --- 一轮对话 ----------------------------------------------------------------
    async def _prompt(self, params: dict) -> dict:
        sid = params.get("sessionId")
        agent = self.sessions.get(sid)
        if agent is None:
            raise ValueError(f"没有这个会话：{sid}")
        text = []
        for block in params.get("prompt") or []:
            if block.get("type") == "text":
                text.append(block.get("text", ""))
            elif block.get("type") == "resource":       # 编辑器把选中的文件内容嵌进来
                res = block.get("resource") or {}
                text.append(f"\n<文件 {res.get('uri', '')}>\n{res.get('text', '')}\n</文件>")
            elif block.get("type") == "resource_link":
                text.append(f"（相关文件：{block.get('uri', '')}）")
        agent.emit = lambda ev: self._update(sid, ev)
        outcome = await agent.run("\n".join(text))
        if outcome.stopped == "model_error":
            self._send_update(sid, {"sessionUpdate": "agent_message_chunk",
                                    "content": {"type": "text", "text": "\n（模型调用失败，这一轮没有完成）"}})
        return {"stopReason": STOP_REASONS.get(outcome.stopped, "end_turn")}

    def _send_update(self, sid: str, update: dict) -> None:
        self.write({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": update}})

    def _update(self, sid: str, ev: Event) -> None:
        d = ev.data
        if ev.kind == "text_delta":
            self._send_update(sid, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": d["text"]}})
        elif ev.kind == "tool_start":
            self._send_update(sid, {"sessionUpdate": "tool_call", "toolCallId": d["id"],
                                    "title": _title(d["name"], d.get("arguments") or {}),
                                    "kind": TOOL_KINDS.get(d["name"], "other"), "status": "in_progress",
                                    "rawInput": d.get("arguments") or {}})
        elif ev.kind == "tool_end":
            result = str(d.get("result", ""))
            update = {"sessionUpdate": "tool_call_update", "toolCallId": d["id"],
                      "status": "failed" if d.get("denied") else "completed",
                      "content": [{"type": "content", "content": {"type": "text", "text": result[:RESULT_CHARS]}}]}
            if d.get("denied"):   # 被拒绝的调用没有 tool_start，先补一条开始，编辑器才有卡片可更新
                self._send_update(sid, {"sessionUpdate": "tool_call", "toolCallId": d["id"],
                                        "title": _title(d["name"], d.get("arguments") or {}),
                                        "kind": TOOL_KINDS.get(d["name"], "other"), "status": "pending"})
            self._send_update(sid, update)
        elif ev.kind == "injected":
            lines = "\n".join(f"（{n.get('title') or n['source']}）{n['text']}" for n in d.get("notes", []))
            self._send_update(sid, {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": lines}})

    # --- 要用户确认 ----------------------------------------------------------------
    def _asker(self, sid: str):
        async def ask(call: ToolCall, reason: str) -> Answer:
            rid = next(self._req)
            fut = asyncio.get_running_loop().create_future()
            self._pending[rid] = fut
            title = _title(call.name, call.arguments) + (f"（{reason}）" if reason else "")
            self.write({"jsonrpc": "2.0", "id": rid, "method": "session/request_permission",
                        "params": {"sessionId": sid, "options": OPTIONS,
                                   "toolCall": {"toolCallId": call.id, "title": title,
                                                "kind": TOOL_KINDS.get(call.name, "other"), "status": "pending",
                                                "rawInput": call.arguments}}})
            res = await fut
            outcome = (res or {}).get("outcome") or {}
            if outcome.get("outcome") == "selected" and outcome.get("optionId") in ("once", "always"):
                return Answer(outcome["optionId"])
            return Answer("deny", "用户在编辑器里拒绝了" if outcome.get("outcome") == "selected" else "这一轮被取消了")
        return ask


def default_agent_factory(cwd: Path, asker):
    from .build import build_coding_agent
    from .compat.claude import load_claude
    from .providers import load_router
    cwd = cwd.resolve()
    return build_coding_agent(load_router(cwd), cwd, asker=asker, headless=False, memory_db=Path.home() / ".agent" / "memory.db",
                              claude=load_claude(cwd), hooks=True, code_intel=True, terminal=True)


async def serve_stdio() -> None:
    out = sys.stdout.buffer
    sys.stdout = sys.stderr            # 之后任何 print 都去标准错误，不污染协议通道
    lock = threading.Lock()

    def write(obj: dict) -> None:
        with lock:
            out.write((json.dumps(obj, ensure_ascii=False) + "\n").encode())
            out.flush()

    server = AcpServer(write, default_agent_factory)
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()

    def reader() -> None:
        for raw in sys.stdin.buffer:
            line = raw.strip()
            if line:
                loop.call_soon_threadsafe(queue.put_nowait, line)
        loop.call_soon_threadsafe(queue.put_nowait, None)

    threading.Thread(target=reader, daemon=True).start()
    while (line := await queue.get()) is not None:
        try:
            msg = json.loads(line)
        except ValueError:
            write({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "不是合法的 JSON"}})
            continue
        await server.handle(msg)


def main() -> None:
    asyncio.run(serve_stdio())


if __name__ == "__main__":
    main()
