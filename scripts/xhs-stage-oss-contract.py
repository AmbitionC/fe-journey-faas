"""Read-only OSS bucket and anonymous-request contract from successful private synthetic probe."""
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


