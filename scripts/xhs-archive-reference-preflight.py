"""Branch-only read-only code rollback probe. Reads only the specified FC code and nonsecret configuration summary; the SDK receives the response in memory, environment values are never inspected, hashed or emitted. Never publishes.
The archive is validated in an ephemeral 0600 file and never uploaded or printed.
"""
import argparse
import hashlib
import inspect
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import importlib.util
import traceback

MASK = (1 << 64) - 1
BASE = '4cd32323735679d36cafed1daef8b1251b7997e4'
FUNCTION = 'fe-journey-main'
MAX_BYTES = 512 * 1024 * 1024


def crc_tables():
    normal, reflected = [], []
    for b in range(256):
        a, c = b << 56, b
        for _ in range(8):
            a = ((a << 1) ^ (0x42F0E1EBA9EA3693 if a >> 63 else 0)) & MASK
            c = (c >> 1) ^ (0xC96C5795D7870F42 if c & 1 else 0)
        normal.append(a)
        reflected.append(c)
    return normal, reflected


NORMAL, REFLECTED = crc_tables()


def update_crc(data, normal=0, reflected=MASK):
    for b in data:
        normal = NORMAL[(normal >> 56) ^ b] ^ ((normal << 8) & MASK)
        reflected = REFLECTED[(reflected ^ b) & 255] ^ (reflected >> 8)
    return normal, reflected


def crc_values(data):
    a, b = update_crc(data)
    return {a, b ^ MASK}


def validate_url(url):
    if not isinstance(url, str) or len(url) > 16384:
        raise ValueError('invalid download location')
    p = urllib.parse.urlsplit(url)
    if (p.scheme != 'https' or not p.hostname or
            not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,62}\.oss-cn-hangzhou\.aliyuncs\.com', p.hostname)
            or p.username is not None or p.password is not None or p.port not in (None, 443)
            or not p.path.startswith('/') or p.fragment):
        raise ValueError('download location not approved HTTPS regional OSS')
    return p


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError('download redirects are not allowed')


def archive_identity(path, base=BASE):
    # Compare bytes only against known, public tracked source blobs. No extraction,
    # source contents or filenames from the provider archive are printed.
    tree = subprocess.check_output(['git', 'ls-tree', '-rz', '--full-tree', base])
    tracked = {}
    for item in tree.split(b'\0'):
        if not item:
            continue
        info, name = item.split(b'\t', 1)
        mode, typ, oid = info.decode('ascii').split()
        name = name.decode('utf-8')
        if typ == 'blob' and mode in ('100644', '100755') and (
                name.startswith('src/') or name in ('server.js', 'package.json', 'package-lock.json', 's.yaml')):
            tracked[name] = oid
    with zipfile.ZipFile(path) as z:
        names = {}
        if len(z.infolist()) > 250000:
            raise ValueError('archive entry count exceeds bound')
        for info in z.infolist():
            key = info.filename.removeprefix('./')
            if key in names:
                raise ValueError('archive contains duplicate paths')
            names[key] = info
        prefixes = [key[:-len('server.js')] for key in names if key.endswith('server.js') and
                    key[:-len('server.js')] + 'dist/service/ai/proxy.js' in names and
                    key[:-len('server.js')] + 'noderuntime/bin/node' in names]
        if len(prefixes) != 1:
            raise ValueError('expected deployed runtime layout not proven')
        prefix = prefixes[0]
        matched = changed = missing = 0
        for name, oid in tracked.items():
            info = names.get(prefix + name)
            if info is None:
                missing += 1
                continue
            if info.file_size > 16 * 1024 * 1024:
                raise ValueError('tracked source entry too large')
            data = z.read(info)
            blob = hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()
            if blob == oid:
                matched += 1
            else:
                changed += 1
    return {'expectedRuntimeLayout': True, 'trackedRuntimeSourceCount': len(tracked),
            'matchedSourceFiles': matched, 'changedSourceFiles': changed, 'missingSourceFiles': missing}


