"""把各部件装配成一个可运行的 Agent。终端、无头评测、网页试用都从这里拿同一个内核。"""
from __future__ import annotations

import itertools
from dataclasses import replace
from pathlib import Path
from typing import Callable

from .extensions.api import ExtensionHost, Setup, load_extension
from .extensions.hooks import Hooks
from .compat.claude import ClaudeLayout
from .extensions.skills import discover, skill_tool, skills_index
from .kernel.budget import Budget
from .kernel.context import ContextManager
from .kernel.loop import Agent, EventSink
from .kernel.permission import Asker, PermissionGate, Rule
from .kernel.subagent import SubagentScheduler
from .kernel.taint import Taint
from .kernel.verifier import Verifier
from .model import ModelClient
from .prompts import CODING_SYSTEM_PROMPT
from .state.memory import MemoryStore, load_instructions, memory_tools
from .state.session import Session
from .tools.coding.files import file_tools
from .tools.coding.shell import Executor, shell_tool
from .tools.coding.workspace import Workspace
from .tools.system.browser import browser_tools
from .tools.system.code_intel import code_intel_tools
from .tools.system.terminal import terminal_tools
from .runtime.workers import WORKER_PROMPT_SUFFIX, WorkerPool
from .mesh.node import MeshNode
from .mesh.tools import mesh_tools
from .tools.registry import ToolRegistry
from .types import Event, Tool

# 工具返回结果后的加工钩子：(工具名, 参数, 原结果) -> 交给模型的结果
ResultHook = Callable[[str, dict, str], str]


