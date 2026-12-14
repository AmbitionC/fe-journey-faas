"""实验台：同一批任务比较几个版本的 Agent。"""
import asyncio
import json
import shutil
from pathlib import Path

import pytest

from agent.evals.bench import Experiment, compare, render, run_experiment
from agent.evals.runner import Result, Task, grade, snapshot
from agent.model import ScriptedModel
from agent.types import Message, ToolCall
from test_evals import FIXED

ROOT = Path(__file__).resolve().parent.parent


def R(task, passed, turns=3):
    return Result(task, passed, "", turns, 100, 10, 1.0, "finished", "")


def test_compare_ignores_unstable_tasks_and_names_what_changed():
    base = [R("a", True), R("a", True), R("b", True), R("b", True), R("c", False), R("c", False), R("d", True), R("d", False)]
    var = [R("a", True), R("a", True), R("b", False), R("b", False), R("c", True), R("c", True), R("d", True), R("d", True)]
    c = compare(base, var)
    assert (c["verdict"], c["better"], c["worse"], c["unstable"]) == ("有得有失", ["c"], ["b"], ["d"])
    assert c["per_task"]["b"] == {"baseline": "2/2", "variant": "0/2"}
    assert compare(base, base)["verdict"] == "看不出差别"
    assert compare([R("a", False)], [R("a", True)])["verdict"] == "变好"
    # 只是从全过变成时过时不过，不下「变差」的结论
    assert compare([R("a", True), R("a", True)], [R("a", True), R("a", False)])["verdict"] == "看不出差别"


def write_exp(tmp_path, **override):
    exp = {"name": "t", "question": "去掉写文件工具会怎样？", "tasks": str(ROOT / "evals" / "tasks"),
           "only": ["cart-rounding"], "baseline": "完整",
           "variants": [{"name": "完整"}, {"name": "不能写", "note": "只读", "build": {"enabled_tools": ["read_file"]}}],
           **override}
    path = tmp_path / "exp.json"
    path.write_text(json.dumps(exp, ensure_ascii=False))
    return path


def test_experiment_file_is_validated(tmp_path):
    assert [t.id for t in Experiment.load(write_exp(tmp_path)).tasks] == ["cart-rounding"]
    with pytest.raises(ValueError, match="不认识的参数：model"):
        Experiment.load(write_exp(tmp_path, variants=[{"name": "a"}, {"name": "b", "build": {"model": "x"}}], baseline="a"))
    with pytest.raises(ValueError, match="baseline"):
        Experiment.load(write_exp(tmp_path, baseline="没有这个版本"))
    with pytest.raises(ValueError, match="没有找到任务"):
        Experiment.load(write_exp(tmp_path, only=["不存在"]))


def test_shipped_experiments_load():
    for f in sorted((ROOT / "evals" / "experiments").glob("*.json")):
        exp = Experiment.load(f)
        assert len(exp.tasks) >= 3 and exp.question and len(exp.variants) >= 2, f.name


def test_run_experiment_end_to_end_with_scripted_model(tmp_path):
    def fix():
        return ScriptedModel([
            Message("assistant", "", [ToolCall("0", "read_file", {"path": "shop/cart.py"})]),
            Message("assistant", "", [ToolCall("1", "write_file", {"path": "shop/cart.py", "content": FIXED})]),
            Message("assistant", "修好了")])

    report = asyncio.run(run_experiment(Experiment.load(write_exp(tmp_path)), lambda v: fix(), tmp_path / "out", repeat=1))
    full, readonly = report["variants"]["完整"], report["variants"]["不能写"]
    assert full["summary"]["pass_rate"] == 1 and "vs_baseline" not in full
    # 同样的回复，拿掉写文件工具后改不了代码
    assert readonly["summary"]["pass_rate"] == 0
    assert readonly["vs_baseline"]["verdict"] == "变差" and readonly["vs_baseline"]["worse"] == ["cart-rounding"]
    assert (tmp_path / "out" / "sessions" / "不能写" / "cart-rounding-0.jsonl").is_file()
    text = render(report)
    assert "| 完整 | 100% |" in text and "| 不能写 | 0% |" in text and "变差的任务：cart-rounding" in text
    assert "## 不能写：只读" in text


@pytest.mark.parametrize("task_id,patch", [
    ("store-oversell", ("store/inventory.py", "if self.stock.get(sku, 0) < quantity:", "if self.available(sku) < quantity:")),
])
def test_store_task_fails_before_fix_and_passes_after(tmp_path, task_id, patch):
    task = Task.load(ROOT / "evals" / "tasks" / f"{task_id}.json")
    work = tmp_path / "repo"
    shutil.copytree(task.repo, work, ignore=shutil.ignore_patterns("__pycache__", ".pytest_cache"))
    before = snapshot(work, task.forbid_changes)
    ok, reason = grade(task, work, before)
    assert not ok and "预占了两次" in reason
    path, old, new = patch
    src = (work / path).read_text()
    assert old in src
    (work / path).write_text(src.replace(old, new))
    assert grade(task, work, before) == (True, "通过")


def test_store_failing_tests_task_fails_on_untouched_fixture(tmp_path):
    task = Task.load(ROOT / "evals" / "tasks" / "store-failing-tests.json")
    work = tmp_path / "repo"
    shutil.copytree(task.repo, work, ignore=shutil.ignore_patterns("__pycache__", ".pytest_cache"))
    ok, reason = grade(task, work, snapshot(work, task.forbid_changes))
    assert not ok and "5 failed" in reason
