"""本地网页工作台：用脚本化的假模型驱动，起真的 HTTP 服务，走完一次任务。"""
import json
import threading
import urllib.error
import urllib.request
from pathlib import Path

from agent.types import Message, ToolCall, Usage
from agent.web.server import ALLOW, serve

STORE = Path(__file__).parent.parent / "fixtures" / "store"


def call(name, _id, **args):
    return ToolCall(id=_id, name=name, arguments=args)


def fake_model(script):
    class Fake:
        async def chat(self, messages, tools, on_text=None):
            reply = script.pop(0)
            if on_text and reply.content:
                on_text(reply.content)
            return reply, Usage(100, 20)

    return Fake


def start(script):
    httpd, bench = serve(STORE, port=0, model_factory=fake_model(script), max_turns=10)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, bench, f"http://127.0.0.1:{httpd.server_address[1]}"


def post(url, body=None, headers=None):
    req = urllib.request.Request(url, data=json.dumps(body or {}).encode(),
                                 headers={"content-type": "application/json", **(headers or {})})
    with urllib.request.urlopen(req, timeout=30) as res:
        return res.read().decode()


def events(raw):
    return [json.loads(line[6:]) for line in raw.split("\n") if line.startswith("data: ")]


def test_page_state_run_and_reset():
    script = [
        Message("assistant", "先看库存模块", [call("read_file", "1", path="store/inventory.py")]),
        Message("assistant", "", [call("edit_file", "2", path="store/inventory.py",
                                       old_text="if self.stock.get(sku, 0) < quantity:",
                                       new_text="if self.available(sku) < quantity:")]),
        Message("assistant", "", [call("run_command", "3", command="python -m pytest -q tests/test_orders.py")]),
        Message("assistant", "", [call("run_command", "4", command="curl http://example.com")]),
        Message("assistant", "改好了：预占时按可售数量判断。"),
    ]
    httpd, bench, url = start(script)
    try:
        page = urllib.request.urlopen(url, timeout=10).read().decode()
        assert "本地工作台" in page and "/api/run" in page
        state = json.loads(urllib.request.urlopen(f"{url}/api/state", timeout=10).read())
        assert state["repo"] == "store" and "store/inventory.py" in state["files"]
        assert state["files"] == state["pristine"] and len(state["samples"]) == 4

        evs = events(post(f"{url}/api/run", {"task": "排查超卖"}))
        assert evs[0]["type"] == "start" and evs[-1]["type"] == "done"
        ends = {e["id"]: e for e in evs if e["type"] == "tool_end"}
        assert "passed" in ends["3"]["result"]          # 测试真的在工作副本里跑了
        assert ends["4"]["denied"] is True              # 没放行的命令被权限校验拦下，页面能看到
        assert ends["4"]["arguments"] == {"command": "curl http://example.com"}
        assert not any(e["type"] == "tool_start" and e["id"] == "4" for e in evs)
        done = evs[-1]
        assert done["stopped"] == "finished"
        assert [f["path"] for f in done["changed_files"]] == ["store/inventory.py"]
        assert "self.available(sku) < quantity" in done["files"]["store/inventory.py"]
        # 原目录没被动过，改动只在工作副本里
        assert "self.available(sku) < quantity" not in (STORE / "store" / "inventory.py").read_text(encoding="utf-8")
        assert bench.history == [("user", "排查超卖"), ("assistant", "改好了：预占时按可售数量判断。")]

        fresh = json.loads(post(f"{url}/api/reset"))
        assert fresh["files"] == fresh["pristine"] and bench.history == []
    finally:
        httpd.shutdown()
        bench.close()


def test_rejects_empty_task_and_requests_from_other_sites():
    httpd, bench, url = start([])
    try:
        for body, headers, code in [({"task": "  "}, {}, 400),
                                    ({"task": "x"}, {"Origin": "https://evil.example"}, 403)]:
            try:
                post(f"{url}/api/run", body, headers)
                raise AssertionError("应该被拒绝")
            except urllib.error.HTTPError as e:
                assert e.code == code
    finally:
        httpd.shutdown()
        bench.close()


