"""判题函数 algo-judge 的线上冒烟：python3 scripts/smoke-algo-judge.py <URL>（令牌取环境变量 ALGO_JUDGE_TOKEN）。

四种语言各跑一道两数之和；再验隔离：无令牌被拒、死循环被掐、读不到令牌、外网不通、fork 炸弹之后照常能判。
任何一项不对就非零退出。只用标准库。
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'runner', 'algo-judge'))
import test_server as samples  # noqa: E402  复用单测里的四种语言样例

URL = sys.argv[1].rstrip('/')
TOKEN = os.environ['ALGO_JUDGE_TOKEN']
CASES = samples.TWO_SUM_CASES


def post(body, token=TOKEN, timeout=90):
    req = urllib.request.Request(URL + '/judge', data=json.dumps(body).encode(), method='POST',
                                 headers={'content-type': 'application/json', 'x-judge-token': token})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        print(f'HTTP {e.code}: {e.read()[:500]!r}')
        return e.code, None


def judge(language, code, cases=CASES, **kw):
    t = time.monotonic()
    status, body = post({'language': language, 'code': code, 'cases': cases, **kw})
    assert status == 200, (language, status)
    print(f'{language}: {time.monotonic() - t:.1f}s {json.dumps(body, ensure_ascii=False)[:400]}')
    return body


def check(cond, msg):
    if not cond:
        print('冒烟失败：' + msg)
        sys.exit(1)


status, _ = post({'language': 'python', 'code': 'print(1)', 'cases': CASES}, token='wrong')
check(status == 401, f'错误令牌返回 {status}，应为 401')

for lang, code in (('cpp', samples.CPP_TWO_SUM), ('c', samples.C_TWO_SUM),
                   ('java', samples.JAVA_TWO_SUM), ('python', samples.PY_TWO_SUM)):
    body = judge(lang, code)
    check('compileError' not in body and len(body['results']) == 2 and all(r['passed'] for r in body['results']),
          f'{lang} 两数之和没有全部通过')

body = judge('cpp', 'int main(){ volatile long x=0; for(;;) x++; }', timeLimitMs=500)
check(body['results'][0]['timedOut'], '死循环没有被判超时')

body = judge('python', 'print(open("/proc/1/environ","rb").read()[:20])', cases=CASES[:1])
check(body['results'][0]['error'], '用户代码能读到判题进程的环境变量')
body = judge('python', 'import os\nprint(os.getuid(), sorted(os.environ))', cases=CASES[:1])
check('JUDGE_TOKEN' not in json.dumps(body) and 'ALIBABA' not in json.dumps(body), '用户代码能看到令牌或云凭证')

net = ('import socket\ns = socket.socket()\ns.settimeout(4)\n'
       'try:\n    s.connect(("223.5.5.5", 53))\n    print("NET_OK")\nexcept Exception as e:\n    print("NET_BLOCKED", type(e).__name__)')
body = judge('python', net, cases=CASES[:1], timeLimitMs=5000)
check('NET_OK' not in body['results'][0]['actualOutput'], '判题函数竟然能连外网')

judge('python', 'import os\nwhile True:\n    try:\n        os.fork()\n    except OSError:\n        pass',
      cases=CASES[:1], timeLimitMs=500)
body = judge('python', samples.PY_TWO_SUM)
check(all(r['passed'] for r in body['results']), 'fork 炸弹之后判题不正常了')

print('判题函数冒烟全部通过')
