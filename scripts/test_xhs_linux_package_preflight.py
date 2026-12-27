import importlib.util
from pathlib import Path
import tempfile, unittest, zipfile, os
p=Path(__file__).with_name('xhs-linux-package-preflight.py')
s=importlib.util.spec_from_file_location('probe',p)
m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
class Tests(unittest.TestCase):
    def root(self,path):
        for n in m.REQUIRED:
            f=path/n;f.parent.mkdir(parents=True,exist_ok=True)
            if n.endswith('.zip'):
                with zipfile.ZipFile(f,'w') as z:z.writestr('public.txt','synthetic')
            else:f.write_bytes(b'fixture')
        (path/'node_modules').mkdir();(path/'node_modules'/'public.js').write_bytes(b'synthetic')
        (path/'noderuntime/bin/node').chmod(0o755)
    def test_vectors(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'v';p.write_bytes(b'123456789')
            self.assertEqual(m.checksum(p),{'ECMA-182':str(0x6C40DF5F0B497347),'CRC-64/XZ':str(0x995DC9BBDF1939FA)})
    def test_deterministic_allowlist(self):
        with tempfile.TemporaryDirectory() as d:
            d=Path(d);root=d/'root';root.mkdir();self.root(root)
            (root/'.env').write_bytes(b'outside allowlist synthetic')
            a=m.make(root,d/'one.zip');b=m.make(root,d/'two.zip')
            self.assertEqual(a['candidateSha256'],b['candidateSha256'])
            with zipfile.ZipFile(d/'one.zip') as z:
                self.assertNotIn('.env',z.namelist());self.assertEqual((z.getinfo('noderuntime/bin/node').external_attr>>16)&0o777,0o755)
    def test_forbidden_inside_root(self):
        with tempfile.TemporaryDirectory() as d:
            d=Path(d);root=d/'root';root.mkdir();self.root(root);(root/'dist/.env').write_bytes(b'synthetic')
            with self.assertRaises(ValueError):m.make(root,d/'one.zip')
    def test_symlink_escape(self):
        with tempfile.TemporaryDirectory() as d:
            d=Path(d);root=d/'root';root.mkdir();self.root(root);(d/'outside').write_text('synthetic')
            (root/'node_modules/escape').symlink_to('../../outside')
            with self.assertRaises(ValueError):m.make(root,d/'one.zip')
    def test_nested_zip_traversal(self):
        with tempfile.TemporaryDirectory() as d:
            d=Path(d);root=d/'root';root.mkdir();self.root(root)
            with zipfile.ZipFile(root/'project-source/general-agent.zip','w') as z:z.writestr('../escape','synthetic')
            with self.assertRaises(ValueError):m.make(root,d/'one.zip')
    def test_private_key_signature(self):
        with tempfile.TemporaryDirectory() as d:
            d=Path(d);root=d/'root';root.mkdir();self.root(root)
            (root/'dist/fixture.txt').write_text('-----BEGIN PRIVATE KEY-----\n'+'A'*40)
            with self.assertRaises(ValueError):m.make(root,d/'one.zip')
if __name__=='__main__':unittest.main()
