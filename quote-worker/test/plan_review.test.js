import test from "node:test";
import assert from "node:assert/strict";
import { buildPlanReviewPrompt, computePlanFacts, reviewPlan, validatePlanReviewRequest } from "../src/plan_review.js";

function site(close = 4131, priorLow = { price: 4092, days_ago: 93 }) {
  return {
    generated_at: "2026-11-28T03:00:00+00:00",
    targets: {
      TBBGOLD: {
        code: "TBBGOLD",
        display_name: "台企銀黃金存摺",
        price_digits: 0,
        pullback_scale: 1,
        latest: { close },
        indicators: {
          pullback_stage: { stage: "加碼 20%（前提：出現止跌）", pullback_pct: ((4403 - close) / 4403) * 100, recent_high: 4403 },
          prior_low: priorLow,
          prior_low_broken: priorLow === null,
        },
      },
    },
  };
}

const PLAN = { code: "TBBGOLD", purpose: "goal", horizon: "3to5", lossAmount: 30000, invested: 40000, entry: "m12", needMoney: "no", reviewEvery: "quarter", nextReview: "2027-02-28" };

test("validatePlanReviewRequest：標的必須可交易；其他欄位沿用計畫草稿的驗證，非法值被丟掉", () => {
  assert.equal(validatePlanReviewRequest({ plan: { ...PLAN, code: "GCF" } }).error, "bad_request");
  assert.equal(validatePlanReviewRequest({}).error, "bad_request");
  const { plan } = validatePlanReviewRequest({ plan: { ...PLAN, budget: -1, horizon: "forever", entry: "dip", nextReview: "明天", advice: "全買" } });
  assert.equal(plan.code, "TBBGOLD");
  assert.equal(plan.budget, undefined);
  assert.equal(plan.horizon, undefined);
  assert.equal(plan.entry, undefined);
  assert.equal(plan.nextReview, undefined);
  assert.equal(plan.advice, undefined);
  assert.equal(plan.lossAmount, 30000);
});

test("computePlanFacts：上限、已投入、還可投入、每期金額、最壞情境、回顧天數；沒有觸發價", () => {
  const facts = computePlanFacts(site(), PLAN, "2026-11-28");
  assert.equal(facts.現價, 4131);
  assert.deepEqual(facts.依可接受虧損算的建議上限, { 依一年最壞: 103000, 依歷史最大跌幅: 68000 });
  assert.equal(facts.黃金上限, 103000);
  assert.equal(facts.目前已投入, 40000);
  assert.equal(facts.還可投入, 63000);
  assert.equal(facts.已用掉上限的百分比, 39);
  assert.deepEqual(facts.進場方式, { 方式: "分 12 個月買進", 每月固定扣款: 8583, 期數: 12, 依已投入約還剩期數: 7, 每期約公克: 2.08 });
  assert.deepEqual(facts.上限全部投入時的最壞情境虧損, { 一年最壞: 29973, 歷史最大跌幅: 45732 });
  assert.equal(facts.回顧.距今天數, 92);
  assert.match(facts.價格描述_僅供參考, /6\.2%/);
  assert.equal(facts.下一個觸發價, undefined);
  assert.equal(facts.提醒, undefined);
});

test("computePlanFacts：自設上限高於建議、已投入超過上限、回顧日已過、會用到這筆錢時加上說明與提醒", () => {
  const facts = computePlanFacts(site(), { ...PLAN, budget: 50000, lossAmount: 5000, invested: 60000, needMoney: "yes", nextReview: "2026-11-01" }, "2026-11-28");
  assert.equal(facts.黃金上限, 50000);
  assert.equal(facts.超過上限, 10000);
  assert.match(facts.上限檢查, /高於/);
  assert.equal(facts.提醒.length, 3);
  assert.ok(facts.提醒.some((r) => r.includes("回顧日")));
});

test("computePlanFacts：沒填虧損也沒填上限時提示先填；找不到標的回錯誤", () => {
  const facts = computePlanFacts(site(), { code: "TBBGOLD" }, "2026-11-28");
  assert.match(facts.黃金上限, /未填/);
  assert.match(computePlanFacts({ targets: {} }, { code: "TBBGOLD" }, "2026-11-28").error, /找不到/);
});

test("buildPlanReviewPrompt：要求照抄數字、不給指令、不談買點、最壞情境要註明、固定結尾", () => {
  const prompt = buildPlanReviewPrompt(computePlanFacts(site(), PLAN, "2026-11-28"));
  assert.ok(prompt.includes("數字逐項照抄"));
  assert.ok(prompt.includes("不給買賣指令"));
  assert.ok(prompt.includes("不談買點"));
  assert.ok(prompt.includes("歷史最壞情境下"));
  assert.ok(prompt.includes("要不要行動由你決定"));
  assert.ok(prompt.includes('"還可投入":63000'));
});

test("reviewPlan：關閉思考、回傳事實與去掉 markdown 的文字；空回覆丟錯；標的不存在不呼叫模型", async () => {
  const bodies = [];
  const result = await reviewPlan({
    site: site(),
    plan: PLAN,
    todayIso: "2026-11-28",
    callModel: async (body) => {
      bodies.push(body);
      return { choices: [{ message: { content: "・**你的黃金上限是 103,000 元**" } }] };
    },
  });
  assert.equal(result.text, "・你的黃金上限是 103,000 元");
  assert.equal(result.facts.黃金上限, 103000);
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

test("computePlanFacts：有加碼預算時列出加碼設定與條件現況（跌破布林下緣）", () => {
  const s = site(3900);
  s.targets.TBBGOLD.indicators.bollinger = { lower: 3950, upper: 4400 };
  const facts = computePlanFacts(s, { ...PLAN, extraPct: 30, extraUsed: 2 }, "2026-11-28");
  assert.equal(facts.進場方式.加碼預算.已用次數, 2);
  assert.equal(facts.加碼條件現況.跌破布林下緣, true);
  assert.equal(validatePlanReviewRequest({ plan: { ...PLAN, extraPct: 30, extraUsed: 9 } }).plan.extraUsed, undefined);
});
