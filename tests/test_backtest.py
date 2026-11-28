from datetime import date

import pytest

from gold_research.backtest import (
    _simulate,
    dca_buys,
    discipline_buys,
    lump_buys,
    run_backtest,
    run_horizon,
)
from gold_research.fetch_macro import PricePoint


def test_simulate_tracks_final_return_worst_drawdown_and_invested_share():
    closes = [100, 80, 120]
    final, worst, invested = _simulate(closes, 0, 2, {0: 1.0})
    assert final == pytest.approx(20.0)
    assert worst == pytest.approx(-20.0)
    assert invested == pytest.approx(100.0)
    # 只投一半：沒投入的錢以 0% 計
    final, worst, invested = _simulate(closes, 0, 2, {0: 0.5})
    assert final == pytest.approx(10.0)
    assert invested == pytest.approx(50.0)


def test_lump_and_dca_buy_schedules():
    assert lump_buys(5, 50) == {5: 1.0}
    buys = dca_buys(0, 130, 6)
    assert sorted(buys) == [0, 21, 42, 63, 84, 105]
    assert sum(buys.values()) == pytest.approx(1.0)


def test_discipline_buys_each_tranche_once_at_its_pullback_threshold():
    # 前 30 天都在 100，接著跌到 97（3%）、96（4%）、94（6%）、91（9%）
    closes = [100.0] * 30 + [97.0, 96.0, 94.0, 91.0, 90.0]
    buys = discipline_buys(closes, 30, 34)
    assert buys == {30: pytest.approx(0.2), 31: pytest.approx(0.2), 32: pytest.approx(0.2), 33: pytest.approx(0.4)}


def test_discipline_can_trigger_several_tranches_on_one_big_drop_and_never_exceeds_budget():
    closes = [100.0] * 30 + [90.0] + [85.0] * 5
    buys = discipline_buys(closes, 30, 35)
    assert buys == {30: pytest.approx(1.0)}


def test_steady_uptrend_lump_sum_wins_and_discipline_stays_mostly_in_cash():
    closes = [100.0 * (1.001**i) for i in range(400)]
    h = run_horizon(closes, 6)
    by_key = {s["key"]: s for s in h["strategies"]}
    assert by_key["lump"]["avg_return_pct"] > by_key["discipline"]["avg_return_pct"]
    assert by_key["discipline"]["avg_invested_pct"] == 0  # 一路漲，從未回檔 3%
    assert by_key["discipline"]["beat_lump_pct"] == 0
    assert by_key["lump"]["beat_lump_pct"] is None
    assert by_key["discipline"]["avg_return_on_invested_pct"] is None  # 從沒投入就沒有這個數字


def test_falling_market_discipline_loses_less_than_lump_sum():
    closes = [100.0] * 40 + [100.0 * (0.997**i) for i in range(1, 300)]
    h = run_horizon(closes, 6)
    by_key = {s["key"]: s for s in h["strategies"]}
    assert by_key["discipline"]["avg_worst_pct"] > by_key["lump"]["avg_worst_pct"]
    assert by_key["discipline"]["avg_return_pct"] > by_key["lump"]["avg_return_pct"]


def test_run_backtest_reports_period_horizons_and_honest_notes():
    points = [PricePoint(date=f"2021-01-{(i % 28) + 1:02d}", close=100.0 + (i % 17)) for i in range(400)]
    result = run_backtest(points, date(2026, 11, 28))
    assert [h["months"] for h in result["horizons"]] == [6, 12]
    assert result["generated_date"] == "2026-11-28"
    notes = " ".join(result["notes"])
    assert "簡化版" in notes and "不代表未來" in notes and "不構成投資建議" in notes
    assert all("avg_return_on_invested_pct" in s for s in result["horizons"][0]["strategies"])


def test_run_backtest_returns_none_when_history_is_too_short():
    points = [PricePoint(date="2026-01-01", close=100.0)] * 50
    assert run_backtest(points, date(2026, 11, 28)) is None
