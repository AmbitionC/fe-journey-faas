import importlib.util, unittest, contextlib, io
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('release',Path(__file__).with_name('resume-key-code-only-release.py'))
r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
def state(crc,env='synthetic',trigger='LATEST'):
    return {'crc':crc,'mtime':'old' if crc==r.BASE else 'new','statusMode':'enum','consistent':True,'state':'Active','update':'Successful','config':{'environmentVariables':{'TEST':env},'role':'test-only'},'trigger':{'qualifier':trigger}}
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
        with patch.object(r,'snapshot',return_value=after),patch.object(r.time,'sleep'):
            self.assertEqual(r.stable_snapshot(None,None,state(r.BASE),r.CANDIDATE),after)

    def fake_snapshot(self, explicit, default=None):
        class Model:
            def __init__(self,status,runtime='custom.debian10',env='synthetic',container=None,count=42):
                self.function_name=r.FUNCTION;self.code_checksum=r.BASE;self.last_modified_time='2026-12-24T16:46:00Z'
                self.state,self.last_update_status=status;self.runtime=runtime;self.custom_container_config=container
                self.lock_info=None;self.custom_runtime_config=SimpleNamespace(command=['noderuntime/bin/node','server.js'],port=9000)
                self.cpu=1.5;self.memory_size=4096;self.disk_size=512;self.timeout=120;self.instance_concurrency=100
                self.environment_variables={str(i):env for i in range(count)}
            def to_map(self):
                return {'runtime':self.runtime,'environmentVariables':self.environment_variables,'codeChecksum':self.code_checksum,'lastModifiedTime':self.last_modified_time,'state':self.state,'lastUpdateStatus':self.last_update_status}
        models=SimpleNamespace(GetFunctionRequest=lambda qualifier=None:SimpleNamespace(qualifier=qualifier),GetFunctionCodeRequest=lambda qualifier:SimpleNamespace(qualifier=qualifier),ListTriggersRequest=lambda limit:SimpleNamespace(limit=limit))
        tr=SimpleNamespace(trigger_type='http',qualifier='LATEST',http_trigger=object(),to_map=lambda:{'qualifier':'LATEST'})
        first=Model(**explicit);second=Model(**(default or explicit))
        client=SimpleNamespace(get_function=lambda f,req:SimpleNamespace(body=first if req.qualifier else second),get_function_code=lambda f,req:SimpleNamespace(body=SimpleNamespace(checksum=r.BASE)),list_triggers=lambda f,req:SimpleNamespace(body=SimpleNamespace(next_token=None,triggers=[tr])))
        return r.snapshot(client,models)
    def test_unknown_between_equal_observations_resets_consecutive_proof(self):
        after=state(r.CANDIDATE)
        with patch.object(r,'snapshot',side_effect=[after,TimeoutError(),after,after]) as probe,patch.object(r.time,'sleep'):
            self.assertEqual(r.stable_snapshot(None,None,state(r.BASE),r.CANDIDATE),after)
            self.assertEqual(probe.call_count,4)
    def test_explicit_enum_ready(self):
        state=self.fake_snapshot({'status':('Active','Successful')})
        self.assertEqual(state['statusMode'],'enum');self.assertTrue(r.metadata_eligible(state))
    def test_double_absence_zip_has_distinct_evidence_not_fabricated_enum(self):
        state=self.fake_snapshot({'status':(None,None)})
        self.assertEqual(state['statusMode'],'zip_double_absent');self.assertIsNone(state['state']);self.assertIsNone(state['update']);self.assertTrue(r.metadata_eligible(state))
    def test_partial_or_contradictory_presence_rejected(self):
        for x,y in [({'status':(None,'Successful')},None),({'status':(None,None)},{'status':('Active','Successful')})]:
            with self.assertRaises(r.Hold):self.fake_snapshot(x,y)
    def test_missing_image_or_drift_rejected(self):
        for x,y in [({'status':(None,None),'container':object()},None),({'status':(None,None)},{'status':(None,None),'env':'different'})]:
            with self.assertRaises(r.Hold):self.fake_snapshot(x,y)
    def test_unmigrated_environment_size_rejected(self):
        with self.assertRaises(r.Hold):self.fake_snapshot({'status':('Active','Successful'),'count':63})
    def test_resume_guest_success_and_real_failure(self):
        class Response:
            def __init__(self,status):self.status=status;self.headers={'Cache-Control':'private, no-store','Access-Control-Allow-Origin':'https://www.agent-journey.cn','Access-Control-Allow-Headers':'token'}
            def read(self,*args):return b'{"code":"LOGIN"}'
            def close(self):pass
        with patch.object(r.urllib.request,'build_opener',return_value=SimpleNamespace(open=lambda req,timeout:Response(401 if req.get_method()=='GET' else 204))),contextlib.redirect_stdout(io.StringIO()):
            self.assertTrue(r.resume_guest())
        with patch.object(r.urllib.request,'build_opener',return_value=SimpleNamespace(open=lambda req,timeout:Response(503))),contextlib.redirect_stdout(io.StringIO()):
            r.SMOKE_OBSERVED_FAILURE=False;self.assertFalse(r.resume_guest());self.assertTrue(r.SMOKE_OBSERVED_FAILURE)
    def test_explicit_failure_and_mtime_drift_not_ready(self):
        self.assertFalse(r.metadata_eligible(self.fake_snapshot({'status':('Failed','Failed')})))
        x=state(r.BASE);y=dict(x,mtime='changed')
        self.assertFalse(r.same_stable_observation(x,y))

if __name__=='__main__':unittest.main()
