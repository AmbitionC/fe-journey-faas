"""端到端加密：每个 Agent 一对身份密钥，消息只有收件的那个 Agent 能解开，中转服务看到的只是密文。

用到三样东西，都是 cryptography 库里的标准算法（可选依赖：pip install cryptography）：
- Ed25519 签名密钥：身份。名片和每条消息都用它签名，收件方据此确认「确实是它发的、路上没被改」。
  指纹是签名公钥的 SHA-256，第一次加好友时两边念一下指纹核对，以后就认这把钥匙（见 trust.py）。
- X25519 密钥协商：发每条消息时临时生成一对密钥，和收件方名片上的公钥算出共享秘密，
  再用 HKDF 派生出这条消息自己的密钥。中转服务没有任何一方的私钥，算不出来。
- ChaCha20-Poly1305：用派生出的密钥加密正文。它同时校验完整性，密文被改一个字节就解不开。

和聊天软件常用的双棘轮比，这里简单很多，也弱一些：发送方每条都换临时密钥，
但收件方的协商公钥是长期的，它的私钥一旦泄露，以前截下来的消息都能被解开。
Agent 之间派活是短时间的往来，我们接受这个取舍，换一个人能读懂的实现。
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import time
from dataclasses import dataclass
from pathlib import Path

try:
    from cryptography.exceptions import InvalidSignature, InvalidTag
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
    from cryptography.hazmat.primitives.ciphers.aead import ChaCha20Poly1305
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    HAVE_CRYPTO = True
except ImportError:  # 不装也能用 Agent 的其他部分，只有组网用不了
    HAVE_CRYPTO = False

INSTALL_HINT = "组网要用加密库：pip install cryptography（或 pip install -e \".[mesh]\"）"
MAX_SKEW = 600  # 消息时间和本机相差超过 10 分钟就不收，防止旧消息被录下来重放


class MeshCryptoError(Exception):
    """解不开、验不过签名、消息过期或重放。"""


def _need() -> None:
    if not HAVE_CRYPTO:
        raise RuntimeError(INSTALL_HINT)


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def unb64(text: str) -> bytes:
    return base64.b64decode(text.encode())


def fingerprint(sign_key_b64: str) -> str:
    """签名公钥的 SHA-256，取前 16 字节，四个一组，方便人念出来核对。"""
    h = hashlib.sha256(unb64(sign_key_b64)).hexdigest()[:32]
    return "-".join(h[i:i + 4] for i in range(0, 32, 4))


def canonical(obj: dict) -> bytes:
    """签名用的规范写法：键排序、不留空格，两边算出来的字节一模一样。"""
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()


@dataclass
class Identity:
    sign: "Ed25519PrivateKey"
    box: "X25519PrivateKey"

    @classmethod
    def generate(cls) -> "Identity":
        _need()
        return cls(Ed25519PrivateKey.generate(), X25519PrivateKey.generate())

    @classmethod
    def load_or_create(cls, path: Path) -> "Identity":
        """私钥存在本机文件里，权限 600。丢了就等于换了一个身份，对方要重新核对指纹。"""
        _need()
        if path.exists():
            data = json.loads(path.read_text())
            return cls(Ed25519PrivateKey.from_private_bytes(unb64(data["sign"])),
                       X25519PrivateKey.from_private_bytes(unb64(data["box"])))
        ident = cls.generate()
        path.parent.mkdir(parents=True, exist_ok=True)
        raw = serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption()
        text = json.dumps({"sign": b64(ident.sign.private_bytes(*raw)), "box": b64(ident.box.private_bytes(*raw))})
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(text)
        return ident

    @property
    def sign_pub(self) -> str:
        return b64(self.sign.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw))

    @property
    def box_pub(self) -> str:
        return b64(self.box.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw))

    @property
    def fingerprint(self) -> str:
        return fingerprint(self.sign_pub)

    def sign_bytes(self, data: bytes) -> str:
        return b64(self.sign.sign(data))


def verify(sign_pub_b64: str, data: bytes, sig_b64: str) -> bool:
    _need()
    try:
        Ed25519PublicKey.from_public_bytes(unb64(sign_pub_b64)).verify(unb64(sig_b64), data)
        return True
    except (InvalidSignature, ValueError):
        return False


def _derive(shared: bytes, header: dict) -> bytes:
    info = f"agent-mesh/1 {header['from']} {header['to']}".encode()
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=unb64(header["eph"]), info=info).derive(shared)


def seal(me: Identity, to_fp: str, to_box_pub: str, payload: dict) -> dict:
    """加密并签名一条消息。返回的信封里只有收发双方的指纹是明文，中转服务靠它投递。"""
    _need()
    eph = X25519PrivateKey.generate()
    header = {"v": 1, "from": me.fingerprint, "to": to_fp,
              "eph": b64(eph.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw))}
    key = _derive(eph.exchange(X25519PublicKey.from_public_bytes(unb64(to_box_pub))), header)
    nonce = os.urandom(12)
    body = dict(payload, ts=time.time(), id=b64(os.urandom(12)))
    ct = ChaCha20Poly1305(key).encrypt(nonce, canonical(body), canonical(header))
    env = dict(header, nonce=b64(nonce), ct=b64(ct))
    env["sig"] = me.sign_bytes(canonical(env))
    return env


class Opener:
    """解信封。记着最近收过的消息编号，同一条被重放第二次就不收。"""

    def __init__(self, me: Identity, clock=time.time):
        self.me = me
        self.clock = clock
        self.seen: dict[str, float] = {}

    def open(self, env: dict, sender_sign_pub: str) -> dict:
        _need()
        if env.get("to") != self.me.fingerprint:
            raise MeshCryptoError("这条消息不是发给我的")
        if fingerprint(sender_sign_pub) != env.get("from"):
            raise MeshCryptoError("发件人和签名密钥对不上")
        signed = {k: v for k, v in env.items() if k != "sig"}
        if not verify(sender_sign_pub, canonical(signed), env.get("sig", "")):
            raise MeshCryptoError("签名不对：消息被改过，或者不是它发的")
        header = {k: env[k] for k in ("v", "from", "to", "eph")}
        key = _derive(self.me.box.exchange(X25519PublicKey.from_public_bytes(unb64(env["eph"]))), header)
        try:
            body = json.loads(ChaCha20Poly1305(key).decrypt(unb64(env["nonce"]), unb64(env["ct"]), canonical(header)))
        except InvalidTag:
            raise MeshCryptoError("解不开：密文被改过") from None
        now = self.clock()
        if abs(now - float(body.get("ts", 0))) > MAX_SKEW:
            raise MeshCryptoError("消息时间和本机相差太多，可能是被录下来重放的旧消息")
        if body.get("id") in self.seen:
            raise MeshCryptoError("同一条消息收到第二次，按重放处理")
        self.seen = {k: t for k, t in self.seen.items() if now - t < 2 * MAX_SKEW}
        self.seen[body["id"]] = now
        return body
