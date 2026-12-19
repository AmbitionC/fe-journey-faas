"""Agent 名片与信任名单。

名片说清楚三件事：我是谁（名字和指纹）、我能干什么（简介和技能）、怎么给我发加密消息（两把公钥）。
整张名片用身份密钥签名，中转服务或者别人改了任何一个字，签名就对不上。字段参考 A2A 的 Agent Card，
但只留了派活用得上的几项。

信任名单（trust.json）记的是「这个指纹我认」。名片谁都能发，所以第一次见到的 Agent 只是「待确认」，
要人核对过指纹（当面念、或者从别的可信渠道拿到）才会给它派活、接它的活。
同一个名字换了一把钥匙，按陌生人处理并提示：可能是对方重装了，也可能是有人冒名。
"""
from __future__ import annotations

import json
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path

from .crypto import Identity, canonical, fingerprint, verify


@dataclass
class AgentCard:
    name: str
    description: str
    sign_key: str
    box_key: str
    skills: list[str] = field(default_factory=list)
    accepts_tasks: bool = True
    issued: float = field(default_factory=time.time)
    sig: str = ""

    @property
    def fingerprint(self) -> str:
        return fingerprint(self.sign_key)

    def body(self) -> dict:
        d = asdict(self)
        d.pop("sig")
        return d

    @classmethod
    def create(cls, me: Identity, name: str, description: str, skills: list[str] | None = None,
               accepts_tasks: bool = True) -> "AgentCard":
        card = cls(name, description, me.sign_pub, me.box_pub, list(skills or []), accepts_tasks)
        card.sig = me.sign_bytes(canonical(card.body()))
        return card

    def valid(self) -> bool:
        return bool(self.sig) and verify(self.sign_key, canonical(self.body()), self.sig)

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "AgentCard":
        known = {k: d[k] for k in cls.__dataclass_fields__ if k in d}
        return cls(**known)

    def line(self) -> str:
        skills = f"；会：{'、'.join(self.skills)}" if self.skills else ""
        return f"{self.name}（指纹 {self.fingerprint}）：{self.description}{skills}"


class TrustStore:
    def __init__(self, path: Path | None):
        self.path = path
        self.peers: dict[str, dict] = {}   # 指纹 -> {"name", "status": trusted/pending, "card"}
        if path and path.exists():
            self.peers = json.loads(path.read_text())

    def _save(self) -> None:
        if self.path:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps(self.peers, ensure_ascii=False, indent=2))

    def see(self, card: AgentCard) -> str:
        """看到一张（已验过签名的）名片。返回它现在的状态：trusted / pending / conflict。"""
        fp = card.fingerprint
        if fp in self.peers:
            self.peers[fp]["card"] = card.to_dict()   # 简介、技能可以更新，钥匙没变就还是它
            self._save()
            return self.peers[fp]["status"]
        same_name = [p for f, p in self.peers.items() if p["name"] == card.name and p["status"] == "trusted"]
        status = "conflict" if same_name else "pending"
        self.peers[fp] = {"name": card.name, "status": "pending", "card": card.to_dict()}
        self._save()
        return status

    def trust(self, fp_prefix: str) -> AgentCard:
        """人核对过指纹之后调用。给前缀就行，但必须只对上一个。"""
        hits = [fp for fp in self.peers if fp.replace("-", "").startswith(fp_prefix.replace("-", ""))]
        if len(hits) != 1:
            raise KeyError(f"指纹前缀 {fp_prefix} 对上了 {len(hits)} 个，请多写几位")
        self.peers[hits[0]]["status"] = "trusted"
        self._save()
        return AgentCard.from_dict(self.peers[hits[0]]["card"])

    def revoke(self, fp: str) -> None:
        self.peers.pop(fp, None)
        self._save()

    def trusted(self, fp: str) -> AgentCard | None:
        p = self.peers.get(fp)
        return AgentCard.from_dict(p["card"]) if p and p["status"] == "trusted" else None

    def find(self, who: str) -> AgentCard | None:
        """按名字或指纹前缀找一个已信任的 Agent。"""
        key = who.replace("-", "")
        for fp, p in self.peers.items():
            if p["status"] == "trusted" and (p["name"] == who or fp.replace("-", "").startswith(key)):
                return AgentCard.from_dict(p["card"])
        return None

    def list(self) -> list[tuple[str, AgentCard]]:
        return [(p["status"], AgentCard.from_dict(p["card"])) for p in self.peers.values()]
