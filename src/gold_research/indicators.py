"""黃金相關研究站的技術指標純函式。

所有函式輸入一串照時間順序排列的收盤價，回傳跟輸入等長的序列；
資料不足以計算的位置一律填 None，不做外插或假設。
"""

from __future__ import annotations


def simple_moving_average(closes: list[float], window: int) -> list[float | None]:
    result: list[float | None] = [None] * len(closes)
    for i in range(window - 1, len(closes)):
        result[i] = sum(closes[i - window + 1 : i + 1]) / window
    return result


def exponential_moving_average(closes: list[float], window: int) -> list[float | None]:
    result: list[float | None] = [None] * len(closes)
    if len(closes) < window:
        return result
    multiplier = 2 / (window + 1)
    seed = sum(closes[:window]) / window
    result[window - 1] = seed
    prev = seed
    for i in range(window, len(closes)):
        prev = (closes[i] - prev) * multiplier + prev
        result[i] = prev
    return result


def relative_strength_index(
    closes: list[float], window: int = 14
) -> list[float | None]:
    result: list[float | None] = [None] * len(closes)
    if len(closes) <= window:
        return result
    gains = [0.0] * len(closes)
    losses = [0.0] * len(closes)
    for i in range(1, len(closes)):
        change = closes[i] - closes[i - 1]
        gains[i] = max(change, 0.0)
        losses[i] = max(-change, 0.0)
    avg_gain = sum(gains[1 : window + 1]) / window
    avg_loss = sum(losses[1 : window + 1]) / window
    result[window] = _rsi_from_averages(avg_gain, avg_loss)
    for i in range(window + 1, len(closes)):
        avg_gain = (avg_gain * (window - 1) + gains[i]) / window
        avg_loss = (avg_loss * (window - 1) + losses[i]) / window
        result[i] = _rsi_from_averages(avg_gain, avg_loss)
    return result


def _rsi_from_averages(avg_gain: float, avg_loss: float) -> float:
    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return 100 - (100 / (1 + rs))


def bollinger_bands(
    closes: list[float], window: int = 20, num_std: float = 2.0
) -> dict[str, list[float | None]]:
    middle = simple_moving_average(closes, window)
    upper: list[float | None] = [None] * len(closes)
    lower: list[float | None] = [None] * len(closes)
    for i in range(window - 1, len(closes)):
        segment = closes[i - window + 1 : i + 1]
        mean = middle[i]
        variance = sum((x - mean) ** 2 for x in segment) / window
        std = variance**0.5
        upper[i] = mean + num_std * std
        lower[i] = mean - num_std * std
    return {"upper": upper, "middle": middle, "lower": lower}


def macd(
    closes: list[float], fast: int = 12, slow: int = 26, signal: int = 9
) -> dict[str, list[float | None]]:
    ema_fast = exponential_moving_average(closes, fast)
    ema_slow = exponential_moving_average(closes, slow)
    macd_line: list[float | None] = [
        None if a is None or b is None else a - b for a, b in zip(ema_fast, ema_slow)
    ]
    macd_values = [v for v in macd_line if v is not None]
    signal_start = len(closes) - len(macd_values)
    signal_ema = exponential_moving_average(macd_values, signal)
    signal_line: list[float | None] = [None] * len(closes)
    for offset, value in enumerate(signal_ema):
        signal_line[signal_start + offset] = value
    histogram: list[float | None] = [
        None if a is None or b is None else a - b
        for a, b in zip(macd_line, signal_line)
    ]
    return {"macd": macd_line, "signal": signal_line, "histogram": histogram}


def _stdev(values: list[float]) -> float:
    mean = sum(values) / len(values)
    variance = sum((v - mean) ** 2 for v in values) / len(values)
    return variance**0.5


