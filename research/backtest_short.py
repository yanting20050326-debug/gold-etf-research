"""00635U 短線進場條件研究（研究用，網站不呼叫）。

問題：買 00635U 做短線，哪些條件「全部同時達標」時進場，之後的報酬明顯好過隨便一天進場？

做法
- 資料：00635U.TW 日收盤（2015 起，主要結果）；COMEX 黃金 GC=F 20 年（換一份資料再驗一次，防止只是剛好）。
- 候選條件（各自固定門檻，不做細調，避免過度配適）：
    Z  區間位置：收盤低於 20 日均線 1 個標準差以上（(收盤−MA20)/σ20 ≤ −1，布林通道的「1σ 下緣」）
    R  RSI14 ≤ 40（短期跌多）
    T  順勢：收盤在 60 日均線之上（大方向仍向上，只撿回檔）
    S  止跌：今天收紅（收盤 > 昨收）
    M  動能轉強：MACD 柱狀體比昨天高
- 每種組合（1～5 個條件全部達標）都算：
    訊號次數（連續達標視為同一波，隔 5 個交易日以上才算新的一次）、
    之後 5／10／20 個交易日的平均報酬與勝率（扣進出一趟成本 0.385%）、
    以及出場規則版本：漲回 20 日均線就賣、跌 5% 停損、最多抱 20 天。
- 基準：每一天都進場的平均（扣同樣成本）。
執行：uv run python research/backtest_short.py
"""

from __future__ import annotations

import itertools
import statistics as st
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from gold_research.fetch_macro import _fetch_from_yahoo  # noqa: E402
from gold_research.indicators import macd, relative_strength_index, simple_moving_average  # noqa: E402

COST = 0.385  # 手續費 0.1425%×2 + 證交稅 0.1%
GAP = 5
HORIZONS = (5, 10, 20)
OUT = ROOT / "docs" / "short_term_conditions_result.md"


def closes_of(symbol: str, range_: str) -> list[float]:
    by_day = {p.date: p.close for p in _fetch_from_yahoo(symbol, range_) if p.close}
    return [by_day[d] for d in sorted(by_day)]


def features(c: list[float]) -> dict[str, list]:
    n = len(c)
    ma20 = simple_moving_average(c, 20)
    ma60 = simple_moving_average(c, 60)
    rsi = relative_strength_index(c, 14)
    hist = macd(c)["histogram"]
    sd = [None] * n
    for i in range(19, n):
        sd[i] = st.pstdev(c[i - 19 : i + 1])
    z = [None if ma20[i] is None or not sd[i] else (c[i] - ma20[i]) / sd[i] for i in range(n)]
    return {"ma20": ma20, "ma60": ma60, "rsi": rsi, "hist": hist, "z": z}


def conditions(c, f):
    return {
        "Z": lambda i: f["z"][i] <= -1,
        "R": lambda i: f["rsi"][i] <= 40,
        "T": lambda i: c[i] > f["ma60"][i],
        "S": lambda i: c[i] > c[i - 1],
        "M": lambda i: f["hist"][i] > f["hist"][i - 1],
    }


def ready(f, i):
    return all(f[k][i] is not None for k in ("ma20", "ma60", "rsi", "z", "hist")) and f["hist"][i - 1] is not None


def exit_trade(c, f, i):
    """漲回 20 日均線就賣、跌 5% 停損、最多抱 20 天。回傳（扣成本報酬 %, 持有天數）。"""
    entry = c[i]
    for d in range(i + 1, min(i + 21, len(c))):
        if c[d] <= entry * 0.95 or c[d] >= f["ma20"][d]:
            return (c[d] / entry - 1) * 100 - COST, d - i
    d = min(i + 20, len(c) - 1)
    return (c[d] / entry - 1) * 100 - COST, d - i


def stats(c, f, days):
    out = {"n": len(days)}
    for h in HORIZONS:
        r = [(c[i + h] / c[i] - 1) * 100 - COST for i in days if i + h < len(c)]
        out[h] = (st.mean(r), sum(x > 0 for x in r) / len(r) * 100) if r else (None, None)
    ex = [exit_trade(c, f, i) for i in days if i + 1 < len(c)]
    out["exit"] = (st.mean(x[0] for x in ex), sum(x[0] > 0 for x in ex) / len(ex) * 100, st.mean(x[1] for x in ex)) if ex else (None, None, None)
    return out


def signal_days(c, f, keys, conds):
    days, last = [], -(10**9)
    for i in range(61, len(c)):
        if ready(f, i) and all(conds[k](i) for k in keys):
            if i - last >= GAP:
                days.append(i)
            last = i  # 連續達標視為同一波
    return days


def table(name, c):
    f = features(c)
    conds = conditions(c, f)
    base_days = [i for i in range(61, len(c)) if ready(f, i)]
    rows = [("（基準：每天都進場）", stats(c, f, base_days))]
    for k in range(1, 6):
        for keys in itertools.combinations("ZRTSM", k):
            rows.append(("+".join(keys), stats(c, f, signal_days(c, f, keys, conds))))
    lines = [f"### {name}（{len(c)} 個交易日）", "",
             "| 條件 | 次數 | 5日 平均/勝率 | 10日 平均/勝率 | 20日 平均/勝率 | 出場規則 平均/勝率/天數 |",
             "|---|---:|---:|---:|---:|---:|"]

    def fmt(t):
        return "—" if t[0] is None else f"{t[0]:+.2f}% / {t[1]:.0f}%"

    for label, s in rows:
        e = s["exit"]
        ex = "—" if e[0] is None else f"{e[0]:+.2f}% / {e[1]:.0f}% / {e[2]:.1f}"
        lines.append(f"| {label} | {s['n']} | {fmt(s[5])} | {fmt(s[10])} | {fmt(s[20])} | {ex} |")
    return lines


def main():
    etf = closes_of("00635U.TW", "10y")
    gold = closes_of("GC=F", "20y")
    lines = ["# 00635U 短線進場條件回測", "", "成本：每筆扣 0.385%。條件代號見 research/backtest_short.py。", ""]
    lines += table("00635U", etf) + [""] + table("COMEX 黃金 GC=F（驗證）", gold)
    OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
