// 「個人化計畫解讀」：依客戶自己的購買計畫＋站上最新行情，告訴他「你的計畫現在走到哪」。
// 紀律：先決定黃金上限，每月定期定額是基本，甜蜜點用預留現金加碼，定期檢視（docs/分批紀律_v2_設計稿.md）。
// 所有數字由程式算好（上限、已投入、還剩多少、每期金額、最壞情境、離回顧日幾天），
// 模型只負責寫成白話，不准改數字、不給買賣指令、不談買點。計畫欄位沿用 plan_draft.js 的驗證。

import { calcPositionPlan } from "./position.js";
import { sanitizePlanDraft } from "./plan_draft.js";

const TRADABLE = ["TBBGOLD", "00635U", "00708L"];
const HORIZON_LABEL = { lt1: "1 年內", "1to3": "1～3 年", "3to5": "3～5 年", gt5: "5 年以上" };
const PURPOSE_LABEL = { preserve: "長期保值、分散資產", goal: "為特定目標存錢", swing: "參與金價漲跌", other: "其他" };
const REVIEW_LABEL = { month: "每個月", quarter: "每季", half: "每半年" };
const NEED_MONEY_LABEL = { no: "不會用到", maybe: "可能會用到", yes: "一定會用到" };

const round = (value, digits = 0) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

// 回傳 { ok:true, plan } 或 { ok:false, error }。code 必填且必須可交易。
export function validatePlanReviewRequest(body) {
  const raw = body?.plan;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "bad_request" };
  if (!TRADABLE.includes(raw.code)) return { ok: false, error: "bad_request" };
  const plan = sanitizePlanDraft(raw);
  delete plan.purposeNote;
  delete plan.customCondition;
  if (typeof raw.lastExtraDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.lastExtraDate)) plan.lastExtraDate = raw.lastExtraDate;
  plan.code = raw.code;
  if (typeof raw.nextReview === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.nextReview)) plan.nextReview = raw.nextReview;
  const used = Number(raw.extraUsed);
  if (Number.isInteger(used) && used >= 0 && used <= 1000) plan.extraUsed = used;
  return { ok: true, plan };
}

function daysBetween(fromIso, toIso) {
  const ms = Date.parse(toIso + "T00:00:00Z") - Date.parse(fromIso + "T00:00:00Z");
  return Number.isFinite(ms) ? Math.round(ms / 86400000) : null;
}


// 全部用站上資料與客戶計畫算出來的事實；模型只能照這些寫。
export function computePlanFacts(site, plan, todayIso) {
  const target = site?.targets?.[plan.code];
  if (!target) return { error: "找不到這個標的的資料。" };
  const digits = target.price_digits ?? 2;
  const price = target.latest?.close;
  if (!Number.isFinite(price)) return { error: "這個標的的資料不足，無法解讀。" };
  const ps = target.indicators?.pullback_stage;

  const facts = {
    標的: target.display_name,
    現價: round(price, digits),
    價格單位: plan.code === "TBBGOLD" ? "元／公克" : "元",
    ...(ps ? { 價格描述_僅供參考: `比近 30 天最高點低 ${round(ps.pullback_pct, 1)}%` } : {}),
    購買目的: PURPOSE_LABEL[plan.purpose] ?? "未填",
    預計持有: HORIZON_LABEL[plan.horizon] ?? "未填",
  };

  if (plan.lossAmount || plan.budget) {
    const pos = calcPositionPlan(site, {
      code: plan.code,
      lossAmount: plan.lossAmount,
      budget: plan.budget,
      invested: plan.invested,
      monthly: plan.monthly,
      months: plan.months,
      horizon: plan.horizon,
      extraCash: plan.extraCash,
      extraEach: plan.extraEach,
      extraUsed: plan.extraUsed,
      lastExtraDate: plan.lastExtraDate,
    });
    if (!pos.error) {
      if (pos.可接受虧損) facts.可接受虧損 = pos.可接受虧損;
      if (pos.建議黃金上限) facts.依可接受虧損算的建議上限 = pos.建議黃金上限;
      facts.黃金上限 = pos.黃金上限;
      facts.黃金上限來源 = pos.黃金上限來源;
      facts.目前已投入 = pos.目前已投入;
      facts.還可投入 = pos.還可投入;
      facts.已用掉上限的百分比 = pos.黃金上限 > 0 ? round((pos.目前已投入 / pos.黃金上限) * 100) : null;
      if (pos.超過上限) facts.超過上限 = pos.超過上限;
      if (pos.加碼現金檢查) facts.加碼現金檢查 = pos.加碼現金檢查;
      if (pos.定期定額月數檢查) facts.定期定額月數檢查 = pos.定期定額月數檢查;
      if (pos.上限檢查_扣款加加碼) facts.上限檢查_扣款加加碼 = pos.上限檢查_扣款加加碼;
      facts.上限全部投入時的最壞情境虧損 = pos.上限全部投入時的最壞情境虧損;
      facts.定期定額 = pos.定期定額;
      if (pos.加碼) {
        facts.加碼 = pos.加碼;
        if (pos.加碼條件現況) facts.加碼條件現況 = pos.加碼條件現況;
      } else {
        facts.加碼 = "沒有預留加碼現金";
      }
      if (pos.可接受虧損 && pos.黃金上限 && pos.建議黃金上限 && pos.黃金上限 > pos.建議黃金上限.依一年最壞) {
        facts.上限檢查 = "你設定的上限高於依可接受虧損算出的建議上限（一年最壞情境），下跌時虧損可能超過你能接受的金額";
      }
    }
  } else {
    facts.黃金上限 = "未填（先填可接受虧損，網站會算出建議上限）";
  }
  facts.持有期間會用到這筆錢 = NEED_MONEY_LABEL[plan.needMoney] ?? "未填";

  facts.回顧 = { 頻率: REVIEW_LABEL[plan.reviewEvery] ?? "未填" };
  if (plan.nextReview) {
    facts.回顧.下次回顧日 = plan.nextReview;
    const days = daysBetween(todayIso, plan.nextReview);
    if (days !== null) facts.回顧.距今天數 = days;
  }

  const reminders = [];
  if (plan.code === "00708L" && plan.horizon && plan.horizon !== "lt1") reminders.push("00708L 是 2 倍槓桿、每日重設，長期持有會偏離金價走勢");
  if (plan.needMoney === "yes" || plan.needMoney === "maybe") reminders.push("持有期間可能用到這筆錢，下跌時可能被迫在低點賣出");
  if (facts.超過上限) reminders.push("目前已投入超過你設定的黃金上限");
  if (facts.回顧.距今天數 !== undefined && facts.回顧.距今天數 <= 0) reminders.push("已經到了回顧日，該重新檢視計畫");
  if (reminders.length) facts.提醒 = reminders;
  facts.資料時間 = site?.generated_at ?? null;
  return facts;
}

