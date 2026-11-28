// 「個人化計畫解讀」：依客戶自己的購買計畫＋站上最新行情，告訴他「你的計畫現在走到哪」。
// 跟分批試算一樣的分工：所有數字由這裡的程式算好（觸發價到了沒、離前低多遠、
// 可接受虧損對應的價位、幾個月投滿、離回顧日幾天），模型只負責把這些事實寫成白話，
// 不准改數字、不給買賣指令。計畫欄位沿用 plan_draft.js 的同一套驗證。

import { calcSplitPlan } from "./assistant.js";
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
  plan.code = raw.code;
  if (typeof raw.nextReview === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.nextReview)) plan.nextReview = raw.nextReview;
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
  const unit = plan.code === "TBBGOLD" ? "元／公克" : "元";
  const price = target.latest?.close;
  const ps = target.indicators?.pullback_stage;
  if (!Number.isFinite(price) || !ps) return { error: "這個標的的資料不足，無法解讀。" };

  const facts = {
    標的: target.display_name,
    現價: round(price, digits),
    價格單位: unit,
    從30日高點回檔_百分比: round(ps.pullback_pct, 1),
    目前階段: ps.stage,
    購買目的: PURPOSE_LABEL[plan.purpose] ?? "未填",
    預計持有: HORIZON_LABEL[plan.horizon] ?? "未填",
  };

  // 觸發價：有總預算就連同每批金額一起算（沿用分批試算的同一支程式），沒有就只列價位。
  const split = calcSplitPlan(site, { code: plan.code, budget: plan.budget ?? 100000 });
  if (!split.error) {
    facts.紀律分批 = split.分批.map((s) => ({
      階段: s.階段,
      觸發價: s.觸發價,
      ...(plan.budget ? { 這批金額: s.投入金額 } : {}),
      目前: s.目前狀態 === "回檔幅度已到" ? "已到" : "還沒到",
    }));
    const reached = facts.紀律分批.filter((s) => s.目前 === "已到").length;
    facts.價格已到觸發價的批數 = `${reached} / ${facts.紀律分批.length}`;
    const next = facts.紀律分批.find((s) => s.目前 === "還沒到");
    if (next) facts.下一個觸發價 = `${next.階段} ${next.觸發價}`;
    else facts.觸發價狀態 = "四批的觸發價都已到，紀律的最後一批要求等重新轉強";
  }
  if (!plan.budget) facts.總預算 = "未填（分批金額無法計算）";
  else facts.總預算 = plan.budget;

  const prior = target.indicators?.prior_low;
  if (prior?.price) {
    facts.起漲前低 = prior.price;
    facts.距離起漲前低_百分比 = round(((price - prior.price) / price) * 100, 1);
  } else if (target.indicators?.prior_low_broken) {
    facts.起漲前低 = "已跌破所有前低（依紀律應停止加碼、重新評估）";
  }

  if (plan.maxLossPct) {
    facts.可接受虧損 = {
      百分比: plan.maxLossPct,
      以現價估算的對應價位: round(price * (1 - plan.maxLossPct / 100), digits),
      ...(plan.budget ? { 以總預算估算的金額: round((plan.budget * plan.maxLossPct) / 100) } : {}),
    };
  }
  if (plan.monthly && plan.budget) facts.定期投入 = { 每月: plan.monthly, 約幾個月投滿總預算: Math.floor(plan.budget / plan.monthly) };
  if (plan.extra) facts.額外加碼預算 = plan.extra;
  if (plan.customCondition) facts.自訂條件 = plan.customCondition;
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
2. 寫 3～5 點，每點一行、以「・」開頭，每點 50 字內；先講目前走到哪（已到幾批、下一個觸發價），再講風險（離前低、可接受虧損的價位），最後講回顧時間與提醒。
3. 只描述「對照你的計畫，目前是什麼狀態」，不給買賣指令，不要寫「建議買進」「可以加碼」「應該賣出」。
   「已到」只代表價格到了紀律的觸發價，不代表你已經買進；要寫「價格已到第幾批的觸發價」，不可以寫「已完成」「已買進」。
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
