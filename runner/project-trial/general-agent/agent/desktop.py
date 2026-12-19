"""桌面组件：托盘里常驻一个图标，Agent 在后台干活，干完弹系统通知。

    pip install pystray pillow        # 托盘图标要用的两个库，不装就退成只有通知的命令行版
    python -m agent.desktop --repo ../my-project

它不另起一套：后台跑的就是本地网页工作台（agent/web/），托盘只是工作台的一个「外壳」——
- 图标菜单：打开工作台、显示现在在干什么、退出；
- 任务开始时图标变成「忙」，结束时弹一条系统通知（做完了 / 到轮次上限了 / 被停下了），点开工作台看细节；
- 插话、停止、看改动都在工作台页面里做。

系统通知各平台的做法不同：macOS 用 osascript，Linux 用 notify-send，Windows 用托盘自带的气泡。
全局热键需要监听整个系统的键盘，要额外的权限和库，这一版没有做。
"""
from __future__ import annotations

import argparse
import platform
import shutil
import subprocess
import threading
import webbrowser
from pathlib import Path
from typing import Callable

from .web.server import ROOT, serve

STOPPED = {"finished": "做完了", "max_turns": "到了轮次上限", "budget": "预算用完了", "interrupted": "被停下了",
           "model_error": "模型调用失败", "error": "出错了"}


def notify_command(title: str, body: str, system: str | None = None) -> list[str] | None:
    """返回弹通知用的命令；这个平台没有现成的命令时返回 None（Windows 走托盘气泡）。"""
    system = system or platform.system()
    if system == "Darwin":
        esc = lambda t: t.replace("\\", "\\\\").replace('"', '\\"')
        return ["osascript", "-e", f'display notification "{esc(body)}" with title "{esc(title)}"']
    if system == "Linux" and shutil.which("notify-send"):
        return ["notify-send", title, body]
    return None


class Tray:
    """把工作台的「开始 / 结束」变成图标状态和系统通知。icon 是 pystray 的图标，没有就只发通知。"""

    def __init__(self, url: str, icon=None, run: Callable[[list[str]], object] = subprocess.run):
        self.url = url
        self.icon = icon
        self.run = run
        self.status = "空闲"

    def on_bench(self, kind: str, data: dict) -> None:
        task = data.get("task", "")[:30]
        if kind == "start":
            self.status = f"在干活：{task}"
        else:
            self.status = "空闲"
            self.notify(f"Agent {STOPPED.get(data.get('stopped'), data.get('stopped'))}",
                        f"{task}\n{(data.get('text') or '').strip()[:80]}")
        if self.icon is not None:
            self.icon.title = f"General Agent - {'busy' if kind == 'start' else 'idle'}"  # 有的系统托盘标题只认 ASCII
            self.icon.update_menu()

    def notify(self, title: str, body: str) -> None:
        cmd = notify_command(title, body)
        if cmd:
            self.run(cmd)
        elif self.icon is not None and hasattr(self.icon, "notify"):
            self.icon.notify(body, title)
        else:
            print(f"[通知] {title}：{body}", flush=True)


def _icon_image(busy: bool = False):
    from PIL import Image, ImageDraw
    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((4, 4, 60, 60), 14, fill=(63, 107, 85, 255))
    d.text((20, 18), "A", fill=(255, 255, 255, 255))
    return img


def main() -> None:
    p = argparse.ArgumentParser(description="自建 Harness 的托盘常驻版")
    p.add_argument("--repo", default=str(ROOT / "fixtures" / "store"), help="让 Agent 干活的项目目录（会先复制一份）")
    p.add_argument("--port", type=int, default=8765)
    a = p.parse_args()
    httpd, bench = serve(Path(a.repo), a.port)
    url = f"http://127.0.0.1:{a.port}"
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        import pystray
    except Exception as e:   # 没装，或者装了但这台机器没有图形界面
        print(f"托盘图标用不了（{type(e).__name__}），只发系统通知。工作台：{url}（Ctrl+C 退出）")
        tray = Tray(url)
        bench.listeners.append(tray.on_bench)
        webbrowser.open(url)
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            pass
        finally:
            bench.close()
        return

    tray = Tray(url)
    menu = pystray.Menu(
        pystray.MenuItem("打开工作台", lambda: webbrowser.open(url), default=True),
        pystray.MenuItem(lambda item: tray.status, None, enabled=False),
        pystray.MenuItem("退出", lambda icon: icon.stop()),
    )
    icon = pystray.Icon("general-agent", _icon_image(), "General Agent - idle", menu)
    tray.icon = icon
    bench.listeners.append(tray.on_bench)
    try:
        icon.run()   # macOS 要求托盘跑在主线程上
    finally:
        httpd.shutdown()
        bench.close()


if __name__ == "__main__":
    main()
