"""FC feasibility probe: runs only bundled fixtures, never request-supplied code."""
import json
import os
from pathlib import Path
import subprocess
import tempfile

CLIMB = """#include <iostream>
int main() {
    int n;
    if (!(std::cin >> n)) return 1;
    long long a = 1, b = 1;
    for (int i = 1; i < n; ++i) { auto c = a + b; a = b; b = c; }
    std::cout << b << '\\n';
}
"""
FIXTURES = {
    "climb": (CLIMB, "3\n"),
    "compile_error": ("int main() { return ; }", ""),
    "wrong_answer": ("#include <iostream>\nint main(){ std::cout << 0; }", "3\n"),
    "timeout": ("int main() { volatile unsigned i=0; for (;;) { ++i; } }", ""),
}
COMPILER = os.environ.get("ALGORITHM_CPP_PROBE_COMPILER", "/usr/bin/g++")
PROC_ENV = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}


def handler(event, context=None):
    try:
        args = json.loads(event) if isinstance(event, (bytes, str)) and len(event) < 100 else None
    except (ValueError, UnicodeError):
        args = None
    if not isinstance(args, dict) or set(args) != {"case"} or not isinstance(args["case"], str) or args["case"] not in FIXTURES:
        return {"status": "invalid_fixture"}
    source, stdin = FIXTURES[args["case"]]
    with tempfile.TemporaryDirectory(prefix="aj-cpp-probe-") as tmp:
        Path(tmp, "main.cpp").write_text(source, encoding="utf-8")
        try:
            cc = subprocess.run(
                [COMPILER, "-std=c++17", "main.cpp", "-o", "program"],
                cwd=tmp, env=PROC_ENV, capture_output=True, text=True, timeout=10,
            )
        except FileNotFoundError:
            return {"status": "compiler_missing"}
        except subprocess.TimeoutExpired:
            return {"status": "compile_timeout"}
        if cc.returncode:
            return {"status": "compile_error", "diagnostic": cc.stderr[:1000]}
        try:
            run = subprocess.run(
                ["./program"], input=stdin, cwd=tmp, env=PROC_ENV,
                capture_output=True, text=True, timeout=0.75,
            )
        except subprocess.TimeoutExpired:
            return {"status": "time_limit_exceeded"}
        if run.returncode:
            return {"status": "runtime_error", "exit_code": run.returncode}
        # The future trusted caller, not this worker, compares against expected output.
        return {"status": "ok", "stdout": run.stdout.strip()}


if __name__ == "__main__":
    assert handler(b'{"case":"climb"}') == {"status": "ok", "stdout": "3"}
    assert handler(b'{"case":"wrong_answer"}') == {"status": "ok", "stdout": "0"}
    assert "error:" in handler(b'{"case":"compile_error"}')["diagnostic"]
    assert handler(b'{"case":"timeout"}') == {"status": "time_limit_exceeded"}
    assert handler(b'{"case":"climb","source":"ignored"}') == {"status": "invalid_fixture"}
    assert handler(b'{"case":"unknown"}') == {"status": "invalid_fixture"}
    assert handler(b'bad') == {"status": "invalid_fixture"}
    print("PASS 7/7: C++ output, wrong output, compilation diagnostics, timeout, fixture-only request boundary")
