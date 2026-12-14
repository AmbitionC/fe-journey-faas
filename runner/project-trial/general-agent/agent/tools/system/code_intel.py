"""代码智能：按「符号」而不是按「字符串」找代码。

search_text 搜 `apply_discounts`，会把注释、字符串、同名的局部变量一起搜出来，模型还得一条条读。
人用编辑器时按的是「跳到定义」「查找所有引用」「看文件大纲」。这里给模型同样三件工具：

- outline：一个文件里有哪些类和函数、各在第几行，不用把整个文件读进上下文；
- find_definition：某个名字在哪里定义（类、函数、方法、模块级变量）；
- find_references：某个名字在哪些地方被用到，区分「调用」「读取」「赋值」，并排除定义本身。

Python 用标准库的 ast 解析，结果是准的；其他语言（JS/TS、Java、Go）用正则认常见的定义写法，
只能算「大概率是」，结果里会标出来。要做到和编辑器一样准，下一步是接语言服务器（LSP），这里先不引入依赖。
"""
from __future__ import annotations

import ast
import re
from pathlib import Path

from ...types import Tool
from ..coding.workspace import Workspace
from ..registry import tool

# 其他语言的定义写法：(后缀, 正则)。第一个分组是名字。
OTHER_DEFS = {
    (".js", ".jsx", ".ts", ".tsx", ".mjs"): [
        r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*(\w+)",
        r"^\s*(?:export\s+)?(?:abstract\s+)?class\s+(\w+)",
        r"^\s*(?:export\s+)?(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>",
        r"^\s*(?:export\s+)?(?:interface|type|enum)\s+(\w+)",
    ],
    (".java",): [
        r"^\s*(?:public|private|protected|static|final|abstract|\s)*(?:class|interface|enum|record)\s+(\w+)",
        r"^\s*(?:public|private|protected|static|final|synchronized|\s)+[\w<>\[\], ]+\s+(\w+)\s*\([^;]*$",
    ],
    (".go",): [r"^func\s+(?:\([^)]*\)\s*)?(\w+)", r"^type\s+(\w+)"],
}


def _other_rules(path: Path) -> list[re.Pattern] | None:
    for exts, rules in OTHER_DEFS.items():
        if path.suffix in exts:
            return [re.compile(r) for r in rules]
    return None


def _parse(path: Path) -> ast.Module | None:
    try:
        return ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    except (SyntaxError, UnicodeDecodeError, OSError):
        return None


def python_outline(tree: ast.Module) -> list[tuple[int, str]]:
    out: list[tuple[int, str]] = []

    def visit(nodes, depth: int) -> None:
        for n in nodes:
            pad = "  " * depth
            if isinstance(n, ast.ClassDef):
                out.append((n.lineno, f"{pad}class {n.name}"))
                visit(n.body, depth + 1)
            elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
                args = ", ".join(a.arg for a in n.args.args)
                kw = "async def" if isinstance(n, ast.AsyncFunctionDef) else "def"
                out.append((n.lineno, f"{pad}{kw} {n.name}({args})"))
            elif depth == 0 and isinstance(n, (ast.Assign, ast.AnnAssign)):
                targets = n.targets if isinstance(n, ast.Assign) else [n.target]
                for t in targets:
                    if isinstance(t, ast.Name) and t.id.isupper():
                        out.append((n.lineno, f"{t.id} = …"))
    visit(tree.body, 0)
    return out


