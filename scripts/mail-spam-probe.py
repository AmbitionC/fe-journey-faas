"""邮件内容反垃圾探针：把 ops/mail-probe/*.txt 逐个按订阅提醒的同一格式交给阿里云邮件推送，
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
files = sorted(Path(sys.argv[1] if len(sys.argv) > 1 else "ops/mail-probe").glob("*.txt"))
bad = 0
for f in files:
    title, _, body = f.read_text(encoding="utf-8").partition("\n")
    msg = MIMEText(f"【{title}】\n{body.strip()}\n\n——\n{UNSUB}", "plain", "utf-8")
    msg["Subject"] = Header(title, "utf-8")
    msg["From"] = formataddr(("Invest Journey", user))
    msg["To"] = user
    try:
        with smtplib.SMTP_SSL(host, 465, timeout=20) as sm:
            sm.login(user, pwd)
            sm.sendmail(user, [user], msg.as_string())
        print(f"ACCEPTED  {f.name}")
    except smtplib.SMTPResponseException as e:
        bad += 1
        print(f"REJECTED  {f.name}  {e.smtp_code} {e.smtp_error!r}")
    except Exception as e:  # noqa: BLE001
        bad += 1
        print(f"ERROR     {f.name}  {e!r}")
    time.sleep(3)
print(f"done: {len(files)} files, {bad} not accepted")
