"""多模型接入和模型路由。

内核只认 ModelClient 这一个协议（model.py）。这里做两件事：

1. 协议适配。市面上的模型接口其实只有两种写法：
   - OpenAI 兼容的 /chat/completions：DeepSeek、通义千问、Kimi、智谱、Gemini 的兼容入口、本地 Ollama 都是这种；
   - Anthropic 的 /v1/messages：系统提示词单独放、工具结果是用户消息里的一个块、流式事件按「块」来。
   所以只要两个客户端，加一张「服务商 → 用哪种协议、地址是什么、密钥放在哪个环境变量」的表。

2. 路由。主循环用强模型；写摘要、子任务、独立核验这些活用便宜的模型（light）；
   主模型接口连续出错时换备用模型接着干（fallback），不让整个任务死在一家服务商身上。

写法统一是「服务商:模型名」，例如 deepseek:deepseek-chat、anthropic:<模型名>、ollama:qwen3。
配置可以写在项目的 .agent/models.json：
{"main": "deepseek:deepseek-chat", "light": "qwen:<模型名>", "fallback": ["kimi:<模型名>"]}
"""
from __future__ import annotations

import asyncio
import inspect
import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .model import ModelClient, ModelError, OpenAICompatModel
from .types import Message, ToolCall, Usage


@dataclass(frozen=True)
class Provider:
    protocol: str     # "openai" 或 "anthropic"
    base_url: str
    key_env: str      # 密钥从哪个环境变量读


PROVIDERS: dict[str, Provider] = {
    "deepseek": Provider("openai", "https://api.deepseek.com", "DEEPSEEK_API_KEY"),
    "qwen": Provider("openai", "https://dashscope.aliyuncs.com/compatible-mode/v1", "DASHSCOPE_API_KEY"),
    "kimi": Provider("openai", "https://api.moonshot.cn/v1", "MOONSHOT_API_KEY"),
    "glm": Provider("openai", "https://open.bigmodel.cn/api/paas/v4", "ZHIPU_API_KEY"),
    "openai": Provider("openai", "https://api.openai.com/v1", "OPENAI_API_KEY"),
    "gemini": Provider("openai", "https://generativelanguage.googleapis.com/v1beta/openai", "GEMINI_API_KEY"),
    "ollama": Provider("openai", "http://localhost:11434/v1", "OLLAMA_API_KEY"),
    "anthropic": Provider("anthropic", "https://api.anthropic.com", "ANTHROPIC_API_KEY"),
}


def make_model(spec: str | None = None) -> ModelClient:
    """按「服务商:模型名」造一个客户端。不传就沿用原来的环境变量（OPENAI_BASE_URL 等）。

    服务商的地址可以用 <服务商>_BASE_URL 覆盖（例如 OLLAMA_BASE_URL），走自己的中转也行。
    密钥先找服务商自己的环境变量，找不到再用 OPENAI_API_KEY，方便只配一个密钥的人。
    """
    spec = spec or os.environ.get("LLM_SPEC")
    if not spec:
        return OpenAICompatModel()
    name, _, model = spec.partition(":")
    p = PROVIDERS.get(name)
    if p is None:
        raise ValueError(f"不认识的服务商 {name}，可选：{', '.join(PROVIDERS)}")
    if not model:
        raise ValueError(f"{spec} 缺模型名，写成 {name}:<模型名>")
    base = os.environ.get(f"{name.upper()}_BASE_URL", p.base_url)
    key = os.environ.get(p.key_env) or os.environ.get("OPENAI_API_KEY", "")
    if p.protocol == "anthropic":
        return AnthropicModel(base_url=base, api_key=key, model=model)
    return OpenAICompatModel(base_url=base, api_key=key or "none", model=model)


# --- Anthropic 协议 -------------------------------------------------------------

