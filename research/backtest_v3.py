"""v2 修正版（部位大小＋分批＋200 日均線）回測。研究用，網站不呼叫。

比較時「投入比例」要對齊：同時列出「只買部分的一次買進」，看規則有沒有比單純少買更好。
執行：uv run python research/backtest_v3.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from backtest_v2 import DAYS, ROOT, STEP, dca, evaluate, lump, prep  # noqa: E402

sys.path.insert(0, str(ROOT / "src"))
from gold_research.fetch_macro import _fetch_from_yahoo  # noqa: E402


def partial_lump(frac):
    return lambda d, s, stt, c, u: [("buy", frac)] if d == s else []


def dca_filter(closes, ma, with_exit):
    """每 21 個交易日排一筆 1/12；跌破 200 日均線時暫停（沒投的錢留到下次可投時補上）。
    with_exit：持有中跌破均線就全部賣出，重新站上後的下一個排程日把現金投回去。"""

    def f(d, s, stt, c, u):
        price, m = closes[d], ma[d]
        above = m is not None and price > m
        out = []
        if with_exit and u > 0 and not above:
            out.append(("sell",))
        on_schedule = (d - s) % 21 == 0
        if on_schedule and (d - s) // 21 < 12:
            stt["due"] = stt.get("due", 0.0) + 1 / 12
        if above and on_schedule:
            if with_exit and u == 0 and stt.get("bought"):
                out.append(("buy", 10.0))  # 把現金全部投回（run 會以現金為上限）
                stt["due"] = 0.0
            elif stt.get("due", 0) > 0:
                out.append(("buy", stt["due"]))
                stt["due"] = 0.0
        if any(a[0] == "buy" for a in out):
            stt["bought"] = True
        return out

    return f


def history_stats(points):
    closes = [p.close for p in points]
    peak, mdd = closes[0], 0.0
    for c in closes:
        peak = max(peak, c)
        mdd = min(mdd, c / peak - 1)
    worst12 = min(closes[i + DAYS] / closes[i] - 1 for i in range(len(closes) - DAYS))
    return round(mdd * 100, 1), round(worst12 * 100, 1)


def main():
    points = _fetch_from_yahoo("GC=F", "20y")
    closes = [p.close for p in points]
    starts = list(range(260, len(closes) - DAYS, STEP))
    cut = int(len(starts) * 0.7)
    _, ma, _ = prep(closes, 200)
    mdd, worst12 = history_stats(points)

    lines = [
        "# 部位大小＋分批＋200 日均線 回測",
        "",
        f"資料：GC=F {points[0].date}～{points[-1].date}；12 個月視窗、每 5 個交易日一個起點、每次買賣扣 0.5%。",
        f"部位大小的依據：這 20 年國際金價從高點的最大跌幅 {mdd}%，最差的 12 個月報酬 {worst12}%。",
        "",
    ]
    for label, ss in (("全期", starts), ("前 70%", starts[:cut]), ("後 30%", starts[cut:])):
        rows = {
            "一次買進": evaluate(closes, ss, lump(closes)),
            "定期定額（12 個月）": evaluate(closes, ss, dca(closes)),
            "定期定額＋均線暫停": evaluate(closes, ss, dca_filter(closes, ma, False)),
            "定期定額＋均線暫停＋跌破出場": evaluate(closes, ss, dca_filter(closes, ma, True)),
        }
        for name in ("定期定額（12 個月）", "定期定額＋均線暫停", "定期定額＋均線暫停＋跌破出場"):
            frac = rows[name]["inv"] / 100
            rows[f"對照：一次只買 {round(frac * 100)}%（對齊「{name}」）"] = evaluate(closes, ss, partial_lump(frac))
        lines += [f"## {label}（{len(ss)} 個視窗）", "", "| 買法 | 平均報酬 | 最差 5% 起點 | 平均最大帳面虧損 | 平均投入 |", "|---|---|---|---|---|"]
        for k, r in rows.items():
            lines.append(f"| {k} | {r['ret']}% | {r['p5']}% | {r['dd']}% | {r['inv']}% |")
        lines.append("")

    out = ROOT / "docs" / "backtest_v3_result.md"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
