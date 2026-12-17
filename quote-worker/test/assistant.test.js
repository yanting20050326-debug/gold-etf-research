import test from "node:test";
import assert from "node:assert/strict";
import {
  LIMITS,
  buildAddPrompt,
  buildSnapshot,
  checkAddSignal,
  buildSystemPrompt,
  calcPositionPlan,
  checkRateLimit,
  compareCosts,
  isAllowedOrigin,
  parseAmount,
  parseDiscount,
  planToolRun,
  runConversation,
  runTool,
  validateChatRequest,
} from "../src/assistant.js";

function target(overrides = {}) {
  return {
    code: "00635U",
    display_name: "元大S&P黃金",
    pullback_scale: 1,
    latest: { close: 39.6, prev_close: 39.74, is_realtime: true },
    indicators: {
      rsi14: 36.04,
      ma20: 41.52,
      bollinger: { lower: 39.6, upper: 43.43 },
      macd: { macd: -0.72, signal: -0.7 },
      volatility_squeeze: { ratio: 0.41 },
      relative_position: { position: 0.0 },
      technical_score: { composite: 74, label: "技術面偏冷" },
      pullback_stage: { stage: "加碼 20%（前提：出現止跌）", pullback_pct: 8.0, recent_high: 43.18, hint: "已達較大回檔" },
      prior_low: null,
      prior_low_broken: true,
      stage_signals: { trend_intact: false, momentum_stabilizing: false, macd_golden_cross: false },
    },
    ai_summary: { text: "今日摘要" },
    ...overrides,
  };
}

function site() {
  return {
    generated_at: "2026-11-17T02:41:00+00:00",
    targets: {
      "00635U": target(),
      GCF: target({ code: "GCF", display_name: "國際盤黃金（COMEX）", latest: { close: 3868.8, prev_close: 3853 } }),
    },
  };
}

test("isAllowedOrigin：只放行本站與本機預覽", () => {
  assert.equal(isAllowedOrigin("https://yanting20050326-debug.github.io"), true);
  assert.equal(isAllowedOrigin("http://localhost:4321"), true);
  assert.equal(isAllowedOrigin("https://evil.example"), false);
  assert.equal(isAllowedOrigin(null), false);
  assert.equal(isAllowedOrigin("https://yanting20050326-debug.github.io.evil.example"), false);
});

test("validateChatRequest：接受合法對話並去除空白", () => {
  const out = validateChatRequest({ messages: [{ role: "user", content: "  RSI 是什麼？ " }], code: "GCF" });
  assert.deepEqual(out, { ok: true, messages: [{ role: "user", content: "RSI 是什麼？" }], code: "GCF" });
});

test("validateChatRequest：各種不合法輸入都被擋下", () => {
  const u = (content) => ({ role: "user", content });
  assert.equal(validateChatRequest(null).ok, false);
  assert.equal(validateChatRequest({ messages: [] }).ok, false);
  assert.equal(validateChatRequest({ messages: [{ role: "system", content: "x" }] }).ok, false);
  assert.equal(validateChatRequest({ messages: [u("")] }).ok, false);
  assert.equal(validateChatRequest({ messages: [{ role: "assistant", content: "hi" }] }).ok, false); // 最後一則必須是使用者
  assert.equal(validateChatRequest({ messages: [u("x".repeat(LIMITS.maxMessageChars + 1))] }).error, "message_too_long");
  assert.equal(validateChatRequest({ messages: Array(LIMITS.maxMessages + 1).fill(u("a")) }).error, "too_many_messages");
  // 小幫手自己的回覆可以比較長（分批計畫），但也有上限。
  const longReply = { role: "assistant", content: "y".repeat(LIMITS.maxAssistantChars) };
  assert.equal(validateChatRequest({ messages: [u("計畫？"), longReply, u("謝謝")] }).ok, true);
  const tooLongReply = { role: "assistant", content: "y".repeat(LIMITS.maxAssistantChars + 1) };
  assert.equal(validateChatRequest({ messages: [u("a"), tooLongReply, u("b")] }).error, "message_too_long");
  // 整段對話的總長度也有上限。
  const heavy = [u("x".repeat(500)), longReply, u("x".repeat(500)), longReply, u("x".repeat(500)), longReply, u("x")];
  assert.equal(validateChatRequest({ messages: heavy }).error, "message_too_long");
});

