import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPayload, parseTbbDayPage } from "../src/quotes.js";

// 與 tests/test_fetch_tbb_gold.py 同一份樣本，確保 Worker 與建站程式解析結果一致。
const page = (records, size = 1) =>
  "<script>var data = " +
  `{"log":{},"msgCode":"FE0001","result":true,"data":{"REC":{"data":[${records}]},"SIZE":${size}},"Detail":"N"};` +
  ' var holiday_flag = "0" if(true){}</script>';

const RECORD =
  '{"PRICE2":"12,657","PRICE1":"6,360","QTIME":"10:08:37",' +
  '"LASTDATE":"20261117","LASTTIME":"101008","GOLDPRICEID":"1151117100837",' +
  '"SPRICE":"4,080","QDATE":"115/11/17","BPRICE":"4,126"}';

test("台企銀當日牌價：BPRICE 是本行賣出（你買進），SPRICE 是本行買進", () => {
  assert.deepEqual(parseTbbDayPage(page(RECORD)), {
    close: 4126,
    buy: 4080,
    quote_date: "20261117",
    quote_time: "10:10:08",
    is_realtime: true,
  });
});

test("台企銀假日（REC 空、SIZE 0）回 null，不是錯誤", () => {
  const holiday =
    'var data = {"msgCode":"FE0001","message":"系統錯誤","result":true,' +
    '"data":{"REC":{},"SIZE":0},"Detail":"N"};\n var holiday_flag = "Y";';
  assert.equal(parseTbbDayPage(holiday), null);
});

test("台企銀頁面改版或欄位缺漏時丟錯，不把錯位的數字當牌價", () => {
  assert.throws(() => parseTbbDayPage("<html>maintenance</html>"));
  assert.throws(() => parseTbbDayPage('var data = {"result":true};\n var holiday_flag = "N";'));
  assert.throws(() => parseTbbDayPage(page('{"LASTDATE":"20261117","LASTTIME":"101008","SPRICE":"4,080"}')));
  // 買進價高於賣出價代表欄位對調，拒絕解析
  assert.throws(() => parseTbbDayPage(page(RECORD.replace('"SPRICE":"4,080"', '"SPRICE":"4,200"'))));
});

test("buildPayload 帶上台企銀牌價", () => {
  const now = new Date("2026-12-11T02:00:00Z");
  const p = buildPayload({}, null, now, { close: 3928 });
  assert.deepEqual(p.quotes, { TBBGOLD: { close: 3928 } });
});
