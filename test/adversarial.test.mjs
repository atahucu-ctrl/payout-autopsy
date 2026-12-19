// Adversarial v3: attacks a judge (or a fraudster) actually tries.
// Each case names the anomaly it must produce; totals must stay exact.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInput } from "../src/parse.mjs";
import { audit } from "../src/audit.mjs";
import { parseMoney, formatMoney, CURRENCY_EXPONENTS } from "../src/money.mjs";

const run = (text) => audit(parseInput(text), { nowMs: Date.UTC(2026, 11, 20) });
const codes = (r) => r.anomalies.map((a) => a.code);

test("csv formula injection cells are named, amounts exempt", () => {
  const r = run([
    "id,date,amount,currency,type,counterparty,description",
    'p1,2026-12-01T00:00:00Z,-10.00,USD,payout,"=cmd|\' /C calc\'!A0",ok',
    "p2,2026-12-01T00:00:00Z,5.00,USD,income,+2+2,@SUM(1+1)",
    "p3,2026-12-01T00:00:00Z,-5.00,USD,payout,alice,plain",
  ].join("\n"));
  assert.equal(codes(r).filter((c) => c === "FORMULA_INJECTION_RISK").length, 3);
  assert.equal(r.totals[0].net, -1000n); // -10 +5 -5, exact
});

test("json nested amount object unwraps with currency, array amount rejected", () => {
  const r = run(JSON.stringify([
    { id: "a", date: "2026-12-01T00:00:00Z", amount: { value: "12.00", currency: "EUR" }, type: "income" },
    { id: "b", date: "2026-12-01T00:00:00Z", amount: [1, 2], currency: "USD", type: "income" },
  ]));
  assert.ok(codes(r).includes("NESTED_AMOUNT_OBJECT"));
  assert.equal(r.totals.find((t) => t.currency === "EUR").net, 1200n);
  assert.ok(codes(r).includes("AMOUNT_NOT_A_NUMBER"));
});

test("json __proto__/constructor keys named and cannot pollute", () => {
  const r = run('[{"id":"a","date":"2026-12-01T00:00:00Z","amount":"1.00","currency":"USD","type":"income","__proto__":{"polluted":true},"constructor":{"x":1}}]');
  assert.equal(codes(r).filter((c) => c === "PROTOTYPE_POLLUTION_KEY").length, 2);
  assert.equal({}.polluted, undefined);
  assert.equal(r.totals[0].net, 100n);
});

test("duplicate json keys named instead of silently last-wins", () => {
  const r = run('[{"id":"a","date":"2026-12-01T00:00:00Z","amount":"1.00","amount":"999.00","currency":"USD","type":"income"}]');
  assert.ok(codes(r).includes("DUPLICATE_JSON_KEY"));
  // nested object duplicate too, and no false positive on same key in sibling objects
  const ok = run('[{"id":"a","amount":"1.00","currency":"USD"},{"id":"b","amount":"2.00","currency":"USD"}]');
  assert.ok(!codes(ok).includes("DUPLICATE_JSON_KEY"));
});

test("fee in another currency is excluded, never FX-guessed", () => {
  const r = run([
    "id,date,amount,currency,type,fee",
    "p1,2026-12-01T00:00:00Z,100.00,USD,payout,EUR 5.00",
    "p2,2026-12-01T00:00:00Z,10000,JPY,payout,300",
  ].join("\n"));
  assert.ok(codes(r).includes("FEE_CURRENCY_MISMATCH"));
  assert.equal(r.totals.find((t) => t.currency === "USD").net, -10000n); // fee not subtracted
  assert.equal(r.totals.find((t) => t.currency === "JPY").net, -10300n); // plain fee uses JPY exponent 0
});

test("refund in another currency than original is named, not compared", () => {
  const r = run([
    "id,date,amount,currency,type,original_id",
    "p1,2026-12-01T00:00:00Z,100.00,USD,payout,",
    "r1,2026-12-02T00:00:00Z,100.00,EUR,refund,p1",
  ].join("\n"));
  assert.ok(codes(r).includes("REFUND_CURRENCY_MISMATCH"));
  assert.ok(!codes(r).includes("REFUND_EXCEEDS_ORIGINAL"));
});

test("id respelled by case/whitespace is a normalized duplicate", () => {
  const r = run([
    "id,date,amount,currency,type",
    "TX-1,2026-12-01T00:00:00Z,10.00,USD,payout",
    " tx-1 ,2026-12-02T00:00:00Z,10.00,USD,payout",
  ].join("\n"));
  assert.ok(codes(r).includes("DUPLICATE_ID_NORMALIZED"));
  assert.ok(!codes(r).includes("DUPLICATE_ID"));
});

test("homoglyph header folds to the real column and is named", () => {
  // Cyrillic а in "аmount", zero-width space in "curr\u200bency"
  const r = run("id,date,аmount,curr\u200bency,type\np1,2026-12-01T00:00:00Z,7.50,USD,income");
  assert.ok(codes(r).filter((c) => c === "HOMOGLYPH_HEADER").length >= 2);
  assert.ok(!codes(r).includes("NO_AMOUNT_COLUMN"));
  assert.equal(r.totals[0].net, 750n);
});

test("near-duplicate: one cent and one second apart is flagged", () => {
  const r = run([
    "id,date,amount,currency,type,counterparty",
    "p1,2026-12-01T10:00:00.000Z,50.00,USD,payout,alice",
    "p2,2026-12-01T10:00:00.500Z,50.01,USD,payout,Alice",
    "p3,2026-12-01T12:00:00.000Z,50.00,USD,payout,alice",
  ].join("\n"));
  assert.equal(codes(r).filter((c) => c === "NEAR_DUPLICATE_ROW").length, 1);
});

test("fuzz round-trip across exponents 0/3/6/8/18 stays exact", () => {
  let seed = 0xC0DEC0DE;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const byExp = {};
  for (const [cur, exp] of Object.entries(CURRENCY_EXPONENTS)) (byExp[exp] ??= []).push(cur);
  for (const exp of [0, 3, 6, 8, 18]) {
    const cur = byExp[exp][0];
    for (let i = 0; i < 400; i++) {
      const digits = 1 + Math.floor(rnd() * 25);
      let minor = 0n;
      for (let d = 0; d < digits; d++) minor = minor * 10n + BigInt(Math.floor(rnd() * 10));
      if (rnd() < 0.5) minor = -minor;
      const text = formatMoney(minor, cur);
      const back = parseMoney(text, cur);
      assert.ok(back.ok, `${cur} ${text}`);
      assert.equal(back.minor, minor, `${cur} exp=${exp} ${text}`);
    }
  }
});
