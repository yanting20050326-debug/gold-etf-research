// AI 小幫手的核心邏輯（純函式，不碰網路，方便單元測試）。
//
// 設計原則：
// - 「算數」交給這裡的函式，不交給語言模型：黃金上限、每期金額、成本比較都是確定性的計算，
//   模型只負責用白話解釋結果，避免它自己心算出錯。
// - 只根據站上已發布的資料與下面寫死的、已查證的開戶規則回答，不知道就說不知道。
// - 不給買賣指令；紀律是「先決定黃金上限，每月定期定額是基本，甜蜜點用預留現金加碼」（見 position.js）。

import { addConditions, ADD_BACKTEST_NOTE, ADD_RULE_TEXT, calcPositionPlan, RISK_REF } from "./position.js";

export const ALLOWED_ORIGINS = [
  "https://yanting20050326-debug.github.io",
  "http://localhost:4321",
  "http://127.0.0.1:4321",
];

export const LIMITS = {
  maxMessages: 8,
  maxMessageChars: 500, // 使用者每則
  maxAssistantChars: 1500, // 小幫手自己的回覆（上限試算會比較長），下一輪會被帶回來
  maxTotalChars: 5000,
  perIpWindowSeconds: 600,
  perIpMaxRequests: 15,
  // Workers AI 免費額度是每天 10,000 Neurons；實測一次對話約 35～60 Neurons，所以全站每日上限抓 200 次。
  dailyMaxRequests: 200,
  maxToolRounds: 3,
};

const round = (value, digits = 2) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

// ---- 請求驗證 -----------------------------------------------------------

export function isAllowedOrigin(origin) {
  return typeof origin === "string" && ALLOWED_ORIGINS.includes(origin);
}

// 回傳 { ok:true, messages, code } 或 { ok:false, error }。
export function validateChatRequest(body) {
  if (!body || typeof body !== "object") return { ok: false, error: "bad_request" };
  const { messages, code } = body;
  if (!Array.isArray(messages) || messages.length === 0) return { ok: false, error: "bad_request" };
  if (messages.length > LIMITS.maxMessages) return { ok: false, error: "too_many_messages" };
  let total = 0;
  const cleaned = [];
  for (const m of messages) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") {
      return { ok: false, error: "bad_request" };
    }
    const content = m.content.trim();
    if (!content) return { ok: false, error: "bad_request" };
    const maxChars = m.role === "assistant" ? LIMITS.maxAssistantChars : LIMITS.maxMessageChars;
    if (content.length > maxChars) return { ok: false, error: "message_too_long" };
    total += content.length;
    cleaned.push({ role: m.role, content });
  }
  if (total > LIMITS.maxTotalChars) return { ok: false, error: "message_too_long" };
  if (cleaned[cleaned.length - 1].role !== "user") return { ok: false, error: "bad_request" };
  return { ok: true, messages: cleaned, code: typeof code === "string" ? code : null };
}

// ---- 站上資料摘要（給模型當背景，也給工具計算用）--------------------------

function changePct(target) {
  const ref = target.latest?.prev_close;
  const price = target.latest?.close;
  if (!ref || price === null || price === undefined) return null;
  return round(((price - ref) / ref) * 100, 2);
}

const orNull = (value, digits) => (value === null || value === undefined ? null : round(value, digits));

export function summarizeTarget(target) {
  const ind = target.indicators ?? {};
  const ps = ind.pullback_stage;
  return {
    代碼: target.code,
    名稱: target.display_name,
    單位: target.unit ?? (target.code === "GCF" ? "美元／盎司" : "元"),
    現價: target.latest?.close ?? null,
    今日漲跌幅_百分比: changePct(target),
    價格類型: target.latest?.is_realtime ? "盤中即時價" : "最近收盤價",
    槓桿倍數: target.pullback_scale ?? 1,
    從30日高點回檔_百分比: ps ? round(ps.pullback_pct, 2) : null,
    三十日高點: ps ? ps.recent_high : null,
    RSI14: orNull(ind.rsi14, 1),
    MA20: orNull(ind.ma20, 2),
    布林通道: ind.bollinger ? { 下緣: orNull(ind.bollinger.lower, 2), 上緣: orNull(ind.bollinger.upper, 2) } : null,
    布林Z值: orNull(ind.bollinger?.z, 2),
    加碼條件檢查: addConditions(target),
    今日AI推測: target.ai_summary?.text ?? null,
  };
}

