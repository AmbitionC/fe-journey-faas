import importlib.util
from pathlib import Path
from types import SimpleNamespace as R
from unittest import TestCase, main

spec = importlib.util.spec_from_file_location('p', Path(__file__).with_name('fc-oss-private-probe.py'))
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
class Missing(Exception):
    status = 404
    code = 'NoSuchKey'
class B:
    def __init__(self, policy='{}', mismatch=False, failed_put=False):
        self.policy, self.mismatch, self.failed_put = policy, mismatch, failed_put
        self.obj = None
        self.calls = []
    def get_bucket_acl(self): return R(acl='private')
    def get_bucket_public_access_block(self): return R(block_public_access=True)
    def get_bucket_policy(self): return R(policy=self.policy)
    def get_bucket_versioning(self): return R(status=None)
    def list_bucket_access_points(self,max_keys): return R(access_points=[],is_truncated=False)
    def get_object(self, k):
        if self.obj is None: raise Missing()
        return R(read=lambda n:self.obj[:n])
    def put_object(self,k,body,headers):
        self.calls.append(('put', k, headers))
        self.obj = b'other' if self.mismatch else body
        if self.failed_put: raise TimeoutError()
        return R(status=200)
    def get_object_acl(self,k):return R(acl='private')
    def head_object(self,k):return R(headers={'x-oss-server-side-encryption':'AES256'})
    def delete_object(self,k):
        self.calls.append(('delete',k))
        self.obj=None
        return R(status=204)
def run(b, anon=lambda k,m:403):
    return p.execute(b,'123','1',anon,'a'*32,wait=lambda _:None)
class Tests(TestCase):
    def test_success_private_and_cleanup(self):
        b=B();r=run(b);self.assertEqual(r['state'],'PASS')
        self.assertEqual(r['cleanup'],'confirmed_absent')
        self.assertEqual(b.calls[0][2]['x-oss-object-acl'],'private')
        self.assertEqual(b.calls[0][2]['x-oss-forbid-overwrite'],'true')
        self.assertEqual([x[0] for x in b.calls],['put','delete'])
    def test_public_block_absent_no_write(self):
        class Loose(B):
            def get_bucket_public_access_block(self):return R(block_public_access=False)
        b=Loose();self.assertEqual(run(b)['state'],'HOLD');self.assertFalse(b.calls)
    def test_policy_blocks_no_write(self):
        b=B('{"Statement":[{}]}');self.assertEqual(run(b)['state'],'HOLD');self.assertFalse(b.calls)
    def test_bad_private_anon_cleans(self):
        b=B();r=run(b,lambda k,m:200 if b.obj is not None else 404)
        self.assertEqual(r['state'],'HOLD');self.assertIsNone(b.obj)
    def test_unknown_ownership_never_deletes(self):
        b=B(mismatch=True);r=run(b);self.assertEqual(r['state'],'HOLD')
        self.assertEqual([x[0] for x in b.calls],['put']);self.assertEqual(r['cleanup'],'unconfirmed')
    def test_ambiguous_put_not_yet_visible_never_claims_cleanup(self):
        class Delayed(B):
            def put_object(self,k,body,headers):
                self.calls.append(('put',k,headers))
                raise TimeoutError()
        b=Delayed();r=run(b);self.assertEqual(r['state'],'HOLD')
        self.assertEqual(r['cleanup'],'unconfirmed')
        self.assertEqual([x[0] for x in b.calls],['put'])
        self.assertIn('cleanup_object_key',r)
        self.assertTrue(r['delayed_unknown_put_rechecked'])
    def test_ambiguous_put_cleans_own_exact_bytes(self):
        b=B(failed_put=True);r=run(b);self.assertEqual(r['state'],'HOLD')
        self.assertEqual([x[0] for x in b.calls],['put','delete'])
if __name__ == '__main__': main()
