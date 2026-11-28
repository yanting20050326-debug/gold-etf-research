from datetime import date

import pytest
import requests

from gold_research.fetch_macro import MacroSeries, PricePoint
from gold_research.market_drivers import (
    DRIVER_SPECS,
    build_indicators,
    build_news_prompt,
    compute_driver,
    fetch_gold_headlines,
    generate_news_analysis,
    market_context_text,
    parse_json_object,
    restore_news_cache_from_published,
    sanitize_news,
)

TODAY = date(2026, 11, 28)
SPEC = {s.key: s for s in DRIVER_SPECS}


def series(values, start_day=1):
    return [PricePoint(date=f"2026-11-{start_day + i:02d}", close=v) for i, v in enumerate(values)]


HEADLINES = [
    {"title": "Gold rises as Fed rate-cut bets grow", "url": "https://example.com/a", "domain": "reuters.com", "date": "2026-11-27"},
    {"title": "Middle East tensions lift safe-haven demand", "url": "https://example.com/b", "domain": "cnbc.com", "date": "2026-11-26"},
    {"title": "Central banks keep buying gold", "url": "https://example.com/c", "domain": "ft.com", "date": "2026-11-25"},
]
GOOD_JSON = (
    '{"overall":"降息預期升溫，加上中東情勢緊張，金價獲得支撐。",'
    '"factors":[{"name":"利率與聯準會","view":"偏多","summary":"市場預期降息，持有黃金的機會成本下降。","refs":[1]},'
    '{"name":"地緣政治與避險","view":"偏多","summary":"中東情勢緊張，避險需求增加。","refs":[2,1]}]}'
)


class FakeResponse:
    def __init__(self, payload, status_code=200):
        self.payload = payload
        self.status_code = status_code

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"{self.status_code}")

    def json(self):
        return self.payload


# ---- 市場數字與方向規則 -----------------------------------------------------


def test_usd_index_rising_beyond_threshold_is_bearish_for_gold():
    item = compute_driver(SPEC["usd_index"], series([100, 100, 100, 100, 100, 101]))
    assert item["change_5d"] == pytest.approx(1.0)
    assert item["impact"] == "偏空"
    assert "美元走強" in item["reason"]


def test_yield_uses_absolute_change_in_percentage_points():
    falling = compute_driver(SPEC["us10y"], series([4.40, 4.38, 4.35, 4.30, 4.28, 4.20]))
    assert falling["change_5d"] == pytest.approx(-0.2)
    assert falling["impact"] == "偏多"
    flat = compute_driver(SPEC["us10y"], series([4.40, 4.40, 4.40, 4.40, 4.40, 4.45]))
    assert flat["impact"] == "中性"


def test_vix_spike_is_bullish_and_small_moves_are_neutral():
    assert compute_driver(SPEC["vix"], series([15, 15, 15, 15, 15, 18]))["impact"] == "偏多"
    assert compute_driver(SPEC["vix"], series([15, 15, 15, 15, 15, 15.5]))["impact"] == "中性"


def test_not_enough_points_returns_none():
    assert compute_driver(SPEC["oil"], series([70, 71, 72])) is None


def test_build_indicators_skips_failed_sources_and_reuses_usdtwd(tmp_path):
    calls = []

    def fetch(symbol, cache_path):
        calls.append(symbol)
        if symbol == "^VIX":
            raise RuntimeError("Yahoo down")
        return MacroSeries(symbol=symbol, points=series([10, 10, 10, 10, 10, 10]), as_of="2026-11-06", stale=False)

    usdtwd = MacroSeries(symbol="USDTWD=X", points=series([31, 31, 31, 31, 31, 32]), as_of="x", stale=True)
    items = build_indicators(fetch, tmp_path, usdtwd=usdtwd)
    keys = [i["key"] for i in items]
    assert "vix" not in keys  # 失敗那項略過
    assert keys[-1] == "usdtwd" and items[-1]["stale"] is True
    assert "USDTWD=X" not in calls  # 美元兌台幣沿用已抓到的序列


# ---- 新聞標題（GDELT）------------------------------------------------------


