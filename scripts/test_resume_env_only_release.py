import base64,importlib.util,unittest
from pathlib import Path
s=importlib.util.spec_from_file_location('release',Path(__file__).with_name('resume-env-only-release.py'));m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
class Guard(unittest.TestCase):
    def setUp(self):
        self.key=base64.b64encode(bytes(range(32))).decode()
        self.old={**m.DEFAULTS,**{k:'' for k in m.EMPTY},**{k:'true' for k in m.PROTECTED}}
        self.old.update({f'FIXTURE_{i}':'x' for i in range(63-len(self.old))})
        self.old['FIXTURE_0']+='x'*(4343-m.sizes(self.old)[1])
        assert m.sizes(self.old)==(63,4343,4722)
    def test_exact_plan(self):
        candidate=m.plan(self.old,self.key)
        self.assertEqual(m.sizes(candidate),(42,3790,4043))
        self.assertTrue(all(candidate[k]==v for k,v in self.old.items() if k not in m.DEFAULTS and k not in m.EMPTY))
    def test_fail_closed(self):
        for k in ['ALIPAY_GATEWAY','GITHUB_API_BASE']:
            with self.assertRaises(m.Hold):m.plan({**self.old,k:'changed'},self.key)
        with self.assertRaises(m.Hold):m.plan(self.old,'invalid')
        with self.assertRaises(m.Hold):m.plan({**self.old,'RESUME_KEY':self.key},self.key)
if __name__=='__main__':unittest.main()