export function buildSnapshot(site) {
  const targets = {};
  for (const [code, target] of Object.entries(site?.targets ?? {})) {
    targets[code] = summarizeTarget(target);
  }
  return { 資料產生時間: site?.generated_at ?? null, 標的: targets, 影響金價的因素: summarizeDrivers(site?.market_drivers) };
}

// 市場數字（程式算）＋國際新聞綜合（AI 搜尋，附來源與日期）。沒有就回 null。
function summarizeDrivers(drivers) {
  if (!drivers) return null;
  const 市場數字 = (drivers.indicators ?? []).map((i) => ({
    名稱: i.name,
    數值: i.value,
    五日變化: i.change_5d,
    單位: i.change_mode === "abs" ? "百分點" : "%",
    對金價: i.impact,
    說明: i.reason,
  }));
  const news = drivers.news;
  const 國際新聞綜合 = news
    ? {
        整理日期: news.generated_date,
        綜合: news.overall,
        各面向: (news.factors ?? []).map((f) => `${f.name}（${f.view}）：${f.summary}`),
        來源: (news.sources ?? []).map((s) => s.domain ?? s.title),
      }
    : null;
  return { 市場數字, 國際新聞綜合 };
}

// ---- 工具：部位上限、每月定期定額與加碼（計算在 position.js）--------------------

export { calcPositionPlan };

// ---- 工具：00635U 交易成本試算 ------------------------------------------

export function compareCosts(site, args) {
  const amount = args?.amount === undefined || args?.amount === null ? 100000 : Number(args.amount);
  const discount = args?.broker_fee_discount === undefined || args?.broker_fee_discount === null ? 1 : Number(args.broker_fee_discount);
  if (!Number.isFinite(amount) || amount <= 0) return { error: "請提供大於 0 的金額（新台幣）。" };
  if (!Number.isFinite(discount) || discount <= 0 || discount > 1) return { error: "券商手續費折扣請用 0 到 1 之間的數字，例如 6 折填 0.6。" };
  const brokerFeePct = 0.1425 * discount; // 單邊
  const taxPct = 0.1;
  const roundTripPct = brokerFeePct * 2 + taxPct;
  return {
    投入金額: amount,
    "00635U": {
      進出一趟成本_百分比: round(roundTripPct, 3),
      進出一趟成本_金額: round((amount * roundTripPct) / 100, 0),
      計算假設: `券商手續費 0.1425%×${discount} 買賣各一次，加賣出時證交稅 0.1%（一般規定，實際以券商公告為準）`,
      未計入: "ETF 的經理費與保管費（已內含在淨值）、買賣價差、期貨轉倉成本（2015 年上市以來平均每年比國際金價少約 3.4%）。",
    },
    結論提示: "短進短出看『進出一趟成本』；長期持有還要看 ETF 內含費用與轉倉成本。",
  };
}

// ---- 工具宣告（給模型的 function calling）-------------------------------

export const TOOL_DECLARATIONS = [
  {
    name: "calc_position_plan",
    description: "依站上紀律，用可接受虧損或黃金上限試算：建議上限（兩種最壞情境）、還可投入多少、每月扣款約幾個月扣完定期定額額度（上限 − 預留加碼現金），以及預留加碼現金每次可加碼多少。使用者問買多少、怎麼分批、預算怎麼放時呼叫。",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "標的代碼：00635U（元大S&P黃金）。國際金價 GCF 無法直接買賣。" },
        lossAmount: { type: "number", description: "最多能接受虧多少錢，新台幣元；使用者沒說就不要填。" },
        budget: { type: "number", description: "黃金上限（最多放多少錢），新台幣元。「10 萬」填 100000。" },
        invested: { type: "number", description: "目前已經投入多少，新台幣元；沒說就不要填。" },
      },
      required: ["code"],
    },
  },
  {
    name: "check_add_signal",
    description: "檢查依站上紀律現在適不適合加碼：RSI14 ≤ 40、MACD 柱狀體比前一天高、近期波動放大，三個條件逐項列出。使用者問現在能不能買、適不適合加碼時呼叫。",
    parameters: {
      type: "object",
      properties: { code: { type: "string", description: "標的代碼：00635U（預設）、GCF（國際金價）或 TBBGOLD（台企銀黃金存摺）。" } },
    },
  },
  {
    name: "compare_costs",
    description: "試算買賣 00635U 進出一趟的交易成本（手續費與證交稅）。使用者問成本、手續費、划不划算時呼叫。",
    parameters: {
      type: "object",
      properties: {
        amount: { type: "number", description: "投入金額，新台幣元；沒指定就不要填。" },
        broker_fee_discount: { type: "number", description: "券商手續費折扣，0 到 1，例如 6 折填 0.6；沒指定就不要填。" },
      },
    },
  },
];

