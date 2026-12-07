import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {readFileSync} from "node:fs";
import {extraSignal} from "../src/position.js";
import {validatePlanReviewRequest, reviewPlan} from "../src/plan_review.js";

const template = readFileSync(new URL("../../static/dashboard_template.html", import.meta.url), "utf8");
const script = template.match(/<script>([\s\S]+)<\/script>/)[1].split("\nrenderDisclaimer();\ncurrentTargetCode =")[0];

function sandbox() {
  const ctx = vm.createContext({localStorage: {getItem: () => null}, document: {}, setTimeout: () => 0});
  vm.runInContext(script.replace("__DATA__", JSON.stringify({targets: {}})), ctx);
  return (source) => vm.runInContext(source, ctx);
}

const observed = [11,12,15,16,17,18,19,22,23,24].map(day => ({trading_date: "2027-02-"+day, close: 36.8}));

test("cross-version rollout: old full-plan fields never reach the AI on the new Worker", async () => {
  const plan = {code:"TBBGOLD", budget:200000, monthly:3000, purposeNote:"private note", customCondition:"private rule"};
  const checked = validatePlanReviewRequest({plan});
  assert.equal(checked.ok, true);
  const target = {display_name:"黃金存摺", latest:{close:3888}};
  const site = {targets:{TBBGOLD:target}};
  const out = await reviewPlan({plan:checked.plan, site, todayIso:"2027-02-24", callModel: async (body) => {
    assert.doesNotMatch(JSON.stringify(body), /private note|private rule/);
    return {response:"示意解讀"};
  }});
  assert.equal(out.facts.定期定額.不超過上限的完整扣款期數, 66);
  assert.equal(out.facts.定期定額.剩餘預算, 2000);
  assert.equal(out.facts.定期定額.約幾個月會到上限, undefined);
});

test("browser review sends the minimal schema and computes the same remainder", () => {
  const run = sandbox();
  assert.equal(run(`
    const p = {code:"TBBGOLD", budget:200000, monthly:3000, purposeNote:"private", customCondition:"private"};
    const sent = reviewFields(p); const dca = entryAmounts(p, 200000, 200000);
    [sent.code,sent.budget,"purposeNote" in sent,"customCondition" in sent,dca.fullPeriods,dca.remainder,dca.monthsToCap===null].join(",")
  `), "TBBGOLD,200000,false,false,66,2000,true");
});

test("holiday gap counts ten confirmed sessions, and ignores an intraday-only dip", () => {
  const run = sandbox();
  assert.equal(run(`
    const rows = ${JSON.stringify(observed)};
    const target = {chart:rows.slice(0,9), latest:{close:36.9,is_realtime:true}, indicators:{bollinger:{lower:37}}};
    SITE_DATA.targets["00635U"] = target;
    const plan = {code:"00635U",lastExtraDate:"2027-02-01",extraUsed:1};
    const gapBefore = extraStatus(plan).ready;
    target.chart = rows.map((p,i) => i === 9 ? {...p,close:37.1} : p);
    const above = extraStatus(plan).ready;
    target.chart = rows;
    [gapBefore,above,extraStatus(plan).ready,extraStatus(plan).daysSince].join(",")
  `), "false,false,true,10");
  const plan = {lastExtraDate:"2027-02-01", used:1};
  const target = {chart:observed.slice(0,9),latest:{close:36.9,is_realtime:true},indicators:{bollinger:{lower:37}}};
  assert.equal(extraSignal(target,plan.lastExtraDate,plan.used).加碼條件成立,false);
  target.chart = [...target.chart, {...observed.at(-1),close:37.1}];
  assert.equal(extraSignal(target,plan.lastExtraDate,plan.used).加碼條件成立,false);
  target.chart = observed;
  assert.equal(extraSignal(target,plan.lastExtraDate,plan.used).加碼條件成立,true);
});

test("quote overlay rejects older quotes and hides mismatched AI copy", () => {
  const run = sandbox();
  assert.equal(run(`
    const t={code:"00635U",latest:{trading_date:"2026-12-04",close:37.55,prev_close:37.37},
      ai_summary:{basis:{date:"2026-12-04",close:37.55,ref:37.37},text:"可能因素"}};
    const good=!!matchingSummary(t) && marketFacts(t).includes("+0.48%");
    const newer=applyLiveQuote(t,{quote_date:"20261207",quote_time:"09:01:00",close:38,prev_close:37.55});
    const older=applyLiveQuote(t,{quote_date:"20261204",quote_time:"13:30:00",close:37.5});
    [good,newer,older,!!matchingSummary(t),t.latest.close].join(",")
  `), "true,true,false,false,38");
});
