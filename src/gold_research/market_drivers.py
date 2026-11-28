"""影響金價的因素：程式抓的市場數字 + AI 搜尋國際新聞的綜合整理。

黃金不只受美元影響，還有實質利率（持有黃金的機會成本）、避險情緒、通膨預期、
地緣政治、央行購金與資金流向。這裡分兩層：

1. **市場數字（程式計算，數字可靠）**：美元指數、美國 10 年期公債殖利率、VIX、
   原油、美元兌台幣。每項算 5 日變化，用固定規則標出對金價「偏多／偏空／中性」。
2. **國際新聞綜合（AI）**：Gemini 開啟 Google 搜尋接地（grounding），一天一次，
   依利率、美元、通膨、地緣政治、央行與資金流向等面向整理，並附新聞來源。
   程式逐欄驗證；**沒有任何新聞來源就整份丟掉**，不讓 AI 憑空寫新聞。

都不預測價格、不給買賣建議。呼叫失敗（含免費額度用完）一律沿用快取，不讓建站中斷。
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Callable

import requests
from loguru import logger

from gold_research.fetch_macro import MacroSeries, PricePoint
from gold_research.llm_summary import GEMINI_API_URL, redact_api_key

NEWS_TIMEOUT_SECONDS = 90
NEWS_DISCLAIMER = "AI 依當日搜尋到的國際新聞整理，可能有誤，請以原始新聞為準；不預測價格、不構成投資建議。"

IMPACT_UP = "偏多"
IMPACT_DOWN = "偏空"
IMPACT_FLAT = "中性"
VIEWS = (IMPACT_UP, IMPACT_DOWN, IMPACT_FLAT)


@dataclass(frozen=True)
class DriverSpec:
    key: str
    symbol: str
    name: str
    unit: str  # 顯示單位，例如 "%"（殖利率）或 ""（指數）
    change_mode: str  # "pct"＝百分比變化；"abs"＝絕對變化（殖利率用百分點）
    threshold: float  # 5 日變化超過這個幅度才算有方向
    gold_sign: int  # 這個因素上升時對金價的方向：+1 偏多、-1 偏空
    rising: str  # 上升時的白話說明
    falling: str  # 下降時的白話說明


DRIVER_SPECS: tuple[DriverSpec, ...] = (
    DriverSpec(
        "usd_index", "DX-Y.NYB", "美元指數", "", "pct", 0.5, -1,
        "美元走強，以美元計價的黃金相對變貴，通常壓抑金價",
        "美元走弱，以美元計價的黃金相對變便宜，通常支撐金價",
    ),
    DriverSpec(
        "us10y", "^TNX", "美國 10 年期公債殖利率", "%", "abs", 0.10, -1,
        "殖利率上升，持有不生息黃金的機會成本變高，通常壓抑金價",
        "殖利率下降，持有黃金的機會成本變低，通常支撐金價",
    ),
    DriverSpec(
        "vix", "^VIX", "VIX 恐慌指數", "", "pct", 10.0, 1,
        "市場恐慌升溫，避險需求通常支撐金價",
        "市場恐慌降溫，避險需求減弱",
    ),
    DriverSpec(
        "oil", "CL=F", "WTI 原油", "", "pct", 3.0, 1,
        "油價上漲推升通膨預期，黃金常被當作抗通膨工具",
        "油價下跌，通膨預期降溫",
    ),
    DriverSpec(
        "usdtwd", "USDTWD=X", "美元兌台幣", "", "pct", 0.5, 1,
        "美元兌台幣走升，以台幣計價的金價（例如黃金存摺）跟著墊高",
        "台幣走強，以台幣計價的金價（例如黃金存摺）跟著壓低",
    ),
)

LOOKBACK_DAYS = 5


def compute_driver(spec: DriverSpec, points: list[PricePoint], stale: bool = False) -> dict | None:
    """用日線算最新值、5 日變化與對金價的方向；資料不夠回 None。"""
    if len(points) < LOOKBACK_DAYS + 1:
        return None
    latest = points[-1].close
    base = points[-(LOOKBACK_DAYS + 1)].close
    if spec.change_mode == "abs":
        change = latest - base
    else:
        if base == 0:
            return None
        change = (latest - base) / base * 100
    if abs(change) < spec.threshold:
        impact, reason = IMPACT_FLAT, "5 日變化不大，對金價影響有限"
    else:
        rising = change > 0
        impact = IMPACT_UP if (spec.gold_sign > 0) == rising else IMPACT_DOWN
        reason = spec.rising if rising else spec.falling
    return {
        "key": spec.key,
        "name": spec.name,
        "value": round(latest, 3),
        "unit": spec.unit,
        "change_mode": spec.change_mode,
        "change_5d": round(change, 3),
        "impact": impact,
        "reason": reason,
        "as_of": points[-1].date,
        "stale": stale,
    }


def build_indicators(
    fetch: Callable[[str, Path], MacroSeries],
    cache_dir: Path,
    usdtwd: MacroSeries | None = None,
) -> list[dict]:
    """逐項抓市場數字；單項失敗只略過那一項，不影響其他項與建站。"""
    indicators: list[dict] = []
    for spec in DRIVER_SPECS:
        try:
            if spec.key == "usdtwd" and usdtwd is not None:
                series = usdtwd
            else:
                safe = re.sub(r"[^A-Za-z0-9]+", "_", spec.symbol).strip("_").lower()
                series = fetch(spec.symbol, cache_dir / f"driver_{safe}.json")
        except Exception as exc:  # noqa: BLE001 — 任一來源失敗都只略過那一項
            logger.warning("影響因素 {} 抓取失敗：{}，略過", spec.name, exc)
            continue
        item = compute_driver(spec, series.points, series.stale)
        if item is not None:
            indicators.append(item)
    return indicators


# ---- 國際新聞綜合（Gemini + Google 搜尋接地）---------------------------------


def _fmt_driver_line(item: dict) -> str:
    unit = "個百分點" if item["change_mode"] == "abs" else "%"
    return f"- {item['name']}：{item['value']}{item['unit']}，5 日變化 {item['change_5d']:+.2f}{unit}（規則判斷：{item['impact']}）"


def build_news_prompt(indicators: list[dict], gold_change_5d: float | None, today: date) -> str:
    gold_line = f"{gold_change_5d:+.2f}%" if gold_change_5d is not None else "資料不足"
    driver_lines = "\n".join(_fmt_driver_line(i) for i in indicators) or "- （這次沒有抓到市場數字）"
    return f"""你是黃金市場研究助理。今天是 {today.isoformat()}。
