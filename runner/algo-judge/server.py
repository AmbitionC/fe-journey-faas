"""
算法题判题函数（algo-judge）：在独立的 FC 函数里编译、运行 C / C++ / Java / Python 代码，逐条跑用例并判对错。

为什么单独一个函数：主函数（fe-journey-main）一个实例同时服务上百个请求，用户代码要是在里面
跑死循环、吃满内存，所有接口都会被拖慢。这里每个实例同一时刻只跑一份提交（instanceConcurrency 1），
函数总实例数也有上限（s.yaml reservedConcurrency），跑崩了也只影响这一份提交。

隔离层次（由外到内）：
 1. 独立 FC 函数：关公网出站、不挂 VPC、不绑 RAM 角色、除调用令牌外没有环境变量；
 2. 每次提交一个全新临时目录，跑完即删；
 3. 编译和运行都切到 nobody 用户（读不到本进程的令牌和环境变量），环境变量清空，
    限 CPU 时间 / 内存 / 进程数 / 写文件大小 / 打开文件数，墙钟超时整组 SIGKILL，
    每份提交结束后清掉 nobody 名下所有残留进程。

只用 Python 标准库。工具链（gcc / g++ / JDK / Python）由 build-toolchains.sh 打进 toolchains/，
本地开发没有 toolchains/ 时退回系统里的 gcc / g++ / javac / java / python3。
"""
import hmac
import json
import os
import re
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.environ.get('JUDGE_TOOLCHAINS') or os.path.join(HERE, 'toolchains')
PORT = int(os.environ.get('FC_SERVER_PORT') or os.environ.get('PORT') or 9000)
TOKEN = os.environ.pop('JUDGE_TOKEN', '')

LANGUAGES = ('c', 'cpp', 'java', 'python')
MAX_CODE = 64 * 1024
MAX_CASES = 100
MAX_CASE_BYTES = 256 * 1024
MAX_OUT_RETURN = 10000
MAX_ERR_RETURN = 4000
DEFAULT_TIME_LIMIT = 2000
MAX_TIME_LIMIT = 5000
# 一份提交（编译 + 全部用例）最多占多久；超出后剩下的用例不再跑。要小于主函数等待的时间。
REQUEST_BUDGET = 40.0
COMPILE_TIMEOUT = 20.0
NOBODY = 65534
# 同一实例同一时刻只判一份（FC 已经是单并发，这里再兜一层：清理 nobody 进程时不能误杀别的提交）
JUDGE_LOCK = threading.Lock()


def _gcc():
    root = os.path.join(TOOLS, 'gcc')
    if os.path.isfile(os.path.join(root, 'usr/bin/gcc-8')):
        env = {
            'PATH': f'{root}/usr/bin:/usr/bin:/bin',
            'LD_LIBRARY_PATH': f'{root}/usr/lib/x86_64-linux-gnu:{root}/lib/x86_64-linux-gnu',
        }
        return f'{root}/usr/bin/gcc-8', f'{root}/usr/bin/g++-8', ['--sysroot=' + root], env
    return 'gcc', 'g++', [], {'PATH': '/usr/local/bin:/usr/bin:/bin'}


def _java():
    root = os.path.join(TOOLS, 'jdk')
    if os.path.isfile(os.path.join(root, 'bin/java')):
        return f'{root}/bin/javac', f'{root}/bin/java'
    return 'javac', 'java'


def _python():
    p = os.path.join(TOOLS, 'python/bin/python3')
    return p if os.path.isfile(p) else (shutil.which('python3') or sys.executable)


JAVA_RUN_FLAGS = [
    '-Xmx256m', '-Xss64m', '-XX:+UseSerialGC', '-XX:TieredStopAtLevel=1',
    '-XX:MaxMetaspaceSize=128m', '-XX:ReservedCodeCacheSize=64m', '-XX:MaxDirectMemorySize=32m',
    '-Dfile.encoding=UTF-8', '-Dstdout.encoding=UTF-8',
]