def download_and_verify(url, checksum, candidate, rollback):
    validate_url(url)
    expected = int(checksum)
    if not 0 < expected <= MASK:
        raise ValueError('invalid provider checksum')
    normal, reflected = 0, MASK
    sha = hashlib.sha256()
    size = 0
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with tempfile.TemporaryDirectory(prefix='fc-backup-check-') as directory:
        path = Path(directory) / 'opaque.zip'
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as f, opener.open(urllib.request.Request(url, method='GET'), timeout=55) as response:
            if response.status != 200:
                raise ValueError('unexpected code download status')
            claimed = response.headers.get('Content-Length')
            if claimed is not None and (not claimed.isdigit() or not 0 < int(claimed) <= MAX_BYTES):
                raise ValueError('invalid code length')
            while True:
                chunk = response.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_BYTES:
                    raise ValueError('code archive exceeds configured bound')
                sha.update(chunk)
                normal, reflected = update_crc(chunk, normal, reflected)
                f.write(chunk)
            if not size or (claimed is not None and size != int(claimed)):
                raise ValueError('incomplete download')
        if expected not in (normal, reflected ^ MASK):
            raise ValueError('provider checksum mismatch')
        if not zipfile.is_zipfile(path):
            raise ValueError('verified bytes are not a zip archive')
        result = {'bytes': size, 'sha256': sha.hexdigest(), 'providerChecksumMatched': True,
                  'crcVariant': 'ECMA-182' if normal == expected else 'CRC-64/XZ'}
        result.update(archive_identity(path))
        spec=importlib.util.spec_from_file_location('package_probe', Path(__file__).with_name('xhs-linux-package-preflight.py'))
        module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        if candidate is not None:
            result.update({'comparison':module.compare(path,candidate)})
            print(json.dumps({'safetyClassifications':result['comparison']['oldSafetyScan'],'uploaded':False}),flush=True)
        else:
            if size!=114831242 or sha.hexdigest()!='a7bd4c4584ada84910a585f8f3a8f4b64b6c0d5585d2ab9bb99577968603649b' or result['matchedSourceFiles']!=312 or result['changedSourceFiles'] or result['missingSourceFiles'] or rollback is None:
                raise ValueError('focused original archive not identical')
        if rollback is not None:
            spec=importlib.util.spec_from_file_location('rollback_probe',Path(__file__).with_name('xhs-rollback-sanitize.py'))
            sanit=importlib.util.module_from_spec(spec);spec.loader.exec_module(sanit)
            result.update({'sanitizedRollback':sanit.sanitize(path,rollback,candidate)})
    return result


def sdk():
    from alibabacloud_fc20230330.client import Client
    from alibabacloud_fc20230330 import models
    from alibabacloud_tea_openapi import models as open_models
    sig = inspect.signature(Client.get_function_code)
    if 'request' not in sig.parameters or models.GetFunctionCodeRequest(qualifier='LATEST').qualifier != 'LATEST' or not callable(getattr(Client,'get_function',None)) or not callable(getattr(Client,'list_triggers',None)) or models.GetFunctionRequest(qualifier='LATEST').qualifier != 'LATEST' or models.ListTriggersRequest(limit=100).limit != 100:
        raise ValueError('unexpected SDK method contract')
    return Client, models, open_models


