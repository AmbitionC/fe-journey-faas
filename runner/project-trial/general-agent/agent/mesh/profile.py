"""本机的组网身份：一个目录放私钥、名片、信任名单和中转口令。默认在 ~/.agent/mesh/<名字>/，
可以用环境变量 AGENT_MESH_HOME 换位置（一台机器上演示几个 Agent 时用）。"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path

from .card import AgentCard, TrustStore
from .crypto import Identity
from .node import MeshNode

DEFAULT_HOME = Path(os.environ.get("AGENT_MESH_HOME") or Path.home() / ".agent" / "mesh")


@dataclass
class Profile:
    dir: Path
    identity: Identity
    card: AgentCard
    trust: TrustStore

    @classmethod
    def open(cls, name: str, description: str = "", skills: list[str] | None = None,
             home: Path | None = None, accepts_tasks: bool = True) -> "Profile":
        d = (home or DEFAULT_HOME) / name
        ident = Identity.load_or_create(d / "identity.json")
        card_file = d / "card.json"
        old = json.loads(card_file.read_text()) if card_file.exists() else {}
        card = AgentCard.create(ident, name, description or old.get("description", "") or f"{name} 号 Agent",
                                skills if skills is not None else old.get("skills", []), accepts_tasks)
        card_file.write_text(json.dumps(card.to_dict(), ensure_ascii=False, indent=2))
        return cls(d, ident, card, TrustStore(d / "trust.json"))

    def node(self, relay_url: str, access: str | None = None) -> MeshNode:
        n = MeshNode(self.identity, self.card, relay_url, self.trust, state_dir=self.dir, access=access)
        n.register()
        return n