test("buildSnapshot：每個標的帶有現價、漲跌幅、回檔描述，不再帶紀律階段", () => {
  const snap = buildSnapshot(site());
  const etf = snap.標的["00635U"];
  assert.equal(etf.現價, 39.6);
  assert.equal(etf.今日漲跌幅_百分比, -0.35);
  assert.equal(etf.從30日高點回檔_百分比, 8);
  assert.equal(etf.回檔階段, undefined);
  assert.equal(etf.起漲前低, undefined);
  assert.equal(etf.價格類型, "盤中即時價");
  assert.equal(snap.標的.GCF.價格類型, "最近收盤價");
});



test("calcPositionPlan：00635U 用加計成本的最壞跌幅並附原因；國際金價、不存在的標的、沒給金額都回錯誤", () => {
  const etf = calcPositionPlan(site(), { code: "00635U", lossAmount: 50000 });
  assert.deepEqual(etf.建議黃金上限, { 依一年最壞: 156000, 依歷史最大跌幅: 93000 });
  assert.match(etf.歷史最壞跌幅_百分比.資料, /推算/);
  assert.equal(etf.歷史最壞跌幅_百分比.一年最壞, 32);
  assert.match(etf.歷史最壞跌幅_百分比.原因, /換月成本/);
  assert.match(calcPositionPlan(site(), { code: "GCF", budget: 1000 }).error, /無法在台灣直接買賣/);
  assert.match(calcPositionPlan(site(), { code: "NOPE", budget: 1000 }).error, /找不到標的/);
  assert.match(calcPositionPlan(site(), { code: "00635U", budget: 0 }).error, /虧多少錢/);
  assert.match(calcPositionPlan(site(), { code: "00635U", budget: "abc" }).error, /虧多少錢/);
});

test("compareCosts：00635U 用手續費加證交稅，折扣會反映", () => {
  const out = compareCosts(site(), { amount: 100000 });
  assert.equal(out["00635U"].進出一趟成本_百分比, 0.385); // 0.1425×2 + 0.1
  assert.equal(out["00635U"].進出一趟成本_金額, 385);
  const discounted = compareCosts(site(), { amount: 100000, broker_fee_discount: 0.6 });
  assert.equal(discounted["00635U"].進出一趟成本_百分比, 0.271); // 0.1425×0.6×2 + 0.1
  assert.ok(discounted["00635U"].未計入.includes("經理費"));
});

test("compareCosts：預設金額與非法輸入", () => {
  assert.equal(compareCosts(site(), {}).投入金額, 100000);
  assert.match(compareCosts(site(), { amount: -5 }).error, /金額/);
  assert.match(compareCosts(site(), { broker_fee_discount: 6 }).error, /折扣/);
});

test("runTool：分派工具，未知工具回錯誤", () => {
  assert.ok(runTool("compare_costs", {}, site())["00635U"]);
  assert.match(runTool("rm_rf", {}, site()).error, /未知/);
});

test("buildSystemPrompt：含規則、站上資料與開戶資訊，並標出目前標的", () => {
  const prompt = buildSystemPrompt(buildSnapshot(site()), "00635U");
  assert.ok(prompt.includes("不給買賣指令"));
  assert.ok(prompt.includes("一律呼叫工具"));
  assert.ok(prompt.includes("不要用表格"));
  assert.ok(prompt.includes("使用者目前在看的標的：元大S&P黃金（00635U）"));
  assert.ok(prompt.includes('"現價":39.6'));
  assert.ok(prompt.includes("向任一家券商開戶"));
  assert.ok(!/台企銀|存摺|正2/.test(prompt));
  assert.ok(!buildSystemPrompt(buildSnapshot(site()), "NOPE").includes("使用者目前在看的標的"));
});

const chatReply = (content, toolCalls) => ({
  choices: [{ message: { role: "assistant", content, ...(toolCalls ? { tool_calls: toolCalls } : {}) } }],
});
const toolCall = (name, args, id = "call_1") => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });

test("parseAmount：萬、中文數字、帶逗號的元；沒提金額回 null", () => {
  assert.equal(parseAmount("我有 10 萬元"), 100000);
  assert.equal(parseAmount("5.5萬"), 55000);
  assert.equal(parseAmount("十萬"), 100000);
  assert.equal(parseAmount("二十五萬"), 250000);
  assert.equal(parseAmount("預算 100,000 元"), 100000);
  assert.equal(parseAmount("50000塊"), 50000);
  assert.equal(parseAmount("怎麼分批"), null);
  assert.equal(parseAmount("買 5 公克"), null);
});

test("parseDiscount：6 折、6.5 折、65 折；沒提或不合理回 null", () => {
  assert.equal(parseDiscount("手續費 6 折"), 0.6);
  assert.equal(parseDiscount("6.5折"), 0.65);
  assert.equal(parseDiscount("65 折"), 0.65);
  assert.equal(parseDiscount("沒折扣"), null);
  assert.equal(parseDiscount("0 折"), null);
});


test("planToolRun：只能試算 00635U；在看國際金價時也用 00635U", () => {
  const ask = (text, focus) => planToolRun([{ role: "user", content: text }], focus, site()).args.code;
  assert.equal(ask("5 萬怎麼分批", "00635U"), "00635U");
  assert.equal(ask("5 萬怎麼分批", "GCF"), "00635U"); // 國際金價不能買賣
});

test("planToolRun：沒有預算不試算（讓模型去問）；追問『那 5 萬呢』會沿用上一題的意圖範圍", () => {
  assert.equal(planToolRun([{ role: "user", content: "我想分批買，怎麼分？" }], "00635U", site()), null);
  const followUp = planToolRun(
    [
      { role: "user", content: "10 萬怎麼分批？" },
      { role: "assistant", content: "…" },
      { role: "user", content: "那 5 萬呢？" },
    ],
    "00635U",
    site()
  );
  assert.equal(followUp.args.budget, 50000);
});

test("planToolRun：成本比較解析金額與折數，沒提就用工具預設", () => {
  const withArgs = planToolRun([{ role: "user", content: "買 00635U 成本多少？用 20 萬算，手續費 6 折" }], "00635U", site());
  assert.equal(withArgs.name, "compare_costs");
  assert.deepEqual(withArgs.args, { amount: 200000, broker_fee_discount: 0.6 });
  assert.equal(withArgs.result["00635U"].進出一趟成本_金額, 542);

  const bare = planToolRun([{ role: "user", content: "00635U 手續費划算嗎？" }], "00635U", site());
  assert.deepEqual(bare.args, {});
  assert.equal(bare.result.投入金額, 100000);
});

test("planToolRun：一般問題不預先試算", () => {
  assert.equal(planToolRun([{ role: "user", content: "RSI 是什麼？" }], "00635U", site()), null);
  assert.equal(planToolRun([{ role: "user", content: "怎麼開證券戶？" }], "00635U", site()), null);
});

test("runConversation：上限試算改用專用短提示，結果放進提示詞、不給工具（不會被它改數字）", async () => {
  const bodies = [];
  const callModel = async (body) => {
    bodies.push(body);
    return chatReply("上限 10 萬元。");
  };
  const reply = await runConversation({
    messages: [{ role: "user", content: "10 萬怎麼分批？" }],
    site: site(),
    focusCode: "00635U",
    callModel,
  });
  assert.equal(reply, "上限 10 萬元。");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].tools, undefined);
  assert.equal(bodies[0].chat_template_kwargs.enable_thinking, false); // 推理模型要關思考，否則 token 全花在思考上
  // 上限試算用專用短提示：只有一則訊息，內含使用者原問題與程式算好的結果
  assert.equal(bodies[0].messages.length, 1);
  const prompt = bodies[0].messages[0].content;
  assert.ok(prompt.includes("「10 萬怎麼分批？」"));
  assert.ok(prompt.includes('"還可投入":100000'));
  assert.ok(prompt.includes("數字照抄"));
  assert.ok(prompt.includes("不談買點"));
});