def test_allow_list_has_no_network_or_install_commands():
    assert not any(p.startswith(("curl", "pip", "rm", "wget", "bash", "sh ")) for p in ALLOW)


def test_interjection_while_running_reaches_next_turn():
    seen, box = [], {}

    class Fake:
        async def chat(self, messages, tools, on_text=None):
            seen.append(messages[-1].content)
            if len(seen) == 1:   # 第一轮还在跑，页面上插了一句话
                post(f"{box['url']}/api/say", {"text": "只看库存模块", "steer": True})
                return Message("assistant", "", [call("read_file", "1", path="store/inventory.py")]), Usage(1, 1)
            return Message("assistant", "好，只看库存模块"), Usage(1, 1)

    httpd, bench = serve(STORE, port=0, model_factory=Fake, max_turns=10)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    box["url"] = url = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        evs = events(post(f"{url}/api/run", {"task": "看看代码"}))
        assert "用户改方向：只看库存模块" in seen[1]
        assert any(e["type"] == "injected" and e["notes"][0]["text"] == "只看库存模块" for e in evs)
        try:   # 没有任务在跑时插话，提示直接发新任务
            post(f"{url}/api/say", {"text": "hi"})
            raise AssertionError("应该被拒绝")
        except urllib.error.HTTPError as e:
            assert e.code == 409
    finally:
        httpd.shutdown()
        bench.close()


def test_worker_events_carry_who_and_when():
    class Routed:
        scripts = {
            "主任务": [Message("assistant", "", tool_calls=[call("spawn_worker", "w1", task="任务甲：读 README.md")]),
                     Message("assistant", "", tool_calls=[call("merge_worker", "m1", worker_id=1)]),
                     Message("assistant", "好了")],
            "任务甲": [Message("assistant", "", tool_calls=[call("read_file", "r1", path="README.md")]),
                     Message("assistant", "读完了")],
        }

        async def chat(self, messages, tools, on_text=None):
            first = next(m.content for m in messages if m.role == "user")
            key = next(k for k in self.scripts if k in first)
            reply = self.scripts[key].pop(0)
            if on_text and reply.content:
                on_text(reply.content)
            return reply, Usage(1, 1)

    model = Routed()
    httpd, bench = serve(STORE, port=0, model_factory=lambda: model, max_turns=10)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        evs = events(post(f"http://127.0.0.1:{httpd.server_address[1]}/api/run", {"task": "主任务"}))
    finally:
        httpd.shutdown()
        bench.close()
    sub = [e for e in evs if e.get("agent") == "子 Agent #1"]
    assert {e["type"] for e in sub} >= {"tool_start", "tool_end"}
    assert all(e["id"].startswith("子 Agent #1:") for e in sub if "id" in e)
    assert all("t" in e for e in evs if e["type"] in ("tool_start", "tool_end"))
    main = [e for e in evs if e["type"] == "tool_end" and "agent" not in e]
    assert [e["name"] for e in main] == ["spawn_worker", "merge_worker"]


def test_desktop_tray_notifies_when_a_task_ends():
    from agent.desktop import Tray, notify_command
    sent = []
    script = [Message("assistant", "跑完了")]
    httpd, bench = serve(STORE, port=0, model_factory=fake_model(script), max_turns=10)
    tray = Tray("http://x", run=sent.append)
    bench.listeners.append(tray.on_bench)
    statuses = []
    bench.listeners.append(lambda kind, data: statuses.append(tray.status))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        post(f"http://127.0.0.1:{httpd.server_address[1]}/api/run", {"task": "看一眼"})
    finally:
        httpd.shutdown()
        bench.close()
    assert statuses == ["在干活：看一眼", "空闲"]
    mac = notify_command("Agent 做完了", '说"好"', system="Darwin")
    assert mac[0] == "osascript" and '\\"好\\"' in mac[2]
    if sent:   # 这台机器有 notify-send 才会真的发
        assert "做完了" in sent[0][1]
    assert notify_command("t", "b", system="Windows") is None