def run(mode, candidate, rollback):
    Client, models, open_models = sdk()
    if mode == 'sdk-only':
        return {'mode': mode, 'sdkContract': True, 'controlPlaneCalls': 0, 'archiveUploaded': False}
    account = os.environ['FC_ACCOUNT_ID']
    if not re.fullmatch(r'\d{10,24}', account):
        raise ValueError('invalid account identity')
    config = open_models.Config(
        access_key_id=os.environ['FC_AK_ID'], access_key_secret=os.environ['FC_AK_SECRET'],
        endpoint=f'{account}.cn-hangzhou.fc.aliyuncs.com')
    client = Client(config)
    def code(qualifier):
        meta = client.get_function_code(FUNCTION, models.GetFunctionCodeRequest(qualifier=qualifier)).body
        checksum = str(meta.checksum or '')
        if not re.fullmatch(r'[0-9]{1,20}', checksum) or not 0 < int(checksum) <= MASK:
            raise ValueError('unexpected checksum metadata')
        return checksum, meta.url
    latest, latest_url = code('LATEST')
    version2, version2_url = code('2')
    immutable_matches = latest == version2
    if not immutable_matches or latest != '4032458804171525261':
        raise ValueError('current code no longer matches pinned immutable version')
    qualifier, url = '2', version2_url
    # Existing runtime non-secret fields only; never serialize the env value map.
    config = client.get_function(FUNCTION, models.GetFunctionRequest(qualifier='LATEST')).body
    settings = {k:getattr(config,k,None) for k in ('runtime','cpu','memory_size','disk_size','timeout','instance_concurrency')}
    mtime=getattr(config,'last_modified_time',None)
    runtime = getattr(config,'custom_runtime_config',None)
    settings['commandExpected'] = getattr(runtime,'command',None)==['noderuntime/bin/node','server.js']
    settings['portExpected'] = getattr(runtime,'port',None)==9000
    settings['envKeyCount'] = len(getattr(config,'environment_variables',None) or {})
    # Only known function, never list other functions. Trigger aggregate, no raw config.
    tr=client.list_triggers(FUNCTION,models.ListTriggersRequest(limit=100)).body
    if getattr(tr,'next_token',None): raise ValueError('trigger list incomplete')
    triggers=getattr(tr,'triggers',None)
    if not isinstance(triggers,list): raise ValueError('trigger list unavailable')
    settings['triggerCount']=len(triggers)
    http_target_latest=len(triggers)==1 and getattr(triggers[0],'trigger_type',None)=='http' and getattr(triggers[0],'qualifier',None)=='LATEST'
    settings['triggerTypes']=sorted(str(getattr(t,'trigger_type','')) for t in triggers)
    if not all(settings[k] is not None for k in ('runtime','cpu','memory_size','disk_size','timeout','instance_concurrency')) or not mtime or not settings['commandExpected'] or not settings['portExpected'] or any(not re.fullmatch(r'[a-zA-Z0-9_-]{1,40}',t) for t in settings['triggerTypes']): raise ValueError('nonsecret runtime metadata unavailable')
    del config
    fingerprint=hashlib.sha256(json.dumps(settings,sort_keys=True).encode()).hexdigest()
    settings['lastModifiedTime']=mtime
    settings['singleHttpTargetLatest']=http_target_latest
    print(json.dumps({'latestAndV2Checksum':latest,'nonSecretConfigurationFingerprint':fingerprint,'singleHttpTargetLatest':http_target_latest,'triggerCount':len(triggers),'triggerTypes':settings['triggerTypes'],'uploaded':False}),flush=True)
    if mode=='smoke-old' and (candidate is not None or rollback is None or not http_target_latest or fingerprint!='d369e6174cf136ae7592287d51d7f279cb160191d134d30ccb447ff2107da36c'):
        raise ValueError('focused smoke metadata or arguments changed')
    if mode=='read-code' and candidate is None:
        raise ValueError('candidate required')
    archive=download_and_verify(url,latest,candidate,rollback)
    return {'mode': mode, 'sdkContract': True, 'latestChecksum': latest, 'version2Checksum': version2,
            'immutableVersion2MatchesLatest': immutable_matches, 'downloadedQualifier': qualifier,
            'archive': archive, 'archivePersisted': False, 'archiveUploaded': False,
            'controlPlaneOperations': ['GetFunctionCode:LATEST', 'GetFunctionCode:2', 'GetFunction:LATEST', 'ListTriggers'],
            'productionDeployment': False, 'nonSecretConfiguration':settings, 'nonSecretConfigurationFingerprint':fingerprint, 'environmentValuesCompared':False,'triggerDetailedConfigsCompared':False}


if __name__ == '__main__':
    # SDK/transport exceptions may contain URLs, access identifiers or error bodies; never emit them.
    logging.disable(logging.CRITICAL)
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--mode', choices=('sdk-only', 'read-code','smoke-old'), required=True)
    parser.add_argument('--candidate',type=Path)
    parser.add_argument('--rollback',type=Path)
    args = parser.parse_args()
    try:
        print(json.dumps(run(args.mode,args.candidate,args.rollback), sort_keys=True))
    except Exception as err:
        own=[{'function':f.name,'line':f.lineno,'script':Path(f.filename).name} for f in traceback.extract_tb(err.__traceback__) if Path(f.filename).name in ('xhs-archive-reference-preflight.py','xhs-rollback-sanitize.py','xhs-linux-package-preflight.py')]
        print(json.dumps({'state':'HOLD','failureType':type(err).__name__,'safeFrames':own,'uploaded':False}),file=sys.stderr)
        sys.exit(1)
