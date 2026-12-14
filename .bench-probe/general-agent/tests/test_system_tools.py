"""系统层：持久终端、代码智能、容器执行后端。"""
import asyncio
import shutil
import subprocess

import pytest

from agent.build import build_coding_agent
from agent.kernel.permission import Rule
from agent.model import ScriptedModel
from agent.tools.coding.workspace import Workspace
from agent.tools.system.code_intel import code_intel_tools
from agent.tools.system.docker import DockerExecutor
from agent.tools.system.terminal import ShellSession, terminal_tools
from agent.types import Message, ToolCall


def call(name, _id="c1", **args):
    return ToolCall(id=_id, name=name, arguments=args)


def say(text="", *calls):
    return Message("assistant", text, tool_calls=list(calls))


# --- 持久终端 -------------------------------------------------------------------

def test_terminal_keeps_directory_and_environment(tmp_path):
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "x.txt").write_text("hi")
    tools, session = terminal_tools(Workspace(tmp_path))
    term = tools[0]

    async def go():
        a = await term.run(command="cd sub && export GREETING=你好")
        b = await term.run(command="cat x.txt; echo $GREETING")
        c = await term.run(command="false")
        await session.close()
        return a, b, c
    a, b, c = asyncio.run(go())
    assert "退出码 0；当前目录 sub" in a
    assert "hi" in b and "你好" in b
    assert "退出码 1" in c


def test_terminal_is_pulled_back_into_the_project(tmp_path):
    tools, session = terminal_tools(Workspace(tmp_path))

    async def go():
        out = await tools[0].run(command="cd /")
        pwd = await tools[0].run(command="pwd")
        await session.close()
        return out, pwd
    out, pwd = asyncio.run(go())
    assert "已切回项目目录" in out and str(tmp_path.resolve()) in pwd


def test_terminal_timeout_restarts_and_stdin_is_closed(tmp_path):
    s = ShellSession(tmp_path)

    async def go():
        first = await s.run("export KEEP=1; sleep 5", 0.5)
        after = await s.run("echo ${KEEP:-没了}", 5)
        reads = await s.run("cat", 5)         # 读标准输入的命令不会把后面的命令吃掉
        again = await s.run("echo 还活着", 5)
        await s.close()
        return first, after, reads, again
    first, after, reads, again = asyncio.run(go())
    assert "终端已重开" in first[0]
    assert after[1].strip() == "没了"
    assert reads[0] == "退出码 0" and again[1].strip() == "还活着"


def test_terminal_goes_through_command_rules(tmp_path):
    model = ScriptedModel([
        say("", call("terminal", "a", command="echo ok"), call("terminal", "b", command="curl http://x")),
        say("好了"),
    ])
    agent = build_coding_agent(model, tmp_path, headless=True, terminal=True,
                               rules=[Rule("run_command", "echo *", "allow")])
    out = asyncio.run(agent.run("试试终端"))
    ok, curl = [m.content for m in out.messages if m.role == "tool"]
    assert "ok" in ok and "无头模式" in curl
    asyncio.run(agent.terminal.close())


def test_no_terminal_when_commands_go_elsewhere(tmp_path):
    agent = build_coding_agent(ScriptedModel([]), tmp_path, terminal=True, executor=DockerExecutor("img"))
    assert "terminal" not in agent.registry.names() and agent.terminal is None


# --- 代码智能 -------------------------------------------------------------------

def make_repo(root):
    (root / "pkg").mkdir()
    (root / "pkg" / "money.py").write_text(
        "RATE = 3\n\n"
        "def to_cents(yuan):\n    # to_cents 在注释里\n    return round(yuan * 100)\n\n"
        "class Cart:\n    def total(self):\n        return to_cents(self.amount)\n")
    (root / "pkg" / "use.py").write_text(
        "from pkg.money import to_cents\n\nprice = to_cents(1.5)\nlabel = 'to_cents'\nto_cents = None\n")
    (root / "web.ts").write_text("export function toCents(y: number) { return y * 100 }\nconst a = toCents(1)\n")


