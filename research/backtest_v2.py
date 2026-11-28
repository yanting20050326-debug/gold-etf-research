"""分批紀律 v2 回測（研究用腳本，網站不呼叫）。依 docs/分批紀律_v2_設計稿.md 第 4 節。

執行：uv run python research/backtest_v2.py
定義：
- σ = 近 20 日「日報酬標準差」× √20（約一個月的正常波動幅度）。
- 回檔 = 近 30 日最高收盤的回落幅度。
- 成本：每次買或賣扣 0.5%（來回 1%，估計台企銀黃金存摺價差）。
- 每個視窗持有 12 個月、預算 1；沒投入的錢以 0% 計。
- 前 70% 的起點用來選參數，後 30% 只驗證。
"""

from __future__ import annotations

import itertools
import math
import statistics as st
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from gold_research.fetch_macro import _fetch_from_yahoo  # noqa: E402

COST = 0.005
DAYS = 252
STEP = 5
HIGH_WIN = 30
VOL_WIN = 20


def prep(closes, ma_len):
    n = len(closes)
    rets = [0.0] + [closes[i] / closes[i - 1] - 1 for i in range(1, n)]
    sigma = [None] * n
    ma = [None] * n
    high = [None] * n
    for i in range(n):
        if i >= VOL_WIN:
            sigma[i] = st.pstdev(rets[i - VOL_WIN + 1 : i + 1]) * math.sqrt(VOL_WIN)
        if i >= ma_len - 1:
            ma[i] = sum(closes[i - ma_len + 1 : i + 1]) / ma_len
        high[i] = max(closes[max(0, i - HIGH_WIN + 1) : i + 1])
    return sigma, ma, high


def run(closes, s, e, fn):
    """通用模擬：fn(d, s, state, cash, units) -> [('buy', 金額)|('sell',)]；回傳 (報酬%, 最差%, 平均投入%)。"""
    cash, units = 1.0, 0.0
    worst = 0.0
    invested = 0.0
    state = {"tranche": 0, "peak": None}
    for d in range(s, e + 1):
        for act in fn(d, s, state, cash, units):
            if act[0] == "buy":
                amt = min(act[1], cash)
                if amt > 1e-12:
                    units += amt * (1 - COST) / closes[d]
                    cash -= amt
            elif act[0] == "sell" and units > 0:
                cash += units * closes[d] * (1 - COST)
                units = 0.0
        value = cash + units * closes[d]
        worst = min(worst, value - 1)
        invested += (units * closes[d]) / value if value > 0 else 0
    final = cash + units * closes[e] * (1 - COST) - 1  # 期末依賣價結算
    return final * 100, worst * 100, invested / (e - s + 1) * 100


def lump(closes):
    return lambda d, s, stt, c, u: [("buy", 1.0)] if d == s else []


def dca(closes):
    return lambda d, s, stt, c, u: [("buy", 1 / 12)] if (d - s) % 21 == 0 and (d - s) // 21 < 12 else []


def v1(closes, high):
    th, al = (3, 4, 6, 9), (0.2, 0.2, 0.2, 0.4)

    def f(d, s, stt, c, u):
        out = []
        pb = (high[d] - closes[d]) / high[d] * 100
        while stt["tranche"] < 4 and pb >= th[stt["tranche"]]:
            out.append(("buy", al[stt["tranche"]]))
            stt["tranche"] += 1
        return out

    return f


def v2(closes, sigma, ma, high, shift=0.0, trail=3.0):
    mults = [m + shift for m in (1.0, 1.5, 2.0, 2.5)]

    def f(d, s, stt, c, u):
        sg, m = sigma[d], ma[d]
        if sg is None or m is None:
            return []
        price = closes[d]
        if u > 0:  # 出場：移動停利或跌破長期均線
            stt["peak"] = max(stt["peak"] or price, price)
            if price < m or (stt["peak"] - price) / stt["peak"] >= trail * sg:
                stt["tranche"], stt["peak"], stt["unit_budget"] = 0, None, None
                return [("sell",)]
        if price <= m:  # R1/R5：長期趨勢向下不加碼
            return []
        if stt.get("unit_budget") is None:
            stt["unit_budget"] = (c + u * price) / 4  # 等量：每批 = 當時總資金的 1/4
        out = []
        pb = (high[d] - price) / high[d]
        while stt["tranche"] < 4 and pb >= mults[stt["tranche"]] * sg:
            out.append(("buy", stt["unit_budget"]))
            stt["tranche"] += 1
        if out and stt["peak"] is None:
            stt["peak"] = price
        return out

    return f


