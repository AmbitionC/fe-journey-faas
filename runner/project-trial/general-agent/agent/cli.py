"""终端入口。

    python -m agent.cli                 交互模式
    python -m agent.cli -p "修好测试"    无头模式，执行一条任务后退出
    python -m agent.cli --dream         整理长期记忆后退出

交互模式里以 / 开头的是命令：/help 列出全部，/plan <任务> 先出计划再动手，/dream 整理记忆，
其余来自项目的 .agent/commands/*.md。

交互模式是常驻的：Agent 干活时你可以接着打字插话（runtime/terminal.py）；它收工后也不退出，
自己定的闹钟到点、后台命令结束、--watch 盯着的文件被改，都会把它叫醒接着干（runtime/resident.py）。
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from pathlib import Path

from .build import build_coding_agent
from .compat.claude import load_claude
from .extensions.api import discover_extensions
from .extensions.commands import discover_commands, parse
from .extensions.mcp_client import mount_all
from .kernel.permission import Answer, Rule
from .providers import load_router, make_model
from .runtime.resident import Resident
from .tools.system.docker import DockerExecutor
from .runtime.terminal import HINT, Terminal, pump
from .evolve.reflect import accept, proposals, reflect, reject, worth_reflecting
from .state.dream import consolidate
from .state.memory import MemoryStore
from .types import Event, ToolCall

DIM, BOLD, YELLOW, RED, RESET = "\033[2m", "\033[1m", "\033[33m", "\033[31m", "\033[0m"

PLAN_PROMPT = """先不要动手。用只读的工具把相关代码看清楚，然后给出一份计划：
要改哪些文件、每处怎么改、改完怎么验证、有哪些拿不准需要我确认的地方。只输出计划。