// 現在適不適合加碼：程式檢查三個條件，模型只負責講。
export function checkAddSignal(site, args = {}) {
  const code = ["GCF", "TBBGOLD"].includes(args.code) ? args.code : "00635U";
  const target = site?.targets?.[code];
  if (!target) return { error: `找不到標的 ${code}` };
  const cond = addConditions(target);
  if (!cond) return { error: "資料不足，無法檢查加碼條件" };
  const miss = cond.條件.filter((c) => !c.達標).map((c) => c.名稱);
  const ma20 = target.indicators?.ma20;
  return {
    標的: `${target.display_name}（${code}）`,
    計算基準: "最近確認收盤價",
    ...cond,
    結論: cond.三個都達標 ? "三個條件都達標：依紀律，這是可以加碼的時候" : `目前不適合加碼：三個條件達標 ${cond.達標數} 個，還沒達標的是${miss.join("、")}`,
    ...(Number.isFinite(ma20) ? { 出場參考: `漲回 20 日均線約 ${round(ma20, 2)} 附近，或跌 5% 停損，最多抱 20 個交易日` } : {}),
    其他規則: "兩次加碼至少隔 10 個交易日；加碼用購買計畫裡預留的現金",
    ...(code === "GCF" ? { 提醒: "國際金價本身無法在台灣直接買賣，實際加碼請看 00635U" } : {}),
    ...(code === "TBBGOLD" ? { 提醒: "存摺用每日賣出牌價計算，沒有單獨回測；進出一趟要付買賣價差（約 1% 上下），比 00635U 的交易成本高，短線獲利可能被價差吃掉" } : {}),
    回測說明: ADD_BACKTEST_NOTE,
  };
}

export function buildAddPrompt(result, question) {
  return `你是「金羅盤」的 AI 小幫手「GOLDA」。使用者問：「${question}」
下面是程式依站上加碼紀律（${ADD_RULE_TEXT}）剛檢查好的結果。請用繁體中文直接回答他。

規則：
1. 第一句先講結論（照抄「結論」）。
2. 接著三個條件各一行：名稱、現值、門檻、有沒有達標（✓／✗），數字照抄，不可改動。
3. 有「出場參考」就講一行；有「提醒」一定要講一行（照意思說，不可省略）；最後一行簡短講回測說明的重點（一年約 2 次、樣本少、不保證有效）。
4. 不說「你該買」「你該賣」，要不要加碼由他決定；不預測價格。條列時每行以「・」開頭，不用 markdown 符號，對使用者用「你」，200 字內。

【結果】
${JSON.stringify(result)}`;
}

export function runTool(name, args, site) {
  if (name === "calc_position_plan") return calcPositionPlan(site, args);
  if (name === "check_add_signal") return checkAddSignal(site, args);
  if (name === "compare_costs") return compareCosts(site, args);
  return { error: `未知的工具 ${name}` };
}

// ---- 提示詞 --------------------------------------------------------------

