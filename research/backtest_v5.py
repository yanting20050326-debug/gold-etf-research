"""定案版規則回測：每月定期定額（上限 100%）＋另外預留現金，跌破布林下緣時加碼。研究用，網站不呼叫。

資金：上限 = 1（分 12 個月、每月固定 1/12），另外預留加碼現金 R。總資金 1 + R，報酬以總資金計。
A 定期定額，預留現金不動（沒用到就留著）
B 定案版：收盤跌破布林下緣時加碼 R/3，最多 3 次、兩次至少隔 10 個交易日；沒用到的現金留著
C 對照：加碼次數與同一視窗 B 相同，但日子隨機（每視窗 100 次平均）
D 參考：預留現金也平均併入定期定額（每月 (1+R)/12）
每次買賣扣 0.5%；期末依賣價結算。12 個月視窗、每 5 個交易日一個起點。
執行：uv run python research/backtest_v5.py
"""

from __future__ import annotations

import random
import statistics as st
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from backtest_v2 import COST, ROOT  # noqa: E402
from backtest_v4 import DAYS, GAP, STEP, boll_lower, dca_days, random_days  # noqa: E402

sys.path.insert(0, str(ROOT / "src"))
from gold_research.fetch_macro import _fetch_from_yahoo  # noqa: E402

TRANCHES = 3
LAST_DAY = 11 * 21  # 加碼期限：最後一次定期定額之前
RUNS = 100


def evaluate(closes, s, buys, capital):
    """buys: {日: 金額}；回傳（總資金報酬%、最大帳面虧損%、實際投入比例%）。"""
    e = s + DAYS
    units = spent = 0.0
    worst = 0.0
    for d in range(s, e + 1):
        amt = buys.get(d, 0.0)
        if amt:
            units += amt * (1 - COST) / closes[d]
            spent += amt
        worst = min(worst, (units * closes[d] + capital - spent) / capital - 1)
    final = (units * closes[e] * (1 - COST) + capital - spent) / capital - 1
    return final * 100, worst * 100, spent / capital * 100


def base_dca(s, total):
    return {d: total / 12 for d in dca_days(s)}


def with_topups(s, reserve, days):
    buys = base_dca(s, 1.0)
    for d in days:
        buys[d] = buys.get(d, 0) + reserve / TRANCHES
    return buys


def signal_days(s, below):
    days, last = [], -(10**9)
    for d in range(s, s + LAST_DAY):
        if len(days) == TRANCHES:
            break
        if d - last >= GAP and below(d):
            days.append(d)
            last = d
    return days


def run(closes, starts, reserve, lower, rng):
    below = lambda d: lower[d] is not None and closes[d] < lower[d]  # noqa: E731
    cap = 1 + reserve
    rows = []
    for s in starts:
        a = evaluate(closes, s, base_dca(s, 1.0), cap)
        days = signal_days(s, below)
        b = evaluate(closes, s, with_topups(s, reserve, days), cap)
        cs = [evaluate(closes, s, with_topups(s, reserve, random_days(s, rng, len(days))), cap) for _ in range(RUNS)]
        c = tuple(st.mean(x[i] for x in cs) for i in range(3))
        d = evaluate(closes, s, base_dca(s, cap), cap)
        rows.append((a, b, c, d, len(days)))
    return rows


def table(label, rows, reserve):
    def stat(i):
        R = [r[i] for r in rows]
        fin = sorted(x[0] for x in R)
        return st.mean(fin), fin[max(0, int(len(fin) * 0.05) - 1)], st.mean(x[1] for x in R), st.mean(x[2] for x in R)

    win_c = sum(r[1][0] > r[2][0] for r in rows) / len(rows) * 100
    win_a = sum(r[1][0] > r[0][0] for r in rows) / len(rows) * 100
    trig = st.mean(r[4] for r in rows)
    names = [
        "A 定期定額，預留現金不動",
        "B 定案版：跌破布林下緣用預留現金加碼",
        "C 對照：同次數隨機日子加碼",
        "D 參考：預留現金也平均定期定額",
    ]
    out = [
        f"## {label}：預留現金 = 上限的 {round(reserve * 100)}%（{len(rows)} 個視窗）",
        "",
        "| 組別 | 平均報酬（總資金） | 最差 5% 起點 | 平均最大帳面虧損 | 平均投入比例 |",
        "|---|---|---|---|---|",
    ]
    for i, n in enumerate(names):
        m, p5, dd, inv = stat(i)
        out.append(f"| {n} | {m:.2f}% | {p5:.1f}% | {dd:.1f}% | {inv:.0f}% |")
    out += ["", f"B 報酬勝過 C 的比例：{win_c:.0f}%；B 勝過 A 的比例：{win_a:.0f}%；B 平均觸發加碼 {trig:.1f} 次（最多 3 次）。", ""]
    return out


def main():
    points = _fetch_from_yahoo("GC=F", "20y")
    closes = [p.close for p in points]
    lower = boll_lower(closes)
    starts = list(range(260, len(closes) - DAYS, STEP))
    cut = int(len(starts) * 0.7)
    lines = [
        "# 定案版規則回測：每月定期定額＋預留現金加碼",
        "",
        f"資料：GC=F {points[0].date}～{points[-1].date}；12 個月視窗、每 5 個交易日一個起點；每次買賣扣 0.5%。",
        "上限 = 1 全部每月定期定額；預留現金另計，報酬以「上限＋預留現金」的總資金計算，沒用到的現金以 0% 計。",
        "",
    ]
    for reserve in (0.3, 0.2, 0.5):
        rng = random.Random(20261128)
        rows = run(closes, starts, reserve, lower, rng)
        lines += table("全期", rows, reserve)
        if reserve == 0.3:
            lines += table("前 70%", rows[:cut], reserve)
            lines += table("後 30%", rows[cut:], reserve)
    out = ROOT / "docs" / "backtest_v5_result.md"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