任务：{task}"""
EXECUTE_PROMPT = "计划可以，按它执行。{note}"
BUILTIN = {"help": "列出所有命令", "plan": "先出计划，你同意后再动手：/plan <任务>", "dream": "整理长期记忆",
           "skills": "看复盘攒下的技能草稿", "accept": "接受一个技能草稿：/accept <名字>",
           "reject": "删掉一个技能草稿：/reject <名字>"}


async def after_task(agent, args, cwd: Path, outcome, task: str) -> None:
    """--reflect 打开时，不顺的任务做完复盘一次：教训进记忆，能重复的流程出技能草稿。"""
    if not args.reflect or outcome is None or not worth_reflecting(outcome.stopped, outcome.turns, agent.messages):
        return
    print(f"{DIM}复盘中……{RESET}", flush=True)
    try:
        r = await reflect(agent.messages, agent.model, MemoryStore(MEMORY_DB, scope=str(cwd)),
                          cwd / ".agent" / "skills", task)
    except Exception as e:  # 复盘失败只提示，不影响下一个任务
        print(f"{YELLOW}复盘没做成：{type(e).__name__}: {e}{RESET}")
        return
    print(f"{DIM}{r.report()}{RESET}")


async def plan_then_run(agent, task: str, confirm) -> None:
    """计划模式：权限校验先切到只读，模型交出计划；用户同意后放开权限校验再执行。
    confirm(计划文本) 返回 None 表示放弃，返回字符串表示同意（可以带一句补充要求）。"""
    agent.gate.plan_mode = True
    try:
        outcome = await agent.run(PLAN_PROMPT.format(task=task))
    finally:
        agent.gate.plan_mode = False      # 无论计划阶段怎么结束，都不能把权限校验留在只读状态
    note = await confirm(outcome.text)
    if note is not None:
        await agent.run(EXECUTE_PROMPT.format(note=f"补充要求：{note}" if note else "").strip())


MEMORY_DB = Path.home() / ".agent" / "memory.db"


def load_rules(cwd: Path) -> list[Rule]:
    """项目规则：项目目录下的 .agent/rules.json，可以提交到仓库。"""
    path = cwd / ".agent" / "rules.json"
    if not path.is_file():
        return []
    return [Rule(r["tool"], r["pattern"], r["decision"]) for r in json.loads(path.read_text(encoding="utf-8"))]


def render(event: Event) -> None:
    d = event.data
    if "agent" in d:  # 子任务、子 Agent 的事件：只报它用了什么工具，话留给它交回的结论
        if event.kind == "tool_start":
            print(f"\n{DIM}  [{d['agent']}] ▸ {d['name']} {json.dumps(d['arguments'], ensure_ascii=False)[:120]}{RESET}",
                  flush=True)
        elif event.kind == "tool_end" and d["denied"]:
            print(f"{RED}  [{d['agent']}] {d['result'].strip()[:120]}{RESET}", flush=True)
        return
    if event.kind == "text_delta":
        print(d["text"], end="", flush=True)
    elif event.kind == "tool_start":
        args = json.dumps(d["arguments"], ensure_ascii=False)
        print(f"\n{DIM}▸ {d['name']} {args[:160]}{RESET}", flush=True)
    elif event.kind == "tool_end":
        first = d["result"].strip().splitlines()[0] if d["result"].strip() else ""
        color = RED if d["denied"] else DIM
        print(f"{color}  {first[:160]}{RESET}", flush=True)
    elif event.kind == "injected":
        for n in d["notes"]:
            print(f"\n{YELLOW}✉ {n['source']}{(' ' + n['title']) if n['title'] else ''}：{n['text'][:160]}{RESET}",
                  flush=True)
    elif event.kind == "verify":
        if d["phase"] == "start":
            print(f"\n{DIM}▸ 独立核验：{'、'.join(d['changed'])}{RESET}", flush=True)
        else:
            verdict = "通过" if d["passed"] else "放行（退回次数到上限）" if d["gave_up"] else f"没通过：{d['missing']}"
            print(f"{DIM}  核验{verdict}{RESET}", flush=True)


def terminal_asker(term: Terminal):
    async def ask(call: ToolCall, reason: str) -> Answer:
        print(f"\n{YELLOW}{BOLD}需要确认{RESET} {call.name}")
        for key, value in call.arguments.items():
            text = str(value)
            print(f"  {key}: {text if len(text) < 600 else text[:600] + '……'}")
        if reason:
            print(f"  {DIM}{reason}{RESET}")
        choice = (await term.ask("  [y] 同意这一次  [a] 本会话同类不再问  [n] 拒绝 > ")).strip().lower()
        if choice == "y":
            return Answer("once")
        if choice == "a":
            return Answer("always")
        return Answer("deny", (await term.ask("  想对它说什么（可留空）> ")).strip())
    return ask


async def main_async(args: argparse.Namespace) -> int:
    cwd = Path(args.cwd).resolve()
    model = make_model(args.model) if args.model else load_router(cwd)
    if args.dream:
        print(await consolidate(MemoryStore(MEMORY_DB, scope=str(cwd)), model))
        return 0
    session_file = cwd / ".agent" / "sessions" / f"{time.strftime('%Y%m%d-%H%M%S')}.jsonl"
    headless = args.prompt is not None
    term = None if headless else Terminal(write=lambda text: print(text, end="" if text.endswith("> ") else "\n",
                                                                     flush=True))
    rules = load_rules(cwd) + [Rule("run_command", p, "allow") for p in args.allow]
    # Claude Code 的配置（CLAUDE.md、.claude/、.mcp.json）和插件：有就读，换什么模型都照样生效
    plugin_dir = cwd / ".agent" / "plugins"
    plugins = [*(sorted(p for p in plugin_dir.iterdir() if p.is_dir()) if plugin_dir.is_dir() else []),
               *(Path(p).resolve() for p in args.plugin)]
    claude = None if args.no_claude else load_claude(cwd, plugins=plugins)
    if claude and not claude.empty:
        print(f"{DIM}已读入 Claude Code 配置：{len(claude.skill_dirs)} 个技能目录、{len(claude.commands)} 条命令、"
              f"{len(claude.agents)} 个子 Agent、{len(claude.rules)} 条权限规则、{len(claude.mcp)} 个 MCP 服务{RESET}")
    for w in claude.warnings if claude else []:
        print(f"{YELLOW}{w}{RESET}")
    mesh = None
    if args.mesh:  # 组网：把活加密派给别的机器上的 Agent（mesh/），派活要先在信任名单里核对过指纹
        from .mesh.profile import Profile
        mesh = Profile.open(args.mesh_name, "派活的主 Agent", accepts_tasks=False).node(args.mesh, args.mesh_token)
        rules += [Rule("mesh_delegate", p, "allow") for p in args.mesh_allow]
        if args.mesh_allow:  # 点名放行了派活，也就放行合并对方交回的改动（期间本地改过的文件照样不合）
            rules.append(Rule("mesh_merge", "*", "allow"))
        print(f"{DIM}已加入组网 {args.mesh}，我的指纹 {mesh.me.fingerprint}{RESET}")
    agent = build_coding_agent(
        model, cwd, rules=rules, headless=headless, mesh=mesh,
        asker=None if headless else terminal_asker(term),
        session_file=session_file, on_event=render, max_turns=args.max_turns,
        memory_db=MEMORY_DB, hooks=True, verify=args.verify, claude=claude,
        terminal=not args.docker, code_intel=True, workers=True, browser=args.browser,
        executor=DockerExecutor(args.docker, network=args.docker_network) if args.docker else None,
        budget_tokens=args.budget_tokens, budget_seconds=args.budget_minutes * 60 if args.budget_minutes else None,
        # 项目目录里的扩展和命令行点名的扩展都加载：和钩子一样，是用户自己放在本机的代码
        extensions=[*discover_extensions(cwd), *(Path(p).resolve() for p in args.ext)])
    mcp_file = cwd / ".agent" / "mcp.json"
    servers = dict(claude.mcp) if claude else {}
    if mcp_file.is_file():
        servers.update(json.loads(mcp_file.read_text(encoding="utf-8")).get("mcpServers") or {})
    mcp_sessions = []
    if servers:
        mcp_sessions, warnings = await mount_all({"mcpServers": servers}, agent.registry)
        for w in warnings:
            print(f"{YELLOW}{w}{RESET}")
    agent.claude_commands = claude.commands if claude else {}
    resident = None
    if not headless:
        resident = Resident(agent, state_dir=cwd / ".agent" / "runtime").install()
        for path in args.watch:
            resident.watch(cwd / path)
    mesh_task = asyncio.ensure_future(mesh.serve(wait=5)) if mesh else None  # 一直收信：对方交回的结果
    try:
        return await interact(agent, args, headless, cwd, session_file, term, resident)
    finally:
        if resident:
            await resident.close()
        for s in mcp_sessions:
            await s.close()
        if agent.terminal:
            await agent.terminal.close()
        if agent.browser:
            await agent.browser.close()
        if agent.workers:
            agent.workers.close()
        if mesh_task:
            mesh.stop()
            mesh_task.cancel()


async def next_input(term: Terminal, agent) -> str | None:
    """空闲时等两样东西，谁先来算谁：你输入的下一行，或者收件箱里的消息（闹钟、后台任务、文件变化）。
    返回 None 表示输入结束；返回空字符串表示是收件箱把 Agent 叫醒了。"""
    line = asyncio.ensure_future(term.next_line())
    wake = asyncio.ensure_future(agent.inbox.wait())
    done, _ = await asyncio.wait({line, wake}, return_when=asyncio.FIRST_COMPLETED)
    if line in done:
        wake.cancel()
        return line.result()
    line.cancel()  # 取消一个还没拿到行的 get 不会丢行
    return "" if len(agent.inbox) else await next_input(term, agent)


async def interact(agent, args, headless, cwd, session_file, term=None, resident=None) -> int:
    if headless:
        outcome = await agent.run(args.prompt)
        await after_task(agent, args, cwd, outcome, args.prompt)
        switched = getattr(agent.model, "switches", 0)
        print(f"\n{DIM}[{outcome.stopped} · {outcome.turns} 轮 · 输入 {outcome.usage.input} 输出 {outcome.usage.output}"
              f"{f' · 换过 {switched} 次模型' if switched else ''}]{RESET}")
        return 0 if outcome.stopped == "finished" else 1
    commands = {**getattr(agent, "claude_commands", {}), **agent.extensions.commands,
                **discover_commands(cwd / ".agent" / "commands")}
    print(f"{BOLD}通用 Agent · 编程模式{RESET}  项目目录 {cwd}\n输入任务开始，输入 exit 退出，/help 看命令。\n{DIM}{HINT}{RESET}")
    skills_dir = cwd / ".agent" / "skills"
    if args.dream_idle:  # 空闲够久就整理一次记忆，像睡觉时整理白天的事
        async def dream() -> None:
            print(f"\n{DIM}[空闲整理记忆] "
                  f"{await consolidate(MemoryStore(MEMORY_DB, scope=str(cwd)), agent.model, skills_dir)}{RESET}")
        resident.on_idle(args.dream_idle * 60, dream)
    resident.start()

    async def confirm(plan: str) -> str | None:
        answer = (await term.ask(f"\n{YELLOW}按这个计划执行？{RESET}[回车] 执行  [n] 放弃  或直接写补充要求 > ")).strip()
        return None if answer.lower() == "n" else answer
    while True:
        print(f"\n{BOLD}>{RESET} ", end="", flush=True)
        try:
            task = await next_input(term, agent)
        except KeyboardInterrupt:
            break
        if task is None or task.strip() in ("exit", "quit"):
            break
        task = task.strip()
        if task == "" and len(agent.inbox):
            print(f"{DIM}（被叫醒了）{RESET}")
            await run_with_pump(agent, term, asyncio.ensure_future(agent.resume()), session_file)
            resident.mark_busy()
            continue
        if not task:
            continue
        slash = parse(task)
        if slash and slash[0] == "help":
            for name, desc in {**BUILTIN, **{c.name: c.description for c in commands.values()}}.items():
                print(f"  /{name:<10} {desc}")
            continue
        if slash and slash[0] == "dream":
            print(await consolidate(MemoryStore(MEMORY_DB, scope=str(cwd)), agent.model, skills_dir))
            continue
        if slash and slash[0] == "skills":
            found = proposals(skills_dir)
            for p in found:
                print(f"  {p.parent.name}  {p}")
            print("" if found else f"{DIM}还没有技能草稿。{RESET}", end="\n" if not found else "")
            continue
        if slash and slash[0] in ("accept", "reject"):
            print((accept if slash[0] == "accept" else reject)(skills_dir, slash[1]))
            continue
        if slash and slash[0] == "plan" and slash[1]:
            run = asyncio.create_task(plan_then_run(agent, slash[1], confirm))
        elif slash and slash[0] in commands:
            run = asyncio.create_task(agent.run(commands[slash[0]].expand(slash[1])))
        elif slash:
            print(f"{YELLOW}没有 /{slash[0]} 这个命令，/help 看有哪些。{RESET}")
            continue
        else:
            run = asyncio.create_task(agent.run(task))
        outcome = await run_with_pump(agent, term, run, session_file)
        await after_task(agent, args, cwd, outcome, task)
        resident.mark_busy()
    return 0


async def run_with_pump(agent, term, run, session_file):
    """跑任务的同时把你打的字转成插话。返回任务的结果（计划模式和被中断时可能是 None）。"""
    listener = asyncio.create_task(pump(agent, term))
    outcome = None
    try:
        outcome = await run
        if getattr(outcome, "stopped", "") == "interrupted":
            print(f"\n{YELLOW}已中断。会话记录在 {session_file}{RESET}")
    except (KeyboardInterrupt, asyncio.CancelledError):
        agent.interrupt()
        print(f"\n{YELLOW}已中断。会话记录在 {session_file}{RESET}")
    finally:
        listener.cancel()
    print()
    return outcome


def main() -> None:
    p = argparse.ArgumentParser(description="从零手写的通用 Agent：编程模式")
    p.add_argument("-p", "--prompt", help="无头模式：执行这条任务后退出")
    p.add_argument("-C", "--cwd", default=".", help="项目目录")
    p.add_argument("--allow", action="append", default=[], metavar="PATTERN",
                   help="放行匹配的命令，如 --allow 'pytest *'，可重复")
    p.add_argument("--max-turns", type=int, default=40)
    p.add_argument("--no-claude", action="store_true", help="不读 CLAUDE.md、.claude/ 和 .mcp.json")
    p.add_argument("--plugin", action="append", default=[], metavar="DIR",
                   help="装一个插件目录（带 .claude-plugin/plugin.json），可重复；.agent/plugins/ 下的会自动装")
    p.add_argument("--model", metavar="SPEC", help="换模型：服务商:模型名，例如 deepseek:deepseek-chat、ollama:qwen3、"
                   "anthropic:<模型名>。不写就读 .agent/models.json 或环境变量")
    p.add_argument("--ext", action="append", default=[], metavar="FILE",
                   help="加载一个扩展（带 setup(api) 的 .py 文件），可重复；项目的 .agent/extensions/*.py 会自动加载")
    p.add_argument("--dream", action="store_true", help="整理长期记忆（合并重复、清掉过时、改好标题）后退出")
    p.add_argument("--browser", action="store_true",
                   help="给它一个浏览器（打开网页、点按钮、填表、截图）。要先 pip install playwright && playwright install chromium")
    p.add_argument("--docker", metavar="IMAGE",
                   help="命令放进容器里执行（项目目录挂进去，默认断网），例如 --docker python:3.12-slim")
    p.add_argument("--docker-network", default="none", help="容器的网络，默认 none（断网）；要装依赖可以写 bridge")
    p.add_argument("--reflect", action="store_true",
                   help="不顺的任务做完复盘一次：教训写进长期记忆，能重复的流程出技能草稿（/skills 查看）")
    p.add_argument("--dream-idle", type=float, metavar="MINUTES",
                   help="交互模式下空闲这么多分钟就自动整理一次记忆")
    p.add_argument("--verify", action="store_true", help="改过文件的任务收工前，另起一个核验员独立检查一遍")
    p.add_argument("--budget-tokens", type=int, help="单次任务最多用多少 token（输入加输出），到了就收尾")
    p.add_argument("--budget-minutes", type=float, help="单次任务最多跑多少分钟，到了就收尾")
    p.add_argument("--watch", action="append", default=[], metavar="PATH",
                   help="盯住一个文件，被改动时叫醒 Agent（交互模式），可重复")
    p.add_argument("--mesh", metavar="URL", help="加入组网：中转服务的地址（python -m agent.mesh relay 起的）")
    p.add_argument("--mesh-name", default="main", help="本机在组网里的名字，身份存在 ~/.agent/mesh/<名字>/")
    p.add_argument("--mesh-token", help="中转服务的准入口令（如果它设了）")
    p.add_argument("--mesh-allow", action="append", default=[], metavar="PEER",
                   help="给这个 Agent 派活、合并交回的改动不用每次确认（名字或指纹前缀），可重复")
    sys.exit(asyncio.run(main_async(p.parse_args())))


if __name__ == "__main__":
    main()