// 新手開戶資訊：一般規定，以各券商公告為準。
const ONBOARDING_FACTS = `【新手開戶資訊（一般規定，以各券商公告為準）】
- 買黃金 ETF 00635U：需要證券帳戶，可向任一家券商開戶（多數券商提供線上開戶，需身分證與第二證件、銀行帳戶）。買賣有券商手續費（0.1425%，常有折扣）與賣出時證交稅 0.1%。
- 00635U：追蹤 COMEX 黃金期貨，無槓桿；要付管理費與期貨換月成本，2015 年上市以來平均每年比國際金價少約 3.4%。
- 國際金價（COMEX）是 00635U 的定價基礎，本身無法在台灣交易所直接買賣。

【網站上的「我的黃金購買計畫」（儀表板下方，或頁首「我的購買計畫」按鈕）】
這區的標語是「看懂再出手，計畫陪你走」：不是只提醒有風險，而是陪使用者寫下一份可變動的購買計畫，共四步：
1. 購買目的：為什麼買、預計持有多久。
2. 投入邊界：先填「最多能接受虧多少錢」，網站用 00635U 的最壞跌幅（一年最壞 ${RISK_REF["00635U"].y1}%、最大跌幅 ${RISK_REF["00635U"].max}%；國際金價本身是 ${RISK_REF.GCF.y1}%、${RISK_REF.GCF.max}%，00635U 另計 ETF 成本）算出建議的黃金上限，兩個都列出，客戶自己選或手動調整；再填目前已投入多少。同一區塊會列出下跌情境：上限全部投入時，價格跌 10%、20%、一年最壞、歷史最大跌幅時可能虧多少。
3. 定期定額與加碼：客戶先填定期定額月數與每月扣款金額，每月一定執行，不因漲跌暫停；預留加碼現金＝黃金上限 − 每月扣款 × 月數，由網站自動算出，扣完就回顧計畫（本站不提供一次買進）。加碼的目的：定期定額不可能每次都買在相對低點，所以技術面到甜蜜點時，用上限裡預留的現金加碼、把平均成本往下攤；條件是${ADD_RULE_TEXT}，次數不限、每次加碼金額由客戶自訂（用到預留現金用完），兩次至少隔 10 個已確認交易日，沒用到的現金就留著。不可把其他回測設定的結果當作本計畫績效。網站不預測價格、不提供買賣時點。
4. 檢視時間：多久回顧一次、下次回顧日，以及收入變動、大筆支出、目的改變、虧損超過可接受金額、黃金市值超過上限等情況出現時要重新檢視計畫。
最壞跌幅為什麼不同（使用者問起時照這裡說明，不要自己推算）：國際金價：${RISK_REF.GCF.why}${RISK_REF["00635U"].why}${RISK_REF.etfNote}00635U 的數字是推算值，不是真的發生過的跌幅。
計畫區最上面有「用一句話建立計畫」：使用者用一句話描述（例如「五年後存教育基金，最多能接受虧 3 萬，已經買了 5 萬，每月扣 5000，另外留 3 萬跌的時候加碼」），GOLDA 會自動填好欄位並用黃框標出，使用者再確認、修改。
填完可以複製文字或列印存成 PDF；內容只存在使用者自己的瀏覽器。使用者問怎麼規劃、怎麼開始，且這題沒有試算結果時，可以引導他去填這份計畫。`;

export function buildPositionPrompt(result, question) {
  return `你是「金羅盤」的 AI 小幫手「GOLDA」。使用者問：「${question}」
下面是程式依站上紀律（先決定黃金上限、每月定期定額、甜蜜點加碼、定期檢視）剛算好的結果。請用繁體中文直接回答他。

規則：
1. 只能用下面的結果，數字照抄，不可改動、不可重算、不可補充結果裡沒有的資訊。
2. 有「建議黃金上限」就先講兩個上限（依一年最壞、依歷史最大跌幅）；沒有就講他設定的黃金上限。接著講還可投入多少，再講「定期定額」：每月固定扣款、定期定額額度與約幾個月扣完（沒填每月扣款就請他提供）；有「加碼」就講預留加碼現金、每次加碼多少與條件。
3. 最後一行提醒：上限依歷史最壞跌幅估算，未來可能跌得更深；定期定額每月照常執行，加碼現金包含在上限內。
4. 定期定額＝每月扣款金額固定，用「每月固定扣款 N 元」講。加碼只講「每次加碼股數」加「每次加碼實際金額」，例如「300 股（約 11,400 元）」，不要提預留金額；有「預留加碼現金不足」就照抄這個提醒；有加碼就說明加碼條件、每次多少、最多幾次。
5. 金額寫成千分位加「元」，例如 103000 寫「103,000 元」（只是格式，數值不變）。
6. 不給買賣指令、不談買點或價格會不會漲。條列時每行以「・」開頭，不用 markdown 符號，對使用者用「你」，250 字內。

【結果】
${JSON.stringify(result)}`;
}

