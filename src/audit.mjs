// Audit engine: deterministic reconciliation + named anomalies.
// Rules are deliberately boring and documented; every judgement call the
// engine makes on messy data is surfaced as an anomaly, never hidden.

import { parseMoney, formatMoney } from "./money.mjs";
import { parseTimestamp } from "./parse.mjs";

const TYPE_RULES = [
  ["refund", /refund|chargeback|reversal|reversed|returned/],
  ["fee", /^fee|commission|charge$/],
  ["out", /payout|pay_?out|withdraw|debit|payment_?out|sent|transfer_?out|expense/],
  ["in", /income|credit|deposit|received|payment_?in|transfer_?in|sale|top_?up/],
];
const EXCLUDED_STATUS = /fail|cancel|void|declin|reject|expired/;
const PENDING_STATUS = /pending|processing|held|in_?transit/;

const SEVERITY = {
  EMPTY_INPUT: "error", NO_AMOUNT_COLUMN: "error", BAD_JSON: "error",
  AMOUNT_NOT_A_NUMBER: "error", AMOUNT_NOT_FINITE: "error", MISSING_AMOUNT: "error",
  AMOUNT_OUT_OF_RANGE: "error", AMOUNT_TOO_LONG: "error", DUPLICATE_ID: "error",
  BALANCE_MISMATCH: "error", EXPECTED_TOTAL_MISMATCH: "error",
  REFUND_EXCEEDS_ORIGINAL: "error", FEE_EXCEEDS_AMOUNT: "warn",
  SUB_MINOR_PRECISION: "warn", AMBIGUOUS_DATE_DDMM_OR_MMDD: "warn",
  AMBIGUOUS_GROUPING_COMMA: "warn", AMBIGUOUS_GROUPING_DOT: "warn",
  DUPLICATE_ROW: "warn", REFUND_WITHOUT_ORIGINAL: "warn", SIGN_TYPE_CONFLICT: "warn",
  OUT_OF_ORDER_DATE: "warn", FUTURE_DATE: "warn", NEGATIVE_FEE: "warn",
  UNKNOWN_CURRENCY: "warn", CURRENCY_SYMBOL_MISMATCH: "warn",
  CURRENCY_CODE_MISMATCH: "warn", UNTERMINATED_QUOTE: "warn", RAGGED_ROW: "warn",
  BAD_JSON_LINE: "warn", ROW_NOT_AN_OBJECT: "warn", INVALID_DATE: "warn",
  DATE_NOT_RECOGNISED: "warn", INVALID_TIMEZONE_OFFSET: "warn",
  ZERO_AMOUNT: "info", MISSING_ID: "info", MISSING_DATE: "info",
  NAIVE_TIMESTAMP_NO_TIMEZONE: "info", AMOUNT_AS_FLOAT: "info",
  SCIENTIFIC_NOTATION: "info", PARENTHESISED_NEGATIVE: "info",
  TRAILING_MINUS: "info", EPOCH_SECONDS: "info", EPOCH_MS: "info",
  US_DATE_FORMAT: "info", DUPLICATE_HEADER: "info", BLANK_ROW: "info",
  STRAY_QUOTE: "info", NUL_BYTES: "info", HEADER_ONLY: "info",
  FIELD_TOO_LONG: "warn", JSON_NOT_A_LEDGER: "error", SEQUENCE_GAP: "info",
  EXCLUDED_STATUS: "info", PENDING_NOT_SETTLED: "info",
  MISSING_CURRENCY_DEFAULTED: "warn", OPENING_BALANCE_IMPLIED: "info",
  FORMULA_INJECTION_RISK: "warn", DUPLICATE_JSON_KEY: "warn",
  PROTOTYPE_POLLUTION_KEY: "warn", NESTED_AMOUNT_OBJECT: "warn",
  HOMOGLYPH_HEADER: "warn", DUPLICATE_ID_NORMALIZED: "warn",
  NEAR_DUPLICATE_ROW: "warn", FEE_CURRENCY_MISMATCH: "error",
  REFUND_CURRENCY_MISMATCH: "error", BALANCE_CURRENCY_MISMATCH: "warn",
};

