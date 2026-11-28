"""定期定額＋技術加碼 回測（研究用，網站不呼叫）。

A 基準：預算 100% 分 12 個月定期定額。
B 構想：70% 定期定額；30% 加碼預算分 3 次（每次 10%），技術條件成立時加碼，
        兩次加碼至少隔 10 個交易日；第 12 個月還沒用完的加碼預算全部投入（投入金額與 A 相同）。
C 對照：同 B，但加碼日子隨機挑（同樣的間隔與期限），每個視窗重複 RUNS 次取平均。
技術條件事先定好：(1) 回檔 ≥ 1.5σ（σ＝20 日報酬標準差×√20）(2) RSI14 < 30 (3) 收盤跌破布林下緣（20 日、2 倍標準差）。
每次買賣扣 0.5%；期末依賣價結算。12 個月＝252 個交易日，每 5 個交易日一個起點。
執行：uv run python research/backtest_v4.py
"""

from __future__ import annotations

import random
import statistics as st
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from backtest_v2 import COST, ROOT, prep  # noqa: E402

sys.path.insert(0, str(ROOT / "src"))
from gold_research.fetch_macro import _fetch_from_yahoo  # noqa: E402

DAYS = 252
STEP = 5
DCA_SHARE = 0.7
EXTRA_TRANCHES = 3
EXTRA_EACH = 0.1
GAP = 10
LAST_DCA = 11 * 21  # 第 12 次定期定額的日子（相對起點）
RUNS = 100


def rsi14(closes):
    out = [None] * len(closes)
    gains = losses = 0.0
    for i in range(1, len(closes)):
        ch = closes[i] - closes[i - 1]
        g, l = max(ch, 0), max(-ch, 0)
        if i <= 14:
            gains += g
            losses += l
            if i == 14:
                gains /= 14
                losses /= 14
                out[i] = 100 - 100 / (1 + gains / losses) if losses else 100
        else:
            gains = (gains * 13 + g) / 14
            losses = (losses * 13 + l) / 14
            out[i] = 100 - 100 / (1 + gains / losses) if losses else 100
    return out


def boll_lower(closes, n=20, k=2.0):
    out = [None] * len(closes)
    for i in range(n - 1, len(closes)):
        w = closes[i - n + 1 : i + 1]
        out[i] = st.mean(w) - k * st.pstdev(w)
    return out


def evaluate(closes, s, buys):
    """buys: {日: 金額}；回傳（報酬%、平均成本/起點價、最差帳面%）。"""
    e = s + DAYS
    units = spent = 0.0
    worst = 0.0
    for d in range(s, e + 1):
        amt = buys.get(d, 0.0)
        if amt:
            units += amt * (1 - COST) / closes[d]
            spent += amt
        worst = min(worst, units * closes[d] + (1 - spent) - 1)
    final = units * closes[e] * (1 - COST) + (1 - spent) - 1
    avg_cost = spent / (units / (1 - COST)) / closes[s]
    return final * 100, avg_cost, worst * 100


def dca_days(s):
    return [s + 21 * k for k in range(12)]


def plan_a(s):
    return {d: 1 / 12 for d in dca_days(s)}


def plan_with_extra(s, extra_days):
    buys = {d: DCA_SHARE / 12 for d in dca_days(s)}
    for d in extra_days:
        buys[d] = buys.get(d, 0) + EXTRA_EACH
    if len(extra_days) < EXTRA_TRANCHES:
        last = s + LAST_DCA
        buys[last] = buys.get(last, 0) + EXTRA_EACH * (EXTRA_TRANCHES - len(extra_days))
    return buys


def signal_days(s, signal):
    days, last = [], -10**9
    for d in range(s, s + LAST_DCA):
        if len(days) == EXTRA_TRANCHES:
            break
        if d - last >= GAP and signal(d):
            days.append(d)
            last = d
    return days