def test_fetch_gold_headlines_tidies_titles_limits_per_site_and_rejects_bad_urls():
    articles = [
        {"url": "https://a.com/1", "title": "Gold price today : up 1 % ( again )", "domain": "a.com", "seendate": "20261127T063000Z"},
        {"url": "https://a.com/2", "title": "Second from a.com", "domain": "a.com", "seendate": "20261126T000000Z"},
        {"url": "https://a.com/3", "title": "Third from a.com", "domain": "a.com", "seendate": "20261125T000000Z"},
        {"url": "javascript:alert(1)", "title": "bad", "domain": "evil.com"},
        {"url": "https://b.com/1", "title": "Gold price today : up 1 % ( again )", "domain": "b.com"},
        {"url": "https://c.com/1", "title": "<b>Fed</b> holds rates", "domain": "c.com", "seendate": "x"},
    ]
    seen = {}

    def fake_get(url, params, timeout, headers):
        seen.update(params)
        return FakeResponse({"articles": articles})

    headlines = fetch_gold_headlines(get=fake_get)
    assert [h["domain"] for h in headlines] == ["a.com", "a.com", "c.com"]  # 同站最多 2 則、同標題去重
    assert headlines[0]["title"] == "Gold price today: up 1% (again)"
    assert headlines[0]["date"] == "2026-11-27"
    assert headlines[2]["title"] == "bFed/b holds rates" and headlines[2]["date"] == ""
    assert seen["timespan"] == "7d" and "gold" in seen["query"]


# ---- 新聞綜合：驗證 ---------------------------------------------------------


def test_sanitize_news_requires_valid_refs_and_lists_only_cited_headlines():
    raw = parse_json_object("```json\n" + GOOD_JSON + "\n```")
    raw["factors"] += [
        {"name": "亂寫", "view": "大漲", "summary": "x", "refs": [1]},  # view 不合法
        {"name": "沒引用", "view": "偏空", "summary": "沒有來源的說法", "refs": []},
        {"name": "引用不存在", "view": "偏空", "summary": "編號超出範圍", "refs": [9, True]},
    ]
    news = sanitize_news(raw, HEADLINES, TODAY)
    assert [f["name"] for f in news["factors"]] == ["利率與聯準會", "地緣政治與避險"]
    assert [s["domain"] for s in news["sources"]] == ["reuters.com", "cnbc.com"]  # 只列被引用的，依引用順序
    assert news["generated_date"] == "2026-11-28"
    assert "不構成投資建議" in news["disclaimer"]


def test_sanitize_news_without_any_cited_factor_is_discarded():
    assert sanitize_news({"overall": "看起來很像新聞", "factors": [{"name": "x", "view": "偏多", "summary": "y"}]}, HEADLINES, TODAY) is None
    assert sanitize_news({"overall": "x", "factors": []}, HEADLINES, TODAY) is None


def test_sanitize_news_strips_markup_and_truncates():
    raw = {"overall": "<script>x</script>" + "長" * 300, "factors": [{"name": "美元", "view": "中性", "summary": "持平", "refs": [3]}]}
    news = sanitize_news(raw, HEADLINES, TODAY)
    assert "<" not in news["overall"]
    assert len(news["overall"]) == 200


def test_parse_json_object_rejects_non_json():
    with pytest.raises(ValueError):
        parse_json_object("抱歉，我無法回答")


# ---- 新聞綜合：呼叫流程與快取 -----------------------------------------------