請用 Google 搜尋近 7 天影響國際金價的重要國際新聞，再搭配下面的市場數字，整理成「影響金價的因素」。

市場數字（程式計算，請以這些數字為準，不要改寫數字）：
- 國際金價 5 日變化：{gold_line}
{driver_lines}

請從這幾個面向整理（沒有相關新聞的面向可以省略）：利率與聯準會、美元、通膨、地緣政治與避險、央行購金與資金流向。

規則：
1. 只寫有新聞或上面數字支持的內容，不要編造事件、數字或日期。
2. 不預測未來金價，不給任何買賣建議（不要寫「建議買進」「可以加碼」）。
3. 用繁體中文；每個面向 1～2 句、60 字內，寫出「發生什麼事」和「對金價通常是偏多、偏空或中性」。
4. 只輸出一個 JSON 物件，不要其他文字：
{{"overall":"2～3 句綜合說明，120 字內","factors":[{{"name":"利率與聯準會","view":"偏多","summary":"…"}}]}}
view 只能是「偏多」「偏空」「中性」其中之一。"""


def _clean_text(value: object, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    text = re.sub(r"[\u0000-\u001f<>]", "", value).strip()
    return text[:limit]


def parse_json_object(text: str) -> dict:
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("no JSON object in model output")
    parsed = json.loads(text[start : end + 1])
    if not isinstance(parsed, dict):
        raise ValueError("model output is not a JSON object")
    return parsed


def extract_sources(payload: dict, limit: int = 6) -> list[dict]:
    """從 groundingMetadata 取新聞來源；只收 http(s) 連結、依標題去重。"""
    try:
        chunks = payload["candidates"][0].get("groundingMetadata", {}).get("groundingChunks", [])
    except (KeyError, IndexError, TypeError, AttributeError):
        return []
    sources: list[dict] = []
    seen: set[str] = set()
    for chunk in chunks or []:
        web = chunk.get("web") if isinstance(chunk, dict) else None
        if not isinstance(web, dict):
            continue
        url = web.get("uri")
        title = _clean_text(web.get("title"), 80) or "新聞來源"
        if not isinstance(url, str) or not url.startswith(("https://", "http://")):
            continue
        if title in seen:
            continue
        seen.add(title)
        sources.append({"title": title, "url": url})
        if len(sources) >= limit:
            break
    return sources


def sanitize_news(raw: dict, sources: list[dict], today: date) -> dict | None:
    """逐欄驗證；沒有來源、沒有綜合說明、也沒有任何合格面向時回 None。"""
    if not sources:
        return None
    overall = _clean_text(raw.get("overall"), 200)
    factors: list[dict] = []
    for item in raw.get("factors") or []:
        if not isinstance(item, dict):
            continue
        name = _clean_text(item.get("name"), 12)
        view = item.get("view")
        summary = _clean_text(item.get("summary"), 90)
        if name and summary and view in VIEWS:
            factors.append({"name": name, "view": view, "summary": summary})
        if len(factors) >= 5:
            break
    if not overall and not factors:
        return None
    return {
        "overall": overall,
        "factors": factors,
        "sources": sources,
        "generated_date": today.isoformat(),
        "disclaimer": NEWS_DISCLAIMER,
    }


def _model_text(payload: dict) -> str:
    parts = payload["candidates"][0]["content"]["parts"]
    return "".join(p.get("text", "") for p in parts if isinstance(p, dict))


def _call_gemini_with_search(api_key: str, prompt: str) -> dict:
    response = requests.post(
        GEMINI_API_URL,
        params={"key": api_key},
        json={"contents": [{"parts": [{"text": prompt}]}], "tools": [{"google_search": {}}]},
        timeout=NEWS_TIMEOUT_SECONDS,
    )
    if not response.ok:
        # 把 Google 的錯誤說明帶進日誌（例如額度種類），才分得出「太頻繁」還是「免費版不含搜尋」。
        quota = sorted(set(re.findall(r'"(?:quotaMetric|quotaId|quotaValue)":\s*"([^"]+)"', response.text)))
        raise ValueError(f"HTTP {response.status_code} quota={quota}: {response.text[:200]}")
    return response.json()


def generate_news_analysis(
    indicators: list[dict],
    gold_change_5d: float | None,
    cache_path: Path,
    today: date,
    call_model: Callable[[str, str], dict] | None = None,
) -> dict | None:
    """一天只真的呼叫一次；失敗或驗證不過都沿用快取（可能是 None）。"""
    cached = read_news_cache(cache_path)
    if cached is not None and cached.get("generated_date") == today.isoformat():
        return cached
    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        logger.warning("GEMINI_API_KEY 未設定，略過國際新聞綜合")
        return cached
    call = call_model or _call_gemini_with_search
    try:
        payload = call(api_key, build_news_prompt(indicators, gold_change_5d, today))
        news = sanitize_news(parse_json_object(_model_text(payload)), extract_sources(payload), today)
    except (requests.RequestException, ValueError, KeyError, IndexError, TypeError) as exc:
        logger.warning("國際新聞綜合產生失敗：{}，沿用舊快取", redact_api_key(str(exc)))
        return cached
    if news is None:
        logger.warning("國際新聞綜合沒有新聞來源或內容不合格，沿用舊快取")
        return cached
    write_news_cache(cache_path, news)
    return news


def read_news_cache(cache_path: Path) -> dict | None:
    if not cache_path.exists():
        return None
    try:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None
    return data if isinstance(data, dict) and data.get("generated_date") else None


def write_news_cache(cache_path: Path, news: dict) -> None:
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(json.dumps(news, ensure_ascii=False, indent=2), encoding="utf-8")


def restore_news_cache_from_published(published: dict | None, cache_path: Path) -> bool:
    """Actions 每次從空的 data_cache 開始：用已發布的整理補回快取，避免一天重複呼叫。"""
    news = ((published or {}).get("market_drivers") or {}).get("news")
    if cache_path.exists() or not isinstance(news, dict) or not news.get("generated_date"):
        return False
    write_news_cache(cache_path, news)
    return True


def market_context_text(drivers: dict | None) -> str | None:
    """給每個標的的 AI 推測用的一段背景文字（市場數字 + 新聞綜合）。"""
    if not drivers:
        return None
    lines = [_fmt_driver_line(i) for i in drivers.get("indicators") or []]
    news = drivers.get("news")
    if news and news.get("overall"):
        lines.append(f"- 今日國際新聞綜合（AI 整理，附來源）：{news['overall']}")
    return "\n".join(lines) or None
