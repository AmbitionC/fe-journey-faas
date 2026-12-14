"""多模型接入和路由：协议翻译、流式解析、按配置造客户端、出错换模型、杂活交给便宜模型。"""
import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from agent.build import build_coding_agent
from agent.kernel.permission import Rule
from agent.model import ModelError, OpenAICompatModel, ScriptedModel
from agent.providers import (AnthropicModel, ModelRouter, anthropic_tools, load_router, make_model,
                             parse_anthropic_stream, to_anthropic)
from agent.types import Message, ToolCall


def call(name, cid="c1", **args):
    return ToolCall(cid, name, args)


def sse(*events):
    lines = []
    for e in events:
        lines += [f"event: {e['type']}", f"data: {json.dumps(e, ensure_ascii=False)}", ""]
    return lines


# --- 协议翻译 ------------------------------------------------------------------

def test_to_anthropic_splits_system_and_groups_tool_results():
    msgs = [
        Message("system", "你是助手"),
        Message("user", "修 bug"),
        Message("assistant", "先看看", [call("read_file", "a", path="x.py"), call("read_file", "b", path="y.py")]),
        Message("tool", "x 的内容", tool_call_id="a"),
        Message("tool", "y 的内容", tool_call_id="b"),
        Message("user", "[你上一步之后收到的新消息] 别动测试"),
    ]
    system, out = to_anthropic(msgs)
    assert system == "你是助手"
    assert [m["role"] for m in out] == ["user", "assistant", "user"]
    assert out[1]["content"][1] == {"type": "tool_use", "id": "a", "name": "read_file", "input": {"path": "x.py"}}
    # 两个工具结果和插进来的那句话在同一条用户消息里，结果在前
    kinds = [b["type"] for b in out[2]["content"]]
    assert kinds == ["tool_result", "tool_result", "text"]
    assert out[2]["content"][0]["tool_use_id"] == "a"


def test_to_anthropic_never_sends_empty_content():
    _, out = to_anthropic([Message("user", ""), Message("assistant", ""), Message("tool", "", tool_call_id="a")])
    for m in out:
        for b in m["content"]:
            assert b.get("text", b.get("content")) != ""


def test_anthropic_tools_shape():
    t = {"type": "function", "function": {"name": "read_file", "description": "读文件",
                                          "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}}
    assert anthropic_tools([t]) == [{"name": "read_file", "description": "读文件",
                                     "input_schema": t["function"]["parameters"]}]


def test_parse_anthropic_stream_text_tool_and_usage():
    texts, parts = [], []
    reply, usage = parse_anthropic_stream(sse(
        {"type": "message_start", "message": {"usage": {"input_tokens": 120, "cache_read_input_tokens": 30}}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "我先"}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "读文件"}},
        {"type": "content_block_start", "index": 1,
         "content_block": {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {}}},
        {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": '{"pa'}},
        {"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": 'th": "a.py"}'}},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 42}},
        {"type": "message_stop"},
    ), texts.append, lambda i, n, p: parts.append((i, n, p)))
    assert reply.content == "我先读文件" and texts == ["我先", "读文件"]
    assert reply.tool_calls == [ToolCall("toolu_1", "read_file", {"path": "a.py"})]
    assert parts[0] == (1, "read_file", '{"pa')
    assert (usage.input, usage.output) == (150, 42)


def test_parse_anthropic_stream_error_event():
    with pytest.raises(ModelError) as e:
        parse_anthropic_stream(sse({"type": "error", "error": {"type": "overloaded_error", "message": "忙"}}))
    assert e.value.retryable


# --- 真走一遍 HTTP ---------------------------------------------------------------

def test_anthropic_model_over_http():
    seen = {}

    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            seen["path"] = self.path
            seen["headers"] = {k.lower(): v for k, v in self.headers.items()}
            seen["body"] = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for chunk in sse(
                {"type": "message_start", "message": {"usage": {"input_tokens": 9}}},
                {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "好的"}},
                {"type": "message_delta", "delta": {}, "usage": {"output_tokens": 2}},
                {"type": "message_stop"},
            ):
                self.wfile.write(chunk.encode() + b"\n")

        def log_message(self, *a):
            pass

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        m = AnthropicModel(f"http://127.0.0.1:{srv.server_port}", "k-test", "some-model")
        reply, usage = asyncio.run(m.chat([Message("system", "规矩"), Message("user", "你好")], []))
    finally:
        srv.shutdown()
    assert reply.content == "好的" and (usage.input, usage.output) == (9, 2)
    assert seen["path"] == "/v1/messages"
    assert seen["headers"]["x-api-key"] == "k-test" and seen["headers"]["anthropic-version"]
    assert seen["body"]["system"] == "规矩" and seen["body"]["stream"] is True
    assert "tools" not in seen["body"]


