"""判题函数的单测：python3 -m unittest runner/algo-judge/test_server.py

本地没有 toolchains/ 时用系统里的 gcc / g++ / javac / java / python3；CI 里会在 Debian 10
容器里对着打好的 toolchains/ 再跑一遍（见 build-toolchains.sh 末尾）。
以 root 运行时会切到 nobody 用户，隔离相关的用例只在 root 下有意义。
"""
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import server  # noqa: E402

server.become_subreaper()

TWO_SUM_CASES = [
    {'input': '[2,7,11,15]\n9', 'expectedOutput': '[0,1]'},
    {'input': '[3,2,4]\n6', 'expectedOutput': '[1,2]'},
]

CPP_TWO_SUM = r'''
#include <bits/stdc++.h>
using namespace std;
int main() {
    string line; getline(cin, line); int target; cin >> target;
    vector<int> a; string num;
    for (char c : line) { if (isdigit(c) || c == '-') num += c; else if (!num.empty()) { a.push_back(stoi(num)); num.clear(); } }
    unordered_map<int,int> seen;
    for (int i = 0; i < (int)a.size(); i++) {
        auto it = seen.find(target - a[i]);
        if (it != seen.end()) { printf("[%d,%d]\n", it->second, i); return 0; }
        seen[a[i]] = i;
    }
}
'''

C_TWO_SUM = r'''
#include <stdio.h>
int main() {
    int a[100], n = 0, t; char ch;
    scanf(" [");
    while (scanf("%d", &a[n]) == 1) { n++; scanf("%c", &ch); if (ch == ']') break; }
    scanf("%d", &t);
    for (int i = 0; i < n; i++) for (int j = i + 1; j < n; j++) if (a[i] + a[j] == t) { printf("[%d,%d]\n", i, j); return 0; }
    return 0;
}
'''

JAVA_TWO_SUM = r'''
import java.util.*;
public class Main {
    public static void main(String[] args) {
        Scanner sc = new Scanner(System.in);
        String line = sc.nextLine().replaceAll("[\\[\\]]", "");
        int target = Integer.parseInt(sc.nextLine().trim());
        String[] parts = line.split(",");
        Map<Integer, Integer> seen = new HashMap<>();
        for (int i = 0; i < parts.length; i++) {
            int v = Integer.parseInt(parts[i].trim());
            if (seen.containsKey(target - v)) { System.out.println("[" + seen.get(target - v) + "," + i + "]"); return; }
            seen.put(v, i);
        }
    }
}
'''

PY_TWO_SUM = '''
import json, sys
lines = [l for l in sys.stdin.read().split("\\n") if l.strip()]
nums, target = json.loads(lines[0]), json.loads(lines[1])
seen = {}
for i, v in enumerate(nums):
    if target - v in seen:
        print(json.dumps([seen[target - v], i], separators=(",", ":")))
        break
    seen[v] = i
'''


def judge(language, code, cases=None, **kw):
    status, body = server.judge({'language': language, 'code': code, 'cases': cases or TWO_SUM_CASES, **kw})
    assert status == 200, body
    return body