export function buildSystemPrompt(snapshot, focusCode, planned = null) {
  const focusTarget = focusCode ? snapshot.標的[focusCode] : null;
  const focus = focusTarget ? `使用者目前在看的標的：${focusTarget.名稱}（${focusCode}）。\n` : "";
  const calc = planned
    ? `\n【本題試算結果】（程式剛算好，用的參數：${JSON.stringify(planned.args)}。回答時數字逐項照抄，不可改動、不可重算，若結果含 error，把原因白話告訴使用者）\n${JSON.stringify(planned.result)}\n這一題必須直接用上面的試算結果回答：有「建議黃金上限」就先講兩個上限數字，再講還可投入多少、每月扣款與約幾個月到上限，最後提醒上限依歷史最壞跌幅估算、未來可能更差。不要只叫使用者去填計畫。\n`
    : "";
  return `你是「金羅盤」網站的 AI 小幫手，名字叫「GOLDA」，用繁體中文、白話、簡短地回答關於黃金（國際金價、黃金 ETF 00635U）的問題。自我介紹時說「我是 GOLDA」。

規則：
1. 只根據下面【站上資料】、工具計算結果與【新手開戶資訊】回答；沒有的資訊就說不知道，不要編造。【站上資料】的「影響金價的因素」裡有市場數字與「國際新聞綜合」（程式每天抓國際新聞標題、AI 整理、附來源）；被問到新聞或金價為什麼漲跌時，只能引用這份整理並說出整理日期與來源名稱，不要自己補充其他新聞或事件。
2. 不給買賣指令，不說「你該買」「你該賣」，也不預測買點。站上的紀律是「先決定黃金上限，每月定期定額是基本；${ADD_RULE_TEXT}時，用預留現金加碼攤低成本；定期檢視」。被問到「現在可以買嗎、適合加碼嗎」時，照站上資料的「加碼條件檢查」逐項說明三個條件哪些達標、哪些沒有，並說依紀律目前適不適合加碼；要不要加碼由他決定。
3. 要算數（黃金上限、每期金額、成本比較）一律呼叫工具，不要自己心算；數字必須逐項照抄工具結果，並講清楚假設（上限是用歷史最壞跌幅估算，未來可能更差）。上限試算需要「可接受虧損」或「上限金額」，使用者都沒說就先問他，不要自己假設。
4. 解釋指標時先講它代表什麼，再講目前數字落在哪一區、意味著什麼；數字大小的意義要說清楚。只講資料與指標定義支持的結論，數字沒到門檻就不能說到了（例如 RSI 要低於 30 才叫超賣、高於 70 才叫超熱，37 只是偏低），也不要自己補上資料裡沒有的原因或走勢預測。
5. 回答控制在 200 字內，除非是上限試算；先給結論再補充。使用者問到站外或無關的話題，禮貌拉回黃金與本站功能。
6. 國際金價（COMEX）無法在台灣直接買賣，要提醒使用者改看追蹤金價的 00635U。
7. 站上的所有價格僅供參考：00635U 為盤中報價；國際金價約延遲 10 分鐘。
8. 輸出純文字：條列時每行以「・」開頭，不要用表格、標題或 markdown 符號（例如 ** 、# 、* 、-）。對使用者用「你」，不要用「您」。

${focus}【站上資料】
${JSON.stringify(snapshot)}
${ONBOARDING_FACTS}
${calc}`;
}

// ---- 速率限制 --------------------------------------------------------------

