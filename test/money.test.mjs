import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMoney, formatMoney } from "../src/money.mjs";

const minor = (raw, cur) => parseMoney(raw, cur).minor;

test("plain and grouped amounts", () => {
  assert.equal(minor("12.34", "USD"), 1234n);
  assert.equal(minor("1,234.56", "USD"), 123456n);
  assert.equal(minor("1.234,56", "EUR"), 123456n); // european grouping
  assert.equal(minor("1'234.56", "CHF"), 123456n);
  assert.equal(minor(" 42 ", "USD"), 4200n);
  assert.equal(minor(".5", "USD"), 50n);
  assert.equal(minor("5.", "USD"), 500n);
});

test("signs: minus, plus, parentheses, trailing minus", () => {
  assert.equal(minor("-7.00", "USD"), -700n);
  assert.equal(minor("+7.00", "USD"), 700n);
  assert.equal(minor("(7.00)", "USD"), -700n);
  assert.equal(minor("7.00-", "USD"), -700n);
});

test("currency symbols and codes", () => {
  assert.deepEqual([minor("$9.99"), parseMoney("$9.99").currency], [999n, "USD"]);
  assert.equal(minor("9.99 USD"), 999n);
  assert.equal(minor("USD9.99"), 999n);
  assert.ok(parseMoney("$9.99", "EUR").issues.includes("CURRENCY_SYMBOL_MISMATCH"));
});

test("exponents: JPY 0, KWD 3, BTC 8, ETH 18", () => {
  assert.equal(minor("1500", "JPY"), 1500n);
  assert.equal(minor("1.234", "KWD"), 1234n);
  assert.equal(minor("0.00000001", "BTC"), 1n);
  assert.equal(minor("1.5", "ETH"), 1500000000000000000n);
});

test("sub-minor precision is flagged with exact lost remainder, never rounded", () => {
  const r = parseMoney("10.005", "USD");
  assert.equal(r.minor, 1000n);
  assert.ok(r.issues.includes("SUB_MINOR_PRECISION"));
  assert.equal(r.lostRemainder, "5");
  const neg = parseMoney("-10.005", "USD");
  assert.equal(neg.minor, -1000n); // toward zero, remainder reported signed
  assert.equal(neg.lostRemainder, "-5");
});

test("huge amounts stay exact beyond float53", () => {
  assert.equal(minor("9007199254740993.00", "USD"), 900719925474099300n);
  assert.equal(minor("123456789012345678901234567890.12", "USD"),
    12345678901234567890123456789012n);
});

test("scientific notation expanded exactly", () => {
  assert.equal(minor("1e3", "USD"), 100000n);
  assert.equal(minor("1.5e-2", "USD"), 1n); // 0.015 -> 1 cent + lost 5
  assert.ok(parseMoney("1.5e-2", "USD").issues.includes("SUB_MINOR_PRECISION"));
  assert.equal(parseMoney("1e999", "USD").ok, false);
});

test("ambiguous grouping is flagged, not silently guessed", () => {
  const r = parseMoney("1,234", "USD");
  assert.equal(r.minor, 123400n);
  assert.ok(r.issues.includes("AMBIGUOUS_GROUPING_COMMA"));
  assert.equal(minor("1,23", "USD"), 123n); // decimal comma, unambiguous
});

test("hostile amounts never throw", () => {
  for (const bad of ["", " ", "abc", "1.2.3.4.5x", "--5", "()", "NaN", "Infinity",
                     "1;DROP", "\u0000", "9".repeat(500), null, undefined, true,
                     {}, [], NaN, Infinity]) {
    const r = parseMoney(bad, "USD");
    assert.equal(typeof r.ok, "boolean", JSON.stringify(bad));
    if (!r.ok) assert.equal(r.minor, null);
  }
});

test("JSON float amounts are flagged", () => {
  const r = parseMoney(12.34, "USD");
  assert.equal(r.minor, 1234n);
  assert.ok(r.issues.includes("AMOUNT_AS_FLOAT"));
});

test("unknown currency flagged, assumed exponent 2", () => {
  const r = parseMoney("10.00", "XYZ");
  assert.equal(r.minor, 1000n);
  assert.ok(r.issues.includes("UNKNOWN_CURRENCY"));
});

test("formatMoney is exact inverse of parseMoney", () => {
  for (const [m, c] of [[0n, "USD"], [5n, "USD"], [-5n, "USD"], [123456n, "USD"],
                        [1500n, "JPY"], [1n, "BTC"], [-100000000n, "BTC"],
                        [10n ** 30n, "USD"]]) {
    assert.equal(parseMoney(formatMoney(m, c), c).minor, m, `${m} ${c}`);
  }
  assert.equal(formatMoney(-5n, "USD"), "-0.05");
  assert.equal(formatMoney(1500n, "JPY"), "1500");
});

test("fullwidth digits normalise exactly", () => {
  assert.equal(minor("１２３４．５６", "USD"), 123456n);
  assert.equal(minor("－７．００", "USD"), -700n);
});
