"""自我变好：任务后复盘写教训、沉淀技能草稿、记忆整理时归纳技能、空闲时自动整理、复盘实验。"""
import asyncio
import json

from agent.build import build_coding_agent
from agent.evals.runner import Task, run_task
from agent.evolve.reflect import (accept, proposals, reflect, reject, transcript, worth_reflecting)
from agent.extensions.skills import discover
from agent.model import ScriptedModel
from agent.runtime.resident import Resident
from agent.state.dream import consolidate
from agent.state.memory import MemoryStore
from agent.types import Message, ToolCall


def call(name, _id="c1", **args):
    return ToolCall(id=_id, name=name, arguments=args)


def say(text="", *calls):
    return Message("assistant", text, tool_calls=list(calls))


def bumpy_session():
    """一次绕了弯路的任务：先跑错测试命令被拒，再换对。"""
    return [
        Message("system", "系统提示词"),
        Message("user", "修好金额舍入"),
        say("", call("run_command", "a", command="npm test")),
        Message("tool", "这次操作被拒绝了：npm test 不在放行列表", tool_call_id="a"),
        say("", call("run_command", "b", command="python -m pytest -q")),
        Message("tool", "[退出码 1] 2 failed", tool_call_id="b"),
        say("", call("edit_file", "c", path="store/money.py", old_text="round(", new_text="half_up(")),
        Message("tool", "已修改 store/money.py。", tool_call_id="c"),
        say("", call("run_command", "d", command="python -m pytest -q")),
        Message("tool", "[退出码 0]", tool_call_id="d"),
        say("修好了"),
    ]


def test_transcript_numbers_steps_and_drops_system_prompt():
    text, n = transcript(bumpy_session())
    assert "系统提示词" not in text and text.startswith("[1] 用户：修好金额舍入")
    assert n == 10 and "[3] 结果：这次操作被拒绝了" in text


def test_only_bumpy_tasks_get_reflected():
    smooth = [Message("user", "看看 README"), say("", call("read_file", path="README.md")),
              Message("tool", "内容", tool_call_id="c1"), say("就是个说明")]
    assert not worth_reflecting("finished", 2, smooth)
    assert worth_reflecting("finished", 4, bumpy_session())       # 被拒绝过
    assert worth_reflecting("max_turns", 2, smooth)                # 没正常结束
    assert worth_reflecting("finished", 9, smooth)                 # 绕了很多轮


def test_reflect_keeps_lessons_with_evidence_and_drafts_a_skill(tmp_path):
    store = MemoryStore(tmp_path / "m.db", scope="p")
    plan = {"lessons": [
        {"title": "这个项目跑测试用 python -m pytest", "content": "npm test 不在放行列表，直接用 python -m pytest -q",
         "evidence": [2, 3]},
        {"title": "金额要四舍五入到分", "content": "不要用 round", "evidence": [99]},    # 编号对不上
        {"title": "", "content": "没标题", "evidence": [1]},
    ], "skill": {"name": "Fix Money Rounding!", "description": "修金额舍入类问题",
                 "body": "1. 先跑测试\n2. 把 round 换成四舍五入", "evidence": [5, 7]}}
    model = ScriptedModel([say(json.dumps(plan, ensure_ascii=False))])
    skills = tmp_path / "skills"
    r = asyncio.run(reflect(bumpy_session(), model, store, skills, "修好金额舍入"))
    assert len(r.lessons) == 1 and "python -m pytest" in r.lessons[0]
    assert any("没有指出对得上的步骤" in s for s in r.skipped)
    assert "证据：第 [2, 3] 步" in store.read(1)
    # 技能草稿：名字被规整，放在 _proposed 下，不会被加载
    assert r.proposal == skills / "_proposed" / "fix-money-rounding" / "SKILL.md"
    assert discover(skills) == [] and [p.parent.name for p in proposals(skills)] == ["fix-money-rounding"]
    assert "修好金额舍入" in r.proposal.read_text()
    assert "已接受" in accept(skills, "fix-money-rounding")
    assert [s.name for s in discover(skills)] == ["fix-money-rounding"]
    assert "没有名为" in reject(skills, "fix-money-rounding")


def test_reflect_tolerates_garbage(tmp_path):
    store = MemoryStore(tmp_path / "m.db", scope="p")
    r = asyncio.run(reflect(bumpy_session(), ScriptedModel([say("我觉得挺好的")]), store, tmp_path))
    assert r.report() == "这次没有值得记的。" and store.index() == ""