def to_anthropic(messages: list[Message]) -> tuple[str, list[dict[str, Any]]]:
    """把内部消息（OpenAI 形状）翻成 Anthropic 的 system + messages。

    三处不同：系统提示词单独一个字段；工具结果放在用户消息里，用 tool_use_id 对上调用；
    同一角色连着的几条要并成一条（一轮里好几个工具结果，后面还跟着一条提醒，都在同一条用户消息里）。
    """
    system: list[str] = []
    out: list[dict[str, Any]] = []

    def push(role: str, blocks: list[dict[str, Any]]) -> None:
        if not blocks:
            return
        if out and out[-1]["role"] == role:
            out[-1]["content"].extend(blocks)
        else:
            out.append({"role": role, "content": list(blocks)})

    for m in messages:
        if m.role == "system":
            system.append(m.content)
        elif m.role == "tool":
            push("user", [{"type": "tool_result", "tool_use_id": m.tool_call_id, "content": m.content or "（空）"}])
        elif m.role == "assistant":
            blocks: list[dict[str, Any]] = [{"type": "text", "text": m.content}] if m.content else []
            blocks += [{"type": "tool_use", "id": c.id, "name": c.name, "input": c.arguments} for c in m.tool_calls]
            push("assistant", blocks or [{"type": "text", "text": "（空）"}])
        else:
            push("user", [{"type": "text", "text": m.content or "（空）"}])
    return "\n\n".join(system), out


def anthropic_tools(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """OpenAI 的 {"type":"function","function":{name,description,parameters}} → Anthropic 的 {name,description,input_schema}。"""
    return [{"name": t["function"]["name"], "description": t["function"].get("description", ""),
             "input_schema": t["function"].get("parameters") or {"type": "object", "properties": {}}}
            for t in tools]


def parse_anthropic_stream(lines, on_text=None, on_tool=None) -> tuple[Message, Usage]:
    """Anthropic 的流式事件按内容块编号到达：文本块、思考块、工具调用块各自拼。"""
    text: list[str] = []
    reasoning: list[str] = []
    blocks: dict[int, dict[str, str]] = {}
    usage = Usage()
    for raw in lines:
        line = (raw.decode() if isinstance(raw, bytes) else raw).strip()
        if not line.startswith("data:"):
            continue
        ev = json.loads(line[5:].strip())
        kind = ev.get("type")
        if kind == "message_start":
            u = (ev.get("message") or {}).get("usage") or {}
            usage.input = u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0) \
                + u.get("cache_creation_input_tokens", 0)
        elif kind == "content_block_start":
            b = ev.get("content_block") or {}
            if b.get("type") == "tool_use":
                blocks[ev["index"]] = {"id": b.get("id", ""), "name": b.get("name", ""), "args": ""}
        elif kind == "content_block_delta":
            d = ev.get("delta") or {}
            if d.get("type") == "text_delta":
                text.append(d["text"])
                if on_text:
                    on_text(d["text"])
            elif d.get("type") == "thinking_delta":
                reasoning.append(d.get("thinking", ""))
            elif d.get("type") == "input_json_delta" and ev.get("index") in blocks:
                slot = blocks[ev["index"]]
                slot["args"] += d.get("partial_json", "")
                if on_tool and d.get("partial_json"):
                    on_tool(ev["index"], slot["name"], d["partial_json"])
        elif kind == "message_delta":
            usage.output = ((ev.get("usage") or {}).get("output_tokens", usage.output))
        elif kind == "error":
            err = ev.get("error") or {}
            raise ModelError(f"模型接口流式返回错误：{err.get('type')}：{err.get('message')}",
                             retryable=err.get("type") in ("overloaded_error", "api_error", "rate_limit_error"))
        elif kind == "message_stop":
            break
    calls = []
    for i in sorted(blocks):
        slot = blocks[i]
        try:
            args = json.loads(slot["args"] or "{}")
        except json.JSONDecodeError:
            args = {"__raw__": slot["args"]}
        calls.append(ToolCall(id=slot["id"] or f"call_{i}", name=slot["name"], arguments=args))
    return Message("assistant", "".join(text), tool_calls=calls, reasoning="".join(reasoning)), usage


