"""MCP 服务：把沙箱做成任何 Agent 都能调的工具（标准输入输出，一行一个 JSON-RPC 消息）。

在 Claude Code、Cursor 之类支持 MCP 的客户端里这样配：

    {"mcpServers": {"sandbox": {"command": "agent-sandbox", "args": ["mcp"]}}}

工具：
- sandbox_create          新建一个沙箱，返回编号和隔离报告
- sandbox_exec            在沙箱里跑命令
- sandbox_write_file      写文件（相对 /workspace）
- sandbox_read_file       读文件
- sandbox_explore         分叉树：分几支各跑一条命令，按打分命令留最好的一支
- sandbox_rollback        回到上一个岔路口之前
- sandbox_close           关掉沙箱

只用标准库。一个服务进程里可以同时开多个沙箱，服务退出时全部关掉。
"""
from __future__ import annotations

import json
import sys
import traceback
import uuid

from .driver import SandboxError, get_driver
from .forktree import ForkTree
from .spec import SandboxSpec

SUPPORTED = ("2025-06-18", "2025-03-26", "2024-11-05")
OUTPUT_CAP = 20_000

TOOLS = [
    {"name": "sandbox_create", "description": "新建一个隔离沙箱，返回 sandbox_id。之后的命令都在这个沙箱的 /workspace 里执行。",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "sandbox_exec", "description": "在沙箱里执行一条 shell 命令，返回退出码、标准输出和标准错误。",
     "inputSchema": {"type": "object", "properties": {
         "sandbox_id": {"type": "string"}, "command": {"type": "string"},
         "timeout": {"type": "number", "description": "秒，默认 30"}}, "required": ["sandbox_id", "command"]}},
    {"name": "sandbox_write_file", "description": "往沙箱里写一个文本文件，路径相对 /workspace。",
     "inputSchema": {"type": "object", "properties": {
         "sandbox_id": {"type": "string"}, "path": {"type": "string"}, "content": {"type": "string"}},
         "required": ["sandbox_id", "path", "content"]}},
    {"name": "sandbox_read_file", "description": "读沙箱里的一个文本文件，路径相对 /workspace。",
     "inputSchema": {"type": "object", "properties": {
         "sandbox_id": {"type": "string"}, "path": {"type": "string"}}, "required": ["sandbox_id", "path"]}},
    {"name": "sandbox_explore",
     "description": "在岔路口分叉：把当前沙箱复制成几份，每份跑 branches 里的一条命令，再用 score_command 打分"
                    "（输出里的「N passed」或最后一个数字），留分最高的一支成为当前沙箱，其余关掉。",
     "inputSchema": {"type": "object", "properties": {
         "sandbox_id": {"type": "string"},
         "branches": {"type": "object", "additionalProperties": {"type": "string"},
                      "description": "分支名 → 这一支要执行的命令"},
         "score_command": {"type": "string"}}, "required": ["sandbox_id", "branches", "score_command"]}},
    {"name": "sandbox_rollback", "description": "回到上一次 sandbox_explore 之前的状态。",
     "inputSchema": {"type": "object", "properties": {"sandbox_id": {"type": "string"}}, "required": ["sandbox_id"]}},
    {"name": "sandbox_close", "description": "关掉沙箱，释放资源。",
     "inputSchema": {"type": "object", "properties": {"sandbox_id": {"type": "string"}}, "required": ["sandbox_id"]}},
]


class Server:
    def __init__(self, driver: str = "mini"):
        self.driver = get_driver(driver)
        self.trees: dict[str, ForkTree] = {}

    def _tree(self, sid: str) -> ForkTree:
        if sid not in self.trees:
            raise SandboxError(f"没有这个沙箱：{sid}（可能已经关掉了，先 sandbox_create）")
        return self.trees[sid]

    def call(self, name: str, a: dict) -> str:
        if name == "sandbox_create":
            sb = self.driver.create(SandboxSpec())
            sid = "sb-" + uuid.uuid4().hex[:8]
            self.trees[sid] = ForkTree(sb)
            return json.dumps({"sandbox_id": sid, "isolation": sb.info.report.summary(),
                               "boot_ms": sb.info.created_ms}, ensure_ascii=False)
        tree = self._tree(a.get("sandbox_id", ""))
        sb = tree.root
        if name == "sandbox_exec":
            r = sb.exec(a["command"], timeout=float(a.get("timeout") or 30))
            out = {"exit_code": r.exit_code, "stdout": r.stdout[-OUTPUT_CAP:], "stderr": r.stderr[-OUTPUT_CAP:]}
            if r.timed_out:
                out["timed_out"] = True
            return json.dumps(out, ensure_ascii=False)
        if name == "sandbox_write_file":
            sb.write_file(a["path"], a["content"])
            return f"已写入 {a['path']}（{len(a['content'].encode())} 字节）"
        if name == "sandbox_read_file":
            return sb.read_file(a["path"]).decode("utf-8", "replace")[-OUTPUT_CAP:]
        if name == "sandbox_explore":
            best = tree.explore(dict(a["branches"]), score=a["score_command"])
            return json.dumps({"kept": best.label, "score": best.score, "tree": tree.render()}, ensure_ascii=False)
        if name == "sandbox_rollback":
            node = tree.rollback()
            return f"已回到「{node.label}」"
        if name == "sandbox_close":
            tree.close()
            del self.trees[a["sandbox_id"]]
            return "已关闭"
        raise SandboxError(f"未知工具：{name}")

    def handle(self, msg: dict) -> dict | None:
        if "id" not in msg:
            return None  # 通知（如 notifications/initialized）不用回
        mid, method, params = msg["id"], msg.get("method"), msg.get("params") or {}
        if method == "initialize":
            want = params.get("protocolVersion")
            res = {"protocolVersion": want if want in SUPPORTED else SUPPORTED[0],
                   "capabilities": {"tools": {}}, "serverInfo": {"name": "agent-sandbox", "version": "0.4.0"}}
        elif method == "ping":
            res = {}
        elif method == "tools/list":
            res = {"tools": TOOLS}
        elif method == "tools/call":
            try:
                text = self.call(params.get("name", ""), params.get("arguments") or {})
                res = {"content": [{"type": "text", "text": text}], "isError": False}
            except Exception as e:  # 工具出错按 MCP 约定放进结果里，让模型看得到、自己改
                res = {"content": [{"type": "text", "text": f"{type(e).__name__}: {e}"}], "isError": True}
        else:
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"不支持的方法：{method}"}}
        return {"jsonrpc": "2.0", "id": mid, "result": res}

    def close(self) -> None:
        for t in self.trees.values():
            t.close()
        self.trees.clear()


def serve(driver: str = "mini", stdin=None, stdout=None) -> int:
    stdin, stdout = stdin or sys.stdin, stdout or sys.stdout
    srv = Server(driver)
    try:
        for line in stdin:
            line = line.strip()
            if not line:
                continue
            try:
                reply = srv.handle(json.loads(line))
            except json.JSONDecodeError:
                reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "不是合法 JSON"}}
            except Exception:
                traceback.print_exc(file=sys.stderr)
                continue
            if reply is not None:
                stdout.write(json.dumps(reply, ensure_ascii=False) + "\n")
                stdout.flush()
    finally:
        srv.close()
    return 0
