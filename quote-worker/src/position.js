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

// args: { code, budget?（黃金上限）, lossAmount?（可接受虧損，元）, invested?, entry? }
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

  const entries = args?.entry && ENTRY_OPTIONS[args.entry] ? [args.entry] : Object.keys(ENTRY_OPTIONS);
  result.進場方式 = entries.map((key) => {
    const opt = ENTRY_OPTIONS[key];
    const each = round(result.還可投入 / opt.periods);
    return {
      方式: opt.label,
      每期金額: each,
      期數: opt.periods,
      以現價約可買數量_每期: Number.isFinite(price) && price > 0 ? Math.floor(each / price) : null,
      數量單位: unit,
      說明: opt.note,
    };
  });
  result.提醒 =
    "上限是用歷史最壞跌幅估算，未來可能跌得更深；分批是為了降低懊悔，不是為了賺更多。這是依站上紀律的試算，不是買賣建議。" +
    (code === "00708L" ? "00708L 是 2 倍槓桿、每日重設，最壞跌幅用 2 倍粗估，長期持有會偏離金價。" : "");
  return result;
}
