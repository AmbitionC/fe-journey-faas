"""Exact branch-only synthetic object probe. Never uploads code or reads existing data."""
import argparse
import hashlib
import json
import logging
import os
import re
import secrets
import sys
import time
import urllib.error
import urllib.request
import urllib.parse

BUCKET = 'aj-fc-private-hz-7d9c42'
ENDPOINT = 'https://oss-cn-hangzhou.aliyuncs.com'
BASE = '4cd32323735679d36cafed1daef8b1251b7997e4'


class Gate(Exception):
    pass


def require(ok, stage):
    if not ok:
        raise Gate(stage)


def status(e):
    n = getattr(e, 'status', None)
    return n if isinstance(n, int) else 0


def code(e):
    x = getattr(e, 'code', None)
    return x if isinstance(x, str) and re.fullmatch(r'[A-Za-z0-9]{1,40}', x) else ''


def missing(e):
    return status(e) == 404 and code(e) == 'NoSuchKey'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise Gate('anonymous_redirect')


def anon(key, method):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    req = urllib.request.Request('https://' + BUCKET + '.oss-cn-hangzhou.aliyuncs.com/' + key,
                                 method=method,
                                 headers={'Cache-Control': 'no-cache'})
    try:
        with opener.open(req, timeout=15) as res:
            return res.status
    except urllib.error.HTTPError as e:
        return e.code


def metadata(bucket):
    require(bucket.get_bucket_acl().acl == 'private', 'bucket_not_private')
    block = bucket.get_bucket_public_access_block()
    require(block.block_public_access is True, 'block_public_access_not_confirmed')
    try:
        p = bucket.get_bucket_policy()
        raw = p.policy
        obj = json.loads(raw) if isinstance(raw, (str, bytes)) else raw
        require(obj == {} or (isinstance(obj, dict) and obj.get('Statement') == []),
                'nonempty_bucket_policy')
    except Gate:
        raise
    except Exception as e:
        require(status(e) == 404 and code(e) == 'NoSuchBucketPolicy', 'bucket_policy_not_verified')
    v = bucket.get_bucket_versioning()
    require(hasattr(v, 'status') and v.status in (None, '', 'Disabled'),
            'versioning_not_disabled')
    ap = bucket.list_bucket_access_points(max_keys=1)
    require(ap.access_points == [] and ap.is_truncated is False, 'access_points_not_empty_or_unknown')
    return {'acl': 'private', 'block_public_access': True, 'policy_empty': True, 'versioning_disabled': True, 'no_access_points': True}


def read_bytes(bucket, key, body):
    try:
        result = bucket.get_object(key)
    except Exception as e:
        if missing(e):
            return None
        raise Gate('authenticated_get_unverified') from None
    # Never read beyond the synthetic object's known bound.
    data = result.read(len(body) + 1)
    require(data == body, 'object_ownership_or_bytes_mismatch')
    return data


