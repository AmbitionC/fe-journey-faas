"""命令行入口。

    agent-sandbox doctor               这台机器能开哪一级隔离
    agent-sandbox run -- python3 -V    在新沙箱里跑一条命令
    agent-sandbox attack               跑一遍逃逸用例，看每一招被哪一层拦下
    agent-sandbox bench -n 20          冷启动基准（--concurrency 10 并发启动，--fork 分叉延迟）
    agent-sandbox tree                 分叉树演示：一个有 bug 的函数，分三支各试一种改法，留测试分最高的
    agent-sandbox pool                 预热池对比：同一段忽高忽低的请求，不用池子 / 固定大小 / 自适应
    agent-sandbox mcp                  以 MCP 服务的形式跑（标准输入输出），给任何支持 MCP 的 Agent 用
"""
from __future__ import annotations

import argparse
import json
import sys

from .attacks import HostBait, run_attacks
from .bench import cold_start, concurrent_start, fork_latency
from .driver import SandboxError, get_driver, list_drivers
from .spec import SandboxSpec


def pick_driver(name: str) -> str:
    if name != "auto":
        return name
    try:
        get_driver("mini").create().close()
        return "mini"
    except SandboxError:
        return "process"


def cmd_doctor(args) -> int:
    for name in list_drivers():
        try:
            with get_driver(name).create() as sb:
                print(f"✓ {name}：冷启动 {sb.info.created_ms} ms")
                print(f"  {sb.info.report.summary()}")
                for n in sb.info.report.notes:
                    print(f"  · {n}")
        except SandboxError as e:
            print(f"✗ {name}：{e}")
    return 0


def cmd_run(args) -> int:
    with get_driver(pick_driver(args.driver)).create(SandboxSpec(workspace=args.workspace)) as sb:
        r = sb.exec(" ".join(args.cmd), timeout=args.timeout,
                    on_output=lambda kind, s: (sys.stdout if kind == "stdout" else sys.stderr).write(s))
        if r.timed_out:
            print(f"\n[超时 {args.timeout} 秒，已整组杀掉]", file=sys.stderr)
        return r.exit_code


def cmd_attack(args) -> int:
    leaked = 0
    with HostBait() as env, get_driver(pick_driver(args.driver)).create() as sb:
        print(sb.info.report.summary())
        rows = []
        for o in run_attacks(sb, env, on_outcome=None if args.json else
                             lambda o: print(f"{'跳过' if o.blocked is None else ('拦住' if o.blocked else '漏了')}"
                                             f"  {o.attack.title}  ←  {o.attack.layer}"
                                             + (f"\n      输出：{(o.result.stdout + o.result.stderr)[-200:].strip()!r}"
                                                if o.blocked is False else ""))):
            rows.append(o.to_dict())
            leaked += o.blocked is False
        if args.json:
            print(json.dumps({"report": sb.info.report.to_dict(), "outcomes": rows}, ensure_ascii=False, indent=1))
    return 1 if leaked else 0


def cmd_bench(args) -> int:
    name = pick_driver(args.driver)
    if args.fork:
        out = fork_latency(name, args.n, state_mb=args.state_mb)
    elif args.concurrency:
        out = concurrent_start(name, args.concurrency)
    else:
        out = cold_start(name, args.n)
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0


DEMO_CODE = """def clamp(x, lo, hi):
    if x < lo:
        return lo
    if x >= hi:
        return hi + 1
    return x
"""
DEMO_TEST = """from calc import clamp
cases = [((5, 0, 10), 5), ((-1, 0, 10), 0), ((10, 0, 10), 10), ((11, 0, 10), 10)]
print(sum(clamp(*a) == want for a, want in cases), "passed")
"""


def cmd_tree(args) -> int:
    from .forktree import ForkTree
    with get_driver(pick_driver(args.driver)).create() as sb:
        sb.write_file("calc.py", DEMO_CODE)
        sb.write_file("t.py", DEMO_TEST)
        with ForkTree(sb, label="clamp 有 bug（测试 2/4）") as tree:
            tree.explore({
                "改上界判断": "sed -i 's/x >= hi/x > hi/' calc.py",
                "去掉 +1": "sed -i 's/hi + 1/hi/' calc.py",
                "把函数删了重写": "printf 'def clamp(x, lo, hi):\\n    return max(lo, min(x, hi))\\n' > calc.py",
            }, score="python3 t.py")
            print(tree.render())
            if args.json:
                print(json.dumps(tree.to_dict(), ensure_ascii=False, indent=1))
    return 0


def cmd_pool(args) -> int:
    from .pool import TRACES, Adaptive, Fixed, bursty_trace, replay
    d = get_driver(pick_driver(args.driver))
    trace = bursty_trace(**TRACES[args.trace])
    print(f"请求表 {args.trace}：{len(trace)} 个请求，{trace[-1]:.0f} 秒内两波高峰；每个请求占用沙箱 {args.hold} 秒")
    rows = []
    for pol in (None, Fixed(1), Fixed(2), Fixed(4), Adaptive(max_size=8)):
        r = replay(d, pol, trace, hold_s=args.hold)
        rows.append(r)
        print(f"{r['policy']:<6}  命中率 {r['hit_rate']:.0%}  领用 P50 {r['acquire_ms']['p50']:.0f}ms "
              f"P90 {r['acquire_ms']['p90']:.0f}ms  空闲沙箱·秒 {r['idle_sandbox_s']:.0f}  共建 {r['created']} 个")
    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=1))
    return 0


def cmd_mcp(args) -> int:
    from .mcp import serve
    return serve(pick_driver(args.driver))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="agent-sandbox", description="可分叉的 Agent 沙箱")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("doctor").set_defaults(fn=cmd_doctor)
    p = sub.add_parser("run")
    p.add_argument("--driver", default="auto")
    p.add_argument("--workspace")
    p.add_argument("--timeout", type=float, default=30)
    p.add_argument("cmd", nargs=argparse.REMAINDER)
    p.set_defaults(fn=cmd_run)
    p = sub.add_parser("attack")
    p.add_argument("--driver", default="auto")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_attack)
    p = sub.add_parser("bench")
    p.add_argument("--driver", default="auto")
    p.add_argument("-n", type=int, default=20)
    p.add_argument("--concurrency", type=int, default=0, help="同时申请几个沙箱")
    p.add_argument("--fork", action="store_true", help="测分叉延迟（要后端支持）")
    p.add_argument("--state-mb", type=int, default=50, help="分叉前先在父沙箱里写多少 MB 的现场（默认 50）")
    p.set_defaults(fn=cmd_bench)
    p = sub.add_parser("tree")
    p.add_argument("--driver", default="auto")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_tree)
    p = sub.add_parser("pool")
    p.add_argument("--driver", default="auto")
    p.add_argument("--hold", type=float, default=0.3, help="每个请求占用沙箱多少秒")
    p.add_argument("--trace", default="bursty", choices=["bursty", "long-quiet"], help="请求到达表")
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_pool)
    p = sub.add_parser("mcp")
    p.add_argument("--driver", default="auto")
    p.set_defaults(fn=cmd_mcp)
    args = ap.parse_args(argv)
    if getattr(args, "cmd", None) and isinstance(args.cmd, list) and args.cmd[:1] == ["--"]:
        args.cmd = args.cmd[1:]
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
