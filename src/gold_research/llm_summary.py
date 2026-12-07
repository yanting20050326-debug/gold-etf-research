"""Generate qualitative market explanations for a known daily comparison basis."""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from datetime import date
from pathlib import Path

import requests
from loguru import logger

GEMINI_API_URL = (
    "https://generativelanguage.googleapis.com/v1beta/models/"
    "gemini-3.6-flash:generateContent"
)

GEMINI_TIMEOUT_SECONDS = 60
GEMINI_ATTEMPTS = 2

AI_SUMMARY_DISCLAIMER = "AI 根據價格、市場因素（美元、利率、避險、油價）與當日國際新聞整理推測，可能有誤，僅供研究參考。"


@dataclass(frozen=True)
class AiSummary:
    text: str
    generated_date: str  # YYYY-MM-DD
    basis: dict | None = None


def generate_daily_summary(
    display_name: str,
    price_change_pct: float | None,
    intl_gold_change_pct: float | None,
    usdtwd_change_pct: float | None,
    technical_label: str | None,
    cache_path: Path,
    today: date,
    market_context: str | None = None,
    *,
    basis: dict | None = None,
) -> AiSummary | None:
    """Reuse same-day summaries only when the daily comparison basis matches."""
    cached = _read_cache(cache_path)
    if (
        cached is not None
        and cached.generated_date == today.isoformat()
        and cached.basis == basis
    ):
        return cached

    api_key = os.environ.get("GEMINI_API_KEY")
    if not api_key:
        logger.warning("GEMINI_API_KEY 未設定，略過 AI 摘要（{}）", display_name)
        return cached

    prompt = _build_prompt(
        display_name,
        price_change_pct,
        intl_gold_change_pct,
        usdtwd_change_pct,
        technical_label,
        market_context,
    )
    if basis is not None:
        prompt += "\n網站另行顯示程式計算的數字。只寫定性的因素推測，不輸出數字、漲跌幅、價格或日期。"
    text = _call_gemini(display_name, api_key, prompt)
    if not text or (basis is not None and re.search(r"\d|[%％]|百分之", text)):
        return cached

    summary = AiSummary(text=text, generated_date=today.isoformat(), basis=basis)
    _write_cache(cache_path, summary)
    return summary


def _call_gemini(display_name: str, api_key: str, prompt: str) -> str | None:
    """呼叫 Gemini；逾時或暫時性錯誤重試一次，最後仍失敗就回傳 None。

    實測 20 秒的讀取逾時在 Actions 上三個標的幾乎都會逾時，所以放寬到
    GEMINI_TIMEOUT_SECONDS；仍失敗時交給呼叫端沿用舊快取，不讓建站中斷。
    """
    last_error = ""
    for attempt in range(GEMINI_ATTEMPTS):
        try:
            response = requests.post(
                GEMINI_API_URL,
                params={"key": api_key},
                json={"contents": [{"parts": [{"text": prompt}]}]},
                timeout=GEMINI_TIMEOUT_SECONDS,
            )
            response.raise_for_status()
            payload = response.json()
            return payload["candidates"][0]["content"]["parts"][0]["text"].strip()
        except (
            requests.RequestException,
            ValueError,
            KeyError,
            IndexError,
            TypeError,
        ) as exc:
            last_error = redact_api_key(str(exc))
            logger.warning(
                "{} AI 摘要第 {}/{} 次嘗試失敗：{}",
                display_name,
                attempt + 1,
                GEMINI_ATTEMPTS,
                last_error,
            )
    logger.warning("{} AI 摘要產生失敗：{}，沿用舊快取", display_name, last_error)
    return None


def redact_api_key(message: str) -> str:
    """遮掉訊息裡的 `key=...`。

    requests 的 HTTPError／逾時訊息會原樣帶出完整網址，而 Gemini 的金鑰就放在
    網址的 query string，直接記錄會把金鑰寫進日誌。
    """
    return re.sub(r"([?&]key=)[^&\s)\"']+", r"\1***", message)


def restore_cache_from_published(
    published_targets: dict, cache_dir: Path, generated_at_iso: str | None
) -> int:
    """Actions 每次都從空的 data_cache 開始，所以先用已發布的摘要把快取補回來。

    只補「本機還沒有快取檔」的標的，回傳補了幾個。已發布資料若有
    `generated_date` 就沿用；舊版資料沒有這個欄位時，用已發布檔本身的建置日期
    當作產生日（比今天舊，所以今天仍會嘗試重新產生，但在成功之前頁面不會變空白）。
    """
    restored = 0
    fallback_date = (generated_at_iso or "1970-01-01")[:10]
    for code, target in published_targets.items():
        summary = target.get("ai_summary") if isinstance(target, dict) else None
        if not isinstance(summary, dict) or not summary.get("text"):
            continue
        cache_path = cache_dir / f"ai_summary_{code}.json"
        if cache_path.exists():
            continue
        _write_cache(
            cache_path,
            AiSummary(
                text=summary["text"],
                generated_date=summary.get("generated_date") or fallback_date,
                basis=summary.get("basis"),
            ),
        )
        restored += 1
    return restored


def _build_prompt(
    display_name: str,
    price_change_pct: float | None,
    intl_gold_change_pct: float | None,
    usdtwd_change_pct: float | None,
    technical_label: str | None,
    market_context: str | None = None,
) -> str:
    lines = [
        f"你是一個黃金市場分析助理。以下是「{display_name}」最近一個交易日（單日）的數字變化：",
        f"- 標的自身單日漲跌幅：{_fmt_pct(price_change_pct)}",
        f"- 國際金價單日漲跌幅：{_fmt_pct(intl_gold_change_pct)}",
        f"- 美元兌台幣（USD/TWD）單日漲跌幅：{_fmt_pct(usdtwd_change_pct)}",
        f"- 技術面狀態：{technical_label or '資料不足'}",
    ]
    if market_context:
        lines += [
            "",
            "影響金價的其他因素（程式計算的 5 日變化與規則判斷，以及附來源的近 7 日國際新聞綜合）：",
            market_context,
        ]
    lines += [
        "",
        "請用繁體中文寫 2-3 句話，綜合上面的價格、市場因素與新聞，推測可能的漲跌原因。",
        "規則：",
        "1. 每個數字都要寫出時間範圍（「單日」「近 5 日」「近 7 日」），不同時間範圍的數字不可混為一談。",
        "2. 市場因素的方向以「規則判斷」為準：判斷為「中性」的因素不可寫成主要原因；不可寫出與規則判斷相反的方向。",
        "3. 黃金不只受美元影響，也要看利率、避險情緒、通膨與地緣政治；只引用上面提供的新聞與數字，不要自己編造事件。",
        "4. 不要給任何買賣建議。開頭請直接寫推測內容，不要加開場白。",
    ]
    return "\n".join(lines)


def _fmt_pct(value: float | None) -> str:
    if value is None:
        return "資料不足"
    return f"{value:+.2f}%"


def _read_cache(cache_path: Path) -> AiSummary | None:
    if not cache_path.exists():
        return None
    try:
        raw = json.loads(cache_path.read_text(encoding="utf-8"))
        return AiSummary(
            text=raw["text"],
            generated_date=raw["generated_date"],
            basis=raw.get("basis"),
        )
    except (json.JSONDecodeError, KeyError, OSError):
        return None


def _write_cache(cache_path: Path, summary: AiSummary) -> None:
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_text(
        json.dumps(
            {
                "text": summary.text,
                "generated_date": summary.generated_date,
                **({"basis": summary.basis} if summary.basis is not None else {}),
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
