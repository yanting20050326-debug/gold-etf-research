import test from "node:test";
import assert from "node:assert/strict";
import { buildPlanReviewPrompt, computePlanFacts, reviewPlan, validatePlanReviewRequest } from "../src/plan_review.js";

function site(close = 41.31, priorLow = { price: 40.92, days_ago: 93 }) {
  return {
    generated_at: "2026-11-28T03:00:00+00:00",
    targets: {
      "00635U": {
        code: "00635U",
        display_name: "元大S&P黃金",
        pullback_scale: 1,
        latest: { close },
        indicators: {
          pullback_stage: { stage: "加碼 20%（前提：出現止跌）", pullback_pct: ((44.03 - close) / 44.03) * 100, recent_high: 44.03 },
          prior_low: priorLow,
          prior_low_broken: priorLow === null,
        },
      },
    },
  };
}

const PLAN = { code: "00635U", purpose: "goal", horizon: "3to5", lossAmount: 30000, invested: 40000, entry: "m12", reviewEvery: "quarter", nextReview: "2027-02-28" };

test("validatePlanReviewRequest：標的必須可交易；其他欄位沿用計畫草稿的驗證，非法值被丟掉", () => {
  assert.equal(validatePlanReviewRequest({ plan: { ...PLAN, code: "GCF" } }).error, "bad_request");
  assert.equal(validatePlanReviewRequest({}).error, "bad_request");
  const { plan } = validatePlanReviewRequest({ plan: { ...PLAN, budget: -1, horizon: "forever", entry: "dip", nextReview: "明天", advice: "全買" } });
  assert.equal(plan.code, "00635U");
  assert.equal(plan.budget, undefined);
  assert.equal(plan.horizon, undefined);
  assert.equal(plan.entry, undefined);
  assert.equal(plan.nextReview, undefined);
  assert.equal(plan.advice, undefined);
  assert.equal(plan.lossAmount, 30000);
});


test("computePlanFacts：自設上限高於建議、已投入超過上限、回顧日已過時加上說明與提醒", () => {
  const facts = computePlanFacts(site(), { ...PLAN, budget: 50000, lossAmount: 5000, invested: 60000, nextReview: "2026-11-01" }, "2026-11-28");
  assert.equal(facts.黃金上限, 50000);
  assert.equal(facts.超過上限, 10000);
  assert.match(facts.上限檢查, /高於/);
  assert.equal(facts.提醒.length, 2);
  assert.ok(facts.提醒.some((r) => r.includes("回顧日")));
});

test("computePlanFacts：沒填虧損也沒填上限時提示先填；找不到標的回錯誤", () => {
  const facts = computePlanFacts(site(), { code: "00635U" }, "2026-11-28");
  assert.match(facts.黃金上限, /未填/);
  assert.match(computePlanFacts({ targets: {} }, { code: "00635U" }, "2026-11-28").error, /找不到/);
});

test("buildPlanReviewPrompt：要求照抄數字、不給指令、不談買點、最壞情境要註明、固定結尾", () => {
  const prompt = buildPlanReviewPrompt(computePlanFacts(site(), PLAN, "2026-11-28"));
  assert.ok(prompt.includes("數字逐項照抄"));
  assert.ok(prompt.includes("不給買賣指令"));
  assert.ok(prompt.includes("不談買點"));
  assert.ok(prompt.includes("歷史最壞情境下"));
  assert.ok(prompt.includes("要不要行動由你決定"));
  assert.ok(prompt.includes('"還可投入":54000'));
});

test("reviewPlan：關閉思考、回傳事實與去掉 markdown 的文字；空回覆丟錯；標的不存在不呼叫模型", async () => {
  const bodies = [];
  const result = await reviewPlan({
    site: site(),
    plan: PLAN,
    todayIso: "2026-11-28",
    callModel: async (body) => {
      bodies.push(body);
      return { choices: [{ message: { content: "・**你的黃金上限是 94,000 元**" } }] };
    },
  });
  assert.equal(result.text, "・你的黃金上限是 94,000 元");
  assert.equal(result.facts.黃金上限, 94000);
  assert.equal(bodies[0].chat_template_kwargs.enable_thinking, false);

  await assert.rejects(
    reviewPlan({ site: site(), plan: PLAN, todayIso: "2026-11-28", callModel: async () => ({ choices: [{ message: { content: "" } }] }) }),
    /empty_reply/
  );
  let called = false;
  const missing = await reviewPlan({ site: { targets: {} }, plan: PLAN, todayIso: "2026-11-28", callModel: async () => (called = true) });
  assert.match(missing.text, /找不到/);
  assert.equal(called, false);
});



test("computePlanFacts：有預留加碼現金時列出加碼與三個條件的現況", () => {
  const s = site(39);
  s.targets["00635U"].indicators.add_signal = { rsi14: 36.2, macd_hist: -0.05, macd_hist_prev: -0.08, vol_ratio: 1.4, rsi_ok: true, macd_turn_ok: true, vol_ok: true, met: 3, all_ok: true };
  const facts = computePlanFacts(s, { ...PLAN, extraCash: 30000, extraEach: 10000, extraUsed: 2 }, "2026-11-28");
  assert.equal(facts.加碼.已用次數, 2);
  assert.equal(facts.加碼.每次加碼股數, 256); // 10000 ÷ 39
  assert.equal(facts.加碼條件現況.三個都達標, true);
  assert.equal(facts.加碼條件現況.條件[0].現值, 36.2);
  assert.equal(facts.加碼條件現況.加碼條件成立, false); // 已用 2 次但沒填上次加碼日期，間隔無法確認
});

test("computePlanFacts：上限、已投入、每月扣款與約幾個月到上限、回顧天數；沒有加碼時註明", () => {
  const facts = computePlanFacts(site(), { ...PLAN, monthly: 6000 }, "2026-11-28");
  assert.equal(facts.黃金上限, 94000);
  assert.equal(facts.還可投入, 54000);
  assert.equal(facts.定期定額.每月固定扣款, 6000);
  assert.equal(facts.定期定額.約幾個月扣完定期定額額度, 9);
  assert.equal(facts.加碼, "沒有預留加碼現金");
  assert.equal(computePlanFacts(site(), PLAN, "2026-11-28").定期定額, "每月扣款金額未填");
  assert.equal(facts.回顧.距今天數, 92);
});
