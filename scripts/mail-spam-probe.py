"""邮件内容反垃圾探针：把样本逐个按订阅提醒的同一格式交给阿里云邮件推送，
报告哪些被按内容拒收（554 Reject by content spam）。

收件人是发信地址自己（DM_SMTP_USER），不打扰任何用户；内容反垃圾在提交时判定、与收件人无关。
文件格式：第一行＝标题，其余＝正文（与 invest-model faas/jobs.py:_dispatch_alerts 的单条邮件一致）。
"""
import os
import smtplib
import sys
import time
from email.header import Header
from email.mime.text import MIMEText
from email.utils import formataddr
from pathlib import Path

UNSUB = "退订或修改：登录 invest-journey.cn →「历史消息」→ 订阅设置，清空邮箱即可。"
host = os.environ.get("DM_SMTP_HOST") or "smtpdm.aliyun.com"
user, pwd = os.environ["DM_SMTP_USER"], os.environ["DM_SMTP_PASS"]
# PROBE_TO＝真实收件人（如 owner 自检邮箱），只发原样版本；不设＝发给发信地址自己、测全部变体
to = os.environ.get("PROBE_TO") or user
plain_only = bool(os.environ.get("PROBE_TO"))
# 样本从私有仓 invest-model 读（本仓公开，会员内容不进本仓）：argv[1]＝invest-model 根目录，
# argv[2:]＝要测的市场观察日期。每个日期测两种：原样 / 末尾带 7 天体验到期尾注（与 _trial_footer 同文）。
FOOTER = ("你的会员体验还剩 2 天（12 月 8 日结束），到期后这类邮件停发。"
          "想继续收到，可以开通跟车会员：https://invest-journey.cn/skills#pricing")
FOOTER_NOLINK = ("你的会员体验还剩 2 天（12 月 8 日结束），到期后这类邮件停发。"
                 "想继续收到，可以在网站开通跟车会员。")
root = Path(sys.argv[1])
samples = []
for d in sys.argv[2:]:
    t = f"每日市场观察 · {int(d[4:6])}月{int(d[6:8])}日"
    b = (root / f"config/market_insight_{d}.txt").read_text(encoding="utf-8").strip()
    b += "\n（市场观察，仅供参考，不构成投资建议）"
    samples += [(f"{d}_plain", t, b), (f"{d}_trial_footer", t, b + "\n\n" + FOOTER),
                (f"{d}_footer_nolink", t, b + "\n\n" + FOOTER_NOLINK)]
if plain_only:
    samples = [x for x in samples if x[0].endswith("_plain")]
else:
  samples.append(("footer_only", "你的会员体验还剩 2 天", FOOTER))
bad = 0
for name, title, body in samples:
    class f: pass
    f.name = name
    msg = MIMEText(f"【{title}】\n{body.strip()}\n\n——\n{UNSUB}", "plain", "utf-8")
    msg["Subject"] = Header(title, "utf-8")
    msg["From"] = formataddr(("Invest Journey", user))
    msg["To"] = to
    try:
        with smtplib.SMTP_SSL(host, 465, timeout=20) as sm:
            sm.login(user, pwd)
            sm.sendmail(user, [to], msg.as_string())
        print(f"ACCEPTED  {f.name}")
    except smtplib.SMTPResponseException as e:
        bad += 1
        print(f"REJECTED  {f.name}  {e.smtp_code} {e.smtp_error!r}")
    except Exception as e:  # noqa: BLE001
        bad += 1
        print(f"ERROR     {f.name}  {e!r}")
    time.sleep(3)
print(f"done: {len(samples)} samples, {bad} not accepted")