def java_main_class(code):
    """public class 的名字决定文件名；没写 public class 就按 Main。"""
    m = re.search(r'public\s+(?:final\s+|abstract\s+)*class\s+([A-Za-z_]\w*)', code)
    return m.group(1) if m else 'Main'


def normalize_output(text):
    """比较前去掉每行行尾空白和末尾空行（与常见 OJ 一致，避免多一个空格就判错）。"""
    lines = str(text or '').replace('\r\n', '\n').split('\n')
    lines = [l.rstrip() for l in lines]
    while lines and lines[-1] == '':
        lines.pop()
    while lines and lines[0] == '':
        lines.pop(0)
    return '\n'.join(lines)


def _limits(cpu_sec, mem_bytes, nproc, fsize):
    def apply():
        os.setsid()
        resource.setrlimit(resource.RLIMIT_CPU, (cpu_sec, cpu_sec + 1))
        if mem_bytes:
            resource.setrlimit(resource.RLIMIT_AS, (mem_bytes, mem_bytes))
        resource.setrlimit(resource.RLIMIT_FSIZE, (fsize, fsize))
        resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        try:
            resource.setrlimit(resource.RLIMIT_STACK, (256 << 20, 256 << 20))
        except (ValueError, OSError):
            pass
        if os.geteuid() == 0:
            os.setgroups([])
            os.setgid(NOBODY)
            os.setuid(NOBODY)
            # NPROC 按用户计数：只有切到专用的 nobody 才设，普通用户（本地 / CI 单测）名下本来就有一堆进程
            resource.setrlimit(resource.RLIMIT_NPROC, (nproc, nproc))
    return apply


def kill_leftovers():
    """杀掉 nobody 名下所有进程（防止用户代码 fork 出脱离进程组的后台进程）。"""
    if os.geteuid() != 0:
        return
    pid = os.fork()
    if pid == 0:
        try:
            os.setgroups([])
            os.setgid(NOBODY)
            os.setuid(NOBODY)
            os.kill(-1, signal.SIGKILL)
        except Exception:
            pass
        os._exit(0)
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass
    reap_orphans()


def reap_orphans():
    """本进程是 child subreaper：脱离进程组的孤儿会挂到这里，被杀后在这里收尸，不留僵尸。"""
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if not pid:
            return


def become_subreaper():
    try:
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        libc.prctl(36, 1, 0, 0, 0)  # PR_SET_CHILD_SUBREAPER
    except Exception:  # noqa: BLE001
        pass


