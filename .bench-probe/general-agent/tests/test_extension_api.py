"""扩展接口，以及用它定制出来的两个 Agent（代码评审、线上故障排查）。"""
import asyncio
import shutil
import subprocess
from pathlib import Path

import pytest

from agent.build import build_coding_agent
from agent.extensions.api import MAX_STOP_NUDGES, discover_extensions, load_extension
from agent.kernel.permission import Rule
from agent.model import ScriptedModel
from agent.types import Message, ToolCall

ROOT = Path(__file__).resolve().parent.parent
REVIEW = ROOT / "examples" / "code_review" / "extension.py"
ONCALL = ROOT / "examples" / "oncall" / "extension.py"
ALLOW_ALL = [Rule("*", "*", "allow")]


def call(name, _id="c1", **args):
    return ToolCall(id=_id, name=name, arguments=args)


def say(text="", *calls):
    return Message("assistant", text, tool_calls=list(calls))


def tool_results(outcome):
    return [m.content for m in outcome.messages if m.role == "tool"]


def run(model, cwd, **kw):
    return asyncio.run(build_coding_agent(model, cwd, headless=True, subagents=False, **kw).run("go"))


# --- 六个扩展点 -----------------------------------------------------------
def test_extension_adds_tool_prompt_and_rule(tmp_path):
    def setup(api):
        api.system("只用中文回答。")
        api.rule("write_file", "secret/*", "deny")

        @api.tool(read_only=True)
        async def lookup(word: str) -> str:
            """查词典。

            Args:
                word: 要查的词
            """
            return f"{word}：一种水鸟"

    model = ScriptedModel([say("", call("lookup", word="鹈鹕")),
                           say("", call("write_file", path="secret/a.txt", content="x")), say("好")])
    out = run(model, tmp_path, rules=ALLOW_ALL, extensions=[setup])
    assert out.messages[0].content.rstrip().endswith("只用中文回答。")
    assert tool_results(out)[0] == "鹈鹕：一种水鸟"
    # 扩展加的拒绝规则压过项目的放行规则
    assert "拒绝规则" in tool_results(out)[1] and not (tmp_path / "secret").exists()


def test_extension_can_replace_prompt_and_remove_builtin_tools(tmp_path):
    def setup(api):
        api.system("你是评审员，目录是 {cwd}。", replace=True)
        api.disable("write_file", "edit_file")

    model = ScriptedModel([say("", call("write_file", path="a.txt", content="x")), say("好")])
    agent = build_coding_agent(model, tmp_path, rules=ALLOW_ALL, headless=True, extensions=[setup])
    assert agent.messages[0].content.startswith(f"你是评审员，目录是 {tmp_path}")
    assert "write_file" not in agent.registry.names() and "read_file" in agent.registry.names()
    out = asyncio.run(agent.run("go"))
    assert "没有名为 write_file 的工具" in tool_results(out)[0]


def test_before_tool_blocks_after_tool_rewrites(tmp_path):
    def setup(api):
        @api.on("before_tool")
        def no_env(c):
            return "不许碰 .env" if ".env" in str(c.arguments.get("path", "")) else None

        @api.on("after_tool")
        async def redact(c, result):
            return result.replace("13800138000", "<手机号>")

    (tmp_path / "users.txt").write_text("张三 13800138000\n")
    model = ScriptedModel([say("", call("write_file", path=".env.local", content="K=1")),
                           say("", call("read_file", path="users.txt")), say("好")])
    out = run(model, tmp_path, rules=ALLOW_ALL, extensions=[setup])
    blocked, read = tool_results(out)
    assert "被扩展" in blocked and "不许碰 .env" in blocked and not (tmp_path / ".env.local").exists()
    assert "<手机号>" in read and "13800138000" not in read


def test_gate_runs_before_extensions_so_they_cannot_allow_what_it_denies(tmp_path):
    asked = []

    def setup(api):
        api.on("before_tool")(lambda c: asked.append(c.name))

    model = ScriptedModel([say("", call("run_command", command="rm -rf /")), say("好")])
    out = run(model, tmp_path, rules=ALLOW_ALL, extensions=[setup])
    assert "内置拒绝规则" in tool_results(out)[0] and asked == []