# --- 按配置造客户端 ---------------------------------------------------------------

def test_make_model_specs(monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "ds")
    m = make_model("deepseek:deepseek-chat")
    assert isinstance(m, OpenAICompatModel) and m.base_url == "https://api.deepseek.com" and m.api_key == "ds"
    monkeypatch.setenv("OLLAMA_BASE_URL", "http://box:11434/v1")
    assert make_model("ollama:qwen3").base_url == "http://box:11434/v1"
    a = make_model("anthropic:some-model")
    assert isinstance(a, AnthropicModel) and a.model == "some-model"
    with pytest.raises(ValueError):
        make_model("nobody:x")
    with pytest.raises(ValueError):
        make_model("deepseek")


def test_make_model_without_spec_keeps_old_behaviour(monkeypatch):
    monkeypatch.delenv("LLM_SPEC", raising=False)
    assert isinstance(make_model(), OpenAICompatModel)


def test_load_router_reads_project_file(tmp_path, monkeypatch):
    for k in ("LLM_SPEC", "LLM_LIGHT_SPEC", "LLM_FALLBACK_SPEC"):
        monkeypatch.delenv(k, raising=False)
    assert isinstance(load_router(tmp_path), OpenAICompatModel)
    (tmp_path / ".agent").mkdir()
    (tmp_path / ".agent" / "models.json").write_text(json.dumps(
        {"main": "deepseek:deepseek-chat", "light": "ollama:qwen3", "fallback": ["anthropic:some-model"]}))
    r = load_router(tmp_path)
    assert isinstance(r, ModelRouter) and isinstance(r.fallback[0], AnthropicModel)
    assert r.for_chores() is r.light


# --- 路由 -----------------------------------------------------------------------

def test_router_switches_to_fallback_when_main_fails():
    main = ScriptedModel([ModelError("503", retryable=True)])
    backup = ScriptedModel([Message("assistant", "备用模型回答")])
    r = ModelRouter(main, [backup])
    reply, _ = asyncio.run(r.chat([Message("user", "hi")], []))
    assert reply.content == "备用模型回答" and r.switches == 1


def test_router_stops_retrying_a_model_that_rejects_the_request():
    main = ScriptedModel([ModelError("模型不存在", retryable=False)])
    backup = ScriptedModel([Message("assistant", "一"), Message("assistant", "二")])
    r = ModelRouter(main, [backup])
    asyncio.run(r.chat([Message("user", "hi")], []))
    reply, _ = asyncio.run(r.chat([Message("user", "hi")], []))
    assert reply.content == "二" and len(main.seen) == 1 and r.switches == 1


def test_router_raises_when_every_model_fails():
    r = ModelRouter(ScriptedModel([ModelError("a")]), [ScriptedModel([ModelError("b", retryable=False)])])
    with pytest.raises(ModelError) as e:
        asyncio.run(r.chat([Message("user", "hi")], []))
    assert str(e.value) == "b"


def test_chores_go_to_light_model(tmp_path):
    """主循环用主模型，独立核验用便宜模型。"""
    (tmp_path / "m.py").write_text("x = 1\n")
    main = ScriptedModel([
        Message("assistant", "", [call("write_file", path="m.py", content="x = 2\n")]),
        Message("assistant", "改好了"),
    ])
    light = ScriptedModel([Message("assistant", '{"pass": true, "missing": ""}')])
    agent = build_coding_agent(ModelRouter(main, light=light), tmp_path, verify=True,
                               rules=[Rule("write_file", "*", "allow")])
    out = asyncio.run(agent.run("把 x 改成 2"))
    assert out.text == "改好了" and len(main.seen) == 2 and len(light.seen) == 1
    assert "核验员" in light.seen[0][0].content
