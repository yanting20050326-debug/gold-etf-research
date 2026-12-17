"""影響金價的因素：程式抓的市場數字 + AI 搜尋國際新聞的綜合整理。

黃金不只受美元影響，還有實質利率（持有黃金的機會成本）、避險情緒、通膨預期、
地緣政治、央行購金與資金流向。這裡分兩層：

1. **市場數字（程式計算，數字可靠）**：美元指數、美國 10 年期公債殖利率、VIX、
   原油、美元兌台幣。每項算 5 日變化，用固定規則標出對金價「偏多／偏空／中性」。
2. **國際新聞綜合（AI）**：程式從 GDELT 抓近 7 天的國際新聞標題，Gemini 只根據這些
   標題整理成利率、美元、通膨、地緣政治、央行與資金流向等面向，每個面向都要註明引用哪幾則。
   程式逐欄驗證；**沒有引用任何新聞的內容一律丟掉**，不讓 AI 憑空寫新聞。

都不預測價格、不給買賣建議。呼叫失敗（含免費額度用完）一律沿用快取，不讓建站中斷。
"""

from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Callable

import requests
from loguru import logger

from gold_research.fetch_macro import MacroSeries, PricePoint
from gold_research.llm_summary import _call_gemini, redact_api_key

NEWS_DISCLAIMER = "AI 依程式抓到的國際新聞標題整理，可能有誤，請以原始新聞為準；不預測價格、不構成投資建議。"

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
        "美元兌台幣走升，以台幣計價的黃金 ETF（例如 00635U）跟著墊高",
        "台幣走強，以台幣計價的黃金 ETF（例如 00635U）跟著壓低",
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


# 新聞來源：GDELT 全球新聞資料庫的公開 API（免費、不需金鑰）。程式抓標題與連結，
# AI 只能根據這些「編號過的真實標題」整理，並標出每個面向引用了哪幾則；
# 網頁列出的來源一律是程式抓到、且被引用的那幾則，AI 無法自己編造來源。
# （曾改用 Gemini 的 Google 搜尋接地，但免費額度回 429 RESOURCE_EXHAUSTED，普通生成則正常。）
GDELT_URL = "https://api.gdeltproject.org/api/v2/doc/doc"
GDELT_QUERY = (
    '("gold price" OR "gold prices" OR bullion) '
    '(Fed OR dollar OR yields OR inflation OR "central bank" OR geopolitical OR war OR ETF) '
    "sourcelang:english"
)


def _tidy_title(value: object) -> str:
    text = _clean_text(value, 300)
    text = re.sub(r"\s+([,.:;?!%')\]])", r"\1", text)  # GDELT 標題常把標點前後加空格
    text = re.sub(r"([(\[])\s+", r"\1", text)
    text = re.sub(r"(\d)\.\s+(\d)", r"\1.\2", text)  # 「3. 9%」→「3.9%」
    text = re.sub(r"(\d),\s+(\d{3})", r"\1,\2", text)  # 「$3, 500」→「$3,500」
    return re.sub(r"\s{2,}", " ", text).strip()[:160]


def _gdelt_date(value: object) -> str:
    text = str(value or "")
    return f"{text[0:4]}-{text[4:6]}-{text[6:8]}" if re.match(r"^\d{8}", text) else ""


# 可信度低、常散播陰謀論或不實資訊的網站，不拿來當銀行頁面上的新聞來源。
BLOCKED_DOMAINS = ("naturalnews.com", "zerohedge.com", "infowars.com", "beforeitsnews.com")

GDELT_ATTEMPTS = 3
GDELT_RETRY_SECONDS = 6  # GDELT 規定同一來源每 5 秒最多一次；GitHub runner 的 IP 多人共用，可能撞到


def fetch_gold_headlines(
    limit: int = 10,
    per_domain: int = 2,
    get: Callable = requests.get,
    sleep: Callable[[float], None] = time.sleep,
) -> list[dict]:
    """近 7 天與金價驅動因素相關的國際新聞標題；同一網站最多 per_domain 則。遇到 429 等一下重試。"""
    for attempt in range(GDELT_ATTEMPTS):
        response = get(
            GDELT_URL,
            params={"query": GDELT_QUERY, "mode": "artlist", "maxrecords": 50, "format": "json", "timespan": "7d", "sort": "hybridrel"},
            timeout=30,
            headers={"User-Agent": "Mozilla/5.0"},
        )
        if getattr(response, "status_code", 200) != 429 or attempt == GDELT_ATTEMPTS - 1:
            break
        sleep(GDELT_RETRY_SECONDS)
    response.raise_for_status()
    articles = response.json().get("articles") or []
    headlines: list[dict] = []
    per_site: dict[str, int] = {}
    for article in articles:
        if not isinstance(article, dict):
            continue
        url = article.get("url")
        title = _tidy_title(article.get("title"))
        domain = _clean_text(article.get("domain"), 60)
        if not isinstance(url, str) or not url.startswith(("https://", "http://")) or not title:
            continue
        if any(domain == d or domain.endswith("." + d) for d in BLOCKED_DOMAINS):
            continue
        if per_site.get(domain, 0) >= per_domain or any(h["title"] == title for h in headlines):
            continue
        per_site[domain] = per_site.get(domain, 0) + 1
        headlines.append({"title": title, "url": url, "domain": domain, "date": _gdelt_date(article.get("seendate"))})
        if len(headlines) >= limit:
            break
    return headlines