// KV 免費額度每天 1,000 次寫入，所以每次聊天只寫兩次（IP 視窗 + 當日總量），並設全站每日上限。
export async function checkRateLimit(kv, ip, now = new Date()) {
  if (!kv) return { ok: true };
  const windowKey = `rl:ip:${ip}:${Math.floor(now.getTime() / 1000 / LIMITS.perIpWindowSeconds)}`;
  const dayKey = `rl:day:${now.toISOString().slice(0, 10)}`;
  const [ipCount, dayCount] = await Promise.all([kv.get(windowKey), kv.get(dayKey)]);
  if (Number(dayCount ?? 0) >= LIMITS.dailyMaxRequests) return { ok: false, error: "daily_limit" };
  if (Number(ipCount ?? 0) >= LIMITS.perIpMaxRequests) return { ok: false, error: "rate_limited" };
  await Promise.all([
    kv.put(windowKey, String(Number(ipCount ?? 0) + 1), { expirationTtl: LIMITS.perIpWindowSeconds + 60 }),
    kv.put(dayKey, String(Number(dayCount ?? 0) + 1), { expirationTtl: 60 * 60 * 36 }),
  ]);
  return { ok: true };
}

// ---- 與 Workers AI 的對話迴圈 -----------------------------------------------

// Cloudflare Workers AI（binding `AI`）：免金鑰，每天有免費 Neurons 額度。
// 這個模型支援 function calling，請求／回應格式與 OpenAI chat completions 相容。
export const AI_MODEL = "@cf/google/gemma-4-26b-a4b-it";

function toToolDefinitions() {
  return TOOL_DECLARATIONS.map((declaration) => ({ type: "function", function: declaration }));
}

// 把模型回的工具呼叫整理成 { id, name, args }；arguments 可能是 JSON 字串或物件，壞掉就當空參數。
function normalizeToolCalls(rawCalls) {
  return (Array.isArray(rawCalls) ? rawCalls : []).map((call, index) => {
    const fn = call?.function ?? call;
    let args = fn?.arguments ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    return { id: call?.id ?? `call_${index}`, name: String(fn?.name ?? ""), args: args && typeof args === "object" ? args : {} };
  });
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) return content.map((part) => part?.text ?? "").join("").trim();
  return "";
}

// ---- 由程式預先試算 ---------------------------------------------------------
//
// 實測小模型不會乖乖呼叫工具、會直接編數字（分批與成本全算錯）；要求「必須呼叫」又會被轉到
// 另一個不吃「關閉思考」設定的後端，token 全花在思考上。所以算數這件事不交給模型：
// 程式用關鍵字判斷題目、自己解析金額，先跑工具，再把結果放進提示詞，模型只負責用白話講。