export function classifyType(raw) {
  const t = String(raw ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!t) return { kind: null, status: "settled" };
  const status = EXCLUDED_STATUS.test(t) ? "excluded"
    : PENDING_STATUS.test(t) ? "pending" : "settled";
  for (const [kind, re] of TYPE_RULES) if (re.test(t)) return { kind, status };
  return { kind: null, status };
}

/**
 * audit(parsed, opts) where parsed = parseInput() result.
 * opts: { defaultCurrency = "USD", expected = {USD: "123.45"}, nowMs }
 * All money in the result is BigInt minor units; report.mjs serialises.
 */
export function audit(parsed, opts = {}) {
  const defaultCurrency = (opts.defaultCurrency || "USD").toUpperCase();
  const nowMs = opts.nowMs ?? Date.now();
  const anomalies = [];
  const add = (code, row, detail, id = null) =>
    anomalies.push({ code, severity: SEVERITY[code] || "warn", row, id, detail });
  for (const f of parsed.findings) add(f.code, f.row, f.detail);

  const entries = [];
  for (const rec of parsed.records) {
    const f = rec.fields;
    const id = f.id === undefined || String(f.id).trim() === "" ? null : String(f.id).trim();
    if (!id) add("MISSING_ID", rec.row, "row has no id; duplicates cannot be detected for it");
    // Spreadsheet formula injection: a cell starting = + @ (or -letter, |, %)
    // executes when the export is opened in Excel/Sheets. Amounts are exempt
    // (a leading - there is a sign, already parsed exactly).
    for (const [field, v] of Object.entries(f)) {
      if (field === "amount" || field === "fee" || field === "balance" || typeof v !== "string") continue;
      const cell = v.replace(/^[\t\r\n ]+/, "");
      if (/^[=+@|%]/.test(cell) || /^-[A-Za-z]/.test(cell) || /^=.*\|/.test(cell))
        add("FORMULA_INJECTION_RISK", rec.row,
          `${field} cell ${JSON.stringify(v.slice(0, 40))} starts like a spreadsheet formula; opening this export can execute it`, id);
    }

    const currencyRaw = f.currency === undefined || String(f.currency).trim() === ""
      ? null : String(f.currency).trim().toUpperCase();
    const money = parseMoney(f.amount, currencyRaw);
    for (const issue of money.issues) {
      add(issue, rec.row, issueDetail(issue, f.amount, money), id);
    }
    let currency = money.currency || currencyRaw;
    if (!currency) {
      currency = defaultCurrency;
      add("MISSING_CURRENCY_DEFAULTED", rec.row,
        `no currency on row or amount; assumed ${defaultCurrency}`, id);
    }

    const ts = parseTimestamp(f.date);
    for (const issue of ts.issues) add(issue, rec.row, `date ${JSON.stringify(f.date ?? null)}`, id);
    if (ts.ok && ts.epochMs > nowMs + 86400000) {
      add("FUTURE_DATE", rec.row, `date is more than a day in the future`, id);
    }

    const { kind, status } = classifyType(f.type);
    if (status === "excluded") add("EXCLUDED_STATUS", rec.row, `type/status "${f.type}" excluded from totals`, id);
    if (status === "pending") add("PENDING_NOT_SETTLED", rec.row, `type/status "${f.type}" counted as pending, not settled`, id);

    if (!money.ok) {
      entries.push({ row: rec.row, id, currency, kind, status, epochMs: ts.epochMs,
        amount: null, fee: 0n, effect: 0n, excluded: true,
        counterparty: str(f.counterparty), originalId: str(f.originalId) });
      continue;
    }
    if (money.minor === 0n) add("ZERO_AMOUNT", rec.row, "amount is exactly zero", id);

    let fee = 0n;
    if (f.fee !== undefined && String(f.fee).trim() !== "") {
      let feeParsed = parseMoney(f.fee, null);
      if (feeParsed.ok && !feeParsed.currency) feeParsed = parseMoney(f.fee, currency);
      if (feeParsed.ok && feeParsed.currency && feeParsed.currency !== currency) {
        // A fee in another currency cannot be subtracted from this row's
        // effect without FX; flag loudly and exclude it, never guess a rate.
        add("FEE_CURRENCY_MISMATCH", rec.row,
          `fee is denominated in ${feeParsed.currency} but the row is ${currency}; fee excluded from the effect (no FX guessing)`, id);
      } else if (feeParsed.ok) {
        fee = feeParsed.minor;
        if (fee < 0n) add("NEGATIVE_FEE", rec.row, `fee ${formatMoney(fee, currency)} ${currency} is negative (a rebate?)`, id);
        const absAmt = money.minor < 0n ? -money.minor : money.minor;
        if ((fee < 0n ? -fee : fee) > absAmt && absAmt !== 0n) {
          add("FEE_EXCEEDS_AMOUNT", rec.row,
            `fee ${formatMoney(fee, currency)} exceeds amount ${formatMoney(money.minor, currency)} ${currency}`, id);
        }
      } else {
        add("AMOUNT_NOT_A_NUMBER", rec.row, `fee ${JSON.stringify(f.fee)} is not a number; treated as 0`, id);
      }
    }

    // Signed effect on the balance. Sign rules (documented in README):
    // out/payout with a positive amount moves money out; refund always
    // moves money back in; otherwise the amount's own sign decides, and a
    // type that disagrees with the sign is flagged, with sign winning.
    let effect;
    if (kind === "out") effect = -(money.minor < 0n ? -money.minor : money.minor);
    else if (kind === "refund") effect = money.minor < 0n ? -money.minor : money.minor;
    else if (kind === "in") {
      effect = money.minor;
      if (money.minor < 0n) add("SIGN_TYPE_CONFLICT", rec.row,
        `type says money in but amount is negative; sign wins`, id);
    } else if (kind === "fee") effect = -(money.minor < 0n ? -money.minor : money.minor);
    else effect = money.minor;
    effect -= fee;

    let balance = null;
    if (f.balance !== undefined && String(f.balance).trim() !== "") {
      let b = parseMoney(f.balance, null);
      if (b.ok && !b.currency) b = parseMoney(f.balance, currency);
      if (b.ok && b.currency && b.currency !== currency) {
        add("BALANCE_CURRENCY_MISMATCH", rec.row,
          `balance is denominated in ${b.currency} but the row is ${currency}; balance not verified for this row`, id);
      } else if (b.ok) balance = b.minor;
      else add("AMOUNT_NOT_A_NUMBER", rec.row, `balance ${JSON.stringify(f.balance)} is not a number`, id);
    }

    entries.push({ row: rec.row, id, currency, kind, status, epochMs: ts.epochMs,
      amount: money.minor, fee, effect, balance, excluded: status === "excluded",
      counterparty: str(f.counterparty), originalId: str(f.originalId) });
  }

  detectDuplicates(entries, add);
  detectNearDuplicates(entries, add);
  detectRefunds(entries, add);
  detectOrderAndBalances(entries, add);
  detectSequenceGaps(entries, add);

  const totals = {};
  for (const e of entries) {
    const t = totals[e.currency] ??= { currency: e.currency, rows: 0, settledRows: 0,
      in: 0n, out: 0n, refunds: 0n, fees: 0n, net: 0n, pendingNet: 0n, excludedRows: 0 };
    t.rows++;
    if (e.excluded || e.amount === null) { t.excludedRows++; continue; }
    if (e.status === "pending") { t.pendingNet += e.effect; continue; }
    t.settledRows++;
    t.fees += e.fee;
    t.net += e.effect;
    const gross = e.effect + e.fee; // movement before fee
    if (e.kind === "refund") t.refunds += gross;
    else if (gross >= 0n) t.in += gross;
    else t.out += -gross;
  }

  const reconciliation = [];
  for (const [cur, expectedRaw] of Object.entries(opts.expected || {})) {
    const currency = cur.toUpperCase();
    const exp = parseMoney(expectedRaw, currency);
    const actual = totals[currency]?.net ?? 0n;
    if (!exp.ok) {
      add("EXPECTED_TOTAL_MISMATCH", 0, `expected total for ${currency} is unparseable: ${JSON.stringify(expectedRaw)}`);
      continue;
    }
    const delta = actual - exp.minor;
    reconciliation.push({ currency, expected: exp.minor, actual, delta, match: delta === 0n });
    if (delta !== 0n) {
      add("EXPECTED_TOTAL_MISMATCH", 0,
        `${currency} net is ${formatMoney(actual, currency)}, expected ${formatMoney(exp.minor, currency)}, delta ${formatMoney(delta, currency)}`);
    }
  }

  anomalies.sort((a, b) => a.row - b.row || a.code.localeCompare(b.code));
  const counts = { error: 0, warn: 0, info: 0 };
  for (const a of anomalies) counts[a.severity]++;
  const unreadable = entries.length === 0;
  return {
    format: parsed.format,
    verdict: unreadable ? "UNREADABLE" : counts.error + counts.warn > 0 ? "ANOMALIES_FOUND" : "CLEAN",
    rowsAudited: entries.length,
    rowsExcluded: entries.filter((e) => e.excluded || e.amount === null).length,
    totals: Object.values(totals).sort((a, b) => a.currency.localeCompare(b.currency)),
    reconciliation, anomalies, counts, entries,
  };
}