def build_news_prompt(indicators: list[dict], gold_change_5d: float | None, today: date, headlines: list[dict]) -> str:
    gold_line = f"{gold_change_5d:+.2f}%" if gold_change_5d is not None else "資料不足"
    driver_lines = "\n".join(_fmt_driver_line(i) for i in indicators) or "- （這次沒有抓到市場數字）"
    headline_lines = "\n".join(
        f"[{n}] {h['title']}（{h['domain']}，{h['date']}）" for n, h in enumerate(headlines, start=1)
    )
    return f"""你是黃金市場研究助理。今天是 {today.isoformat()}。
下面是程式從國際新聞資料庫抓到的近 7 天新聞標題（已編號），以及程式計算的市場數字。
請只根據這些標題與數字，整理成「影響金價的因素」。

新聞標題：
{headline_lines}

市場數字（請以這些數字為準，不要改寫數字）：
- 國際金價 5 日變化：{gold_line}
{driver_lines}

可整理的面向（沒有對應標題的面向就省略）：利率與聯準會、美元、通膨、地緣政治與避險、央行購金與資金流向。

規則：
1. 只能使用上面的標題與數字，不要加入標題沒寫到的事件、數字或日期。
2. 每個面向都要在 refs 填上它根據的標題編號；找不到對應標題的面向不要寫。
3. 不預測未來金價，不給任何買賣建議（不要寫「建議買進」「可以加碼」「該不該買」）。
4. 用繁體中文；每個面向 1～2 句、60 字內，寫出「發生什麼事」和「對金價通常是偏多、偏空或中性」。
5. 只輸出一個 JSON 物件，不要其他文字：
{{"overall":"2～3 句綜合說明，120 字內","factors":[{{"name":"利率與聯準會","view":"偏多","summary":"…","refs":[1,3]}}]}}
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


def sanitize_news(raw: dict, headlines: list[dict], today: date) -> dict | None:
    """逐欄驗證。每個面向都要引用至少一則真實標題；一個合格面向都沒有就整份丟掉。"""
    factors: list[dict] = []
    cited: list[int] = []
    for item in raw.get("factors") or []:
        if not isinstance(item, dict):
            continue
        name = _clean_text(item.get("name"), 12)
        view = item.get("view")
        summary = _clean_text(item.get("summary"), 90)
        refs = [r for r in (item.get("refs") or []) if isinstance(r, int) and not isinstance(r, bool) and 1 <= r <= len(headlines)]
        if not (name and summary and view in VIEWS and refs):
            continue
        factors.append({"name": name, "view": view, "summary": summary})
        cited.extend(r for r in refs if r not in cited)
        if len(factors) >= 5:
            break
    if not factors:
        return None
    return {
        "overall": _clean_text(raw.get("overall"), 200),
        "factors": factors,
        "sources": [headlines[r - 1] for r in cited][:6],
        "generated_date": today.isoformat(),
        "disclaimer": NEWS_DISCLAIMER,
    }


def generate_news_analysis(
    indicators: list[dict],
    gold_change_5d: float | None,
    cache_path: Path,
    today: date,
    fetch_headlines: Callable[[], list[dict]] = fetch_gold_headlines,
    call_model: Callable[[str, str], str | None] | None = None,
) -> dict | None:
    """一天只真的產生一次；抓不到新聞、模型失敗或驗證不過都沿用快取（可能是 None）。"""
    cached = read_news_cache(cache_path)
    if cached is not None and cached.get("generated_date") == today.isoformat():
        return cached
    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        logger.warning("GEMINI_API_KEY 未設定，略過國際新聞綜合")
        return cached
    try:
        headlines = fetch_headlines()
    except (requests.RequestException, ValueError) as exc:
        logger.warning("國際新聞標題抓取失敗：{}，沿用舊快取", exc)
        return cached
    if not headlines:
        logger.warning("這次沒有抓到國際新聞標題，沿用舊快取")
        return cached
    prompt = build_news_prompt(indicators, gold_change_5d, today, headlines)
    call = call_model or (lambda key, text: _call_gemini("國際新聞綜合", key, text))
    try:
        text = call(api_key, prompt)
        news = sanitize_news(parse_json_object(text), headlines, today) if text else None
    except (ValueError, KeyError, TypeError) as exc:
        logger.warning("國際新聞綜合解析失敗：{}，沿用舊快取", redact_api_key(str(exc)))
        return cached
    if news is None:
        logger.warning("國際新聞綜合沒有引用任何新聞或內容不合格，沿用舊快取")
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