def summarize(rows):
    finals = sorted(r[0] for r in rows)
    worst = st.mean(r[1] for r in rows)
    avg = st.mean(finals)
    return {
        "ret": round(avg, 1),
        "p5": round(finals[max(0, int(len(finals) * 0.05) - 1)], 1),
        "dd": round(worst, 1),
        "inv": round(st.mean(r[2] for r in rows)),
        "ratio": round(avg / abs(worst), 2) if worst < 0 else None,
    }


def evaluate(closes, starts, fn):
    return summarize([run(closes, s, s + DAYS, fn) for s in starts])


def main():
    points = _fetch_from_yahoo("GC=F", "20y")
    closes = [p.close for p in points]
    first = 260
    starts = list(range(first, len(closes) - DAYS, STEP))
    cut = int(len(starts) * 0.7)
    train, test = starts[:cut], starts[cut:]

    cache = {n: prep(closes, n) for n in (150, 200, 250)}
    sigma, ma200, high = cache[200]

    grid = []
    for ma_len, shift, trail in itertools.product((150, 200, 250), (-0.5, 0.0, 0.5), (2.5, 3.0, 3.5)):
        sg, ma, hi = cache[ma_len]
        grid.append(((ma_len, shift, trail), evaluate(closes, train, v2(closes, sg, ma, hi, shift, trail))))
    best, _ = max(grid, key=lambda g: g[1]["ratio"] or -1)

    lines = [
        "# 分批紀律 v2 回測結果",
        "",
        f"資料：國際金價 GC=F {points[0].date}～{points[-1].date}（{len(closes)} 個交易日）；持有 12 個月、每 5 個交易日一個起點；每次買賣扣 0.5% 成本。",
        f"參數只用選參數期挑選（以「報酬/虧損」最高為準）：均線 {best[0]} 日、門檻位移 {best[1]:+}σ、移動停利 {best[2]}σ。",
        "",
    ]
    for label, ss in (("選參數期", train), ("驗證期（樣本外）", test)):
        sg, ma, hi = cache[best[0]]
        res = {
            "一次買進": evaluate(closes, ss, lump(closes)),
            "定期定額（每月）": evaluate(closes, ss, dca(closes)),
            "v1 紀律": evaluate(closes, ss, v1(closes, high)),
            "v2 紀律（預設 200 日／0σ／3σ）": evaluate(closes, ss, v2(closes, sigma, ma200, high)),
            "v2 紀律（選出的參數）": evaluate(closes, ss, v2(closes, sg, ma, hi, best[1], best[2])),
        }
        lines += [
            f"## {label}：起點 {points[ss[0]].date}～{points[ss[-1]].date}，{len(ss)} 個視窗",
            "",
            "| 買法 | 平均報酬 | 最差 5% 起點 | 平均最大帳面虧損 | 平均投入 | 報酬/虧損 |",
            "|---|---|---|---|---|---|",
        ]
        for k, r in res.items():
            lines.append(f"| {k} | {r['ret']}% | {r['p5']}% | {r['dd']}% | {r['inv']}% | {r['ratio']} |")
        lines.append("")

    lines += ["## 敏感度（驗證期，v2 全部參數組合）", "", "| 均線 | 門檻位移 | 停利 | 平均報酬 | 平均最大帳面虧損 | 報酬/虧損 |", "|---|---|---|---|---|---|"]
    for (ma_len, shift, trail), _ in grid:
        sg, ma, hi = cache[ma_len]
        r = evaluate(closes, test, v2(closes, sg, ma, hi, shift, trail))
        lines.append(f"| {ma_len} | {shift:+}σ | {trail}σ | {r['ret']}% | {r['dd']}% | {r['ratio']} |")

    out = ROOT / "docs" / "backtest_v2_result.md"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
