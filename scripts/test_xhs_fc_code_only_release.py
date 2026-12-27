import importlib.util, unittest, contextlib, io
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('release',Path(__file__).with_name('xhs-fc-code-only-release.py'))
r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
def state(crc,env='synthetic',trigger='LATEST'):
    return {'crc':crc,'consistent':True,'state':'Active','update':'Successful','config':{'environmentVariables':{'TEST':env},'role':'test-only'},'trigger':{'qualifier':trigger}}
class TestRelease(unittest.TestCase):
    def test_same_settings_exact_not_checksum_or_secret_hash(self):
        before=state(r.BASE)
        self.assertTrue(r.same_settings(before,state(r.CANDIDATE)))
        self.assertFalse(r.same_settings(before,state(r.CANDIDATE,env='different')))
        self.assertFalse(r.same_settings(before,state(r.CANDIDATE,trigger='2')))
    def test_unknown_ack_one_update(self):
        class Client:
            calls=0
            def update_function_with_options(self,*args):
                self.calls+=1;raise TimeoutError()
        c=Client()
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(r.once(c,object(),lambda crc:crc,r.CANDIDATE))
        self.assertEqual(c.calls,1)
    def test_snapshot_rejects_other_crc(self):
        with patch.object(r,'snapshot',return_value=state('987654')):
            with self.assertRaises(r.Hold):r.stable_snapshot(None,None,state(r.BASE),r.CANDIDATE)
    def test_snapshot_rejects_environment_or_trigger_drift(self):
        for changed in [state(r.CANDIDATE,env='changed'),state(r.CANDIDATE,trigger='2')]:
            with patch.object(r,'snapshot',return_value=changed):
                with self.assertRaises(r.Hold):r.stable_snapshot(None,None,state(r.BASE),r.CANDIDATE)
    def test_confirmed_candidate_state(self):
        after=state(r.CANDIDATE)
        with patch.object(r,'snapshot',return_value=after):
            self.assertEqual(r.stable_snapshot(None,None,state(r.BASE),r.CANDIDATE),after)
if __name__=='__main__':unittest.main()
