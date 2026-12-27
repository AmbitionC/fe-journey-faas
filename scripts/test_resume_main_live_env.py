import importlib.util, unittest
from pathlib import Path
s=importlib.util.spec_from_file_location('guard',Path(__file__).with_name('resume-main-live-env.py'));g=importlib.util.module_from_spec(s);s.loader.exec_module(g)
class Guard(unittest.TestCase):
    def setUp(self):
        self.env={'RESUME_KEY':'synthetic-only','ALIPAY_NOTIFY_URL':'https://fixture.invalid/callback'}
        keys=set(g.PROTECTED)|set(self.env)|{'DB_PASS'}
        self.plan={'keys':sorted(keys),'count':len(keys),'omitted':sorted(set(g.DEFAULTS)|g.EMPTY_OPTIONAL),'raw':100,'json':200}
        self.live={**g.PROTECTED,**self.env,'DB_PASS':'synthetic-db'}
    def test_healthy_same_root_and_omissions(self):
        self.assertTrue(g.validate_live(self.plan,self.live,self.env)['sameRoot'])
    def test_verified_exact_empty_is_equivalent_to_absence(self):
        live={**self.live,**{k:'' for k in g.EMPTY_OPTIONAL}}
        self.assertTrue(g.validate_live(self.plan,live,self.env)['sameRoot'])
    def test_before_accounts_for_existing_generated_values(self):
        self.plan['keys'].append('CODE_RUNNER_TOKEN'); self.plan['count']+=1
        live={**self.live,'CODE_RUNNER_TOKEN':'x'*4000}
        self.assertTrue(g.validate_live(self.plan,live,self.env)['sameRoot'])
        with self.assertRaises(ValueError):g.validate_live(self.plan,live,self.env,True)
    def test_fail_closed(self):
        for patch in [{'RESUME_KEY':'other'},{'GITHUB_API_BASE':'explicit override'},{'ALIPAY_NOTIFY_URL':'changed'},{'PLAN_ENABLED':'false'},{'EMBEDDING_API_KEY':'nonempty-override'},{'UNKNOWN':'value'}]:
            with self.subTest(patch=list(patch)),self.assertRaises(ValueError):g.validate_live(self.plan,{**self.live,**patch},self.env)
        with self.assertRaises(ValueError):g.validate_live(self.plan,{k:v for k,v in self.live.items() if k!='RESUME_KEY'},self.env)
if __name__=='__main__':unittest.main()