def test_outline_definition_and_references(tmp_path):
    make_repo(tmp_path)
    outline, find_def, find_refs = code_intel_tools(Workspace(tmp_path))
    o = asyncio.run(outline.run(path="pkg/money.py"))
    assert "def to_cents(yuan)" in o and "class Cart" in o and "  def total(self)" in o and "RATE = …" in o
    d = asyncio.run(find_def.run(name="to_cents"))
    assert "pkg/money.py:3  function" in d and "pkg/use.py:5  variable" in d and "use.py:3" not in d
    r = asyncio.run(find_refs.run(name="to_cents"))
    assert "pkg/money.py:9  [调用]" in r and "pkg/use.py:1  [导入]" in r and "pkg/use.py:3  [调用]" in r
    assert "pkg/use.py:5  [赋值]" in r
    assert ":4" not in r.split("pkg/use.py")[0]   # 注释和字符串不算
    assert "'to_cents'" not in r
    ts = asyncio.run(find_def.run(name="toCents"))
    assert "web.ts:1  （按写法推断）" in ts
    assert "web.ts:2  （整词匹配）" in asyncio.run(find_refs.run(name="toCents"))
    (tmp_path / "README").write_text("x")
    assert "暂不支持" in asyncio.run(outline.run(path="README"))


def test_code_intel_is_opt_in_and_read_only(tmp_path):
    plain = build_coding_agent(ScriptedModel([]), tmp_path)
    smart = build_coding_agent(ScriptedModel([]), tmp_path, code_intel=True)
    assert "find_definition" not in plain.registry.names()
    assert all(smart.registry.get(n).read_only for n in ("outline", "find_definition", "find_references"))


# --- 容器执行 -------------------------------------------------------------------

def test_docker_argv_isolates_by_default(tmp_path):
    argv = DockerExecutor("python:3.12-slim").argv(Workspace(tmp_path), "pytest -q", "agent-x")
    assert argv[:4] == ["docker", "run", "--rm", "--name"]
    assert "--network=none" in argv and f"{tmp_path.resolve()}:/work" in argv
    assert argv[-3:] == ["sh", "-c", "pytest -q"]


def test_docker_missing_binary_is_reported(tmp_path):
    status, text = asyncio.run(DockerExecutor("img", docker="no-such-docker").run(Workspace(tmp_path), "ls", 5))
    assert "没装 Docker" in text


@pytest.mark.skipif(shutil.which("docker") is None or subprocess.run(["docker", "info"], capture_output=True).returncode,
                    reason="没有可用的 Docker")
def test_docker_really_runs_without_network(tmp_path):
    (tmp_path / "a.txt").write_text("容器里看得到")
    ex = DockerExecutor("busybox")
    status, out = asyncio.run(ex.run(Workspace(tmp_path), "cat a.txt && (wget -T 3 -q -O- http://example.com || echo 断网)", 60))
    assert "容器里看得到" in out and "断网" in out


# --- 能改文件的子 Agent ------------------------------------------------------------

class RoutedModel:
    """按对话里第一条用户消息决定怎么回：主 Agent 和几个并行的子 Agent 各走各的剧本。"""

    def __init__(self, scripts):
        self.scripts = {k: list(v) for k, v in scripts.items()}

    async def chat(self, messages, tools, on_text=None):
        from agent.types import Usage
        first = next(m.content for m in messages if m.role == "user")
        key = next(k for k in self.scripts if k in first)
        reply = self.scripts[key].pop(0)
        if isinstance(reply, tuple):  # (要先做的事, 回复)：模拟子 Agent 干活期间项目里发生的变化
            reply[0]()
            reply = reply[1]
        return reply, Usage(1, 1)


def test_workers_edit_copies_in_parallel_and_merge_back(tmp_path):
    (tmp_path / "a.py").write_text("A = 1\n")
    (tmp_path / "b.py").write_text("B = 1\n")
    (tmp_path / "c.py").write_text("C = 1\n")
    model = RoutedModel({
        "主任务": [
            say("", call("spawn_worker", "w1", task="任务甲：把 a.py 里的 A 改成 2"),
                call("spawn_worker", "w2", task="任务乙：新建 d.py，并把 c.py 改成 C = 9")),
            say("", call("merge_worker", "m1", worker_id=1), call("merge_worker", "m2", worker_id=2)),
            say("都合好了"),
        ],
        "任务甲": [say("", call("read_file", path="a.py")),
                 say("", call("edit_file", path="a.py", old_text="A = 1", new_text="A = 2")),
                 say("a.py 改好了")],
        "任务乙": [say("", call("write_file", path="d.py", content="D = 1\n")),
                 say("", call("read_file", path="c.py")),
                 say("", call("edit_file", path="c.py", old_text="C = 1", new_text="C = 9")),
                 (lambda: (tmp_path / "c.py").write_text("C = 5\n"), say("d.py 建好了，c.py 改了"))],
    })
    agent = build_coding_agent(model, tmp_path, headless=True, workers=True,
                               rules=[Rule("merge_worker", "*", "allow")])

    # 子 Agent 乙干活期间，项目里的 c.py 被别人改了：合并时它算冲突
    out = asyncio.run(agent.run("主任务"))
    results = [m.content for m in out.messages if m.role == "tool"]
    assert "子 Agent #1" in results[0] and "改 a.py" in results[0]
    assert "加 d.py" in results[1] and "改 c.py" in results[1]
    assert (tmp_path / "a.py").read_text() == "A = 2\n" and (tmp_path / "d.py").read_text() == "D = 1\n"
    assert (tmp_path / "c.py").read_text() == "C = 5\n"
    assert "没有合并" in results[3] and "c.py" in results[3]
    assert agent.workers.workers == {}            # 合并后副本删掉了


