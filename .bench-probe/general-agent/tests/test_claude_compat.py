"""兼容 Claude Code 的项目目录：同一套 CLAUDE.md 和 .claude/，换个模型照样生效。还有插件和 HTTP 方式的 MCP。"""
import asyncio
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

from agent.build import build_coding_agent
from agent.compat.claude import claude_tool_name, expand_imports, load_claude, parse_permission, ClaudeLayout
from agent.extensions.mcp_client import mount_all
from agent.model import ScriptedModel
from agent.tools.registry import ToolRegistry
from agent.types import Message, ToolCall


def call(name, _id="c1", **args):
    return ToolCall(id=_id, name=name, arguments=args)


def say(text="", *calls):
    return Message("assistant", text, tool_calls=list(calls))


def tool_results(outcome):
    return [m.content for m in outcome.messages if m.role == "tool"]


def make_project(root, home):
    (root / "docs").mkdir()
    (root / "docs" / "style.md").write_text("函数名一律用蛇形命名。\n")
    (root / "CLAUDE.md").write_text("# 约定\n提交前跑测试。\n代码风格见 @docs/style.md\n```\n@docs/style.md 这里不展开\n```\n")
    c = root / ".claude"
    (c / "skills" / "release").mkdir(parents=True)
    (c / "skills" / "release" / "SKILL.md").write_text("---\nname: release\ndescription: 发版流程\n---\n先打标签再发布。\n")
    (c / "commands").mkdir()
    (c / "commands" / "fix-issue.md").write_text("---\ndescription: 修一个工单\n---\n修工单 #$1，优先级 $2。全文：$ARGUMENTS\n")
    (c / "agents").mkdir()
    (c / "agents" / "reviewer.md").write_text(
        "---\nname: reviewer\ndescription: 只看不改的代码评审员\ntools: Read, Grep, Bash, Edit, Teleport\n---\n你是严格的评审员，只指出问题。\n")
    guard = root / "guard.py"
    guard.write_text(
        "import json,sys\nd=json.load(sys.stdin)\n"
        "open('hook-input.json','w').write(json.dumps(d))\n"
        "if 'locked' in d['tool_input'].get('file_path',''):\n"
        "    print('locked 文件只能由人改', file=sys.stderr); sys.exit(2)\n")
    stop = root / "stop.py"
    stop.write_text(
        "import os,sys\n"
        "if not os.path.exists('CHANGELOG.md'):\n"
        "    print('{\"decision\": \"block\", \"reason\": \"还没写 CHANGELOG.md\"}')\n")
    (c / "settings.json").write_text(json.dumps({
        "permissions": {"allow": ["Bash(npm run test:*)", "Edit", "Read"], "deny": ["Read(./secrets/**)"],
                        "ask": ["Bash(git push:*)"]},
        "hooks": {
            "PreToolUse": [{"matcher": "Edit|Write", "hooks": [{"type": "command", "command": f"{sys.executable} guard.py"}]}],
            "Stop": [{"hooks": [{"type": "command", "command": f"{sys.executable} stop.py"}]}],
            "Notification": [{"hooks": [{"type": "command", "command": "true"}]}],
        },
    }))
    (root / ".mcp.json").write_text(json.dumps({"mcpServers": {"echo": {"command": sys.executable, "args": ["x.py"]}}}))
    (home / ".claude").mkdir(parents=True)
    (home / ".claude" / "CLAUDE.md").write_text("回答用中文。\n")


def test_load_claude_reads_everything(tmp_path):
    root, home = tmp_path / "repo", tmp_path / "home"
    root.mkdir()
    make_project(root, home)
    layout = load_claude(root, home=home)
    assert "提交前跑测试" in layout.instructions and "蛇形命名" in layout.instructions
    assert "回答用中文" in layout.instructions
    assert layout.instructions.count("蛇形命名") == 1  # 代码块里的 @ 不展开
    assert [d.name for d in layout.skill_dirs] == ["skills"]
    assert layout.commands["fix-issue"].expand("SHOP-42 高") == "修工单 #SHOP-42，优先级 高。全文：SHOP-42 高"
    assert layout.agents["reviewer"].tools == ["read_file", "search_text", "run_command", "edit_file"]
    assert any("Teleport" in w for w in layout.warnings)
    assert any("Notification" in w for w in layout.warnings)
    assert any("ask" in w for w in layout.warnings)
    assert "echo" in layout.mcp
    assert len(layout.hooks.pre_tool) == 1 and len(layout.hooks.stop_hooks) == 1