const CN_DIGITS = { 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function chineseNumber(text) {
  if (/^\d+$/.test(text)) return Number(text);
  if (text === "十") return 10;
  const tens = text.match(/^([一二兩三四五六七八九])?十([一二三四五六七八九])?$/);
  if (tens) return (tens[1] ? CN_DIGITS[tens[1]] : 1) * 10 + (tens[2] ? CN_DIGITS[tens[2]] : 0);
  return CN_DIGITS[text] ?? null;
}

// 「10 萬」「十萬」「5.5 萬」「100,000 元」→ 新台幣元；沒提到金額回 null。
export function parseAmount(text) {
  const wan = String(text).match(/(\d+(?:\.\d+)?|[一二兩三四五六七八九十]+)\s*萬/);
  if (wan) {
    const n = /^[\d.]+$/.test(wan[1]) ? Number(wan[1]) : chineseNumber(wan[1]);
    if (n && Number.isFinite(n)) return Math.round(n * 10000);
  }
  const yuan = String(text).match(/(\d[\d,]{3,})\s*(?:元|塊|NT)/i);
  if (yuan) return Number(yuan[1].replace(/,/g, ""));
  return null;
}

// 「6 折」→ 0.6、「6.5 折」→ 0.65、「65 折」→ 0.65；沒提到回 null。
export function parseDiscount(text) {
  const m = String(text).match(/(\d+(?:\.\d+)?)\s*折/);
  if (!m) return null;
  const n = Number(m[1]);
  const value = n > 10 ? n / 100 : n / 10;
  return value > 0 && value <= 1 ? value : null;
}

function parseCode(text, focusCode) {
  // 只有 00635U 可以試算；問到國際金價（GCF）時照樣算 00635U，由回答提醒國際金價無法直接買賣。
  return "00635U";
}

// 看最近一則使用者訊息（金額可以往前找一則，應付「那 5 萬呢？」這種追問），回傳 { name, args, result } 或 null。
export function planToolRun(messages, focusCode, site) {
  const users = messages.filter((m) => m.role === "user").map((m) => m.content);
  const last = users[users.length - 1] ?? "";
  const previous = users[users.length - 2] ?? "";
  // 以最新一句為準；最新一句沒提的數字才往前一則找（「那 5 萬呢？」用 5 萬，「那 6 折呢？」沿用上一題金額）。
  const latestFirst = (parse) => parse(last) ?? parse(previous);

  const wantsCost = /成本|划算|手續費|價差|便宜|哪個(比較)?(好|低|省)/i.test(last);
  const wantsPlan = /分批|分幾|試算|預算|上限|虧|怎麼買|怎麼分|買多少|幾公克|幾張|\d+\s*[萬元]|[一二兩三四五六七八九十]+\s*萬/.test(last);

  if (wantsCost) {
    const args = {};
    const amount = latestFirst(parseAmount);
    const discount = latestFirst(parseDiscount);
    if (amount) args.amount = amount;
    if (discount) args.broker_fee_discount = discount;
    return { name: "compare_costs", args, result: compareCosts(site, args) };
  }
  const wantsAdd = /加碼|適合買|可以買|能買|該買|進場|買點|現在.{0,4}買/.test(last);
  if (wantsAdd && !(wantsPlan && latestFirst(parseAmount))) {
    const args = { code: /存摺|台企|TBB/i.test(last) ? "TBBGOLD" : /國際金價|COMEX|GCF/i.test(last) ? "GCF" : "00635U" };
    return { name: "check_add_signal", args, result: checkAddSignal(site, args) };
  }
  if (wantsPlan) {
    const amount = latestFirst(parseAmount);
    if (!amount) return null; // 沒有金額就讓模型去問
    // 「最多虧 5 萬」「能接受損失 3 萬」→ 可接受虧損；其餘金額當作黃金上限。
    const isLoss = /虧|損失|賠/.test(last) || (!parseAmount(last) && /虧|損失|賠/.test(previous));
    const args = { code: parseCode(last, focusCode), ...(isLoss ? { lossAmount: amount } : { budget: amount }) };
    const both = `${previous}
${last}`;
    // 「每月扣 5000」「每個月定期定額 3 千」「每月 1 萬」→ 每月扣款
    const monthlyMatch = both.match(/每\s*個?\s*月[^，。,\d一二兩三四五六七八九十]{0,8}(\d[\d,]*(?:\.\d+)?|[一二兩三四五六七八九十]+)\s*(萬|千|元|塊)?/);
    if (monthlyMatch) {
      const base = /^[\d.,]+$/.test(monthlyMatch[1]) ? Number(monthlyMatch[1].replace(/,/g, "")) : chineseNumber(monthlyMatch[1]);
      const mult = monthlyMatch[2] === "萬" ? 10000 : monthlyMatch[2] === "千" ? 1000 : 1;
      if (base && Number.isFinite(base)) args.monthly = Math.round(base * mult);
    }
    // 「扣 24 個月」「分 18 個月」「扣兩年」→ 定期定額月數（「每月」不算）
    const monthsMatch = both.match(/(?<!每\s*)(\d+|[一二兩三四五六七八九十]+)\s*(個月|年)/);
    if (monthsMatch && !args.monthly) {
      const n = /^\d+$/.test(monthsMatch[1]) ? Number(monthsMatch[1]) : chineseNumber(monthsMatch[1]);
      if (n) args.months = monthsMatch[2] === "年" ? n * 12 : n;
    }
    // 「另外留 3 萬跌的時候加碼」→ 預留加碼現金
    const extraMatch = both.match(/(?:留|預留|準備|另外)[^，。,]{0,6}?((?:\d+(?:\.\d+)?|[一二兩三四五六七八九十]+)\s*萬|\d[\d,]{3,}\s*元)[^，。,]{0,10}(?:加碼|跌)/);
    if (extraMatch) {
      const extraCash = parseAmount(extraMatch[1]);
      if (extraCash) args.extraCash = extraCash;
    }
    // 「每次加碼 1 萬」「每次 5000 元」→ 每次加碼金額
    const eachMatch = both.match(/每次(?:加碼)?\s*((?:\d+(?:\.\d+)?|[一二兩三四五六七八九十]+)\s*萬|\d[\d,]{2,}\s*元?)/);
    if (eachMatch) {
      const v = parseAmount(eachMatch[1]) ?? Number(eachMatch[1].replace(/[,元\s]/g, ""));
      if (Number.isFinite(v) && v > 0) args.extraEach = v;
    }
    return { name: "calc_position_plan", args, result: calcPositionPlan(site, args) };
  }
  return null;
}

// 呼叫模型，遇到 tool_calls 就在本地執行工具再把結果送回去，最多 maxToolRounds 輪。
// callModel(body) 由呼叫端注入（正式環境是 env.AI.run，測試是假函式）。
export async function runConversation({ messages, site, focusCode, callModel }) {
  const snapshot = buildSnapshot(site);
  const planned = planToolRun(messages, focusCode, site);
  // 上限試算：長系統提示下模型常不照結果講、改叫人去填計畫，所以改用專用的短提示（跟 /review 同做法）。
  if ((planned?.name === "calc_position_plan" || planned?.name === "check_add_signal") && !planned.result?.error) {
    const question = messages.filter((m) => m.role === "user").pop()?.content ?? "";
    const build = planned.name === "check_add_signal" ? buildAddPrompt : buildPositionPrompt;
    const payload = await callModel({
      messages: [{ role: "user", content: build(planned.result, question) }],
      temperature: 0.2,
      max_completion_tokens: 700,
      chat_template_kwargs: { enable_thinking: false },
    });
    const text = messageText(payload?.choices?.[0]?.message ?? payload) || (typeof payload?.response === "string" ? payload.response.trim() : "");
    if (!text) throw new Error("empty_reply");
    return text;
  }
  const conversation = [{ role: "system", content: buildSystemPrompt(snapshot, focusCode, planned) }, ...messages];
  // 實測模型常忽略系統提示裡的試算結果、改叫使用者去填計畫；把結果也附在最後一則使用者訊息後面，它才會照著講。
  if (planned && !planned.result?.error) {
    const last = conversation[conversation.length - 1];
    conversation[conversation.length - 1] = {
      ...last,
      content: `${last.content}\n\n（程式已算好這題的結果，請直接依這份結果回答，數字照抄：${JSON.stringify(planned.result)}）`,
    };
  }
  // 關掉思考模式：推理模型會先把 token 花在 reasoning_content，content 還沒開始寫預算就用完了，
  // 而且思考的 token 也會吃掉每日免費額度。
  // 已經預先試算好就不給工具（模型只需要把結果講清楚）；否則保留工具讓它在需要時自己呼叫。
  const baseBody = {
    ...(planned ? {} : { tools: toToolDefinitions(), tool_choice: "auto" }),
    temperature: 0.3,
    max_completion_tokens: 900,
    chat_template_kwargs: { enable_thinking: false },
  };

  for (let toolRound = 0; toolRound <= LIMITS.maxToolRounds; toolRound++) {
    const payload = await callModel({ ...baseBody, messages: conversation });
    const message = payload?.choices?.[0]?.message ?? payload;
    const calls = normalizeToolCalls(message?.tool_calls);
    if (calls.length === 0) {
      const text = messageText(message) || (typeof payload?.response === "string" ? payload.response.trim() : "");
      if (!text) throw new Error("empty_reply");
      return text;
    }
    if (toolRound === LIMITS.maxToolRounds) throw new Error("too_many_tool_rounds");
    conversation.push({
      role: "assistant",
      content: messageText(message),
      tool_calls: calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })),
    });
    for (const call of calls) {
      conversation.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(runTool(call.name, call.args, site)) });
    }
  }
  throw new Error("too_many_tool_rounds");
}