def volatility_squeeze(
    closes: list[float], short_window: int = 5, long_window: int = 20
) -> dict[str, float | bool | None]:
    """短期／長期波動度比值。比值明顯偏低代表近期盤整壓縮，常是變盤前兆（不代表方向）。"""
    if len(closes) <= long_window:
        return {
            "short_vol": None,
            "long_vol": None,
            "ratio": None,
            "is_compressed": False,
        }
    returns = [
        (closes[i] - closes[i - 1]) / closes[i - 1] for i in range(1, len(closes))
    ]
    short_vol = _stdev(returns[-short_window:])
    long_vol = _stdev(returns[-long_window:])
    ratio = None if long_vol == 0 else short_vol / long_vol
    is_compressed = ratio is not None and ratio < 0.5
    return {
        "short_vol": short_vol,
        "long_vol": long_vol,
        "ratio": ratio,
        "is_compressed": is_compressed,
    }


def relative_position(
    closes: list[float], window: int = 30
) -> dict[str, float | str] | None:
    """今天收盤價在近 window 天最高最低區間中的相對位置（0~1）與白話標籤。"""
    if len(closes) < window:
        return None
    segment = closes[-window:]
    lowest = min(segment)
    highest = max(segment)
    position = 0.5 if highest == lowest else (closes[-1] - lowest) / (highest - lowest)
    if position < 0.2:
        label = "相對低點區"
    elif position > 0.8:
        label = "相對高點區"
    else:
        label = "區間中段"
    return {"position": position, "label": label}


# 只描述「目前對照紀律落在哪一格、紀律還要求什麼」，不用「建議、可加碼、進場」這類指示語氣：
# 紀律是使用者自己的參考規則，要不要買由使用者決定（金融法規上避免被視為投資建議）。
_STAGE_HINTS = {
    "觀察區（尚未回檔到位）": "回檔幅度還沒到紀律的第一筆門檻",
    "第一筆 20%": "回檔已到紀律的第一筆門檻（紀律配置 20%）",
    "加碼 20%（前提：趨勢沒壞）": "回檔已到紀律的加碼門檻；紀律另要求趨勢沒壞",
    "加碼 20%（前提：出現止跌）": "回檔已到紀律的加碼門檻；紀律另要求先出現止跌",
    "最後 40%（等重新轉強）": "回檔已到紀律的最後一批門檻；紀律要求等重新轉強，避免無限攤平",
}


def pullback_stage(
    closes: list[float], window: int = 30, threshold_scale: float = 1.0
) -> dict[str, float | str] | None:
    """近 window 天高點以來的回檔幅度，對照分批進場紀律標出目前處於哪個階段。

    threshold_scale 讓槓桿標的可以套用等比例放大的門檻（例如 2 倍槓桿 ETF
    用 threshold_scale=2.0），因為同樣的現貨漲跌幅度，槓桿標的的回檔百分比
    大約會是現貨的對應倍數，用同一組門檻會太早觸發全部分批。
    """
    if len(closes) < window:
        return None
    segment = closes[-window:]
    recent_high = max(segment)
    current = closes[-1]
    pullback_pct = (
        0.0 if recent_high == 0 else (recent_high - current) / recent_high * 100
    )
    t1, t2, t3, t4 = (
        3 * threshold_scale,
        4 * threshold_scale,
        6 * threshold_scale,
        9 * threshold_scale,
    )
    if pullback_pct < t1:
        stage = "觀察區（尚未回檔到位）"
    elif pullback_pct < t2:
        stage = "第一筆 20%"
    elif pullback_pct < t3:
        stage = "加碼 20%（前提：趨勢沒壞）"
    elif pullback_pct < t4:
        stage = "加碼 20%（前提：出現止跌）"
    else:
        stage = "最後 40%（等重新轉強）"
    return {
        "recent_high": recent_high,
        "pullback_pct": pullback_pct,
        "stage": stage,
        "hint": _STAGE_HINTS[stage],
    }


