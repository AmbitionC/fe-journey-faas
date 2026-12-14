"""扩展接口：不改内核，用一个 Python 文件把这个 Agent 改造成另一个 Agent。

技能、斜杠命令、命令行钩子都是“往里加内容”，而定制一个 Agent 往往要同时动好几处：
加几个领域工具、换掉系统提示词里的角色、收紧权限、在它想收工的时候检查交付物合不合格。
扩展接口把这几处收成一个入口。一个扩展就是一个带 setup(api) 函数的 Python 文件：

    def setup(api):
        api.system("你是一名代码评审员……")
        api.rule("write_file", "*", "deny")

        @api.tool(read_only=True)
        async def changed_files() -> str:
            '''列出这次改动涉及的文件。'''
            ...

        @api.on("stop")
        async def must_report(final_text):
            return None if findings else "还没有提交评审结论，请先调用 submit_review。"

内核只认六个扩展点，定制都从这里接进去，内核代码一行不用改：

- api.system(text)：往系统提示词里加一段；replace=True 时整段换掉默认的角色说明
- api.tool(...)：注册一个工具，写法和内置工具一样（函数签名加文档字符串）；照样要过权限校验
- api.rule(tool, pattern, decision)：加一条权限规则，和项目规则同等对待，拒绝优先
- api.disable(*names)：拿掉用不着的内置工具
- api.on("before_tool" | "after_tool" | "stop")：工具执行前拦截、执行后改写结果、收工前检查
- api.command(name, body)：加一条斜杠命令

扩展是在本机进程里直接执行的代码，所以和命令行钩子一样：只有用户自己启动时才加载，
评测和线上试用只加载代码里明确传进去的扩展，不读项目目录里的文件。
"""
from __future__ import annotations

import importlib.util
import inspect
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Literal

from ..kernel.permission import Rule
from ..tools.registry import tool as make_tool
from ..types import Tool, ToolCall
from .commands import Command

EventName = Literal["before_tool", "after_tool", "stop"]
Setup = Callable[["ExtensionAPI"], Any]
MAX_STOP_NUDGES = 2  # 收工检查最多把 Agent 叫回去几次，防止扩展和模型互相卡死


@dataclass
class ExtensionAPI:
    """交给扩展的 setup 函数的对象。扩展只能通过它登记东西，拿不到内核本身。"""
    name: str
    cwd: Path
    tools: list[Tool] = field(default_factory=list)
    system_parts: list[str] = field(default_factory=list)
    system_override: str | None = None
    rules: list[Rule] = field(default_factory=list)
    disabled: set[str] = field(default_factory=set)
    commands: dict[str, Command] = field(default_factory=dict)
    handlers: dict[str, list[Callable]] = field(default_factory=dict)

    def system(self, text: str, replace: bool = False) -> None:
        if replace:
            self.system_override = text
        else:
            self.system_parts.append(text)

    def tool(self, fn: Callable | None = None, *, read_only: bool = False, name: str | None = None,
             allow: bool = False, untrusted: bool = False):
        """read_only 的工具默认放行、可以并行；会改东西的工具默认要用户确认。
        allow=True 表示这个工具只动扩展自己的状态（比如登记一条结论），不用每次都问。
        untrusted=True 表示它返回外部写的内容（工单、网页、聊天记录），结果会打上不可信标记，见 kernel/taint.py。"""
        def register(f: Callable) -> Callable:
            t = make_tool(read_only=read_only, name=name, untrusted=untrusted)(f)
            self.tools.append(t)
            if allow:
                self.rule(t.name, "*", "allow")
            return f
        return register(fn) if fn is not None else register

    def rule(self, tool: str, pattern: str, decision: Literal["allow", "deny"]) -> None:
        self.rules.append(Rule(tool, pattern, decision))

    def disable(self, *names: str) -> None:
        self.disabled.update(names)

    def command(self, name: str, body: str, description: str = "") -> None:
        self.commands[name] = Command(name, description, body)

    def on(self, event: EventName):
        if event not in ("before_tool", "after_tool", "stop"):
            raise ValueError(f"没有名为 {event} 的扩展点。可用的有：before_tool、after_tool、stop")

        def register(f: Callable) -> Callable:
            self.handlers.setdefault(event, []).append(f)
            return f
        return register