export function buildPlanReviewPrompt(facts) {
  return `你是「金羅盤」的 AI 小幫手「金福企」。下面是程式依客戶自己的購買計畫與站上最新行情算好的事實。
請用繁體中文寫「你的計畫現在走到哪」，給客戶本人看。

規則：
1. 只能使用下面的事實，數字逐項照抄，不可改動、不可重算、不可補充事實裡沒有的資訊。
2. 寫 3～5 點，每點一行、以「・」開頭，每點 50 字內；先講上限與進度（上限多少、已投入多少、每月固定扣款多少、僅在事實明列可到上限期數時才能寫會到上限，否則照列完整期數與剩餘預算），有預留加碼現金就講加碼條件現在是否成立、已用幾次、每次多少（公克或股數加實際金額）（只說「依你的計畫，加碼條件成立／不成立」，不說「該買」），再講風險（上限全部投入時的最壞情境虧損、上限檢查），最後講回顧時間與提醒。
3. 只描述「對照你的計畫，目前是什麼狀態」，不給買賣指令、不談買點或價格會不會漲跌，不要寫「建議買進」「可以加碼」「應該賣出」「現在是好時機」。
   最壞情境是依歷史最壞跌幅估算，要寫「歷史最壞情境下」，並提醒未來可能更差。
4. 最後一行固定寫：「・以上依你的計畫與目前資料整理，要不要行動由你決定。」
5. 不要用 markdown 符號（例如 ** 或 #），對客戶用「你」。

【事實】
${JSON.stringify(facts)}`;
}

function modelText(payload) {
  const message = payload?.choices?.[0]?.message;
  if (typeof message?.content === "string") return message.content.trim();
  if (typeof payload?.response === "string") return payload.response.trim();
  return "";
}

// callModel(body) 由呼叫端注入（正式環境是 env.AI.run，測試是假函式）。
export async function reviewPlan({ site, plan, todayIso, callModel }) {
  const facts = computePlanFacts(site, plan, todayIso);
  if (facts.error) return { facts, text: facts.error };
  const payload = await callModel({
    messages: [{ role: "user", content: buildPlanReviewPrompt(facts) }],
    temperature: 0.2,
    max_completion_tokens: 600,
    chat_template_kwargs: { enable_thinking: false },
  });
  const text = modelText(payload).replace(/\*\*/g, "");
  if (!text) throw new Error("empty_reply");
  return { facts, text };
}