def dynamic_swing_span(
    closes: list[float],
    base_span: int = 3,
    min_span: int = 2,
    max_span: int = 6,
    short_window: int = 5,
    long_window: int = 20,
) -> int:
    """依近期波動率（相對於較長期基準）調整判斷局部低點要看前後幾天。

    行情變溫和時，固定天數的比較窗格容易「跨過」中間比較淺的短暫回檔，
    誤選到更早、更深但比較不相關的舊低點；行情變劇烈時，太窄的窗格又
    容易把正常的單日雜訊誤判成起漲點。用既有的 volatility_squeeze
    比值（近期波動 / 長期波動）等比例縮放天數，資料不足算不出比值時
    直接用 base_span。
    """
    vs = volatility_squeeze(closes, short_window, long_window)
    if vs["ratio"] is None:
        return base_span
    span = round(base_span * vs["ratio"])
    return max(min_span, min(max_span, span))


def prior_swing_low(
    closes: list[float], window: int = 30, swing_span: int | None = None
) -> dict[str, float | int] | None:
    """找目前仍然有效（之後沒有任何收盤價跌破過）的最近一次局部低點。

    這是判斷「跌破重要前低」紀律用的參考點。局部低點定義：前後 swing_span
    天都不比它低。從最新一天往回找，候選低點只要之後曾經被更低的收盤價
    跌破過就跳過、繼續往更早找，直到找到一個至今都還沒被跌破的低點為止；
    搜尋範圍不額外用 window 天數限制——真正還沒破的支撐，就算是剛好落在
    window 天之外，本身仍然是有意義的參考價（硬性砍掉 30 天外的資料，
    反而會在「近期反覆創新低」時找不到任何有效低點、錯誤回報資料不足）。

    這樣設計是刻意的：舊版只找「近期高點之前」的低點，一旦價格創高後又
    跌破那個舊低點，畫面會一直顯示一個早就失效的支撐價，「跌破這裡代表
    轉弱」這句話也就跟著失真。現在只要真的跌破，下次執行就會自動換成
    更新、還沒破的低點——回傳的 days_ago 因此是「距離今天幾個交易日」，
    不是距離某個特定高點的天數。

    window 只用來把關「資料量夠不夠開始計算」，跟原本的行為一致。找不到
    符合條件的低點（例如整段區間一路上漲、或反覆創新低沒有守住任何一個
    低點）時回傳 None。swing_span 沒指定時，依 dynamic_swing_span() 依
    當下波動率自動調整。
    """
    if len(closes) < window:
        return None
    if swing_span is None:
        swing_span = dynamic_swing_span(closes)
    n = len(closes)
    for i in range(n - 1 - swing_span, swing_span - 1, -1):
        left = closes[i - swing_span : i]
        right = closes[i + 1 : i + 1 + swing_span]
        if len(left) < swing_span or len(right) < swing_span:
            continue
        if not (closes[i] <= min(left) and closes[i] <= min(right)):
            continue
        if any(c < closes[i] for c in closes[i + 1 :]):
            continue  # 之後出現過更低的收盤價，這個低點已經失效
        return {"price": closes[i], "days_ago": n - 1 - i}
    return None


def has_broken_swing_low(
    closes: list[float], window: int = 30, swing_span: int | None = None
) -> bool:
    """過去有過局部低點，但之後全都被跌破了（價格正處於創新低的狀態）。

    prior_swing_low() 找不到有效前低時有兩種原因：資料太少、或根本沒有任何局部
    低點（一路上漲）——這兩種都是「不知道」；另一種是曾經有過低點、卻被後來的
    收盤價全部跌破，這代表價格已經跌到所有前低之下。第三種才是這裡要抓的，
    畫面上必須明講「已跌破所有前低」，不能跟資料不足混為一談。
    """
    if len(closes) < window:
        return False
    if swing_span is None:
        swing_span = dynamic_swing_span(closes)
    n = len(closes)
    for i in range(n - 1 - swing_span, swing_span - 1, -1):
        left = closes[i - swing_span : i]
        right = closes[i + 1 : i + 1 + swing_span]
        if len(left) < swing_span or len(right) < swing_span:
            continue
        if closes[i] <= min(left) and closes[i] <= min(right):
            return True
    return False


