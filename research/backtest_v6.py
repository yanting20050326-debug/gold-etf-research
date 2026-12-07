"""加碼條件改用「綜合冷熱分數」＋次數不限的回測（研究用，網站不呼叫）。

資金：上限 = 1 全部每月定期定額（12 個月），另外預留現金 R = 0.3。
加碼：每次加碼金額 = R / 6（客戶自訂金額的代表值），次數不限，兩次至少隔 10 個交易日，直到預留現金用完；
沒用到的現金留著。報酬以總資金（1 + R）計。
比較條件：綜合冷熱分數 ≥ 60／65／70（與網站同一套算法：RSI14、布林、MA20、MACD 平均）、
跌破布林下緣，以及「同次數隨機日子」（每視窗 100 次平均）、預留現金也平均定期定額。
執行：uv run python research/backtest_v6.py
"""

from __future__ import annotations

import random
import statistics as st
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from backtest_v2 import ROOT  # noqa: E402
from backtest_v4 import DAYS, GAP, STEP, dca_days  # noqa: E402
from backtest_v5 import evaluate  # noqa: E402

sys.path.insert(0, str(ROOT / "src"))
from gold_research.fetch_macro import _fetch_from_yahoo  # noqa: E402
from gold_research.indicators import (  # noqa: E402
    bollinger_bands,
    macd,
    relative_strength_index,
    simple_moving_average,
    technical_score,
)

RESERVE = 0.3
EACH = RESERVE / 6
MAX_TIMES = round(RESERVE / EACH)
LAST_DAY = 11 * 21
RUNS = 100


def composite_series(closes):
    sma20 = simple_moving_average(closes, 20)
    rsi = relative_strength_index(closes, 14)
    bands = bollinger_bands(closes, 20, 2.0)
    m = macd(closes)["macd"]
    out = []
    for i, c in enumerate(closes):
        ts = technical_score(c, sma20[i], rsi[i], {"upper": bands["upper"][i], "lower": bands["lower"][i]}, m[i])
        out.append(ts["composite"] if ts and len(ts["scores"]) == 4 else None)
    return out, bands["lower"]


def signal_days(s, cond):
    days, last = [], -(10**9)
    for d in range(s, s + LAST_DAY):
        if len(days) == MAX_TIMES:
            break
        if d - last >= GAP and cond(d):
            days.append(d)
            last = d
    return days


def random_days(s, rng, k):
    if k == 0:
        return []
    while True:
        days = sorted(rng.sample(range(s, s + LAST_DAY), k))
        if all(b - a >= GAP for a, b in zip(days, days[1:])):
            return days


def plan(s, days):
    buys = {d: 1.0 / 12 for d in dca_days(s)}
    for d in days:
        buys[d] = buys.get(d, 0) + EACH
    return buys


def main():
    points = _fetch_from_yahoo("GC=F", "20y")
    closes = [p.close for p in points]
    comp, lower = composite_series(closes)
    conds = {
        "綜合冷熱分數 ≥ 60": lambda d: comp[d] is not None and comp[d] >= 60,
        "綜合冷熱分數 ≥ 65（網站「偏冷」門檻）": lambda d: comp[d] is not None and comp[d] >= 65,
        "綜合冷熱分數 ≥ 70": lambda d: comp[d] is not None and comp[d] >= 70,
        "跌破布林下緣（目前網站做法）": lambda d: lower[d] is not None and closes[d] < lower[d],
    }
    starts = list(range(260, len(closes) - DAYS, STEP))
    cut = int(len(starts) * 0.7)
    cap = 1 + RESERVE
    rng = random.Random(20261207)

    base = [evaluate(closes, s, plan(s, []), cap) for s in starts]
    dca_all = [evaluate(closes, s, {d: cap / 12 for d in dca_days(s)}, cap) for s in starts]
    results = {}
    for name, cond in conds.items():
        b_rows, c_rows, counts = [], [], []
        for s in starts:
            days = signal_days(s, cond)
            counts.append(len(days))
            b_rows.append(evaluate(closes, s, plan(s, days), cap))
            cs = [evaluate(closes, s, plan(s, random_days(s, rng, len(days))), cap)[0] for _ in range(RUNS)]
            c_rows.append(st.mean(cs))
        results[name] = (b_rows, c_rows, counts)

    def section(label, idx):
        out = [
            f"## {label}（{len(idx)} 個視窗）",
            "",
            "| 加碼條件 | 平均報酬（總資金） | 同次數隨機日子 | 贏過隨機的比例 | 平均加碼次數 | 預留現金用掉 |",
            "|---|---|---|---|---|---|",
        ]
        for name, (b, c, n) in results.items():
            bm = st.mean(b[i][0] for i in idx)
            cm = st.mean(c[i] for i in idx)
            win = sum(b[i][0] > c[i] for i in idx) / len(idx) * 100
            times = st.mean(n[i] for i in idx)
            out.append(f"| {name} | {bm:.2f}% | {cm:.2f}% | {win:.0f}% | {times:.1f} | {times / MAX_TIMES * 100:.0f}% |")
        out.append(f"| （參考）只做定期定額，預留現金不動 | {st.mean(base[i][0] for i in idx):.2f}% | — | — | 0 | 0% |")
        out.append(f"| （參考）預留現金也平均定期定額 | {st.mean(dca_all[i][0] for i in idx):.2f}% | — | — | — | 100% |")
        return out + [""]

    lines = [
        "# 加碼條件改用綜合冷熱分數＋次數不限 回測",
        "",
        f"資料：GC=F {points[0].date}～{points[-1].date}；12 個月視窗、每 5 個交易日一個起點；每次買賣扣 0.5%。",
        f"上限 = 1 全部每月定期定額；另外預留現金 {RESERVE}，每次加碼 {EACH:.3f}（最多加 {MAX_TIMES} 次就用完），兩次至少隔 10 個交易日；報酬以總資金計。",
        "",
    ]
    lines += section("全期", range(len(starts)))
    lines += section("前 70%", range(cut))
    lines += section("後 30%", range(cut, len(starts)))
    out = ROOT / "docs" / "backtest_v6_result.md"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
