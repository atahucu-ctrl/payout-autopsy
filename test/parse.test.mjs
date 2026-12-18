import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv, parseInput, parseTimestamp, sniffDelimiter } from "../src/parse.mjs";

const codes = (r) => r.findings.map((f) => f.code);

test("csv: quoted commas, escaped quotes, CRLF, BOM", () => {
  const { rows } = parseCsv('﻿id,note\r\n1,"a, b"\r\n2,"say ""hi"""\r\n');
  assert.deepEqual(rows[1], ["1", "a, b"]);
  assert.deepEqual(rows[2], ["2", 'say "hi"']);
});

test("csv: delimiter sniffing ; tab pipe", () => {
  assert.equal(sniffDelimiter("a;b;c\n1;2;3"), ";");
  assert.equal(sniffDelimiter("a\tb\tc"), "\t");
  assert.equal(sniffDelimiter("a|b|c"), "|");
  assert.equal(sniffDelimiter('a,"b;c"'), ","); // quoted semicolon ignored
});

test("csv: unterminated quote recovers with finding", () => {
  const r = parseInput('id,amount\n1,"12.00\n2,3.00');
  assert.ok(codes(r).includes("UNTERMINATED_QUOTE"));
  assert.ok(r.records.length >= 1);
});

test("csv: ragged rows, blank rows, duplicate headers, header only", () => {
  const r = parseInput("id,amount,amount\n1,5.00\n\n2,3.00,9,extra\n");
  assert.ok(codes(r).includes("DUPLICATE_HEADER"));
  assert.ok(codes(r).includes("RAGGED_ROW"));
  assert.ok(codes(r).includes("BLANK_ROW"));
  assert.equal(r.records.length, 2);
  assert.ok(codes(parseInput("id,amount\n")).includes("HEADER_ONLY"));
  assert.ok(codes(parseInput("")).includes("EMPTY_INPUT"));
  assert.ok(codes(parseInput("   \n \n")).includes("EMPTY_INPUT"));
});

test("json: array, wrapped object, ndjson, bad lines", () => {
  assert.equal(parseInput('[{"id":"a","amount":"1.00"}]').records.length, 1);
  assert.equal(parseInput('{"data":[{"id":"a","amount":"1.00"}]}').records.length, 1);
  const nd = parseInput('{"id":"a","amount":"1.00"}\n{bad json}\n{"id":"b","amount":"2.00"}');
  assert.equal(nd.format, "ndjson");
  assert.equal(nd.records.length, 2);
  assert.ok(codes(nd).includes("BAD_JSON_LINE"));
  assert.ok(codes(parseInput("[1,2,3]")).includes("ROW_NOT_AN_OBJECT"));
  assert.ok(codes(parseInput("42")).includes("NO_AMOUNT_COLUMN")); // falls to csv, named
});

test("column aliases map to canonical fields", () => {
  const r = parseInput("tx_id,created_at,value,ccy,commission\nx1,2026-12-01,10.00,USD,0.30");
  const f = r.records[0].fields;
  assert.equal(f.id, "x1"); assert.equal(f.amount, "10.00");
  assert.equal(f.currency, "USD"); assert.equal(f.fee, "0.30");
});

test("timestamps: iso with tz converts exactly", () => {
  const a = parseTimestamp("2026-12-19T01:00:00+07:00");
  const b = parseTimestamp("2026-12-18T18:00:00Z");
  assert.equal(a.epochMs, b.epochMs); // kickoff, two writings
  assert.deepEqual(a.issues, []);
});

test("timestamps: naive, ambiguous, invalid, epoch", () => {
  assert.ok(parseTimestamp("2026-12-19T01:00:00").issues.includes("NAIVE_TIMESTAMP_NO_TIMEZONE"));
  assert.ok(parseTimestamp("03/04/2026").issues.includes("AMBIGUOUS_DATE_DDMM_OR_MMDD"));
  assert.equal(parseTimestamp("31/04/2026").ok, false); // April has 30 days
  assert.equal(parseTimestamp("2026-02-30").ok, false);
  assert.equal(parseTimestamp("2024-02-29").ok, true); // leap year
  assert.equal(parseTimestamp("2026-02-29").ok, false); // not leap
  assert.equal(parseTimestamp(1766000000).epochMs, 1766000000000);
  assert.equal(parseTimestamp("1766000000000").epochMs, 1766000000000);
  assert.equal(parseTimestamp("2026-12-19T25:00:00Z").ok, false);
  assert.equal(parseTimestamp("yesterday").ok, false);
  assert.equal(parseTimestamp("").issues[0], "MISSING_DATE");
});

test("hostile input never throws", () => {
  for (const s of ["\u0000\u0000", '"', '"""', "{", "[", "[[[[", "a".repeat(100000),
                   ",,,\n,,,", '{"a":}', "id,amount\n" + "x,".repeat(5000)]) {
    const r = parseInput(s);
    assert.ok(Array.isArray(r.records) && Array.isArray(r.findings));
  }
});

test("timestamps: YYYY/MM/DD unambiguous, invalid rejected", () => {
  assert.equal(parseTimestamp("2026/12/19").epochMs, Date.UTC(2026, 11, 19));
  assert.equal(parseTimestamp("2026/02/30").ok, false);
});