def trend_still_intact(
    close: float, ma20: float | None, prior_low_price: float | None
) -> bool | None:
    """4~6% 加碼區間用：收盤價是否還在 MA20 之上，且還沒跌破起漲前低。

    兩個條件缺一都算「趨勢沒壞」不成立；任一個輸入資料不足（None）時，
    代表無法判斷，回傳 None 而不是猜一個布林值。
    """
    if ma20 is None or prior_low_price is None:
        return None
    return close > ma20 and close > prior_low_price


def momentum_stabilizing(
    closes: list[float], rsi_window: int = 14, lookback: int = 3
) -> bool | None:
    """6~9% 加碼區間用：RSI 比 lookback 天前回升，且今天收盤沒創近 lookback 天新低。"""
    if len(closes) <= lookback:
        return None
    rsi_series = relative_strength_index(closes, rsi_window)
    if len(rsi_series) <= lookback:
        return None
    current_rsi, past_rsi = rsi_series[-1], rsi_series[-1 - lookback]
    if current_rsi is None or past_rsi is None:
        return None
    rsi_recovering = current_rsi > past_rsi
    no_new_low = closes[-1] >= min(closes[-1 - lookback : -1])
    return rsi_recovering and no_new_low


def macd_golden_cross(closes: list[float], lookback: int = 3) -> bool | None:
    """>9% 最後一批用：近 lookback 天內 MACD histogram 是否由負轉正，且目前仍是正值。"""
    result = macd(closes)
    histogram = result["histogram"]
    if len(histogram) <= lookback:
        return None
    current = histogram[-1]
    recent = histogram[-1 - lookback : -1]
    if current is None or any(h is None for h in recent):
        return None
    return current > 0 and any(h <= 0 for h in recent)


def _clamp(value: float, lo: float = 0.0, hi: float = 100.0) -> float:
    return max(lo, min(hi, value))


def technical_score(
    close: float,
    ma20: float | None,
    rsi14: float | None,
    bollinger: dict[str, float | None],
    macd_value: float | None,
) -> dict | None:
    """把 MA20/RSI14/布林/MACD 換算成 0~100 冷熱分數。

    分數越高代表技術面越偏冷卻（區間低檔），分數越低代表越偏熱（區間高檔）。
    任一指標缺值就跳過那一項，四項（或更少）平均得出總分；沒有任何指標可用時
    回傳 None。這不是自動買賣訊號，只是把既有指標換算成同一個尺度方便比較。
    """
    scores: dict[str, float] = {}
    if rsi14 is not None:
        scores["rsi14"] = _clamp(100 - rsi14)
    upper, lower = bollinger.get("upper"), bollinger.get("lower")
    if upper is not None and lower is not None and upper != lower:
        position_pct = (close - lower) / (upper - lower) * 100
        scores["bollinger"] = _clamp(100 - position_pct)
    if ma20 is not None and ma20 != 0:
        deviation_pct = (close - ma20) / ma20 * 100
        scores["ma20"] = _clamp(50 - deviation_pct * 5)
    if macd_value is not None and close != 0:
        macd_pct = (macd_value / close) * 100
        scores["macd"] = _clamp(50 - macd_pct * 10)
    if not scores:
        return None
    composite = sum(scores.values()) / len(scores)
    if composite >= 65:
        label = "技術面偏冷"
    elif composite >= 35:
        label = "技術面中性"
    else:
        label = "技術面偏熱"
    return {"scores": scores, "composite": composite, "label": label}


def synthetic_price_series(
    base_by_date: dict[str, float], multiplier_by_date: dict[str, float]
) -> list[float]:
    """依共同日期逐日相乘兩個序列（例如美元金價 x 美元兌台幣），依日期排序回傳。"""
    common_dates = sorted(set(base_by_date) & set(multiplier_by_date))
    return [base_by_date[d] * multiplier_by_date[d] for d in common_dates]


