import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {readFileSync} from "node:fs";
import {extraSignal, calcPositionPlan, RISK_REF as WORKER_RISK} from "../src/position.js";
import {validatePlanReviewRequest, reviewPlan} from "../src/plan_review.js";

// Windows checkout 可能是 CRLF：先統一換行，下面切割初始化程式的標記才找得到。
const template = readFileSync(new URL("../../static/dashboard_template.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const script = template.match(/<script>([\s\S]+)<\/script>/)[1].split("\nrenderDisclaimer();\ncurrentTargetCode =")[0];

function sandbox() {
  const ctx = vm.createContext({localStorage: {getItem: () => null}, document: {}, setTimeout: () => 0, Intl});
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
  assert.equal(out.facts.定期定額.約幾個月扣完定期定額額度, undefined);
});

test("browser review sends the minimal schema and computes the same remainder", () => {
  const run = sandbox();
  assert.equal(run(`
    const p = {code:"TBBGOLD", budget:200000, monthly:3000, months:66, purposeNote:"private", customCondition:"private"};
    const sent = reviewFields(p); const dca = entryAmounts(p, 200000, 200000);
    [sent.code,sent.budget,"purposeNote" in sent,"customCondition" in sent,dca.fullPeriods,dca.remainder,dca.monthsToCap===null].join(",")
  `), "TBBGOLD,200000,false,false,66,2000,true");
});

test("holiday gap counts ten confirmed sessions; condition follows the composite score (>= 65)", () => {
  const run = sandbox();
  assert.equal(run(`
    const rows = ${JSON.stringify(observed)};
    const target = {chart:rows.slice(0,9), latest:{close:36.9,is_realtime:true}, indicators:{technical_score:{composite:70}}};
    SITE_DATA.targets["00635U"] = target;
    const plan = {code:"00635U",lastExtraDate:"2027-02-01",extraUsed:1};
    const gapBefore = extraStatus(plan).ready;
    target.chart = rows; target.indicators.technical_score.composite = 64;
    const above = extraStatus(plan).ready;
    target.indicators.technical_score.composite = 65;
    [gapBefore,above,extraStatus(plan).ready,extraStatus(plan).daysSince].join(",")
  `), "false,false,true,10");
  const plan = {lastExtraDate:"2027-02-01", used:1};
  const target = {chart:observed.slice(0,9),latest:{close:36.9,is_realtime:true},indicators:{technical_score:{composite:70}}};
  assert.equal(extraSignal(target,plan.lastExtraDate,plan.used).加碼條件成立,false);
  target.chart = observed; target.indicators.technical_score.composite = 64;
  assert.equal(extraSignal(target,plan.lastExtraDate,plan.used).加碼條件成立,false);
  target.indicators.technical_score.composite = 65;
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

test("months and monthly come first: top-up reserve = cap − monthly × months, page and Worker agree", () => {
  const run = sandbox();
  const plan = {code:"TBBGOLD", budget:200000, monthly:3000, months:60, extraEach:8000};
  const page = JSON.parse(run(`
    SITE_DATA.targets = {...SITE_DATA.targets, TBBGOLD:{code:"TBBGOLD", latest:{close:3888, is_realtime:false}, chart:[]}};
    const r = derivedReserve(${JSON.stringify(plan)}, 200000);
    const a = entryAmounts({...${JSON.stringify(plan)}, extraCash:String(r.extraCash)}, 200000, 200000);
    JSON.stringify({reserve:r.extraCash, dcaCap:a.dcaCap, toCap:a.monthsToCap, noMonths:entryAmounts({code:"TBBGOLD", monthly:3000}, 200000, 200000)})
  `));
  assert.deepEqual(page, {reserve:20000, dcaCap:180000, toCap:60, noMonths:null});
  const site = {targets:{TBBGOLD:{display_name:"黃金存摺", latest:{close:3888}}}};
  // 另外傳來的加碼現金（例如舊計畫存的 50,000）不採用，以上限 − 每月扣款 × 月數為準
  const worker = calcPositionPlan(site, {...plan, extraCash:50000});
  assert.equal(worker.加碼.預留加碼現金_包含在上限內, page.reserve);
  assert.equal(worker.定期定額.定期定額額度, page.dcaCap);
  assert.equal(worker.定期定額.約幾個月扣完定期定額額度, page.toCap);
});

test("COMEX: an official daily close is not overwritten by older minute quotes from the same session", () => {
  const run = sandbox();
  assert.equal(run(`
    const official = () => ({code:"GCF", latest:{trading_date:"2026-12-04", close:4200, prev_close:4150, is_realtime:false, quote_time:null, session_closed:true}});
    const r = (q) => { const t = official(); return applyLiveQuote(t, q) + "/" + t.latest.close; };
    // 盤中建站：當天那一根只是暫時值（session_closed:false），同一盤較新的分鐘價照常更新
    const live = {code:"GCF", latest:{trading_date:"2026-12-04", close:4160, is_realtime:true, quote_time:"2026-12-04 22:00", session_closed:false}};
    const liveOk = applyLiveQuote(live, {quote_time:"2026-12-04 22:30", close:4170}) + "/" + live.latest.close;
    const liveOld = applyLiveQuote(live, {quote_time:"2026-12-04 21:00", close:4150}) + "/" + live.latest.close;
    [r({quote_time:"2026-12-05 05:59", close:4180}), r({quote_time:"2026-12-04 22:30", close:4170}),
     r({quote_time:"2026-12-07 07:05", close:4210}), liveOk, liveOld,
     comexSessionDate(quoteStamp({quote_time:"2026-07-03 04:59"}))].join(",")
  `), "false/4200,false/4200,true/4210,true/4170,false/4170,2026-07-02");
});

test("TBB passbook: Worker quote replaces the built price only when listed later; a new day keeps yesterday as the reference", () => {
  const run = sandbox();
  assert.equal(run(`
    const built = () => ({code:"TBBGOLD", latest:{trading_date:"2026-12-11", close:3928, prev_close:4035, is_realtime:false, quote_time:null},
      passbook_quote:{sell:3928, buy:3884, spread:44, listed_at:"2026-12-11 09:05:00"}});
    const t = built();
    const later = applyTbbQuote(t, {close:3907, buy:3863, quote_date:"20261211", quote_time:"10:20:09"}, "2026-12-11", quoteStamp({quote_date:"20261211", quote_time:"10:20:09"}));
    const sameDay = [t.latest.close, t.latest.prev_close, t.passbook_quote.buy, t.passbook_quote.listed_at].join("|");
    const older = applyLiveQuote(t, {close:3950, buy:3900, quote_date:"20261211", quote_time:"09:00:00"});
    const swapped = applyLiveQuote(built(), {close:3900, buy:3950, quote_date:"20261211", quote_time:"11:00:00"});
    const n = built();
    const nextDay = applyLiveQuote(n, {close:3990, buy:3945, quote_date:"20261214", quote_time:"09:01:00"});
    [later, sameDay, older, swapped, nextDay, n.latest.trading_date, n.latest.prev_close].join(",")
  `), "true,3907|4035|3863|2026-12-11 10:20:09,false,false,true,2026-12-14,3928");
});

test("cap includes top-up cash: page and Worker split the cap the same way; invested counts top-ups", () => {
  const run = sandbox();
  const plan = {code:"TBBGOLD", budget:150000, extraCash:30000, extraEach:8000, extraUsed:1, invested:20000, monthly:5000, months:24};
  const page = JSON.parse(run(`
    SITE_DATA.targets = {...SITE_DATA.targets, TBBGOLD:{code:"TBBGOLD", latest:{close:3888, is_realtime:false}, chart:[]}};
    const a = entryAmounts(${JSON.stringify(plan)}, 130000, 150000);
    JSON.stringify({dcaCap:a.dcaCap, dcaLeft:a.dcaLeft, full:a.fullPeriods, rest:a.remainder, extraLeft:a.extraLeft, actual:a.extraActualEach})
  `));
  const site = {targets:{TBBGOLD:{display_name:"黃金存摺", latest:{close:3888}}}};
  const worker = calcPositionPlan(site, plan);
  // 每次加碼 2 公克 × 3,888 = 7,776；定期定額已扣 = 20,000 − 7,776 = 12,224；額度 120,000 − 12,224 = 107,776
  assert.deepEqual(page, {dcaCap:120000, dcaLeft:107776, full:21, rest:2776, extraLeft:22224, actual:7776});
  assert.equal(worker.定期定額.定期定額額度, page.dcaCap);
  assert.equal(worker.定期定額.不超過上限的完整扣款期數, page.full);
  assert.equal(worker.定期定額.剩餘預算, page.rest);
  assert.equal(worker.加碼.還沒用的加碼現金, page.extraLeft);
  assert.equal(run(`derivedReserve({budget:150000, monthly:5000, months:24}, 150000).extraCash`), 30000); // 150000 − 5000 × 24
});

test("plan guards: months must fit the holding period; monthly × months over the cap is flagged and leaves no top-up cash", () => {
  const run = sandbox();
  assert.equal(run(`[monthsOk({horizon:"1to3", months:"36"}), monthsOk({horizon:"1to3", months:"48"}), monthsOk({horizon:"lt1", months:"12"}),
    monthsOk({horizon:"gt5", months:"59"}), entryAmounts({code:"00635U", horizon:"1to3", months:"48"}, 120000, 120000)].join(",")`),
    "true,false,true,false,");
  const site = {targets:{TBBGOLD:{display_name:"黃金存摺", latest:{close:3888}}}};
  const over = calcPositionPlan(site, {code:"TBBGOLD", budget:150000, monthly:5000, months:36, extraCash:40000, horizon:"1to3"});
  assert.match(over.上限檢查_扣款總額, /180000 元，超過黃金上限 150000/);
  assert.equal(over.加碼, undefined);
  assert.equal(run(`JSON.stringify(derivedReserve({horizon:"1to3", monthly:5000, months:36}, 150000))`),
    JSON.stringify({months:36, each:5000, dcaTotal:180000, extraCash:0, over:30000}));
  const bad = calcPositionPlan(site, {code:"TBBGOLD", budget:150000, months:48, horizon:"1to3"});
  assert.match(bad.定期定額月數檢查, /12～36/);
  assert.equal(bad.定期定額, "每月扣款金額未填");
});

test("a live quote without its own previous close keeps the reference price for the same day", () => {
  const run = sandbox();
  assert.equal(run(`
    const t = {code:"GCF", latest:{trading_date:"2026-12-11", close:3668.8, prev_close:3801.8, is_realtime:true, quote_time:"2026-12-11 10:41"}};
    const a = applyLiveQuote(t, {quote_time:"2026-12-11 10:50", close:3670.6});
    const keep = t.latest.prev_close;
    const b = applyLiveQuote(t, {quote_time:"2026-12-11 11:00", close:3672});
    [a, keep, b, t.latest.prev_close, Math.round(priceInfo(t).pct * 100) / 100].join(",")
  `), "true,3801.8,true,3801.8,-3.41");
});

test("old plans: step-3 conditions move into the step-5 review triggers and keep the user's choices", () => {
  const run = sandbox();
  assert.equal(run(`
    const load = (saved) => { localStorage.getItem = () => JSON.stringify(saved); const p = loadPlan(); return [p.triggers.overCap, p.triggers.loss, p.conditions === undefined].join("/"); };
    [load({conditions:{keepSchedule:true, overCap:false, lossLimit:true}, triggers:{income:true, loss:false}}),
     load({conditions:{overCap:true, lossLimit:false}, triggers:{loss:false}}),
     load({triggers:{overCap:false, loss:true}})].join(",")
  `), "false/true/true,true/false/true,false/true/true");
});

test("worst-case drops and their reasons are identical on the page and the Worker", () => {
  const run = sandbox();
  for (const code of ["TBBGOLD", "00635U", "00708L"]) {
    assert.deepEqual(JSON.parse(run(`JSON.stringify(riskFor("${code}"))`)), WORKER_RISK[code]);
  }
  assert.equal(run("RISK_REF.etfNote"), WORKER_RISK.etfNote);
});

test("cached quotes replace the build-time price before the first render, but never an older listing", () => {
  const run = sandbox();
  const out = run(`(() => {
    const tbb = (listed, close) => ({code: "TBBGOLD", latest: {trading_date: listed.slice(0, 10), close}, passbook_quote: {sell: close, buy: close - 44, listed_at: listed}});
    localStorage.getItem = () => JSON.stringify({quotes: {TBBGOLD: {close: 3966, buy: 3922, quote_date: "20261214", quote_time: "10:20:09"}}});
    const load = (target) => { SITE_DATA.targets = {TBBGOLD: target}; applyCachedQuotes(); return target.latest.close; };
    return [load(tbb("2026-12-11 15:30:00", 3922)), load(tbb("2026-12-14 11:00:00", 3980))].join(",");
  })()`);
  assert.equal(out, "3966,3980");
});