def python_definitions(tree: ast.Module, name: str) -> list[tuple[int, str]]:
    hits = []
    for n in ast.walk(tree):
        if isinstance(n, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name:
            hits.append((n.lineno, type(n).__name__.replace("Def", "").lower()))
    for n in tree.body:  # 模块级变量
        targets = n.targets if isinstance(n, ast.Assign) else [n.target] if isinstance(n, ast.AnnAssign) else []
        if any(isinstance(t, ast.Name) and t.id == name for t in targets):
            hits.append((n.lineno, "variable"))
    return hits


def python_references(tree: ast.Module, name: str) -> list[tuple[int, str]]:
    calls = {id(n.func) for n in ast.walk(tree) if isinstance(n, ast.Call)}
    hits = []
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and n.id == name:
            kind = "调用" if id(n) in calls else ("赋值" if isinstance(n.ctx, ast.Store) else "读取")
            hits.append((n.lineno, kind))
        elif isinstance(n, ast.Attribute) and n.attr == name:
            hits.append((n.lineno, "调用" if id(n) in calls else "属性"))
        elif isinstance(n, (ast.Import, ast.ImportFrom)) and any((a.asname or a.name).split(".")[-1] == name
                                                                for a in n.names):
            hits.append((n.lineno, "导入"))
    return sorted(set(hits))


def code_intel_tools(ws: Workspace) -> list[Tool]:
    def sources():
        for p in ws.walk():
            if p.suffix == ".py" or _other_rules(p):
                yield p

    @tool(read_only=True)
    async def outline(path: str) -> str:
        """列出一个源码文件里的类、函数（含参数）和常量，以及它们在第几行。
        想知道一个文件里有什么、某个函数在哪一行时先用它，再按行号用 read_file 读需要的那一段。

        Args:
            path: 文件路径
        """
        full = ws.resolve(path)
        if full.suffix == ".py":
            tree = _parse(full)
            if tree is None:
                return f"{path} 解析不了（语法错误或不是文本文件）。"
            items = python_outline(tree)
        else:
            rules = _other_rules(full)
            if rules is None:
                return f"暂不支持 {full.suffix or '这种'} 文件的大纲。支持 .py、.js/.ts、.java、.go。"
            items = []
            for i, line in enumerate(full.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
                for r in rules:
                    if m := r.match(line):
                        items.append((i, line.strip()[:120]))
                        break
        return "\n".join(f"{n:>5}  {text}" for n, text in items) or f"{path} 里没有找到类或函数定义。"

    @tool(read_only=True)
    async def find_definition(name: str) -> str:
        """找一个类、函数、方法或模块级变量在哪里定义。比 search_text 准：不会把调用、注释和字符串当成定义。

        Args:
            name: 名字，不带括号和模块前缀，如 apply_discounts
        """
        hits = []
        for p in sources():
            if p.suffix == ".py":
                tree = _parse(p)
                hits += [f"{ws.rel(p)}:{n}  {kind}" for n, kind in python_definitions(tree, name)] if tree else []
            else:
                rules = _other_rules(p)
                for i, line in enumerate(p.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
                    if any((m := r.match(line)) and m.group(1) == name for r in rules):
                        hits.append(f"{ws.rel(p)}:{i}  （按写法推断）{line.strip()[:100]}")
        return "\n".join(hits[:50]) or f"没有找到 {name} 的定义。可能是动态生成的，或者来自第三方库。"

    @tool(read_only=True)
    async def find_references(name: str) -> str:
        """找一个名字在哪些地方被用到，标出是调用、读取、赋值、属性还是导入，不含定义本身。
        改一个函数的签名或行为之前，用它确认有哪些调用方要跟着改。Python 是按语法树找的；其他语言按整词匹配。

        Args:
            name: 名字，如 apply_discounts
        """
        word = re.compile(rf"\b{re.escape(name)}\b")
        hits = []
        for p in sources():
            if p.suffix == ".py":
                tree = _parse(p)
                if tree is None:
                    continue
                lines = p.read_text(encoding="utf-8").splitlines()
                hits += [f"{ws.rel(p)}:{n}  [{kind}] {lines[n - 1].strip()[:100]}"
                         for n, kind in python_references(tree, name)]
            else:
                rules = _other_rules(p)
                for i, line in enumerate(p.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
                    defined = any((m := r.match(line)) and m.group(1) == name for r in rules)
                    if word.search(line) and not defined:
                        hits.append(f"{ws.rel(p)}:{i}  （整词匹配）{line.strip()[:100]}")
        if len(hits) > 100:
            return "\n".join(hits[:100]) + f"\n（共 {len(hits)} 处，只显示前 100 处）"
        return "\n".join(hits) or f"没有找到 {name} 被使用的地方。"

    return [outline, find_definition, find_references]