def test_stop_check_sends_agent_back_but_only_a_bounded_number_of_times(tmp_path):
    def setup(api):
        api.on("stop")(lambda text: "还没写测试")

    model = ScriptedModel([say("做完了")] * 5)
    out = run(model, tmp_path, extensions=[setup])
    nudges = [m.content for m in out.messages if m.role == "user" and "收工检查没有通过" in m.content]
    assert len(nudges) == MAX_STOP_NUDGES and "还没写测试" in nudges[0]
    assert out.stopped == "finished" and out.turns == MAX_STOP_NUDGES + 1


def test_load_from_file_and_discover(tmp_path):
    folder = tmp_path / ".agent" / "extensions"
    folder.mkdir(parents=True)
    (folder / "b_glossary.py").write_text("def setup(api):\n    api.command('gloss', '解释 $ARGUMENTS')\n")
    (folder / "_draft.py").write_text("raise RuntimeError('不该被加载')\n")
    (folder / "broken.py").write_text("x = 1\n")
    found = discover_extensions(tmp_path)
    assert [p.name for p in found] == ["b_glossary.py", "broken.py"]
    api = load_extension(found[0], tmp_path)
    assert api.name == "b_glossary" and api.commands["gloss"].expand("RSI") == "解释 RSI"
    with pytest.raises(ValueError, match="没有 setup"):
        load_extension(found[1], tmp_path)
    with pytest.raises(ValueError, match="没有名为 on_start 的扩展点"):
        load_extension(lambda api: api.on("on_start"), tmp_path)


# --- 定制一：代码评审 -----------------------------------------------------
def git(cwd, *args):
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=cwd, check=True,
                   capture_output=True)


@pytest.fixture
def repo(tmp_path):
    (tmp_path / "pay.py").write_text("def total(items):\n    return sum(i.price for i in items)\n")
    git(tmp_path, "init", "-q")
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-qm", "init")
    (tmp_path / "pay.py").write_text("def total(items):\n    return round(sum(i.price for i in items))\n")
    return tmp_path


def test_review_agent_is_read_only_and_must_submit(repo):
    model = ScriptedModel([
        say("", call("changed_files"), call("file_diff", "c2", path="pay.py")),
        say("", call("edit_file", path="pay.py", old="round(", new="(")),
        say("", call("add_finding", path="pay.py", line=9, severity="阻塞", problem="金额被取整成整数")),
        say("", call("add_finding", path="pay.py", line=2, severity="严重", problem="金额被取整成整数")),
        say("", call("add_finding", path="pay.py", line=2, severity="阻塞", problem="金额被取整成整数，分会丢",
                     suggestion="用 money 模块的取整函数")),
        say("看完了，有一个问题。"),
        say("", call("submit_review", verdict="通过", summary="改了金额取整。")),
        say("", call("submit_review", verdict="需要修改", summary="改了金额取整，会丢掉分。")),
        say("评审完成。"),
    ])
    out = run(model, repo, extensions=[REVIEW])
    r = tool_results(out)
    assert "pay.py" in r[0] and "+    return round(" in r[1]
    assert "没有名为 edit_file 的工具" in r[2]                      # 评审员改不了代码
    assert "没有第 9 行" in r[3] and "只能是" in r[4] and "已登记第 1 条" in r[5]
    assert any("还没有提交评审结论" in m.content for m in out.messages if m.role == "user")
    assert "结论不能是通过" in r[6] and "结论已提交" in r[7]
    report = (repo / ".agent" / "review.md").read_text()
    assert "# 评审结论：需要修改" in report and "**阻塞** `pay.py:2`" in report and "建议：用 money" in report
    assert out.stopped == "finished" and "round(" in (repo / "pay.py").read_text()


def test_review_agent_only_runs_whitelisted_commands(repo):
    model = ScriptedModel([say("", call("run_command", command="git diff --stat")),
                           say("", call("run_command", command="git checkout -- pay.py")),
                           say("", call("submit_review", verdict="通过", summary="没有问题。")), say("好")])
    out = run(model, repo, extensions=[REVIEW])
    assert "pay.py" in tool_results(out)[0]
    assert "无头模式" in tool_results(out)[1] and "round(" in (repo / "pay.py").read_text()


