import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInput } from "../src/parse.mjs";
import { audit } from "../src/audit.mjs";

const run = (text, opts) => audit(parseInput(text), { nowMs: Date.UTC(2026, 11, 19), ...opts });
const codes = (r) => r.anomalies.map((a) => a.code);

test("clean ledger reconciles exactly, verdict CLEAN", () => {
  const r = run(`id,date,amount,currency,type,fee,original_id
a1,2026-12-01T00:00:00Z,100.00,USD,income,0,
a2,2026-12-02T00:00:00Z,30.00,USD,payout,0.90,
a3,2026-12-03T00:00:00Z,10.00,USD,refund,0,a2`);
  assert.equal(r.verdict, "CLEAN");
  const t = r.totals[0];
  assert.equal(t.in, 10000n); assert.equal(t.out, 3000n);
  assert.equal(t.refunds, 1000n); assert.equal(t.fees, 90n);
  assert.equal(t.net, 7910n);
  assert.equal(t.net, t.in - t.out + t.refunds - t.fees); // identity
});

test("mixed currencies never summed together", () => {
  const r = run(`id,date,amount,currency,type
a,2026-12-01,100.00,USD,income
b,2026-12-01,1500,JPY,income
c,2026-12-01,0.00000001,BTC,income`);
  assert.deepEqual(r.totals.map((t) => [t.currency, t.net]),
    [["BTC", 1n], ["JPY", 1500n], ["USD", 10000n]]);
});

test("duplicate id and duplicate row (double payout) caught", () => {
  const r = run(`id,date,amount,currency,type,counterparty
x,2026-12-01T10:00:00Z,50.00,USD,payout,alice
x,2026-12-02T10:00:00Z,20.00,USD,payout,bob
y,2026-12-01T10:00:00Z,50.00,USD,payout,alice`);
  assert.ok(codes(r).includes("DUPLICATE_ID"));
  assert.ok(codes(r).includes("DUPLICATE_ROW"));
});

test("balance mismatch reports exact delta and resyncs", () => {
  const r = run(`id,date,amount,currency,type,balance
a,2026-12-01,100.00,USD,income,100.00
b,2026-12-02,30.00,USD,payout,65.00
c,2026-12-03,5.00,USD,payout,60.00`);
  const m = r.anomalies.find((a) => a.code === "BALANCE_MISMATCH");
  assert.ok(m.detail.includes("delta -5.00"), m.detail);
  assert.equal(r.anomalies.filter((a) => a.code === "BALANCE_MISMATCH").length, 1);
});

test("refund without original / exceeding original", () => {
  const r = run(`id,date,amount,currency,type,original_id
p1,2026-12-01,40.00,USD,payout,
r1,2026-12-02,25.00,USD,refund,p1
r2,2026-12-03,20.00,USD,refund,p1
r3,2026-12-04,9.00,USD,refund,ghost`);
  assert.ok(codes(r).includes("REFUND_EXCEEDS_ORIGINAL")); // 25+20 > 40
  assert.ok(codes(r).includes("REFUND_WITHOUT_ORIGINAL"));
});

test("expected-total reconciliation with exact delta", () => {
  const csv = "id,date,amount,currency,type\na,2026-12-01,10.00,USD,income";
  assert.equal(run(csv, { expected: { USD: "10.00" } }).verdict, "CLEAN");
  const bad = run(csv, { expected: { USD: "9.99" } });
  assert.ok(codes(bad).includes("EXPECTED_TOTAL_MISMATCH"));
  assert.equal(bad.reconciliation[0].delta, 1n);
});

test("pending and failed rows kept out of settled net", () => {
  const r = run(`id,date,amount,currency,type
a,2026-12-01,100.00,USD,income
b,2026-12-02,40.00,USD,pending_payout
c,2026-12-03,999.00,USD,failed_payout`);
  const t = r.totals[0];
  assert.equal(t.net, 10000n);
  assert.equal(t.pendingNet, -4000n);
  assert.ok(codes(r).includes("PENDING_NOT_SETTLED"));
  assert.ok(codes(r).includes("EXCLUDED_STATUS"));
});

test("sign/type conflict flagged, sign wins", () => {
  const r = run("id,date,amount,currency,type\na,2026-12-01,-5.00,USD,income");
  assert.ok(codes(r).includes("SIGN_TYPE_CONFLICT"));
  assert.equal(r.totals[0].net, -500n);
});

test("fee exceeding amount, negative fee, zero amount, sequence gap", () => {
  const r = run(`id,date,amount,currency,type,fee
1,2026-12-01,10.00,USD,payout,12.00
2,2026-12-02,10.00,USD,payout,-1.00
4,2026-12-03,0.00,USD,payout,0`);
  for (const c of ["FEE_EXCEEDS_AMOUNT", "NEGATIVE_FEE", "ZERO_AMOUNT", "SEQUENCE_GAP"]) {
    assert.ok(codes(r).includes(c), c);
  }
});

test("unparseable amount excluded from totals but counted, verdict not CLEAN", () => {
  const r = run("id,date,amount,currency,type\na,2026-12-01,banana,USD,income\nb,2026-12-01,5.00,USD,income");
  assert.equal(r.totals[0].net, 500n);
  assert.equal(r.rowsExcluded, 1);
  assert.equal(r.verdict, "ANOMALIES_FOUND");
});

test("empty input is UNREADABLE, not CLEAN", () => {
  assert.equal(run("").verdict, "UNREADABLE");
  assert.equal(run("id,amount\n").verdict, "UNREADABLE");
});

test("out-of-order and future dates flagged", () => {
  const r = run(`id,date,amount,currency,type
a,2026-12-10,5.00,USD,income
b,2026-12-01,5.00,USD,income
c,2027-06-01,5.00,USD,income`);
  assert.ok(codes(r).includes("OUT_OF_ORDER_DATE"));
  assert.ok(codes(r).includes("FUTURE_DATE"));
});

test("deterministic: same input, byte-identical anomaly order", () => {
  const csv = "id,date,amount,currency,type\nb,03/04/2026,1,234,USD,payout\na,bad,xyz,ZZZ,refund";
  const one = JSON.stringify(run(csv).anomalies);
  const two = JSON.stringify(run(csv).anomalies);
  assert.equal(one, two);
});

test("huge ledger: text report caps anomaly list, counts by code", async () => {
  const { renderText } = await import("../src/report.mjs");
  const rows = ["id,date,amount,currency,type,counterparty"];
  for (let i = 0; i < 500; i++) {
    rows.push(`x,2026-12-01T00:00:00Z,5.00,USD,payout,alice`);
  }
  const text = renderText(run(rows.join("\n")));
  assert.ok(text.includes("more (full list in --json)"));
  assert.ok(text.includes("DUPLICATE_ID×499"));
  assert.ok(text.split("\n").length < 230);
});
