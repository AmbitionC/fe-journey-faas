#!/usr/bin/env bash
# 把判题要用的工具链打进 runner/algo-judge/toolchains/（FC 的 custom.debian10 运行时里什么编译器都没有）：
#   gcc/    Debian 10 自己的 gcc 8 / g++ 8 + binutils + glibc 开发文件（从 buildpack-deps:buster 镜像里按包取文件），
#           与运行时同一个 glibc，编译用 --sysroot 指过来，产物只依赖系统 libc（libstdc++ 静态链接）；
#   jdk/    Temurin 21，jlink 裁成只含编译和运行要用的模块；
#   python/ 独立的 Python 3.12（与项目实战试用沙箱同一个来源）。
# 需要 docker、curl、python3。末尾在干净的 debian:buster 容器里（模拟 FC 运行时、以 root 运行）把
# 判题单测整套跑一遍，任何一种语言跑不通就失败。
set -euo pipefail
cd "$(dirname "$0")"
OUT=toolchains
JDK_URL='https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.5%2B11/OpenJDK21U-jdk_x64_linux_hotspot_21.0.5_11.tar.gz'
JDK_SHA256=3c654d98404c073b8a7e66bffb27f4ae3e7ede47d13284c132d40a83144bfd8c
GCC_IMAGE=buildpack-deps:buster

if [ ! -x "$OUT/gcc/usr/bin/gcc-8" ]; then
  rm -rf "$OUT/gcc" && mkdir -p "$OUT/gcc"
  docker run --rm -v "$PWD/$OUT:/out" "$GCC_IMAGE" bash -c '
    set -e
    PKGS="gcc-8 g++-8 cpp-8 libgcc-8-dev libstdc++-8-dev libc6-dev libc6 linux-libc-dev binutils binutils-x86-64-linux-gnu binutils-common libbinutils libisl19 libmpc3 libmpfr6 libgmp10 libatomic1 libitm1 libquadmath0 libmpx2 libcc1-0 libgomp1 libstdc++6 libgcc1 zlib1g"
    for p in $PKGS; do dpkg -L $p; done | sort -u | while read f; do
      [ -f "$f" ] || [ -L "$f" ] || continue
      case "$f" in /usr/share/*|/etc/*|/sbin/*|/usr/sbin/*|/usr/lib/x86_64-linux-gnu/gconv/*|/usr/lib/gcc/x86_64-linux-gnu/8/plugin/*|*/lto1|*/lto-wrapper) continue;; esac
      echo "$f"
    done > /tmp/files
    tar -cf - -T /tmp/files 2>/dev/null | tar -xf - -C /out/gcc
    chown -R '"$(id -u):$(id -g)"' /out/gcc'
  # 软链全部换成真文件：绝对路径的软链在 FC 上会指到运行时自己的 /usr，打包工具对软链的处理也不可靠
  python3 deref_links.py "$OUT/gcc"
fi

if [ ! -x "$OUT/jdk/bin/java" ]; then
  curl -fsSL "$JDK_URL" -o /tmp/judge-jdk.tgz
  echo "$JDK_SHA256  /tmp/judge-jdk.tgz" | sha256sum -c -
  rm -rf /tmp/judge-jdk && mkdir -p /tmp/judge-jdk && tar -xzf /tmp/judge-jdk.tgz -C /tmp/judge-jdk --strip-components=1
  rm -rf "$OUT/jdk"
  /tmp/judge-jdk/bin/jlink --add-modules java.base,java.compiler,jdk.compiler,jdk.zipfs,java.logging,jdk.unsupported \
    --strip-debug --no-man-pages --no-header-files --compress=zip-6 --generate-cds-archive --output "$OUT/jdk"
  python3 deref_links.py "$OUT/jdk"
fi

if [ ! -x "$OUT/python/bin/python3" ]; then
  pip install -q uv
  uv python install 3.12 --install-dir /tmp/judge-python
  SRC=$(find /tmp/judge-python -maxdepth 1 -type d -name 'cpython-3.12*-linux-x86_64-gnu' | head -1)
  [ -n "$SRC" ] && [ -x "$SRC/bin/python3.12" ] || { echo "没找到下载好的 Python 3.12"; exit 1; }
  rm -rf "$OUT/python" && mkdir -p "$OUT/python" && cp -a "$SRC/." "$OUT/python/"
  rm -f "$OUT/python/bin/python3" "$OUT/python/bin/python"
  mv "$OUT/python/bin/python3.12" "$OUT/python/bin/python3"
  V=$(ls "$OUT/python/lib" | grep '^python3\.' | head -1)
  rm -rf "$OUT/python/lib/$V/test" "$OUT/python/lib/$V/idlelib" "$OUT/python/lib/$V/tkinter" "$OUT/python/lib/$V/ensurepip" \
         "$OUT/python/lib/$V/config-"* "$OUT/python/include" "$OUT/python/share" "$OUT/python"/lib/*.a \
         "$OUT/python"/lib/libtcl* "$OUT/python"/lib/libtk* "$OUT/python"/lib/tcl* "$OUT/python"/lib/tk* \
         "$OUT/python/lib/$V/site-packages/pip" "$OUT/python/bin/pip"* "$OUT/python/bin/idle"* "$OUT/python/bin/pydoc"*
  find "$OUT/python" -name __pycache__ -type d -prune -exec rm -rf {} +
  python3 deref_links.py "$OUT/python"
fi

du -sh "$OUT"/*
if find "$OUT" -type l | grep -q .; then echo "工具链里还有软链："; find "$OUT" -type l | head; exit 1; fi

# 在干净的 Debian 10（与 FC custom.debian10 同一发行版，没有任何编译器）里、以 root 跑整套判题单测
docker run --rm --network none -v "$PWD:/code:ro" -e JUDGE_TOOLCHAINS=/code/toolchains debian:buster \
  bash -c 'cd /tmp && /code/toolchains/python/bin/python3 -B -m unittest discover -s /code -p "test_server.py" -v 2>&1 && /code/toolchains/python/bin/python3 -B -c "
import sys; sys.path.insert(0, \"/code\"); import server, json; print(json.dumps(server.health(), ensure_ascii=False))"'
