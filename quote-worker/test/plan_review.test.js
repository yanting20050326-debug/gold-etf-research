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

const PLAN = { code: "TBBGOLD", purpose: "goal", horizon: "3to5", budget: 200000, monthly: 3000, maxLossPct: 10, needMoney: "no", reviewEvery: "quarter", nextReview: "2027-02-28" };

test("validatePlanReviewRequest：標的必須可交易；其他欄位沿用計畫草稿的驗證，非法值被丟掉", () => {
  assert.equal(validatePlanReviewRequest({ plan: { ...PLAN, code: "GCF" } }).error, "bad_request");
  assert.equal(validatePlanReviewRequest({}).error, "bad_request");
  const { plan } = validatePlanReviewRequest({ plan: { ...PLAN, budget: -1, horizon: "forever", nextReview: "明天", advice: "全買" } });
  assert.equal(plan.code, "TBBGOLD");
  assert.equal(plan.budget, undefined);
  assert.equal(plan.horizon, undefined);
  assert.equal(plan.nextReview, undefined);
  assert.equal(plan.advice, undefined);
});

test("computePlanFacts：觸發價到了幾批、下一個觸發價、每批金額、離前低多遠、可接受虧損價位、回顧天數", () => {
  const facts = computePlanFacts(site(), PLAN, "2026-11-28");
  assert.equal(facts.現價, 4131);
  assert.equal(facts.價格已到觸發價的批數, "3 / 4"); // 4271、4227、4139 已到，4007 還沒到
  assert.equal(facts.下一個觸發價, "最後一批 4007");
  assert.deepEqual(facts.紀律分批.map((s) => s.這批金額), [40000, 40000, 40000, 80000]);
  assert.equal(facts.距離起漲前低_百分比, 0.9);
  assert.deepEqual(facts.可接受虧損, { 百分比: 10, 以現價估算的對應價位: 3718, 以總預算估算的金額: 20000 });
  assert.deepEqual(facts.定期投入, { 每月: 3000, 約幾個月投滿總預算: 66 });
  assert.equal(facts.回顧.距今天數, 92);
  assert.equal(facts.提醒, undefined);
});

test("computePlanFacts：四批都到、前低已破、回顧日已過、會用到這筆錢時加上對應說明與提醒", () => {
  const facts = computePlanFacts(site(3900, null), { ...PLAN, needMoney: "yes", nextReview: "2026-11-01" }, "2026-11-28");
  assert.equal(facts.下一個觸發價, undefined);
  assert.match(facts.觸發價狀態, /都已到/);
  assert.match(facts.起漲前低, /已跌破所有前低/);
  assert.equal(facts.提醒.length, 2);
  assert.ok(facts.提醒.some((r) => r.includes("回顧日")));
});

test("computePlanFacts：沒填總預算時不算每批金額；找不到標的回錯誤", () => {
  const facts = computePlanFacts(site(), { code: "TBBGOLD" }, "2026-11-28");
  assert.equal(facts.紀律分批[0].這批金額, undefined);
  assert.match(facts.總預算, /未填/);
  assert.match(computePlanFacts({ targets: {} }, { code: "TBBGOLD" }, "2026-11-28").error, /找不到/);
});

test("buildPlanReviewPrompt：要求照抄數字、不給指令、「已到」不等於已買進、固定結尾", () => {
  const prompt = buildPlanReviewPrompt(computePlanFacts(site(), PLAN, "2026-11-28"));
  assert.ok(prompt.includes("數字逐項照抄"));
  assert.ok(prompt.includes("不給買賣指令"));
  assert.ok(prompt.includes("不代表你已經買進"));
  assert.ok(prompt.includes("要不要行動由你決定"));
  assert.ok(prompt.includes('"下一個觸發價":"最後一批 4007"'));
});

test("reviewPlan：關閉思考、回傳事實與去掉 markdown 的文字；空回覆丟錯；標的不存在不呼叫模型", async () => {
  const bodies = [];
  const result = await reviewPlan({
    site: site(),
    plan: PLAN,
    todayIso: "2026-11-28",
    callModel: async (body) => {
      bodies.push(body);
      return { choices: [{ message: { content: "・**價格已到第 3 批的觸發價**" } }] };
    },
  });
  assert.equal(result.text, "・價格已到第 3 批的觸發價");
  assert.equal(result.facts.價格已到觸發價的批數, "3 / 4");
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