def test_generate_news_analysis_calls_once_per_day_and_caches(tmp_path, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    cache = tmp_path / "market_news.json"
    prompts = []

    def fake_call(api_key, prompt):
        prompts.append(prompt)
        return GOOD_JSON

    first = generate_news_analysis([], 1.23, cache, TODAY, fetch_headlines=lambda: HEADLINES, call_model=fake_call)
    again = generate_news_analysis([], 1.23, cache, TODAY, fetch_headlines=lambda: HEADLINES, call_model=fake_call)
    assert first == again
    assert len(prompts) == 1
    assert "[1] Gold rises as Fed rate-cut bets grow（reuters.com，2026-11-27）" in prompts[0]
    assert "+1.23%" in prompts[0]


def test_generate_news_analysis_keeps_cache_on_any_failure(tmp_path, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    cache = tmp_path / "market_news.json"
    old = generate_news_analysis([], None, cache, date(2026, 11, 27), fetch_headlines=lambda: HEADLINES, call_model=lambda k, p: GOOD_JSON)

    def gdelt_down():
        raise ValueError("GDELT returned HTML")

    assert generate_news_analysis([], None, cache, TODAY, fetch_headlines=gdelt_down, call_model=lambda k, p: GOOD_JSON) == old
    assert generate_news_analysis([], None, cache, TODAY, fetch_headlines=lambda: [], call_model=lambda k, p: GOOD_JSON) == old
    assert generate_news_analysis([], None, cache, TODAY, fetch_headlines=lambda: HEADLINES, call_model=lambda k, p: None) == old
    assert generate_news_analysis([], None, cache, TODAY, fetch_headlines=lambda: HEADLINES, call_model=lambda k, p: "抱歉") == old


def test_generate_news_analysis_without_key_returns_cache(tmp_path, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    assert generate_news_analysis([], None, tmp_path / "n.json", TODAY, fetch_headlines=lambda: 1 / 0) is None


def test_restore_news_cache_from_published(tmp_path):
    cache = tmp_path / "market_news.json"
    published = {"market_drivers": {"news": {"overall": "x", "generated_date": "2026-11-28"}}}
    assert restore_news_cache_from_published(published, cache) is True
    assert restore_news_cache_from_published(published, cache) is False  # 已有快取不覆蓋
    assert restore_news_cache_from_published({}, tmp_path / "other.json") is False


# ---- 提示詞與給個別標的的背景文字 -------------------------------------------


def test_prompt_forbids_advice_and_prediction_and_requires_refs():
    item = compute_driver(SPEC["usd_index"], series([100, 100, 100, 100, 100, 101]))
    prompt = build_news_prompt([item], -0.5, TODAY, HEADLINES)
    assert "不預測未來金價" in prompt and "不給任何買賣建議" in prompt
    assert "美元指數" in prompt and "-0.50%" in prompt
    assert "只能使用上面的標題與數字" in prompt and "refs" in prompt
    assert "[3] Central banks keep buying gold" in prompt


def test_market_context_text_combines_numbers_and_news():
    item = compute_driver(SPEC["vix"], series([15, 15, 15, 15, 15, 18]))
    text = market_context_text({"indicators": [item], "news": {"overall": "避險需求升溫"}})
    assert "VIX" in text and "避險需求升溫" in text
    assert market_context_text(None) is None
    assert market_context_text({"indicators": [], "news": None}) is None


def test_fetch_gold_headlines_retries_on_429_then_gives_up():
    calls, sleeps = [], []
    ok = {"articles": [{"url": "https://a.com/1", "title": "Gold up", "domain": "a.com"}]}
    responses = [FakeResponse({}, 429), FakeResponse(ok)]

    def flaky_get(url, params, timeout, headers):
        calls.append(1)
        return responses.pop(0)

    assert fetch_gold_headlines(get=flaky_get, sleep=sleeps.append)[0]["title"] == "Gold up"
    assert len(calls) == 2 and sleeps == [6]

    always_429 = lambda url, params, timeout, headers: FakeResponse({}, 429)
    with pytest.raises(requests.HTTPError):
        fetch_gold_headlines(get=always_429, sleep=lambda s: None)


def test_fetch_gold_headlines_fixes_split_numbers_and_skips_low_credibility_sites():
    articles = [
        {"url": "https://n.com/1", "title": "Gold Price Rebounds 3. 9% to $3, 500", "domain": "news.com"},
        {"url": "https://x.com/1", "title": "Gold conspiracy", "domain": "naturalnews.com"},
        {"url": "https://x.com/2", "title": "Gold crash coming", "domain": "www.zerohedge.com"},
    ]
    headlines = fetch_gold_headlines(get=lambda url, params, timeout, headers: FakeResponse({"articles": articles}))
    assert [h["title"] for h in headlines] == ["Gold Price Rebounds 3.9% to $3,500"]