def test_merge_needs_permission_and_discard_cleans_up(tmp_path):
    (tmp_path / "a.py").write_text("A = 1\n")
    model = RoutedModel({
        "主任务": [say("", call("spawn_worker", task="任务甲：改 a.py")),
                 say("", call("merge_worker", worker_id=1)),
                 say("", call("discard_worker", worker_id=1)),
                 say("放弃了")],
        "任务甲": [say("", call("write_file", path="a.py", content="A = 3\n")), say("改了")],
    })
    agent = build_coding_agent(model, tmp_path, headless=True, workers=True)
    out = asyncio.run(agent.run("主任务"))
    spawn, merge, discard = [m.content for m in out.messages if m.role == "tool"]
    assert "无头模式" in merge and (tmp_path / "a.py").read_text() == "A = 1\n"
    assert "已放弃" in discard and agent.workers.workers == {}


# --- 浏览器（要装 playwright 才跑） -------------------------------------------------

PAGE = """<html><head><meta charset="utf-8"><title>测试页</title></head><body>
<div id="out"></div>
<input name="q" placeholder="搜索词"><button onclick="document.getElementById('out').innerText='搜到：'+document.querySelector('input').value">搜索</button>
<a href="/two.html">下一页</a>
<script>document.getElementById('out').innerText='脚本渲染的内容'</script></body></html>"""


def test_browser_opens_clicks_types_and_screenshots(tmp_path):
    pytest.importorskip("playwright")
    import os
    import threading
    from functools import partial
    from http.server import HTTPServer, SimpleHTTPRequestHandler

    site = tmp_path / "site"
    site.mkdir()
    (site / "index.html").write_text(PAGE)
    (site / "two.html").write_text('<html><head><meta charset="utf-8"><title>第二页</title></head><body>第二页内容</body></html>')
    handler = partial(SimpleHTTPRequestHandler, directory=str(site))
    handler.log_message = lambda *a: None
    srv = HTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    if not os.environ.get("AGENT_BROWSER_EXECUTABLE") and os.path.exists("/opt/pw-browsers/chromium"):
        os.environ["AGENT_BROWSER_EXECUTABLE"] = "/opt/pw-browsers/chromium"
    from agent.tools.system.browser import browser_tools
    repo = tmp_path / "repo"
    repo.mkdir()
    tools, b = browser_tools(Workspace(repo))
    open_, click, type_, view, shot = tools

    async def go():
        try:
            first = await open_.run(url=f"http://127.0.0.1:{srv.server_port}/index.html")
        except Exception as e:  # 装了 playwright 但没有浏览器
            pytest.skip(f"浏览器起不来：{e}")
        typed = await type_.run(ref=1, text="退款")
        clicked = await click.run(ref=2)
        saved = await shot.run(path="shots/a.png")
        nxt = await click.run(ref=3)
        bad = await open_.run(url="file:///etc/passwd")
        await b.close()
        return first, typed, clicked, saved, nxt, bad
    try:
        first, typed, clicked, saved, nxt, bad = asyncio.run(go())
    finally:
        srv.shutdown()
    assert "标题：测试页" in first and "脚本渲染的内容" in first
    assert "[1] 输入框「搜索词」" in first and "[2] 按钮「搜索」" in first and "[3] 链接「下一页」 → /two.html" in first
    assert "搜到：退款" in clicked
    assert (repo / "shots" / "a.png").stat().st_size > 1000
    assert "第二页内容" in nxt and "只能打开 http" in bad
    assert all(t.untrusted for t in (open_, click, type_, view))
