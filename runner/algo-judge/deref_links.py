"""把目录里的软链全部换成真文件 / 真目录。绝对路径的软链按「以该目录为根」解析（打包的是一个 sysroot）。"""
import os
import shutil
import sys

root = os.path.abspath(sys.argv[1])


def resolve(p, depth=0):
    parts = os.path.relpath(p, root).split(os.sep)
    cur = root
    for part in parts:
        nxt = os.path.join(cur, part)
        if os.path.islink(nxt) and depth < 40:
            t = os.readlink(nxt)
            base = root if t.startswith('/') else cur
            nxt = resolve(os.path.normpath(os.path.join(base, t.lstrip('/'))), depth + 1)
        cur = nxt
    return cur


changed = dangling = 0
for d, dirs, files in os.walk(root):
    for name in files + dirs:
        p = os.path.join(d, name)
        if not os.path.islink(p):
            continue
        real = resolve(p)
        os.unlink(p)
        if os.path.isdir(real):
            shutil.copytree(real, p, symlinks=False)
        elif os.path.exists(real):
            shutil.copy2(real, p)
        else:
            dangling += 1
            continue
        changed += 1
print(f'{root}: 软链换成真文件 {changed} 个，删掉悬空软链 {dangling} 个')