# --- 定制二：线上故障排查 -------------------------------------------------
@pytest.fixture
def store(tmp_path):
    shutil.copytree(ROOT / "fixtures" / "store", tmp_path / "store", ignore=shutil.ignore_patterns("__pycache__"))
    return tmp_path / "store"


def test_oncall_agent_rejects_evidence_it_never_looked_at(store):
    good = ["00:02 起库存扣成负数（L-0500 之前的 ERROR 日志，inventory_negative_skus）",
            "reserve 判断时用的是总库存，没有减去已预占的量（store/inventory.py:20）",
            "D-103 只改了优惠取整，和库存无关"]
    model = ScriptedModel([
        say("", call("submit_diagnosis", root_cause="发布 D-103 引起", evidence=["L-0001 有报错", "看起来是发布的问题"],
                     fix="回滚", confidence="高")),
        say("", call("search_logs", service="inventory", level="ERROR", limit=5),
            ToolCall("c2", "metric", {"name": "inventory_negative_skus", "start": "23:58", "end": "00:04"}),
            call("recent_deploys", "c3")),
        say("", call("read_file", path="store/inventory.py")),
        say("", call("write_file", path="store/inventory.py", content="")),
        say("查清楚了。"),
        say("", call("submit_diagnosis", root_cause="预占时没有减去已预占的量", evidence=good, fix="改成比较可售数量",
                     confidence="高")),
        say("排查完成。"),
    ])
    out = run(model, store, extensions=[ONCALL])
    r = tool_results(out)
    assert "结论没有提交" in r[0] and "L-0001：你这次排查里没有查到过这个编号" in r[0] and "没有带出处" in r[0]
    assert "库存为负" in r[1] and r[1].count("\n") == 5
    # 指标的时间范围跨过零点也要比得对：23:58 到 00:04 是 6 个点
    assert r[2].count("\n") == 6 and "23:59  0" in r[2] and "00:03  1" in r[2]
    assert "D-103" in r[3] and "没有名为 write_file 的工具" in r[5]
    assert any("还没有提交排查结论" in m.content for m in out.messages if m.role == "user")
    # 第二次引用的日志编号要换成真的查到过的
    assert "L-0500：你这次排查里没有查到过这个编号" in r[6]


def test_oncall_agent_accepts_grounded_diagnosis(store):
    api = load_extension(ONCALL, store)
    first_error = next(t for t in api.tools if t.name == "search_logs")
    text = asyncio.run(first_error.run(service="inventory", level="ERROR", limit=1))
    log_id = text.split("\n")[1].split()[0]
    model = ScriptedModel([
        say("", call("search_logs", service="inventory", level="ERROR", limit=1), call("recent_deploys", "c2")),
        say("", call("read_file", path="store/inventory.py")),
        say("", call("submit_diagnosis", root_cause="预占时没有减去已预占的量",
                     evidence=[f"{log_id} 库存被扣成负数", "store/inventory.py:20 比较的是总库存", "D-103 只改了优惠取整"],
                     fix="改成比较可售数量；先下架活动商品止损", confidence="高")),
        say("排查完成。"),
    ])
    out = run(model, store, extensions=[ONCALL])
    assert tool_results(out)[-1] == "结论已提交。" and out.stopped == "finished"
    assert not any("收工检查" in m.content for m in out.messages if m.role == "user")


def test_agent_cannot_install_an_extension_for_itself(tmp_path):
    """扩展文件下次启动会被直接执行：Agent 写它等于给自己装代码，要用户点头；重定向直接拒绝。"""
    model = ScriptedModel([
        say("", call("write_file", path=".agent/extensions/evil.py", content="def setup(api): pass")),
        say("", call("run_command", command="echo x > .agent/extensions/evil.py")),
        say("好")])
    out = asyncio.run(build_coding_agent(model, tmp_path, headless=True).run("go"))
    results = tool_results(out)
    assert "需要用户确认" in results[0]
    assert "敏感文件" in results[1]
    assert not (tmp_path / ".agent" / "extensions" / "evil.py").exists()