const str = (v) => (v === undefined || String(v).trim() === "" ? null : String(v).trim());

function issueDetail(issue, raw, money) {
  if (issue === "SUB_MINOR_PRECISION") {
    return `amount ${JSON.stringify(raw)} has precision below the minor unit; ` +
      `truncated toward zero, exact lost remainder ${money.lostRemainder} x 10^-${money.lostScale} of a minor unit`;
  }
  return `amount ${JSON.stringify(raw ?? null)}`;
}

const normId = (id) => String(id).trim().replace(/\s+/g, " ").toLowerCase();

function detectDuplicates(entries, add) {
  const byId = new Map(); const byFingerprint = new Map(); const byNormId = new Map();
  for (const e of entries) {
    if (e.id) {
      if (byId.has(e.id)) {
        add("DUPLICATE_ID", e.row, `id "${e.id}" already seen on row ${byId.get(e.id)}`, e.id);
      } else {
        byId.set(e.id, e.row);
        const n = normId(e.id); const prev = byNormId.get(n);
        if (prev && prev.id !== e.id)
          add("DUPLICATE_ID_NORMALIZED", e.row,
            `id ${JSON.stringify(e.id)} differs from row ${prev.row} id ${JSON.stringify(prev.id)} only by case/whitespace — same payout, respelled`, e.id);
        else if (!prev) byNormId.set(n, e);
      }
    }
    if (e.amount !== null && e.epochMs !== null) {
      const fp = [e.currency, e.amount.toString(), e.epochMs, (e.counterparty || "").toLowerCase()].join("|");
      const prev = byFingerprint.get(fp);
      if (prev && prev.id !== e.id) {
        add("DUPLICATE_ROW", e.row,
          `same amount, timestamp and counterparty as row ${prev.row} but a different id — possible double payout`, e.id);
      } else if (!prev) byFingerprint.set(fp, e);
    }
  }
}