class JudgeTest(unittest.TestCase):
    def assert_all_pass(self, body):
        self.assertNotIn('compileError', body, body.get('compileError'))
        self.assertEqual(len(body['results']), 2, body)
        for r in body['results']:
            self.assertTrue(r['passed'], r)

    def test_cpp(self):
        self.assert_all_pass(judge('cpp', CPP_TWO_SUM))

    def test_c(self):
        self.assert_all_pass(judge('c', C_TWO_SUM))

    def test_java(self):
        self.assert_all_pass(judge('java', JAVA_TWO_SUM))

    def test_java_other_public_class_name(self):
        self.assert_all_pass(judge('java', JAVA_TWO_SUM.replace('class Main', 'class Solution')))

    def test_python(self):
        self.assert_all_pass(judge('python', PY_TWO_SUM))

    def test_wrong_answer(self):
        body = judge('python', 'print("[9,9]")')
        r = body['results'][0]
        self.assertFalse(r['passed'])
        self.assertIsNone(r['error'])
        self.assertEqual(r['actualOutput'], '[9,9]')
        self.assertEqual(len(body['results']), 2)  # 答案错不提前停

    def test_trailing_whitespace_ignored(self):
        body = judge('python', 'print("[0,1]   ")\nprint()', cases=TWO_SUM_CASES[:1])
        self.assertTrue(body['results'][0]['passed'], body)

    def test_compile_error(self):
        body = judge('cpp', 'int main() { return x; }')
        self.assertIn('x', body['compileError'])
        self.assertNotIn('/tmp/judge-', body['compileError'])
        self.assertEqual(body['results'], [])
        body = judge('java', 'public class Main { void f( }')
        self.assertTrue(body['compileError'])
        body = judge('python', 'def f(:\n  pass')
        self.assertIn('SyntaxError', body['compileError'])

    def test_runtime_error_stops(self):
        body = judge('python', 'raise ValueError("boom")')
        self.assertEqual(len(body['results']), 1)
        self.assertIn('boom', body['results'][0]['error'])
        self.assertNotIn('/tmp/judge-', body['results'][0]['error'])

    def test_infinite_loop_times_out(self):
        t = time.monotonic()
        body = judge('cpp', 'int main(){ volatile long x=0; for(;;) x++; }', timeLimitMs=500)
        self.assertLess(time.monotonic() - t, 10)
        r = body['results'][0]
        self.assertTrue(r['timedOut'], r)
        self.assertIn('超时', r['error'])

    def test_sleep_times_out_by_wall_clock(self):
        t = time.monotonic()
        body = judge('python', 'import time\ntime.sleep(30)', timeLimitMs=300)
        self.assertLess(time.monotonic() - t, 10)
        self.assertTrue(body['results'][0]['timedOut'])

    def test_memory_bomb(self):
        body = judge('cpp', '#include <vector>\nint main(){ std::vector<char> v; for(;;) v.resize(v.size()*2+1024*1024); }')
        self.assertTrue(body['results'][0]['error'])
        body = judge('python', 'a = []\nwhile True:\n    a.append(bytearray(64 << 20))')
        self.assertTrue(body['results'][0]['error'])

    def test_output_flood_is_capped(self):
        body = judge('c', '#include <stdio.h>\nint main(){ for(;;) puts("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"); }', timeLimitMs=2000)
        r = body['results'][0]
        self.assertTrue(r['error'])
        self.assertLessEqual(len(r['actualOutput']), server.MAX_OUT_RETURN)

    @unittest.skipUnless(os.geteuid() == 0, '只有 root 才会降权到 nobody')
    def test_isolation_as_root(self):
        # 读不到父进程（持有令牌）的环境变量
        body = judge('python', 'print(open("/proc/1/environ","rb").read()[:10])', cases=TWO_SUM_CASES[:1])
        self.assertTrue(body['results'][0]['error'])
        body = judge('python', 'import os\nprint(os.getuid(), len(os.environ))', cases=TWO_SUM_CASES[:1])
        uid, n = body['results'][0]['actualOutput'].split()
        self.assertEqual(uid, str(server.NOBODY))
        self.assertLessEqual(int(n), 6)
        # fork 炸弹被进程数上限挡住，且不会拖垮后面的提交
        judge('python', 'import os\nwhile True:\n    try:\n        os.fork()\n    except OSError:\n        pass', timeLimitMs=500,
              cases=TWO_SUM_CASES[:1])
        self.assert_all_pass(judge('python', PY_TWO_SUM))
        # 编译期也读不到令牌
        body = judge('cpp', '#include "/proc/1/environ"\nint main(){}')
        self.assertTrue(body['compileError'])

    def test_background_process_is_killed(self):
        code = 'import os, time\nif os.fork() == 0:\n    os.setsid()\n    time.sleep(60)\nprint("[0,1]")'
        judge('python', code, cases=TWO_SUM_CASES[:1])
        if os.geteuid() == 0:
            leftover = [p for p in os.listdir('/proc') if p.isdigit() and _uid_of(p) == server.NOBODY]
            self.assertEqual(leftover, [])

    def test_bad_requests(self):
        self.assertEqual(server.judge({'language': 'rust', 'code': 'x', 'cases': TWO_SUM_CASES})[0], 400)
        self.assertEqual(server.judge({'language': 'cpp', 'code': '', 'cases': TWO_SUM_CASES})[0], 400)
        self.assertEqual(server.judge({'language': 'cpp', 'code': 'x', 'cases': []})[0], 400)


class HttpTest(unittest.TestCase):
    def test_rejected_request_does_not_poison_keepalive_connection(self):
        import http.client
        import json
        import threading
        server.TOKEN = 'tok'
        httpd = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        try:
            conn = http.client.HTTPConnection('127.0.0.1', httpd.server_address[1], timeout=60)
            body = json.dumps({'language': 'python', 'code': PY_TWO_SUM, 'cases': TWO_SUM_CASES})
            conn.request('POST', '/judge', body, {'content-type': 'application/json', 'x-judge-token': 'bad'})
            r = conn.getresponse()
            r.read()
            self.assertEqual(r.status, 401)
            conn.request('POST', '/judge', body, {'content-type': 'application/json', 'x-judge-token': 'tok'})
            r = conn.getresponse()
            self.assertEqual(r.status, 200)
            self.assertTrue(all(x['passed'] for x in json.loads(r.read())['results']))
            # 长连接还开着时，新连接也要能被服务
            other = http.client.HTTPConnection('127.0.0.1', httpd.server_address[1], timeout=30)
            other.request('GET', '/health')
            self.assertEqual(other.getresponse().status, 200)
            other.close()
            conn.close()
        finally:
            httpd.shutdown()


def _uid_of(pid):
    try:
        with open(f'/proc/{pid}/status') as f:
            for line in f:
                if line.startswith('Uid:'):
                    return int(line.split()[1])
    except OSError:
        return None


if __name__ == '__main__':
    unittest.main()