async def _call(fn: Callable, *args) -> Any:
    out = fn(*args)
    return await out if inspect.isawaitable(out) else out


class ExtensionHost:
    """把所有扩展登记的东西合在一起，交给装配函数和执行循环。

    它和命令行钩子（hooks.py）长着同样的 before / after 两个方法，所以执行循环不用区分两者；
    多出来的 stop 是收工前检查：返回一段话就把 Agent 叫回去继续干。
    """

    def __init__(self, apis: list[ExtensionAPI], file_hooks=None):
        self.apis = apis
        self.file_hooks = file_hooks  # 项目的 .agent/hooks.json，有就排在扩展后面跑
        self.stop_nudges = 0

    def _handlers(self, event: str) -> list[tuple[str, Callable]]:
        return [(a.name, h) for a in self.apis for h in a.handlers.get(event, [])]

    @property
    def tools(self) -> list[Tool]:
        return [t for a in self.apis for t in a.tools]

    @property
    def rules(self) -> list[Rule]:
        return [r for a in self.apis for r in a.rules]

    @property
    def disabled(self) -> set[str]:
        return set().union(*(a.disabled for a in self.apis)) if self.apis else set()

    @property
    def commands(self) -> dict[str, Command]:
        return {k: v for a in self.apis for k, v in a.commands.items()}

    def system(self, default: str) -> str:
        """最后一个要求整段替换的扩展说了算，其余扩展追加的段落依次接在后面。"""
        base = next((a.system_override for a in reversed(self.apis) if a.system_override), default)
        return "\n".join([base, *(p for a in self.apis for p in a.system_parts)])

    async def before(self, call: ToolCall) -> str | None:
        for name, handler in self._handlers("before_tool"):
            reason = await _call(handler, call)
            if reason:
                return (f"这次操作被扩展 {name} 拦下了：{reason}\n"
                        "请不要重试同样的操作，换一种方式继续，或者向用户说明情况。")
        return await self.file_hooks.before(call) if self.file_hooks else None

    async def after(self, call: ToolCall, result: str) -> str:
        for _, handler in self._handlers("after_tool"):
            changed = await _call(handler, call, result)
            if isinstance(changed, str):
                result = changed
        return await self.file_hooks.after(call, result) if self.file_hooks else result

    async def stop(self, final_text: str) -> str | None:
        """Agent 想收工时调用。返回要补做的事；没有意见或已经叫回去太多次，返回 None 放行。"""
        if self.stop_nudges >= MAX_STOP_NUDGES:
            return None
        for name, handler in self._handlers("stop"):
            todo = await _call(handler, final_text)
            if todo:
                self.stop_nudges += 1
                return f"[扩展 {name} 的收工检查没有通过]\n{todo}"
        if self.file_hooks and hasattr(self.file_hooks, "stop"):
            todo = await self.file_hooks.stop(final_text)
            if todo:
                self.stop_nudges += 1
                return todo
        return None


def load_extension(source: "str | Path | Setup", cwd: Path) -> ExtensionAPI:
    """source 可以是 setup 函数，也可以是一个定义了 setup 的 .py 文件路径。"""
    if callable(source):
        api = ExtensionAPI(getattr(source, "__module__", "extension").rsplit(".", 1)[-1], cwd)
        source(api)
        return api
    path = Path(source).resolve()
    spec = importlib.util.spec_from_file_location(f"agent_ext_{path.stem}", path)
    if spec is None or spec.loader is None:
        raise ValueError(f"加载不了扩展 {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    if not callable(getattr(module, "setup", None)):
        raise ValueError(f"扩展 {path.name} 里没有 setup(api) 函数")
    name = path.parent.name if path.stem in ("extension", "__init__") else path.stem
    api = ExtensionAPI(name, cwd)
    module.setup(api)
    return api


def discover_extensions(cwd: Path) -> list[Path]:
    """项目目录里的扩展：.agent/extensions/*.py，按文件名排序加载。"""
    folder = cwd / ".agent" / "extensions"
    return sorted(p for p in folder.glob("*.py") if not p.name.startswith("_")) if folder.is_dir() else []