def divergence_flag(
    gold_by_date: dict[str, float], fx_by_date: dict[str, float], window: int = 5
) -> dict[str, int | bool]:
    """比對金價與美元最近 window 天的漲跌方向；正常應多為反向，同向天數 >=3 視為背離旗標。"""
    common_dates = sorted(set(gold_by_date) & set(fx_by_date))
    recent_dates = common_dates[-(window + 1) :]
    same_direction_days = 0
    checked_days = 0
    for i in range(1, len(recent_dates)):
        prev_date, curr_date = recent_dates[i - 1], recent_dates[i]
        gold_change = gold_by_date[curr_date] - gold_by_date[prev_date]
        fx_change = fx_by_date[curr_date] - fx_by_date[prev_date]
        if gold_change == 0 or fx_change == 0:
            continue
        checked_days += 1
        if (gold_change > 0) == (fx_change > 0):
            same_direction_days += 1
    return {
        "same_direction_days": same_direction_days,
        "checked_days": checked_days,
        "is_divergent": same_direction_days >= 3,
    }


ADD_RSI_MAX = 40.0
ADD_VOL_SHORT = 10
ADD_VOL_LONG = 60


def price_position_score(
    close: float,
    rsi14: float | None,
    bollinger: dict[str, float | None],
) -> dict | None:
    """冷熱分數（只衡量價格位置）：RSI14 與布林通道位置各佔一半，0~100，越高越偏冷。

    RSI、布林、MA20 乖離、30 天位置彼此相關約 0.9 以上（research/backtest_short.py 研究），
    平均起來等於同一件事算好幾次，所以只留兩項。加碼與否不看這個分數，看 add_signal。
    """
    scores: dict[str, float] = {}
    if rsi14 is not None:
        scores["rsi14"] = _clamp(100 - rsi14)
    upper, lower = bollinger.get("upper"), bollinger.get("lower")
    if upper is not None and lower is not None and upper != lower:
        scores["bollinger"] = _clamp(100 - (close - lower) / (upper - lower) * 100)
    if not scores:
        return None
    composite = sum(scores.values()) / len(scores)
    if composite >= 65:
        label = "價格偏冷"
    elif composite >= 35:
        label = "價格中性"
    else:
        label = "價格偏熱"
    return {"scores": scores, "composite": composite, "label": label}


def add_signal(closes: list[float]) -> dict | None:
    """短線加碼條件（三個全部達標才算成立；research/backtest_short.py）：

    1. 跌多了：RSI14 ≤ 40
    2. 跌勢減弱：MACD 柱狀體比前一天高
    3. 近期波動放大：近 10 日報酬標準差 > 近 60 日報酬標準差

    以已確認收盤價計算；只描述條件是否成立，不是買賣指令。
    """
    if len(closes) <= ADD_VOL_LONG + 1:
        return None
    rsi = relative_strength_index(closes, 14)[-1]
    hist = macd(closes)["histogram"]
    h, hp = hist[-1], hist[-2]
    if rsi is None or h is None or hp is None:
        return None
    returns = [closes[i] / closes[i - 1] - 1 for i in range(len(closes) - ADD_VOL_LONG, len(closes))]
    vol_short = _stdev(returns[-ADD_VOL_SHORT:])
    vol_long = _stdev(returns)
    checks = {
        "rsi_ok": rsi <= ADD_RSI_MAX,
        "macd_turn_ok": h > hp,
        "vol_ok": vol_short > vol_long,
    }
    met = sum(checks.values())
    return {
        "rsi14": rsi,
        "rsi_max": ADD_RSI_MAX,
        "macd_hist": h,
        "macd_hist_prev": hp,
        "vol_short": vol_short,
        "vol_long": vol_long,
        "vol_ratio": None if vol_long == 0 else vol_short / vol_long,
        **checks,
        "met": met,
        "all_ok": met == 3,
    }