def random_days(s, rng, k):
    """隨機挑 k 天（間隔 ≥ GAP）；k 與該視窗 B 實際觸發次數相同，才是公平對照。"""
    if k == 0:
        return []
    while True:
        days = sorted(rng.sample(range(s, s + LAST_DCA), k))
        if all(b - a >= GAP for a, b in zip(days, days[1:])):
            return days


def main():
    points = _fetch_from_yahoo("GC=F", "20y")
    closes = [p.close for p in points]
    sigma, _, high = prep(closes, 200)
    rsi = rsi14(closes)
    lower = boll_lower(closes)
    signals = {
        "回檔 ≥ 1.5σ": lambda d: sigma[d] is not None and (high[d] - closes[d]) / high[d] >= 1.5 * sigma[d],
        "RSI14 < 30": lambda d: rsi[d] is not None and rsi[d] < 30,
        "跌破布林下緣": lambda d: lower[d] is not None and closes[d] < lower[d],
    }
    starts = list(range(260, len(closes) - DAYS, STEP))
    cut = int(len(starts) * 0.7)
    rng = random.Random(20261128)

    rows = []  # (A, {name: (B, C)})
    for s in starts:
        a = evaluate(closes, s, plan_a(s))
        per = {}
        for name, sig in signals.items():
            days = signal_days(s, sig)
            b = (*evaluate(closes, s, plan_with_extra(s, days)), len(days))
            cs = [evaluate(closes, s, plan_with_extra(s, random_days(s, rng, len(days)))) for _ in range(RUNS)]
            c = tuple(st.mean(x[i] for x in cs) for i in range(3))
            per[name] = (b, c)
        rows.append((a, per))

    def stats(R, A):
        fin = sorted(x[0] for x in R)
        return (
            st.mean(fin),
            fin[max(0, int(len(fin) * 0.05) - 1)],
            st.mean(x[1] / a[1] - 1 for x, a in zip(R, A)) * 100,
            st.mean(x[2] for x in R),
        )

    def table(label, sel):
        A = [r[0] for r in sel]
        out = [
            f"## {label}（{len(sel)} 個視窗）",
            "",
            "| 組別 | 平均報酬 | 最差 5% 起點 | 平均成本 vs A | 平均最大帳面虧損 | 報酬勝過 C 的比例 | 平均觸發加碼次數 |",
            "|---|---|---|---|---|---|---|",
        ]
        r = stats(A, A)
        out.append(f"| A 全部定期定額 | {r[0]:.2f}% | {r[1]:.1f}% | — | {r[3]:.1f}% | — | — |")
        for name in signals:
            B = [x[1][name][0] for x in sel]
            C = [x[1][name][1] for x in sel]
            rb, rc = stats(B, A), stats(C, A)
            win = sum(b[0] > c[0] for b, c in zip(B, C)) / len(B) * 100
            trig = st.mean(b[3] for b in B)
            out.append(f"| B 70%定期定額＋{name}加碼 | {rb[0]:.2f}% | {rb[1]:.1f}% | {rb[2]:+.2f}% | {rb[3]:.1f}% | {win:.0f}% | {trig:.1f} |")
            out.append(f"| C 對照：同次數隨機加碼 | {rc[0]:.2f}% | {rc[1]:.1f}% | {rc[2]:+.2f}% | {rc[3]:.1f}% | — | {trig:.1f} |")
        return out + [""]

    lines = [
        "# 定期定額＋技術加碼 回測",
        "",
        f"資料：GC=F {points[0].date}～{points[-1].date}；12 個月視窗、每 5 個交易日一個起點；每次買賣扣 0.5%。",
        "A、B、C 最終投入金額相同（沒用完的加碼預算在第 12 個月補投）。C 的加碼次數與同一視窗 B 實際觸發的次數相同，只是日子隨機（每視窗 100 次平均）。",
        "平均成本以起點價為基準，「vs A」負值代表比全部定期定額便宜。",
        "",
    ]
    lines += table("全期", rows)
    lines += table("前 70%", rows[:cut])
    lines += table("後 30%", rows[cut:])
    out = ROOT / "docs" / "backtest_v4_result.md"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