def test_skill_needs_enough_steps(tmp_path):
    short = [Message("user", "改个字"), say("", call("edit_file", path="a", old_text="x", new_text="y")),
             Message("tool", "已修改", tool_call_id="c1"), say("好了")]
    plan = {"lessons": [], "skill": {"name": "rename", "description": "改字", "body": "改", "evidence": [1]}}
    r = asyncio.run(reflect(short, ScriptedModel([say(json.dumps(plan))]), MemoryStore(tmp_path / "m.db", "p"),
                            tmp_path / "skills"))
    assert r.proposal is None and any("步骤太少" in s for s in r.skipped)


def test_dream_promotes_recurring_lessons_to_a_skill_draft(tmp_path):
    store = MemoryStore(tmp_path / "m.db", scope="p")
    store.save("lesson", "金额用分存", "金额一律用整数分")
    store.save("lesson", "舍入用四舍五入", "不要用 round 的银行家舍入")
    plan = {"merge": [], "delete": [], "retitle": [], "promote": [
        {"ids": [1, 2], "name": "money-rules", "description": "改金额相关代码时用", "body": "1. 用分\n2. 四舍五入"},
        {"ids": [7], "name": "ghost", "description": "x", "body": "x"},                      # 编号不存在
    ]}
    report = asyncio.run(consolidate(store, ScriptedModel([say(json.dumps(plan))]), tmp_path / "skills"))
    assert "技能草稿 money-rules" in report and "ghost" not in report
    assert len(store._rows()) == 2  # 提升成技能不动记忆本身


def test_resident_dreams_once_when_idle(tmp_path):
    now = [1000.0]
    agent = build_coding_agent(ScriptedModel([]), tmp_path, headless=True)
    resident = Resident(agent, clock=lambda: now[0])
    ran = []

    async def dream():
        ran.append(now[0])

    async def go():
        resident.on_idle(600, dream)
        await resident._check_idle()          # 刚开始，不够久
        now[0] += 601
        await resident._check_idle()          # 够久了，跑一次
        await resident._check_idle()          # 同一段空闲不再跑
        resident.mark_busy()                  # 干完一次活
        now[0] += 601
        await resident._check_idle()
    asyncio.run(go())
    assert ran == [1601.0, 2202.0]


def test_bench_reflect_shares_memory_between_runs(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "a.txt").write_text("x\n")
    task = Task("t", str(repo), "新建 b.txt，内容写 y", "grep -q y b.txt", max_turns=10)
    lesson = {"lessons": [{"title": "建 b.txt 直接写", "content": "不用先看别的文件", "evidence": [1]}], "skill": None}
    model = ScriptedModel([
        say("", call("run_command", command="cat a.txt")),          # 没放行，被拒：值得复盘
        say("", call("write_file", path="b.txt", content="y\n")),
        say("好了"),
        say(json.dumps(lesson, ensure_ascii=False)),                 # 复盘
        say("", call("write_file", path="b.txt", content="y\n")),   # 第二次：系统提示词里已经有这条教训
        say("好了"),
    ])
    sessions = tmp_path / "s"
    r1 = asyncio.run(run_task(task, model, sessions, 0, {"reflect": True}))
    r2 = asyncio.run(run_task(task, model, sessions, 1, {"reflect": True}))
    assert r1.passed and r2.passed
    assert "建 b.txt 直接写" in model.seen[4][0].content
    assert (sessions / "memory.db").is_file()


def test_reflect_sees_known_lessons_and_can_update_one(tmp_path):
    store = MemoryStore(tmp_path / "m.db", scope="p")
    store.save("lesson", "金额舍入别用 round", "用 Decimal")
    plan = {"lessons": [{"title": "金额舍入用 Decimal 的 ROUND_HALF_UP", "content": "先 str 再 Decimal",
                         "evidence": [5], "update": 1}], "skill": None}
    model = ScriptedModel([say(json.dumps(plan, ensure_ascii=False))])
    r = asyncio.run(reflect(bumpy_session(), model, store))
    assert "已经记过的教训：\n#1 金额舍入别用 round" in model.seen[0][1].content
    assert "更新了 #1" in r.lessons[0] and len(store._rows()) == 1
    assert "先 str 再 Decimal" in store.read(1)
