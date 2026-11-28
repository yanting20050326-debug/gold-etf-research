from datetime import date

import pytest

from gold_research.fetch_macro import MacroSeries, PricePoint
from gold_research.market_drivers import (
    DRIVER_SPECS,
    build_indicators,
    build_news_prompt,
    compute_driver,
    extract_sources,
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


def grounded(text, chunks):
    return {
        "candidates": [
            {
                "content": {"parts": [{"text": text}]},
                "groundingMetadata": {"groundingChunks": chunks},
            }
        ]
    }


GOOD_JSON = (
    '{"overall":"聯準會降息預期升溫，加上中東情勢緊張，金價獲得支撐。",'
    '"factors":[{"name":"利率與聯準會","view":"偏多","summary":"市場預期 12 月降息，持有黃金的機會成本下降。"},'
    '{"name":"地緣政治與避險","view":"偏多","summary":"中東衝突升溫，避險需求增加。"}]}'
)
SOURCES = [
    {"web": {"uri": "https://example.com/a", "title": "reuters.com"}},
    {"web": {"uri": "https://example.com/b", "title": "reuters.com"}},  # 同標題去重
    {"web": {"uri": "javascript:alert(1)", "title": "bad"}},  # 非 http 不收
    {"web": {"uri": "https://example.com/c", "title": "cnbc.com"}},
]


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


# ---- 新聞綜合：解析與驗證 ---------------------------------------------------


def test_extract_sources_dedupes_by_title_and_rejects_non_http():
    assert extract_sources(grounded("", SOURCES)) == [
        {"title": "reuters.com", "url": "https://example.com/a"},
        {"title": "cnbc.com", "url": "https://example.com/c"},
    ]
    assert extract_sources({"candidates": [{}]}) == []
    assert extract_sources({}) == []


def test_sanitize_news_requires_sources_and_filters_bad_factors():
    raw = parse_json_object("```json\n" + GOOD_JSON + "\n```")
    raw["factors"].append({"name": "亂寫", "view": "大漲", "summary": "x"})
    news = sanitize_news(raw, [{"title": "t", "url": "https://x"}], TODAY)
    assert news["generated_date"] == "2026-11-28"
    assert [f["view"] for f in news["factors"]] == ["偏多", "偏多"]
    assert "不構成投資建議" in news["disclaimer"]
    assert sanitize_news(raw, [], TODAY) is None  # 沒有來源就整份不要
    assert sanitize_news({"overall": "", "factors": []}, [{"title": "t", "url": "https://x"}], TODAY) is None


def test_sanitize_news_strips_markup_and_truncates():
    news = sanitize_news({"overall": "<script>x</script>" + "長" * 300, "factors": []}, [{"title": "t", "url": "https://x"}], TODAY)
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
        return grounded(GOOD_JSON, SOURCES)

    first = generate_news_analysis([], 1.23, cache, TODAY, call_model=fake_call)
    again = generate_news_analysis([], 1.23, cache, TODAY, call_model=fake_call)
    assert first == again
    assert len(prompts) == 1
    assert first["sources"][0]["title"] == "reuters.com"
    assert "+1.23%" in prompts[0]


def test_generate_news_analysis_keeps_cache_when_model_fails_or_has_no_sources(tmp_path, monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "test-key")
    cache = tmp_path / "market_news.json"
    yesterday = date(2026, 11, 27)
    old = generate_news_analysis([], None, cache, yesterday, call_model=lambda k, p: grounded(GOOD_JSON, SOURCES))

    def quota_error(api_key, prompt):
        raise ValueError("429 RESOURCE_EXHAUSTED key=test-key")

    assert generate_news_analysis([], None, cache, TODAY, call_model=quota_error) == old
    assert generate_news_analysis([], None, cache, TODAY, call_model=lambda k, p: grounded(GOOD_JSON, [])) == old


def test_generate_news_analysis_without_key_returns_cache(tmp_path, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    assert generate_news_analysis([], None, tmp_path / "n.json", TODAY, call_model=lambda k, p: 1 / 0) is None


def test_restore_news_cache_from_published(tmp_path):
    cache = tmp_path / "market_news.json"
    published = {"market_drivers": {"news": {"overall": "x", "generated_date": "2026-11-28"}}}
    assert restore_news_cache_from_published(published, cache) is True
    assert restore_news_cache_from_published(published, cache) is False  # 已有快取不覆蓋
    assert restore_news_cache_from_published({}, tmp_path / "other.json") is False


# ---- 提示詞與給個別標的的背景文字 -------------------------------------------


def test_prompt_forbids_advice_and_prediction_and_includes_numbers():
    item = compute_driver(SPEC["usd_index"], series([100, 100, 100, 100, 100, 101]))
    prompt = build_news_prompt([item], -0.5, TODAY)
    assert "不預測未來金價" in prompt and "不給任何買賣建議" in prompt
    assert "美元指數" in prompt and "-0.50%" in prompt
    assert "Google 搜尋" in prompt


def test_market_context_text_combines_numbers_and_news():
    item = compute_driver(SPEC["vix"], series([15, 15, 15, 15, 15, 18]))
    text = market_context_text({"indicators": [item], "news": {"overall": "避險需求升溫"}})
    assert "VIX" in text and "避險需求升溫" in text
    assert market_context_text(None) is None
    assert market_context_text({"indicators": [], "news": None}) is None