test("runConversation：一般問題給工具；模型要求呼叫時在本地執行並把結果送回", async () => {
  const bodies = [];
  const callModel = async (body) => {
    bodies.push(JSON.parse(JSON.stringify(body)));
    if (bodies.length === 1) return chatReply("", [toolCall("calc_position_plan", { code: "00635U", budget: 100000 })]);
    return chatReply("上限 10 萬元。");
  };
  const reply = await runConversation({
    messages: [{ role: "user", content: "如果照紀律，我手上資金該怎麼用？" }],
    site: site(),
    focusCode: "00635U",
    callModel,
  });
  assert.equal(reply, "上限 10 萬元。");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].tools.length, 3);
  assert.equal(bodies[0].tools[0].type, "function");
  assert.equal(bodies[0].tool_choice, "auto");
  const second = bodies[1].messages;
  const assistantTurn = second[second.length - 2];
  assert.equal(assistantTurn.role, "assistant");
  assert.equal(assistantTurn.tool_calls[0].function.name, "calc_position_plan");
  const toolTurn = second[second.length - 1];
  assert.equal(toolTurn.role, "tool");
  assert.equal(toolTurn.tool_call_id, "call_1");
  assert.equal(JSON.parse(toolTurn.content).黃金上限, 100000);
});

test("runConversation：工具參數壞掉或是物件都能處理，未知工具回錯誤給模型", async () => {
  const bodies = [];
  const callModel = async (body) => {
    bodies.push(JSON.parse(JSON.stringify(body)));
    if (bodies.length === 1) {
      return chatReply("", [
        { id: "a", type: "function", function: { name: "compare_costs", arguments: "{壞掉" } },
        { id: "b", type: "function", function: { name: "compare_costs", arguments: { amount: 50000 } } },
        { id: "c", type: "function", function: { name: "rm_rf", arguments: "{}" } },
      ]);
    }
    return chatReply("好。");
  };
  assert.equal(await runConversation({ messages: [{ role: "user", content: "hi" }], site: site(), callModel }), "好。");
  const tools = bodies[1].messages.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
  assert.equal(tools[0].投入金額, 100000); // 壞掉的參數當成沒填，用預設
  assert.equal(tools[1].投入金額, 50000);
  assert.match(tools[2].error, /未知/);
});

test("runConversation：沒有工具呼叫就直接回文字；空回覆與無限工具迴圈會丟錯", async () => {
  const text = async () => chatReply("好的。");
  assert.equal(await runConversation({ messages: [{ role: "user", content: "hi" }], site: site(), callModel: text }), "好的。");

  const parts = async () => chatReply([{ type: "text", text: "好的" }, { type: "text", text: "。" }]);
  assert.equal(await runConversation({ messages: [{ role: "user", content: "hi" }], site: site(), callModel: parts }), "好的。");

  const legacy = async () => ({ response: "舊格式也行。" });
  assert.equal(await runConversation({ messages: [{ role: "user", content: "hi" }], site: site(), callModel: legacy }), "舊格式也行。");

  const empty = async () => chatReply("");
  await assert.rejects(runConversation({ messages: [{ role: "user", content: "hi" }], site: site(), callModel: empty }), /empty_reply/);

  const forever = async () => chatReply("", [toolCall("compare_costs", {})]);
  await assert.rejects(
    runConversation({ messages: [{ role: "user", content: "hi" }], site: site(), callModel: forever }),
    /too_many_tool_rounds/
  );
});

function fakeKv(initial = {}) {
  const store = { ...initial };
  const writes = [];
  return {
    store,
    writes,
    get: async (key) => store[key] ?? null,
    put: async (key, value, opts) => {
      store[key] = value;
      writes.push({ key, value, opts });
    },
  };
}

test("checkRateLimit：每人視窗與每日總量都會擋，且每次只寫兩次 KV", async () => {
  const now = new Date("2026-11-17T03:00:00Z");
  const kv = fakeKv();
  for (let i = 0; i < LIMITS.perIpMaxRequests; i++) {
    assert.equal((await checkRateLimit(kv, "1.2.3.4", now)).ok, true);
  }
  assert.equal(kv.writes.length, LIMITS.perIpMaxRequests * 2);
  assert.deepEqual(await checkRateLimit(kv, "1.2.3.4", now), { ok: false, error: "rate_limited" });
  assert.equal((await checkRateLimit(kv, "5.6.7.8", now)).ok, true); // 別的 IP 不受影響

  const full = fakeKv({ "rl:day:2026-11-17": String(LIMITS.dailyMaxRequests) });
  assert.deepEqual(await checkRateLimit(full, "9.9.9.9", now), { ok: false, error: "daily_limit" });
  assert.deepEqual(await checkRateLimit(null, "x"), { ok: true }); // 沒有 KV 就不限制（本機測試）
});

