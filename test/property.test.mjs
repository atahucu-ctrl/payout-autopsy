import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMoney, formatMoney } from "../src/money.mjs";
import { parseInput } from "../src/parse.mjs";
import { audit } from "../src/audit.mjs";

// Seeded PRNG (mulberry32): property cases are reproducible forever.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("property: format->parse round-trips 2000 random minor-unit values", () => {
  const rand = rng(20261219);
  const currencies = ["USD", "JPY", "KWD", "BTC", "ETH", "IDR"];
  for (let i = 0; i < 2000; i++) {
    const cur = currencies[Math.floor(rand() * currencies.length)];
    const digits = 1 + Math.floor(rand() * 25);
    let minor = 0n;
    for (let d = 0; d < digits; d++) minor = minor * 10n + BigInt(Math.floor(rand() * 10));
    if (rand() < 0.5) minor = -minor;
    assert.equal(parseMoney(formatMoney(minor, cur), cur).minor, minor);
  }
});

test("property: shuffling settled rows never changes net per currency", () => {
  const rand = rng(42);
  const rows = [];
  for (let i = 0; i < 200; i++) {
    const cur = ["USD", "EUR", "JPY"][Math.floor(rand() * 3)];
    const amt = (Math.floor(rand() * 100000) / 100).toFixed(2);
    const kind = rand() < 0.5 ? "income" : "payout";
    rows.push(`r${i},2026-12-01T00:00:00Z,${amt},${cur},${kind},0.01`);
  }
  const header = "id,date,amount,currency,type,fee\n";
  const base = audit(parseInput(header + rows.join("\n")));
  const shuffled = [...rows];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const again = audit(parseInput(header + shuffled.join("\n")));
  assert.deepEqual(
    again.totals.map((t) => [t.currency, t.net.toString()]),
    base.totals.map((t) => [t.currency, t.net.toString()]));
  for (const t of base.totals) {
    assert.equal(t.net, t.in - t.out + t.refunds - t.fees, t.currency);
  }
});

test("fuzz: 3000 random byte soups never throw and always produce a verdict", () => {
  const rand = rng(7);
  const alphabet = 'ab,;|"\n\r\t0123456789.-+(){}[]:eEUSDJPYrefundpayout \u0000💸';
  for (let i = 0; i < 3000; i++) {
    const len = Math.floor(rand() * 400);
    let s = "";
    for (let j = 0; j < len; j++) s += alphabet[Math.floor(rand() * alphabet.length)];
    const result = audit(parseInput(s), { nowMs: Date.UTC(2026, 11, 19) });
    assert.ok(["CLEAN", "ANOMALIES_FOUND", "UNREADABLE"].includes(result.verdict));
    for (const t of result.totals) {
      assert.equal(t.net, t.in - t.out + t.refunds - t.fees);
    }
  }
});

test("fuzz: mutated valid ledgers keep the reconciliation identity", () => {
  const rand = rng(99);
  const valid = [
    "id,date,amount,currency,type,fee",
    "a,2026-12-01T00:00:00Z,100.00,USD,income,0",
    "b,2026-12-02T00:00:00Z,30.00,USD,payout,0.90",
    "c,2026-12-03T00:00:00Z,1500,JPY,payout,0",
  ].join("\n");
  for (let i = 0; i < 1000; i++) {
    const chars = [...valid];
    const at = Math.floor(rand() * chars.length);
    chars[at] = "x,;\"9.-"[Math.floor(rand() * 7)];
    const result = audit(parseInput(chars.join("")), { nowMs: Date.UTC(2026, 11, 19) });
    for (const t of result.totals) {
      assert.equal(t.net, t.in - t.out + t.refunds - t.fees,
        `mutation ${i} broke identity for ${t.currency}`);
    }
  }
});
