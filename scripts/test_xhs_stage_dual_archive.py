import importlib.util, io, tempfile, unittest, contextlib
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('stage',Path(__file__).with_name('xhs-stage-dual-archive.py'))
s=importlib.util.module_from_spec(spec);spec.loader.exec_module(s)
class Missing(Exception):
    status=404;code='NoSuchKey'
class Result:
    status=200;acl='private'
    def __init__(self,size=0):
        self.headers={'Content-Length':str(size),'x-oss-server-side-encryption':'AES256'}
class Bucket:
    def __init__(self,fail=False):self.objects={};self.puts=[];self.fail=fail
    def get_object(self,key):
        if key not in self.objects:raise Missing()
        return io.BytesIO(self.objects[key])
    def put_object(self,key,data,headers):
        self.puts.append(key)
        assert headers['x-oss-object-acl']=='private' and headers['x-oss-server-side-encryption']=='AES256' and headers['x-oss-forbid-overwrite']=='true'
        self.objects[key]=data.read()
        if self.fail:raise TimeoutError()
        return Result()
    def get_object_acl(self,key):return Result()
    def head_object(self,key):return Result(len(self.objects[key]))
class TestStage(unittest.TestCase):
    def setup_fixture(self,d):
        objs=[]
        for name,body in [('candidate.zip',b'synthetic candidate'),('rollback-guarded.zip',b'synthetic rollback')]:
            p=d/name;p.write_bytes(body)
            objs.append((name,s.m.sha_file(p),len(body),s.m.checksum(p)['CRC-64/XZ']))
        return tuple(objs),{s.PREFIX+o[1]+'.zip' for o in objs}
    def run_case(self,b,case):
        with tempfile.TemporaryDirectory() as tmp:
            d=Path(tmp);objs,keys=self.setup_fixture(d)
            with patch.object(s,'OBJECTS',objs),patch.object(s,'KEYS',keys),patch.object(s.c,'metadata',return_value={'private':True}),patch.object(s.c,'anon',return_value=403),contextlib.redirect_stdout(io.StringIO()):
                case(d,b,keys)
    def test_two_exact_readbacks(self):
        def case(d,b,keys):
            s.stage(d,b);self.assertEqual(set(b.puts),keys);self.assertEqual(len(b.puts),2)
        self.run_case(Bucket(),case)
    def test_preexisting_never_put(self):
        def case(d,b,keys):
            b.objects[next(iter(keys))]=b'other'
            with self.assertRaises(s.c.Gate):s.stage(d,b)
            self.assertEqual(b.puts,[])
        self.run_case(Bucket(),case)
    def test_unknown_ack_no_retry_or_second_put(self):
        def case(d,b,keys):
            with self.assertRaises(TimeoutError):s.stage(d,b)
            self.assertEqual(len(b.puts),1);self.assertEqual(len(b.objects),1)
        self.run_case(Bucket(True),case)
    def test_wrong_input_fails_before_write(self):
        def case(d,b,keys):
            (d/'candidate.zip').write_bytes(b'changed')
            with self.assertRaises(s.c.Gate):s.stage(d,b)
            self.assertEqual(b.puts,[])
        self.run_case(Bucket(),case)
    def test_anonymous_read_after_put_fails_closed(self):
        def case(d,b,keys):
            with patch.object(s.c,'anon',side_effect=[403,403,200,403]):
                with self.assertRaises(s.c.Gate):s.stage(d,b)
            self.assertEqual(len(b.puts),1)
        self.run_case(Bucket(),case)
if __name__=='__main__':unittest.main()
