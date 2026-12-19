# Payout Autopsy

**Code Olympics Winter Championship 2026 — Precision lane.**

A deterministic auditor for messy payout/ledger exports. Feed it the CSV or
JSON a platform actually gives you — mixed currencies, duplicate ids, refunds,
fees, parenthesised negatives, ambiguous dates, broken rows — and it
reconciles **exactly** per currency and names every anomaly it finds, with the
row number and the evidence. Hostile input is a finding, never a crash.

The core discipline: **no float ever touches money.** Every amount is a
BigInt count of minor units (cents, satoshis, wei). Where a float pipeline
would silently round, this tool truncates toward zero and reports the exact
lost remainder. Where a parser would silently guess (`03/04/2026`,
`1,234`), this tool flags the ambiguity by name.

## Run it

Requires Node.js ≥ 18. Zero dependencies — nothing to install.

```bash
node bin/payout-autopsy.mjs samples/messy.csv
node bin/payout-autopsy.mjs samples/clean.csv
node bin/payout-autopsy.mjs samples/messy.json --json
cat ledger.csv | node bin/payout-autopsy.mjs - --expect USD=853.13
```

Live demo (same engine, in the browser): open `index.html` from the deployed
site, paste or drop a ledger, run the autopsy.

Exit codes: `0` clean · `2` anomalies found · `1` unreadable / usage error.
`--strict` also fails on info-level anomalies. `--currency CODE` sets the
currency assumed when a row has none (default USD). `--expect CUR=AMOUNT`
reconciles the net total per currency against a value you trust.

## Run the tests (one command)

```bash
npm test
```

55 tests, no framework beyond Node's built-in runner: unit tests for money,
parsing, audit rules and the CLI, plus seeded property/fuzz suites (2,000
format→parse round-trips, shuffle-invariance of net totals, 3,000 random
byte-soup inputs, 1,000 mutated valid ledgers). Every fuzz case is seeded, so
a failure reproduces forever. The invariant asserted everywhere:
`net = in − out + refunds − fees`, per currency, exactly.

## What it checks

- **Exact reconciliation** per currency — currencies are never summed
  together; JPY (0 decimals), KWD (3), BTC (8) and ETH (18) use their real
  exponents.
- **Duplicates**: same id twice (`DUPLICATE_ID`), and the scarier one — same
  amount + timestamp + counterparty under a different id (`DUPLICATE_ROW`,
  a possible double payout).
- **Refunds**: refund referencing a missing original, or refunds totalling
  more than the original (`REFUND_WITHOUT_ORIGINAL`,
  `REFUND_EXCEEDS_ORIGINAL`).
- **Running balance**: if a balance column exists, every step is verified;
  a mismatch reports the exact delta and resyncs to the stated balance so
  one bad row doesn't cascade (`BALANCE_MISMATCH`).
- **Fees**: negative fees, fees exceeding the amount.
- **Status**: `pending_*` rows are kept out of the settled net and reported
  separately; `failed/cancelled/void` rows are excluded and named.
- **Expected totals**: `--expect` compares against a trusted figure and
  reports the exact delta (`EXPECTED_TOTAL_MISMATCH`).
- **Sequence gaps** in numeric ids, out-of-order and future dates.
- **Adversarial exports** (v3): spreadsheet formula-injection cells
  (`=cmd|...`, `+2+2`, `@SUM(...)`) named before you open the file in Excel;
  JSON duplicate keys named instead of silently last-wins; `__proto__` /
  `constructor` keys ignored and named; nested amount objects unwrapped
  explicitly; homoglyph headers (Cyrillic `аmount`, zero-width characters)
  folded to the real column and named; ids respelled by case/whitespace
  caught as normalized duplicates; near-duplicates (within 1 minor unit
  and 1 second, same counterparty) flagged; a fee or refund denominated in
  a different currency than its row/original is named and excluded —
  never converted at a guessed FX rate.

## Edge cases covered (each has a test)

Money: `1,234.56` and `1.234,56` grouping, `1'234.56`, `(49.99)`
parenthesised negatives, trailing minus, `$`/`€`/`¥` symbols, `USD 9.99`
codes, scientific notation expanded exactly (`1e3`, `1.5e-2`), amounts
beyond float53 staying exact, sub-minor precision (`10.005` USD) flagged
with the exact lost remainder, ambiguous `1,234` flagged instead of
guessed, JSON float amounts flagged (`AMOUNT_AS_FLOAT`), unknown currencies
flagged with exponent 2 assumed.

Input: BOM, CRLF, quoted commas and escaped quotes, delimiter sniffing
(`,` `;` tab `|`, ignoring quoted separators), unterminated quotes, stray
quotes, ragged rows, blank rows, duplicate headers, header-only and empty
files, JSON arrays, wrapped objects (`{"data": [...]}`), NDJSON with bad
lines named and skipped, NUL bytes, megabyte fields, column aliases
(`tx_id`, `created_at`, `ccy`, `commission`, …).

Time: ISO 8601 with offsets converting exactly, naive timestamps flagged,
slash dates flagged when DD/MM vs MM/DD is ambiguous, impossible dates
rejected (`2026-02-30`, `31/04/2026`, non-leap `2026-02-29`), epoch
seconds vs milliseconds by magnitude, absurd timezone offsets rejected.

Sign rules (the judgement calls, made explicit): `payout/out` with a
positive amount moves money out; `refund` always moves money back in;
`income` with a negative amount is a `SIGN_TYPE_CONFLICT` and the sign
wins. Fees subtract as signed, so a negative fee (rebate) adds back — and
is flagged.

## Not handled (stated plainly, per the brief)

- No FX conversion: multi-currency ledgers reconcile per currency only.
- Excel `.xlsx` and PDF statements are not parsed; export CSV/JSON first.
- Dates in words (`"Dec 19, 2026"`) are reported `DATE_NOT_RECOGNISED`,
  not guessed.
- A balance column is verified in file order; if the export is sorted
  newest-first, expect `BALANCE_MISMATCH`/`OUT_OF_ORDER_DATE` findings —
  that disagreement is itself the signal.
- Near-duplicate detection needs a counterparty and a timestamp; rows
  missing either can only be caught by id.

## Decisions

- **Zero dependencies, Node stdlib only.** A Precision tool judges run from
  a clean checkout should not be able to break on an install step. The same
  ES modules power the CLI and the browser demo, so the demo cannot drift
  from the audited code.
- **Total functions, no exceptions for bad data.** Parsers return findings,
  not throws. The only hard failure is "nothing readable at all"
  (`UNREADABLE`, exit 1) — which is deliberately distinct from `CLEAN`.
- **Ambiguity is reported, never resolved silently.** Every guess the tool
  is forced to make (default currency, grouping comma, naive timezone)
  appears in the report with a stable code, so a human can overrule it.
- **Deterministic output.** Anomalies sort by row then code; totals sort by
  currency; same input → byte-identical report. Diffs between runs mean the
  ledger changed, not the tool.

## How AI tools were used

Built during the 72-hour window with an AI coding assistant (Muse) directed
by the author: the author chose the lane, the problem and the rules
(exactness, named anomalies, ambiguity-never-guessed); the assistant wrote
the code and tests in committed increments, and the author reviewed the
behaviour against the samples. All code in this repository was written
between kickoff and the deadline; the commit history shows the build.