class AnthropicModel:
    """Anthropic Messages 接口的流式客户端，只用标准库。思考默认不开：开了要原样回传带签名的思考块。"""

    def __init__(self, base_url: str, api_key: str, model: str, max_tokens: int = 8192, timeout: float = 120):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.model = model
        self.max_tokens = max_tokens
        self.timeout = timeout

    def request_body(self, messages: list[Message], tools: list[dict[str, Any]]) -> dict[str, Any]:
        system, msgs = to_anthropic(messages)
        body: dict[str, Any] = {"model": self.model, "max_tokens": self.max_tokens, "messages": msgs,
                                "stream": True}
        if system:
            body["system"] = system
        if tools:
            body["tools"] = anthropic_tools(tools)
        return body

    async def chat(self, messages, tools, on_text=None, on_tool=None):
        return await asyncio.to_thread(self._chat_sync, messages, tools, on_text, on_tool)

    def _chat_sync(self, messages, tools, on_text, on_tool=None):
        req = urllib.request.Request(
            f"{self.base_url}/v1/messages", data=json.dumps(self.request_body(messages, tools)).encode(),
            headers={"Content-Type": "application/json", "x-api-key": self.api_key,
                     "anthropic-version": "2023-06-01"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return parse_anthropic_stream(resp, on_text, on_tool)
        except urllib.error.HTTPError as e:
            detail = e.read().decode(errors="replace")[:300]
            raise ModelError(f"模型接口返回 {e.code}：{detail}", retryable=e.code in (408, 429, 529) or e.code >= 500)
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            raise ModelError(f"模型接口连接失败：{e}")


# --- 路由 -----------------------------------------------------------------------

def _takes_on_tool(m: ModelClient) -> bool:
    try:
        return "on_tool" in inspect.signature(m.chat).parameters
    except (TypeError, ValueError):
        return False


@dataclass
class ModelRouter:
    """对内核来说它就是一个模型。主模型出错时按顺序换备用模型；light 给杂活用。

    换模型不改对话：内部消息格式是统一的，哪家的客户端自己负责翻译。
    记一笔 switches，界面和评测能看到这次任务换过几次模型。
    """
    main: ModelClient
    fallback: list[ModelClient] = field(default_factory=list)
    light: ModelClient | None = None
    switches: int = 0
    names: list[str] = field(default_factory=list)  # 和 [main, *fallback] 一一对应，只用于提示
    skip: int = 0  # 前面几个模型已经确定用不了（模型名写错、密钥不对），后面的请求直接跳过它们

    async def chat(self, messages, tools, on_text=None, on_tool=None):
        chain = [self.main, *self.fallback]
        last: ModelError | None = None
        for i in range(min(self.skip, len(chain) - 1), len(chain)):
            m = chain[i]
            try:
                kwargs = {"on_tool": on_tool} if on_tool and _takes_on_tool(m) else {}
                return await m.chat(messages, tools, on_text, **kwargs)
            except ModelError as e:
                last = e
                if i + 1 < len(chain):
                    self.switches += 1
                    if not e.retryable:  # 限流、超时下次还值得再试；请求本身被拒就别每轮都白打一次
                        self.skip = i + 1
        raise last  # type: ignore[misc]

    def for_chores(self) -> ModelClient:
        """写摘要、子任务、独立核验：有便宜模型就用便宜的，否则还是主模型。"""
        return self.light or self


def load_router(cwd: Path | None = None) -> ModelClient:
    """读 .agent/models.json（没有就看环境变量 LLM_SPEC / LLM_LIGHT_SPEC / LLM_FALLBACK_SPEC）。

    什么都没配时返回原来的单个客户端，行为不变。
    """
    conf: dict[str, Any] = {}
    f = (cwd or Path.cwd()) / ".agent" / "models.json"
    if f.is_file():
        conf = json.loads(f.read_text(encoding="utf-8"))
    main = conf.get("main") or os.environ.get("LLM_SPEC")
    light = conf.get("light") or os.environ.get("LLM_LIGHT_SPEC")
    fallback = conf.get("fallback") or [s for s in os.environ.get("LLM_FALLBACK_SPEC", "").split(",") if s]
    if not light and not fallback:
        return make_model(main)
    return ModelRouter(make_model(main), [make_model(s) for s in fallback],
                       make_model(light) if light else None, names=[main or "默认", *fallback])