test("buildSnapshot：帶上影響金價的因素（市場數字＋附日期與來源的新聞綜合），沒有就是 null", () => {
  const withDrivers = {
    ...site(),
    market_drivers: {
      indicators: [{ name: "美國 10 年期公債殖利率", value: 4.9, change_5d: -0.12, change_mode: "abs", impact: "偏多", reason: "殖利率下降" }],
      news: { generated_date: "2026-11-28", overall: "降息預期升溫", factors: [{ name: "利率與聯準會", view: "偏多", summary: "市場預期降息" }], sources: [{ title: "reuters.com", url: "https://x" }] },
    },
  };
  const drivers = buildSnapshot(withDrivers).影響金價的因素;
  assert.equal(drivers.市場數字[0].單位, "百分點");
  assert.equal(drivers.國際新聞綜合.整理日期, "2026-11-28");
  assert.deepEqual(drivers.國際新聞綜合.來源, ["reuters.com"]);
  assert.equal(buildSnapshot(site()).影響金價的因素, null);
  assert.ok(buildSystemPrompt(buildSnapshot(withDrivers), "00635U").includes("只能引用這份整理"));
});







test("calcPositionPlan：沒填每次加碼金額時註明", () => {
  assert.equal(calcPositionPlan(site(), { code: "00635U", budget: 30000, extraCash: 6000 }).加碼.每次加碼金額, "未填");
});

test("calcPositionPlan：由可接受虧損算出兩種上限；沒填每月扣款時註明", () => {
  const plan = calcPositionPlan(site(), { code: "00635U", lossAmount: 30000 });
  assert.deepEqual(plan.建議黃金上限, { 依一年最壞: 94000, 依歷史最大跌幅: 56000 });
  assert.equal(plan.黃金上限, 94000);
  assert.equal(plan.定期定額, "每月扣款金額未填");
  assert.equal(plan.進場方式, undefined);
});

test("calcPositionPlan：客戶自訂每月扣款，算約幾個月到上限；已投入只影響月數；超過上限會標出", () => {
  const plan = calcPositionPlan(site(), { code: "00635U", budget: 120000, invested: 30000, monthly: 5000 });
  assert.equal(plan.定期定額.每月固定扣款, 5000);
  assert.equal(plan.定期定額.約幾個月扣完定期定額額度, 18); // (120000 − 30000) ÷ 5000
  assert.equal(plan.定期定額.以現價約可買股數_每月, 126); // 5000 ÷ 39.6
  assert.deepEqual(plan.上限全部投入時的最壞情境虧損, { 一年最壞: 38400, 歷史最大跌幅: 64800 });
  const over = calcPositionPlan(site(), { code: "00635U", budget: 50000, invested: 80000, monthly: 5000 });
  assert.equal(over.超過上限, 30000);
  assert.match(over.定期定額.狀態, /已扣完/);
});

test("calcPositionPlan：加碼次數不限、每次金額客戶自訂；換算成股數，附實際金額與還可加碼幾次", () => {
  const plan = calcPositionPlan(site(), { code: "00635U", budget: 120000, monthly: 10000, extraCash: 36000, extraEach: 12000, extraUsed: 1 });
  assert.equal(plan.定期定額.每月固定扣款, 10000);
  assert.equal(plan.加碼.每次加碼股數, 303); // 12000 ÷ 39.6
  assert.equal(plan.加碼.每次加碼實際金額, 11999);
  assert.equal(plan.加碼.還沒用的加碼現金, 24001); // 36000 − 1 × 11999
  assert.equal(plan.加碼.還可以加碼約幾次, 2);
  assert.equal(plan.加碼.最多次數, undefined);
  assert.equal(calcPositionPlan(site(), { code: "00635U", budget: 120000, extraCash: 36000, extraEach: 12000, extraUsed: 5 }).加碼.還可以加碼約幾次, 0);
  // 上限已包含加碼現金：定期定額額度 = 120000 − 36000；最壞情境只看上限
  assert.equal(plan.定期定額.定期定額額度, 84000);
  assert.equal(plan.加碼.預留加碼現金_包含在上限內, 36000);
  assert.deepEqual(plan.上限全部投入時的最壞情境虧損, { 一年最壞: 38400, 歷史最大跌幅: 64800 });
  assert.equal(plan.上限加加碼現金全部投入時的最壞情境虧損, undefined);
  assert.match(calcPositionPlan(site(), { code: "00635U", budget: 30000, extraCash: 30000, monthly: 3000 }).加碼現金檢查, /不小於黃金上限/);
  assert.equal(calcPositionPlan(site(), { code: "00635U", budget: 120000, extraCash: 36000, extraEach: 12000 }).加碼.每次加碼股數, 303);
});

