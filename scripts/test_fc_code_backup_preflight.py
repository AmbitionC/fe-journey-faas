"""Hermetic protocol checks; no SDK credentials or provider requests."""
import importlib.util
from pathlib import Path
import unittest
import io
import zipfile
from unittest.mock import patch

p = Path(__file__).with_name('fc-code-backup-preflight.py')
s = importlib.util.spec_from_file_location('probe', p)
probe = importlib.util.module_from_spec(s)
s.loader.exec_module(probe)


class ProtocolTests(unittest.TestCase):
    def test_crc_known_vectors(self):
        self.assertEqual(probe.crc_values(b'123456789'), {0x6C40DF5F0B497347, 0x995DC9BBDF1939FA})
        n, r = probe.update_crc(b'1234')
        n, r = probe.update_crc(b'56789', n, r)
        self.assertEqual({n, r ^ probe.MASK}, probe.crc_values(b'123456789'))

    def test_only_regional_https_oss_urls(self):
        self.assertTrue(probe.validate_url('https://fc-code.oss-cn-hangzhou.aliyuncs.com/opaque?sig=synthetic'))
        for invalid in ['http://fc-code.oss-cn-hangzhou.aliyuncs.com/x',
                        'https://fc-code.oss-cn-hangzhou.aliyuncs.com.evil.invalid/x',
                        'https://evil.invalid@fc-code.oss-cn-hangzhou.aliyuncs.com/x',
                        'https://fc-code.oss-cn-hangzhou.aliyuncs.com:444/x',
                        'https://fc-code.oss-cn-shanghai.aliyuncs.com/x']:
            with self.assertRaises(ValueError):
                probe.validate_url(invalid)

    def test_download_fixture_crc_and_source_provenance(self):
        # The source is public checked-in text; the other zip members are synthetic.
        data = io.BytesIO()
        with zipfile.ZipFile(data, 'w') as z:
            z.writestr('server.js', Path('server.js').read_bytes())
            z.writestr('dist/service/ai/proxy.js', b'synthetic compiled marker')
            z.writestr('noderuntime/bin/node', b'synthetic runtime marker')
        payload = data.getvalue()
        class Response(io.BytesIO):
            status = 200
            headers = {'Content-Length': str(len(payload))}
        class Opener:
            def open(self, request, timeout):
                return Response(payload)
        good = str(next(iter(probe.crc_values(payload))))
        url = 'https://fc-code.oss-cn-hangzhou.aliyuncs.com/opaque?sig=synthetic'
        with patch.object(probe.urllib.request, 'build_opener', return_value=Opener()):
            receipt = probe.download_and_verify(url, good)
            self.assertEqual(receipt['bytes'], len(payload))
            self.assertTrue(receipt['providerChecksumMatched'])
            self.assertTrue(receipt['expectedRuntimeLayout'])
            self.assertEqual(receipt['matchedSourceFiles'], 1)
            self.assertGreater(receipt['missingSourceFiles'], 0)
            self.assertEqual(receipt['changedSourceFiles'], 0)
            with self.assertRaises(ValueError):
                probe.download_and_verify(url, str(1 if good != '1' else 2))

if __name__ == '__main__':
    unittest.main()
