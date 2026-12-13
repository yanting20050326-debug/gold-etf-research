"""三個可買標的的最壞跌幅估算（研究用，網站不呼叫）。

做法：國際金價 GC=F 的 2006 年後日線，依標的特性換算：
- 台企銀黃金存摺：直接用國際金價。
- 00635U、00708L：每日漲跌 × 槓桿倍數，再扣掉每年落後幅度（管理費、換月成本等）。
  落後幅度＝ETF 上市以來實際報酬與「每日 1 倍／2 倍」模擬的差距；一般用平均，較差情況用滾動一年第 90 百分位。
台股收盤早於 COMEX 收盤，所以台股當天對應前一個 COMEX 收盤。
執行：uv run python research/risk_by_target.py
"""

from __future__ import annotations

import math
import statistics as st
import sys
from bisect import bisect_left
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from gold_research.fetch_macro import _fetch_from_yahoo  # noqa: E402

YEAR = 252
OUT = ROOT / "docs" / "risk_by_target_result.md"


def fetch(symbol: str) -> list[tuple[str, float]]:
    by_day = {p.date: p.close for p in _fetch_from_yahoo(symbol, "25y")}
    return sorted((d, c) for d, c in by_day.items() if d >= "2006-01-01")


def simulate(closes: list[float], leverage: float, cost: float) -> list[float]:
    out = [1.0]
    for prev, cur in zip(closes, closes[1:]):
        out.append(out[-1] * (1 + leverage * (cur / prev - 1) - cost / YEAR))
    return out


def worst(values: list[float]) -> tuple[float, float]:
    year = min(b / a - 1 for a, b in zip(values, values[YEAR:]))
    peak, drawdown = values[0], 0.0
    for v in values:
        peak = max(peak, v)
        drawdown = min(drawdown, v / peak - 1)
    return -year * 100, -drawdown * 100


def shortfall(etf: list[tuple[str, float]], days: list[str], sim: list[float]) -> tuple[float, float]:
    """回傳（平均每年落後, 滾動一年落後的第 90 百分位），對數報酬。"""
    gap = [(d, math.log(c / sim[bisect_left(days, d) - 1])) for d, c in etf]
    years = (date.fromisoformat(gap[-1][0]) - date.fromisoformat(gap[0][0])).days / 365.25
    rolling = [a[1] - b[1] for a, b in zip(gap, gap[245:])]
    return (gap[0][1] - gap[-1][1]) / years, st.quantiles(rolling, n=10)[-1]


def main() -> None:
    gold = fetch("GC=F")
    days, closes = [d for d, _ in gold], [c for _, c in gold]
    y1, mdd = worst(closes)
    rows = [f"| 台企銀黃金存摺 | 國際金價 | — | {y1:.1f}% | {mdd:.1f}% |"]
    for name, symbol, leverage in (("00635U", "00635U.TW", 1), ("00708L", "00708L.TW", 2)):
        mean, bad = shortfall(fetch(symbol), days, simulate(closes, leverage, 0))
        for label, cost in (("不含成本", 0.0), ("平均落後", mean), ("較差的一年（第 90 百分位）", bad)):
            y1, mdd = worst(simulate(closes, leverage, cost))
            rows.append(f"| {name} | {label} | {cost * 100:.1f}% | {y1:.1f}% | {mdd:.1f}% |")
    text = "\n".join(
        [
            "# 三個標的的最壞跌幅估算",
            "",
            f"資料：GC=F {days[0]}～{days[-1]}；ETF 為上市以來日線。由 `research/risk_by_target.py` 產生。",
            "",
            "| 標的 | 情況 | 每年落後 | 一年最壞 | 最大跌幅 |",
            "|---|---|---|---|---|",
            *rows,
            "",
            "網站採用：存摺 29.1%／44.4%、00635U 32%／54%、00708L 60%／88.8%。",
            "",
            "限制：ETF 兩列是推算，不是真實發生過的跌幅；假設未來的落後幅度與上市以來相近。"
            "存摺未計匯率與買賣價差，也沒有用台企銀歷史牌價驗證。",
            "",
        ]
    )
    OUT.write_text(text, encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
