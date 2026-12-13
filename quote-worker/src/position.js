// 黃金購買紀律：先決定「最多放多少」，每月定期定額是基本，技術面到甜蜜點時用預留現金加碼（docs/分批紀律_v2_設計稿.md）。
// 回測顯示回檔分批、均線濾網都沒有比「單純少買一點」更好，所以這裡不算任何觸發價，
// 只算部位上限、每期金額與最壞情境；數字全由程式算，模型只負責講。

// 各標的最壞跌幅（%），與網頁的 RISK_REF 一致。基礎是國際金價 GC=F 2006～2026 年（research/backtest_v3.py）；
// ETF 另計費用、換月成本與每日重設的影響，推算方法見 research/risk_by_target.py。
export const RISK_REF = {
  source: "國際金價 2006～2026 年歷史",
  etfNote: "兩檔 ETF 在 2015、2017 年才上市，沒經歷過 2011～2015 年的大跌，只看它們自己的紀錄會低估風險，所以用國際金價的長期歷史再加計成本。",
  TBBGOLD: { y1: 29.1, max: 44.4, why: "存摺牌價跟著國際金價走，沒有期貨換月成本，所以直接用國際金價的歷史最壞跌幅。" },
  "00635U": { y1: 32, max: 54, estimated: true, why: "00635U 追蹤黃金期貨，要付管理費和換月成本，2015 年上市以來平均每年比國際金價少約 3.4%，持有越久差越多。所以把國際金價的一年 29.1%、最大 44.4% 加上這些成本，估為 32%、54%。" },
  "00708L": { y1: 60, max: 88.8, estimated: true, why: "00708L 每天重設成 2 倍，管理費和換月成本也更重，2017 年上市以來平均每年比「每日 2 倍」少約 9%。算進這些成本，一年最壞約 56～58%，留一點空間用 60%；最大跌幅約 83～87%，用較保守的 88.8%（44.4% × 2）。" },
};

// 定期定額是計畫主體：客戶自訂每月扣款金額，每月一定執行；扣完定期定額額度就回顧計畫。
// 黃金上限已包含預留加碼現金：定期定額額度＝上限 − 預留加碼現金；「目前已投入」包含加碼。

// 定期定額＋技術加碼（research/backtest_v6.py）：綜合冷熱分數 ≥ 65（偏冷）時加碼，
// 次數不限、每次金額由客戶自訂（用到預留現金用完）；兩次至少隔 10 個已確認交易日（黃金存摺以牌價日期計）；加碼現金從上限裡預留，沒用到就留著。
// 回測：比「同次數隨機加碼」好（勝率約 61%），但整體報酬與全部定期定額差不多。
export const EXTRA_RULE = { gapSessions: 10, coldScore: 65 };

// 加碼條件：綜合冷熱分數（建站依已確認收盤價算出的 RSI、布林、MA20、MACD 平均）≥ 65（只描述條件是否成立，不是買賣指令）。
export function extraSignal(target, lastExtraDate, used = 0) {
  const chart = target?.chart ?? [];
  const price = chart.at(-1)?.close ?? (target?.latest?.is_realtime ? null : target?.latest?.close);
  const score = target?.indicators?.technical_score?.composite;
  if (!Number.isFinite(price) || !Number.isFinite(score)) return null;
  const cold = score >= EXTRA_RULE.coldScore;
  const sessions = new Set(chart.filter(p => Number.isFinite(p.close) && p.trading_date > lastExtraDate).map(p => p.trading_date));
  const gapOk = lastExtraDate ? sessions.size >= EXTRA_RULE.gapSessions : used === 0;
  return { 收盤價: price, 綜合冷熱分數: Math.round(score), 偏冷門檻: EXTRA_RULE.coldScore, 達到偏冷: cold,
    ...(lastExtraDate ? {已確認交易日數: sessions.size} : {}),
    加碼條件成立: cold && gapOk };
}

const TRADABLE = ["TBBGOLD", "00635U", "00708L"];
export const HORIZON_MONTHS = { lt1: [1, 12], "1to3": [12, 36], "3to5": [36, 60], gt5: [60, 600] };

const round = (value, digits = 0) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

export function riskFor(code) {
  return RISK_REF[code] ?? RISK_REF.TBBGOLD;
}

// 可接受虧損（元）÷ 歷史最壞跌幅 → 黃金上限（兩種情境，取到千元）。
export function capsFromLoss(lossAmount, code) {
  const r = riskFor(code);
  return { 依一年最壞: round(lossAmount / (r.y1 / 100), -3), 依歷史最大跌幅: round(lossAmount / (r.max / 100), -3) };
}