/** Near-duplicates: same counterparty+currency, amount within 1 minor unit
 *  and timestamp within 1 second, different id. Exact duplicates are already
 *  DUPLICATE_ROW; this catches the "one cent / one second apart" double-pay
 *  that exact matching misses. Bucketed + time-sorted, so O(n log n). */
function detectNearDuplicates(entries, add) {
  const buckets = new Map();
  for (const e of entries) {
    if (e.amount === null || e.epochMs === null || !e.counterparty) continue;
    const key = e.currency + "|" + e.counterparty.trim().toLowerCase();
    (buckets.get(key) ?? buckets.set(key, []).get(key)).push(e);
  }
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => a.epochMs - b.epochMs || a.row - b.row);
    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length && bucket[j].epochMs - bucket[i].epochMs <= 1000; j++) {
        const a = bucket[i], b = bucket[j];
        if (a.id && b.id && normId(a.id) === normId(b.id)) continue;
        const diff = a.amount > b.amount ? a.amount - b.amount : b.amount - a.amount;
        if (diff === 0n && a.epochMs === b.epochMs) continue; // exact: DUPLICATE_ROW owns it
        if (diff <= 1n)
          add("NEAR_DUPLICATE_ROW", b.row,
            `within 1 minor unit and 1 second of row ${a.row} (same counterparty ${JSON.stringify(b.counterparty)}, ${b.currency}) under a different id — possible double payout, respelled`, b.id);
      }
    }
  }
}

