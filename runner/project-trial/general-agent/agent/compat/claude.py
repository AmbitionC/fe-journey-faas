"""兼容 Claude Code 的项目目录：同一套 .claude 配置，换任何模型都能跑。

很多团队已经为 Claude Code 写好了一整套东西：CLAUDE.md 里的项目约定、.claude/skills 里的技能、
.claude/commands 里的斜杠命令、.claude/agents 里的子 Agent、settings.json 里的权限和钩子、.mcp.json 里的工具服务。
这些都是普通文件，格式是公开的。这里把它们读进来，翻成本项目自己的东西：

| Claude Code                 | 这里                                       |
| --------------------------- | ------------------------------------------ |
| CLAUDE.md（含 @ 引用）       | 系统提示词里的「项目说明」                  |
| .claude/skills/*/SKILL.md   | 技能，按需加载                              |
| .claude/commands/*.md       | 斜杠命令，支持 $ARGUMENTS 和 $1…$9          |
| .claude/agents/*.md         | spawn_subagent 可以点名的子 Agent           |
| settings.json 的 permissions | 权限规则（Bash(npm test:*) → run_command）  |
| settings.json 的 hooks       | 工具前后和收工前的钩子，输入按它的格式给     |
| .mcp.json                   | MCP 服务                                    |
| 插件（.claude-plugin）       | 上面这些东西打成一个目录，装进来一起读       |

做不到一模一样的地方，在 warnings 里如实说出来，不静默丢掉。
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..extensions.commands import Command
from ..extensions.hooks import Hook, Hooks
from ..extensions.skills import parse_frontmatter
from ..kernel.permission import Rule
from ..types import ToolCall

# Claude Code 的工具名 → 本项目的工具名
TOOL_MAP = {
    "Read": ["read_file"], "Write": ["write_file"], "Edit": ["edit_file"], "MultiEdit": ["edit_file"],
    "Bash": ["run_command"], "Glob": ["find_files"], "Grep": ["search_text"],
    "WebSearch": ["web_search"], "WebFetch": ["read_page"], "Task": ["spawn_subagent"],
    "NotebookEdit": ["edit_file"],
}
_REVERSE = {ours[0]: theirs for theirs, ours in TOOL_MAP.items() if theirs not in ("MultiEdit", "NotebookEdit")}
# 参数名也不一样：钩子脚本拿到的输入要按 Claude Code 的叫法
ARG_MAP = {"path": "file_path", "old_text": "old_string", "new_text": "new_string"}
MAX_IMPORT_DEPTH = 4


def claude_tool_name(ours: str) -> str:
    return _REVERSE.get(ours, ours)


def claude_payload(event: str, call: ToolCall | None, cwd: Path, extra: dict) -> dict:
    """钩子从标准输入收到的 JSON，字段按 Claude Code 的格式。"""
    data: dict[str, Any] = {"hook_event_name": event, "cwd": str(cwd), "session_id": ""}
    if call is not None:
        data["tool_name"] = claude_tool_name(call.name)
        data["tool_input"] = {ARG_MAP.get(k, k): v for k, v in call.arguments.items()}
    if "tool_response" in extra:
        data["tool_response"] = extra["tool_response"]
    if event == "Stop":
        data["stop_hook_active"] = False
    return data


@dataclass
class SubagentProfile:
    """.claude/agents/<名字>.md：一个有名字、有专属提示词和工具清单的子 Agent。"""
    name: str
    description: str
    prompt: str
    tools: list[str] | None = None  # 本项目的工具名；None 表示沿用默认的只读工具


@dataclass
class ClaudeLayout:
    instructions: str = ""
    skill_dirs: list[Path] = field(default_factory=list)
    commands: dict[str, Command] = field(default_factory=dict)
    agents: dict[str, SubagentProfile] = field(default_factory=dict)
    rules: list[Rule] = field(default_factory=list)
    hooks: Hooks | None = None
    mcp: dict[str, Any] = field(default_factory=dict)
    sources: list[str] = field(default_factory=list)  # 读到了哪些文件，启动时告诉用户
    warnings: list[str] = field(default_factory=list)

    @property
    def empty(self) -> bool:
        return not self.sources


# --- 说明文件 -----------------------------------------------------------------------

def expand_imports(text: str, base: Path, root: Path, depth: int = 0, seen: set[Path] | None = None) -> str:
    """CLAUDE.md 里单独成行或行内的 @路径 会被替换成那个文件的内容。代码块里的不展开，最多套 4 层。"""
    seen = seen if seen is not None else set()
    out, fenced = [], False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            fenced = not fenced
        if fenced or depth >= MAX_IMPORT_DEPTH:
            out.append(line)
            continue

        def sub(m: re.Match) -> str:
            raw = m.group(1)
            p = (Path(raw).expanduser() if raw.startswith("~") else base / raw).resolve()
            if p in seen or not p.is_file():
                return m.group(0)
            seen.add(p)
            body = p.read_text(encoding="utf-8", errors="replace")
            return f"\n<!-- 引自 {raw} -->\n" + expand_imports(body, p.parent, root, depth + 1, seen)

        out.append(re.sub(r"(?<![\w`])@((?:~|\.{1,2})?/?[\w./-]+\.\w+)", sub, line))
    return "\n".join(out)


def _instructions(root: Path, home: Path, layout: ClaudeLayout) -> str:
    parts = []
    for f, label in ((home / ".claude" / "CLAUDE.md", "个人通用习惯"), (root / "CLAUDE.md", "项目约定"),
                     (root / ".claude" / "CLAUDE.md", "项目约定"), (root / "CLAUDE.local.md", "本机约定"),
                     (root / "AGENTS.md", "项目约定（AGENTS.md）")):
        if f.is_file():
            layout.sources.append(str(f))
            body = expand_imports(f.read_text(encoding="utf-8", errors="replace"), f.parent, root)
            parts.append(f"## {label}（{f.name}）\n{body.strip()}")
    return "\n\n".join(parts)


# --- 命令、子 Agent ------------------------------------------------------------------

def _commands(folder: Path, layout: ClaudeLayout, prefix: str = "") -> None:
    if not folder.is_dir():
        return
    for f in sorted(folder.rglob("*.md")):
        meta, body = parse_frontmatter(f.read_text(encoding="utf-8", errors="replace"))
        if not body.strip():
            continue
        name = prefix + f.stem
        layout.commands[name] = Command(name, meta.get("description", ""), body.strip())
        layout.sources.append(str(f))


def map_tools(names: str, layout: ClaudeLayout, where: str) -> list[str] | None:
    if not names.strip():
        return None
    out: list[str] = []
    for n in (x.strip() for x in names.split(",")):
        if not n:
            continue
        if n.startswith("mcp__"):
            out.append(n)
        elif n in TOOL_MAP:
            out += TOOL_MAP[n]
        else:
            layout.warnings.append(f"{where}：不认识的工具 {n}，已忽略")
    return out


def _agents(folder: Path, layout: ClaudeLayout) -> None:
    if not folder.is_dir():
        return
    for f in sorted(folder.glob("*.md")):
        meta, body = parse_frontmatter(f.read_text(encoding="utf-8", errors="replace"))
        name = meta.get("name") or f.stem
        if not meta.get("description") or not body.strip():
            layout.warnings.append(f"子 Agent {f.name} 缺 description 或正文，已跳过")
            continue
        layout.agents[name] = SubagentProfile(name, meta["description"], body.strip(),
                                              map_tools(meta.get("tools", ""), layout, f"子 Agent {name}"))
        layout.sources.append(str(f))


# --- 权限、钩子 ----------------------------------------------------------------------

def parse_permission(entry: str, decision: str, layout: ClaudeLayout) -> list[Rule]:
    """Bash(npm run test:*) → run_command 的 "npm run test*"；Read(./docs/**) → read_file 的 "docs/**"。"""
    m = re.fullmatch(r"([\w-]+)(?:\((.*)\))?", entry.strip())
    if not m:
        layout.warnings.append(f"看不懂的权限写法：{entry}")
        return []
    tool, spec = m.group(1), m.group(2)
    if tool.startswith("mcp__"):
        return [Rule(tool if "__" in tool[5:] else tool + "__*", "*", decision)]
    if tool not in TOOL_MAP:
        layout.warnings.append(f"权限 {entry}：不认识的工具，已忽略")
        return []
    if spec is None or spec in ("", "*"):
        pattern = "*"
    elif tool == "Bash":
        pattern = spec[:-2] + "*" if spec.endswith(":*") else spec
    elif tool in ("WebFetch", "WebSearch"):
        layout.warnings.append(f"权限 {entry}：按域名的规则还不支持，按整个工具处理")
        pattern = "*"
    else:
        pattern = spec.removeprefix("./").replace("**", "*")
    names = TOOL_MAP[tool] + (["write_file"] if tool == "Edit" else [])
    return [Rule(n, pattern, decision) for n in names]


def _settings(f: Path, layout: ClaudeLayout) -> None:
    if not f.is_file():
        return
    try:
        data = json.loads(f.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        layout.warnings.append(f"{f} 不是合法的 JSON：{e}")
        return
    layout.sources.append(str(f))
    perms = data.get("permissions") or {}
    for decision in ("allow", "deny"):
        for entry in perms.get(decision) or []:
            layout.rules += parse_permission(entry, decision, layout)
    if perms.get("ask"):
        layout.warnings.append("permissions.ask 不用写：没被放行的动作本来就会先问你")
    _hooks(data.get("hooks") or {}, f.parent.parent if f.parent.name == ".claude" else f.parent, layout)


def _hooks(config: dict, cwd: Path, layout: ClaudeLayout) -> None:
    hooks = Hooks(cwd)
    slots = {"PreToolUse": hooks.pre_tool, "PostToolUse": hooks.post_tool, "Stop": hooks.stop_hooks}
    for event, groups in config.items():
        if event not in slots:
            layout.warnings.append(f"钩子事件 {event} 还不支持，已忽略（支持 PreToolUse、PostToolUse、Stop）")
            continue
        for g in groups:
            for h in g.get("hooks") or []:
                if h.get("type", "command") == "command" and h.get("command"):
                    slots[event].append(Hook(g.get("matcher", "*"), h["command"], style="claude"))
    if hooks.pre_tool or hooks.post_tool or hooks.stop_hooks:
        layout.hooks = hooks.merge(None) if layout.hooks is None else layout.hooks.merge(hooks)


# --- 汇总 --------------------------------------------------------------------------

def _read_dir(base: Path, layout: ClaudeLayout, prefix: str = "") -> None:
    """一个 .claude 目录（或一个插件目录）里的技能、命令、子 Agent。"""
    if (base / "skills").is_dir():
        layout.skill_dirs.append(base / "skills")
        layout.sources.append(str(base / "skills"))
    _commands(base / "commands", layout, prefix)
    _agents(base / "agents", layout)


def _mcp(f: Path, layout: ClaudeLayout) -> None:
    if f.is_file():
        try:
            layout.mcp.update(json.loads(f.read_text(encoding="utf-8")).get("mcpServers") or {})
            layout.sources.append(str(f))
        except json.JSONDecodeError as e:
            layout.warnings.append(f"{f} 不是合法的 JSON：{e}")


def load_plugin(folder: Path, layout: ClaudeLayout) -> None:
    """插件：一个目录，.claude-plugin/plugin.json 写名字，里面可以有 skills、commands、agents、
    hooks/hooks.json、.mcp.json。命令以「插件名:」开头，避免和项目自己的命令重名。"""
    manifest = folder / ".claude-plugin" / "plugin.json"
    if not manifest.is_file():
        layout.warnings.append(f"{folder} 不是插件：缺 .claude-plugin/plugin.json")
        return
    meta = json.loads(manifest.read_text(encoding="utf-8"))
    name = meta.get("name") or folder.name
    layout.sources.append(str(manifest))
    _read_dir(folder, layout, prefix=f"{name}:")
    hooks_file = folder / "hooks" / "hooks.json"
    if hooks_file.is_file():
        raw = json.loads(hooks_file.read_text(encoding="utf-8").replace("${CLAUDE_PLUGIN_ROOT}", str(folder)))
        _hooks(raw.get("hooks") or raw, folder, layout)
    _mcp(folder / ".mcp.json", layout)


def load_claude(root: Path, home: Path | None = None, plugins: list[Path] | None = None) -> ClaudeLayout:
    """读项目和用户主目录下的 Claude Code 配置。项目的放后面：同名命令、子 Agent 以项目为准。"""
    home = home or Path.home()
    layout = ClaudeLayout()
    layout.instructions = _instructions(root, home, layout)
    _read_dir(home / ".claude", layout)
    for p in plugins or []:
        load_plugin(p, layout)
    _read_dir(root / ".claude", layout)
    for f in (home / ".claude" / "settings.json", root / ".claude" / "settings.json",
              root / ".claude" / "settings.local.json"):
        _settings(f, layout)
    _mcp(root / ".mcp.json", layout)
    return layout