def execute(bucket, run, attempt, check_anon=anon, nonce=None, wait=time.sleep):
    require(re.fullmatch(r'[1-9][0-9]{0,20}', run) and
            re.fullmatch(r'[1-9][0-9]{0,5}', attempt), 'invalid_run_identity')
    nonce = nonce or secrets.token_hex(16)
    require(re.fullmatch(r'[a-f0-9]{32}', nonce), 'invalid_nonce')
    key = 'fc-staging-probe/' + run + '-' + attempt + '/' + nonce + '.bin'
    body = b'FC synthetic ACL probe; no private data. ' + nonce.encode('ascii')
    evidence = {'stage': 'metadata', 'key_prefix': 'fc-staging-probe/' + run + '-' + attempt + '/',
                'key_sha256': hashlib.sha256(key.encode()).hexdigest(),
                'body_sha256': hashlib.sha256(body).hexdigest(), 'bytes': len(body)}
    owns = False
    result = 'HOLD'
    attempted = False
    ack = False
    try:
        evidence.update(metadata(bucket))
        evidence['stage'] = 'prewrite_absence'
        require(read_bytes(bucket, key, body) is None, 'key_already_exists')
        require(check_anon(key, 'HEAD') in (403, 404), 'anonymous_existing_object')
        evidence['stage'] = 'atomic_put_private'
        # Durable runner log before the only write. The random synthetic key
        # is not sensitive; this is the exact key for coordinator recovery if
        # a runner is terminated. No other actor may write this namespace.
        print(json.dumps({'synthetic_object_key': key, 'stage': 'before_only_put'}), flush=True)
        attempted = True
        put = bucket.put_object(key, body, headers={
            'x-oss-object-acl': 'private',
            'x-oss-forbid-overwrite': 'true',
            'x-oss-server-side-encryption': 'AES256',
            'Content-Type': 'application/octet-stream',
            'Cache-Control': 'no-store',
        })
        require(put.status == 200, 'unexpected_put_status')
        ack = True
        # Ownership only confirmed by exact unique bytes, not status alone.
        require(read_bytes(bucket, key, body) == body, 'put_not_readable')
        owns = True
        evidence['authenticated_bytes_match'] = True
        evidence['stage'] = 'private_acl'
        require(bucket.get_object_acl(key).acl == 'private', 'unexpected_object_acl')
        evidence['object_acl'] = 'private'
        require(bucket.head_object(key).headers.get('x-oss-server-side-encryption') == 'AES256',
                'sse_not_confirmed')
        evidence['sse'] = 'AES256'
        evidence['anon_get'] = check_anon(key, 'GET')
        evidence['anon_head'] = check_anon(key, 'HEAD')
        require(evidence['anon_get'] == 403 and evidence['anon_head'] == 403,
                'anonymous_not_rejected')
        result = 'candidate_verified'
    except Gate as e:
        evidence['failure'] = str(e)
    except Exception as e:
        evidence['failure'] = evidence.get('stage', 'unknown')
        evidence['status'] = status(e)
        evidence['code'] = code(e)
    finally:
        # A failed PUT may have succeeded. Only exact unique content permits
        # cleanup; never delete on access denial, ambiguous ownership or mismatch.
        if attempted:
            try:
                present = read_bytes(bucket, key, body)
                if not ack and present is None:
                    wait(8)
                    present = read_bytes(bucket, key, body)
                    evidence['delayed_unknown_put_rechecked'] = True
                if present == body:
                    owns = True
                    delete = bucket.delete_object(key)
                    require(delete.status == 204, 'unexpected_delete_status')
                else:
                    require(present is None, 'cleanup_ownership_unknown')
                    # An unacknowledged timed-out PUT may still arrive later.
                    # Absence now is not proof of permanent absence.
                    require(ack, 'unacknowledged_put_absence_not_final')
                require(read_bytes(bucket, key, body) is None, 'object_still_present')
                evidence['authenticated_absent'] = True
                evidence['anonymous_after_delete'] = check_anon(key, 'GET')
                require(evidence['anonymous_after_delete'] in (403, 404), 'anonymous_after_delete_unknown')
                evidence['cleanup'] = 'confirmed_absent'
            except Exception as e:
                evidence['cleanup'] = 'unconfirmed'
                # Exact *synthetic only* key for owner cleanup; no secret/token or URL.
                evidence['cleanup_object_key'] = key
                evidence['cleanup_status'] = status(e)
                evidence['cleanup_code'] = code(e)
                result = 'HOLD'
    evidence['state'] = 'PASS' if result == 'candidate_verified' and owns and evidence.get('cleanup') == 'confirmed_absent' else 'HOLD'
    return evidence


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--mode', choices=['sdk-only', 'metadata', 'synthetic'], required=True)
    args = parser.parse_args()
    logging.disable(logging.CRITICAL)
    import oss2
    require(oss2.__version__ == '2.19.1', 'unexpected_sdk_version')
    for name in ('get_bucket_acl', 'get_bucket_public_access_block', 'get_bucket_policy', 'get_bucket_versioning', 'list_bucket_access_points', 'put_object',
                 'get_object', 'get_object_acl', 'head_object', 'delete_object'):
        require(callable(getattr(oss2.Bucket, name, None)), 'sdk_contract_missing')
    if args.mode == 'sdk-only':
        print(json.dumps({'mode': 'sdk-only', 'sdk': oss2.__version__, 'cloud_calls': 0}))
        return 0
    # These are the existing FC deployment-identity secrets, passed only to
    # this step by GitHub. No alternative identity or credential discovery.
    ident, secret = os.getenv('FC_AK_ID'), os.getenv('FC_AK_SECRET')
    require(ident and secret, 'existing_deploy_identity_missing')
    # Pin HTTPS regional destination, disable ambient proxy and redirects.
    import requests
    class FixedSession(requests.Session):
        def request(self, method, url, **kwargs):
            u = urllib.parse.urlsplit(url)
            require(u.scheme == 'https' and u.hostname == BUCKET + '.oss-cn-hangzhou.aliyuncs.com'
                    and u.username is None and u.password is None and u.port in (None, 443),
                    'authenticated_endpoint_changed')
            kwargs['allow_redirects'] = False
            require(not kwargs.get('proxies'), 'authenticated_proxy_not_allowed')
            return super().request(method, url, **kwargs)
    session = oss2.Session()
    session.session.close()
    session.session = FixedSession()
    session.session.trust_env = False
    b = oss2.Bucket(oss2.AuthV4(ident, secret), ENDPOINT, BUCKET,
                    region='cn-hangzhou', connect_timeout=15, session=session)
    if args.mode == 'metadata':
        try:
            print(json.dumps({'mode': 'metadata', **metadata(b), 'writes': 0}))
            return 0
        except Exception as e:
            print(json.dumps({'mode': 'metadata', 'state': 'HOLD', 'writes': 0,
                              'status': status(e), 'code': code(e),
                              'reason': str(e) if isinstance(e, Gate) else 'metadata_denied_or_failed'}))
            return 1
    require(os.environ.get('GITHUB_RUN_ATTEMPT') == '1', 'synthetic_rerun_forbidden')
    probe_id, nonce = os.environ.get('PROBE_ID', ''), os.environ.get('PROBE_NONCE', '')
    require(re.fullmatch(r'[1-9][0-9]{0,20}', probe_id) and
            re.fullmatch(r'[a-f0-9]{32}', nonce), 'local_preregistered_key_required')
    evidence = execute(b, probe_id, '1', nonce=nonce)
    evidence['github_run_id'] = os.environ.get('GITHUB_RUN_ID', '')
    print(json.dumps(evidence, sort_keys=True))
    return 0 if evidence['state'] == 'PASS' else 1


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Gate as e:
        print(json.dumps({'state': 'HOLD', 'reason': str(e)}))
        raise SystemExit(1)
    except Exception as e:
        print(json.dumps({'state': 'HOLD', 'status': status(e), 'code': code(e)}))
        raise SystemExit(1)