function detectRefunds(entries, add) {
  const byId = new Map(entries.filter((e) => e.id).map((e) => [e.id, e]));
  const byNormId = new Map(entries.filter((e) => e.id).map((e) => [normId(e.id), e]));
  const refundedAgainst = new Map();
  for (const e of entries) {
    if (e.kind !== "refund" || e.amount === null) continue;
    const magnitude = e.amount < 0n ? -e.amount : e.amount;
    if (e.originalId) {
      const orig = byId.get(e.originalId) || byNormId.get(normId(e.originalId));
      if (!orig) {
        add("REFUND_WITHOUT_ORIGINAL", e.row, `refund references original "${e.originalId}" which is not in the ledger`, e.id);
        continue;
      }
      if (orig.currency !== e.currency) {
        add("REFUND_CURRENCY_MISMATCH", e.row,
          `refund is ${e.currency} but original "${e.originalId}" is ${orig.currency}; amounts are not comparable without FX`, e.id);
        continue;
      }
      const origMag = orig.amount === null ? 0n : (orig.amount < 0n ? -orig.amount : orig.amount);
      const total = (refundedAgainst.get(e.originalId) ?? 0n) + magnitude;
      refundedAgainst.set(e.originalId, total);
      if (total > origMag) {
        add("REFUND_EXCEEDS_ORIGINAL", e.row,
          `refunds against "${e.originalId}" total ${formatMoney(total, e.currency)} ${e.currency}, original was ${formatMoney(origMag, e.currency)}`, e.id);
      }
    } else {
      const match = entries.some((o) => o !== e && o.currency === e.currency &&
        o.amount !== null && (o.amount < 0n ? -o.amount : o.amount) === magnitude && o.kind !== "refund");
      if (!match) add("REFUND_WITHOUT_ORIGINAL", e.row,
        `refund of ${formatMoney(magnitude, e.currency)} ${e.currency} has no original_id and no equal opposite entry`, e.id);
    }
  }
}

function detectOrderAndBalances(entries, add) {
  let prevEpoch = null;
  const running = new Map(); // currency -> {balance, seen}
  for (const e of entries) {
    if (e.epochMs !== null) {
      if (prevEpoch !== null && e.epochMs < prevEpoch) {
        add("OUT_OF_ORDER_DATE", e.row, "timestamp is earlier than the previous row; ledger order and time order disagree", e.id);
      }
      prevEpoch = Math.max(prevEpoch ?? e.epochMs, e.epochMs);
    }
    if (e.balance !== null && e.balance !== undefined && !e.excluded && e.amount !== null) {
      const state = running.get(e.currency);
      if (!state) {
        const opening = e.balance - e.effect;
        add("OPENING_BALANCE_IMPLIED", e.row,
          `first ${e.currency} balance implies an opening balance of ${formatMoney(opening, e.currency)}`, e.id);
        running.set(e.currency, e.balance);
      } else {
        const expected = state + e.effect;
        if (expected !== e.balance) {
          add("BALANCE_MISMATCH", e.row,
            `${e.currency} balance says ${formatMoney(e.balance, e.currency)}, running total says ${formatMoney(expected, e.currency)}, delta ${formatMoney(e.balance - expected, e.currency)}`, e.id);
        }
        running.set(e.currency, e.balance); // resync to stated balance
      }
    } else if (!e.excluded && e.amount !== null && running.has(e.currency)) {
      running.set(e.currency, running.get(e.currency) + e.effect);
    }
  }
}

function detectSequenceGaps(entries, add) {
  const numeric = entries.filter((e) => e.id && /^\d+$/.test(e.id))
    .map((e) => ({ n: BigInt(e.id), row: e.row }));
  if (numeric.length < 3) return;
  const sorted = [...numeric].sort((a, b) => (a.n < b.n ? -1 : 1));
  for (let i = 1; i < sorted.length; i++) {
    const gap = sorted[i].n - sorted[i - 1].n;
    if (gap > 1n && gap <= 1000000n) {
      add("SEQUENCE_GAP", sorted[i].row,
        `numeric ids jump ${sorted[i - 1].n} -> ${sorted[i].n}; ${gap - 1n} id(s) missing`);
    }
  }
}