def test_permission_translation():
    layout = ClaudeLayout()
    r = parse_permission("Bash(npm run test:*)", "allow", layout)[0]
    assert (r.tool, r.pattern) == ("run_command", "npm run test*")
    assert [(x.tool, x.pattern) for x in parse_permission("Edit(src/**)", "allow", layout)] == \
        [("edit_file", "src/*"), ("write_file", "src/*")]
    assert parse_permission("mcp__github", "deny", layout)[0].tool == "mcp__github__*"
    assert parse_permission("Frobnicate", "allow", layout) == [] and layout.warnings


def test_imports_stop_at_cycles(tmp_path):
    (tmp_path / "a.md").write_text("A 引 @b.md")
    (tmp_path / "b.md").write_text("B 引 @a.md")
    text = expand_imports("开头 @a.md", tmp_path, tmp_path)
    assert text.count("A 引") == 1 and text.count("B 引") == 1


def test_claude_config_drives_a_non_claude_model(tmp_path):
    """同一套 .claude 配置交给任何模型：说明进系统提示词、权限按它的规则放行和拒绝、钩子按它的格式拿到输入。"""
    root, home = tmp_path / "repo", tmp_path / "home"
    root.mkdir()
    make_project(root, home)
    (root / "secrets").mkdir()
    (root / "secrets" / "key").write_text("sk-xxx")
    model = ScriptedModel([
        say("", call("run_command", "a", command="npm run test --silent || echo 没装 npm"),
            call("read_file", "b", path="secrets/key"), call("write_file", "c", path="locked.py", content="x")),
        say("", call("write_file", "d", path="ok.py", content="x = 1\n")),
        say("改好了"),
        say("", call("write_file", "e", path="CHANGELOG.md", content="- ok\n")),
        say("改好了，也写了 CHANGELOG"),
    ])
    agent = build_coding_agent(model, root, headless=True, home=home, claude=load_claude(root, home=home))
    out = asyncio.run(agent.run("改一下"))
    system = model.seen[0][0].content
    assert "提交前跑测试" in system and "release：发版流程" in system
    run, read, locked, ok, changelog = tool_results(out)
    assert "没装 npm" in run or "退出码" in run            # 被 Bash(npm run test:*) 放行了，真的执行了
    assert "拒绝" in read or "不允许" in read                # Read(./secrets/**) 拒绝优先
    assert "locked 文件只能由人改" in locked                  # PreToolUse 钩子按 Claude 的格式拦下
    hook_input = json.loads((root / "hook-input.json").read_text())
    assert hook_input["tool_name"] == "Write" and hook_input["tool_input"]["file_path"] in ("ok.py", "CHANGELOG.md")
    assert (root / "ok.py").exists()                       # Edit 整体放行，写文件也放行
    assert any("还没写 CHANGELOG.md" in m.content for m in out.messages if m.role == "user")  # Stop 钩子叫回来一次
    assert out.text == "改好了，也写了 CHANGELOG" and (root / "CHANGELOG.md").exists()


def test_named_subagent_gets_its_prompt_and_only_safe_tools(tmp_path):
    root, home = tmp_path / "repo", tmp_path / "home"
    root.mkdir()
    make_project(root, home)
    (root / "CHANGELOG.md").write_text("- 已有\n")  # 让收工钩子放行，这里只看子 Agent
    model = ScriptedModel([
        say("", call("spawn_subagent", task="看看 guard.py 有没有问题", agent="reviewer")),
        say("guard.py 没问题"),   # 子 Agent
        say("评审结论：没问题"),
    ])
    agent = build_coding_agent(model, root, headless=True, home=home, claude=load_claude(root, home=home))
    spawn = agent.registry.get("spawn_subagent")
    assert "reviewer：只看不改的代码评审员" in spawn.description
    out = asyncio.run(agent.run("评审一下"))
    assert out.text == "评审结论：没问题"
    assert model.seen[1][0].content.startswith("你是严格的评审员")
    # 子 Agent 只拿到它声明过的、只读或执行命令的工具：Edit 被拿掉了
    from agent.kernel.subagent import SubagentScheduler
    sched = SubagentScheduler(lambda *a: None, agent.registry, profiles=load_claude(root, home=home).agents)
    assert sorted(sched._profile_registry(["read_file", "search_text", "run_command", "edit_file"]).names()) == \
        ["read_file", "run_command", "search_text"]
    bad = asyncio.run(agent.registry.get("spawn_subagent").run(task="x", agent="nobody"))
    assert "没有名为 nobody 的子 Agent" in bad and "reviewer" in bad