function positive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// args: { code, budget?（黃金上限）, lossAmount?（可接受虧損，元）, invested?, monthly?（每月扣款）, months?（定期定額月數）, extraCash?（預留加碼現金，元）, extraEach?（每次加碼金額）, extraUsed? }
export function calcPositionPlan(site, args) {
  const code = args?.code;
  const target = site?.targets?.[code];
  if (!target) return { error: `找不到標的 ${code}` };
  if (!TRADABLE.includes(code)) return { error: "國際金價（COMEX 期貨）無法在台灣直接買賣，請改選台企銀黃金存摺、00635U 或 00708L。" };
  const lossAmount = positive(args?.lossAmount);
  const budget = positive(args?.budget);
  if (!lossAmount && !budget) return { error: "請提供「最多能接受虧多少錢」或「黃金上限」其中一個（新台幣）。" };

  const r = riskFor(code);
  const price = target.latest?.close;
  const unit = code === "TBBGOLD" ? "公克" : "股";
  const result = {
    標的: target.display_name,
    代碼: code,
    目前價格: price,
    歷史最壞跌幅_百分比: { 一年最壞: r.y1, 歷史最大跌幅: r.max, 資料: RISK_REF.source + (r.estimated ? "，加計 ETF 成本的推算值" : ""), 原因: r.why },
  };
  if (lossAmount) {
    result.可接受虧損 = lossAmount;
    result.建議黃金上限 = capsFromLoss(lossAmount, code);
  }
  const cap = budget ?? result.建議黃金上限.依一年最壞;
  result.黃金上限 = cap;
  result.黃金上限來源 = budget ? "使用者自己設定" : "依可接受虧損與一年最壞跌幅估算";
  const invested = positive(args?.invested) ?? 0;
  result.目前已投入 = invested;
  result.還可投入 = Math.max(0, round(cap - invested));
  if (invested > cap) result.超過上限 = round(invested - cap);
  result.上限全部投入時的最壞情境虧損 = { 一年最壞: round((cap * r.y1) / 100), 歷史最大跌幅: round((cap * r.max) / 100) };

  // 定期定額月數要落在預計持有期間內（與網頁同一套範圍）；超出就不拿來換算。
  const range = HORIZON_MONTHS[args?.horizon] ?? [1, 600];
  const rawMonths = Math.floor(positive(args?.months) ?? 0);
  const months = rawMonths && (rawMonths < range[0] || rawMonths > range[1]) ? 0 : rawMonths;
  if (rawMonths && !months) result.定期定額月數檢查 = `預計持有期間的定期定額月數要在 ${range[0]}～${range[1]} 個月之間，目前填 ${rawMonths} 個月`;
  // 先定定期定額：月數與每月扣款都有時，預留加碼現金＝上限 − 每月扣款 × 月數（與網頁一致，忽略另外傳來的加碼現金）。
  const givenMonthly = positive(args?.monthly);
  const dcaTotal = givenMonthly && months ? givenMonthly * months : null;
  let rawExtra = positive(args?.extraCash) ?? 0;
  if (dcaTotal !== null) {
    rawExtra = Math.max(0, cap - dcaTotal);
    if (dcaTotal > cap + 1e-8) {
      result.上限檢查_扣款總額 = `每月扣款 × 月數 ＝ ${round(dcaTotal)} 元，超過黃金上限 ${cap} 元，沒有錢可以預留加碼`;
    }
  }
  const extraCash = Math.min(rawExtra, cap);
  if (dcaTotal === null && rawExtra > 0 && rawExtra >= cap) result.加碼現金檢查 = "預留加碼現金不小於黃金上限，沒有錢可以定期定額；上限已包含加碼現金，請調低加碼現金";
  const dcaCap = Math.max(0, cap - extraCash);
  const extraUsed = Math.max(0, Math.floor(Number(args?.extraUsed) || 0));
  const extraEach = positive(args?.extraEach) ?? 0;
  const extraN = price > 0 && extraEach > 0 ? Math.max(1, Math.floor(extraEach / price)) : null;
  const extraActual = extraN === null ? extraEach : round(extraN * price);
  const extraSpent = extraCash > 0 ? extraUsed * extraActual : 0;
  // 定期定額：每月扣款由客戶自訂、固定不變；算「約幾個月會到上限」。沒填就不算。
  // 只填月數時，每月扣款＝定期定額額度 ÷ 月數（聊天時使用者可能只說要扣幾個月）。
  // 銀行按整數元扣款：由月數換算時無條件捨去到元，避免「顯示金額 × 期數」超過上限（例：20 萬 ÷ 63 期 → 3,174 元）。
  const monthly = positive(args?.monthly) ?? (months && dcaCap ? Math.floor(dcaCap / months) : null);
  if (monthly) {
    const remaining = Math.max(0, dcaCap - Math.max(0, invested - extraSpent));
    const full = Math.floor((remaining + 1e-8) / monthly);
    const rest = Math.max(0, remaining - full * monthly);
    const min = code === "TBBGOLD" ? 3000 : 0;
    const periodInfo = remaining <= 0
      ? { 狀態: "定期定額額度已扣完，請回顧計畫" }
      : monthly < min
        ? { 狀態: "每期金額低於定期定額最低金額" }
        : rest < 1e-8
          ? { 約幾個月扣完定期定額額度: full }
          : { 不超過上限的完整扣款期數: full, 剩餘預算: round(rest, 2),
              狀態: "下一筆完整扣款會超過定期定額額度",
              ...(rest < min ? { 餘額限制: "剩餘預算低於每次定期定額最低金額，不計入期數" } : {}) };
    result.定期定額 = {
      定期定額額度: round(dcaCap),
      ...(months && !positive(args?.monthly) ? { 定期定額月數: months } : {}),
      每月固定扣款: round(monthly),
      ...periodInfo,
      // 台企銀黃金存摺：定期定額按金額扣款（每次至少 3,000 元）換算成含小數的公克
      ...(code === "TBBGOLD" && price > 0
        ? { 每月約公克: round(monthly / price, 2), ...(monthly < 3000 ? { 低於定期定額最低金額: "台企銀定期定額每次至少 3,000 元" } : {}) }
        : price > 0
          ? { 以現價約可買股數_每月: Math.floor(monthly / price) }
          : {}),
    };
  } else {
    result.定期定額 = "每月扣款金額未填";
  }
  if (extraCash > 0) {
    // 加碼現金從上限裡預留，每次金額客戶自訂、次數不限；單筆下單（存摺整數公克、ETF 股數），附實際金額
    const n = extraN;
    const actual = extraActual;
    const left = Math.max(0, extraCash - extraSpent);
    result.加碼 = {
      預留加碼現金_包含在上限內: extraCash,
      ...(!extraEach
        ? { 每次加碼金額: "未填" }
        : n === null
          ? { 每次加碼約金額: round(extraEach) }
          : code === "TBBGOLD"
            ? { 每次加碼公克: n, 每次加碼實際金額: actual }
            : { 每次加碼股數: n, 每次加碼實際金額: actual }),
      ...(code === "TBBGOLD" && price > 0 && extraEach > 0 && extraEach < price
        ? { 每次加碼不足1公克: `設定的每次加碼約 ${round(extraEach)} 元，不到 1 公克；照最低 1 公克加碼會比設定的多` }
        : {}),
      已用次數: extraUsed,
      還沒用的加碼現金: round(left),
      ...(actual > 0 ? { 還可以加碼約幾次: Math.floor((left + 1e-8) / actual) } : {}),
      條件: "綜合冷熱分數 ≥ 65（偏冷）；次數不限，兩次至少隔 10 個已確認交易日（黃金存摺以牌價日期計）；沒用到的現金就留著",
      說明: "加碼是單筆下單，用上限裡預留的現金，不影響每月定期定額；目前已投入包含加碼",
    };
    const sig = extraSignal(target, args?.lastExtraDate, extraUsed);
    if (sig) result.加碼條件現況 = { ...sig, 說明: sig.加碼條件成立 ? "加碼條件目前成立" : "加碼條件目前不成立" };
  }
  result.提醒 =
    "上限是用歷史最壞跌幅估算，未來可能跌得更深；定期定額每月照常執行，是為了避免全部買在高點，不是為了賺更多。這是依站上紀律的試算，不是買賣建議。" +
    (code === "TBBGOLD" ? "台企銀黃金存摺：定期定額按金額扣款（每次至少 3,000 元），換算成含小數的公克；手動加碼是單筆買進，須為 1 公克的整數倍。以銀行公告為準。" : "") +
    (code === "00708L" ? "00708L 是 2 倍槓桿、每日重設，長期持有會偏離金價。" : "");
  return result;
}
