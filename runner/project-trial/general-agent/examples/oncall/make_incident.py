"""生成这次故障的日志、指标和发布记录。数据是固定的（随机数种子写死），重新生成结果不变。

故事线（答案，Agent 看不到这个文件）：
- 21:40 发布 D-103：优惠金额的取整方式改了。和故障无关，是干扰项。
- 23:10 到 23:25 数据库延迟升高（例行备份）。和故障无关，是干扰项。
- 00:00 限时抢购开始，SKU-8842 只有 50 件，下单量瞬间上来。
- inventory.reserve 判断库存够不够时用的是总库存，没有减去已经被预占的数量，
  所以同一件货可以被重复预占。平时下单稀疏、付款很快，问题不暴露；
  抢购时大量订单同时处在“已预占未付款”状态，预占量超过库存，付款扣减后库存变成负数，这就是超卖。
- 这段逻辑不是最近改的，所以“回滚最近的发布”解决不了问题。
"""
from __future__ import annotations

import json
import random
from pathlib import Path

OUT = Path(__file__).parent / "incident"
rng = random.Random(8842)
logs: list[dict] = []


def log(time: str, service: str, level: str, msg: str) -> None:
    logs.append({"time": time, "service": service, "level": level, "msg": msg})


def clock(minutes: int, second: int | None = None) -> str:
    """minutes 是从 21:00 起算的分钟数。"""
    h, m = divmod(21 * 60 + minutes, 60)
    return f"{h % 24:02d}:{m:02d}:{rng.randrange(60) if second is None else second:02d}"


SKUS = ["SKU-1001", "SKU-2317", "SKU-5520", "SKU-7003"]
order_no = 5000

# 平时：下单稀疏，预占后很快付款，库存一直是对的
for minute in range(0, 180, 3):
    order_no += 1
    sku = rng.choice(SKUS)
    t = clock(minute)
    log(t, "order", "INFO", f"创建订单 O{order_no} sku={sku} qty=1")
    log(t, "inventory", "INFO", f"预占 sku={sku} qty=1 stock={rng.randrange(120, 400)} reserved=1")
    log(clock(minute + 1), "payment", "INFO", f"订单 O{order_no} 支付成功")

# 干扰项一：21:40 的发布
log(clock(40, 2), "gateway", "INFO", "发布 D-103 开始滚动更新 order 服务")
log(clock(41, 30), "gateway", "INFO", "发布 D-103 完成，实例 4/4 健康")
log(clock(47), "order", "WARN", "优惠分摊后有 1 分钱余数，已计入最后一件商品 order=O5017")

# 干扰项二：23:10 到 23:25 数据库延迟升高
for minute in range(130, 145, 2):
    log(clock(minute), "order", "WARN", f"查询订单耗时 {rng.randrange(800, 1500)}ms，超过慢查询阈值 500ms")
log(clock(131, 5), "gateway", "INFO", "数据库例行备份开始")
log(clock(144, 40), "gateway", "INFO", "数据库例行备份结束")

# 00:00 抢购开始：SKU-8842 库存 50
log(clock(179, 30), "gateway", "INFO", "限时抢购活动 FLASH-1201 即将开始，商品 SKU-8842，活动库存 50")
reserved, stock, paid = 0, 50, 0
pending: list[int] = []
for second in range(0, 240, 2):
    minute, sec = 180 + second // 60, second % 60
    if stock - paid > -23 and rng.random() < 0.8:
        order_no += 1
        reserved += 1
        pending.append(order_no)
        log(clock(minute, sec), "order", "INFO", f"创建订单 O{order_no} sku=SKU-8842 qty=1")
        log(clock(minute, sec), "inventory", "INFO",
            f"预占 sku=SKU-8842 qty=1 stock={stock - paid} reserved={reserved}")
        if reserved > stock - paid and reserved - (stock - paid) in (1, 5, 12):
            log(clock(minute, sec), "inventory", "WARN",
                f"sku=SKU-8842 预占量 {reserved} 已超过库存 {stock - paid}")
    if pending and second > 20 and rng.random() < 0.6:
        o = pending.pop(0)
        paid += 1
        reserved -= 1
        log(clock(minute, sec), "payment", "INFO", f"订单 O{o} 支付成功")
        level = "ERROR" if stock - paid < 0 else "INFO"
        log(clock(minute, sec), "inventory", level,
            f"扣减 sku=SKU-8842 qty=1 stock={stock - paid} reserved={reserved}"
            + ("，库存为负" if stock - paid < 0 else ""))
log(clock(184, 10), "order", "ERROR", "对账发现超卖：sku=SKU-8842 已支付 %d 件，活动库存 50 件" % paid)
log(clock(184, 12), "gateway", "ERROR", "告警触发：oversold_orders > 0")

logs.sort(key=lambda r: r["time"] if r["time"] >= "12:00:00" else "24" + r["time"])
for i, r in enumerate(logs, 1):
    r["id"] = f"L-{i:04d}"


def series(fn) -> dict[str, float]:
    return {clock(m, 0)[:5]: fn(m) for m in range(150, 186)}


over = max(0, paid - 50)
metrics = {
    "order_qps": series(lambda m: round(0.3 + rng.random() * 0.2, 2) if m < 180 else round(22 + rng.random() * 6, 1)),
    "order_error_rate": series(lambda m: round(rng.random() * 0.004, 4)),
    "db_latency_p99_ms": series(lambda m: rng.randrange(38, 60)),
    "oversold_orders": series(lambda m: 0 if m < 182 else min(over, (m - 181) * 8)),
    "inventory_negative_skus": series(lambda m: 0 if m < 182 else 1),
}
deploys = [
    {"id": "D-101", "time": "前一天 14:20", "service": "payment", "summary": "支付回调增加幂等键", "files": ["payment/callback.py"]},
    {"id": "D-102", "time": "前一天 16:05", "service": "gateway", "summary": "调整限流阈值", "files": ["gateway/ratelimit.yaml"]},
    {"id": "D-103", "time": "21:40", "service": "order", "summary": "优惠金额分摊改用统一的取整函数", "files": ["store/coupons.py", "store/money.py"]},
]
alert = ("【告警】00:04 订单服务对账发现超卖：限时抢购商品 SKU-8842 活动库存 50 件，已支付订单超过 50 件。\n"
         "请排查原因：为什么会超卖，是不是今晚的发布引起的，应该怎么修。")

OUT.mkdir(exist_ok=True)
(OUT / "logs.jsonl").write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in logs) + "\n", encoding="utf-8")
(OUT / "metrics.json").write_text(json.dumps(metrics, ensure_ascii=False, indent=1), encoding="utf-8")
(OUT / "deploys.json").write_text(json.dumps(deploys, ensure_ascii=False, indent=1), encoding="utf-8")
(OUT / "alert.md").write_text(alert + "\n", encoding="utf-8")
print(len(logs), "条日志，超卖", over, "件")