def test_plugin_brings_commands_skills_and_hooks(tmp_path):
    plugin = tmp_path / "plug"
    (plugin / ".claude-plugin").mkdir(parents=True)
    (plugin / ".claude-plugin" / "plugin.json").write_text(json.dumps({"name": "tidy"}))
    (plugin / "commands").mkdir()
    (plugin / "commands" / "hello.md").write_text("跟 $1 打个招呼\n")
    (plugin / "skills" / "tidy-up").mkdir(parents=True)
    (plugin / "skills" / "tidy-up" / "SKILL.md").write_text("---\nname: tidy-up\ndescription: 整理目录\n---\n正文\n")
    (plugin / "hooks").mkdir()
    (plugin / "hooks" / "hooks.json").write_text(json.dumps({"hooks": {"PostToolUse": [
        {"matcher": "Write", "hooks": [{"type": "command", "command": "echo ${CLAUDE_PLUGIN_ROOT}/fmt"}]}]}}))
    root = tmp_path / "repo"
    root.mkdir()
    layout = load_claude(root, home=tmp_path / "home", plugins=[plugin, tmp_path / "not-a-plugin"])
    assert layout.commands["tidy:hello"].expand("小王") == "跟 小王 打个招呼"
    assert plugin / "skills" in layout.skill_dirs
    assert str(plugin) in layout.hooks.post_tool[0].command
    assert any("not-a-plugin" in w for w in layout.warnings)


def test_tool_name_mapping():
    assert claude_tool_name("run_command") == "Bash" and claude_tool_name("edit_file") == "Edit"
    assert claude_tool_name("mcp__x__y") == "mcp__x__y"


# --- HTTP 方式的 MCP ---------------------------------------------------------------

def test_http_mcp_session_and_sse_response():
    seen = []

    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            msg = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append((msg.get("method"), self.headers.get("Mcp-Session-Id"), self.headers.get("Authorization")))
            if "id" not in msg:
                self.send_response(202)
                self.end_headers()
                return
            if msg["method"] == "initialize":
                body = {"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "t"}}}
            elif msg["method"] == "tools/list":
                body = {"jsonrpc": "2.0", "id": msg["id"], "result": {"tools": [
                    {"name": "shout", "description": "大声说", "inputSchema": {"type": "object", "properties": {
                        "text": {"type": "string"}}}}]}}
            else:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                out = {"jsonrpc": "2.0", "id": msg["id"], "result": {"content": [
                    {"type": "text", "text": msg["params"]["arguments"]["text"].upper()}]}}
                self.wfile.write(b"event: message\ndata: " + json.dumps(out).encode() + b"\n\n")
                return
            data = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Mcp-Session-Id", "s-1")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *a):
            pass

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def go():
        reg = ToolRegistry()
        import os
        os.environ["T_MCP_TOKEN"] = "abc"
        sessions, warnings = await mount_all({"mcpServers": {
            "remote": {"type": "http", "url": f"http://127.0.0.1:{srv.server_port}/mcp",
                       "headers": {"Authorization": "Bearer ${T_MCP_TOKEN}"}},
            "old": {"type": "sse", "url": "http://127.0.0.1:1/sse"},
        }}, reg)
        result = await reg.get("mcp__remote__shout").run(text="hi")
        return sessions, warnings, result

    try:
        sessions, warnings, result = asyncio.run(go())
    finally:
        srv.shutdown()
    assert result == "HI" and len(sessions) == 1
    assert any("SSE" in w for w in warnings)
    assert seen[0] == ("initialize", None, "Bearer abc")
    assert all(sid == "s-1" for _, sid, _ in seen[1:])  # 初始化之后每个请求都带会话号