def run_limited(argv, cwd, stdin_path, *, cpu_ms, wall_sec, mem_bytes, nproc=32, fsize=16 << 20, env=None):
    """在限制下跑一个命令。stdout / stderr 写到文件（受 RLIMIT_FSIZE 封顶），读回前一段。"""
    out_path = os.path.join(cwd, '.stdout')
    err_path = os.path.join(cwd, '.stderr')
    with open(stdin_path, 'rb') as fin, open(out_path, 'wb') as fout, open(err_path, 'wb') as ferr:
        if os.geteuid() == 0:
            for p in (out_path, err_path):
                os.chown(p, NOBODY, NOBODY)
        cpu_sec = max(1, -(-cpu_ms // 1000))
        start = time.monotonic()
        proc = subprocess.Popen(
            argv, cwd=cwd, stdin=fin, stdout=fout, stderr=ferr, close_fds=True,
            env={'LANG': 'C.UTF-8', 'HOME': cwd, 'TMPDIR': cwd, **(env or {'PATH': '/usr/bin:/bin'})},
            preexec_fn=_limits(cpu_sec, mem_bytes, nproc, fsize),
        )
        timed_out = False
        status = 0
        usage = None
        while True:
            pid, status, usage = os.wait4(proc.pid, os.WNOHANG)
            if pid:
                break
            if time.monotonic() - start > wall_sec:
                timed_out = True
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                _, status, usage = os.wait4(proc.pid, 0)
                break
            time.sleep(0.003)
        proc.returncode = status
        wall_ms = int((time.monotonic() - start) * 1000)
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    cpu_used = int((usage.ru_utime + usage.ru_stime) * 1000) if usage else 0
    sig = os.WTERMSIG(status) if os.WIFSIGNALED(status) else 0
    code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else -1
    if sig == signal.SIGXCPU or cpu_used > cpu_ms:
        timed_out = True

    def read(p, n):
        with open(p, 'rb') as f:
            data = f.read(n + 1)
        text = data[:n].decode('utf-8', 'replace')
        return text + ('\n…（输出过长，已截断）' if len(data) > n else '')

    return {
        'stdout': read(out_path, 64 * 1024),
        'stderr': read(err_path, MAX_ERR_RETURN),
        'exitCode': code,
        'signal': sig,
        'timedOut': timed_out,
        'cpuMs': cpu_used,
        'wallMs': wall_ms,
        'memoryKb': usage.ru_maxrss if usage else 0,
        'outputLimit': sig == signal.SIGXFSZ,
    }


SIGNAL_HINT = {
    signal.SIGSEGV: '段错误（SIGSEGV）：数组越界、空指针或递归太深',
    signal.SIGFPE: '算术错误（SIGFPE）：多半是除以 0',
    signal.SIGABRT: '程序中止（SIGABRT）：断言失败或异常未捕获',
    signal.SIGKILL: '进程被终止（SIGKILL）：多半是内存超限',
    signal.SIGBUS: '总线错误（SIGBUS）',
}


def case_error(r, language, time_limit):
    if r['timedOut']:
        return f'运行超时（超过 {time_limit} ms）'
    if r['outputLimit']:
        return '输出超过 16MB 上限'
    stderr = r['stderr'].strip()
    if r['signal']:
        hint = SIGNAL_HINT.get(r['signal'], f'进程被信号 {r["signal"]} 终止')
        return hint + (('\n' + stderr) if stderr else '')
    if r['exitCode'] != 0:
        if language == 'java' and 'OutOfMemoryError' in stderr:
            return '内存超限（Java 堆 256MB）\n' + stderr
        if language == 'python' and 'MemoryError' in stderr:
            return '内存超限（512MB）\n' + stderr
        return stderr or f'程序退出码 {r["exitCode"]}'
    return None


def compile_and_prepare(language, code, work):
    """写源码、编译。返回 (运行命令, 运行环境, 内存上限, 进程数上限, 编译错误)。"""
    empty = os.path.join(work, '.empty')
    open(empty, 'w').close()
    if language in ('c', 'cpp'):
        gcc, gxx, extra, env = _gcc()
        src = os.path.join(work, 'main.c' if language == 'c' else 'main.cpp')
        with open(src, 'w', encoding='utf-8') as f:
            f.write(code)
        if language == 'c':
            argv = [gcc, *extra, '-std=gnu11', '-O2', '-pipe', '-o', 'main', 'main.c', '-lm']
        else:
            argv = [gxx, *extra, '-std=gnu++17', '-O2', '-pipe', '-static-libstdc++', '-static-libgcc',
                    '-o', 'main', 'main.cpp', '-lm']
        r = run_limited(argv, work, empty, cpu_ms=int(COMPILE_TIMEOUT * 1000), wall_sec=COMPILE_TIMEOUT,
                        mem_bytes=1536 << 20, nproc=32, fsize=64 << 20, env=env)
        if r['exitCode'] != 0 or not os.path.isfile(os.path.join(work, 'main')):
            return None, None, 0, 0, compile_message(r, work)
        return [os.path.join(work, 'main')], None, 1024 << 20, 16, None
    if language == 'java':
        javac, java = _java()
        cls = java_main_class(code)
        with open(os.path.join(work, cls + '.java'), 'w', encoding='utf-8') as f:
            f.write(code)
        argv = [javac, '-J-Xmx384m', '-J-XX:+UseSerialGC', '-J-XX:TieredStopAtLevel=1',
                '-encoding', 'UTF-8', '-nowarn', '-d', '.', cls + '.java']
        r = run_limited(argv, work, empty, cpu_ms=int(COMPILE_TIMEOUT * 1000), wall_sec=COMPILE_TIMEOUT,
                        mem_bytes=0, nproc=128, fsize=64 << 20, env={'PATH': '/usr/bin:/bin'})
        if r['exitCode'] != 0:
            return None, None, 0, 0, compile_message(r, work)
        return [java, *JAVA_RUN_FLAGS, '-cp', '.', cls], None, 0, 128, None
    if language == 'python':
        with open(os.path.join(work, 'main.py'), 'w', encoding='utf-8') as f:
            f.write(code)
        py = _python()
        # 先只做语法检查（不执行），语法错误按编译错误报，和其他语言一致
        r = run_limited([py, '-I', '-B', '-c', 'import ast,sys; ast.parse(open("main.py",encoding="utf-8").read(), "main.py")'],
                        work, empty, cpu_ms=5000, wall_sec=8, mem_bytes=512 << 20, nproc=16,
                        env={'PATH': '/usr/bin:/bin'})
        if r['exitCode'] != 0:
            return None, None, 0, 0, compile_message(r, work)
        return [py, '-I', '-B', 'main.py'], {'PATH': '/usr/bin:/bin', 'PYTHONIOENCODING': 'utf-8'}, 512 << 20, 16, None
    raise ValueError('unsupported language')


def compile_message(r, work):
    if r['timedOut']:
        return f'编译超时（超过 {int(COMPILE_TIMEOUT)} 秒）'
    text = (r['stderr'] or r['stdout']).strip() or f'编译失败（退出码 {r["exitCode"]}）'
    return text.replace(work + '/', '').replace(work, '.')[:MAX_ERR_RETURN]


def judge(payload):
    language = str(payload.get('language') or '')
    if language not in LANGUAGES:
        return 400, {'error': f'unsupported language: {language}'}
    code = str(payload.get('code') or '')
    if not code.strip() or len(code.encode('utf-8')) > MAX_CODE:
        return 400, {'error': 'code empty or too large'}
    cases = payload.get('cases')
    if not isinstance(cases, list) or not cases or len(cases) > MAX_CASES:
        return 400, {'error': 'cases must be a non-empty list'}
    tl = int(payload.get('timeLimitMs') or DEFAULT_TIME_LIMIT)
    tl = max(200, min(tl, MAX_TIME_LIMIT))
    stop_on_error = payload.get('stopOnError', True) is not False

    started = time.monotonic()
    work = tempfile.mkdtemp(prefix='judge-', dir='/tmp')
    try:
        if os.geteuid() == 0:
            os.chown(work, NOBODY, NOBODY)
        os.chmod(work, 0o700)
        run_argv, run_env, mem, nproc, compile_error = compile_and_prepare(language, code, work)
        compile_ms = int((time.monotonic() - started) * 1000)
        if compile_error is not None:
            return 200, {'compileError': compile_error, 'results': [], 'compileMs': compile_ms}

        results = []
        truncated = False
        for tc in cases:
            stdin = str((tc or {}).get('input') or '')
            expected = str((tc or {}).get('expectedOutput') or '')
            if len(stdin) > MAX_CASE_BYTES:
                return 400, {'error': 'case input too large'}
            if time.monotonic() - started > REQUEST_BUDGET:
                truncated = True
                break
            stdin_path = os.path.join(work, '.stdin')
            with open(stdin_path, 'w', encoding='utf-8') as f:
                f.write(stdin if stdin.endswith('\n') or not stdin else stdin + '\n')
            wall = tl / 1000 * 2 + (2.0 if language == 'java' else 0.5)
            r = run_limited(run_argv, work, stdin_path, cpu_ms=tl, wall_sec=wall,
                            mem_bytes=mem, nproc=nproc, env=run_env)
            err = case_error(r, language, tl)
            if err:
                err = err.replace(work + '/', '').replace(work, '.')
            actual = normalize_output(r['stdout'])
            passed = err is None and actual == normalize_output(expected)
            results.append({
                'actualOutput': actual[:MAX_OUT_RETURN],
                'debugOutput': (r['stderr'].strip()[:MAX_ERR_RETURN] or None) if err is None else None,
                'passed': passed,
                'runtime': r['cpuMs'],
                'memory': r['memoryKb'],
                'error': err,
                'timedOut': r['timedOut'],
            })
            kill_leftovers()
            if err is not None and stop_on_error:
                break
        return 200, {
            'results': results,
            'truncated': truncated,
            'compileMs': compile_ms,
            'totalMs': int((time.monotonic() - started) * 1000),
        }
    finally:
        kill_leftovers()
        shutil.rmtree(work, ignore_errors=True)


def health():
    gcc, gxx, _, env = _gcc()
    javac, java = _java()
    info = {'ok': True, 'languages': list(LANGUAGES), 'uid': os.geteuid()}
    for name, argv, e in (
        ('gcc', [gcc, '-dumpfullversion'], env),
        ('java', [java, '-version'], None),
        ('python', [_python(), '-V'], None),
    ):
        try:
            p = subprocess.run(argv, capture_output=True, text=True, timeout=20, env=e)
            info[name] = (p.stdout + p.stderr).strip().splitlines()[0]
        except Exception as exc:  # noqa: BLE001
            info[name] = 'unavailable: ' + type(exc).__name__
            info['ok'] = False
    return info


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def _send(self, status, body):
        data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('content-type', 'application/json; charset=utf-8')
        self.send_header('content-length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        sys.stderr.write('[algo-judge] ' + (fmt % args) + '\n')

    def _read_body(self, limit):
        """兼容 content-length 和分块传输（FC 网关转发时可能用后者）。"""
        if 'chunked' in (self.headers.get('transfer-encoding') or '').lower():
            chunks, total = [], 0
            while True:
                size = int(self.rfile.readline().split(b';')[0].strip() or b'0', 16)
                if size == 0:
                    while self.rfile.readline() not in (b'\r\n', b'\n', b''):
                        pass
                    break
                total += size
                if total > limit:
                    raise ValueError('too large')
                chunks.append(self.rfile.read(size))
                self.rfile.readline()
            return b''.join(chunks)
        length = int(self.headers.get('content-length') or 0)
        if length > limit:
            raise ValueError('too large')
        return self.rfile.read(length) if length > 0 else b''

    def do_GET(self):
        if self.path.rstrip('/') in ('', '/health'):
            return self._send(200, health())
        return self._send(404, {'error': 'not found'})

    def do_POST(self):
        # 先把请求体读完再决定怎么回：FC 网关会复用连接，没读完的请求体会被当成下一个请求的开头
        try:
            raw = self._read_body(8 * 1024 * 1024)
        except ValueError:
            self.close_connection = True
            return self._send(413, {'error': 'body too large'})
        if self.path.rstrip('/') != '/judge':
            return self._send(404, {'error': 'not found'})
        given = self.headers.get('x-judge-token') or ''
        if not TOKEN or not hmac.compare_digest(given.encode(), TOKEN.encode()):
            return self._send(401, {'error': 'unauthorized'})
        try:
            payload = json.loads(raw.decode('utf-8'))
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f'[algo-judge] bad body ({len(raw)} bytes, {dict(self.headers)!r}): {exc!r}\n')
            return self._send(400, {'error': 'invalid json', 'bytes': len(raw)})
        try:
            with JUDGE_LOCK:
                status, body = judge(payload if isinstance(payload, dict) else {})
        except Exception as exc:  # noqa: BLE001
            sys.stderr.write(f'[algo-judge] internal error: {exc!r}\n')
            status, body = 500, {'error': 'internal error'}
        return self._send(status, body)


if __name__ == '__main__':
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    become_subreaper()
    # 多线程收连接：网关空闲着的长连接不能把新连接堵住；真正判题由 JUDGE_LOCK 串行
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