test("planToolRun：解析可接受虧損、上限、每月扣款與預留加碼現金", () => {
  const loss = planToolRun([{ role: "user", content: "我最多能接受虧 3 萬，黃金可以放多少？" }], "00635U", site());
  assert.deepEqual(loss.args, { code: "00635U", lossAmount: 30000 });
  const run = planToolRun([{ role: "user", content: "我上限 12 萬，每月扣 5000，另外留 3 萬跌的時候加碼，要多久？" }], "00635U", site());
  assert.deepEqual(run.args, { code: "00635U", budget: 120000, monthly: 5000, extraCash: 30000 });
  assert.equal(run.result.定期定額.約幾個月扣完定期定額額度, 18); // (120000 − 30000) ÷ 5000
  const cn = planToolRun([{ role: "user", content: "上限 10 萬，每個月定期定額三千，怎麼分批？" }], "00635U", site());
  assert.equal(cn.args.monthly, 3000);
});

test("定期定額月數由客戶決定：只填月數時每月扣款＝上限 ÷ 月數；聊天讀得出「扣兩年」「24 個月」", () => {
  const plan = calcPositionPlan(site(), { code: "00635U", budget: 120000, months: 24 });
  assert.equal(plan.定期定額.定期定額月數, 24);
  assert.equal(plan.定期定額.每月固定扣款, 5000);
  assert.equal(calcPositionPlan(site(), { code: "00635U", budget: 120000, months: 24, monthly: 6000 }).定期定額.每月固定扣款, 6000);
  const two = planToolRun([{ role: "user", content: "上限 12 萬，定期定額扣兩年，每月多少？" }], "00635U", site());
  assert.equal(two.args.months, 24);
  assert.equal(two.result.定期定額.每月固定扣款, 5000);
  assert.equal(planToolRun([{ role: "user", content: "上限 12 萬分 18 個月扣款" }], "00635U", site()).args.months, 18);
});

test("planToolRun：讀得出每次加碼金額", () => {
  const run = planToolRun([{ role: "user", content: "上限 12 萬，每月扣 5000，另外留 5 萬跌的時候加碼，每次加碼 1 萬" }], "00635U", site());
  assert.equal(run.args.extraCash, 50000);
  assert.equal(run.args.extraEach, 10000);
  assert.equal(run.result.加碼.每次加碼股數, 252); // 10000 ÷ 39.6
});

test("checkAddSignal：三個條件逐項列出並給結論；問「適合加碼嗎」走專用工具", () => {
  const s = site();
  s.targets["00635U"].indicators.add_signal = { rsi14: 52.3, macd_hist: 0.02, macd_hist_prev: 0.01, vol_ratio: 0.8, rsi_ok: false, macd_turn_ok: true, vol_ok: false, met: 1, all_ok: false };
  s.targets["00635U"].indicators.ma20 = 40.12;
  const out = checkAddSignal(s, {});
  assert.equal(out.達標數, 1);
  assert.match(out.結論, /目前不適合加碼.*跌多了、波動放大/);
  assert.equal(out.條件[0].現值, 52.3);
  assert.match(out.出場參考, /40\.12/);
  const run = planToolRun([{ role: "user", content: "現在適合加碼嗎？" }], "00635U", s);
  assert.equal(run.name, "check_add_signal");
  assert.equal(run.result.達標數, 1);
  s.targets["00635U"].indicators.add_signal = { ...s.targets["00635U"].indicators.add_signal, rsi_ok: true, vol_ok: true, met: 3, all_ok: true };
  assert.match(checkAddSignal(s, {}).結論, /三個條件都達標/);
  assert.match(checkAddSignal({ targets: {} }, {}).error, /找不到/);
  assert.match(buildAddPrompt(out, "現在適合加碼嗎？"), /先講結論/);
});
