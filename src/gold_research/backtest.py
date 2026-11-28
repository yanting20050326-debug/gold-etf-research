"""分批紀律的歷史回測：一次買進 vs 定期定額 vs 照紀律分批。

用國際金價近 5 年日線，從很多個起點（滾動視窗）各模擬持有 6 個月與 12 個月，
三種買法都用同一筆預算，統計：平均報酬、勝過一次買進的比例、期間內最差帳面虧損的
平均、平均投入了多少預算。

這是「簡化版」紀律，限制會在網頁上明講：
- 只用回檔門檻（近 30 天高點回檔 3／4／6／9% → 投入 20／20／20／40%），
  沒有納入「趨勢沒壞、出現止跌、重新轉強、跌破前低停止加碼」這些前提。
- 沒有手續費、買賣價差；沒投入的錢以 0% 報酬計。
- 歷史不代表未來，不是預測，也不是投資建議。

分批的目的本來就不是「賺最多」，而是降低買在高點的風險；結果照實呈現，
上漲趨勢中一次買進的平均報酬可能最高，這也會照樣顯示。
"""

from __future__ import annotations

from datetime import date
from statistics import mean

from gold_research.fetch_macro import PricePoint

HIGH_WINDOW = 30
THRESHOLDS = (3.0, 4.0, 6.0, 9.0)  # 近 30 天高點回檔 %
ALLOCATIONS = (0.2, 0.2, 0.2, 0.4)
TRADING_DAYS_PER_MONTH = 21
WINDOW_STEP = 5  # 每隔 5 個交易日換一個起點

STRATEGY_NAMES = {"lump": "一次買進", "dca": "定期定額（每月）", "discipline": "照紀律分批"}


def _simulate(closes: list[float], start: int, end: int, buys: dict[int, float]) -> tuple[float, float, float]:
    """依 {日索引: 投入比例} 買進；回傳（期末報酬 %、期間最差帳面報酬 %、投入比例 %）。預算 = 1。"""
    cash, units, worst = 1.0, 0.0, 0.0
    for d in range(start, end + 1):
        share = buys.get(d, 0.0)
        if share:
            units += share / closes[d]
            cash -= share
        value = units * closes[d] + cash
        worst = min(worst, value - 1.0)
    final = units * closes[end] + cash - 1.0
    return final * 100, worst * 100, (1.0 - cash) * 100


def lump_buys(start: int, end: int) -> dict[int, float]:
    return {start: 1.0}


def dca_buys(start: int, end: int, months: int) -> dict[int, float]:
    share = 1.0 / months
    buys: dict[int, float] = {}
    for m in range(months):
        d = min(start + m * TRADING_DAYS_PER_MONTH, end)
        buys[d] = buys.get(d, 0.0) + share
    return buys


def discipline_buys(closes: list[float], start: int, end: int) -> dict[int, float]:
    """依序：回檔幅度到第 k 個門檻就投入第 k 批（同一天可連續觸發多批）。"""
    buys: dict[int, float] = {}
    next_tranche = 0
    for d in range(start, end + 1):
        if next_tranche >= len(THRESHOLDS):
            break
        high = max(closes[max(0, d - HIGH_WINDOW + 1) : d + 1])
        pullback = (high - closes[d]) / high * 100
        while next_tranche < len(THRESHOLDS) and pullback >= THRESHOLDS[next_tranche]:
            buys[d] = buys.get(d, 0.0) + ALLOCATIONS[next_tranche]
            next_tranche += 1
    return buys


def _mean_return_on_invested(rows: list[tuple[float, float, float]]) -> float | None:
    """只計有投入的視窗；一路上漲時紀律可能從沒投入，這時回 None（網頁顯示「—」）。"""
    values = [final / (invested / 100) for final, _, invested in rows if invested > 0]
    return round(mean(values), 1) if values else None


def run_horizon(closes: list[float], months: int, step: int = WINDOW_STEP) -> dict | None:
    days = months * TRADING_DAYS_PER_MONTH
    first = HIGH_WINDOW  # 起點前至少要有 30 天，才算得出「近 30 天高點」
    starts = list(range(first, len(closes) - days, step))
    if not starts:
        return None
    results: dict[str, list[tuple[float, float, float]]] = {k: [] for k in STRATEGY_NAMES}
    for s in starts:
        e = s + days
        results["lump"].append(_simulate(closes, s, e, lump_buys(s, e)))
        results["dca"].append(_simulate(closes, s, e, dca_buys(s, e, months)))
        results["discipline"].append(_simulate(closes, s, e, discipline_buys(closes, s, e)))

    lump_final = [r[0] for r in results["lump"]]
    strategies = []
    for key, name in STRATEGY_NAMES.items():
        rows = results[key]
        finals = [r[0] for r in rows]
        strategies.append(
            {
                "key": key,
                "name": name,
                "avg_return_pct": round(mean(finals), 1),
                "beat_lump_pct": None if key == "lump" else round(sum(f > l for f, l in zip(finals, lump_final)) / len(finals) * 100),
                "avg_worst_pct": round(mean(r[1] for r in rows), 1),
                "avg_invested_pct": round(mean(r[2] for r in rows)),
                # 只看「真的投入的錢」賺了多少：分批常有部分預算沒投入，用總預算算報酬會低估它。
                "avg_return_on_invested_pct": _mean_return_on_invested(rows),
            }
        )
    return {"months": months, "windows": len(starts), "strategies": strategies}


def run_backtest(points: list[PricePoint], today: date, horizons: tuple[int, ...] = (6, 12)) -> dict | None:
    closes = [p.close for p in points]
    results = [r for r in (run_horizon(closes, m) for m in horizons) if r]
    if not results:
        return None
    return {
        "name": "國際金價（COMEX 期貨）",
        "period": {"from": points[0].date, "to": points[-1].date},
        "horizons": results,
        "notes": [
            "簡化版紀律：只用回檔門檻（近 30 天高點回檔 3／4／6／9% 投入 20／20／20／40%），沒有納入趨勢、止跌、轉強與跌破前低停止加碼等前提。",
            "沒有計手續費與買賣價差；沒投入的錢以 0% 報酬計。",
            "分批的目的是降低買在高點的風險，不是賺最多；上漲趨勢中一次買進的報酬常會比較高。",
            "歷史回測不代表未來，不是預測，也不構成投資建議。",
        ],
        "generated_date": today.isoformat(),
    }