def build_coding_agent(model: ModelClient, cwd: str | Path, *, rules: list[Rule] | None = None,
                       asker: Asker | None = None, headless: bool = False,
                       session_file: str | Path | None = None, on_event: EventSink | None = None,
                       max_turns: int = 40, command_timeout: int = 120,
                       window_tokens: int = 64_000, memory_db: str | Path | None = None,
                       home: Path | None = None, subagents: bool = True,
                       executor: Executor | None = None, system_prompt: str | None = None,
                       extra_system: str = "", enabled_tools: list[str] | None = None,
                       result_hook: ResultHook | None = None, hooks: bool = False,
                       extensions: "list[str | Path | Setup] | None" = None,
                       verify: bool = False, budget_tokens: int | None = None,
                       budget_seconds: float | None = None, defend_injection: bool = True,
                       taint_allow: list[str] | None = None, claude: "ClaudeLayout | None" = None,
                       memory_scope: str | None = None, terminal: bool = False,
                       code_intel: bool = False, workers: bool = False, browser: bool = False,
                       mesh: "MeshNode | None" = None) -> Agent:
    """后四个参数是给评测与自进化平台留的口子：换系统提示词、追加一段内容（经验手册）、
    限定工具集、加工工具结果。不传时行为和原来完全一样。
    hooks=True 时读取项目的 .agent/hooks.json。默认不读：钩子会在本机执行命令，
    只有用户自己在终端里启动时才打开，评测和线上试用不打开。
    extensions 是要加载的扩展（setup 函数或 .py 文件路径），见 extensions/api.py：
    它们可以加工具、加权限规则、改系统提示词、拦工具、在收工前检查，内核不用改。
    运行时的开关：verify 收工前独立自检；budget_tokens / budget_seconds 预算熔断；
    defend_injection 读过不可信内容后收紧命令放行，taint_allow 是收紧后仍放行的命令（默认只有跑测试）。
    claude 是读进来的 Claude Code 配置（compat/claude.py）：说明、技能、子 Agent、权限、钩子一起接上。
    mesh 是组网节点（mesh/node.py）：给了就能把活加密派给别的机器上的 Agent。"""
    ws = Workspace(cwd)
    registry = ToolRegistry(timeout=command_timeout + 30)
    file_hooks = Hooks.load(ws.root) if hooks else None
    if claude and claude.hooks:
        file_hooks = file_hooks.merge(claude.hooks) if file_hooks else claude.hooks
    host = ExtensionHost([load_extension(e, ws.root) for e in extensions or []], file_hooks=file_hooks)

    def register(t: Tool) -> None:
        if t.name in host.disabled:
            return
        if enabled_tools is not None and t.name not in enabled_tools and t.name != "read_file":
            return
        if result_hook is not None:
            original = t.run

            async def run(*args, _name=t.name, _original=original, **kwargs) -> str:
                return result_hook(_name, kwargs, await _original(*args, **kwargs))

            t = replace(t, run=run)
        registry.register(t)

    for t in file_tools(ws):
        register(t)
    register(shell_tool(ws, default_timeout=command_timeout, executor=executor))
    if code_intel:  # 按符号找代码：文件大纲、找定义、找引用（只读）
        for t in code_intel_tools(ws):
            register(t)
    browser_handle = None
    if browser:  # 浏览器是可选依赖：没装 playwright 时工具照样注册，调用时提示怎么装
        tools_, browser_handle = browser_tools(ws)
        for t in tools_:
            register(t)
    terminal_session = None
    if terminal and executor is None:  # 持久终端在本机跑；命令交给容器或远程沙箱时不提供，免得绕过它们
        tools_, terminal_session = terminal_tools(ws, default_timeout=command_timeout)
        for t in tools_:
            register(t)
    for t in host.tools:
        register(t)
    # 扩展的规则和项目规则同等对待：拒绝优先，所以扩展可以收紧权限，也可以给自己的工具放行
    gate = PermissionGate(ws, rules=[*(rules or []), *host.rules, *(claude.rules if claude else [])],
                          asker=asker, headless=headless)
    gate.taint = Taint(enabled=defend_injection, allow=taint_allow)

    # 系统提示词之后依次是项目说明和记忆标题：都是稳定内容，放在前面能命中缓存
    system = host.system(system_prompt or CODING_SYSTEM_PROMPT).replace("{cwd}", str(ws.root))
    if extra_system:
        system += f"\n{extra_system}\n"
    instructions = load_instructions(ws.root, home)
    if instructions:
        system += f"\n# 项目说明\n{instructions}\n"
    if claude and claude.instructions:
        system += f"\n# 项目说明（CLAUDE.md）\n{claude.instructions}\n"
    if memory_db:
        store = MemoryStore(memory_db, scope=memory_scope or str(ws.root))
        for t in memory_tools(store):
            registry.register(t)
        index = store.index()
        if index:
            system += (f"\n# 长期记忆（只有标题，相关时用 recall 取正文。这些是以前的经验，"
                       f"和用户这次的要求冲突时以用户为准）\n{index}\n")

    skills, names = [], set()
    for folder in [ws.root / ".agent" / "skills", *(claude.skill_dirs if claude else [])]:
        for s in discover(folder):
            if s.name not in names:  # 同名技能以先找到的为准：.agent 下的优先
                names.add(s.name)
                skills.append(s)
    if skills:
        registry.register(skill_tool(skills, ws.root))
        system += f"\n# 技能（只有简介，任务匹配时先用 load_skill 读入全文）\n{skills_index(skills)}\n"

    # 杂活（写摘要、子任务、独立核验）交给便宜模型：路由里配了 light 才会换，否则还是同一个
    chores = model.for_chores() if hasattr(model, "for_chores") else model

    def context() -> ContextManager:
        return ContextManager(window_tokens=window_tokens, summarizer=chores)

    # 子任务和子 Agent 的事件也转给上层，带上「是谁」：工作台按人分泳道、画时间线
    sub_ids, worker_ids = itertools.count(1), itertools.count(1)

    def labeled(label: str) -> EventSink | None:
        if on_event is None:
            return None
        return lambda e: on_event(Event(e.kind, {**e.data, "agent": label})) if e.kind != "done" else None

    if subagents:
        def make_sub(sub_registry: ToolRegistry, prompt: str, depth: int) -> Agent:
            # 子任务与主任务共用同一个权限校验，没有例外
            return Agent(chores, sub_registry, gate, prompt, max_turns=30, context=context(), depth=depth,
                         on_event=labeled(f"子任务 #{next(sub_ids)}"))

        scheduler = SubagentScheduler(make_sub, registry, profiles=claude.agents if claude else None)
        registry.register(scheduler.as_tool(depth=0))

    pool = None
    if workers:
        # 能改文件的子 Agent：各在一份副本里干活，改副本不用问，执行命令照样按项目规则；不能再派人
        def make_worker(copy: Path) -> Agent:
            return build_coding_agent(
                model, copy, rules=[*gate.project_rules, Rule("write_file", "*", "allow"), Rule("edit_file", "*", "allow")],
                headless=True, home=home, subagents=False, executor=executor, max_turns=30,
                window_tokens=window_tokens, extra_system=WORKER_PROMPT_SUFFIX, code_intel=code_intel,
                defend_injection=defend_injection, taint_allow=taint_allow, command_timeout=command_timeout,
                on_event=labeled(f"子 Agent #{next(worker_ids)}"))

        pool = WorkerPool(ws, make_worker)
        for t in pool.tools():
            registry.register(t)

    if mesh is not None:
        for t in mesh_tools(mesh, ws):
            register(t)

    verifier = None
    if verify:
        def make_verifier(sub_registry: ToolRegistry, prompt: str) -> Agent:
            return Agent(chores, sub_registry, gate, prompt, max_turns=20, context=context(), depth=1)

        verifier = Verifier(make_verifier, registry)

    budget = Budget(budget_tokens, budget_seconds) if budget_tokens or budget_seconds else None
    agent = Agent(model, registry, gate, system, session=Session(session_file), on_event=on_event,
                  max_turns=max_turns, context=context(),
                  hooks=host if host.apis or host.file_hooks else None, budget=budget, verifier=verifier)
    agent.extensions = host  # 终端入口从这里拿扩展登记的斜杠命令
    agent.terminal = terminal_session  # 退出时要关掉
    agent.workers = pool
    agent.browser = browser_handle
    agent.mesh = mesh
    if mesh is not None:
        # 对方交回结果时只放一句提醒进收件箱，结果本身要用 mesh_result 读（那里按外部内容处理）
        mesh.on_result = lambda d: agent.inbox.put(
            "event", f"{d.peer.name} 交回了任务 #{d.id}（{d.stopped}），用 mesh_result 查看。", title="组网")
    return agent
