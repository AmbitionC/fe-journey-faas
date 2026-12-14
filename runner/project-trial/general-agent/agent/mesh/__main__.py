"""组网的命令行：起中转、看伙伴、核对指纹、接活。

    python -m agent.mesh relay --port 8765 --dump relay.jsonl     # 起中转服务（只转发密文）
    python -m agent.mesh serve --relay URL --name tester --desc "跑测试、补测试"   # 接活的 Agent
    python -m agent.mesh peers --relay URL --name main             # 看有哪些伙伴、指纹是多少
    python -m agent.mesh trust 3f9a-1c2e --name main               # 核对过指纹后信任它
派活的一方直接用主程序：agent --mesh URL（见 cli.py）。
"""
from __future__ import annotations

import argparse
import asyncio
from pathlib import Path

from ..kernel.permission import Rule
from .crypto import HAVE_CRYPTO, INSTALL_HINT


def _profile(a, accepts: bool = True):
    from .profile import Profile
    return Profile.open(a.name, a.desc or "", a.skill or None, home=Path(a.home) if a.home else None,
                        accepts_tasks=accepts)


async def _serve(a) -> None:
    from ..build import build_coding_agent
    from ..providers import load_router, make_model

    prof = _profile(a)
    node = prof.node(a.relay, a.token)
    model = make_model(a.model) if a.model else load_router(Path.cwd())

    def make_agent(root: Path):
        # 在临时目录里干活：改文件不用问（改的是对方发来的副本），命令只放行跑测试，见 node.py 的三条底线
        rules = [Rule("write_file", "*", "allow"), Rule("edit_file", "*", "allow"),
                 *(Rule("run_command", p, "allow") for p in ["python -m pytest*", "pytest*", *a.allow])]
        return build_coding_agent(model, root, rules=rules, headless=True, subagents=False,
                                  max_turns=a.max_turns, code_intel=True, taint_allow=["python -m pytest*", "pytest*", *a.allow])

    node.make_agent = make_agent
    node.log = lambda text: print(text, flush=True)
    for status, card in node.discover():
        print(f"[{status}] {card.line()}")
    print(f"{prof.card.name} 在线，指纹 {prof.identity.fingerprint}。只接信任名单里的 Agent 派的活。", flush=True)
    await node.serve()


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="python -m agent.mesh", description="Agent 组网")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("relay", help="起中转服务")
    r.add_argument("--host", default="127.0.0.1")
    r.add_argument("--port", type=int, default=8765)
    r.add_argument("--token")
    r.add_argument("--dump")
    for name in ("serve", "peers", "trust", "whoami"):
        s = sub.add_parser(name)
        s.add_argument("--name", required=True, help="本机在组网里的名字")
        s.add_argument("--desc", help="一句话说明能干什么（写进名片）")
        s.add_argument("--skill", action="append", help="会的技能，可重复（写进名片）")
        s.add_argument("--home", help="身份放在哪，默认 ~/.agent/mesh")
        if name in ("serve", "peers"):
            s.add_argument("--relay", required=True)
            s.add_argument("--token")
        if name == "serve":
            s.add_argument("--model")
            s.add_argument("--max-turns", type=int, default=30)
            s.add_argument("--allow", action="append", default=[], metavar="PATTERN",
                           help="接活时额外放行的命令（默认只放行跑测试）")
        if name == "trust":
            s.add_argument("fingerprint")
    a = p.parse_args(argv)
    if a.cmd == "relay":
        from .relay import main as relay_main
        relay_main([f"--host={a.host}", f"--port={a.port}", *([f"--token={a.token}"] if a.token else []),
                    *([f"--dump={a.dump}"] if a.dump else [])])
        return
    if not HAVE_CRYPTO:
        raise SystemExit(INSTALL_HINT)
    if a.cmd == "whoami":
        prof = _profile(a)
        print(f"{prof.card.name} 的指纹 {prof.identity.fingerprint}")
    elif a.cmd == "peers":
        node = _profile(a).node(a.relay, a.token)
        for status, card in node.discover():
            print(f"[{status}] {card.line()}")
    elif a.cmd == "trust":
        try:
            card = _profile(a).trust.trust(a.fingerprint)
        except KeyError as e:
            raise SystemExit(f"{e.args[0]}。先用 peers 拉一遍名片。") from None
        print(f"已信任 {card.name}（{card.fingerprint}）")
    elif a.cmd == "serve":
        asyncio.run(_serve(a))


if __name__ == "__main__":
    main()
