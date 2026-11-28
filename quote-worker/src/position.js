// 黃金購買紀律 v3：先決定「最多放多少」，再選進場方式（docs/分批紀律_v2_設計稿.md）。
// 回測顯示回檔分批、均線濾網都沒有比「單純少買一點」更好，所以這裡不算任何觸發價，
// 只算部位上限、每期金額與最壞情境；數字全由程式算，模型只負責講。

// 歷史最壞跌幅（%）：國際金價 GC=F 2006-11～2026-11（research/backtest_v3.py）。
// 00708L 是 2 倍槓桿、每日重設，用 2 倍粗估，實際可能更差。
export const RISK_REF = {
  source: "國際金價 2006～2026 年歷史",
  spot: { y1: 29.1, max: 44.4 },
  lev2: { y1: 58.2, max: 88.8 },
};

export const ENTRY_OPTIONS = {
  lump: { label: "一次買進", periods: 1, note: "歷史上平均報酬最高，但可能買完就下跌" },
  m6: { label: "分 6 個月買進", periods: 6, note: "比較不會全部買在高點；歷史上平均報酬比一次買進低" },
  m12: { label: "分 12 個月買進", periods: 12, note: "最分散；歷史上平均報酬比一次買進低" },
};

// 定期定額＋技術加碼（research/backtest_v4.py）：保留一部分預算，收盤跌破布林下緣時加碼，
// 最多 3 次、兩次至少隔 10 個交易日（約 14 天），期限前沒用完的最後一期補投。
// 回測：比「同次數隨機加碼」好（勝率約 61%），但整體報酬與全部定期定額差不多。
export const EXTRA_RULE = { tranches: 3, gapDays: 14, maxPct: 50 };

// 加碼條件：最近收盤價低於布林通道下緣（只描述條件是否成立，不是買賣指令）。
export function extraSignal(target) {
  const price = target?.latest?.close;
  const lower = target?.indicators?.bollinger?.lower;
  if (!Number.isFinite(price) || !Number.isFinite(lower)) return null;
  return { 收盤價: price, 布林下緣: Math.round(lower * 100) / 100, 跌破布林下緣: price < lower };
}

const TRADABLE = ["TBBGOLD", "00635U", "00708L"];

const round = (value, digits = 0) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

export function riskFor(code) {
  return code === "00708L" ? RISK_REF.lev2 : RISK_REF.spot;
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

// args: { code, budget?（黃金上限）, lossAmount?（可接受虧損，元）, invested?, entry?, extraPct?（加碼預算 %）, extraUsed? }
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
    歷史最壞跌幅_百分比: { 一年最壞: r.y1, 歷史最大跌幅: r.max, 資料: RISK_REF.source },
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

  const extraPct = Math.min(EXTRA_RULE.maxPct, positive(args?.extraPct) ?? 0);
  const extraUsed = Math.max(0, Math.min(EXTRA_RULE.tranches, Math.floor(Number(args?.extraUsed) || 0)));
  const entries = args?.entry && ENTRY_OPTIONS[args.entry] ? [args.entry] : Object.keys(ENTRY_OPTIONS);
  result.進場方式 = entries.map((key) => {
    const opt = ENTRY_OPTIONS[key];
    // 每次加碼＝上限 × 加碼 % ÷ 3（固定金額）。
    const withExtra = extraPct > 0 && opt.periods > 1;
    const extraEach = withExtra ? (cap * extraPct) / 100 / EXTRA_RULE.tranches : 0;
    const extraLeft = Math.min(result.還可投入, extraEach * (EXTRA_RULE.tranches - extraUsed));
    // 定期定額＝每期扣款金額固定：（上限 − 加碼預算）÷ 期數；已投入只影響「還剩幾期」。
    const each = opt.periods > 1 ? round((cap * (100 - extraPct)) / 100 / opt.periods) : round(result.還可投入);
    const remaining = opt.periods > 1 && each > 0 ? Math.min(opt.periods, Math.floor((result.還可投入 - extraLeft) / each + 1e-9)) : null;
    return {
      方式: opt.label,
      每期金額: each,
      期數: opt.periods,
      ...(remaining !== null && remaining < opt.periods ? { 依已投入約還剩期數: remaining } : {}),
      以現價約可買數量_每期: Number.isFinite(price) && price > 0 ? Math.floor(each / price) : null,
      數量單位: unit,
      // 台企銀黃金存摺：定期定額按金額扣款（每次至少 3,000 元）換算成含小數的公克；
      // 一次買進是單筆下單，須為 1 公克的整數倍。
      ...(code === "TBBGOLD" && price > 0
        ? opt.periods > 1
          ? {
              每期約公克: round(each / price, 2),
              ...(each < 3000 ? { 低於定期定額最低金額: `每期不到 3,000 元；以每期 3,000 元計，預算只夠約 ${Math.floor((result.還可投入 - extraLeft) / 3000)} 期` } : {}),
            }
          : { 一次買進公克: Math.floor(each / price), 一次買進公克約金額: round(Math.floor(each / price) * price) }
        : {}),
      說明: opt.note,
      ...(withExtra
        ? {
            加碼預算: {
              百分比: extraPct,
              // 單筆加碼：存摺講整數公克、ETF 講股數，都附實際金額（不再列預留金額，避免兩個數字混淆）
              ...(price > 0
                ? code === "TBBGOLD"
                  ? {
                      每次加碼公克: Math.max(1, Math.floor(extraEach / price)),
                      每次加碼實際金額: round(Math.max(1, Math.floor(extraEach / price)) * price),
                      ...(extraEach < price
                        ? { 加碼預算不足1公克: `每次只分到約 ${round(extraEach)} 元，照最低 1 公克加碼會超出預留金額，建議提高加碼比例或上限` }
                        : {}),
                    }
                  : { 每次加碼股數: Math.max(1, Math.floor(extraEach / price)), 每次加碼實際金額: round(Math.max(1, Math.floor(extraEach / price)) * price) }
                : { 每次加碼約金額: round(extraEach) }),
              還沒用的加碼預算: round(extraLeft),
              說明: "每次加碼是單筆下單",
              最多次數: EXTRA_RULE.tranches,
              已用次數: extraUsed,
              條件: "收盤價跌破布林通道下緣；兩次至少隔 10 個交易日；期限前沒用完的在最後一期補投",
            },
          }
        : {}),
    };
  });
  if (extraPct > 0) {
    const sig = extraSignal(target);
    if (sig) result.加碼條件現況 = { ...sig, 說明: sig.跌破布林下緣 ? "加碼條件目前成立" : "加碼條件目前不成立" };
    result.加碼回測說明 = "20 年回測：跌破布林下緣加碼比同次數隨機加碼好（勝率約 61%），但整體報酬與全部定期定額差不多；主要價值是下跌時有規則可循。";
  }
  result.提醒 =
    "上限是用歷史最壞跌幅估算，未來可能跌得更深；分批是為了降低懊悔，不是為了賺更多。這是依站上紀律的試算，不是買賣建議。" +
    (code === "TBBGOLD" ? "台企銀黃金存摺：定期定額按金額扣款（每次至少 3,000 元），換算成含小數的公克；單筆買進（一次買進、手動加碼）須為 1 公克的整數倍。以銀行公告為準。" : "") +
    (code === "00708L" ? "00708L 是 2 倍槓桿、每日重設，最壞跌幅用 2 倍粗估，長期持有會偏離金價。" : "");
  return result;
}
