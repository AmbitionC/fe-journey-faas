"""SDK 和编辑器接入（ACP）：都用脚本化的假模型，不联网。"""
import asyncio

from agent.acp import AcpServer
from agent.build import build_coding_agent
from agent.model import ScriptedModel
from agent.sdk import open_agent
from agent.types import Message, ToolCall


def call(name, _id="c1", **args):
    return ToolCall(id=_id, name=name, arguments=args)


def say(text="", *calls):
    return Message("assistant", text, tool_calls=list(calls))


def test_sdk_streams_events_and_keeps_the_conversation(tmp_path):
    (tmp_path / "a.txt").write_text("hello")
    model = ScriptedModel([say("", call("read_file", path="a.txt")), say("读到了 hello"), say("还记得")])

    async def go():
        async with open_agent(tmp_path, model=model, claude=False) as a:
            kinds = [ev.kind async for ev in a.stream("读一下 a.txt")]
            first = a.outcome
            second = await a.run("你刚才读到了什么？")
            return kinds, first, second, a.agent.messages

    kinds, first, second, messages = asyncio.run(go())
    assert kinds[:2] == ["tool_start", "tool_end"] and kinds[-1] == "done"
    assert first.text == "读到了 hello" and second.text == "还记得"
    assert sum(1 for m in messages if m.role == "user") == 2      # 同一段对话


def test_sdk_is_headless_unless_you_answer(tmp_path):
    model = ScriptedModel([say("", call("run_command", command="echo hi")), say("好")])

    async def go(ask):
        a = open_agent(tmp_path, model=model, claude=False, ask=ask)
        out = await a.run("跑一下")
        return [m.content for m in out.messages if m.role == "tool"][0]

    assert "无头模式" in asyncio.run(go(None))
    model.replies = [say("", call("run_command", command="echo hi")), say("好")]
    asked = []

    async def ask(c, reason):
        asked.append(c.name)
        return "once"
    assert "hi" in asyncio.run(go(ask)) and asked == ["run_command"]


class FakeEditor:
    """假装是编辑器：收 Agent 写出来的每一行，遇到确认请求按预设回答。"""

    def __init__(self, answer="once"):
        self.lines = []
        self.answer = answer
        self.server = None

    def write(self, obj):
        self.lines.append(obj)
        if obj.get("method") == "session/request_permission":
            reply = {"jsonrpc": "2.0", "id": obj["id"],
                     "result": {"outcome": {"outcome": "selected", "optionId": self.answer}}}
            asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(self.server.handle(reply)))


def _acp(tmp_path, replies, answer="once"):
    editor = FakeEditor(answer)
    model = ScriptedModel(replies)
    server = AcpServer(editor.write, lambda cwd, asker: build_coding_agent(model, cwd, asker=asker, headless=False))
    editor.server = server

    async def go():
        await server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1}})
        await server.handle({"jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {"cwd": str(tmp_path), "mcpServers": []}})
        await server.handle({"jsonrpc": "2.0", "id": 3, "method": "session/prompt",
                             "params": {"sessionId": "s1", "prompt": [{"type": "text", "text": "建一个文件"}]}})
        while server._tasks:
            await asyncio.sleep(0.01)
    asyncio.run(go())
    return editor.lines


def test_acp_session_streams_tool_calls_and_asks_the_editor(tmp_path):
    lines = _acp(tmp_path, [say("好的", call("write_file", path="x.txt", content="1")), say("建好了")])
    assert lines[0]["result"]["protocolVersion"] == 1 and lines[1]["result"]["sessionId"] == "s1"
    updates = [l["params"]["update"] for l in lines if l.get("method") == "session/update"]
    kinds = [u["sessionUpdate"] for u in updates]
    assert "agent_message_chunk" in kinds and "tool_call" in kinds and "tool_call_update" in kinds
    ask = next(l for l in lines if l.get("method") == "session/request_permission")
    assert ask["params"]["toolCall"]["kind"] == "edit"
    assert (tmp_path / "x.txt").read_text() == "1"
    assert lines[-1] == {"jsonrpc": "2.0", "id": 3, "result": {"stopReason": "end_turn"}}


def test_acp_reject_in_editor_means_not_done(tmp_path):
    lines = _acp(tmp_path, [say("", call("write_file", path="x.txt", content="1")), say("没建")], answer="deny")
    assert not (tmp_path / "x.txt").exists()
    upd = [l["params"]["update"] for l in lines if l.get("method") == "session/update"
           and l["params"]["update"]["sessionUpdate"] == "tool_call_update"]
    assert upd[0]["status"] == "failed"


def test_acp_unknown_method_is_an_error_not_a_crash(tmp_path):
    out = []
    server = AcpServer(out.append, lambda cwd, asker: None)
    asyncio.run(server.handle({"jsonrpc": "2.0", "id": 9, "method": "session/load", "params": {}}))
    assert out[0]["error"]["code"] == -32601


def test_acp_over_real_stdio():
    import json
    import subprocess
    import sys
    p = subprocess.run([sys.executable, "-m", "agent.acp"], input=json.dumps(
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1}}) + "\n",
        capture_output=True, text=True, timeout=30)
    reply = json.loads(p.stdout.splitlines()[0])
    assert reply["id"] == 1 and reply["result"]["agentInfo"]["name"] == "general-agent"
